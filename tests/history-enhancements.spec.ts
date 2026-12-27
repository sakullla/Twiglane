import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSubmenu, rootMenu } from "./helpers/menu";
import type { CommitDetail, DiffResponse, HistoryCommit, OpenedRepository, StashState } from "../src/lib/types";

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
import HistoryPanel from "../src/lib/components/HistoryPanel.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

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
  it("历史文件恢复与提交改写的禁用条件", async () => {
    await runSteps([
      ["文件右键菜单展示恢复此版本、恢复到提交之前与工作区对比并正确派发参数", async () => {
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
      }],
      ["首个提交无父提交、非普通文件或旧版远端时灰显并说明原因", async () => {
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
      }],
      ["R5 quickRewriteReason 精确识别 ahead>0 时的已推送提交、all 范围且 ahead===0 以及其他分支提交", async () => {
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
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
});
