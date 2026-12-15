// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  BRANCH_UNMERGED_SAFE_MESSAGE,
  BranchCleanupRunner,
  formatBranchCleanupFailure,
  replaceBranchCleanupResult,
  retryBranchCleanupItem,
  summarizeBranchCleanup,
  type BranchCleanupDeleteFn,
} from "../src/lib/branch-cleanup";
import {
  classifyBranchCleanupCandidates,
  filterLocalBranchesByStatus,
  selectGoneCleanupNames,
  selectMergedCleanupNames,
  trackingMap,
} from "../src/lib/branches";
import type { BranchRecord, BranchState, BranchTrack } from "../src/lib/types";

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

function makeBranchState(generation: number): BranchState {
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

describe("branches：本地分支状态筛选与批量清理分类", () => {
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

  it("filterLocalBranchesByStatus 准确筛选 all / merged / gone / sync 且始终排除远程分支", () => {
    const map = trackingMap(tracks);

    expect(filterLocalBranchesByStatus(branches, map, "all").map((b) => b.name)).toEqual([
      "main",
      "feat/merged",
      "feat/gone-unmerged",
      "feat/gone-merged",
      "feat/ahead",
      "feat/behind",
      "wt/occupied",
    ]);

    expect(filterLocalBranchesByStatus(branches, tracks, "merged").map((b) => b.name)).toEqual([
      "feat/merged",
      "feat/gone-merged",
      "wt/occupied",
    ]);

    expect(filterLocalBranchesByStatus(branches, map, "gone").map((b) => b.name)).toEqual([
      "feat/gone-unmerged",
      "feat/gone-merged",
    ]);

    expect(filterLocalBranchesByStatus(branches, map, "sync").map((b) => b.name)).toEqual([
      "feat/ahead",
      "feat/behind",
    ]);

    // tracking 缺失时不崩溃，sync 与 gone 返回空列表。
    expect(filterLocalBranchesByStatus(branches, null, "gone")).toEqual([]);
    expect(filterLocalBranchesByStatus(branches, undefined, "sync")).toEqual([]);
  });

  it("classifyBranchCleanupCandidates 强制排除当前分支、主干分支与 worktree 占用分支，并标记未合入 gone 警告", () => {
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
  });
});

describe("branch-cleanup：串行安全清理执行器", () => {
  it("严格串行且仅以 force=false 删除本地分支，逐步推进 generation 并映射 branch_unmerged 说明", async () => {
    let activeCalls = 0;
    let maxConcurrency = 0;
    let reqSeq = 100;
    const statesSeen: number[] = [];

    const deleteBranch = vi.fn<BranchCleanupDeleteFn>(async (_repo, name, confirmUnmerged, generation) => {
      expect(confirmUnmerged).toBe(false);
      activeCalls += 1;
      maxConcurrency = Math.max(maxConcurrency, activeCalls);
      await Promise.resolve();
      activeCalls -= 1;

      if (name === "feat/unmerged-gone") {
        throw { code: "branch_unmerged", message: "The branch 'feat/unmerged-gone' is not fully merged." };
      }
      return makeBranchState(generation + 1);
    });

    const runner = new BranchCleanupRunner({
      repoPath: "/repo",
      names: ["feat/a", "feat/unmerged-gone", "feat/b", "feat/a"],
      generation: 10,
      nextRequestId: () => ++reqSeq,
      deleteBranch,
      onState: (state) => statesSeen.push(state.generation),
    });

    const progress: Array<[number, number, string | null]> = [];
    const outcome = await runner.run((done, total, current) => {
      progress.push([done, total, current]);
    });

    expect(maxConcurrency).toBe(1);
    expect(deleteBranch).toHaveBeenCalledTimes(3);
    expect(deleteBranch.mock.calls[0]).toEqual(["/repo", "feat/a", false, 10, 101]);
    expect(deleteBranch.mock.calls[1]).toEqual(["/repo", "feat/unmerged-gone", false, 11, 102]);
    expect(deleteBranch.mock.calls[2]).toEqual(["/repo", "feat/b", false, 11, 103]);

    expect(outcome.kind).toBe("done");
    expect(outcome.generation).toBe(12);
    expect(statesSeen).toEqual([11, 12]);
    expect(outcome.results).toEqual([
      { name: "feat/a", status: "ok" },
      {
        name: "feat/unmerged-gone",
        status: "failed",
        code: "branch_unmerged",
        reason: BRANCH_UNMERGED_SAFE_MESSAGE,
      },
      { name: "feat/b", status: "ok" },
    ]);
    expect(summarizeBranchCleanup(outcome.results)).toEqual({ ok: 2, failed: 1, cancelled: 0 });
    expect(progress[0]).toEqual([0, 3, null]);
    expect(progress.at(-1)).toEqual([3, 3, null]);
  });

  it("支持执行期间取消：当前步骤完成后停止，未执行的分支标记为 cancelled", async () => {
    let reqSeq = 0;
    let runner!: BranchCleanupRunner;
    const deleteBranch = vi.fn<BranchCleanupDeleteFn>(async (_repo, name, confirmUnmerged, generation) => {
      expect(confirmUnmerged).toBe(false);
      if (name === "feat/1") {
        runner.cancel();
      }
      return makeBranchState(generation + 1);
    });

    runner = new BranchCleanupRunner({
      repoPath: "/repo",
      names: ["feat/1", "feat/2", "feat/3"],
      generation: 5,
      nextRequestId: () => ++reqSeq,
      deleteBranch,
    });

    const outcome = await runner.run();
    expect(outcome.kind).toBe("cancelled");
    expect(deleteBranch).toHaveBeenCalledTimes(1);
    expect(outcome.results).toEqual([
      { name: "feat/1", status: "ok" },
      { name: "feat/2", status: "cancelled", reason: "已取消" },
      { name: "feat/3", status: "cancelled", reason: "已取消" },
    ]);
    expect(summarizeBranchCleanup(outcome.results)).toEqual({ ok: 1, failed: 0, cancelled: 2 });
  });

  it("支持失败项单独重试并原地更新结果与代次，且重试仍严格使用 force=false", async () => {
    let reqSeq = 0;
    let shouldFail = true;
    const deleteBranch = vi.fn<BranchCleanupDeleteFn>(async (_repo, name, confirmUnmerged, generation) => {
      expect(confirmUnmerged).toBe(false);
      if (name === "feat/flaky" && shouldFail) {
        shouldFail = false;
        throw { code: "stale", message: "状态已过期，请重试。", generation: generation + 2 };
      }
      return makeBranchState(generation + 1);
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
        return makeBranchState(gen + 1);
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
  });

  it("formatBranchCleanupFailure 区分 branch_unmerged 与一般错误", () => {
    expect(formatBranchCleanupFailure({ code: "branch_unmerged", message: "raw git msg" })).toEqual({
      code: "branch_unmerged",
      reason: BRANCH_UNMERGED_SAFE_MESSAGE,
    });
    expect(formatBranchCleanupFailure({ code: "busy", message: "仓库正忙" })).toEqual({
      code: "busy",
      reason: "仓库正忙",
    });
  });
});
