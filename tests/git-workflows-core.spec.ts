import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BlameCommit,
  BlameView,
  ConflictView,
  DiffResponse,
  FileChange,
  LineHistory,
  OpenedRepository,
  PatchApplyPreview,
  PatchApplyResult,
  PatchExportResult,
  RepositoryFileContent,
  ResetPreview,
  ResetResult,
  StashState,
  StatusSnapshot,
} from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  resetPreview: vi.fn(),
  resetBranch: vi.fn(),
  lineHistory: vi.fn(),
  exportPatch: vi.fn(),
  readPatchFile: vi.fn(),
  applyPatchPreview: vi.fn(),
  applyPatch: vi.fn(),
  stashState: vi.fn(),
  saveStash: vi.fn(),
  stashBranch: vi.fn(),
  applyStash: vi.fn(),
  popStash: vi.fn(),
  deleteStash: vi.fn(),
  stashDetail: vi.fn(),
  stashFileDiff: vi.fn(),
  blameView: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  repositoryFileContent: vi.fn(),
  repositoryEditSnapshot: vi.fn(),
  repositoryEditSave: vi.fn(),
  repositoryDirectory: vi.fn(),
  repositoryContentSearch: vi.fn(),
  filePreview: vi.fn(),
  repositoryDocument: vi.fn(),
  documentResource: vi.fn(),
  documentRemoteImage: vi.fn(),
  openDocumentUrl: vi.fn(),
  cancelDocumentResources: vi.fn(async () => {}),
  openPath: vi.fn(),
  revealPath: vi.fn(),
  pickPatchFile: vi.fn(),
  savePatchFile: vi.fn(),
  commitWorktreeFileDiff: vi.fn(),
  remoteHasCapability: vi.fn(() => true),
}));

vi.mock("../src/lib/api", () => ({
  api: {
    resetPreview: mocks.resetPreview,
    resetBranch: mocks.resetBranch,
    lineHistory: mocks.lineHistory,
    exportPatch: mocks.exportPatch,
    readPatchFile: mocks.readPatchFile,
    applyPatchPreview: mocks.applyPatchPreview,
    applyPatch: mocks.applyPatch,
    stashState: mocks.stashState,
    saveStash: mocks.saveStash,
    stashBranch: mocks.stashBranch,
    applyStash: mocks.applyStash,
    popStash: mocks.popStash,
    deleteStash: mocks.deleteStash,
    stashDetail: mocks.stashDetail,
    stashFileDiff: mocks.stashFileDiff,
    blameView: mocks.blameView,
    commitDetail: mocks.commitDetail,
    commitFileDiff: mocks.commitFileDiff,
    commitWorktreeFileDiff: mocks.commitWorktreeFileDiff,
    repositoryFileContent: mocks.repositoryFileContent,
    repositoryEditSnapshot: mocks.repositoryEditSnapshot,
    repositoryEditSave: mocks.repositoryEditSave,
    repositoryDirectory: mocks.repositoryDirectory,
    repositoryContentSearch: mocks.repositoryContentSearch,
    filePreview: mocks.filePreview,
    repositoryDocument: mocks.repositoryDocument,
    documentResource: mocks.documentResource,
    documentRemoteImage: mocks.documentRemoteImage,
    openDocumentUrl: mocks.openDocumentUrl,
    cancelDocumentResources: mocks.cancelDocumentResources,
    openPath: mocks.openPath,
    revealPath: mocks.revealPath,
  },
  pickPatchFile: mocks.pickPatchFile,
  savePatchFile: mocks.savePatchFile,
  remoteHasCapability: mocks.remoteHasCapability,
}));

vi.mock("../src/lib/syntax/client", () => ({
  highlightLines: vi.fn(() => () => {}),
}));

import ResetModal from "../src/lib/components/ResetModal.svelte";
import LineHistoryModal from "../src/lib/components/LineHistoryModal.svelte";
import PatchModal from "../src/lib/components/PatchModal.svelte";
import StashModal from "../src/lib/components/StashModal.svelte";
import StashPanel from "../src/lib/components/StashPanel.svelte";
import FileList from "../src/lib/components/FileList.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";
import FileContent from "../src/lib/components/FileContent.svelte";
import BlamePane from "../src/lib/components/BlamePane.svelte";
import ConflictResolver from "../src/lib/components/ConflictResolver.svelte";
import CommitWorktreeDiffModal from "../src/lib/components/CommitWorktreeDiffModal.svelte";
import MergeSetup from "../src/lib/components/MergeSetup.svelte";

const OID_HEAD = "a".repeat(40);
const OID_TARGET = "b".repeat(40);
const OID_PREV = "c".repeat(40);

function makeSnapshot(files: FileChange[] = [], generation = 4): StatusSnapshot {
  return {
    generation,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: OID_HEAD,
      upstream: "origin/main",
      ahead: 2,
      behind: 0,
      liveRemoteChecked: true,
      remoteCheckedAtMs: 1,
      remoteCheckStale: false,
    },
    files,
  };
}

function makeOpened(files: FileChange[] = [], generation = 4): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation,
    snapshot: makeSnapshot(files, generation),
    draft: "",
    watchDegraded: false,
  };
}

function makeResetPreview(overrides: Partial<ResetPreview> = {}): ResetPreview {
  return {
    generation: 4,
    branch: "main",
    headOid: OID_HEAD,
    headSummary: "feat: latest",
    target: OID_TARGET,
    targetSummary: "fix: stable base",
    targetAuthorName: "Alice",
    targetAuthoredAt: 1_700_000_000,
    canReset: true,
    blocker: null,
    hasDirtyTracked: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 1,
    stagedPaths: [],
    unstagedPaths: [],
    untrackedPaths: ["scratch.tmp"],
    dropped: [
      { oid: OID_HEAD, summary: "feat: latest", authorName: "Alice", authoredAt: 1_700_000_100 },
    ],
    droppedTruncated: false,
    recovered: [],
    recoveredTruncated: false,
    note: "",
    ...overrides,
  };
}

