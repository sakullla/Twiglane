import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSubmenu, pickMenuItem, rootMenu } from "./helpers/menu";
import type {
  BisectState,
  CommitDetail,
  DiffResponse,
  HistoryCommit,
  OpenedRepository,
  StashDetail,
  StashState,
} from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  historyPage: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  commitWorktreeFileDiff: vi.fn(),
  compareFiles: vi.fn(),
  compareFileDiff: vi.fn(),
  fileHistory: vi.fn(),
  stashState: vi.fn(),
  stashDetail: vi.fn(),
  stashFileDiff: vi.fn(),
  saveStash: vi.fn(),
  applyStash: vi.fn(),
  popStash: vi.fn(),
  deleteStash: vi.fn(),
  stashBranch: vi.fn(),
  cherryPickCommits: vi.fn(),
  revertCommits: vi.fn(),
  amendCommit: vi.fn(),
  refreshStatus: vi.fn(),
  undoCommit: vi.fn(),
  checkoutCommit: vi.fn(),
  revealPath: vi.fn(),
  createBranchFrom: vi.fn(),
  mergeSession: vi.fn(),
  commitBranches: vi.fn(),
  remoteHasCapability: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks,
  remoteHasCapability: mocks.remoteHasCapability,
}));

import CommitWorktreeDiffModal from "../src/lib/components/CommitWorktreeDiffModal.svelte";
import HistoryPanel from "../src/lib/components/HistoryPanel.svelte";
import StashModal from "../src/lib/components/StashModal.svelte";
import StatusBar from "../src/lib/components/StatusBar.svelte";

function makeCommit(index: number, extra: Partial<HistoryCommit> = {}): HistoryCommit {
  const hex = index.toString(16).padStart(4, "0");
  const parentHex = (index + 1).toString(16).padStart(4, "0");
  return {
    oid: `${"a".repeat(36)}${hex}`,
    parents: [`${"a".repeat(36)}${parentHex}`],
    summary: `commit-${index}`,
    authorName: "Alice",
    authorEmail: "alice@example.com",
    authoredAt: 1_700_000_000 - index * 3600,
    labels: index === 0 ? [{ name: "main", kind: "branch", current: true }] : [],
    ...extra,
  };
}

function makeOpened(overrides: Partial<OpenedRepository> = {}): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 5,
    snapshot: {
      generation: 5,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: makeCommit(0).oid,
        upstream: "origin/main",
        ahead: 2,
        behind: 0,
        liveRemoteChecked: true,
        remoteCheckedAtMs: Date.now(),
        remoteCheckStale: false,
      },
      files: [],
    },
    draft: "",
    watchDegraded: false,
    ...overrides,
  };
}

