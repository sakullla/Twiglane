import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { BranchRecord, BranchState, BranchTracking, OpenedRepository } from "../src/lib/types";

const api = vi.hoisted(() => ({
  branchState: vi.fn(),
  branchTracking: vi.fn(),
  switchBranch: vi.fn(),
  createBranch: vi.fn(),
  createBranchFrom: vi.fn(),
  renameBranch: vi.fn(),
  deleteBranch: vi.fn(),
  deleteRemoteBranch: vi.fn(),
  cancelRemote: vi.fn(),
  fetchBranches: vi.fn(),
  tagState: vi.fn(),
  openRepository: vi.fn(),
  repoHeads: vi.fn(),
  worktreeOverview: vi.fn(),
  removeWorktree: vi.fn(),
  createWorktree: vi.fn(),
  openLinkedWorktree: vi.fn(),
  linkedWorktreeHeads: vi.fn(),
}));

const pickDirectory = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api,
  pickDirectory,
  remoteHasCapability: () => true,
  remoteHasFeature: () => true,
}));

import BranchDialog from "../src/lib/components/BranchDialog.svelte";

const OID_MAIN = "1111111111111111111111111111111111111111";
const OID_MERGED = "2222222222222222222222222222222222222222";
const OID_GONE_UNMERGED = "3333333333333333333333333333333333333333";
const OID_SYNC = "4444444444444444444444444444444444444444";
const OID_WT = "5555555555555555555555555555555555555555";
const OID_CUR = "6666666666666666666666666666666666666666";

function makeSnapshot(generation = 4) {
  return {
    generation,
    branch: {
      name: "feature/current",
      detached: false,
      unborn: false,
      headOid: OID_CUR,
      upstream: "origin/feature/current",
      ahead: 0,
      behind: 0,
      liveRemoteChecked: false,
      remoteCheckedAtMs: null,
      remoteCheckStale: false,
    },
    files: [],
  };
}

function makeOpened(generation = 4): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation,
    snapshot: makeSnapshot(generation),
    draft: "",
    watchDegraded: false,
  };
}

const SAMPLE_BRANCHES: BranchRecord[] = [
  { name: "feature/current", remote: false, current: true, upstream: "origin/feature/current", worktree: null, targetOid: OID_CUR, merged: false },
  { name: "main", remote: false, current: false, upstream: "origin/main", worktree: null, targetOid: OID_MAIN, merged: false },
  { name: "feat/merged-done", remote: false, current: false, upstream: "origin/feat/merged-done", worktree: null, targetOid: OID_MERGED, merged: true },
  { name: "feat/gone-wip", remote: false, current: false, upstream: "origin/feat/gone-wip", worktree: null, targetOid: OID_GONE_UNMERGED, merged: false },
  { name: "fix/ahead-behind", remote: false, current: false, upstream: "origin/fix/ahead-behind", worktree: null, targetOid: OID_SYNC, merged: false },
  { name: "feat/in-worktree", remote: false, current: false, upstream: null, worktree: "/repo-wt", targetOid: OID_WT, merged: true },
  { name: "origin/main", remote: true, current: false, upstream: null, worktree: null, targetOid: OID_MAIN },
];

const SAMPLE_TRACKING: BranchTracking = {
  generation: 4,
  branches: [
    { name: "feature/current", upstream: "origin/feature/current", ahead: 0, behind: 0, gone: false },
    { name: "main", upstream: "origin/main", ahead: 0, behind: 0, gone: false },
    { name: "feat/merged-done", upstream: "origin/feat/merged-done", ahead: 0, behind: 0, gone: true },
    { name: "feat/gone-wip", upstream: "origin/feat/gone-wip", ahead: 2, behind: 0, gone: true },
    { name: "fix/ahead-behind", upstream: "origin/fix/ahead-behind", ahead: 3, behind: 1, gone: false },
  ],
};

function makeBranchState(branches: BranchRecord[] = SAMPLE_BRANCHES, generation = 4): BranchState {
  return {
    generation,
    branches,
    defaultBranch: "main",
    mergeBases: ["main", "origin/main"],
    snapshot: makeSnapshot(generation),
  };
}

