import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type {
  FileChange,
  OpenedRepository,
  PatchApplyPreview,
  PatchApplyResult,
  ResetPreview,
  ResetResult,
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
import PatchModal from "../src/lib/components/PatchModal.svelte";

const OID_HEAD = "a".repeat(40);
const OID_TARGET = "b".repeat(40);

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

it("重置：三种模式、--hard 二次确认、阻断与过期重读", async () => {
  await runSteps([
    ["展示 soft/mixed/hard 预览与受影响提交，切换模式更新影响说明，非脏态可直接执行", async () => {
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
    }],
    ["脏工作区选择 --hard 强制二次强确认并要求显式勾选；取消不写入，勾选确认才执行", async () => {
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
    }],
    ["写锁内发现脏态（dirty_hard_confirmation_required）时拦截并重新读取预览且要求强确认", async () => {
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
    }],
    ["游离 HEAD 或阻断预览时展示阻断告警并隐藏执行模式选择", async () => {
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
    }],
    ["远端返回 stale_state 时走中性重读预览流程，不显示红色错误横幅", async () => {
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
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("应用补丁：先预检，损坏阻断，过期重新预检", async () => {
  await runSteps([
    ["应用补丁强制先只读预检，支持本机文件载入、three-way 冲突回退与冲突解决引导", async () => {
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
    }],
    ["损坏或无法应用的补丁阻断应用并显示错误提示", async () => {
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
    }],
    ["应用补丁遇到远端 stale_state 时自动重新预检，不报红错", async () => {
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
    }],
  ]);
}, 3 * STEP_TIMEOUT);
