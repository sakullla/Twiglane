import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { OpenedRepository } from "../src/lib/types";

const branchState = vi.hoisted(() => vi.fn());
const switchBranch = vi.hoisted(() => vi.fn());
const trackRemoteAs = vi.hoisted(() => vi.fn());
const setUpstream = vi.hoisted(() => vi.fn());
const tagState = vi.hoisted(() => vi.fn());
const remoteState = vi.hoisted(() => vi.fn());
const addRemote = vi.hoisted(() => vi.fn());
const createBranchFrom = vi.hoisted(() => vi.fn());
const renameBranch = vi.hoisted(() => vi.fn());
const cloneRepository = vi.hoisted(() => vi.fn());
const deleteTag = vi.hoisted(() => vi.fn());
const openRepository = vi.hoisted(() => vi.fn());
const createWorktree = vi.hoisted(() => vi.fn());
const worktreeOverview = vi.hoisted(() => vi.fn());
const worktreePrunePreview = vi.hoisted(() => vi.fn());
const worktreePrune = vi.hoisted(() => vi.fn());
const lockWorktree = vi.hoisted(() => vi.fn());
const unlockWorktree = vi.hoisted(() => vi.fn());
const repoHeads = vi.hoisted(() => vi.fn());
const linkedWorktreeHeads = vi.hoisted(() => vi.fn());
const linkedWorktreeOverview = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: {
    branchState,
    branchList: branchState,
    switchBranch,
    trackRemoteAs,
    setUpstream,
    createBranch: vi.fn(),
    createBranchFrom,
    renameBranch,
    deleteBranch: vi.fn(),
    deleteRemoteBranch: vi.fn(),
    tagState,
    createTag: vi.fn(),
    deleteTag,
    pushTag: vi.fn(),
    remoteState,
    addRemote,
    setRemoteUrl: vi.fn(),
    cloneRepository,
    openRepository,
    createWorktree,
    worktreeOverview,
    worktreePrunePreview,
    worktreePrune,
    lockWorktree,
    unlockWorktree,
    repoHeads,
    linkedWorktreeHeads,
    linkedWorktreeOverview,
  },
  pickDirectory: vi.fn(),
}));

import { pickDirectory } from "../src/lib/api";
import { remoteRepositoryKey } from "../src/lib/remote-worktree";
import { resetRecentBranchesMemory } from "../src/lib/recent-branches";
import BranchDialog from "../src/lib/components/BranchDialog.svelte";

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  snapshot: {
    generation: 4,
    branch: {
      name: "feature/ui",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: "origin/feature/ui",
      ahead: 2,
      behind: 1,
      liveRemoteChecked: true,
      remoteCheckedAtMs: 1,
      remoteCheckStale: false,
    },
    files: [],
  },
  draft: "",
  watchDegraded: false,
};

function props(overrides: { onClose?: () => void; onSnapshot?: (snapshot: OpenedRepository["snapshot"]) => void } = {}) {
  return {
    opened,
    disabled: false,
    onClose: overrides.onClose ?? vi.fn(),
    onBusy: vi.fn(),
    onSnapshot: overrides.onSnapshot ?? vi.fn(),
    onFailure: vi.fn(),
    onNotice: vi.fn(),
    nextId: () => 9,
  };
}

/** 「清理失效工作区…」在分支工具栏的「更多」菜单里；附属工作区读到之前菜单里没有这一项。 */
async function openPruneMenuItem() {
  await waitFor(() => {
    const more = document.querySelector<HTMLButtonElement>("[data-branch-tools-more]");
    expect(more).toBeTruthy();
    if (!screen.queryByRole("menu")) more!.click();
    const item = screen.queryByRole("menuitem", { name: /清理失效工作区/ });
    if (!item) screen.queryByRole("menu")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(item?.getAttribute("aria-disabled")).not.toBe("true");
    expect(item).toBeTruthy();
  });
  await fireEvent.click(screen.getByRole("menuitem", { name: /清理失效工作区/ }));
}

