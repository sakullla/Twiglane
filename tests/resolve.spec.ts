import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import { amendActionLabel, discardActionLabel, undoActionLabel } from "../src/lib/resolve";
import type { MergeSession, OpenedRepository } from "../src/lib/types";

const mergeSession = vi.hoisted(() => vi.fn());
const branchState = vi.hoisted(() => vi.fn());
const mergePreview = vi.hoisted(() => vi.fn());
const historyPage = vi.hoisted(() => vi.fn());
const startMerge = vi.hoisted(() => vi.fn());
const conflictView = vi.hoisted(() => vi.fn());
const resolveConflict = vi.hoisted(() => vi.fn());
const completeMerge = vi.hoisted(() => vi.fn());
const abortMerge = vi.hoisted(() => vi.fn());
const undoCommit = vi.hoisted(() => vi.fn());
const discardChanges = vi.hoisted(() => vi.fn());
const amendCommit = vi.hoisted(() => vi.fn());
const refreshStatus = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: {
    mergeSession,
    branchState,
    mergePreview,
    historyPage,
    startMerge,
    conflictView,
    resolveConflict,
    completeMerge,
    abortMerge,
    undoCommit,
    discardChanges,
    amendCommit,
    refreshStatus,
  },
}));

import MergePanel, { clearConflictDrafts } from "../src/lib/components/MergePanel.svelte";
import MergeModal from "../src/lib/components/MergeModal.svelte";
import RecoveryActions from "../src/lib/components/RecoveryActions.svelte";

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  snapshot: {
    generation: 4,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: "origin/main",
      ahead: 1,
      behind: 0,
      liveRemoteChecked: true,
      remoteCheckedAtMs: 1,
      remoteCheckStale: false,
    },
    files: [
      {
        path: "keep.txt",
        originalPath: null,
        staged: "none",
        unstaged: "modified",
        untracked: false,
        unmerged: false,
      },
      {
        path: "drop.txt",
        originalPath: null,
        staged: "modified",
        unstaged: "modified",
        untracked: false,
        unmerged: false,
      },
    ],
  },
  draft: "",
  watchDegraded: false,
};

function session(extra: Partial<MergeSession> = {}): MergeSession {
  return {
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: "a".repeat(40),
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot: opened.snapshot,
    ...extra,
  };
}

const twoBranches = {
  generation: 4,
  branches: [
    { name: "main", remote: false, current: true, upstream: null, worktree: null },
    { name: "feature", remote: false, current: false, upstream: null, worktree: null },
    { name: "origin/main", remote: true, current: false, upstream: null, worktree: null },
  ],
  snapshot: opened.snapshot,
};

function previewOf(extra: Record<string, unknown> = {}) {
  return {
    generation: 5,
    source: "feature",
    target: "main",
    headOid: "a".repeat(40),
    dirty: false,
    localPaths: [],
    canStart: true,
    operation: "none",
    note: "将把 feature 合并到 main。当前没有未提交改动。",
    current: "main",
    needsSwitch: false,
    incoming: 2,
    outgoing: 1,
    upToDate: false,
    fastForward: false,
    commits: [
      { oid: "c".repeat(40), parents: [], summary: "加上登录页", authorName: "Ada", authorEmail: "a@x", authoredAt: 1, labels: [] },
    ],
    files: [{ path: "src/login.ts", originalPath: null, status: "added" }],
    filesTotal: 1,
    conflictCheck: "clean",
    conflictPaths: [],
    blocker: null,
    ...extra,
  };
}

function renderPanel(extra: Record<string, unknown> = {}) {
  render(MergePanel, {
    opened,
    disabled: false,
    nextId: () => 1,
    onSnapshot: () => {},
    onGeneration: () => {},
    onFailure: () => {},
    onNotice: () => {},
    onOpenStash: () => {},
    ...extra,
  });
}

const runPreview = () => vi.advanceTimersByTimeAsync(180);

function useBranchTips(tips: Record<string, string>) {
  branchState.mockImplementation(async (_repo: string, generation: number) => ({
    ...twoBranches, generation,
    branches: twoBranches.branches.map((branch) => ({ ...branch, targetOid: tips[branch.name] ?? null })),
  }));
}

/** 让 session 跟随 generation，并返回能推进 generation 的句柄（相当于 repo-changed 事件）。 */
function mountForPreview(extra: Record<string, unknown> = {}, tips?: Record<string, string>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mergeSession.mockImplementation(async (_repo: string, generation: number) => session({ generation }));
  branchState.mockResolvedValue(twoBranches);
  if (tips) useBranchTips(tips);
  const onGeneration = vi.fn();
  const props = {
    opened,
    disabled: false,
    nextId: () => 1,
    onSnapshot: () => {},
    onGeneration,
    onFailure: () => {},
    onNotice: () => {},
    onOpenStash: () => {},
    ...extra,
  };
  const view = render(MergePanel, props);
  const bump = (generation: number, snapshot = opened.snapshot) => view.rerender({ opened: { ...opened, generation, snapshot } });
  return { bump, onGeneration };
}

function previewBusy(): string | null {
  return document.querySelector(".merge-check")?.getAttribute("aria-busy") ?? null;
}

const head = "a".repeat(40);
const token = "f".repeat(64);

const otherOpened: OpenedRepository = {
  ...opened,
  summary: { name: "other", path: "/other" },
  generation: 5,
  snapshot: {
    ...opened.snapshot,
    generation: 5,
    branch: { ...opened.snapshot.branch, headOid: "b".repeat(40) },
  },
};

function preview(extra: Record<string, unknown> = {}) {
  return {
    generation: 4,
    code: "ok",
    eligible: true,
    wrote: false,
    headOid: head,
    parentOid: "b".repeat(40),
    summary: "修复登录跳转",
    message: "修复登录跳转\n\n- 保留正文\n- 完整说明",
    files: [
      { path: "src/login.ts", originalPath: null, status: "modified", additions: 2, deletions: 1 },
      { path: "docs/note.md", originalPath: null, status: "added", additions: 1, deletions: 0 },
    ],
    stagedPaths: ["src/login.ts", "docs/note.md"],
    stagedToken: token,
    note: "已核对唯一远程 origin，没有发现这个提交。确认时会再次核对。不会推送。",
    snapshot: opened.snapshot,
    ...extra,
  };
}

function actionProps(extra: Record<string, unknown> = {}) {
  return {
    opened,
    disabled: false,
    nextId: () => 1,
    onSnapshot: vi.fn(),
    onFailure: vi.fn(),
    onNotice: vi.fn(),
    onMerge: () => {},
    variant: "menu" as const,
    ...extra,
  };
}

function renderMergeModal() {
  const onClose = vi.fn();
  render(MergeModal, {
    props: {
      opened,
      disabled: false,
      nextId: () => 1,
      onClose,
      onSnapshot: () => {},
      onGeneration: () => {},
      onFailure: () => {},
      onNotice: () => {},
      onOpenStash: () => {},
    },
  });
  return { onClose };
}