function visibleRowNames(): string[] {
  return [...document.querySelectorAll<HTMLElement>(".branch-row")].map(
    (row) => row.querySelector(".lr-title span")?.textContent ?? "",
  );
}

import {
  BranchCleanupRunner,
  replaceBranchCleanupResult,
  retryBranchCleanupItem,
  type BranchCleanupDeleteFn,
} from "../src/lib/branch-cleanup";
import { classifyBranchCleanupCandidates, selectGoneCleanupNames, selectMergedCleanupNames } from "../src/lib/branches";
import type { BranchTrack } from "../src/lib/types";

function makeBranch(overrides: Partial<BranchRecord> & { name: string }): BranchRecord {
  return {
    remote: false,
    current: false,
    upstream: null,
    worktree: null,
    targetOid: "a".repeat(40),
    merged: false,
    ...overrides,
  };
}

function emptyBranchState(generation: number): BranchState {
  return {
    generation,
    branches: [],
    snapshot: {
      generation,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: "a".repeat(40),
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        liveRemoteChecked: false,
        remoteCheckedAtMs: null,
        remoteCheckStale: false,
      },
      files: [],
    },
  };
}

const branches: BranchRecord[] = [
  makeBranch({ name: "main", current: true, upstream: "origin/main", merged: false }),
  makeBranch({ name: "feat/merged", upstream: "origin/feat/merged", merged: true }),
  makeBranch({ name: "feat/gone-unmerged", upstream: "origin/feat/gone-unmerged", merged: false }),
  makeBranch({ name: "feat/gone-merged", upstream: "origin/feat/gone-merged", merged: true }),
  makeBranch({ name: "feat/ahead", upstream: "origin/feat/ahead", merged: false }),
  makeBranch({ name: "feat/behind", upstream: "origin/feat/behind", merged: false }),
  makeBranch({ name: "wt/occupied", worktree: "/tmp/wt-1", merged: true }),
  makeBranch({ name: "origin/main", remote: true, merged: true }),
];

const tracks: BranchTrack[] = [
  { name: "main", upstream: "origin/main", ahead: 0, behind: 0, gone: false },
  { name: "feat/merged", upstream: "origin/feat/merged", ahead: 0, behind: 0, gone: false },
  { name: "feat/gone-unmerged", upstream: "origin/feat/gone-unmerged", ahead: 0, behind: 0, gone: true },
  { name: "feat/gone-merged", upstream: "origin/feat/gone-merged", ahead: 0, behind: 0, gone: true },
  { name: "feat/ahead", upstream: "origin/feat/ahead", ahead: 2, behind: 0, gone: false },
  { name: "feat/behind", upstream: "origin/feat/behind", ahead: 0, behind: 3, gone: false },
  { name: "wt/occupied", upstream: null, ahead: 0, behind: 0, gone: false },
];

beforeEach(() => {
  vi.clearAllMocks();
  api.branchState.mockResolvedValue(makeBranchState());
  api.branchTracking.mockResolvedValue(SAMPLE_TRACKING);
  api.repoHeads.mockResolvedValue([]);
  api.worktreeOverview.mockResolvedValue({ items: [] });
});

afterEach(() => {
  cleanup();
});

