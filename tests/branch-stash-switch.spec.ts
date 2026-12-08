import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

import BranchDialog from "../src/lib/components/BranchDialog.svelte";
import BranchSwitcher from "../src/lib/components/BranchSwitcher.svelte";
import StashPanel from "../src/lib/components/StashPanel.svelte";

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

describe("R1 BranchSwitcher 脏工作区暂存并切换", () => {
  it("捕获 local_changes 后就地展开暂存并切换卡片，支持 keep 模式并正常关闭", async () => {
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
  });

  it("未跟踪文件冲突默认勾选包含未跟踪，apply 带回冲突时保留储藏并提供打开冲突解决入口", async () => {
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
  });

  it("取消确认、草稿关卡拒绝或代次过期时不写入，过期时提示重新核对", async () => {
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
  });

  it("旧版 SSH 远端缺少 branchSwitchWithStash 能力时灰显确认并提示升级", async () => {
    remoteHasCapability.mockImplementation((_key: string, cap: string) => cap !== "branchSwitchWithStash");
    api.switchBranch.mockRejectedValueOnce({ code: "local_changes", message: "本地有未提交改动", generation: 4 });

    render(BranchSwitcher, {
      props: {
        anchor: makeAnchor(),
        opened: makeOpened({ summary: { name: "remote", path: "ssh://host1/srv/repo", host: "dev@host", remotePath: "/srv/repo" } }),
        blockedReason: null,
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
    await waitFor(() => expect(card.querySelector("[data-stash-switch-unsupported]")).toBeTruthy());
    expect(card.textContent).toContain("升级远端组件");
    expect((card.querySelector("[data-stash-switch-confirm]") as HTMLButtonElement).disabled).toBe(true);
  });

  it("存在进行中操作（merge/bisect）、未合并冲突或空仓时不进入临时保存并切换流；预览无可保存改动时禁用确认并给出提示", async () => {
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
  });
});

describe("R1 BranchDialog 脏工作区临时保存并切换", () => {
  it("BranchDialog 捕获 local_changes 后就地展开卡片，术语全量统一为临时保存并执行切换", async () => {
    api.switchBranch.mockRejectedValueOnce({ code: "local_changes", message: "存在未提交修改", generation: 4 });
    api.switchBranchWithStash.mockResolvedValueOnce(makeSwitchResult({ mode: "keep", applied: false }));
    const onClose = vi.fn();
    const onSnapshot = vi.fn();

    render(BranchDialog, {
      props: {
        opened: makeOpened(),
        disabled: false,
        onClose,
        onBusy: vi.fn(),
        onSnapshot,
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        nextId: () => 1,
      },
    });

    const featureRow = await screen.findByText("feature");
    await fireEvent.click(featureRow);

    const card = await screen.findByRole("region", { name: "临时保存改动并切换分支" });
    expect(card.textContent).not.toContain("暂存");
    expect(card.textContent).not.toContain("储藏");
    expect(card.textContent).not.toContain("Apply");
    await waitFor(() => expect(api.stashState).toHaveBeenCalledWith("/repo", false, 4, 1));

    const untrackedToggle = card.querySelector("[data-stash-switch-untracked]") as HTMLInputElement;
    await fireEvent.click(untrackedToggle);
    await waitFor(() => expect(api.stashState).toHaveBeenCalledWith("/repo", true, 5, 1));

    const confirmBtn = card.querySelector("[data-stash-switch-confirm]") as HTMLButtonElement;
    await waitFor(() => expect(confirmBtn.disabled).toBe(false));
    await fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(api.switchBranchWithStash).toHaveBeenCalledWith("/repo", "feature", null, "keep", true, 5, 1),
    );
    expect(onSnapshot).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("BranchDialog 接管 local_changes 与 stale 重新预览时不重复上报 onFailure；有进行中操作时不进入临时保存切换流", async () => {
    api.switchBranch.mockRejectedValueOnce({ code: "local_changes", message: "存在未提交修改", generation: 4 });
    api.switchBranchWithStash.mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化", generation: 7 });
    const onFailure = vi.fn();

    const view = render(BranchDialog, {
      props: {
        opened: makeOpened(),
        disabled: false,
        operation: "none",
        onClose: vi.fn(),
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure,
        onNotice: vi.fn(),
        nextId: () => 1,
      },
    });

    await fireEvent.click(await screen.findByText("feature"));
    const card = await screen.findByRole("region", { name: "临时保存改动并切换分支" });
    expect(onFailure, "local_changes 被接管为临时保存并切换流，不应触发 onFailure").not.toHaveBeenCalled();

    const confirmBtn = card.querySelector("[data-stash-switch-confirm]") as HTMLButtonElement;
    await waitFor(() => expect(confirmBtn.disabled).toBe(false));
    await fireEvent.click(confirmBtn);

    await waitFor(() => expect(card.querySelector("[data-stash-switch-stale]")).toBeTruthy());
    expect(onFailure, "stale 被接管为重新预览提示，不应触发 onFailure").not.toHaveBeenCalled();
    view.unmount();

    // 进行中的 bisect：拦截临时保存并切换，按普通失败上报
    api.switchBranch.mockRejectedValueOnce({ code: "local_changes", message: "bisect 期间不能切换", generation: 4 });
    const onFailureBisect = vi.fn();
    render(BranchDialog, {
      props: {
        opened: makeOpened(),
        disabled: false,
        operation: "bisect",
        onClose: vi.fn(),
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: onFailureBisect,
        onNotice: vi.fn(),
        nextId: () => 1,
      },
    });
    await fireEvent.click(await screen.findByText("feature"));
    await waitFor(() => expect(onFailureBisect).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("region", { name: "临时保存改动并切换分支" })).toBeNull();
  });
});

describe("T3 StashPanel 行操作收敛与去裸参数人话改写", () => {
  it("去除 --staged/--keep-index 主标签裸参数，行尾收起为「恢复并删除」+「⋯」，并支持整行右键与菜单动作", async () => {
    const record = {
      oid: STASH_OID,
      message: "重构导航栏草稿",
      committedAt: 1_700_000_000,
      parentOid: HEAD_OID,
    };
    api.stashState.mockResolvedValue({
      ...makeStashState(false, 4),
      records: [record],
    });
    api.applyStash.mockResolvedValue({
      generation: 5,
      oid: STASH_OID,
      kept: true,
      conflicted: false,
      conflictPaths: [],
      note: "已恢复并保留记录。",
      snapshot: makeOpened({ generation: 5 }).snapshot,
    });
    api.stashBranch.mockResolvedValue({
      generation: 6,
      oid: STASH_OID,
      branch: "feat/from-stash",
      kept: false,
      conflicted: false,
      conflictPaths: [],
      note: "已创建并切换到分支 feat/from-stash。",
      snapshot: makeOpened({ generation: 6 }).snapshot,
    });
    api.deleteStash.mockResolvedValue({
      ...makeStashState(false, 7),
      records: [],
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(StashPanel, {
      props: {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 10,
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenChanges: vi.fn(),
      },
    });

    await screen.findByText("重构导航栏草稿");

    // 高级选项主标签去除 --staged / --keep-index 裸参数，保留在 tooltip 中。
    const extraGroup = screen.getByRole("group", { name: "高级临时保存选项" });
    expect(extraGroup.textContent).toContain("仅保存已暂存改动");
    expect(extraGroup.textContent).toContain("保留已暂存改动在暂存区");
    expect(extraGroup.textContent).not.toContain("--staged");
    expect(extraGroup.textContent).not.toContain("--keep-index");

    // 行尾仅保留高频直达「恢复并删除」与「⋯」更多按钮，不再平铺 4 个按钮。
    const row = document.querySelector<HTMLElement>(`[data-stash-record="${STASH_OID}"] .stash-record`)!;
    const actionButtons = [...row.querySelectorAll<HTMLButtonElement>(".stash-record-actions button")];
    expect(actionButtons).toHaveLength(2);
    expect(actionButtons[0].textContent?.trim()).toBe("恢复并删除");
    expect(actionButtons[1].getAttribute("data-stash-more")).toBe(STASH_OID);

    // 点击「⋯」打开统一 ContextMenu，可执行「恢复并保留记录」。
    await fireEvent.click(actionButtons[1]);
    let menu = screen.getByRole("menu", { name: "临时保存 9999999 的操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual([
      "恢复并删除",
      "恢复并保留记录",
      "从此记录新建分支…",
      "展开内容预览",
      "复制记录哈希",
      "删除记录…",
    ]);
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "恢复并保留记录" }));
    await waitFor(() => expect(api.applyStash).toHaveBeenCalledWith("/repo", STASH_OID, 4, 10));

    // 整行右键打开同一份菜单，Esc 关闭后把焦点归还到该行切换按钮。
    const toggleBtn = row.querySelector<HTMLButtonElement>(".stash-record-toggle")!;
    (document.activeElement as HTMLElement | null)?.blur?.();
    await fireEvent.contextMenu(row, { clientX: 60, clientY: 80 });
    menu = screen.getByRole("menu", { name: "临时保存 9999999 的操作" });
    await fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(toggleBtn));

    // 整行右键支持复制哈希与新建分支。
    await fireEvent.contextMenu(row, { clientX: 60, clientY: 80 });
    menu = screen.getByRole("menu", { name: "临时保存 9999999 的操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "复制记录哈希" }));
    expect(writeText).toHaveBeenCalledWith(STASH_OID);

    await fireEvent.contextMenu(row, { clientX: 60, clientY: 80 });
    menu = screen.getByRole("menu", { name: "临时保存 9999999 的操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "从此记录新建分支…" }));
    const branchDialog = await screen.findByRole("dialog", { name: "从临时保存新建分支" });
    await fireEvent.input(within(branchDialog).getByLabelText("新分支名称"), { target: { value: "feat/from-stash" } });
    await fireEvent.submit(branchDialog.querySelector("form")!);
    await waitFor(() => expect(api.stashBranch).toHaveBeenCalledWith("/repo", STASH_OID, "feat/from-stash", 4, 10));

    // 通过菜单删除记录仍走二次确认。
    await fireEvent.contextMenu(row, { clientX: 60, clientY: 80 });
    menu = screen.getByRole("menu", { name: "临时保存 9999999 的操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "删除记录…" }));
    const confirm = await screen.findByRole("dialog", { name: "删除临时保存" });
    await fireEvent.click(within(confirm).getByRole("button", { name: "删除记录" }));
    await waitFor(() => expect(api.deleteStash).toHaveBeenCalledWith("/repo", STASH_OID, true, 4, 10));
  });
});