function makeStashState(overrides: Partial<StashState> = {}): StashState {
  return {
    generation: 4,
    snapshot: makeSnapshot(),
    preview: {
      canSave: true,
      trackedCount: 2,
      untrackedCount: 0,
      ignoredCount: 0,
      trackedPaths: ["src/a.ts", "src/b.ts"],
      untrackedPaths: [],
      ignoredPaths: [],
      includeUntracked: false,
      stagedCount: 1,
      summary: "将保存 2 个已跟踪文件。",
    },
    records: [
      {
        oid: "d".repeat(40),
        message: "WIP on main: feature work",
        committedAt: 1_700_000_000,
      },
    ],
    ...overrides,
  };
}

function makeDiff(path = "src/app.ts"): DiffResponse {
  return {
    generation: 4,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "",
    additions: 2,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,2 +1,3 @@", complete: true, stageable: false, startLine: 0, lineCount: 4 }],
    lines: [
      { kind: "hunk", text: "@@ -1,2 +1,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "del", text: "const oldVal = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "const newVal = 2;", oldNo: null, newNo: 1, hunkIndex: 0 },
      { kind: "add", text: "const extraVal = 3;", oldNo: null, newNo: 2, hunkIndex: 0 },
    ],
    offset: 0,
    totalLines: 4,
  };
}

function makeFileChange(overrides: Partial<FileChange> & { path: string }): FileChange {
  return {
    path: overrides.path,
    originalPath: overrides.originalPath ?? null,
    staged: overrides.staged ?? "none",
    unstaged: overrides.unstaged ?? "none",
    untracked: overrides.untracked ?? false,
    unmerged: overrides.unmerged ?? false,
    stagedLines: overrides.stagedLines ?? null,
    unstagedLines: overrides.unstagedLines ?? null,
  };
}

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.cancelDocumentResources.mockResolvedValue(undefined);
  mocks.remoteHasCapability.mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

/* ========================================================================= */
/* R1: ResetModal                                                            */
/* ========================================================================= */
describe("R1 ResetModal：受保护任意提交重置", () => {
  it("展示 soft/mixed/hard 预览与受影响提交，切换模式更新影响说明，非脏态可直接执行", async () => {
    mocks.resetPreview.mockResolvedValue(makeResetPreview());
    const doneResult: ResetResult = {
      generation: 5,
      mode: "soft",
      previousHead: OID_HEAD,
      headOid: OID_TARGET,
      branch: "main",
      snapshot: makeSnapshot([], 5),
      note: "已软重置到 bbbbbbb。",
    };
    mocks.resetBranch.mockResolvedValue(doneResult);
    const onDone = vi.fn();
    const onClose = vi.fn();

    render(ResetModal, {
      props: {
        opened: makeOpened(),
        target: OID_TARGET,
        disabled: false,
        nextId: () => 10,
        onClose,
        onDone,
      },
    });

    await waitFor(() => expect(mocks.resetPreview).toHaveBeenCalledWith("/repo", OID_TARGET, 4, 10));
    expect(screen.getByText("fix: stable base")).toBeTruthy();
    expect(screen.getAllByText("feat: latest").length).toBeGreaterThan(0);
    expect(screen.getByText("scratch.tmp")).toBeTruthy();

    // 模式卡主标签不裸露 --soft / --mixed / --hard，仅保留于 tooltip 供参考。
    const modeGroup = screen.getByRole("radiogroup", { name: "重置模式" });
    expect(modeGroup.textContent).not.toMatch(/--soft|--mixed|--hard/);
    expect(document.querySelector('[data-reset-mode="soft"]')?.getAttribute("title")).toContain("--soft");

    // 切换到软重置模式并执行。
    await fireEvent.click(document.querySelector('[data-reset-mode="soft"]')!);
    expect(document.querySelector('[data-reset-impact="soft"]')).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "软重置到 bbbbbbb" }));
    await waitFor(() =>
      expect(mocks.resetBranch).toHaveBeenCalledWith("/repo", OID_TARGET, "soft", "main", OID_HEAD, false, 4, 10),
    );
    expect(onDone).toHaveBeenCalledWith(doneResult);
  });

  it("脏工作区选择 --hard 强制二次强确认并要求显式勾选；取消不写入，勾选确认才执行", async () => {
    mocks.resetPreview.mockResolvedValue(
      makeResetPreview({
        hasDirtyTracked: true,
        stagedCount: 1,
        unstagedCount: 2,
        stagedPaths: ["src/staged.ts"],
        unstagedPaths: ["src/a.ts", "src/b.ts"],
      }),
    );
    mocks.resetBranch.mockResolvedValue({
      generation: 5,
      mode: "hard",
      previousHead: OID_HEAD,
      target: OID_TARGET,
      snapshot: makeSnapshot([], 5),
      note: "已硬重置。",
    });
    const onDone = vi.fn();

    render(ResetModal, {
      props: {
        opened: makeOpened(),
        target: OID_TARGET,
        disabled: false,
        nextId: () => 11,
        onClose: vi.fn(),
        onDone,
      },
    });

    await waitFor(() => expect(mocks.resetPreview).toHaveBeenCalled());
    await fireEvent.click(document.querySelector('[data-reset-mode="hard"]')!);

    // 点击硬重置入口只进入二次强确认，不直接写入。
    await fireEvent.click(screen.getByRole("button", { name: "硬重置到 bbbbbbb…" }));
    expect(mocks.resetBranch).not.toHaveBeenCalled();

    const confirmBox = document.querySelector("[data-reset-hard-confirm]")!;
    expect(confirmBox).toBeTruthy();
    expect(confirmBox.textContent).not.toContain("--hard");
    const finalBtn = document.querySelector<HTMLButtonElement>("[data-reset-hard-submit]")!;
    expect(finalBtn.disabled).toBe(true);

    // 取消二次强确认离开危险步骤且不写入。
    await fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(document.querySelector("[data-reset-hard-confirm]")).toBeNull();
    expect(mocks.resetBranch).not.toHaveBeenCalled();

    // 再次进入并勾选确认框后才允许执行。
    await fireEvent.click(screen.getByRole("button", { name: "硬重置到 bbbbbbb…" }));
    const ack = document.querySelector<HTMLInputElement>("[data-reset-hard-ack]")!;
    await fireEvent.click(ack);
    const confirmAgain = document.querySelector<HTMLButtonElement>("[data-reset-hard-submit]")!;
    expect(confirmAgain.disabled).toBe(false);
    await fireEvent.click(confirmAgain);

    await waitFor(() =>
      expect(mocks.resetBranch).toHaveBeenCalledWith("/repo", OID_TARGET, "hard", "main", OID_HEAD, true, 4, 11),
    );
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("写锁内发现脏态（dirty_hard_confirmation_required）时拦截并重新读取预览且要求强确认", async () => {
    mocks.resetPreview
      .mockResolvedValueOnce(makeResetPreview({ hasDirtyTracked: false }))
      .mockResolvedValueOnce(
        makeResetPreview({ hasDirtyTracked: true, unstagedCount: 1, unstagedPaths: ["src/dirty.ts"] }),
      );
    mocks.resetBranch.mockRejectedValueOnce({ code: "dirty_hard_confirmation_required", message: "存在未提交改动" });

    render(ResetModal, {
      props: {
        opened: makeOpened(),
        target: OID_TARGET,
        disabled: false,
        nextId: () => 12,
        onClose: vi.fn(),
        onDone: vi.fn(),
      },
    });

    await waitFor(() => expect(mocks.resetPreview).toHaveBeenCalledTimes(1));
    await fireEvent.click(document.querySelector('[data-reset-mode="hard"]')!);
    await fireEvent.click(screen.getByRole("button", { name: "确认硬重置到 bbbbbbb" }));

    await waitFor(() => expect(document.querySelector("[data-reset-hard-confirm]")).toBeTruthy());
    expect(screen.getByText(/执行硬重置前必须完成二次强确认/)).toBeTruthy();
    expect(mocks.resetPreview).toHaveBeenCalledTimes(2);
  });

  it("游离 HEAD 或阻断预览时展示阻断告警并隐藏执行模式选择", async () => {
    mocks.resetPreview.mockResolvedValue(
      makeResetPreview({
        canReset: false,
        blocker: "detached",
        branch: null,
        note: "当前处于游离 HEAD 状态，不能重置分支。",
      }),
    );
    render(ResetModal, {
      props: {
        opened: makeOpened(),
        target: OID_TARGET,
        disabled: false,
        nextId: () => 13,
        onClose: vi.fn(),
        onDone: vi.fn(),
      },
    });

    await waitFor(() => expect(document.querySelector('[data-reset-blocker="detached"]')).toBeTruthy());
    expect(screen.getByText(/游离 HEAD 状态/)).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "重置模式" })).toBeNull();
  });

  it("远端返回 stale_state 时走中性重读预览流程，不显示红色错误横幅", async () => {
    mocks.resetPreview
      .mockResolvedValueOnce(makeResetPreview())
      .mockResolvedValueOnce(makeResetPreview({ generation: 5 }));
    mocks.resetBranch.mockRejectedValueOnce({ code: "stale_state", message: "远端状态已变化", generation: 5 });

    render(ResetModal, {
      props: {
        opened: makeOpened(),
        target: OID_TARGET,
        disabled: false,
        nextId: () => 14,
        onClose: vi.fn(),
        onDone: vi.fn(),
      },
    });

    await waitFor(() => expect(mocks.resetPreview).toHaveBeenCalledTimes(1));
    await fireEvent.click(screen.getByRole("button", { name: "混合重置到 bbbbbbb" }));

    await waitFor(() => expect(mocks.resetPreview).toHaveBeenCalledTimes(2));
    expect(screen.getByText(/仓库在预览后已发生变化/)).toBeTruthy();
    expect(document.querySelector(".callout.error")).toBeNull();
  });
});