const sampleDiff: DiffResponse = {
  generation: 5,
  path: "src/app.ts",
  staged: false,
  binary: false,
  text: null,
  summary: "修改",
  additions: 2,
  deletions: 1,
  complete: true,
  truncated: false,
  snapshot: "snap",
  offset: 0,
  totalLines: 3,
  hunks: [{ index: 0, header: "@@ -1,2 +1,3 @@", complete: true, stageable: false, startLine: 0, lineCount: 3 }],
  lines: [
    { kind: "hunk", text: "@@ -1,2 +1,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
    { kind: "del", text: "-const oldVal = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+const newVal = 2;", oldNo: null, newNo: 1, hunkIndex: 0 },
  ],
};

beforeEach(() => {
  localStorage.clear();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.remoteHasCapability.mockReturnValue(true);
  mocks.commitBranches.mockResolvedValue({ generation: 5, branches: ["main"] });
  mocks.commitFileDiff.mockResolvedValue(sampleDiff);
  mocks.stashState.mockResolvedValue({
    generation: 5,
    preview: {
      includeUntracked: false,
      canSave: false,
      trackedCount: 0,
      untrackedCount: 0,
      ignoredCount: 0,
      trackedPaths: [],
      untrackedPaths: [],
      ignoredPaths: [],
      summary: "工作区干净",
    },
    records: [],
    snapshot: makeOpened().snapshot,
  } satisfies StashState);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("R2：历史文件右键恢复与工作区对比", () => {
  it("文件右键菜单展示恢复此版本、恢复到提交之前与工作区对比并正确派发参数", async () => {
    const c0 = makeCommit(0);
    const onRestoreCommitFile = vi.fn();
    const onCompareCommitWorktree = vi.fn();
    mocks.historyPage.mockResolvedValue({
      generation: 5,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0],
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    const detail: CommitDetail = {
      generation: 5,
      commit: c0,
      body: "",
      root: false,
      merge: false,
      selectedParent: c0.parents[0],
      files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 2, deletions: 1 }],
    };
    mocks.commitDetail.mockResolvedValue(detail);

    render(HistoryPanel, {
      props: {
        opened: makeOpened(),
        filePath: null,
        disabled: false,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onFailure: vi.fn(),
        onFilePath: vi.fn(),
        onClearFile: vi.fn(),
        onRestoreCommitFile,
        onCompareCommitWorktree,
      },
    });

    const fileRow = await waitFor(() => {
      const node = document.querySelector<HTMLElement>(".history-files .file-row");
      expect(node).toBeTruthy();
      return node!;
    });

    await fireEvent.contextMenu(fileRow);
    await fireEvent.click(screen.getByRole("menuitem", { name: "恢复此文件到此版本…" }));
    expect(onRestoreCommitFile).toHaveBeenCalledWith({
      commit: c0,
      parentOid: c0.parents[0],
      file: detail.files[0],
      mode: "at",
    });

    await fireEvent.contextMenu(fileRow);
    await fireEvent.click(screen.getByRole("menuitem", { name: "恢复到此提交之前…" }));
    expect(onRestoreCommitFile).toHaveBeenCalledWith({
      commit: c0,
      parentOid: c0.parents[0],
      file: detail.files[0],
      mode: "before",
    });

    await fireEvent.contextMenu(fileRow);
    await fireEvent.click(screen.getByRole("menuitem", { name: "与当前工作区对比" }));
    expect(onCompareCommitWorktree).toHaveBeenCalledWith({
      commit: c0,
      file: detail.files[0],
    });
  });

  it("首个提交无父提交、非普通文件或旧版远端时灰显并说明原因", async () => {
    const rootCommit = makeCommit(0, { parents: [] });
    mocks.historyPage.mockResolvedValue({
      generation: 5,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [rootCommit],
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    mocks.commitDetail.mockResolvedValue({
      generation: 5,
      commit: rootCommit,
      body: "",
      root: true,
      merge: false,
      selectedParent: null,
      files: [
        { path: "README.md", originalPath: null, status: "added", additions: 5, deletions: 0 },
        { path: "link-entry", originalPath: null, status: "typeChanged", additions: 0, deletions: 0 },
      ],
    } satisfies CommitDetail);

    const view = render(HistoryPanel, {
      props: {
        opened: makeOpened(),
        filePath: null,
        disabled: false,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onFailure: vi.fn(),
        onFilePath: vi.fn(),
        onClearFile: vi.fn(),
        onRestoreCommitFile: vi.fn(),
        onCompareCommitWorktree: vi.fn(),
      },
    });

    const rows = await waitFor(() => {
      const nodes = document.querySelectorAll<HTMLElement>(".history-files .file-row");
      expect(nodes.length).toBe(2);
      return nodes;
    });

    // 首个提交：恢复到此版本可用，恢复到此提交之前灰显并说明原因（ContextMenu 使用 aria-disabled 保留键盘可读性）。
    await fireEvent.contextMenu(rows[0]);
    const atItem = screen.getByRole("menuitem", { name: /恢复此文件到此版本/ });
    const beforeItem = screen.getByRole("menuitem", { name: /恢复到此提交之前/ });
    expect(atItem.getAttribute("aria-disabled")).not.toBe("true");
    expect(beforeItem.getAttribute("aria-disabled")).toBe("true");
    expect(beforeItem.getAttribute("title")).toContain("首个提交没有父提交");

    // 非普通文件（typeChanged）：两项恢复均灰显并说明原因。
    await fireEvent.contextMenu(rows[1]);
    const nonRegularAt = screen.getByRole("menuitem", { name: /恢复此文件到此版本/ });
    expect(nonRegularAt.getAttribute("aria-disabled")).toBe("true");
    expect(nonRegularAt.getAttribute("title")).toContain("子模块或非普通文件");

    // 旧版远端缺少能力：灰显并提示升级远端组件。
    mocks.remoteHasCapability.mockReturnValue(false);
    await view.rerender({
      opened: makeOpened({ summary: { name: "remote", path: "ssh://host1/srv/repo" } }),
    });
    const remoteRows = await waitFor(() => {
      expect(mocks.historyPage).toHaveBeenCalledWith("ssh://host1/srv/repo", "", 0, 5, 1);
      const nodes = document.querySelectorAll<HTMLElement>(".history-files .file-row");
      expect(nodes.length).toBe(2);
      return nodes;
    });
    await fireEvent.contextMenu(remoteRows[0]);
    const remoteRestore = screen.getByRole("menuitem", { name: /恢复此文件到此版本/ });
    const remoteCompare = screen.getByRole("menuitem", { name: /与当前工作区对比/ });
    expect(remoteRestore.getAttribute("aria-disabled")).toBe("true");
    expect(remoteRestore.getAttribute("title")).toContain("升级远端组件");
    expect(remoteCompare.getAttribute("aria-disabled")).toBe("true");
    expect(remoteCompare.getAttribute("title")).toContain("升级远端组件");
  });

  it("CommitWorktreeDiffModal 只读展示提交与工作区差异、处理无差异与旧版远端降级", async () => {
    const c0 = makeCommit(0);
    mocks.commitWorktreeFileDiff.mockResolvedValueOnce(sampleDiff);

    const onGeneration = vi.fn();
    const view = render(CommitWorktreeDiffModal, {
      props: {
        opened: makeOpened(),
        commitOid: c0.oid,
        commitSummary: c0.summary,
        relativePath: "src/app.ts",
        nextId: () => 1,
        onGeneration,
        onClose: vi.fn(),
      },
    });

    expect(screen.getByRole("heading", { name: new RegExp(`提交 ${c0.oid.slice(0, 7)} ↔ 当前工作区`) })).toBeTruthy();
    await waitFor(() => expect(mocks.commitWorktreeFileDiff).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector(".cw-diff-body")?.textContent).toContain("const newVal = 2;"));

    // 相同内容时展示无差异空态。
    mocks.commitWorktreeFileDiff.mockResolvedValueOnce({ ...sampleDiff, lines: [], hunks: [], totalLines: 0, summary: "所选历史提交与当前工作区内容一致。" });
    await fireEvent.click(screen.getByRole("button", { name: "重新对比" }));
    await waitFor(() => expect(document.querySelector("[data-cw-identical]")).toBeTruthy());
    expect(document.querySelector("[data-cw-summary]")?.textContent).toContain("内容一致");

    // 单侧或双侧文件不存在导致 lines 为空时：如实展示缺失提示与后端 summary，不误报「内容一致」。
    mocks.commitWorktreeFileDiff.mockResolvedValueOnce({
      ...sampleDiff,
      lines: [],
      hunks: [],
      totalLines: 0,
      summary: "该文件在所选历史提交与当前工作区中均不存在。",
    });
    await fireEvent.click(screen.getAllByRole("button", { name: "重新对比" })[0]);
    await waitFor(() => expect(document.querySelector("[data-cw-missing]")).toBeTruthy());
    expect(document.querySelector("[data-cw-identical]")).toBeNull();
    expect(document.querySelector("[data-cw-summary]")?.textContent).toContain("均不存在");

    // 旧版远端缺少 commitWorktreeFileDiff 能力时给出明确升级提示，不再调用后端。
    mocks.commitWorktreeFileDiff.mockClear();
    mocks.remoteHasCapability.mockReturnValue(false);
    await view.rerender({
      opened: makeOpened({ summary: { name: "remote", path: "ssh://host1/srv/repo" } }),
    });
    await waitFor(() => expect(document.querySelector("[data-cw-remote-unsupported]")).toBeTruthy());
    expect(mocks.commitWorktreeFileDiff).not.toHaveBeenCalled();
  });
});

describe("R3 & R5：历史 Bisect 徽标与启动入口、快捷 Reword/Drop 与工具栏快捷撤销", () => {
  it("提交行渲染 Bisect 徽标，工具栏更多菜单与提交右键按条件启用或拦截", async () => {
    const c0 = makeCommit(0);
    const c1 = makeCommit(1);
    const mergeCommit = makeCommit(2, { parents: [makeCommit(3).oid, makeCommit(4).oid] });
    const onStartBisect = vi.fn();
    const onQuickUndo = vi.fn();
    const onQuickCommitRewrite = vi.fn();
    const onOpenReflog = vi.fn();

    mocks.historyPage.mockResolvedValue({
      generation: 5,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c1, mergeCommit],
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    mocks.commitDetail.mockResolvedValue({
      generation: 5,
      commit: c0,
      body: "",
      root: false,
      merge: false,
      selectedParent: c0.parents[0],
      files: [],
    });

    const activeBisect: BisectState = {
      active: true,
      generation: 5,
      originalRef: "main",
      currentOid: c1.oid,
      currentSummary: c1.summary,
      badOid: c0.oid,
      goodOids: [mergeCommit.oid],
      skipOids: [],
      remainingSteps: 1,
      remainingCommits: 2,
      culpritOid: null,
      culpritSummary: null,
      statusNote: "正在二分排查",
    };

    const view = render(HistoryPanel, {
      props: {
        opened: makeOpened(),
        filePath: null,
        disabled: false,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onFailure: vi.fn(),
        onFilePath: vi.fn(),
        onClearFile: vi.fn(),
        bisectState: activeBisect,
        onStartBisect,
        onQuickUndo,
        onQuickCommitRewrite,
        onOpenReflog,
      },
    });

    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
    expect(document.querySelector('[data-bisect-badge="bad"]')?.textContent?.trim()).toBe("有问题");
    expect(document.querySelector('[data-bisect-badge="current"]')?.textContent?.trim()).toBe("当前排查");
    expect(document.querySelector('[data-bisect-badge="good"]')?.textContent?.trim()).toBe("正常");

    // 工具栏更多菜单：快捷撤销 + 二分排查（无英文 Bisect 混排）+ 操作记录。
    await fireEvent.click(screen.getByRole("button", { name: "更多历史工具" }));
    expect(screen.getByRole("menuitem", { name: "查看二分排查进度…" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("menuitem", { name: "撤销上一步操作…" }));
    expect(onQuickUndo).toHaveBeenCalledTimes(1);

    // 结束 bisect 后：HEAD 消除「修订最近提交」与「修改此提交说明」重叠；非 HEAD 在「改写历史 ▸」支持 Reword / Drop；「更多 ▸」支持开始二分排查；合并提交拦截 Reword / Drop。
    await view.rerender({ bisectState: null });
    const rows = screen.getAllByRole("option");
    await fireEvent.contextMenu(rows[0]);
    const headRewrite = await openSubmenu(rootMenu(), "改写历史");
    expect(within(headRewrite).queryByRole("menuitem", { name: "修改此提交说明…" })).toBeNull();
    await fireEvent.click(within(headRewrite).getByRole("menuitem", { name: "丢弃此提交…" }));
    expect(onQuickCommitRewrite).toHaveBeenCalledWith(c0, "drop");

    await fireEvent.contextMenu(rows[1]);
    await pickMenuItem(rootMenu(), "改写历史", "修改此提交说明…");
    expect(onQuickCommitRewrite).toHaveBeenCalledWith(c1, "reword");

    await fireEvent.contextMenu(rows[0]);
    await pickMenuItem(rootMenu(), "更多", "从这里开始二分排查…");
    expect(onStartBisect).toHaveBeenCalledWith(c0);

    // 合并提交右键：「改写历史 ▸」中 Reword 与 Drop 灰显并说明原因。
    await fireEvent.contextMenu(rows[2]);
    const mergeRewrite = await openSubmenu(rootMenu(), "改写历史");
    const mergeReword = within(mergeRewrite).getByRole("menuitem", { name: /修改此提交说明/ });
    const mergeDrop = within(mergeRewrite).getByRole("menuitem", { name: /丢弃此提交/ });
    expect(mergeReword.getAttribute("aria-disabled")).toBe("true");
    expect(mergeReword.getAttribute("title")).toContain("合并提交");
    expect(mergeDrop.getAttribute("aria-disabled")).toBe("true");
  });

  it("R5 quickRewriteReason 精确识别 ahead>0 时的已推送提交、all 范围且 ahead===0 以及其他分支提交", async () => {
    const c0 = makeCommit(0, { labels: [{ name: "main", kind: "branch", current: true }] });
    const c0b = makeCommit(1, { labels: [] });
    const c1 = makeCommit(2, { labels: [{ name: "origin/main", kind: "remote", current: false }] });
    const c2 = makeCommit(3, { labels: [] });
    const c3 = makeCommit(4, { parents: [], labels: [] });
    const otherBranch = makeCommit(9, {
      parents: [c1.oid],
      labels: [{ name: "feature/other", kind: "branch", current: false }],
    });

    // 1. ahead > 0 且 scope === "all"：未推送非 HEAD（c0b）可修改说明、HEAD（c0）可丢弃；已推送 c1/c2 与其他分支 otherBranch 均禁用
    mocks.historyPage.mockResolvedValue({
      generation: 5,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c0b, otherBranch, c1, c2, c3],
      scope: "all",
      branches: ["main", "feature/other"],
      head: "main",
    });
    mocks.commitDetail.mockResolvedValue({
      generation: 5,
      commit: c0,
      body: "",
      root: false,
      merge: false,
      selectedParent: c0.parents[0],
      files: [],
    });

    const view = render(HistoryPanel, {
      props: {
        opened: makeOpened(),
        filePath: null,
        disabled: false,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onFailure: vi.fn(),
        onFilePath: vi.fn(),
        onClearFile: vi.fn(),
        onQuickCommitRewrite: vi.fn(),
      },
    });

    const rows = await waitFor(() => {
      const items = screen.getAllByRole("option");
      expect(items).toHaveLength(6);
      return items;
    });

    // c0（未推送当前分支 HEAD）-> 改写历史内丢弃可用且不重复展示修改说明
    await fireEvent.contextMenu(rows[0]);
    const headRewrite = await openSubmenu(rootMenu(), "改写历史");
    expect(within(headRewrite).queryByRole("menuitem", { name: /修改此提交说明/ })).toBeNull();
    expect(within(headRewrite).getByRole("menuitem", { name: /丢弃此提交/ }).getAttribute("aria-disabled")).not.toBe("true");

    // c0b（未推送当前分支非 HEAD）-> 改写历史内修改说明可用
    await fireEvent.contextMenu(rows[1]);
    const unpushedRewrite = await openSubmenu(rootMenu(), "改写历史");
    expect(within(unpushedRewrite).getByRole("menuitem", { name: /修改此提交说明/ }).getAttribute("aria-disabled")).not.toBe("true");

    // otherBranch（其他分支提交）-> 禁用且说明不在当前分支线性历史
    await fireEvent.contextMenu(rows[2]);
    const otherRewrite = await openSubmenu(rootMenu(), "改写历史");
    const otherReword = within(otherRewrite).getByRole("menuitem", { name: /修改此提交说明/ });
    expect(otherReword.getAttribute("aria-disabled")).toBe("true");
    expect(otherReword.getAttribute("title")).toContain("不在当前分支");

    // c1（带有 origin/main 标签）与 c2（origin/main 祖先）-> 禁用且说明已推送
    await fireEvent.contextMenu(rows[3]);
    const pushedRewrite = await openSubmenu(rootMenu(), "改写历史");
    const pushedReword = within(pushedRewrite).getByRole("menuitem", { name: /修改此提交说明/ });
    expect(pushedReword.getAttribute("aria-disabled")).toBe("true");
    expect(pushedReword.getAttribute("title")).toContain("已推送至上游");

    await fireEvent.contextMenu(rows[4]);
    const pushedAncestorRewrite = await openSubmenu(rootMenu(), "改写历史");
    const pushedAncestorDrop = within(pushedAncestorRewrite).getByRole("menuitem", { name: /丢弃此提交/ });
    expect(pushedAncestorDrop.getAttribute("aria-disabled")).toBe("true");
    expect(pushedAncestorDrop.getAttribute("title")).toContain("已推送至上游");

    // 2. scope === "all" 且 ahead === 0（即使未打上 origin/main 标签）-> 一律禁用
    const unlabeledHead = makeCommit(0, { labels: [] });
    const unlabeledCommit = makeCommit(1, { labels: [] });
    mocks.historyPage.mockResolvedValue({
      generation: 6,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [unlabeledHead, unlabeledCommit],
      scope: "all",
      branches: ["main"],
      head: "main",
    });
    await view.rerender({
      opened: makeOpened({
        generation: 6,
        snapshot: {
          ...makeOpened().snapshot,
          generation: 6,
          branch: { ...makeOpened().snapshot.branch, upstream: "origin/main", ahead: 0 },
        },
      }),
    });
    const allZeroRows = await waitFor(() => {
      const items = screen.getAllByRole("option");
      expect(items).toHaveLength(2);
      return items;
    });
    await fireEvent.contextMenu(allZeroRows[1]);
    const zeroAheadRewrite = await openSubmenu(rootMenu(), "改写历史");
    const zeroAheadReword = within(zeroAheadRewrite).getByRole("menuitem", { name: /修改此提交说明/ });
    expect(zeroAheadReword.getAttribute("aria-disabled")).toBe("true");
    expect(zeroAheadReword.getAttribute("title")).toContain("未推送");
  });

  it("StatusBar 在侧栏隐藏且 Bisect 进行中或已定位时显示 Bisect 入口且不重复显示合并提示", async () => {
    const onOpenBisect = vi.fn();
    const onOpenMerge = vi.fn();
    const bisectState: BisectState = {
      active: true,
      generation: 5,
      originalRef: "main",
      currentOid: makeCommit(1).oid,
      currentSummary: "commit-1",
      badOid: makeCommit(0).oid,
      goodOids: [makeCommit(2).oid],
      skipOids: [],
      remainingSteps: 2,
      remainingCommits: 3,
      culpritOid: null,
      culpritSummary: null,
      statusNote: "二分排查进行中",
    };

    const view = render(StatusBar, {
      props: {
        hasRepo: true,
        sidebarHidden: true,
        mergeInProgress: true,
        mergeOperation: "bisect",
        onOpenMerge,
        bisectState,
        onOpenBisect,
      },
    });

    const bisectBtn = document.querySelector<HTMLButtonElement>("[data-bisect-status]")!;
    expect(bisectBtn).toBeTruthy();
    expect(bisectBtn.textContent).toContain("~2 步");
    // 不与 mergeStatus 重复。
    expect(document.querySelector("[data-merge-status]")).toBeNull();

    await fireEvent.click(bisectBtn);
    expect(onOpenBisect).toHaveBeenCalledTimes(1);

    // 侧栏显示时状态栏不显示 Bisect 接替入口。
    await view.rerender({ sidebarHidden: false });
    expect(document.querySelector("[data-bisect-status]")).toBeNull();
  });
});

describe("R8：手动收起提交信息", () => {
  it("列表未写全的引用与「不在当前分支」仍可见，换提交后也一样；展开后不重复", async () => {
    const commits = [0, 1].map((index) =>
      makeCommit(index, { labels: [{ name: `release-${index}`, kind: "branch", current: false }] }),
    );
    mocks.historyPage.mockResolvedValue({
      generation: 5, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
      commits, scope: "all", branches: ["main"], head: "main",
    });
    mocks.commitBranches.mockResolvedValue({ generation: 5, branches: ["release-0"] });
    mocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 5, commit: commits.find((item) => item.oid === oid)!, body: "", root: false, merge: false,
      selectedParent: "p", files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    } satisfies CommitDetail));
    render(HistoryPanel, {
      props: {
        opened: makeOpened(), filePath: null, disabled: false, nextId: () => 1, listHidden: true,
        onGeneration: vi.fn(), onFailure: vi.fn(), onFilePath: vi.fn(), onClearFile: vi.fn(),
      },
    });
    const head = () => document.querySelector<HTMLElement>(".detail-head")!;
    const notes = () => ({
      refs: [...head().querySelectorAll(".ref-pill")].map((pill) => pill.textContent?.trim()),
      off: head().querySelectorAll("[data-not-on-current]").length,
    });
    await waitFor(() => expect(notes()).toEqual({ refs: ["release-0"], off: 1 }));
    await fireEvent.click(screen.getByRole("button", { name: "收起提交信息" }));
    expect(head().querySelector(".commit-author")).toBeNull();
    expect(notes()).toEqual({ refs: ["release-0"], off: 1 });

    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }));
    await waitFor(() => expect(notes()).toEqual({ refs: ["release-1"], off: 1 }));
    expect(head().querySelector(".commit-author")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "展开提交信息" }));
    expect(notes()).toEqual({ refs: ["release-1"], off: 1 });
  });
});