const lockedProps = () => ({ ...props(), disabled: true });

beforeEach(() => {
  localStorage.clear();
  resetRecentBranchesMemory();
});

afterEach(() => cleanup());

/** 写锁期间首次读取的默认响应。 */
function prepareLockedRead() {
  branchState.mockReset();
  remoteState.mockReset();
  tagState.mockReset();
  branchState.mockResolvedValue({
    generation: 4,
    branches: [{ name: "feature/ui", remote: false, current: true, upstream: null, worktree: null }],
    snapshot: opened.snapshot,
  });
  remoteState.mockResolvedValue({ generation: 4, remotes: [{ name: "origin", fetchUrl: "https://e.com/r.git", pushUrl: null }], snapshot: opened.snapshot });
  tagState.mockResolvedValue({ generation: 4, tags: [], snapshot: opened.snapshot });
}

/** 工作区维护的默认响应。 */
function prepareWorktrees() {
  branchState.mockReset();
  createWorktree.mockReset();
  worktreeOverview.mockReset();
  worktreePrunePreview.mockReset();
  worktreePrune.mockReset();
  lockWorktree.mockReset();
  unlockWorktree.mockReset();
  repoHeads.mockReset();
  linkedWorktreeHeads.mockReset();
  linkedWorktreeOverview.mockReset();
  repoHeads.mockResolvedValue([]);
  linkedWorktreeHeads.mockResolvedValue([]);
  worktreeOverview.mockResolvedValue({ items: [] });
  linkedWorktreeOverview.mockResolvedValue({ items: [] });
  vi.mocked(pickDirectory).mockReset();
}