/* ========================================================================= */
/* R3: StashPanel / StashModal / FileList                                    */
/* ========================================================================= */
describe("R3 Stash 进阶能力与文件列表批量入口", () => {
  it("StashModal 透传 initialPaths 实现局部 Stash，清空路径后回到整仓保存", async () => {
    mocks.stashState.mockResolvedValue(makeStashState());
    mocks.saveStash.mockResolvedValue({
      state: makeStashState({ generation: 5 }),
      note: "已保存选中的 1 个文件。",
    });
    const onSnapshot = vi.fn();
    const onNotice = vi.fn();

    render(StashModal, {
      props: {
        opened: makeOpened(),
        initialPaths: ["src/a.ts"],
        disabled: false,
        nextId: () => 20,
        onGeneration: vi.fn(),
        onSnapshot,
        onFailure: vi.fn(),
        onNotice,
        onOpenChanges: vi.fn(),
        onClose: vi.fn(),
      },
    });

    await waitFor(() =>
      expect(mocks.stashState).toHaveBeenCalledWith("/repo", false, 4, 20, { paths: ["src/a.ts"] }),
    );
    expect(document.querySelector("[data-stash-selected-paths]")).toBeTruthy();

    await fireEvent.click(document.querySelector<HTMLButtonElement>(".stash-save-row button.btn-primary")!);
    await waitFor(() =>
      expect(mocks.saveStash).toHaveBeenCalledWith("/repo", false, "", 4, 20, { paths: ["src/a.ts"] }),
    );

    // 清空局部路径限定后重读整仓 stashState。
    await fireEvent.click(screen.getByRole("button", { name: "改为保存全部改动" }));
    await waitFor(() => expect(mocks.stashState).toHaveBeenLastCalledWith("/repo", false, 4, 20));
  });

  it("--staged 与 --keep-index 互斥联动，且暂存区为空时禁止 --staged 提交", async () => {
    mocks.stashState.mockResolvedValue(
      makeStashState({
        preview: {
          canSave: true,
          trackedCount: 1,
          untrackedCount: 0,
          ignoredCount: 0,
          trackedPaths: ["src/a.ts"],
          untrackedPaths: [],
          ignoredPaths: [],
          includeUntracked: false,
          stagedCount: 0,
          summary: "仅 1 个未暂存文件。",
        },
      }),
    );
    mocks.saveStash.mockResolvedValue({ state: makeStashState({ generation: 5 }), note: "已保存。" });

    render(StashPanel, {
      props: {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 21,
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenChanges: vi.fn(),
      },
    });

    await waitFor(() => expect(mocks.stashState).toHaveBeenCalled());
    const stagedBox = document.querySelector<HTMLInputElement>("[data-stash-staged-only]")!;
    const keepBox = document.querySelector<HTMLInputElement>("[data-stash-keep-index]")!;

    await fireEvent.click(keepBox);
    expect(keepBox.checked).toBe(true);
    expect(stagedBox.checked).toBe(false);

    // 勾选 --staged 自动取消 --keep-index 并禁用 --keep-index；此时 stagedCount=0 禁用保存按钮。
    await fireEvent.click(stagedBox);
    expect(stagedBox.checked).toBe(true);
    expect(keepBox.checked).toBe(false);
    expect(keepBox.disabled).toBe(true);
    const saveBtn = screen.getByRole("button", { name: /^临时保存$/ }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    // 取消 --staged 后恢复 --keep-index，可以正常保存并传 keepIndex: true。
    await fireEvent.click(stagedBox);
    expect(keepBox.disabled).toBe(false);
    await fireEvent.click(keepBox);
    expect(saveBtn.disabled).toBe(false);
    await fireEvent.click(saveBtn);
    await waitFor(() =>
      expect(mocks.saveStash).toHaveBeenCalledWith("/repo", false, "", 4, 21, { keepIndex: true }),
    );
  });

  it("--staged 启用时文件范围预览仅展示实际会被收起的已暂存文件，不列出仅未暂存的已跟踪文件", async () => {
    mocks.stashState.mockImplementation(async (_repo: string, _inc: boolean, _gen: number, _reqId: number, opts?: { stagedOnly?: boolean }) =>
      makeStashState({
        preview: {
          canSave: true,
          trackedCount: 2,
          untrackedCount: 0,
          ignoredCount: 0,
          trackedPaths: ["src/staged.ts", "src/unstaged-only.ts"],
          untrackedPaths: [],
          ignoredPaths: [],
          includeUntracked: false,
          stagedOnly: Boolean(opts?.stagedOnly),
          stagedCount: 1,
          stagedPaths: ["src/staged.ts"],
          willSaveCount: opts?.stagedOnly ? 1 : 2,
          willSavePaths: opts?.stagedOnly ? ["src/staged.ts"] : ["src/staged.ts", "src/unstaged-only.ts"],
          summary: opts?.stagedOnly ? "将仅保存 1 个已暂存文件。" : "将保存 2 个已跟踪文件。",
        },
      }),
    );

    render(StashPanel, {
      props: {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 23,
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenChanges: vi.fn(),
      },
    });

    await waitFor(() => expect(screen.getByText("staged.ts")).toBeTruthy());
    expect(screen.getByText("unstaged-only.ts")).toBeTruthy();

    await fireEvent.click(document.querySelector<HTMLInputElement>("[data-stash-staged-only]")!);
    await waitFor(() => expect(screen.getByText("将仅保存 1 个已暂存文件。")).toBeTruthy());
    expect(screen.getByText("staged.ts")).toBeTruthy();
    expect(screen.queryByText("unstaged-only.ts")).toBeNull();
  });

  it("从临时保存记录新建分支（git stash branch）：校验空名、成功创建并更新快照", async () => {
    mocks.stashState.mockResolvedValue(makeStashState());
    mocks.stashBranch.mockResolvedValue({
      generation: 5,
      branch: "feat/from-stash",
      conflicts: false,
      kept: false,
      note: "已创建并切换到分支 feat/from-stash，原临时保存已移除。",
      snapshot: makeSnapshot([], 5),
    });
    const onSnapshot = vi.fn();
    const onNotice = vi.fn();

    render(StashPanel, {
      props: {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 22,
        onGeneration: vi.fn(),
        onSnapshot,
        onFailure: vi.fn(),
        onNotice,
        onOpenChanges: vi.fn(),
      },
    });

    await screen.findByText("WIP on main: feature work");
    const moreBtn = document.querySelector<HTMLButtonElement>("[data-stash-more]")!;
    await fireEvent.click(moreBtn);
    await fireEvent.click(await screen.findByRole("menuitem", { name: /从此记录新建分支/ }));
    const dialog = await screen.findByRole("dialog", { name: /从临时保存新建分支/ });
    const nameInput = within(dialog).getByLabelText("新分支名称");

    await fireEvent.submit(dialog.querySelector("form")!);
    expect(dialog.textContent).toContain("请先填写合法的分支名称");
    expect(mocks.stashBranch).not.toHaveBeenCalled();

    await fireEvent.input(nameInput, { target: { value: "feat/from-stash" } });
    await fireEvent.submit(dialog.querySelector("form")!);

    await waitFor(() =>
      expect(mocks.stashBranch).toHaveBeenCalledWith("/repo", "d".repeat(40), "feat/from-stash", 4, 22),
    );
    expect(onSnapshot).toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("feat/from-stash"));
  });

  it("FileList 多选批量操作栏提供「暂存为 Stash…」与「导出 .patch…」并传递选中路径", async () => {
    const files: FileChange[] = [
      makeFileChange({ path: "src/a.ts", unstaged: "modified" }),
      makeFileChange({ path: "src/b.ts", unstaged: "modified" }),
    ];
    const onBatchStash = vi.fn();
    const onBatchExportPatch = vi.fn();

    render(FileList, {
      props: {
        files,
        selected: { path: "src/a.ts", side: "unstaged" },
        selectedSet: [
          { path: "src/a.ts", side: "unstaged" },
          { path: "src/b.ts", side: "unstaged" },
        ],
        query: "",
        disabled: false,
        onQuery: vi.fn(),
        onSelect: vi.fn(),
        onMultiSelect: vi.fn(),
        onStage: vi.fn(),
        onUnstage: vi.fn(),
        onStageAll: vi.fn(),
        onUnstageAll: vi.fn(),
        onResolve: vi.fn(),
        onBatchStage: vi.fn(),
        onBatchUnstage: vi.fn(),
        onBatchDiscard: vi.fn(),
        onBatchCopyPaths: vi.fn(),
        onClearMultiSelect: vi.fn(),
        onBatchStash,
        onBatchExportPatch,
      },
    });

    const stashBtn = document.querySelector<HTMLButtonElement>("[data-batch-stash]")!;
    const patchBtn = document.querySelector<HTMLButtonElement>("[data-batch-export-patch]")!;
    expect(stashBtn).toBeTruthy();
    expect(patchBtn).toBeTruthy();

    await fireEvent.click(stashBtn);
    await fireEvent.click(patchBtn);

    expect(onBatchStash).toHaveBeenCalledWith(["src/a.ts", "src/b.ts"]);
    expect(onBatchExportPatch).toHaveBeenCalledWith(["src/a.ts", "src/b.ts"]);
  });

  it("FileList 多选态下单击行左侧复选框直连单文件暂存/取消暂存，不干扰多选与批量操作条", async () => {
    const files: FileChange[] = [
      makeFileChange({ path: "src/a.ts", unstaged: "modified" }),
      makeFileChange({ path: "src/b.ts", unstaged: "modified" }),
      makeFileChange({ path: "src/c.ts", staged: "modified" }),
    ];
    const onMultiSelect = vi.fn();
    const onBatch = vi.fn();
    const onBatchStage = vi.fn();
    const onBatchUnstage = vi.fn();
    const onStage = vi.fn();
    const onUnstage = vi.fn();
    const onClearMultiSelect = vi.fn();

    render(FileList, {
      props: {
        files,
        selected: { path: "src/a.ts", side: "unstaged" },
        selectedSet: [
          { path: "src/a.ts", side: "unstaged" },
          { path: "src/b.ts", side: "unstaged" },
          { path: "src/c.ts", side: "staged" },
        ],
        query: "",
        disabled: false,
        onQuery: vi.fn(),
        onSelect: vi.fn(),
        onMultiSelect,
        onBatch,
        onStage,
        onUnstage,
        onStageAll: vi.fn(),
        onUnstageAll: vi.fn(),
        onResolve: vi.fn(),
        onBatchStage,
        onBatchUnstage,
        onBatchDiscard: vi.fn(),
        onBatchCopyPaths: vi.fn(),
        onClearMultiSelect,
      },
    });

    // 批量操作条存在；点击已选中的未暂存行复选框只触发单文件 onStage，不走 onBatch/onBatchStage/onMultiSelect
    expect(screen.getByRole("region", { name: "多选批量操作" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("checkbox", { name: "暂存 src/a.ts" }));
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage).toHaveBeenCalledWith("src/a.ts");
    expect(onBatch).not.toHaveBeenCalled();
    expect(onBatchStage).not.toHaveBeenCalled();
    expect(onMultiSelect).not.toHaveBeenCalled();

    // 点击已选中的已暂存行复选框只触发单文件 onUnstage，同样不干扰多选
    await fireEvent.click(screen.getByRole("checkbox", { name: "取消暂存 src/c.ts" }));
    expect(onUnstage).toHaveBeenCalledTimes(1);
    expect(onUnstage).toHaveBeenCalledWith("src/c.ts");
    expect(onBatch).not.toHaveBeenCalled();
    expect(onBatchUnstage).not.toHaveBeenCalled();
    expect(onMultiSelect).not.toHaveBeenCalled();

    // 修饰键多选（Ctrl+点击、Shift+点击、Ctrl+A）与 Esc 退出多选继续正常工作
    const list = screen.getByRole("listbox", { name: "改动文件" });
    await fireEvent.click(screen.getByRole("option", { name: "src/b.ts" }), { ctrlKey: true });
    expect(onMultiSelect).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(list, { key: "a", ctrlKey: true });
    expect(onMultiSelect).toHaveBeenCalledTimes(2);
    await fireEvent.keyDown(list, { key: "Escape" });
    expect(onClearMultiSelect).toHaveBeenCalledTimes(1);
  });
});

/* ========================================================================= */
/* R5: LineHistoryModal & Entry Points (DiffView / FileContent / BlamePane)  */
/* ========================================================================= */
describe("R5 选中行历史弹窗与多入口触发", () => {
  it("LineHistoryModal 展示时间倒序演进提交、支持修改区间重查与跳转完整提交", async () => {
    const payload: LineHistory = {
      generation: 4,
      path: "src/app.ts",
      startLine: 10,
      endLine: 15,
      hasMore: false,
      entries: [
        {
          commit: {
            oid: OID_HEAD,
            parents: [OID_PREV],
            summary: "refactor: extract helper",
            authorName: "Alice",
            authorEmail: "alice@example.com",
            authoredAt: 1_700_000_200,
            labels: [],
          },
          filePath: "src/app.ts",
          patch: "@@ -10,4 +10,5 @@\n+const helper = () => 1;\n",
          lines: [
            { kind: "hunk", text: "@@ -10,4 +10,5 @@", oldNo: null, newNo: null, hunkIndex: 0 },
            { kind: "add", text: "+const helper = () => 1;", oldNo: null, newNo: 10, hunkIndex: 0 },
          ],
        },
        {
          commit: {
            oid: OID_PREV,
            parents: [],
            summary: "feat: initial implementation",
            authorName: "Bob",
            authorEmail: "bob@example.com",
            authoredAt: 1_700_000_000,
            labels: [],
          },
          filePath: "src/legacy.ts",
          patch: "+const initial = 0;\n",
          lines: [{ kind: "add", text: "+const initial = 0;", oldNo: null, newNo: 10, hunkIndex: 0 }],
        },
      ],
    };
    mocks.lineHistory.mockResolvedValue(payload);
    const onOpenCommit = vi.fn();

    render(LineHistoryModal, {
      props: {
        opened: makeOpened(),
        filePath: "src/app.ts",
        startLine: 10,
        endLine: 15,
        rev: OID_HEAD,
        nextId: () => 30,
        onOpenCommit,
        onClose: vi.fn(),
      },
    });

    await waitFor(() =>
      expect(mocks.lineHistory).toHaveBeenCalledWith("/repo", "src/app.ts", 10, 15, OID_HEAD, 20, 4, 30),
    );
    expect(await screen.findByText("refactor: extract helper")).toBeTruthy();
    expect(screen.getByText("路径 src/legacy.ts")).toBeTruthy();
    expect(document.querySelector(".modal-foot")?.textContent).not.toContain("git log -L");

    // 修改行号区间重新查询。
    await fireEvent.input(screen.getByLabelText("起始行号"), { target: { value: "20" } });
    await fireEvent.input(screen.getByLabelText("结束行号"), { target: { value: "25" } });
    await fireEvent.submit(document.querySelector("form.lh-bar")!);
    await waitFor(() =>
      expect(mocks.lineHistory).toHaveBeenLastCalledWith("/repo", "src/app.ts", 20, 25, OID_HEAD, 20, 4, 30),
    );

    // 跳转到完整提交详情。
    const jumpBtns = screen.getAllByRole("button", { name: "查看完整提交" });
    await fireEvent.click(jumpBtns[0]);
    expect(onOpenCommit).toHaveBeenCalledWith(OID_HEAD);
  });

  it("LineHistoryModal 明确区分行号越界、远端不支持与空结果", async () => {
    mocks.lineHistory.mockRejectedValueOnce({ code: "invalid_range", message: "行号 999 超出文件长度" });
    const view = render(LineHistoryModal, {
      props: {
        opened: makeOpened(),
        filePath: "src/app.ts",
        startLine: 999,
        endLine: 1000,
        nextId: () => 31,
        onClose: vi.fn(),
      },
    });
    await waitFor(() => expect(document.querySelector('[data-line-history-error="range"]')).toBeTruthy());
    expect(screen.getByText("参数或行号范围无效")).toBeTruthy();
    view.unmount();

    mocks.lineHistory.mockRejectedValueOnce({ code: "remote_unsupported", message: "远端代理版本过旧" });
    const view2 = render(LineHistoryModal, {
      props: {
        opened: makeOpened(),
        filePath: "src/app.ts",
        startLine: 1,
        endLine: 5,
        nextId: () => 32,
        onClose: vi.fn(),
      },
    });
    await waitFor(() => expect(document.querySelector('[data-line-history-error="unsupported"]')).toBeTruthy());
    view2.unmount();

    mocks.lineHistory.mockResolvedValueOnce({
      generation: 4,
      path: "src/app.ts",
      startLine: 1,
      endLine: 5,
      hasMore: false,
      entries: [],
    });
    render(LineHistoryModal, {
      props: {
        opened: makeOpened(),
        filePath: "src/app.ts",
        startLine: 1,
        endLine: 5,
        nextId: () => 33,
        onClose: vi.fn(),
      },
    });
    await waitFor(() => expect(document.querySelector('[data-line-history-state="empty"]')).toBeTruthy());
  });

  it("DiffView 右键代码行可触发 onLineHistory，更多工具支持外部 Diff 与外部编辑器", async () => {
    const onLineHistory = vi.fn();
    const onOpenExternalDiff = vi.fn();
    const onOpenExternalEditor = vi.fn();

    render(DiffView, {
      props: {
        diff: makeDiff("src/app.ts"),
        selection: { path: "src/app.ts", side: "unstaged" },
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onLineHistory,
        onOpenExternalDiff,
        onOpenExternalEditor,
      },
    });

    const addRows = await waitFor(() => {
      const rows = document.querySelectorAll(".diff-row.add, .diff-line.add");
      expect(rows.length).toBeGreaterThan(0);
      return rows;
    });
    await fireEvent.contextMenu(addRows[0]);
    const menu = await screen.findByRole("menu");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /查看第 1 行历史/ }));
    expect(onLineHistory).toHaveBeenCalledWith("src/app.ts", 1, 1, "new");

    const moreBtn = document.querySelector<HTMLButtonElement>(".diff-more-btn")!;
    await fireEvent.click(moreBtn);
    await fireEvent.click(await screen.findByRole("option", { name: /在外部 Diff 工具查看/ }));
    expect(onOpenExternalDiff).toHaveBeenCalledTimes(1);

    await fireEvent.click(moreBtn);
    await fireEvent.click(await screen.findByRole("option", { name: /在外部编辑器中打开/ }));
    expect(onOpenExternalEditor).toHaveBeenCalledTimes(1);
  });

  it("FileContent 右键代码行可触发 onLineHistory 与外部编辑器", async () => {
    const content: RepositoryFileContent = {
      generation: 4,
      path: "src/app.ts",
      kind: "text",
      size: 48,
      truncated: false,
      complete: true,
      totalLines: 3,
      offset: 0,
      lines: ["line 1", "line 2", "line 3"],
      summary: "",
      note: "",
    } as unknown as RepositoryFileContent;
    mocks.repositoryFileContent.mockResolvedValue(content);
    const onLineHistory = vi.fn();
    const onOpenExternalEditor = vi.fn();

    render(FileContent, {
      props: {
        active: true,
        opened: makeOpened(),
        path: "src/app.ts",
        generation: 4,
        disabled: false,
        nextId: () => 34,
        onGeneration: vi.fn(),
        onLineHistory,
        onOpenExternalEditor,
      },
    });

    const line2 = await screen.findByText("line 2");
    await fireEvent.contextMenu(line2.closest(".file-line, .code-line, .fc-row") ?? line2);
    const menu = await screen.findByRole("menu");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /查看第 2 行历史/ }));
    expect(onLineHistory).toHaveBeenCalledWith("src/app.ts", 2, 2, null);

    await fireEvent.contextMenu(line2.closest(".file-line, .code-line, .fc-row") ?? line2);
    const menu2 = await screen.findByRole("menu");
    await fireEvent.click(within(menu2).getByRole("menuitem", { name: "在外部编辑器中打开" }));
    expect(onOpenExternalEditor).toHaveBeenCalledWith("src/app.ts", 2);
  });

  it("BlamePane 支持 Shift+点击选择行区间并触发 onLineHistory", async () => {
    const alice: BlameCommit = {
      oid: OID_HEAD,
      author: "Alice",
      authorMail: "a@example.com",
      authorTime: 1_700_000_000,
      summary: "init",
      uncommitted: false,
      boundary: false,
      previousPath: null,
      previousOid: null,
      previousFile: null,
    };
    const blame: BlameView = {
      blame: {
        generation: 4,
        path: "src/app.ts",
        lines: 3,
        commits: [alice],
        ranges: [{ start: 1, count: 3, commit: 0, origStart: 1 }],
      },
      text: ["first line", "second line", "third line"],
      revision: OID_HEAD,
      ignoreRevsAvailable: false,
      options: { ignoreWhitespace: false, detectMoves: false, ignoreRevs: false },
    };
    mocks.blameView.mockResolvedValue(blame);
    const onLineHistory = vi.fn();

    render(BlamePane, {
      props: {
        repository: "/repo",
        path: "src/app.ts",
        revision: OID_HEAD,
        line: null,
        generation: 4,
        nextId: () => 35,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
        onOpenCommit: vi.fn(),
        onCopy: vi.fn(),
        onLineHistory,
      },
    });

    const row1 = (await screen.findByText("first line")).closest(".blame-line")!;
    const row3 = screen.getByText("third line").closest(".blame-line")!;
    await fireEvent.click(row1);
    await fireEvent.click(row3, { shiftKey: true });

    const historyBtn = screen.getByRole("button", { name: /1–3 行历史/ });
    await fireEvent.click(historyBtn);
    expect(onLineHistory).toHaveBeenCalledWith("src/app.ts", 1, 3, OID_HEAD);
  });
});