const conflict = (name: string) => `<<<<<<< HEAD\n${name} ours\n=======\n${name} theirs\n>>>>>>> main\n`;

const textView = (path: string, hunks = 1) => ({
  generation: 4,
  path,
  kind: "text",
  editable: true,
  ours: { present: true, binary: false, truncated: false, text: "ours\n", summary: "本地" },
  theirs: { present: true, binary: false, truncated: false, text: "theirs\n", summary: "另一侧" },
  result: {
    present: true,
    binary: false,
    truncated: false,
    text: Array.from({ length: hunks }, (_, index) => conflict(`${path} ${index}`)).join("mid\n"),
    summary: "结果",
  },
  note: "可以编辑合并结果。",
});

const binaryView = (path: string) => ({
  generation: 4,
  path,
  kind: "binary",
  editable: false,
  ours: { present: true, binary: true, truncated: false, text: null, summary: "本地是二进制" },
  theirs: { present: true, binary: true, truncated: false, text: null, summary: "另一侧是二进制" },
  result: { present: true, binary: true, truncated: false, text: null, summary: "结果是二进制" },
  note: "不能按文本合并。",
});

function setup(paths: string[], views: Record<string, unknown> = {}) {
  clearConflictDrafts();
  mergeSession.mockResolvedValue(
    session({
      operation: "merge",
      canAbort: true,
      unresolved: paths.length,
      conflicts: paths.map((path) => ({ path, kind: "text", summary: "文本" })),
    }),
  );
  conflictView.mockImplementation(async (_repo: string, path: string, generation: number) => views[path] ?? { ...textView(path), generation });
  const onNotice = vi.fn();
  render(MergeModal, {
    props: {
      opened,
      disabled: false,
      nextId: () => 1,
      onClose: () => {},
      onSnapshot: () => {},
      onGeneration: () => {},
      onFailure: () => {},
      onNotice,
      onOpenStash: () => {},
    },
  });
  return { onNotice };
}

const title = (name: string) => screen.findByRole("heading", { name });
const label = () => document.querySelector(".mp-foot .cr-nav-label")?.textContent?.replace(/\s+/g, " ").trim();
const stream = () => screen.getByRole("region", { name: "逐处处理冲突" });
const next = () => fireEvent.click(screen.getByRole("button", { name: "下一处未处理" }));

afterEach(() => { vi.useRealTimers(); });

/** 合并面板的默认响应。 */
function prepareMergePanel() {
  mergeSession.mockReset();
  branchState.mockReset();
  mergePreview.mockReset();
  historyPage.mockReset();
  startMerge.mockReset();
  completeMerge.mockReset();
  conflictView.mockReset();
  abortMerge.mockReset();
  branchState.mockResolvedValue({ generation: 4, branches: [], snapshot: opened.snapshot });
}

/** 放弃与撤销。 */
function prepareDiscard() {
  discardChanges.mockReset();
  undoCommit.mockReset();
}

/** 修订最近提交。 */
function prepareAmend() {
  amendCommit.mockReset();
  refreshStatus.mockReset();
}

/** 合并窗口的默认响应。 */
function prepareMergeModal() {
  mergeSession.mockReset();
  branchState.mockReset();
  abortMerge.mockReset();
  branchState.mockResolvedValue({ generation: 4, branches: [], snapshot: opened.snapshot });
}

it("合并成功：用最新代次开始，无冲突一次完成，已包含来源时说明", async () => {
  await runSteps([
    ["依据未变时用最新 generation 开始，后端的校验仍在", async () => {
      prepareMergePanel();
      const tips = { main: "a".repeat(40), feature: "b".repeat(40) };
      mergePreview.mockResolvedValue(previewOf({ generation: 4 }));
      startMerge.mockRejectedValue({ code: "stale", message: "仓库状态已变化", generation: 9 });
      const onFailure = vi.fn();
      const { bump } = mountForPreview({ onFailure }, tips);
      await runPreview();
      const start = screen.getByRole("button", { name: "合并到 main" });
      await bump(7);
      await vi.waitFor(() => expect(branchState).toHaveBeenCalledTimes(2));
      await tick();
      await fireEvent.click(start);
      await vi.waitFor(() => expect(startMerge).toHaveBeenCalledWith("/repo", "feature", null, "merge", 7, 1));
      // 被 generation 校验拦下后不会写入，并按最新状态重新检查。
      await runPreview();
      expect(mergePreview).toHaveBeenCalledTimes(2);
      // 这不是失败：不弹错误提示、不显示红色错误，只给一条中性说明。
      expect(onFailure).not.toHaveBeenCalled();
      expect(document.querySelector(".mp-error.error")).toBeNull();
      expect(document.querySelector(".mp-error.info")?.textContent).toContain("这次没有执行任何操作");
    }],
    ["无冲突时一次完成：开始合并后直接用填写的说明提交", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(session());
      branchState.mockResolvedValue(twoBranches);
      mergePreview.mockResolvedValue(previewOf());
      startMerge.mockResolvedValue(session({ generation: 6, operation: "merge", canAbort: true, canContinue: true, source: "feature" }));
      completeMerge.mockResolvedValue({ oid: "d".repeat(40), generation: 7, summary: "已完成合并提交，包含 1 个路径。", files: [], snapshot: opened.snapshot });
      renderPanel();
      expect(await screen.findByText("可以合并，没有冲突")).toBeTruthy();
      // 明细直接铺在下方：先看文件的最终结果，提交在第二页。
      expect(screen.getByRole("listbox", { name: "将带入的文件" })).toBeTruthy();
      await fireEvent.click(screen.getByRole("tab", { name: /提交/ }));
      expect(screen.getByRole("listbox", { name: "将带入的提交" }).textContent).toContain("加上登录页");
      // 分叉时只在「创建合并提交」与「变基」里选，快进不作为选项出现。
      expect(screen.getByRole("radio", { name: /创建合并提交/ }).getAttribute("aria-checked")).toBe("true");
      expect(screen.queryByRole("radio", { name: /快进/ })).toBeNull();
      // 合并说明默认只显示一行摘要，要改时再展开成输入框。
      expect(screen.queryByRole("textbox", { name: "合并说明" })).toBeNull();
      expect(document.querySelector(".merge-message-preview")?.textContent).toBe("Merge branch 'feature' into main");
      await fireEvent.click(screen.getByRole("button", { name: "编辑合并说明" }));
      const input = screen.getByRole("textbox", { name: "合并说明" }) as HTMLInputElement;
      expect(input.value).toBe("Merge branch 'feature' into main");
      expect(startMerge).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByRole("button", { name: "合并到 main" }));
      await vi.waitFor(() => expect(completeMerge).toHaveBeenCalledWith("/repo", "Merge branch 'feature' into main", 6, 1));
      expect(startMerge).toHaveBeenCalledWith("/repo", "feature", null, "merge", 5, 1);
      expect(await screen.findByText("已把 feature 合并到 main")).toBeTruthy();
      // 完成页只给结论：合并提交、带入多少、是否已推送；不再浏览代码差异。
      const facts = screen.getByLabelText("本次合并概览");
      expect(facts.textContent).toContain("合并提交");
      expect(facts.textContent).toContain("ddddddd");
      expect(facts.textContent).toContain("2 个提交");
      expect(facts.textContent).toContain("1 个文件");
      expect(facts.textContent).toContain("推送");
      expect(screen.queryByRole("listbox", { name: "将带入的文件" })).toBeNull();
      expect(screen.queryByRole("tab")).toBeNull();
    }],
    ["目标已包含来源时明确提示不需要合并", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(session());
      branchState.mockResolvedValue(twoBranches);
      mergePreview.mockResolvedValue(
        previewOf({ canStart: false, blocker: "up_to_date", upToDate: true, incoming: 0, commits: [], files: [], filesTotal: 0, note: "main 已经包含 feature 的全部提交，不需要合并。" }),
      );
      renderPanel();
      expect(await screen.findByText("已经是最新，不需要合并")).toBeTruthy();
      expect(screen.getByText(/已经包含 feature 的全部提交/)).toBeTruthy();
    }],
  ]);
}, 3 * STEP_TIMEOUT);

