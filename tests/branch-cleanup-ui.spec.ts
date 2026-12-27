import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("R3 BranchDialog：跟踪状态、状态筛选与本地分支安全批量清理", () => {
  it("并发加载 branchTracking（支持 1 次 stale 重试）并在本地分支行展示上游已删除与 ↑/↓ 徽标", async () => {
    api.branchTracking
      .mockRejectedValueOnce({ code: "stale", message: "stale", generation: 5 })
      .mockResolvedValueOnce({ ...SAMPLE_TRACKING, generation: 5 });

    let reqSeq = 1;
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
        nextId: () => reqSeq++,
      },
    });

    await waitFor(() => expect(api.branchTracking).toHaveBeenCalledTimes(2));
    expect(api.branchTracking).toHaveBeenNthCalledWith(1, "/repo", 4, expect.any(Number));
    expect(api.branchTracking).toHaveBeenNthCalledWith(2, "/repo", 5, expect.any(Number));

    await waitFor(() => {
      const goneRow = [...document.querySelectorAll<HTMLElement>(".branch-row")].find(
        (r) => r.querySelector(".lr-title span")?.textContent === "feat/gone-wip",
      );
      expect(goneRow?.querySelector("[data-branch-gone]")?.textContent).toBe("上游已删除");
      expect(goneRow?.querySelector("[data-branch-sync]")?.textContent).toContain("↑2");
    });

    const syncRow = [...document.querySelectorAll<HTMLElement>(".branch-row")].find(
      (r) => r.querySelector(".lr-title span")?.textContent === "fix/ahead-behind",
    );
    expect(syncRow?.querySelector("[data-branch-sync]")?.textContent).toContain("↑3");
    expect(syncRow?.querySelector("[data-branch-sync]")?.textContent).toContain("↓1");
  });

  it("branchTracking 失败时不阻塞分支列表也不上报 onFailure，仅展示非阻塞降级提示", async () => {
    api.branchTracking.mockRejectedValue(new Error("git for-each-ref failed"));
    const onFailure = vi.fn();

    render(BranchDialog, {
      props: {
        opened: makeOpened(),
        disabled: false,
        branchGroups: false,
        onClose: vi.fn(),
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure,
        onNotice: vi.fn(),
        nextId: () => 1,
      },
    });

    await waitFor(() => expect(visibleRowNames()).toContain("main"));
    expect(await screen.findByText(/上游同步状态暂不可用/)).toBeTruthy();
    expect(document.querySelector("[data-branch-tracking-unavailable]")).toBeTruthy();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("本地分支状态筛选（全部/已合并/上游已删除/有待同步）准确且可与关键词搜索叠加", async () => {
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

    // 已合并
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-branch-filter="merged"]')!);
    expect(visibleRowNames()).toEqual(["feat/merged-done", "feat/in-worktree"]);

    // 上游已删除
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-branch-filter="gone"]')!);
    expect(visibleRowNames()).toEqual(["feat/merged-done", "feat/gone-wip"]);

    // 叠加搜索词
    await fireEvent.input(screen.getByLabelText("搜索分支"), { target: { value: "wip" } });
    expect(visibleRowNames()).toEqual(["feat/gone-wip"]);

    // 清除搜索后切到有待同步
    await fireEvent.input(screen.getByLabelText("搜索分支"), { target: { value: "" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-branch-filter="sync"]')!);
    expect(visibleRowNames()).toEqual(["feat/gone-wip", "fix/ahead-behind"]);

    // 切回全部
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-branch-filter="all"]')!);
    expect(visibleRowNames()).toHaveLength(6);
  });

  it("存在进行中操作（merge/rebase）或禁用态时禁用「清理分支…」并说明原因", async () => {
    render(BranchDialog, {
      props: {
        opened: makeOpened(),
        disabled: false,
        operation: "rebase",
        branchGroups: false,
        onClose: vi.fn(),
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        nextId: () => 1,
      },
    });

    await waitFor(() => expect(visibleRowNames()).toContain("main"));
    await fireEvent.click(screen.getByRole("button", { name: "更多分支操作" }));
    const cleanupItem = await screen.findByRole("menuitem", { name: /清理分支…/ });
    expect(cleanupItem.getAttribute("aria-disabled")).toBe("true");
    expect(cleanupItem.textContent! + (cleanupItem.getAttribute("title") ?? "")).toContain("rebase");
  });

  it("打开清理预览自动排除当前/默认主干/worktree 分支，支持快捷预设与未合入 gone 警示，取消不删任何分支", async () => {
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
  });

  it("串行安全删除（恒 force=false、不删远程），未合入 gone 分支被安全拦截并支持单项重试", async () => {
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
  });

  it("执行中点击取消剩余会停止后续删除并将未执行分支标为已取消", async () => {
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
  });
});
