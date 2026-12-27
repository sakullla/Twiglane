import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type {
  BranchRecord,
  BranchState,
  OpenedRepository,
  StashState,
  SwitchWithStashResult,
} from "../src/lib/types";

const api = vi.hoisted(() => ({
  branchList: vi.fn(),
  branchTracking: vi.fn(),
  branchState: vi.fn(),
  tagState: vi.fn(),
  repoHeads: vi.fn(),
  linkedWorktreeHeads: vi.fn(),
  switchBranch: vi.fn(),
  trackRemoteAs: vi.fn(),
  stashState: vi.fn(),
  switchBranchWithStash: vi.fn(),
  applyStash: vi.fn(),
  popStash: vi.fn(),
  stashBranch: vi.fn(),
  deleteStash: vi.fn(),
  stashDetail: vi.fn(),
  stashFileDiff: vi.fn(),
}));

const remoteHasCapability = vi.hoisted(() => vi.fn((_key: string, _cap: string) => true));
const pickDirectory = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api,
  remoteHasCapability,
  pickDirectory,
}));

import BranchSwitcher from "../src/lib/components/BranchSwitcher.svelte";

const STASH_OID = "9".repeat(40);
const HEAD_OID = "a".repeat(40);

function makeOpened(overrides: Partial<OpenedRepository> = {}): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 4,
    snapshot: {
      generation: 4,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: HEAD_OID,
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        liveRemoteChecked: false,
        remoteCheckedAtMs: null,
        remoteCheckStale: false,
      },
      files: [
        { path: "src/app.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
        { path: "notes.tmp", originalPath: null, staged: "none", unstaged: "added", untracked: true, unmerged: false },
      ],
    },
    draft: "",
    watchDegraded: false,
    ...overrides,
  };
}