it("批量清理分支：排除受保护分支，不强删，可取消剩余与单项重试", async () => {
  await runSteps([
    ["打开清理预览自动排除当前/默认主干/worktree 分支，支持快捷预设与未合入 gone 警示，取消不删任何分支", async () => {
      render(BranchDialog, {
        props: {
          opened: makeOpened(),
          disabled: false,
          branchGroups: false,
          onClose: vi.fn(),
          onBusy: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          nextId: () => 1,
        },
      });

      await waitFor(() => expect(visibleRowNames()).toHaveLength(6));
      await fireEvent.click(screen.getByRole("button", { name: "更多分支操作" }));
      await fireEvent.click(await screen.findByRole("menuitem", { name: /清理分支…/ }));

      const dialog = await screen.findByRole("dialog", { name: "清理本地分支" });
      // 受保护分支明确列出，且不在可选候选清单里
      const excludedBox = within(dialog).getByText(/受保护分支已自动排除/).closest("[data-branch-cleanup-excluded]")!;
      expect(excludedBox.textContent).toContain("feature/current");
      expect(excludedBox.textContent).toContain("main");
      expect(excludedBox.textContent).toContain("feat/in-worktree");

      const checkboxes = [...dialog.querySelectorAll<HTMLInputElement>("[data-branch-cleanup-item]")];
      expect(checkboxes.map((el) => el.dataset.branchCleanupItem)).toEqual([
        "feat/merged-done",
        "feat/gone-wip",
        "fix/ahead-behind",
      ]);
      // 展示短 OID 与未合入 gone 警示
      expect(dialog.textContent).toContain("2222222");
      const unmergedWarn = dialog.querySelector('[data-branch-cleanup-unmerged-warning="feat/gone-wip"]');
      expect(unmergedWarn?.textContent).toContain("含未合入提交，默认安全删除将拦截");

      // 快捷预设：勾选全部已合并
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-cleanup-preset="merged"]')!);
      expect(dialog.querySelector<HTMLInputElement>('[data-branch-cleanup-item="feat/merged-done"]')!.checked).toBe(true);
      expect(dialog.querySelector<HTMLInputElement>('[data-branch-cleanup-item="feat/gone-wip"]')!.checked).toBe(false);

      // 快捷预设：勾选全部上游已删除
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-cleanup-preset="gone"]')!);
      expect(dialog.querySelector<HTMLInputElement>('[data-branch-cleanup-item="feat/merged-done"]')!.checked).toBe(true);
      expect(dialog.querySelector<HTMLInputElement>('[data-branch-cleanup-item="feat/gone-wip"]')!.checked).toBe(true);
      expect(dialog.querySelector<HTMLInputElement>('[data-branch-cleanup-item="fix/ahead-behind"]')!.checked).toBe(false);

      // 快捷预设：清空选择
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-cleanup-preset="clear"]')!);
      expect(dialog.querySelector<HTMLButtonElement>("[data-branch-cleanup-confirm]")!.disabled).toBe(true);

      // 取消：零分支被删除
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-branch-cleanup-cancel]")!);
      expect(screen.queryByRole("dialog", { name: "清理本地分支" })).toBeNull();
      expect(api.deleteBranch).not.toHaveBeenCalled();
      expect(api.deleteRemoteBranch).not.toHaveBeenCalled();
    }],
    ["串行安全删除（恒 force=false、不删远程），未合入 gone 分支被安全拦截并支持单项重试", async () => {
      const afterMerged = makeBranchState(
        SAMPLE_BRANCHES.filter((b) => b.name !== "feat/merged-done"),
        5,
      );
      const afterRetry = makeBranchState(
        SAMPLE_BRANCHES.filter((b) => b.name !== "feat/merged-done" && b.name !== "feat/gone-wip"),
        6,
      );
      api.deleteBranch
        .mockResolvedValueOnce(afterMerged)
        .mockRejectedValueOnce({ code: "branch_unmerged", message: "error: not fully merged", generation: 5 })
        .mockResolvedValueOnce(afterRetry);

      const onSnapshot = vi.fn();
      const onGeneration = vi.fn();
      let reqSeq = 10;

      render(BranchDialog, {
        props: {
          opened: makeOpened(4),
          disabled: false,
          branchGroups: false,
          onClose: vi.fn(),
          onBusy: vi.fn(),
          onSnapshot,
          onGeneration,
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          nextId: () => reqSeq++,
        },
      });

      await waitFor(() => expect(visibleRowNames()).toHaveLength(6));
      await fireEvent.click(screen.getByRole("button", { name: "更多分支操作" }));
      await fireEvent.click(await screen.findByRole("menuitem", { name: /清理分支…/ }));

      const dialog = await screen.findByRole("dialog", { name: "清理本地分支" });
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-cleanup-preset="gone"]')!);
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-branch-cleanup-confirm]")!);

      // 等待结果报告
      await waitFor(() => expect(dialog.querySelector("[data-branch-cleanup-results]")).toBeTruthy());

      // 严格串行、force=false、推进 generation、不删远程
      expect(api.deleteBranch).toHaveBeenCalledTimes(2);
      expect(api.deleteBranch).toHaveBeenNthCalledWith(1, "/repo", "feat/merged-done", false, 4, expect.any(Number));
      expect(api.deleteBranch).toHaveBeenNthCalledWith(2, "/repo", "feat/gone-wip", false, 5, expect.any(Number));
      expect(api.deleteRemoteBranch).not.toHaveBeenCalled();

      const okItem = dialog.querySelector('[data-branch-cleanup-result="feat/merged-done"]');
      expect(okItem?.getAttribute("data-status")).toBe("ok");
      const failedItem = dialog.querySelector('[data-branch-cleanup-result="feat/gone-wip"]');
      expect(failedItem?.getAttribute("data-status")).toBe("failed");
      expect(failedItem?.textContent).toContain("分支含未合入提交，未强制删除");
      expect(onSnapshot).toHaveBeenCalledWith(afterMerged.snapshot);
      expect(onGeneration).toHaveBeenCalledWith(5);

      // 单项重试失败的分支（同样 force=false）
      const retryBtn = dialog.querySelector<HTMLButtonElement>('[data-branch-cleanup-retry="feat/gone-wip"]')!;
      await fireEvent.click(retryBtn);

      await waitFor(() => {
        const updated = dialog.querySelector('[data-branch-cleanup-result="feat/gone-wip"]');
        expect(updated?.getAttribute("data-status")).toBe("ok");
      });
      expect(api.deleteBranch).toHaveBeenNthCalledWith(3, "/repo", "feat/gone-wip", false, 5, expect.any(Number));
      expect(api.deleteRemoteBranch).not.toHaveBeenCalled();
    }],
    ["执行中点击取消剩余会停止后续删除并将未执行分支标为已取消", async () => {
      let resolveFirst!: (value: BranchState) => void;
      api.deleteBranch.mockImplementationOnce(
        () =>
          new Promise<BranchState>((resolve) => {
            resolveFirst = resolve;
          }),
      );

      render(BranchDialog, {
        props: {
          opened: makeOpened(4),
          disabled: false,
          branchGroups: false,
          onClose: vi.fn(),
          onBusy: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          nextId: () => 1,
        },
      });

      await waitFor(() => expect(visibleRowNames()).toHaveLength(6));
      await fireEvent.click(screen.getByRole("button", { name: "更多分支操作" }));
      await fireEvent.click(await screen.findByRole("menuitem", { name: /清理分支…/ }));

      const dialog = await screen.findByRole("dialog", { name: "清理本地分支" });
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-cleanup-preset="gone"]')!);
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-branch-cleanup-confirm]")!);

      // 运行中出现进度与取消剩余按钮
      const abortBtn = await waitFor(() => {
        const btn = dialog.querySelector<HTMLButtonElement>("[data-branch-cleanup-abort]");
        expect(btn).toBeTruthy();
        return btn!;
      });
      await fireEvent.click(abortBtn);

      resolveFirst(
        makeBranchState(
          SAMPLE_BRANCHES.filter((b) => b.name !== "feat/merged-done"),
          5,
        ),
      );

      await waitFor(() => expect(dialog.querySelector("[data-branch-cleanup-results]")).toBeTruthy());
      expect(api.deleteBranch).toHaveBeenCalledTimes(1);
      expect(dialog.querySelector('[data-branch-cleanup-result="feat/merged-done"]')?.getAttribute("data-status")).toBe("ok");
      expect(dialog.querySelector('[data-branch-cleanup-result="feat/gone-wip"]')?.getAttribute("data-status")).toBe("cancelled");
    }],
    ["classifyBranchCleanupCandidates 强制排除当前分支、主干分支与 worktree 占用分支，并标记未合入 gone 警告", () => {
      const extraBranches: BranchRecord[] = [
        ...branches,
        makeBranch({ name: "develop", merged: true }),
      ];

      const result = classifyBranchCleanupCandidates(
        extraBranches,
        tracks,
        new Set(["main", "origin/main", "develop"]),
      );

      expect(result.excluded.current.map((b) => b.name)).toEqual(["main"]);
      expect(result.excluded.main.map((b) => b.name)).toEqual(["main", "develop"]);
      expect(result.excluded.worktree.map((b) => b.name)).toEqual(["wt/occupied"]);

      const candidateNames = result.candidates.map((c) => c.name);
      expect(candidateNames).toEqual([
        "feat/merged",
        "feat/gone-unmerged",
        "feat/gone-merged",
        "feat/ahead",
        "feat/behind",
      ]);
      expect(candidateNames).not.toContain("main");
      expect(candidateNames).not.toContain("develop");
      expect(candidateNames).not.toContain("wt/occupied");
      expect(candidateNames).not.toContain("origin/main");

      const goneUnmerged = result.candidates.find((c) => c.name === "feat/gone-unmerged");
      expect(goneUnmerged).toMatchObject({
        merged: false,
        gone: true,
        unmergedGoneWarning: true,
      });

      const goneMerged = result.candidates.find((c) => c.name === "feat/gone-merged");
      expect(goneMerged).toMatchObject({
        merged: true,
        gone: true,
        unmergedGoneWarning: false,
      });

      const ahead = result.candidates.find((c) => c.name === "feat/ahead");
      expect(ahead).toMatchObject({ ahead: 2, behind: 0, gone: false, unmergedGoneWarning: false });

      expect(selectMergedCleanupNames(result.candidates)).toEqual(["feat/merged", "feat/gone-merged"]);
      expect(selectGoneCleanupNames(result.candidates)).toEqual(["feat/gone-unmerged", "feat/gone-merged"]);
    }],
    ["支持失败项单独重试并原地更新结果与代次，且重试仍严格使用 force=false", async () => {
      let reqSeq = 0;
      let shouldFail = true;
      const deleteBranch = vi.fn<BranchCleanupDeleteFn>(async (_repo, name, confirmUnmerged, generation) => {
        expect(confirmUnmerged).toBe(false);
        if (name === "feat/flaky" && shouldFail) {
          shouldFail = false;
          throw { code: "stale", message: "状态已过期，请重试。", generation: generation + 2 };
        }
        return emptyBranchState(generation + 1);
      });

      const runner = new BranchCleanupRunner({
        repoPath: "/repo",
        names: ["feat/flaky"],
        generation: 1,
        nextRequestId: () => ++reqSeq,
        deleteBranch,
      });

      const first = await runner.run();
      expect(first.generation).toBe(3);
      expect(first.results[0]).toMatchObject({ name: "feat/flaky", status: "failed", code: "stale" });

      const retried = await runner.retryItem("feat/flaky");
      expect(retried).toEqual({ name: "feat/flaky", status: "ok" });
      expect(runner.generation).toBe(4);
      expect(runner.results).toEqual([{ name: "feat/flaky", status: "ok" }]);

      // 独立重试函数 + replaceBranchCleanupResult
      const standalone = await retryBranchCleanupItem({
        repoPath: "/repo",
        name: "feat/other",
        generation: 4,
        nextRequestId: () => ++reqSeq,
        deleteBranch: async (_r, _n, confirmUnmerged, gen) => {
          expect(confirmUnmerged).toBe(false);
          return emptyBranchState(gen + 1);
        },
      });
      expect(standalone.result).toEqual({ name: "feat/other", status: "ok" });
      expect(standalone.generation).toBe(5);
      expect(
        replaceBranchCleanupResult(
          [{ name: "feat/other", status: "failed", reason: "lock" }],
          standalone.result,
        ),
      ).toEqual([{ name: "feat/other", status: "ok" }]);
    }],
  ]);
}, 5 * STEP_TIMEOUT);