it("合并预检：状态不变不重检，过期有限重试，分支前进重检", async () => {
  await runSteps([
    ["generation 连续变化但仓库状态不变时不重新预检，开始合并保持可点", async () => {
      prepareMergePanel();
      mergePreview.mockResolvedValue(previewOf({ generation: 4 }));
      const { bump } = mountForPreview();
      await runPreview();
      const start = screen.getByRole("button", { name: "合并到 main" });
      expect(previewBusy()).toBe("false");
      for (let generation = 5; generation < 12; generation += 1) {
        await bump(generation);
        await vi.advanceTimersByTimeAsync(30);
        expect(previewBusy()).toBe("false");
        expect(start.hasAttribute("disabled")).toBe(false);
      }
      await vi.advanceTimersByTimeAsync(240);
      expect(mergePreview).toHaveBeenCalledTimes(1);
      expect(mergeSession.mock.calls.length).toBeGreaterThan(1);
      expect(document.querySelector(".merge-check .spinner")).toBeNull();
    }],
    ["预检自身推进 generation 时不形成循环", async () => {
      prepareMergePanel();
      let bump: (generation: number) => Promise<void> = async () => {};
      // 真实循环：预检写入 .git/objects，监听随后推进 generation，并把新值回传给面板。
      mergePreview.mockImplementation(async (_repo: string, _source: string, _target: string | null, generation: number) => {
        setTimeout(() => void bump(generation + 1), 10);
        return previewOf({ generation });
      });
      const mounted = mountForPreview();
      bump = mounted.bump;
      await runPreview();
      await vi.advanceTimersByTimeAsync(800);
      expect(mergePreview).toHaveBeenCalledTimes(1);
      expect(previewBusy()).toBe("false");
    }],
    ["预检遇到过期时用新 generation 重试一次，算同一轮检查", async () => {
      prepareMergePanel();
      mergePreview
        .mockRejectedValueOnce({ code: "stale", message: "过期", generation: 6 })
        .mockResolvedValueOnce(previewOf({ generation: 6 }));
      const { onGeneration } = mountForPreview();
      await runPreview();
      expect(mergePreview.mock.calls.map((call) => call[3])).toEqual([4, 6]);
      expect(onGeneration).toHaveBeenCalledWith(6);
      await vi.advanceTimersByTimeAsync(240);
      expect(mergePreview).toHaveBeenCalledTimes(2);
      expect(previewBusy()).toBe("false");
    }],
    ["重试后仍过期时停下并给出重试入口，不自动再来", async () => {
      prepareMergePanel();
      mergePreview.mockRejectedValue({ code: "stale", message: "过期", generation: 6 });
      mountForPreview();
      await runPreview();
      expect(screen.getByText(/仓库正在变化/)).toBeTruthy();
      await vi.advanceTimersByTimeAsync(240);
      expect(mergePreview).toHaveBeenCalledTimes(2);
      expect(previewBusy()).toBe("false");
      mergePreview.mockReset();
      mergePreview.mockResolvedValue(previewOf({ generation: 6 }));
      await fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await runPreview();
      expect(screen.getByRole("button", { name: "合并到 main" })).toBeTruthy();
    }],
    ["当前分支前进或已跟踪文件变化时重新预检", async () => {
      prepareMergePanel();
      mergePreview.mockImplementation(async (_repo: string, _source: string, _target: string | null, generation: number) => previewOf({ generation }));
      mergeSession.mockImplementation(async (_repo: string, generation: number) => session({ generation }));
      const { bump } = mountForPreview();
      await runPreview();

      const moved = { ...opened.snapshot, branch: { ...opened.snapshot.branch, headOid: "e".repeat(40) } };
      mergeSession.mockImplementation(async (_repo: string, generation: number) => session({ generation, snapshot: moved }));
      await bump(5);
      await runPreview();
      expect(mergePreview).toHaveBeenCalledTimes(2);

      const edited = { ...moved, files: [] };
      mergeSession.mockImplementation(async (_repo: string, generation: number) => session({ generation, snapshot: edited }));
      await bump(6);
      await runPreview();
      expect(mergePreview).toHaveBeenCalledTimes(3);

      const untracked = {
        ...edited,
        files: [{ path: "new.txt", originalPath: null, staged: "none" as const, unstaged: "none" as const, untracked: true, unmerged: false }],
      };
      mergeSession.mockImplementation(async (_repo: string, generation: number) => session({ generation, snapshot: untracked }));
      await bump(7);
      await vi.advanceTimersByTimeAsync(260);
      expect(mergePreview).toHaveBeenCalledTimes(3);
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("变基与拣选：先确认，可继续或中止，非当前分支不可用", async () => {
  await runSteps([
    ["进行中的变基和拣选可以继续或中止，没有跳过", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(
        session({
          operation: "rebase",
          canAbort: true,
          canContinue: false,
          unresolved: 1,
          conflicts: [{ path: "file.txt", kind: "text", summary: "文本" }],
          note: "正在变基（rebase）。还有 1 个未解决冲突，不能完成。不能跳过。",
        }),
      );
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot: () => {},
        onGeneration: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onOpenStash: () => {},
      });
      const continueRebase = await screen.findByRole("button", { name: "继续变基" });
      expect(continueRebase.hasAttribute("disabled")).toBe(true);
      expect(screen.getAllByText(/不能算完成/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/不能跳过/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/当前一侧是基底/).length).toBeGreaterThan(0);
      expect(screen.getByRole("button", { name: "中止变基" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /跳过/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "完成合并" })).toBeNull();
    }],
    ["变基先确认将改写当前分支，取消不开始", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(session());
      branchState.mockResolvedValue(twoBranches);
      mergePreview.mockResolvedValue(previewOf({ source: "origin/main", target: "main" }));
      renderPanel({ initialMode: "rebase", initialSource: "origin/main", initialTarget: "main" });
      const radio = await screen.findByRole("radio", { name: /变基/ });
      expect(radio.getAttribute("aria-checked")).toBe("true");
      expect(screen.getAllByText(/将改写当前分支/).length).toBeGreaterThan(0);
      expect(startMerge).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByRole("button", { name: "变基并改写当前分支" }));
      const confirm = await screen.findByRole("dialog", { name: "确认变基" });
      expect(confirm.textContent).toContain("将改写当前分支");
      await fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
      expect(startMerge).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog", { name: "确认变基" })).toBeNull();
      startMerge.mockResolvedValue(session({ generation: 6, operation: "none", rebased: true, snapshot: opened.snapshot }));
      await fireEvent.click(screen.getByRole("button", { name: "变基并改写当前分支" }));
      await fireEvent.click(within(await screen.findByRole("dialog", { name: "确认变基" })).getByRole("button", { name: "确认变基" }));
      await vi.waitFor(() => expect(startMerge).toHaveBeenCalledWith("/repo", "origin/main", null, "rebase", 5, 1));
      expect(await screen.findByText("已把 main 接到 origin/main 顶端")).toBeTruthy();
      // 变基改写了历史：完成页不提供普通推送，只说明要去同步菜单强制推送。
      expect(screen.getByText(/需要强制推送/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "推送" })).toBeNull();
    }],
    ["目标不是当前分支时不能开始变基", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(session());
      branchState.mockResolvedValue(twoBranches);
      mergePreview.mockImplementation(async (_repo: string, source: string, target: string | null) =>
        previewOf({ source, target: target ?? "main", needsSwitch: target !== null }),
      );
      renderPanel({ initialMode: "rebase", initialSource: "main", initialTarget: "feature" });
      const start = await screen.findByRole("button", { name: "变基并改写当前分支" });
      await vi.waitFor(() => expect(start.getAttribute("title")).toContain("变基只会改写当前分支"));
      expect(start.hasAttribute("disabled")).toBe(true);
      expect(startMerge).not.toHaveBeenCalled();
    }],
    ["继续变基遇到新冲突时重新读取，不算完成", async () => {
      prepareMergePanel();
      const paused = session({
        generation: 8,
        operation: "rebase",
        canAbort: true,
        canContinue: false,
        unresolved: 1,
        conflicts: [{ path: "b.txt", kind: "text", summary: "文本" }],
        note: "这次继续又遇到冲突，不能算完成。不能跳过。",
      });
      mergeSession.mockResolvedValueOnce(
        session({
          operation: "rebase",
          canAbort: true,
          canContinue: true,
          unresolved: 0,
          source: "main",
          note: "可以继续。不能跳过。",
        }),
      );
      completeMerge.mockRejectedValue({ code: "sequencer_paused", message: "这次继续又遇到冲突，不能算完成。不能跳过。", generation: 8 });
      mergeSession.mockResolvedValueOnce(paused);
      const onFailure = vi.fn();
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot: () => {},
        onGeneration: () => {},
        onFailure,
        onNotice: () => {},
        onOpenStash: () => {},
      });
      await fireEvent.click(await screen.findByRole("button", { name: "继续变基" }));
      await vi.waitFor(() => expect(completeMerge).toHaveBeenCalledWith("/repo", expect.any(String), 4, 1, "rebase"));
      await vi.waitFor(() => expect(onFailure).toHaveBeenCalled());
      expect(await screen.findByRole("button", { name: "继续变基" })).toBeTruthy();
      expect((await screen.findByRole("button", { name: "继续变基" })).hasAttribute("disabled")).toBe(true);
      expect(document.querySelector(".merge-done")).toBeNull();
      expect(screen.queryByRole("button", { name: /跳过/ })).toBeNull();
    }],
    ["拣选可以继续，不提供跳过", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(
        session({
          operation: "cherry-pick",
          canAbort: true,
          canContinue: true,
          unresolved: 0,
          note: "正在拣选（cherry-pick）。可以继续。不能跳过。",
        }),
      );
      completeMerge.mockResolvedValue({ oid: "d".repeat(40), generation: 7, summary: "已继续拣选。没有推送。", files: [], snapshot: opened.snapshot });
      mergeSession.mockResolvedValueOnce(
        session({
          operation: "cherry-pick",
          canAbort: true,
          canContinue: true,
          unresolved: 0,
          note: "正在拣选（cherry-pick）。可以继续。不能跳过。",
        }),
      );
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot: () => {},
        onGeneration: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onOpenStash: () => {},
      });
      expect(screen.queryByRole("button", { name: /跳过/ })).toBeNull();
      await fireEvent.click(await screen.findByRole("button", { name: "继续拣选" }));
      await vi.waitFor(() => expect(completeMerge).toHaveBeenCalled());
      expect(screen.queryByRole("textbox", { name: "合并说明" })).toBeNull();
      expect(screen.getByRole("button", { name: "中止拣选" })).toBeTruthy();
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("还原与中止：先确认，后续目标只能中止，列出影响路径", async () => {
  await runSteps([
    ["还原冲突显示继续/中止还原，不出现完成合并或跳过", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(
        session({
          operation: "revert",
          canAbort: true,
          canContinue: false,
          unresolved: 1,
          conflicts: [{ path: "file.txt", kind: "text", summary: "文本" }],
          note: "正在还原（revert）。还有 1 个未解决冲突，不能完成。解决后可以继续，也可以中止。不能跳过。",
        }),
      );
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot: () => {},
        onGeneration: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onOpenStash: () => {},
      });
      const continueRevert = await screen.findByRole("button", { name: "继续还原" });
      expect(continueRevert.hasAttribute("disabled")).toBe(true);
      const foot = document.querySelector<HTMLElement>(".mp-foot")!;
      expect(foot.textContent).toContain("还有 1 个未解决冲突，不能继续还原");
      expect(foot.textContent).not.toContain("停在后续目标");
      await vi.waitFor(() => expect(continueRevert.getAttribute("title")).toContain("还有 1 个未解决冲突"));
      expect(screen.getByRole("button", { name: "中止还原" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "完成合并" })).toBeNull();
      expect(screen.queryByRole("button", { name: /跳过/ })).toBeNull();
      expect(screen.getAllByText(/正在还原/).length).toBeGreaterThan(0);
      expect(screen.queryByText(/合并进行中/)).toBeNull();
    }],
    ["中止还原先确认并说明已创建的提交会被撤销", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValueOnce(
        session({
          operation: "revert",
          canAbort: true,
          canContinue: false,
          unresolved: 1,
          conflicts: [{ path: "file.txt", kind: "text", summary: "文本" }],
          note: "正在还原（revert）。还有 1 个未解决冲突，不能完成。",
        }),
      );
      mergeSession.mockResolvedValue(session());
      abortMerge.mockResolvedValue({
        generation: 8,
        wrote: false,
        paths: ["file.txt"],
        stashOids: [],
        note: "中止会撤销这次还原，并恢复原状态。",
        snapshot: opened.snapshot,
      });
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot: () => {},
        onGeneration: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onOpenStash: () => {},
      });
      await fireEvent.click(await screen.findByRole("button", { name: "中止还原" }));
      const dialog = await screen.findByRole("dialog", { name: "中止还原" });
      expect(abortMerge).toHaveBeenCalledWith("/repo", false, 4, 1);
      expect(dialog.textContent).toContain("本次还原已创建的提交也会一并撤销");
      expect(dialog.textContent).toContain("仓库回到本次还原开始前的状态");
      await fireEvent.click(within(dialog).getByRole("button", { name: "中止还原" }));
      await vi.waitFor(() => expect(abortMerge).toHaveBeenLastCalledWith("/repo", true, 8, 1));
    }],
    ["sequencer 停在后续目标时只能中止，不能把暂停说成可继续", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(
        session({
          operation: "revert",
          canAbort: true,
          canContinue: false,
          unresolved: 0,
          conflicts: [],
          note: "还原序列停在后续目标，无法继续应用。可以中止回到本次还原开始前。",
        }),
      );
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot: () => {},
        onGeneration: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onOpenStash: () => {},
      });
      const continueRevert = await screen.findByRole("button", { name: "继续还原" });
      expect(continueRevert.hasAttribute("disabled")).toBe(true);
      expect(continueRevert.getAttribute("title")).toContain("只能中止");
      expect(screen.getByRole("button", { name: "中止还原" })).toBeTruthy();
      expect(screen.getAllByText(/序列停在后续目标/).length).toBeGreaterThan(0);
    }],
    ["中止合并列出受影响路径，取消不写入", async () => {
      prepareMergeModal();
      mergeSession.mockResolvedValue(
        session({ operation: "merge", canAbort: true, canContinue: true, unresolved: 0, conflicts: [], note: "冲突已全部标记。" }),
      );
      abortMerge.mockResolvedValue({
        generation: 4,
        wrote: false,
        paths: ["a.txt", "b.txt"],
        stashOids: [],
        note: "将撤销 2 个文件的合并编辑。取消不会写入。",
        snapshot: opened.snapshot,
      });
      renderMergeModal();
      await fireEvent.click(await screen.findByRole("button", { name: "中止合并" }));
      await screen.findByRole("dialog", { name: "中止合并" });
      const impact = screen.getByRole("list", { name: "受影响的路径" }).textContent ?? "";
      expect(impact).toContain("a.txt");
      expect(impact).toContain("b.txt");
      // 确认层叠在合并任务 modal 之上，任务 modal 仍只有一个。
      expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);
      expect(screen.getByRole("button", { name: "中止合并" }).className).toContain("btn-danger");
      expect(abortMerge).toHaveBeenCalledWith("/repo", false, 4, 1);

      await fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(abortMerge).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog", { name: "中止合并" })).toBeNull();

      await fireEvent.click(screen.getByRole("button", { name: "中止合并" }));
      await screen.findByRole("list", { name: "受影响的路径" });
      await fireEvent.click(screen.getByRole("button", { name: "中止合并" }));
      await vi.waitFor(() => expect(abortMerge).toHaveBeenCalledWith("/repo", true, 4, 1));
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("从冲突到完成：未解决不能完成，明确标记才写入", async () => {
  await runSteps([
    ["未解决冲突时不能完成合并", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(
        session({
          operation: "merge",
          canAbort: true,
          unresolved: 1,
          conflicts: [{ path: "file.txt", kind: "text", summary: "文本" }],
          note: "还有 1 个未解决冲突，不能完成。",
        }),
      );
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot: () => {},
        onGeneration: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onOpenStash: () => {},
      });
      const complete = await screen.findByRole("button", { name: "完成合并" });
      expect(complete.hasAttribute("disabled")).toBe(true);
      expect(screen.getByText(/不能完成合并/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "中止合并" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /跳过/ })).toBeNull();
    }],
    ["标记冲突后保留有效快照并允许完成合并", async () => {
      prepareMergePanel();
      const initial = session({
        operation: "merge",
        canAbort: true,
        unresolved: 1,
        conflicts: [{ path: "file.txt", kind: "text", summary: "文本" }],
        note: "还有 1 个未解决冲突。",
      });
      const resolved = session({
        generation: 5,
        operation: "merge",
        canContinue: true,
        canAbort: true,
        unresolved: 0,
        conflicts: [],
        note: "冲突已全部标记。",
      });
      mergeSession.mockResolvedValue(initial);
      conflictView.mockResolvedValue({
        generation: 4,
        path: "file.txt",
        kind: "text",
        editable: true,
        ours: { present: true, binary: false, truncated: false, text: "ours\n", summary: "本地" },
        theirs: { present: true, binary: false, truncated: false, text: "theirs\n", summary: "另一侧" },
        result: { present: true, binary: false, truncated: false, text: "both\n", summary: "结果" },
        note: "可以编辑合并结果。",
      });
      resolveConflict.mockResolvedValue(resolved);
      const onSnapshot = vi.fn();
      const onFailure = vi.fn();
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot,
        onGeneration: () => {},
        onFailure,
        onNotice: () => {},
        onOpenStash: () => {},
      });
      await fireEvent.click(await screen.findByRole("button", { name: "文本冲突 file.txt" }));
      await fireEvent.click(await screen.findByRole("button", { name: "标记编辑结果" }));
      await vi.waitFor(() => expect(screen.getByRole("button", { name: "完成合并" }).hasAttribute("disabled")).toBe(false));
      expect(resolveConflict).toHaveBeenCalledWith("/repo", "file.txt", "text", "both\n", 4, 1);
      expect(onSnapshot).toHaveBeenCalledWith(resolved.snapshot);
      expect(onFailure).not.toHaveBeenCalled();
      expect(screen.getByText("冲突已全部解决")).toBeTruthy();
    }],
    ["快捷填入只编辑结果，明确标记后才写入", async () => {
      prepareMergePanel();
      mergeSession.mockResolvedValue(
        session({
          operation: "merge",
          canAbort: true,
          unresolved: 1,
          conflicts: [{ path: "file.txt", kind: "text", summary: "文本" }],
        }),
      );
      conflictView.mockResolvedValue({
        generation: 4,
        path: "file.txt",
        kind: "text",
        editable: true,
        ours: { present: true, binary: false, truncated: false, text: "ours\n", summary: "本地" },
        theirs: { present: true, binary: false, truncated: false, text: "theirs\n", summary: "另一侧" },
        result: { present: true, binary: false, truncated: false, text: "ours\n", summary: "结果" },
        note: "可以编辑合并结果。",
      });
      resolveConflict.mockReset();
      resolveConflict.mockResolvedValue(session({ operation: "merge", unresolved: 0, conflicts: [] }));
      render(MergePanel, {
        opened,
        disabled: false,
        nextId: () => 1,
        onSnapshot: () => {},
        onGeneration: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onOpenStash: () => {},
      });
      await fireEvent.click(await screen.findByRole("button", { name: "保留双方" }));
      expect(document.querySelectorAll(".three-way-pane")).toHaveLength(3);
      // 编辑栏不折行：长行靠横向滚动看完，WebKit 只认 wrap="off"。
      expect(document.querySelector(".three-way-pane textarea")?.getAttribute("wrap")).toBe("off");
      expect(screen.getByRole("region", { name: "当前分支版本" })).toBeTruthy();
      expect(screen.getByRole("region", { name: "来源分支版本" })).toBeTruthy();
      expect(resolveConflict).not.toHaveBeenCalled();
      expect((screen.getByRole("textbox", { name: "合并结果" }) as HTMLTextAreaElement).value).toBe("ours\ntheirs\n");
      await fireEvent.click(screen.getByRole("button", { name: "标记编辑结果" }));
      await vi.waitFor(() => expect(resolveConflict).toHaveBeenCalledWith("/repo", "file.txt", "text", "ours\ntheirs\n", 4, 1));
    }],
    ["有未解决冲突时底部只留一句进度和原因，全部解决后才出现合并说明", async () => {
      prepareMergeModal();
      mergeSession.mockResolvedValue(
        session({
          operation: "merge",
          canAbort: true,
          unresolved: 1,
          source: "feature",
          conflicts: [{ path: "a.txt", kind: "both_modified", stages: [] } as never],
        }),
      );
      renderMergeModal();
      const foot = await vi.waitFor(() => {
        const node = document.querySelector<HTMLElement>(".mp-foot .mp-status");
        expect(node).toBeTruthy();
        return node!;
      });
      // 可见文字不再重复数量：总进度只在侧栏；数量留给读屏与悬停。
      expect(foot.querySelector(".truncate")?.textContent).toBe("全部标记后才能完成合并，标记时会写入并暂存");
      expect(document.querySelector(".conflict-sidebar-head .count")).toBeNull();
      expect(screen.getByRole("button", { name: "完成合并" }).className).not.toContain("btn-primary");
      // 收起文件列表后总进度不在眼前，未解决数改由入口上的危险角标给出。
      await fireEvent.click(screen.getByRole("button", { name: "收起冲突文件列表" }));
      expect(screen.getByRole("button", { name: "展开冲突文件列表" }).querySelector(".count.danger")?.textContent).toBe("1");
      await fireEvent.click(screen.getByRole("button", { name: "展开冲突文件列表" }));
      expect(document.querySelector(".mp-toggle-files .count")).toBeNull();
      expect(foot.textContent).toContain("已解决 0 / 1 个文件，还有 1 个未解决冲突，不能完成合并");
      expect(document.querySelectorAll(".mp-foot .mp-status")).toHaveLength(1);
      expect(screen.queryByRole("textbox", { name: "合并说明" })).toBeNull();
      // 侧栏一开始就给出整体进度：0 / 1，不等第一个文件解决才出现。
      const progress = screen.getByRole("progressbar", { name: "冲突处理进度" });
      expect(progress.getAttribute("aria-valuenow")).toBe("0");
      expect(progress.getAttribute("aria-valuemax")).toBe("1");
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("跨文件冲突：前后跳转、跳过已完成文件，草稿仍在", async () => {
  await runSteps([
    ["只有 1 处冲突时，下一处未处理切到下一个文件的首处，焦点在目标冲突上，显示文件序号", async () => {
      prepareMergeModal();
      setup(["a.txt", "b.txt"], { "b.txt": textView("b.txt", 2) });
      await title("a.txt");
      expect(label()).toBe("文件 1 / 2· 第 1 / 1 处");
      await next();
      await title("b.txt");
      await vi.waitFor(() => expect(document.activeElement).toBe(stream()));
      expect(label()).toBe("文件 2 / 2· 第 1 / 2 处");
    }],
    ["上一处跨到上一个文件的末处；F7 与 Alt 键走同一逻辑", async () => {
      prepareMergeModal();
      setup(["a.txt", "b.txt"], { "a.txt": textView("a.txt", 3) });
      await title("a.txt");
      await fireEvent.keyDown(stream(), { key: "ArrowDown", altKey: true });
      await fireEvent.keyDown(stream(), { key: "F7" });
      expect(label()).toContain("第 3 / 3 处");
      await fireEvent.keyDown(stream(), { key: "F7" });
      await title("b.txt");
      await vi.waitFor(() => expect(document.activeElement).toBe(stream()));
      await fireEvent.keyDown(stream(), { key: "F7", shiftKey: true });
      await title("a.txt");
      await vi.waitFor(() => expect(label()).toContain("第 3 / 3 处"));
    }],
    ["跨文件后回来，已选的草稿还在", async () => {
      prepareMergeModal();
      setup(["a.txt", "b.txt"], { "a.txt": textView("a.txt", 2) });
      await title("a.txt");
      await fireEvent.keyDown(stream(), { key: "2" });
      expect(label()).toContain("第 2 / 2 处");
      await fireEvent.keyDown(stream(), { key: "F7" });
      await title("b.txt");
      await fireEvent.keyDown(stream(), { key: "F7", shiftKey: true });
      await title("a.txt");
      await vi.waitFor(() => expect(document.querySelectorAll('[data-hunk-state="resolved"]')).toHaveLength(1));
      expect(label(), "落在没选的那一处").toContain("第 2 / 2 处");
      expect(screen.getByRole("button", { name: /a\.txt$/ }).textContent).toContain("1/2");
    }],
    ["选完的文件被跳过，二进制文件不被跳过且按文件停留", async () => {
      prepareMergeModal();
      setup(["a.txt", "b.txt", "c.png", "d.txt"], { "c.png": binaryView("c.png") });
      await title("a.txt");
      await next();
      await title("b.txt");
      await fireEvent.keyDown(stream(), { key: "1" });
      await next();
      await vi.waitFor(() => expect(document.querySelector(".conflict-editor-head h2")?.textContent).toBe("c.png"));
      await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector(".conflict-editor")));
      expect(label()).toBe("文件 3 / 4");
      await fireEvent.keyDown(document.activeElement as HTMLElement, { key: "F7" });
      await title("d.txt");
      await fireEvent.keyDown(stream(), { key: "F7" });
      await title("a.txt");
      await fireEvent.keyDown(stream(), { key: "F7" });
      await vi.waitFor(() => expect(document.querySelector(".conflict-editor-head h2")?.textContent).toBe("c.png"));
    }],
    ["整文件编辑的草稿在切换后保留", async () => {
      prepareMergeModal();
      setup(["a.txt", "b.txt"]);
      await title("a.txt");
      await fireEvent.click(screen.getByRole("button", { name: /整文件编辑/ }));
      await fireEvent.input(screen.getByRole("textbox", { name: "合并结果" }), { target: { value: "hand written\n" } });
      await next();
      await title("b.txt");
      await fireEvent.keyDown(stream(), { key: "F7" });
      await title("a.txt");
      const area = (await screen.findByRole("textbox", { name: "合并结果" })) as HTMLTextAreaElement;
      expect(area.value).toBe("hand written\n");
      await vi.waitFor(() => expect(document.activeElement).toBe(area));
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("放弃与撤销：只处理所选，在途不能取消，说明原因与影响", async () => {
  await runSteps([
    ["取消放弃不写入，确认只提交所选文件", async () => {
      prepareDiscard();
      discardChanges.mockResolvedValue({
        generation: 4,
        wrote: false,
        boundary: "确认只影响所选文件。取消不写入，未选择的文件保持原内容。",
        snapshot: opened.snapshot,
        files: [
          {
            path: "drop.txt",
            originalPath: "from.txt",
            staged: "renamed",
            unstaged: "none",
            untracked: false,
            impact: "这是重命名：from.txt → drop.txt。确认后原路径和新路径都会回到当前提交。",
            recovery: "放弃后 Git 不保留这份未提交内容，本应用不能撤销这次放弃。",
          },
          {
            path: "keep.txt",
            originalPath: null,
            staged: "none",
            unstaged: "modified",
            untracked: false,
            impact: "未暂存的修改会回到当前提交。",
            recovery: "放弃后 Git 不保留这份未提交内容，本应用不能撤销这次放弃。",
          },
        ],
      });
      render(RecoveryActions, {
        opened,
        disabled: false,
        nextId: () => 2,
        onSnapshot: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onMerge: () => {},
      });
      await fireEvent.click(screen.getByRole("button", { name: discardActionLabel() }));
      expect(await screen.findByText(/取消不写入/)).toBeTruthy();
      expect(screen.getByText("from.txt → drop.txt")).toBeTruthy();
      expect(screen.getByText(/原路径和新路径都会回到当前提交/)).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(discardChanges).toHaveBeenCalledTimes(1);
      expect(discardChanges).toHaveBeenCalledWith("/repo", ["keep.txt", "drop.txt"], false, 4, 2);
      await fireEvent.click(screen.getByRole("button", { name: discardActionLabel() }));
      await screen.findByText(/取消不写入/);
      await fireEvent.click(screen.getByRole("button", { name: /个文件的修改$/ }));
      expect(discardChanges).toHaveBeenLastCalledWith("/repo", ["keep.txt"], true, 4, 2);
    }],
    ["放弃写入在途时不能取消：Esc、关闭和取消都不生效，结果落地后才收起", async () => {
      prepareDiscard();
      discardChanges.mockReset();
      discardChanges.mockResolvedValueOnce({
        generation: 4,
        wrote: false,
        boundary: "取消不写入。",
        files: [{ path: "keep.txt", originalPath: null, staged: "none", unstaged: "modified", untracked: false, impact: "回到当前提交。", recovery: "不能找回。" }],
        snapshot: opened.snapshot,
      });
      let finish: (value: unknown) => void = () => {};
      discardChanges.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      render(RecoveryActions, {
        opened,
        disabled: false,
        nextId: () => 2,
        onSnapshot: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onMerge: () => {},
      });
      await fireEvent.click(screen.getByRole("button", { name: discardActionLabel() }));
      await screen.findByText(/取消不写入/);
      await fireEvent.click(screen.getByRole("button", { name: /个文件的修改$/ }));
      await tick();
      expect(screen.getByRole("button", { name: "取消" }).hasAttribute("disabled")).toBe(true);
      expect(screen.getByRole("button", { name: "关闭对话框" }).hasAttribute("disabled")).toBe(true);
      await fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.getByRole("dialog"), "结果未定时不收起").toBeTruthy();

      finish({ generation: 5, wrote: true, boundary: "", files: [], snapshot: opened.snapshot });
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }],
    ["不能撤销时说明原因且不写入", async () => {
      prepareDiscard();
      undoCommit.mockResolvedValue({
        generation: 4,
        code: "undo_pushed",
        eligible: false,
        wrote: false,
        headOid: "a".repeat(40),
        parentOid: "b".repeat(40),
        summary: "已经推送",
        reason: "这个提交已经出现在该远程的分支上，未改写共享历史。",
        snapshot: opened.snapshot,
      });
      render(RecoveryActions, {
        opened,
        disabled: false,
        nextId: () => 3,
        onSnapshot: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onMerge: () => {},
      });
      await fireEvent.click(screen.getByRole("button", { name: undoActionLabel() }));
      const undoDialog = await screen.findByRole("dialog");
      expect(await within(undoDialog).findByText(/未改写共享历史/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "确认撤销提交" }).getAttribute("aria-disabled")).toBe("true");
      await fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(undoCommit).toHaveBeenCalledTimes(1);
      expect(undoCommit).toHaveBeenCalledWith("/repo", "a".repeat(40), false, 4, 3);
    }],
    ["撤销的确认按钮是危险语义并列出受影响提交", async () => {
      prepareDiscard();
      undoCommit.mockResolvedValue({
        generation: 4,
        code: "undo_ready",
        eligible: true,
        wrote: false,
        headOid: "a".repeat(40),
        parentOid: "b".repeat(40),
        summary: "修复登录跳转",
        reason: "这个提交还没有推送，可以撤销。",
        snapshot: opened.snapshot,
      });
      render(RecoveryActions, {
        opened,
        disabled: false,
        nextId: () => 3,
        onSnapshot: () => {},
        onFailure: () => {},
        onNotice: () => {},
        onMerge: () => {},
      });
      await fireEvent.click(screen.getByRole("button", { name: undoActionLabel() }));
      const confirm = await screen.findByRole("button", { name: "确认撤销提交" });
      expect(confirm.className).toContain("btn-danger");
      expect(screen.getByText("修复登录跳转")).toBeTruthy();
      expect(screen.getByText("aaaaaaa")).toBeTruthy();
      expect(undoCommit).toHaveBeenCalledWith("/repo", "a".repeat(40), false, 4, 3);
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("修订最近提交：预填、成功、失败保留草稿、不可用原因、切仓作废", async () => {
  await runSteps([
    ["没有暂存改动时复选框禁用，超过 16 KiB 的完整说明原样预填", async () => {
      prepareAmend();
      const long = `长说明\n\n${"0123456789abcdef".repeat(1200)}`;
      const current = preview({ message: long, stagedPaths: [] });
      amendCommit.mockResolvedValueOnce(current);
      render(RecoveryActions, { props: actionProps() });
      await fireEvent.click(screen.getByRole("menuitem", { name: amendActionLabel() }));
      const dialog = await screen.findByRole("dialog", { name: "修订最近提交" });
      const message = within(dialog).getByLabelText("修订后的提交说明") as HTMLTextAreaElement;
      expect(message.value).toBe(long);
      const checkbox = within(dialog).getByLabelText("纳入当前暂存改动") as HTMLInputElement;
      expect(checkbox.checked).toBe(false);
      expect(checkbox.disabled).toBe(true);
      expect(within(dialog).getByText(/当前没有已暂存改动/)).toBeTruthy();
    }],
    ["说明未变化时不能写入；改说明并明确纳入暂存后确认，成功更新快照", async () => {
      prepareAmend();
      const current = preview();
      const done = {
        ...current,
        generation: 5,
        wrote: true,
        headOid: "c".repeat(40),
        summary: "更新后的说明",
        message: "更新后的说明",
        note: "已用新的修订提交替换最近提交。没有推送。",
        snapshot: {
          ...opened.snapshot,
          generation: 5,
          branch: { ...opened.snapshot.branch, headOid: "c".repeat(40) },
        },
      };
      amendCommit.mockResolvedValueOnce(current).mockResolvedValueOnce(done);
      const props = actionProps();
      render(RecoveryActions, { props });
      await fireEvent.click(screen.getByRole("menuitem", { name: amendActionLabel() }));
      const dialog = await screen.findByRole("dialog", { name: "修订最近提交" });
      await fireEvent.click(within(dialog).getByLabelText("纳入当前暂存改动"));
      const message = within(dialog).getByLabelText("修订后的提交说明") as HTMLTextAreaElement;
      await fireEvent.input(message, { target: { value: "更新后的说明" } });
      expect(within(dialog).getByRole("button", { name: "确认修订提交" }).hasAttribute("disabled")).toBe(false);
      await fireEvent.click(within(dialog).getByRole("button", { name: "确认修订提交" }));
      await vi.waitFor(() =>
        expect(amendCommit).toHaveBeenLastCalledWith("/repo", head, "更新后的说明", true, token, true, 4, 1),
      );
      expect(props.onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 5 }));
      expect(props.onNotice).toHaveBeenCalledWith(done.note);
      expect(screen.queryByRole("dialog", { name: "修订最近提交" })).toBeNull();
    }],
    ["确认失败保留弹层和草稿；重新预览刷新事实后仍可再次确认", async () => {
      prepareAmend();
      const current = preview();
      const refreshed = { ...current, generation: 5, stagedToken: "e".repeat(64) };
      const done = {
        ...refreshed,
        wrote: true,
        headOid: "d".repeat(40),
        note: "已修订最近提交。没有推送。",
        snapshot: {
          ...opened.snapshot,
          generation: 5,
          branch: { ...opened.snapshot.branch, headOid: "d".repeat(40) },
        },
      };
      amendCommit
        .mockResolvedValueOnce(current)
        .mockRejectedValueOnce({ code: "amend_stale_index", message: "暂存区在预览后已经变化，未修订提交。", generation: 5 })
        .mockResolvedValueOnce(refreshed)
        .mockResolvedValueOnce(done);
      refreshStatus.mockResolvedValue({ ...opened.snapshot, generation: 5 });
      const props = actionProps();
      render(RecoveryActions, { props });
      await fireEvent.click(screen.getByRole("menuitem", { name: amendActionLabel() }));
      const dialog = await screen.findByRole("dialog", { name: "修订最近提交" });
      const message = within(dialog).getByLabelText("修订后的提交说明") as HTMLTextAreaElement;
      await fireEvent.input(message, { target: { value: "新的说明\n\n正文" } });
      await fireEvent.click(within(dialog).getByRole("button", { name: "确认修订提交" }));
      await vi.waitFor(() => expect(amendCommit).toHaveBeenCalledTimes(2));
      expect(props.onFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "amend_stale_index" }));
      expect(await screen.findByText(/暂存区在预览后已经变化/)).toBeTruthy();
      expect((within(dialog).getByLabelText("修订后的提交说明") as HTMLTextAreaElement).value).toBe("新的说明\n\n正文");

      await fireEvent.click(within(dialog).getByRole("button", { name: /重新预览/ }));
      await vi.waitFor(() => expect(refreshStatus).toHaveBeenCalledWith("/repo", 4, 1));
      await vi.waitFor(() => expect(amendCommit).toHaveBeenCalledTimes(3));
      expect(amendCommit).toHaveBeenLastCalledWith("/repo", head, null, false, null, false, 5, 1);
      expect(await screen.findByText(/预览已刷新，请再次确认/)).toBeTruthy();
      expect((within(dialog).getByLabelText("修订后的提交说明") as HTMLTextAreaElement).value).toBe("新的说明\n\n正文");

      await fireEvent.click(within(dialog).getByRole("button", { name: "确认修订提交" }));
      await vi.waitFor(() =>
        expect(amendCommit).toHaveBeenLastCalledWith("/repo", head, "新的说明\n\n正文", false, "e".repeat(64), true, 5, 1),
      );
      expect(props.onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 5 }));
      expect(screen.queryByRole("dialog", { name: "修订最近提交" })).toBeNull();
    }],
    ["不可用预览就地说明原因，合并提交没有可执行修订", async () => {
      prepareAmend();
      amendCommit.mockResolvedValueOnce(
        preview({
          code: "amend_merge",
          eligible: false,
          stagedToken: null,
          note: "这是合并提交，不能用这个入口修订。仓库没有改动。",
        }),
      );
      render(RecoveryActions, { props: actionProps() });
      await fireEvent.click(screen.getByRole("menuitem", { name: amendActionLabel() }));
      const dialog = await screen.findByRole("dialog", { name: "修订最近提交" });
      expect(within(dialog).getByText("这是合并提交，不能用这个入口修订。仓库没有改动。")).toBeTruthy();
      const confirm = within(dialog).getByRole("button", { name: "确认修订提交" });
      expect(confirm.getAttribute("aria-disabled")).toBe("true");
      expect(document.getElementById(confirm.getAttribute("aria-describedby") ?? "")?.textContent).toContain("合并提交");
      await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
      expect(amendCommit).toHaveBeenCalledTimes(1);
    }],
    ["仓库切换使旧修订确认作废，不写入新仓库", async () => {
      prepareAmend();
      amendCommit.mockResolvedValueOnce(preview());
      const props = actionProps();
      const view = render(RecoveryActions, { props });
      await fireEvent.click(screen.getByRole("menuitem", { name: amendActionLabel() }));
      await screen.findByRole("dialog", { name: "修订最近提交" });
      await view.rerender({ ...props, opened: otherOpened });
      await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "修订最近提交" })).toBeNull());
      expect(props.onNotice).toHaveBeenCalledWith("仓库已切换，修订提交的确认已作废，没有写入任何内容。");
      expect(amendCommit).toHaveBeenCalledTimes(1);
    }],
  ]);
}, 5 * STEP_TIMEOUT);