it("写锁期间的首次读取：解锁后读一次，过期重读一次", async () => {
  await runSteps([
    ["分支：锁定时不读取、显示读取中；解锁后读一次并显示真实列表", async () => {
      prepareLockedRead();
      const base = lockedProps();
      const { rerender } = render(BranchDialog, { props: base });
      await tick();
      expect(branchState).not.toHaveBeenCalled();
      expect(document.querySelector("[data-branch-loading]")).toBeTruthy();
      expect(document.body.textContent).not.toContain("没有匹配的分支");
      await rerender({ ...base, disabled: false });
      await waitFor(() => expect(document.querySelector(".branch-row")).toBeTruthy());
      expect(branchState).toHaveBeenCalledTimes(1);
      expect(document.querySelector("[data-branch-loading]")).toBeNull();
    }],
    ["分支：读取失败不循环重试，重试按钮可恢复", async () => {
      prepareLockedRead();
      branchState.mockReset();
      branchState.mockRejectedValueOnce({ code: "unknown", message: "读不到" });
      const base = props();
      render(BranchDialog, { props: base });
      const retry = await screen.findByRole("button", { name: "重试" });
      await tick();
      await tick();
      expect(branchState).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).not.toContain("没有匹配的分支");
      branchState.mockResolvedValueOnce({
        generation: 4,
        branches: [{ name: "feature/ui", remote: false, current: true, upstream: null, worktree: null }],
        snapshot: opened.snapshot,
      });
      await fireEvent.click(retry);
      await waitFor(() => expect(document.querySelector(".branch-row")).toBeTruthy());
      expect(branchState).toHaveBeenCalledTimes(2);
    }],
    ["分支：generation 过期不记失败，用新 generation 自动重读一次", async () => {
      prepareLockedRead();
      const list = await branchState();
      branchState.mockReset();
      branchState.mockRejectedValueOnce({ code: "stale", message: "过期", generation: 6 }).mockResolvedValueOnce(list);
      const base = props();
      render(BranchDialog, { props: base });
      await waitFor(() => expect(document.querySelector(".branch-row")).toBeTruthy());
      expect(branchState.mock.calls.map((call) => call[1])).toEqual([4, 6]);
      expect(base.onFailure).not.toHaveBeenCalled();
      expect(base.onSnapshot).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    }],
    ["分支：重读仍过期时按失败处理，不循环读取", async () => {
      prepareLockedRead();
      branchState.mockReset();
      branchState.mockRejectedValue({ code: "stale", message: "过期", generation: 6 });
      const base = props();
      render(BranchDialog, { props: base });
      await screen.findByRole("button", { name: "重试" });
      await tick();
      await tick();
      expect(branchState).toHaveBeenCalledTimes(2);
      expect(base.onFailure).toHaveBeenCalledTimes(1);
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("工作区维护：prune 先预览，锁定保护", async () => {
  await runSteps([
    ["清理失效工作区（prune）先只读预览，确认后才执行真实清理", async () => {
      prepareWorktrees();
      branchState.mockResolvedValue({
        generation: 4,
        branches: [
          { name: "main", remote: false, current: true, upstream: null, worktree: "/repo" },
          { name: "feat/stale", remote: false, current: false, upstream: null, worktree: "/wt/stale" },
        ],
        snapshot: opened.snapshot,
      });
      repoHeads.mockResolvedValue([{ path: "/wt/stale", branch: "feat/stale", headOid: null, detached: false, worktree: true, missing: true }]);
      worktreeOverview.mockResolvedValue({
        items: [{ path: "/wt/stale", branch: "feat/stale", headOid: null, detached: false, main: false, locked: false, lockReason: null, prunable: true, prunableReason: "目录不存在" }],
      });
      worktreePrunePreview.mockResolvedValue({
        generation: 4,
        entries: [{ path: "/wt/stale", reason: "gitdir file points to non-existent location" }],
        note: "可清理 1 条记录",
      });
      worktreePrune.mockResolvedValue({
        generation: 5,
        pruned: ["/wt/stale"],
        note: "已清理 1 条失效工作区记录。",
      });

      const base = props();
      render(BranchDialog, { props: { ...base, branchGroups: false } });
      await openPruneMenuItem();
      await waitFor(() => expect(worktreePrunePreview).toHaveBeenCalledWith("/repo", 4, 9));
      expect(document.querySelector("[data-worktree-prune-dialog]")?.textContent).toContain("/wt/stale");

      await fireEvent.click(document.querySelector("[data-worktree-prune-confirm]")!);
      await waitFor(() => expect(worktreePrune).toHaveBeenCalledWith("/repo", 4, 9));
      expect(base.onNotice).toHaveBeenCalledWith(expect.stringContaining("已清理"));
    }],
    ["工作区锁定与解锁：锁定后展示已锁定标记并保护删除，解锁调用 unlockWorktree", async () => {
      prepareWorktrees();
      branchState.mockResolvedValue({
        generation: 4,
        branches: [
          { name: "main", remote: false, current: true, upstream: null, worktree: "/repo" },
          { name: "feat/wt", remote: false, current: false, upstream: null, worktree: "/wt/feat" },
        ],
        snapshot: opened.snapshot,
      });
      repoHeads.mockResolvedValue([{ path: "/wt/feat", branch: "feat/wt", headOid: "b".repeat(40), detached: false, worktree: true, missing: false }]);
      worktreeOverview
        .mockResolvedValueOnce({
          items: [{ path: "/wt/feat", branch: "feat/wt", headOid: "b".repeat(40), detached: false, main: false, locked: false, lockReason: null, prunable: false, prunableReason: null }],
        })
        .mockResolvedValue({
          items: [{ path: "/wt/feat", branch: "feat/wt", headOid: "b".repeat(40), detached: false, main: false, locked: true, lockReason: "移动硬盘", prunable: false, prunableReason: null }],
        });
      lockWorktree.mockResolvedValue({ generation: 5, path: "/wt/feat", locked: true, reason: "移动硬盘", note: "已锁定工作区 feat。" });
      unlockWorktree.mockResolvedValue({ generation: 6, path: "/wt/feat", locked: false, reason: null, note: "已解锁工作区 feat。" });

      render(BranchDialog, { props: { ...props(), branchGroups: false } });
      await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));

      const wtRow = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((r) => r.textContent?.includes("feat/wt"))!;
      await fireEvent.contextMenu(wtRow, { clientX: 60, clientY: 60 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "锁定工作区…" }));

      const form = await waitFor(() => {
        const f = document.querySelector<HTMLFormElement>("[data-worktree-lock-form]");
        expect(f).toBeTruthy();
        return f!;
      });
      await fireEvent.input(within(form).getByRole("textbox"), { target: { value: "移动硬盘" } });
      await fireEvent.submit(form);

      await waitFor(() => expect(lockWorktree).toHaveBeenCalledWith("/repo", "/wt/feat", "移动硬盘", 4, 9));
      await waitFor(() => expect(document.querySelector('[data-worktree-locked="/wt/feat"]')).toBeTruthy());

      // 锁定后删除工作区受保护禁用，菜单提供解锁入口。
      await fireEvent.contextMenu(wtRow, { clientX: 60, clientY: 60 });
      const lockedMenu = screen.getByRole("menu");
      const unlockItem = within(lockedMenu).getByRole("menuitem", { name: "解锁工作区" });
      await fireEvent.click(unlockItem);
      await waitFor(() => expect(unlockWorktree).toHaveBeenCalledWith("/repo", "/wt/feat", 4, 9));
    }],
    ["R6 SSH 远端仓库通过 linkedWorktreeOverview 加载工作区锁定元数据、保护删除并提供解锁入口", async () => {
      prepareWorktrees();
      const remoteRepo = remoteRepositoryKey("host-1", "/srv/repo");
      const remoteWtKey = remoteRepositoryKey("host-1", "/srv/wt/locked");
      branchState.mockResolvedValue({
        generation: 4,
        branches: [
          { name: "main", remote: false, current: true, upstream: null, worktree: "/srv/repo" },
          { name: "feat/remote-wt", remote: false, current: false, upstream: null, worktree: "/srv/wt/locked" },
        ],
        snapshot: opened.snapshot,
      });
      linkedWorktreeHeads.mockResolvedValue([
        { path: "/srv/wt/locked", branch: "feat/remote-wt", headOid: "b".repeat(40), detached: false, worktree: true, missing: false },
      ]);
      linkedWorktreeOverview.mockResolvedValue({
        items: [
          {
            path: remoteWtKey,
            branch: "feat/remote-wt",
            headOid: "b".repeat(40),
            detached: false,
            main: false,
            locked: true,
            lockReason: "远端发布锁定",
            prunable: false,
            prunableReason: null,
          },
        ],
      });
      unlockWorktree.mockResolvedValue({
        generation: 5,
        path: "/srv/wt/locked",
        locked: false,
        reason: null,
        note: "已解锁工作区 locked。",
      });

      const remoteOpened: OpenedRepository = {
        ...opened,
        summary: { name: "demo", path: remoteRepo },
      };
      render(BranchDialog, { props: { ...props(), opened: remoteOpened, branchGroups: false } });

      await waitFor(() => expect(linkedWorktreeOverview).toHaveBeenCalledWith(remoteRepo));
      const badge = await waitFor(() => {
        const el = document.querySelector('[data-worktree-locked="/srv/wt/locked"]');
        expect(el).toBeTruthy();
        return el!;
      });
      expect(badge.getAttribute("title")).toContain("远端发布锁定");

      const wtRow = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((r) =>
        r.textContent?.includes("feat/remote-wt"),
      )!;
      await fireEvent.contextMenu(wtRow, { clientX: 60, clientY: 60 });
      const menu = screen.getByRole("menu");
      const removeItem = within(menu).getByRole("menuitem", { name: /删除.*工作区/ });
      expect(removeItem.getAttribute("aria-disabled")).toBe("true");
      expect(removeItem.getAttribute("title")).toContain("已锁定");

      const unlockItem = within(menu).getByRole("menuitem", { name: "解锁工作区" });
      await fireEvent.click(unlockItem);
      await waitFor(() => expect(unlockWorktree).toHaveBeenCalledWith(remoteRepo, "/srv/wt/locked", 4, 9));
    }],
  ]);
}, 3 * STEP_TIMEOUT);