/* ========================================================================= */
/* R7: PatchModal                                                            */
/* ========================================================================= */
describe("R7 PatchModal：补丁导出与预检应用", () => {
  it("导出工作区/所选提交补丁并支持保存到文件与复制", async () => {
    const exported: PatchExportResult = {
      generation: 4,
      patchText: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n",
      fileCount: 1,
      byteLen: 64,
      note: "",
    };
    mocks.exportPatch
      .mockResolvedValueOnce(exported)
      .mockResolvedValueOnce({ ...exported, note: "已导出补丁至 /tmp/fix.patch。" });
    mocks.savePatchFile.mockResolvedValue("/tmp/fix.patch");
    const onNotice = vi.fn();

    render(PatchModal, {
      props: {
        opened: makeOpened(),
        initialTab: "export",
        initialExportSource: { kind: "worktree", paths: ["src/a.ts"] },
        disabled: false,
        nextId: () => 40,
        onClose: vi.fn(),
        onNotice,
      },
    });

    expect(document.querySelector("[data-patch-export-paths]")).toBeTruthy();
    expect(document.querySelector('[data-patch-panel="export"]')?.textContent).not.toContain("--staged");
    expect(document.querySelector('[data-patch-panel="export"]')?.textContent).not.toContain("format-patch");
    await fireEvent.click(screen.getByRole("button", { name: /生成补丁预览/ }));
    await waitFor(() =>
      expect(mocks.exportPatch).toHaveBeenCalledWith("/repo", { kind: "worktree", paths: ["src/a.ts"] }, null, 4, 40),
    );
    expect(screen.getByText(/diff --git a\/src\/a\.ts/)).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: /导出为 \.patch 文件/ }));
    await waitFor(() =>
      expect(mocks.exportPatch).toHaveBeenLastCalledWith("/repo", { kind: "worktree", paths: ["src/a.ts"] }, "/tmp/fix.patch", 4, 40),
    );
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("/tmp/fix.patch"));
  });

  it("应用补丁强制先只读预检，支持本机文件载入、three-way 冲突回退与冲突解决引导", async () => {
    mocks.pickPatchFile.mockResolvedValue("/tmp/incoming.patch");
    mocks.readPatchFile.mockResolvedValue({
      path: "/tmp/incoming.patch",
      content: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      byteLen: 55,
    });
    const preview: PatchApplyPreview = {
      generation: 4,
      canApplyClean: false,
      canApplyIndex: false,
      canApplyThreeWay: true,
      additions: 1,
      deletions: 1,
      files: [{ path: "src/a.ts", additions: 1, deletions: 1, binary: false }],
      note: "补丁无法干净应用，建议使用三方合并回退（--3way）。",
      errorDetail: null,
    };
    mocks.applyPatchPreview.mockResolvedValue(preview);
    const conflictRes: PatchApplyResult = {
      generation: 5,
      mode: "three-way",
      appliedFiles: ["src/a.ts"],
      hasConflicts: true,
      conflictPaths: ["src/a.ts"],
      snapshot: makeSnapshot([], 5),
      note: "存在 1 个冲突文件，请进入冲突解决。",
    };
    mocks.applyPatch.mockResolvedValue(conflictRes);
    const onSnapshot = vi.fn();
    const onOpenMerge = vi.fn();

    render(PatchModal, {
      props: {
        opened: makeOpened(),
        initialTab: "apply",
        disabled: false,
        nextId: () => 41,
        onClose: vi.fn(),
        onSnapshot,
        onOpenMerge,
      },
    });

    // 未预检前不能直接应用。
    const applyBtn = document.querySelector<HTMLButtonElement>("[data-patch-apply-submit]")!;
    expect(applyBtn.disabled).toBe(true);

    // 选择本机 .patch 文件后自动预检，因无法干净应用自动切到 three-way 模式。
    await fireEvent.click(screen.getByRole("button", { name: /选择 \.patch \/ \.diff 文件/ }));
    await waitFor(() => expect(mocks.applyPatchPreview).toHaveBeenCalled());
    const modeGroup = screen.getByRole("radiogroup", { name: "应用模式" });
    expect(modeGroup.textContent).not.toContain("--index");
    expect(modeGroup.textContent).not.toContain("--3way");
    const threeWayBtn = screen.getByRole("radio", { name: /允许三方合并回退/ });
    expect(threeWayBtn.getAttribute("aria-checked")).toBe("true");
    expect(applyBtn.disabled).toBe(false);

    await fireEvent.click(applyBtn);
    await waitFor(() => expect(mocks.applyPatch).toHaveBeenCalledWith("/repo", expect.stringContaining("+new"), "three-way", 4, 41));
    expect(onSnapshot).toHaveBeenCalledWith(conflictRes.snapshot);

    const mergeBtn = await screen.findByRole("button", { name: /进入冲突解决/ });
    await fireEvent.click(mergeBtn);
    expect(onOpenMerge).toHaveBeenCalledTimes(1);
  });

  it("损坏或无法应用的补丁阻断应用并显示错误提示", async () => {
    mocks.applyPatchPreview.mockResolvedValue({
      generation: 4,
      canApplyClean: false,
      canApplyIndex: false,
      canApplyThreeWay: false,
      additions: 0,
      deletions: 0,
      files: [],
      note: "无法应用该补丁。",
      errorDetail: "补丁格式损坏：缺少有效的 hunk 头",
    } satisfies PatchApplyPreview);

    render(PatchModal, {
      props: {
        opened: makeOpened(),
        initialTab: "apply",
        disabled: false,
        nextId: () => 42,
        onClose: vi.fn(),
      },
    });

    await fireEvent.input(screen.getByLabelText("补丁内容"), { target: { value: "corrupt patch" } });
    await fireEvent.click(screen.getByRole("button", { name: /预检补丁/ }));
    await waitFor(() => expect(screen.getByText(/补丁格式损坏/)).toBeTruthy());
    expect(document.querySelector<HTMLButtonElement>("[data-patch-apply-submit]")!.disabled).toBe(true);
  });

  it("应用补丁遇到远端 stale_state 时自动重新预检，不报红错", async () => {
    const cleanPreview: PatchApplyPreview = {
      generation: 4,
      canApplyClean: true,
      canApplyIndex: true,
      canApplyThreeWay: true,
      additions: 1,
      deletions: 0,
      files: [{ path: "src/a.ts", additions: 1, deletions: 0, binary: false }],
      note: "可干净应用。",
      errorDetail: null,
    };
    mocks.applyPatchPreview
      .mockResolvedValueOnce(cleanPreview)
      .mockResolvedValueOnce({ ...cleanPreview, generation: 5 });
    mocks.applyPatch.mockRejectedValueOnce({ code: "stale_state", message: "远端状态已变更", generation: 5 });

    render(PatchModal, {
      props: {
        opened: makeOpened(),
        initialTab: "apply",
        disabled: false,
        nextId: () => 43,
        onClose: vi.fn(),
      },
    });

    await fireEvent.input(screen.getByLabelText("补丁内容"), { target: { value: "diff --git a/a b/a\n+x\n" } });
    await fireEvent.click(screen.getByRole("button", { name: /预检补丁/ }));
    await waitFor(() => expect(document.querySelector<HTMLButtonElement>("[data-patch-apply-submit]")!.disabled).toBe(false));

    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-patch-apply-submit]")!);
    await waitFor(() => expect(mocks.applyPatchPreview).toHaveBeenCalledTimes(2));
    expect(screen.getByText(/仓库在预检后发生变化/)).toBeTruthy();
    expect(document.querySelector(".callout.error")).toBeNull();
  });
});