describe("R6：储藏徽标及 StashModal 定位", () => {
  it("有未提交改动时历史顶部不渲染入口行，储藏徽标不干扰 commits 索引与多选", async () => {
    const c0 = makeCommit(0);
    const c1 = makeCommit(1);
    const onOpenStash = vi.fn();
    const stashOid = `${"b".repeat(36)}0001`;

    mocks.historyPage.mockResolvedValue({
      generation: 5,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c1],
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    mocks.commitDetail.mockResolvedValue({
      generation: 5,
      commit: c0,
      body: "",
      root: false,
      merge: false,
      selectedParent: c0.parents[0],
      files: [],
    });
    mocks.stashState.mockResolvedValue({
      generation: 5,
      preview: {
        includeUntracked: false,
        canSave: true,
        trackedCount: 1,
        untrackedCount: 1,
        ignoredCount: 0,
        trackedPaths: ["a.ts"],
        untrackedPaths: ["b.ts"],
        ignoredPaths: [],
        summary: "2 个改动",
      },
      records: [
        { oid: stashOid, message: "WIP on main", committedAt: 1_700_000_100, parentOid: c0.oid },
      ],
      snapshot: makeOpened().snapshot,
    } satisfies StashState);

    const dirtyOpened = makeOpened({
      snapshot: {
        ...makeOpened().snapshot,
        files: [
          { path: "a.ts", originalPath: null, staged: "modified", unstaged: "none", untracked: false, unmerged: false },
          { path: "b.ts", originalPath: null, staged: "none", unstaged: "none", untracked: true, unmerged: false },
        ],
      },
    });

    render(HistoryPanel, {
      props: {
        opened: dirtyOpened,
        filePath: null,
        disabled: false,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onFailure: vi.fn(),
        onFilePath: vi.fn(),
        onClearFile: vi.fn(),
        onOpenStash,
      },
    });

    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    // 历史列表顶部不再插入「当前工作区改动」入口行。
    expect(document.querySelector("[data-history-uncommitted]")).toBeNull();

    // Ctrl+A 只多选 2 条真实提交。
    const listbox = screen.getByRole("listbox", { name: "提交历史" });
    await fireEvent.keyDown(listbox, { key: "a", ctrlKey: true });
    expect(screen.getAllByRole("option", { selected: true })).toHaveLength(2);

    // 临时保存徽标出现在 parentOid 对应的提交行上（统一称「临时保存」），点击直达 onOpenStash 且不破坏选择。
    const stashBadge = await waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(`[data-stash-badge="${stashOid}"]`);
      expect(node).toBeTruthy();
      return node!;
    });
    expect(stashBadge.textContent?.trim()).toBe("临时保存");
    await fireEvent.click(stashBadge);
    expect(onOpenStash).toHaveBeenCalledWith(stashOid);
    expect(screen.getAllByRole("option", { selected: true })).toHaveLength(2);
  });

  it("StashModal 传入 initialOid 时自动展开并滚动定位到目标储藏预览", async () => {
    const stash1 = `${"c".repeat(36)}0001`;
    const stash2 = `${"c".repeat(36)}0002`;
    mocks.stashState.mockResolvedValue({
      generation: 5,
      preview: {
        includeUntracked: false,
        canSave: false,
        trackedCount: 0,
        untrackedCount: 0,
        ignoredCount: 0,
        trackedPaths: [],
        untrackedPaths: [],
        ignoredPaths: [],
        summary: "没有可保存的改动",
      },
      records: [
        { oid: stash1, message: "first stash", committedAt: 1_700_000_200, parentOid: makeCommit(0).oid },
        { oid: stash2, message: "target stash", committedAt: 1_700_000_100, parentOid: makeCommit(1).oid },
      ],
      snapshot: makeOpened().snapshot,
    } satisfies StashState);
    mocks.stashDetail.mockResolvedValue({
      generation: 5,
      oid: stash2,
      message: "target stash",
      committedAt: 1_700_000_100,
      files: [{ path: "src/app.ts", originalPath: null, status: "modified", untracked: false, additions: 1, deletions: 0 }],
    } satisfies StashDetail);
    mocks.stashFileDiff.mockResolvedValue(sampleDiff);

    render(StashModal, {
      props: {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 1,
        initialOid: stash2,
        onClose: vi.fn(),
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenChanges: vi.fn(),
      },
    });

    await waitFor(() => expect(mocks.stashDetail).toHaveBeenCalledWith("/repo", stash2, 5, 1));
    await waitFor(() => expect(document.querySelector(`[data-stash-preview="${stash2}"]`)).toBeTruthy());
    const targetWrap = document.querySelector<HTMLElement>(`[data-stash-record="${stash2}"]`)!;
    const previewFiles = targetWrap.querySelector<HTMLElement>(".stash-preview-files")!;
    expect(within(previewFiles).getByText("app.ts")).toBeTruthy();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });
});