const branches: BranchRecord[] = [
  { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
  { name: "feature", remote: false, current: false, upstream: "origin/feature", worktree: null },
];

function makeStashState(includeUntracked: boolean, generation = 5): StashState {
  return {
    generation,
    preview: {
      trackedCount: 1,
      untrackedCount: 1,
      ignoredCount: 0,
      trackedPaths: ["src/app.ts"],
      untrackedPaths: ["notes.tmp"],
      ignoredPaths: [],
      includeUntracked,
      willSaveCount: includeUntracked ? 2 : 1,
      willSavePaths: includeUntracked ? ["src/app.ts", "notes.tmp"] : ["src/app.ts"],
      canSave: true,
      summary: includeUntracked ? "将临时保存 2 个文件" : "将临时保存 1 个文件",
    },
    records: [],
    snapshot: makeOpened().snapshot,
  };
}

function makeBranchState(branchName: string, generation = 6): BranchState {
  const base = makeOpened({ generation });
  return {
    generation,
    branches: branches.map((b) => ({ ...b, current: b.name === branchName })),
    snapshot: {
      ...base.snapshot,
      generation,
      branch: { ...base.snapshot.branch, name: branchName },
      files: [],
    },
  };
}

function makeSwitchResult(extra: Partial<SwitchWithStashResult> = {}): SwitchWithStashResult {
  const branchState = makeBranchState("feature", 6);
  return {
    generation: 6,
    branchState,
    snapshot: branchState.snapshot,
    stashOid: STASH_OID,
    mode: "keep",
    applied: false,
    kept: true,
    conflicted: false,
    conflictPaths: [],
    note: "已临时保存改动并切换到 feature。",
    ...extra,
  };
}

function makeAnchor(): HTMLElement {
  const el = document.createElement("button");
  el.getBoundingClientRect = () => ({ left: 20, top: 20, right: 140, bottom: 48, width: 120, height: 28, x: 20, y: 20, toJSON: () => ({}) });
  document.body.appendChild(el);
  return el;
}

beforeEach(() => {
  vi.clearAllMocks();
  remoteHasCapability.mockReturnValue(true);
  api.branchList.mockResolvedValue({ generation: 4, branches });
  api.branchTracking.mockResolvedValue({ generation: 4, branches: [] });
  api.branchState.mockResolvedValue(makeBranchState("main", 4));
  api.tagState.mockResolvedValue({ generation: 4, tags: [], snapshot: makeOpened().snapshot });
  api.repoHeads.mockResolvedValue([]);
  api.linkedWorktreeHeads.mockResolvedValue([]);
  api.stashState.mockImplementation((_path: string, includeUntracked: boolean) =>
    Promise.resolve(makeStashState(includeUntracked, 5)),
  );
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

it("储藏并切换：成功、冲突保留储藏、取消或过期不写、阻断状态", async () => {
  await runSteps([
    ["捕获 local_changes 后就地展开暂存并切换卡片，支持 keep 模式并正常关闭", async () => {
      api.switchBranch.mockRejectedValueOnce({ code: "local_changes", message: "当前工作区存在未提交改动，切换分支被拦截。", generation: 4 });
      api.switchBranchWithStash.mockResolvedValueOnce(makeSwitchResult({ mode: "keep", applied: false }));

      const onSnapshot = vi.fn();
      const onClose = vi.fn();
      const onNotice = vi.fn();
      const onStashSwitchResult = vi.fn();

      render(BranchSwitcher, {
        props: {
          anchor: makeAnchor(),
          opened: makeOpened(),
          blockedReason: null,
          nextId: () => 1,
          onBusy: vi.fn(),
          onGeneration: vi.fn(),
          onSnapshot,
          onFailure: vi.fn(),
          onNotice,
          onCommand: vi.fn(),
          onCreateBranch: vi.fn(),
          onStashSwitchResult,
          onClose,
        },
      });

      const featureOpt = await screen.findByText("feature");
      await fireEvent.click(featureOpt);

      const card = await screen.findByRole("region", { name: "临时保存改动并切换分支" });
      expect(card.textContent).toContain("临时保存改动并切换到 feature");
      expect(card.textContent).not.toContain("暂存");
      expect(card.textContent).not.toContain("储藏");
      expect(card.textContent).not.toContain("Apply");
      await waitFor(() => expect(api.stashState).toHaveBeenCalledWith("/repo", false, 4, 1));
      expect(card.textContent).toContain("已跟踪 1 个");
      expect(card.textContent).toContain("src/app.ts");

      const confirmBtn = card.querySelector("[data-stash-switch-confirm]") as HTMLButtonElement;
      expect(confirmBtn.textContent?.trim()).toBe("临时保存并切换");
      await waitFor(() => expect(confirmBtn.disabled).toBe(false));
      await fireEvent.click(confirmBtn);

      await waitFor(() =>
        expect(api.switchBranchWithStash).toHaveBeenCalledWith("/repo", "feature", null, "keep", false, 5, 1),
      );
      expect(onSnapshot).toHaveBeenCalled();
      expect(onStashSwitchResult).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    }],
    ["未跟踪文件冲突默认勾选包含未跟踪，apply 带回冲突时保留储藏并提供打开冲突解决入口", async () => {
      api.switchBranch.mockRejectedValueOnce({
        code: "local_changes",
        message: "存在未跟踪文件 notes.tmp 将被目标分支覆盖。",
        generation: 4,
      });
      api.switchBranchWithStash.mockResolvedValueOnce(
        makeSwitchResult({
          mode: "apply",
          applied: true,
          kept: true,
          conflicted: true,
          conflictPaths: ["src/app.ts"],
          note: "已切换到 feature，带回改动时产生冲突，原临时保存记录已保留。",
        }),
      );

      const onOpenMerge = vi.fn();
      const onClose = vi.fn();

      render(BranchSwitcher, {
        props: {
          anchor: makeAnchor(),
          opened: makeOpened(),
          blockedReason: null,
          nextId: () => 1,
          onBusy: vi.fn(),
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          onCommand: vi.fn(),
          onCreateBranch: vi.fn(),
          onOpenMerge,
          onClose,
        },
      });

      await fireEvent.click(await screen.findByText("feature"));
      const card = await screen.findByRole("region", { name: "临时保存改动并切换分支" });
      await waitFor(() => expect(api.stashState).toHaveBeenCalledWith("/repo", true, 4, 1));

      const untrackedCheckbox = card.querySelector("[data-stash-switch-untracked]") as HTMLInputElement;
      expect(untrackedCheckbox.checked).toBe(true);
      expect(card.textContent).toContain("检测到未跟踪文件冲突");

      const applyRadio = card.querySelector('[data-stash-switch-mode="apply"]') as HTMLInputElement;
      await fireEvent.click(applyRadio);

      const confirmBtn = card.querySelector("[data-stash-switch-confirm]") as HTMLButtonElement;
      expect(confirmBtn.textContent?.trim()).toBe("临时保存并带回改动");
      await waitFor(() => expect(confirmBtn.disabled).toBe(false));
      await fireEvent.click(confirmBtn);

      await waitFor(() =>
        expect(api.switchBranchWithStash).toHaveBeenCalledWith("/repo", "feature", null, "apply", true, 5, 1),
      );
      expect(card.textContent).toContain("原临时保存记录");
      expect(card.textContent).not.toContain("储藏");
      expect(card.textContent).toContain("9999999");
      expect(card.textContent).toContain("src/app.ts");
      expect(onClose).not.toHaveBeenCalled();

      const resolveBtn = card.querySelector("[data-stash-switch-resolve]") as HTMLButtonElement;
      await fireEvent.click(resolveBtn);
      expect(onOpenMerge).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    }],
    ["取消确认、草稿关卡拒绝或代次过期时不写入，过期时提示重新核对", async () => {
      api.switchBranch.mockRejectedValue({ code: "local_changes", message: "本地有未提交改动", generation: 4 });
      const beforeStashSwitch = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      api.switchBranchWithStash.mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化", generation: 7 });

      render(BranchSwitcher, {
        props: {
          anchor: makeAnchor(),
          opened: makeOpened(),
          blockedReason: null,
          nextId: () => 1,
          onBusy: vi.fn(),
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          onCommand: vi.fn(),
          onCreateBranch: vi.fn(),
          beforeStashSwitch,
          onClose: vi.fn(),
        },
      });

      await fireEvent.click(await screen.findByText("feature"));
      const card = await screen.findByRole("region", { name: "临时保存改动并切换分支" });
      const confirmBtn = card.querySelector("[data-stash-switch-confirm]") as HTMLButtonElement;
      await waitFor(() => expect(confirmBtn.disabled).toBe(false));

      // 草稿关卡返回 false -> 不写入
      await fireEvent.click(confirmBtn);
      expect(beforeStashSwitch).toHaveBeenCalledTimes(1);
      expect(api.switchBranchWithStash).not.toHaveBeenCalled();

      // 第二次通过草稿关卡，后端返回 stale -> 提示重新核对并重读预览
      await fireEvent.click(confirmBtn);
      await waitFor(() => expect(card.querySelector("[data-stash-switch-stale]")).toBeTruthy());
      expect(card.textContent).toContain("仓库在预览后已发生变化");
      expect(card.textContent).not.toContain("未暂存");

      // 点击取消 -> 卡片关闭，不再触发写入
      await fireEvent.click(card.querySelector("[data-stash-switch-cancel]") as HTMLButtonElement);
      expect(screen.queryByRole("region", { name: "临时保存改动并切换分支" })).toBeNull();
      expect(api.switchBranchWithStash).toHaveBeenCalledTimes(1);
    }],
    ["存在进行中操作（merge/bisect）、未合并冲突或空仓时不进入临时保存并切换流；预览无可保存改动时禁用确认并给出提示", async () => {
      // 1. 进行中的 merge：即使后端返回 local_changes 也不展开临时保存并切换，按普通失败上报
      api.switchBranch.mockRejectedValueOnce({ code: "local_changes", message: "合并进行中无法切换", generation: 4 });
      const onFailure = vi.fn();
      const mergeView = render(BranchSwitcher, {
        props: {
          anchor: makeAnchor(),
          opened: makeOpened(),
          blockedReason: null,
          operation: "merge",
          nextId: () => 1,
          onBusy: vi.fn(),
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure,
          onNotice: vi.fn(),
          onCommand: vi.fn(),
          onCreateBranch: vi.fn(),
          onClose: vi.fn(),
        },
      });
      await fireEvent.click(await screen.findByText("feature"));
      await waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("region", { name: "临时保存改动并切换分支" })).toBeNull();
      mergeView.unmount();

      // 2. 存在未合并冲突文件：不进入临时保存并切换流
      api.switchBranch.mockRejectedValueOnce({ code: "local_changes", message: "存在未解决冲突", generation: 4 });
      const onFailureConflict = vi.fn();
      const conflictView = render(BranchSwitcher, {
        props: {
          anchor: makeAnchor(),
          opened: makeOpened({
            snapshot: {
              ...makeOpened().snapshot,
              files: [{ path: "c.ts", originalPath: null, staged: "unmerged", unstaged: "unmerged", untracked: false, unmerged: true }],
            },
          }),
          blockedReason: null,
          operation: "none",
          nextId: () => 1,
          onBusy: vi.fn(),
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: onFailureConflict,
          onNotice: vi.fn(),
          onCommand: vi.fn(),
          onCreateBranch: vi.fn(),
          onClose: vi.fn(),
        },
      });
      await fireEvent.click(await screen.findByText("feature"));
      await waitFor(() => expect(onFailureConflict).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("region", { name: "临时保存改动并切换分支" })).toBeNull();
      conflictView.unmount();

      // 3. 预览 canSave === false（例如仅有未跟踪文件且未勾选包含未跟踪）-> 确认按钮禁用并写明原因
      api.switchBranch.mockRejectedValueOnce({ code: "local_changes", message: "本地存在改动", generation: 4 });
      api.stashState.mockResolvedValueOnce({
        ...makeStashState(false, 5),
        preview: {
          trackedCount: 0,
          untrackedCount: 1,
          ignoredCount: 0,
          trackedPaths: [],
          untrackedPaths: ["notes.tmp"],
          ignoredPaths: [],
          includeUntracked: false,
          willSaveCount: 0,
          willSavePaths: [],
          canSave: false,
          summary: "没有可临时保存的已跟踪改动",
        },
      });
      render(BranchSwitcher, {
        props: {
          anchor: makeAnchor(),
          opened: makeOpened(),
          blockedReason: null,
          operation: "none",
          nextId: () => 1,
          onBusy: vi.fn(),
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          onCommand: vi.fn(),
          onCreateBranch: vi.fn(),
          onClose: vi.fn(),
        },
      });
      await fireEvent.click(await screen.findByText("feature"));
      const card = await screen.findByRole("region", { name: "临时保存改动并切换分支" });
      const confirmBtn = card.querySelector("[data-stash-switch-confirm]") as HTMLButtonElement;
      await waitFor(() => expect(confirmBtn.getAttribute("title")).toContain("勾选「包含未跟踪文件」"));
      expect(confirmBtn.disabled).toBe(true);
    }],
  ]);
}, 4 * STEP_TIMEOUT);