/* ========================================================================= */
/* R9 Hook: ConflictResolver external merge tool                             */
/* ========================================================================= */
describe("R9 ConflictResolver 外部合并工具入口", () => {
  it("提供「在外部合并工具打开」按钮并在点击时传递当前冲突文件路径", async () => {
    const view: ConflictView = {
      generation: 4,
      path: "src/conflict.ts",
      kind: "text",
      editable: true,
      ours: { present: true, binary: false, truncated: false, text: "ours\n", summary: "" },
      theirs: { present: true, binary: false, truncated: false, text: "theirs\n", summary: "" },
      result: { present: true, binary: false, truncated: false, text: "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\n", summary: "" },
      note: "",
    };
    const onOpenExternalMerge = vi.fn();

    render(ConflictResolver, {
      props: {
        view,
        disabled: false,
        currentLabel: "main",
        incomingLabel: "feat",
        onResolve: vi.fn(),
        onOpenExternalMerge,
      },
    });

    const btn = document.querySelector<HTMLButtonElement>("[data-external-merge-tool]")!;
    expect(btn).toBeTruthy();
    await fireEvent.click(btn);
    expect(onOpenExternalMerge).toHaveBeenCalledTimes(1);
  });
});

describe("R5 & R6 近期弹窗人话文案与内部名清理", () => {
  it("CommitWorktreeDiffModal 旧版 SSH 远端降级提示不暴露内部 RPC 名 commitWorktreeFileDiff", () => {
    mocks.remoteHasCapability.mockReturnValue(false);
    render(CommitWorktreeDiffModal, {
      props: {
        opened: {
          ...makeOpened(),
          summary: { name: "remote", path: "ssh://host1/srv/repo" },
        },
        commitOid: OID_HEAD,
        commitSummary: "feat: demo",
        relativePath: "src/app.ts",
        nextId: () => 50,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });
    const unsupported = document.querySelector("[data-cw-remote-unsupported]")!;
    expect(unsupported).toBeTruthy();
    expect(unsupported.textContent).toContain("升级远端组件");
    expect(unsupported.textContent).not.toContain("commitWorktreeFileDiff");
    expect(mocks.commitWorktreeFileDiff).not.toHaveBeenCalled();
  });

  it("MergeSetup 合并方式主标签不裸露 --no-ff 与 Squash，且保留提示说明", () => {
    render(MergeSetup, {
      props: {
        opened: makeOpened(),
        nextId: () => 51,
        onGeneration: vi.fn(),
        onFailure: vi.fn(),
        branches: [
          { name: "main", remote: false, current: true, upstream: null, worktree: null },
          { name: "feature", remote: false, current: false, upstream: null, worktree: null },
        ],
        current: "main",
        source: "feature",
        target: "main",
        mode: "merge",
        message: "Merge branch 'feature'",
        preview: {
          generation: 4,
          source: "feature",
          target: "main",
          headOid: OID_HEAD,
          dirty: false,
          localPaths: [],
          canStart: true,
          operation: "none",
          note: "可以直接快进。",
          current: "main",
          needsSwitch: false,
          incoming: 2,
          outgoing: 0,
          upToDate: false,
          fastForward: true,
          commits: [{ oid: OID_HEAD, parents: [], summary: "feat: demo", authorName: "Alice", authorEmail: "a@example.com", authoredAt: 1, labels: [] }],
          files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
          filesTotal: 1,
          conflictCheck: "clean",
          conflictPaths: [],
          blocker: null,
        },
        previewing: false,
        previewError: null,
        blocked: false,
        onSource: vi.fn(),
        onTarget: vi.fn(),
        onSwap: vi.fn(),
        onPick: vi.fn(),
        onMode: vi.fn(),
        onMessage: vi.fn(),
        onRecheck: vi.fn(),
        onOpenStash: vi.fn(),
      },
    });
    const modeGroup = screen.getByRole("radiogroup", { name: "方式" });
    expect(modeGroup.textContent).not.toContain("--no-ff");
    expect(modeGroup.textContent).not.toContain("Squash");
    const forceMerge = within(modeGroup).getByRole("radio", { name: "强制创建合并提交" });
    expect(forceMerge.getAttribute("title")).toContain("--no-ff");
    expect(document.querySelector(".merge-next")?.textContent).not.toContain("--no-ff");
  });
});
