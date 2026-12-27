import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { historyDayBound } from "../src/lib/history";
import type { DiffResponse, HistoryCommit, OpenedRepository, StashState } from "../src/lib/types";

const historyPage = vi.hoisted(() => vi.fn());
const commitDetail = vi.hoisted(() => vi.fn());
const commitFileDiff = vi.hoisted(() => vi.fn());
const compareFiles = vi.hoisted(() => vi.fn());
const compareFileDiff = vi.hoisted(() => vi.fn());
const fileHistory = vi.hoisted(() => vi.fn());
const stashState = vi.hoisted(() => vi.fn());
const saveStash = vi.hoisted(() => vi.fn());
const applyStash = vi.hoisted(() => vi.fn());
const deleteStash = vi.hoisted(() => vi.fn());
const cherryPickCommits = vi.hoisted(() => vi.fn());
const revertCommits = vi.hoisted(() => vi.fn());
const amendCommit = vi.hoisted(() => vi.fn());
const refreshStatus = vi.hoisted(() => vi.fn());
const undoCommit = vi.hoisted(() => vi.fn());
const checkoutCommit = vi.hoisted(() => vi.fn());
const revealPath = vi.hoisted(() => vi.fn());
const createBranchFrom = vi.hoisted(() => vi.fn());
const mergeSession = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: {
    historyPage,
    commitDetail,
    commitFileDiff,
    compareFiles,
    compareFileDiff,
    fileHistory,
    stashState,
    saveStash,
    applyStash,
    deleteStash,
    cherryPickCommits,
    revertCommits,
    amendCommit,
    refreshStatus,
    checkoutCommit,
    undoCommit,
    revealPath,
    createBranchFrom,
    mergeSession,
  },
}));

import HistoryPanel from "../src/lib/components/HistoryPanel.svelte";
import StashModal from "../src/lib/components/StashModal.svelte";
import StashPanel from "../src/lib/components/StashPanel.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function restoreClipboard() {
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
}

beforeEach(() => {
  resetCodePrefs();
});

afterEach(() => {
  cleanup();
  resetCodePrefs();
  restoreClipboard();
});

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 3,
  snapshot: {
    generation: 3,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "abc",
      upstream: null,
      ahead: null,
      behind: null,
      liveRemoteChecked: false,
      remoteCheckedAtMs: null,
      remoteCheckStale: false,
    },
    files: [],
  },
  draft: "",
  watchDegraded: false,
};

function commit(index: number, extra: Partial<HistoryCommit> = {}): HistoryCommit {
  return {
    oid: `abcdef${index.toString(16).padStart(4, "0")}abcdef${index.toString(16).padStart(4, "0")}abcdef${index.toString(16).padStart(4, "0")}abcd`,
    parents: [`parent${index}`],
    summary: `commit-${index}`,
    authorName: "Ada",
    authorEmail: "ada@example.com",
    authoredAt: 1_700_000_000 + index,
    labels: [],
    ...extra,
  };
}

/** 一条第一父链：chain(n)[i] 的父提交就是 chain(n)[i + 1]，最后一条的父提交在结果外。 */
function chain(length: number): HistoryCommit[] {
  const rows = Array.from({ length }, (_, index) => commit(index));
  return rows.map((row, index) => ({ ...row, parents: [rows[index + 1]?.oid ?? `${"e".repeat(36)}${index.toString(16).padStart(4, "0")}`] }));
}

const diff: DiffResponse = {
  generation: 3,
  path: "notes.txt",
  staged: false,
  binary: false,
  text: null,
  summary: "修改",
  additions: 1,
  deletions: 0,
  complete: true,
  truncated: false,
  snapshot: "snap",
  offset: 0,
  totalLines: 1,
  hunks: [],
  lines: [{ kind: "add", text: "+edited", oldNo: null, newNo: 1, hunkIndex: null }],
};

function panelProps(filePath: string | null = null) {
  return {
    opened,
    filePath,
    disabled: false,
    nextId: () => 1,
    onGeneration: () => {},
    onFailure: () => {},
    onFilePath: () => {},
    onClearFile: () => {},
  };
}

/** 等迟到的响应真正处理完，再断言它没有落地。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const files = ["a.ts", "b.ts", "c.ts"].map((path) => ({ path, originalPath: null, status: "modified" }));

const selectedFile = () => document.querySelector('.history-files .file-row[aria-selected="true"] .fn')?.textContent;

const preview: StashState = {
  generation: 3,
  preview: {
    trackedCount: 1,
    untrackedCount: 1,
    ignoredCount: 1,
    trackedPaths: ["file.txt"],
    untrackedPaths: ["new.txt"],
    ignoredPaths: ["ignored.log"],
    includeUntracked: false,
    canSave: true,
    summary: "将保存已跟踪的暂存和未暂存改动 1 个。未跟踪文件 1 个这次不保存。忽略文件 1 个不会保存。",
  },
  records: [
    {
      oid: "cccccccccccccccccccccccccccccccccccccccc",
      message: "wip",
      committedAt: 1_700_000_000,
    },
  ],
  snapshot: opened.snapshot,
};

function renderStash() {
  return render(StashPanel, {
    props: {
      opened,
      disabled: false,
      nextId: () => 2,
      onGeneration: () => {},
      onSnapshot: () => {},
      onFailure: () => {},
      onNotice: () => {},
      onOpenChanges: () => {},
    },
  });
}

const modalPreview: StashState = {
  generation: 3,
  preview: {
    trackedCount: 1,
    untrackedCount: 0,
    ignoredCount: 0,
    trackedPaths: ["file.txt"],
    untrackedPaths: [],
    ignoredPaths: [],
    includeUntracked: false,
    canSave: true,
    summary: "将保存已跟踪的暂存和未暂存改动 1 个。",
  },
  records: [
    {
      oid: "cccccccccccccccccccccccccccccccccccccccc",
      message: "wip",
      committedAt: 1_700_000_000,
    },
  ],
  snapshot: opened.snapshot,
};

function renderModal() {
  const onClose = vi.fn();
  render(StashModal, {
    props: {
      opened,
      disabled: false,
      nextId: () => 2,
      onClose,
      onGeneration: () => {},
      onSnapshot: () => {},
      onFailure: () => {},
      onNotice: () => {},
      onOpenChanges: () => {},
    },
  });
  return { onClose };
}

describe("历史面板", () => {
  beforeEach(() => {
    historyPage.mockReset();
    commitDetail.mockReset();
    commitFileDiff.mockReset();
    compareFiles.mockReset();
    compareFileDiff.mockReset();
    compareFiles.mockResolvedValue({ generation: 3, base: null, head: "", files: [] });
    compareFileDiff.mockResolvedValue(diff);
    fileHistory.mockReset();
    revertCommits.mockReset();
    amendCommit.mockReset();
    refreshStatus.mockReset();
    mergeSession.mockReset();
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: commit(0),
      body: "",
      root: false,
      merge: false,
      selectedParent: "parent0",
      files: [],
    });
    commitFileDiff.mockResolvedValue(diff);
  });

  it("撤销与修订最近提交：只针对 HEAD，先预览，取消不写入", async () => {
    await runSteps([
      ["历史右键撤销只针对 HEAD（非 HEAD 隐藏），先预览再确认且保留改动", async () => {
        const head = commit(0, { oid: opened.snapshot.branch.headOid! });
        historyPage.mockResolvedValue({ generation: 3, commits: [head, commit(1)], hasMore: false, offset: 0, pageSize: 100, state: "ok" });
        undoCommit.mockResolvedValueOnce({ generation: 3, eligible: true, headOid: head.oid, summary: head.summary, reason: "尚未推送", snapshot: opened.snapshot });
        undoCommit.mockResolvedValueOnce({ generation: 4, eligible: true, reason: "改动保留在暂存区", snapshot: { ...opened.snapshot, generation: 4 } });
        const onSnapshot = vi.fn();
        render(HistoryPanel, { ...panelProps(), onSnapshot });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-1/ }));
        expect(screen.queryByRole("menuitem", { name: "撤销最近提交并保留改动" })).toBeNull();
        await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        await fireEvent.contextMenu(screen.getByRole("option", { name: /commit-0/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "撤销最近提交并保留改动" }));
        await screen.findByRole("button", { name: "确认撤销提交" });
        expect(undoCommit).toHaveBeenCalledWith("/repo", head.oid, false, 3, 1);
        expect(onSnapshot).not.toHaveBeenCalled();
        await fireEvent.click(screen.getByRole("button", { name: "确认撤销提交" }));
        await waitFor(() => expect(undoCommit).toHaveBeenCalledWith("/repo", head.oid, true, 3, 1));
        expect(onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 4 }));
      }],
      ["只有 HEAD 提供修订入口，非 HEAD 与合并 HEAD 不提供可执行修订", async () => {
        const head = commit(0, { oid: "abc" });
        historyPage.mockResolvedValue({
          generation: 3, commits: [head, commit(1)], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        render(HistoryPanel, { props: panelProps() });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-1/ }));
        expect(screen.queryByRole("menuitem", { name: /修订最近提交/ })).toBeNull();
        await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        await fireEvent.contextMenu(screen.getByRole("option", { name: /commit-0/ }));
        expect(screen.getByRole("menuitem", { name: "修订最近提交…" }).getAttribute("aria-disabled")).not.toBe("true");

        // 合并 HEAD：入口仍在，但灰显并说明只能修订普通提交。
        const mergeHead = commit(0, { oid: "abc", parents: ["a".repeat(40), "b".repeat(40)] });
        historyPage.mockResolvedValue({
          generation: 3, commits: [mergeHead], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        cleanup();
        render(HistoryPanel, { props: panelProps() });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-0/ }));
        const amend = screen.getByRole("menuitem", { name: "修订最近提交…" });
        expect(amend.getAttribute("aria-disabled")).toBe("true");
        expect(amend.textContent).toContain("合并提交");
        expect(amendCommit).not.toHaveBeenCalled();
      }],
      ["历史 HEAD 修订预填完整说明、展示原提交与暂存范围，取消不写入", async () => {
        const head = commit(0, { oid: "abc" });
        historyPage.mockResolvedValue({
          generation: 3, commits: [head], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        const message = "修复登录跳转\n\n- 第一段正文\n- 第二段正文\n\n完整说明不能被截断。";
        const preview = {
          generation: 3,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: "abc",
          parentOid: "b".repeat(40),
          summary: "修复登录跳转",
          message,
          files: [
            { path: "src/login.ts", originalPath: null, status: "modified", additions: 2, deletions: 1 },
            { path: "docs/note.md", originalPath: null, status: "added", additions: 1, deletions: 0 },
          ],
          stagedPaths: ["src/login.ts"],
          stagedToken: "f".repeat(64),
          note: "已核对唯一远程 origin，没有发现这个提交。不会推送。",
          snapshot: opened.snapshot,
        };
        amendCommit.mockResolvedValueOnce(preview);
        const onSnapshot = vi.fn();
        const onNotice = vi.fn();
        render(HistoryPanel, { props: { ...panelProps(), onSnapshot, onNotice } });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-0/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "修订最近提交…" }));
        const dialog = await screen.findByRole("dialog", { name: "修订最近提交" });
        expect(amendCommit).toHaveBeenCalledWith("/repo", "abc", null, false, null, false, 3, 1);
        expect((within(dialog).getByLabelText("修订后的提交说明") as HTMLTextAreaElement).value).toBe(message);
        const files = within(dialog).getByRole("list", { name: "原提交修改的文件" });
        expect(within(files).getByText("src/login.ts")).toBeTruthy();
        expect(within(files).getByText("docs/note.md")).toBeTruthy();
        expect(within(dialog).getByRole("list", { name: "当前暂存改动" }).textContent).toContain("src/login.ts");
        expect((within(dialog).getByLabelText("纳入当前暂存改动") as HTMLInputElement).checked).toBe(false);
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        expect(screen.queryByRole("dialog", { name: "修订最近提交" })).toBeNull();
        expect(amendCommit).toHaveBeenCalledTimes(1);
        expect(onSnapshot).not.toHaveBeenCalled();
        expect(onNotice).not.toHaveBeenCalled();
      }],
      ["历史 HEAD 修订成功更新快照并关闭弹层", async () => {
        const head = commit(0, { oid: "abc" });
        historyPage.mockResolvedValue({
          generation: 3, commits: [head], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        const preview = {
          generation: 3,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: "abc",
          parentOid: "b".repeat(40),
          summary: "旧说明",
          message: "旧说明",
          files: [],
          stagedPaths: [],
          stagedToken: "f".repeat(64),
          note: "预览",
          snapshot: opened.snapshot,
        };
        const done = {
          ...preview,
          generation: 5,
          wrote: true,
          headOid: "d".repeat(40),
          summary: "新说明",
          message: "新说明",
          note: "已用新的修订提交替换最近提交。没有推送。",
          snapshot: {
            ...opened.snapshot,
            generation: 5,
            branch: { ...opened.snapshot.branch, headOid: "d".repeat(40) },
          },
        };
        amendCommit.mockResolvedValueOnce(preview).mockResolvedValueOnce(done);
        const onSnapshot = vi.fn();
        const onNotice = vi.fn();
        render(HistoryPanel, { props: { ...panelProps(), onSnapshot, onNotice } });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-0/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "修订最近提交…" }));
        const dialog = await screen.findByRole("dialog", { name: "修订最近提交" });
        await fireEvent.input(within(dialog).getByLabelText("修订后的提交说明"), { target: { value: "新说明" } });
        await fireEvent.click(within(dialog).getByRole("button", { name: "确认修订提交" }));
        await waitFor(() => expect(amendCommit).toHaveBeenLastCalledWith("/repo", "abc", "新说明", false, "f".repeat(64), true, 3, 1));
        expect(onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 5 }));
        expect(onNotice).toHaveBeenCalledWith(done.note);
        expect(screen.queryByRole("dialog", { name: "修订最近提交" })).toBeNull();
      }],
    ]);
  }, 4 * STEP_TIMEOUT);

  it("还原提交的顺序、取消、冲突、失败与在途", async () => {
    await runSteps([
      ["历史右键还原先展示预览，单个目标取消后不写入", async () => {
        const head = commit(0);
        historyPage.mockResolvedValue({
          generation: 3, commits: [head], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        const preview = {
          generation: 3,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: "abc",
          targets: [{ oid: head.oid, summary: head.summary, authorName: "Ada", authoredAt: 1 }],
          created: 0,
          conflicted: false,
          note: "将按由新到旧的顺序还原 1 个提交。不会推送。取消不会写入。",
          snapshot: opened.snapshot,
        };
        revertCommits.mockResolvedValueOnce(preview);
        render(HistoryPanel, { props: panelProps() });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-0/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "还原此提交…" }));
        await screen.findByRole("dialog", { name: "还原提交" });
        expect(revertCommits).toHaveBeenCalledTimes(1);
        expect(revertCommits).toHaveBeenCalledWith("/repo", [head.oid], "abc", false, 3, 1);
        expect(screen.getAllByText(/取消不会写入/).length).toBeGreaterThan(0);
        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        expect(screen.queryByRole("dialog", { name: "还原提交" })).toBeNull();
        expect(revertCommits).toHaveBeenCalledTimes(1);
      }],
      ["多个提交按历史顺序预览，清单与确认都保持后端返回的目标顺序", async () => {
        const first = commit(0);
        const second = commit(1);
        historyPage.mockResolvedValue({
          generation: 3, commits: [first, second], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        const preview = {
          generation: 3,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: "abc",
          targets: [
            { oid: second.oid, summary: second.summary, authorName: "Ada", authoredAt: 2 },
            { oid: first.oid, summary: first.summary, authorName: "Ada", authoredAt: 1 },
          ],
          created: 0,
          conflicted: false,
          note: "将按由新到旧的顺序还原 2 个提交。不会推送。取消不会写入。",
          snapshot: opened.snapshot,
        };
        const done = {
          ...preview,
          generation: 5,
          wrote: true,
          created: 2,
          note: "已按由新到旧的顺序创建 2 个逆向提交。原提交仍在历史中。没有推送。",
          snapshot: { ...opened.snapshot, generation: 5 },
        };
        revertCommits.mockResolvedValueOnce(preview);
        revertCommits.mockResolvedValueOnce(done);
        const onSnapshot = vi.fn();
        const onNotice = vi.fn();
        const onMerge = vi.fn();
        render(HistoryPanel, { props: { ...panelProps(), onSnapshot, onNotice, onMerge } });
        await screen.findByRole("option", { name: /commit-0/ });
        await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }), { shiftKey: true });
        await fireEvent.contextMenu(screen.getByRole("option", { name: /commit-1/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "还原这些提交…" }));
        await screen.findByRole("dialog", { name: "还原提交" });
        // 预览请求按历史列表顺序（由新到旧）。
        expect(revertCommits).toHaveBeenCalledWith("/repo", [first.oid, second.oid], "abc", false, 3, 1);
        const targets = screen.getByRole("list", { name: "要还原的提交（由新到旧）" });
        expect(within(targets).getAllByRole("listitem").map((item) => item.querySelector(".confirm-target-name")?.textContent)).toEqual([
          second.summary,
          first.summary,
        ]);
        await fireEvent.click(screen.getByRole("button", { name: "确认还原 2 个提交" }));
        await waitFor(() => expect(revertCommits).toHaveBeenLastCalledWith("/repo", [second.oid, first.oid], "abc", true, 3, 1));
        expect(onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 5 }));
        expect(onNotice).toHaveBeenCalledWith(done.note);
        expect(onMerge).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog", { name: "还原提交" })).toBeNull();
      }],
      ["还原停在冲突时先回写快照，再打开现有冲突面板", async () => {
        const head = commit(0);
        historyPage.mockResolvedValue({
          generation: 3, commits: [head], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        const preview = {
          generation: 3,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: "abc",
          targets: [{ oid: head.oid, summary: head.summary, authorName: "Ada", authoredAt: 1 }],
          created: 0,
          conflicted: false,
          note: "将按由新到旧的顺序还原 1 个提交。不会推送。取消不会写入。",
          snapshot: opened.snapshot,
        };
        const conflict = {
          ...preview,
          code: "revert_conflict",
          generation: 5,
          wrote: true,
          conflicted: true,
          note: "还没有创建还原提交。还原停在冲突，后面的提交还没有处理。",
          snapshot: { ...opened.snapshot, generation: 5 },
        };
        revertCommits.mockResolvedValueOnce(preview);
        revertCommits.mockResolvedValueOnce(conflict);
        const onSnapshot = vi.fn();
        const onMerge = vi.fn();
        render(HistoryPanel, { props: { ...panelProps(), onSnapshot, onMerge } });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-0/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "还原此提交…" }));
        await fireEvent.click(await screen.findByRole("button", { name: "确认还原提交" }));
        await waitFor(() => expect(onMerge).toHaveBeenCalledTimes(1));
        expect(onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 5 }));
        expect(screen.queryByRole("dialog", { name: "还原提交" })).toBeNull();
      }],
      ["还原失败保留就地错误；检测到仍在进行中的还原时刷新快照并打开面板", async () => {
        const head = commit(0);
        historyPage.mockResolvedValue({
          generation: 3, commits: [head], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        const preview = {
          generation: 3,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: "abc",
          targets: [{ oid: head.oid, summary: head.summary, authorName: "Ada", authoredAt: 1 }],
          created: 0,
          conflicted: false,
          note: "将按由新到旧的顺序还原 1 个提交。不会推送。取消不会写入。",
          snapshot: opened.snapshot,
        };
        const failure = {
          code: "revert_failed",
          message: "本次还原没有完成。本次还原已创建 1 个提交。Git 仍处于还原进行中；可以中止回到本次还原开始前，不能跳过。",
          generation: 6,
        };
        revertCommits.mockResolvedValueOnce(preview);
        revertCommits.mockRejectedValueOnce(failure);
        mergeSession.mockResolvedValue({
          generation: 6,
          operation: "revert",
          canContinue: false,
          canAbort: true,
          source: null,
          target: "main",
          headOid: "c".repeat(40),
          conflicts: [],
          unresolved: 0,
          note: "还原序列停在后续目标，无法继续应用。可以中止回到本次还原开始前。",
          snapshot: { ...opened.snapshot, generation: 6 },
        });
        const onFailure = vi.fn();
        const onSnapshot = vi.fn();
        const onMerge = vi.fn();
        render(HistoryPanel, { props: { ...panelProps(), onFailure, onSnapshot, onMerge } });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-0/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "还原此提交…" }));
        await fireEvent.click(await screen.findByRole("button", { name: "确认还原提交" }));
        await waitFor(() => expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "revert_failed" })));
        expect(mergeSession).toHaveBeenCalledWith("/repo", 6, 1);
        expect(onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 6 }));
        await waitFor(() => expect(onMerge).toHaveBeenCalledTimes(1));
      }],
      ["还原确认失败且没有残留会话时就地保留错误，可以重试", async () => {
        const head = commit(0);
        historyPage.mockResolvedValue({
          generation: 3, commits: [head], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        const preview = {
          generation: 3,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: "abc",
          targets: [{ oid: head.oid, summary: head.summary, authorName: "Ada", authoredAt: 1 }],
          created: 0,
          conflicted: false,
          note: "将按由新到旧的顺序还原 1 个提交。不会推送。取消不会写入。",
          snapshot: opened.snapshot,
        };
        revertCommits.mockResolvedValueOnce(preview);
        revertCommits.mockRejectedValueOnce({ code: "revert_failed", message: "还原没有完成，仓库没有改动。", generation: 5 });
        mergeSession.mockResolvedValue({
          generation: 5,
          operation: "none",
          canContinue: false,
          canAbort: false,
          source: null,
          target: "main",
          headOid: "abc",
          conflicts: [],
          unresolved: 0,
          note: "当前没有进行中的合并。",
          snapshot: { ...opened.snapshot, generation: 5 },
        });
        const onFailure = vi.fn();
        const onMerge = vi.fn();
        const onSnapshot = vi.fn();
        render(HistoryPanel, { props: { ...panelProps(), onFailure, onMerge, onSnapshot } });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-0/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "还原此提交…" }));
        await fireEvent.click(await screen.findByRole("button", { name: "确认还原提交" }));
        await waitFor(() => expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "revert_failed" })));
        // 失败就地显示在确认层里，确认按钮恢复可用，取消仍然不写入。
        expect(await screen.findByText("还原没有完成，仓库没有改动。")).toBeTruthy();
        expect(screen.getByRole("button", { name: "确认还原提交" }).hasAttribute("disabled")).toBe(false);
        expect(mergeSession).toHaveBeenCalledWith("/repo", 5, 1);
        expect(onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 5 }));
        expect(onMerge).not.toHaveBeenCalled();
        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        expect(screen.queryByRole("dialog", { name: "还原提交" })).toBeNull();
        expect(revertCommits).toHaveBeenCalledTimes(2);
      }],
      ["还原写入在途时取消不生效，结果落地后才收起", async () => {
        const head = commit(0);
        historyPage.mockResolvedValue({
          generation: 3, commits: [head], hasMore: false, offset: 0, pageSize: 100, state: "ok",
          scope: "current", branches: ["main"], head: "main",
        });
        const preview = {
          generation: 3,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: "abc",
          targets: [{ oid: head.oid, summary: head.summary, authorName: "Ada", authoredAt: 1 }],
          created: 0,
          conflicted: false,
          note: "将按由新到旧的顺序还原 1 个提交。不会推送。取消不会写入。",
          snapshot: opened.snapshot,
        };
        let finish: (value: unknown) => void = () => {};
        revertCommits.mockResolvedValueOnce(preview);
        revertCommits.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
        render(HistoryPanel, { props: panelProps() });
        await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-0/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: "还原此提交…" }));
        await fireEvent.click(await screen.findByRole("button", { name: "确认还原提交" }));
        await tick();
        expect(screen.getByRole("button", { name: "取消" }).hasAttribute("disabled")).toBe(true);
        expect(screen.getByRole("button", { name: "关闭对话框" }).hasAttribute("disabled")).toBe(true);
        await fireEvent.keyDown(document.body, { key: "Escape" });
        expect(screen.getByRole("dialog", { name: "还原提交" })).toBeTruthy();

        finish({ generation: 5, wrote: true, created: 1, conflicted: false, note: "已创建 1 个逆向提交。", snapshot: { ...opened.snapshot, generation: 5 } });
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "还原提交" })).toBeNull());
      }],
    ]);
  }, 6 * STEP_TIMEOUT);

  it("历史读取失败保留旧提交，迟到结果和切仓不串内容", async () => {
    await runSteps([
      ["接近底部追加更早提交，失败时保留已显示的提交", async () => {
        const first = commit(0);
        const older = commit(1);
        historyPage
          .mockResolvedValueOnce({
            generation: 3, query: "", offset: 0, pageSize: 100, hasMore: true, state: "ok", commits: [first],
            scope: "current", branches: ["main"], head: "main",
          })
          .mockResolvedValueOnce({
            generation: 3, query: "", offset: 1, pageSize: 100, hasMore: false, state: "ok", commits: [older],
            scope: "current", branches: ["main"], head: "main",
          });
        render(HistoryPanel, { props: panelProps() });
        expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
        const detailCalls = commitDetail.mock.calls.length;
        const list = screen.getByRole("listbox", { name: "提交历史" });
        Object.defineProperty(list, "clientHeight", { configurable: true, value: 120 });
        Object.defineProperty(list, "scrollHeight", { configurable: true, value: 400 });
        list.scrollTop = 300;
        await fireEvent.scroll(list);
        expect(await screen.findByRole("option", { name: /commit-1/ })).toBeTruthy();
        expect(screen.getByRole("option", { name: /commit-0/ })).toBeTruthy();
        expect(screen.getByText("2 条提交")).toBeTruthy();
        expect(historyPage.mock.calls.at(-1)?.[2]).toBe(1);
        expect(commitDetail.mock.calls.length).toBe(detailCalls);
        await fireEvent.click(screen.getByRole("button", { name: "回到最新" }));
        expect(list.scrollTop).toBe(0);
      }],
      ["追加失败时保留已加载提交并说明原因", async () => {
        const first = commit(0);
        historyPage
          .mockResolvedValueOnce({
            generation: 3, query: "", offset: 0, pageSize: 100, hasMore: true, state: "ok", commits: [first],
            scope: "current", branches: ["main"], head: "main",
          })
          .mockRejectedValueOnce({ code: "history_failed", message: "读取更早提交失败。" });
        render(HistoryPanel, { props: panelProps() });
        expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
        const list = screen.getByRole("listbox", { name: "提交历史" });
        Object.defineProperty(list, "clientHeight", { configurable: true, value: 120 });
        Object.defineProperty(list, "scrollHeight", { configurable: true, value: 400 });
        list.scrollTop = 300;
        await fireEvent.scroll(list);
        expect(await screen.findByText(/读取更早提交失败。已显示的提交仍保留。/)).toBeTruthy();
        expect(screen.getByRole("option", { name: /commit-0/ })).toBeTruthy();
        expect(screen.queryByRole("option", { name: /commit-1/ })).toBeNull();
      }],
      ["首页已有更早提交时，空的追加不会被当成结束", async () => {
        const first = commit(0);
        historyPage
          .mockResolvedValueOnce({
            generation: 3, query: "", offset: 0, pageSize: 100, hasMore: true, state: "ok", commits: [first],
            scope: "current", branches: ["main"], head: "main",
          })
          .mockResolvedValueOnce({
            generation: 3, query: "", offset: 1, pageSize: 100, hasMore: false, state: "ok", commits: [],
            scope: "current", branches: ["main"], head: "main",
          });
        render(HistoryPanel, { props: panelProps() });
        expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
        const list = screen.getByRole("listbox", { name: "提交历史" });
        Object.defineProperty(list, "clientHeight", { configurable: true, value: 120 });
        Object.defineProperty(list, "scrollHeight", { configurable: true, value: 400 });
        list.scrollTop = 300;
        await fireEvent.scroll(list);
        expect(await screen.findByText(/这一页没有读到。已显示的提交仍保留。/)).toBeTruthy();
        expect(screen.getByRole("option", { name: /commit-0/ })).toBeTruthy();
        expect(screen.getByText("1+ 条提交")).toBeTruthy();
        expect(historyPage).toHaveBeenCalledTimes(2);
        await fireEvent.scroll(list);
        expect(historyPage).toHaveBeenCalledTimes(2);
      }],
      ["多选切换文件后立刻读取新文件的净差异，旧文件迟到的结果不落地", async () => {
        const rows = chain(3);
        historyPage.mockResolvedValue({ generation: 3, commits: rows, offset: 0, pageSize: 100, hasMore: false, state: "ok" });
        compareFiles.mockResolvedValue({
          generation: 3, base: rows[2].parents[0], head: rows[0].oid,
          files: ["a.txt", "b.txt"].map((path) => ({ path, originalPath: null, status: "modified", additions: 1, deletions: 0 })),
        });
        const pending: Array<{ path: string; resolve: (value: DiffResponse) => void }> = [];
        compareFileDiff.mockImplementation((_repo, _base, _head, path: string) => new Promise((resolve) => pending.push({ path, resolve })));
        const view = render(HistoryPanel, { props: panelProps() });
        await screen.findByRole("option", { name: /commit-0/ });
        await fireEvent.click(screen.getByRole("option", { name: /commit-2/ }), { shiftKey: true });
        await waitFor(() => expect(pending.map((item) => item.path)).toEqual(["a.txt"]));
        await fireEvent.click(screen.getByRole("option", { name: /b\.txt/ }));
        await waitFor(() => expect(pending.map((item) => item.path)).toEqual(["a.txt", "b.txt"]));
        pending[0].resolve({ ...diff, path: "a.txt", lines: [{ ...diff.lines[0], text: "+obsolete selection" }] });
        await settle();
        expect(screen.queryByText("obsolete selection")).toBeNull();
        pending[1].resolve({ ...diff, path: "b.txt", lines: [{ ...diff.lines[0], text: "+fresh b" }] });
        expect(await screen.findByText("fresh b")).toBeTruthy();
        view.unmount();
      }],
      ["净文件清单读取中显示计算状态，失败时不冒充没有文件变化，并可原地重读", async () => {
        const rows = chain(3);
        historyPage.mockResolvedValue({ generation: 3, commits: rows, offset: 0, pageSize: 100, hasMore: false, state: "ok" });
        let reject: (reason?: unknown) => void = () => {};
        compareFiles.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
        render(HistoryPanel, { props: panelProps() });
        await screen.findByRole("option", { name: /commit-0/ });
        await fireEvent.click(screen.getByRole("option", { name: /commit-2/ }), { shiftKey: true });
        expect(await screen.findByText("正在计算最终变更")).toBeTruthy();
        expect(screen.queryByText("这些提交合起来没有文件变化。")).toBeNull();
        expect(document.querySelector(".commit-line-total")).toBeNull();
        expect(document.querySelector(".commit-files-head .count")).toBeNull();
        reject({ code: "history_failed", message: "无法读取提交中的文件。" });
        const failed = await screen.findByText(/最终变更没有读取成功，无法确认文件范围/);
        expect(failed.textContent).toContain("无法读取提交中的文件。");
        expect(screen.queryByText("这些提交合起来没有文件变化。")).toBeNull();
        // 只有一个重读入口，就在失败说明旁边。
        expect(screen.getAllByRole("button", { name: "重新读取" })).toHaveLength(1);

        compareFiles.mockResolvedValue({
          generation: 3, base: rows[2].parents[0], head: rows[0].oid,
          files: [{ path: "again.txt", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
        });
        await fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
        const union = await screen.findByRole("listbox", { name: "提交中的文件列表" });
        expect(await within(union).findByText("again.txt")).toBeTruthy();
        expect(screen.queryByText(/无法读取提交中的文件。/)).toBeNull();
      }],
      ["换关键词后旧列表迟到也不覆盖新结果", async () => {
        const page = (row: HistoryCommit, query: string) => ({ generation: 3, query, commits: [row], offset: 0, pageSize: 100, hasMore: false, state: "ok" });
        const pending = new Map<string, (value: unknown) => void>();
        historyPage.mockImplementation((_repo: string, query: string) => new Promise((resolve) => pending.set(query, resolve)));
        render(HistoryPanel, { props: panelProps() });
        await waitFor(() => expect(pending.has("")).toBe(true));
        await fireEvent.input(screen.getByLabelText("搜索说明或提交哈希"), { target: { value: "fresh" } });
        await waitFor(() => expect(pending.has("fresh")).toBe(true));
        pending.get("fresh")!(page(commit(2), "fresh"));
        expect(await screen.findByRole("option", { name: /commit-2/ })).toBeTruthy();
        pending.get("")!(page(commit(1), ""));
        await settle();
        expect(screen.queryByRole("option", { name: /commit-1/ })).toBeNull();
        expect(screen.getByRole("option", { name: /commit-2/ })).toBeTruthy();
      }],
      ["切换仓库时不拿旧选择向新仓库查询提交", async () => {
        historyPage.mockResolvedValue({ generation: 3, commits: [commit(0)], offset: 0, pageSize: 100, hasMore: false, state: "ok" });
        const onFailure = vi.fn();
        const view = render(HistoryPanel, { props: { ...panelProps(), onFailure } });
        await screen.findByRole("option", { name: /commit-0/ });
        await waitFor(() => expect(commitDetail).toHaveBeenCalledOnce());
        let finish!: (value: unknown) => void;
        historyPage.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
        commitDetail.mockClear();
        await view.rerender({ ...panelProps(), onFailure, opened: { ...opened, summary: { name: "other", path: "/other" } } });
        expect(commitDetail).not.toHaveBeenCalled();
        finish({ generation: 3, commits: [commit(8)], offset: 0, pageSize: 100, hasMore: false, state: "ok" });
        await waitFor(() => expect(commitDetail).toHaveBeenCalledWith("/other", commit(8).oid, null, 3, 1));
        expect(onFailure).not.toHaveBeenCalled();
      }],
      ["重新读取失败保留旧提交并说明原因，重新读取可恢复", async () => {
        historyPage.mockResolvedValueOnce({
          generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [commit(0)],
          scope: "current", branches: ["main"], head: "main",
        });
        historyPage.mockRejectedValueOnce({ code: "history_failed", message: "读取历史失败。" });
        const view = render(HistoryPanel, { props: panelProps() });
        expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();

        const bumped = { ...opened, generation: 4, snapshot: { ...opened.snapshot, generation: 4 } };
        await view.rerender({ ...panelProps(), opened: bumped });
        expect(await screen.findByRole("alert")).toBeTruthy();
        expect(screen.getByText("读取历史失败。")).toBeTruthy();
        expect(screen.getByRole("option", { name: /commit-0/ }), "失败不清空仍可用于判断的旧内容").toBeTruthy();

        historyPage.mockResolvedValueOnce({
          generation: 4, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [commit(1)],
          scope: "current", branches: ["main"], head: "main",
        });
        await fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
        expect(await screen.findByRole("option", { name: /commit-1/ })).toBeTruthy();
        await waitFor(() => expect(screen.queryByText("读取历史失败。")).toBeNull());
      }],
      ["详情读取失败不冒充未选择，并可原地重试", async () => {
        const only = commit(0);
        historyPage.mockResolvedValue({
          generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only],
          scope: "current", branches: ["main"], head: "main",
        });
        commitDetail.mockRejectedValueOnce({ code: "detail_failed", message: "提交详情读取失败。" });
        render(HistoryPanel, { props: panelProps() });
        expect(await screen.findByText("提交详情读取失败。")).toBeTruthy();
        expect(screen.queryByText("未选择提交"), "失败不是未选择").toBeNull();
        await fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
        await waitFor(() => expect(document.querySelector(".commit-head")).toBeTruthy());
        expect(screen.queryByText("提交详情读取失败。")).toBeNull();
      }],
      ["首次读取失败与空结果区分，并提供重试", async () => {
        historyPage.mockRejectedValue({ code: "history_failed", message: "读取历史失败。" });
        render(HistoryPanel, { props: panelProps() });
        expect(await screen.findByText("历史没有读取成功。")).toBeTruthy();
        expect(screen.getByText("读取历史失败。")).toBeTruthy();
        expect(screen.queryByText("这一页没有提交。")).toBeNull();
        expect(screen.queryByText("未选择提交")).toBeNull();
        historyPage.mockResolvedValueOnce({
          generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [commit(0)],
          scope: "current", branches: ["main"], head: "main",
        });
        await fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
        expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
        expect(screen.getByRole("option", { name: /commit-0/ }).getAttribute("aria-selected")).toBe("true");
        expect(screen.queryByText("历史没有读取成功。")).toBeNull();
      }],
      ["切换提交等待新详情时不把旧文件列表重新发给后端", async () => {
        const only = commit(0);
        historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
        commitDetail.mockResolvedValue({ generation: 3, commit: only, body: "", root: false, merge: false, selectedParent: only.parents[0], files });
        commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string, path: string) => ({ ...diff, path }));
        const first = commit(0);
        const second = commit(1);
        historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [first, second] });
        let finish: (value: unknown) => void = () => {};
        commitDetail.mockResolvedValueOnce({ generation: 3, commit: first, body: "", root: false, merge: false, selectedParent: first.parents[0], files })
          .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
        render(HistoryPanel, { props: panelProps() });
        await waitFor(() => expect(selectedFile()).toBe("a.ts"));
        await fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
        await waitFor(() => expect(commitFileDiff.mock.calls.at(-1)?.[3]).toBe("b.ts"));
        commitFileDiff.mockClear();
        await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(commitFileDiff).not.toHaveBeenCalled();
        finish({ generation: 3, commit: second, body: "", root: false, merge: false, selectedParent: second.parents[0], files: [{ path: "other.ts", originalPath: null, status: "modified" }] });
        await waitFor(() => expect(commitFileDiff.mock.calls.at(-1)?.[3]).toBe("other.ts"));
        expect(commitFileDiff.mock.calls.at(-1)?.[1]).toBe(second.oid);
      }],
      ["文件多的提交滚到底后切到文件少的提交，文件列表仍从头显示", async () => {
        const [first, second] = [commit(0), commit(1)];
        const many = Array.from({ length: 200 }, (_, index) => ({ path: `many-${index}.ts`, originalPath: null, status: "modified" }));
        historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [first, second] });
        commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string, path: string) => ({ ...diff, path }));
        commitDetail.mockImplementation(async (_repo: string, oid: string) => {
          const target = oid === first.oid ? first : second;
          return { generation: 3, commit: target, body: "", root: false, merge: false, selectedParent: target.parents[0], files: target === first ? many : files };
        });
        render(HistoryPanel, { props: panelProps() });
        await waitFor(() => expect(selectedFile()).toBe("many-0.ts"));
        const list = document.querySelector<HTMLElement>(".history-files")!;
        list.scrollTop = 4000;
        await fireEvent.scroll(list);
        expect(selectedFile(), "已滚离开头").toBeUndefined();
        await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }));
        await waitFor(() => expect(selectedFile()).toBe("a.ts"));
        expect([...document.querySelectorAll(".history-files .file-row .fn")].map((row) => row.textContent)).toEqual(["a.ts", "b.ts", "c.ts"]);
        expect(document.querySelector(".history-files")!.scrollTop).toBe(0);
      }],
      ["A→B→A 恢复查询、提交选择和列表位置，不把 A 的选择套到 B", async () => {
        const aCommits = Array.from({ length: 100 }, (_, index) => commit(index));
        const bCommits = Array.from({ length: 100 }, (_, index) => commit(index + 200));
        historyPage.mockImplementation(async (repo: string, query: string) => ({ generation: 3, query, offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: repo === "/repo" ? aCommits : bCommits }));
        const aProps = { ...panelProps(), searchQuery: "scope-a" };
        const view = render(HistoryPanel, { props: aProps });
        await screen.findByRole("option", { name: /commit-0\b/ });
        const list = document.querySelector<HTMLElement>(".history-list")!;
        Object.defineProperty(list, "clientHeight", { configurable: true, value: 520 });
        list.scrollTop = 1300; await fireEvent.scroll(list);
        const target = await screen.findByRole("option", { name: /commit-25\b/ });
        await fireEvent.click(target);
        await waitFor(() => expect(target.getAttribute("aria-selected")).toBe("true"));
        const other = { ...opened, summary: { name: "other", path: "/other" } };
        await view.rerender({ ...panelProps(), opened: other, searchQuery: "" });
        await screen.findByRole("option", { name: /commit-200\b/ });
        expect((screen.getByLabelText("搜索说明或提交哈希") as HTMLInputElement).value).toBe("");
        expect(document.querySelector('.history-list [aria-selected="true"]')?.textContent).toContain("commit-200");
        await view.rerender(aProps);
        await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "scope-a", 0, 3, 1));
        await waitFor(() => expect(document.querySelector('.history-list [aria-selected="true"]')?.textContent).toContain("commit-25"));
        expect((screen.getByLabelText("搜索说明或提交哈希") as HTMLInputElement).value).toBe("scope-a");
        expect(list.scrollTop).toBe(1300);
      }],
    ]);
  }, 13 * STEP_TIMEOUT);

  it("无效日期不发请求，深度检索参数与语法错误可辨", async () => {
    await runSteps([
      ["无效或反向日期关联到日期组且零请求，修正或清除后恢复", async () => {
        historyPage.mockResolvedValue({
          generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
          commits: [commit(0)], scope: "current", branches: ["main"], head: "main",
        });
        render(HistoryPanel, { props: panelProps() });
        await screen.findByRole("option", { name: /commit-0/ });
        await fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
        const group = screen.getByRole("group", { name: "起止日期" });
        const sinceInput = screen.getByLabelText("开始日期") as HTMLInputElement;
        const untilInput = screen.getByLabelText("结束日期") as HTMLInputElement;
        expect(group.getAttribute("aria-invalid")).toBe("false");
        expect(sinceInput.getAttribute("aria-invalid")).toBe("false");
        expect(untilInput.getAttribute("aria-invalid")).toBe("false");

        await fireEvent.input(sinceInput, { target: { value: "2024-01-03" } });
        await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1, {
          since: historyDayBound("2024-01-03", false),
        }));
        historyPage.mockClear();
        await fireEvent.input(untilInput, { target: { value: "2024-01-02" } });

        expect(await screen.findByText("筛选条件无效，未读取历史。")).toBeTruthy();
        expect(within(group).getByText("开始日期晚于结束日期，未读取历史，仓库没有改动。")).toBeTruthy();
        expect(group.getAttribute("aria-invalid")).toBe("true");
        expect(group.getAttribute("aria-describedby")).toBe("history-date-problem");
        expect(sinceInput.getAttribute("aria-invalid")).toBe("true");
        expect(untilInput.getAttribute("aria-invalid")).toBe("true");
        expect(sinceInput.getAttribute("aria-describedby")).toBe("history-date-problem");
        expect(untilInput.getAttribute("aria-describedby")).toBe("history-date-problem");
        expect(within(group).getByRole("alert").id).toBe("history-date-problem");
        expect(historyPage, "反向区间不能发起新查询").not.toHaveBeenCalled();
        expect(screen.queryByText("历史没有读取成功。"), "本地校验不是读取失败").toBeNull();
        expect(screen.queryByRole("button", { name: "重新读取" }), "条件没变时重试是死路").toBeNull();
        expect(screen.queryByRole("option", { name: /commit-0/ })).toBeNull();

        await fireEvent.input(untilInput, { target: { value: "2024-01-04" } });
        await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1, {
          since: historyDayBound("2024-01-03", false),
          until: historyDayBound("2024-01-04", true),
        }));
        expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
        expect(screen.queryByText("筛选条件无效，未读取历史。")).toBeNull();
        expect(group.getAttribute("aria-invalid")).toBe("false");
        expect(group.getAttribute("aria-describedby")).toBeNull();
        expect(sinceInput.getAttribute("aria-describedby")).toBeNull();

        historyPage.mockClear();
        // 原生 value setter 会把非法日期清洗为空；模拟已有数据或程序输入绕过 setter 的无效值。
        Object.defineProperty(sinceInput, "value", { configurable: true, writable: true, value: "2024-02-31" });
        await fireEvent.input(sinceInput);
        expect(await within(group).findByText("日期无效，未读取历史，仓库没有改动。")).toBeTruthy();
        expect(group.getAttribute("aria-invalid")).toBe("true");
        expect(historyPage, "无效日期不能发起新查询").not.toHaveBeenCalled();
        expect(screen.queryByText("历史没有读取成功。")).toBeNull();

        await fireEvent.click(screen.getByRole("button", { name: "清除开始日期" }));
        await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1, {
          until: historyDayBound("2024-01-04", true),
        }));
        expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
        expect(screen.queryByText("筛选条件无效，未读取历史。")).toBeNull();
        expect(sinceInput.value).toBe("");
        expect(sinceInput.getAttribute("aria-invalid")).toBe("false");
      }],
      ["文件历史沿用同一日期拦截和单侧清除语义", async () => {
        fileHistory.mockResolvedValue({
          generation: 3, path: "notes.txt", offset: 0, pageSize: 100, hasMore: false, state: "no_file_history",
          commits: [],
        });
        render(HistoryPanel, { props: panelProps("notes.txt") });
        await waitFor(() => expect(fileHistory).toHaveBeenCalledWith("/repo", "notes.txt", 0, 3, 1));
        await fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
        await fireEvent.input(screen.getByLabelText("开始日期"), { target: { value: "2024-01-03" } });
        await waitFor(() => expect(fileHistory).toHaveBeenLastCalledWith("/repo", "notes.txt", 0, 3, 1, {
          since: historyDayBound("2024-01-03", false),
        }));

        fileHistory.mockClear();
        await fireEvent.input(screen.getByLabelText("结束日期"), { target: { value: "2024-01-02" } });
        const group = screen.getByRole("group", { name: "起止日期" });
        expect(await within(group).findByText("开始日期晚于结束日期，未读取历史，仓库没有改动。")).toBeTruthy();
        expect(fileHistory).not.toHaveBeenCalled();
        expect(historyPage).not.toHaveBeenCalled();

        await fireEvent.click(screen.getByRole("button", { name: "清除结束日期" }));
        await waitFor(() => expect(fileHistory).toHaveBeenLastCalledWith("/repo", "notes.txt", 0, 3, 1, {
          since: historyDayBound("2024-01-03", false),
        }));
        expect(screen.queryByText("筛选条件无效，未读取历史。")).toBeNull();
      }],
      ["支持 Pickaxe（-S/-G）、正则、大小写、仅第一父提交、隐藏合并提交并显式区分 invalid_regex 语法错误", async () => {
        const rows = chain(2);
        historyPage.mockResolvedValue({ generation: 3, commits: rows, offset: 0, pageSize: 100, hasMore: false, state: "ok" });
        render(HistoryPanel, { props: panelProps() });
        await screen.findByRole("option", { name: /commit-0/ });

        // 展开更多筛选：按基础筛选与代码与拓扑筛选两区排布，按钮不裸露 -S / -G。
        await fireEvent.click(screen.getByRole("button", { name: /更多筛选/ }));
        expect(document.querySelector('[data-pickaxe-mode="S"]')?.textContent?.trim()).toBe("精确文本");
        expect(document.querySelector('[data-pickaxe-mode="G"]')?.textContent?.trim()).toBe("正则");
        expect(document.querySelector('[data-pickaxe-mode="S"]')?.getAttribute("title")).toContain("-S");
        expect(document.querySelector('[data-pickaxe-mode="G"]')?.getAttribute("title")).toContain("-G");
        const pickaxeInput = screen.getByLabelText("代码改动检索");
        await fireEvent.input(pickaxeInput, { target: { value: "authToken" } });
        await fireEvent.click(document.querySelector("[data-history-grep-regex]")!);
        await fireEvent.click(document.querySelector("[data-history-case-sensitive]")!);
        await fireEvent.click(document.querySelector("[data-history-first-parent]")!);
        await fireEvent.click(document.querySelector("[data-history-no-merges]")!);

        await waitFor(() =>
          expect(historyPage).toHaveBeenLastCalledWith(
            "/repo",
            "",
            0,
            3,
            expect.any(Number),
            expect.objectContaining({
              pickaxe: "authToken",
              grepRegex: true,
              caseSensitive: true,
              firstParent: true,
              noMerges: true,
            }),
          ),
        );

        // 收起筛选后生效芯片展示中文文案，不再裸露 -S / --first-parent / --no-merges。
        await fireEvent.click(screen.getByRole("button", { name: /更多筛选/ }));
        const chipsText = document.querySelector(".history-filter-chips")?.textContent ?? "";
        expect(chipsText).toContain("代码改动：authToken");
        expect(chipsText).toContain("仅第一父提交");
        expect(chipsText).toContain("隐藏合并提交");
        expect(chipsText).not.toMatch(/-S|--first-parent|--no-merges/);

        // 后端返回 invalid_regex 时显示明确的语法错误状态，不伪装成无匹配结果。
        historyPage.mockRejectedValueOnce({ code: "invalid_regex", message: "正则表达式语法无效：[unclosed" });
        await fireEvent.input(screen.getByLabelText("搜索说明或提交哈希"), { target: { value: "[unclosed" } });
        await waitFor(() => expect(document.querySelector("[data-history-problem]")).toBeTruthy());
        expect(document.querySelector("[data-history-problem]")?.textContent).toContain("正则表达式语法无效");
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
});

describe("临时保存", () => {
  beforeEach(() => {
    stashState.mockReset();
    saveStash.mockReset();
    applyStash.mockReset();
    deleteStash.mockReset();
    stashState.mockResolvedValue(preview);
  });

  it("临时保存的范围、冲突与删除确认", async () => {
    await runSteps([
      ["保存前声明跟踪、未跟踪和忽略范围", async () => {
        renderStash();
        expect(await screen.findByText(/将保存已跟踪/)).toBeTruthy();
        expect(screen.getByText(/未跟踪文件 1 个这次不保存/)).toBeTruthy();
        expect(screen.getByText(/忽略文件 1 个不会保存/)).toBeTruthy();
        // 文件少时清单默认展开，按类切换：已跟踪、未跟踪（不保存）、忽略。
        expect(screen.getByRole("button", { name: /收起文件清单/ }).getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByText("将保存 file.txt")).toBeTruthy();
        await fireEvent.click(screen.getByRole("tab", { name: /未跟踪文件（不保存）/ }));
        expect(screen.getByText("不保存 new.txt")).toBeTruthy();
        await fireEvent.click(screen.getByRole("tab", { name: /忽略文件/ }));
        expect(screen.getByText("忽略不保存 ignored.log")).toBeTruthy();
        expect(stashState).toHaveBeenCalledWith("/repo", false, 3, 2);
      }],
      ["取消删除不会调用接口，确认后按标识删除", async () => {
        deleteStash.mockResolvedValue({ ...preview, records: [] });
        renderStash();
        const moreBtn = await waitFor(() => {
          const node = document.querySelector<HTMLButtonElement>("[data-stash-more]");
          expect(node).toBeTruthy();
          return node!;
        });
        await fireEvent.click(moreBtn);
        await fireEvent.click(screen.getByRole("menuitem", { name: "删除记录…" }));
        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        expect(deleteStash).not.toHaveBeenCalled();
        await fireEvent.click(moreBtn);
        await fireEvent.click(screen.getByRole("menuitem", { name: "删除记录…" }));
        await fireEvent.click(screen.getByRole("button", { name: "删除记录" }));
        expect(deleteStash).toHaveBeenCalledWith("/repo", "cccccccccccccccccccccccccccccccccccccccc", true, 3, 2);
      }],
      ["冲突只提供改动入口，不提供中止合并", async () => {
        applyStash.mockResolvedValue({
          generation: 4,
          oid: "cccccccccccccccccccccccccccccccccccccccc",
          kept: true,
          operation: "stash",
          conflicted: true,
          conflictPaths: ["file.txt"],
          canAbortMerge: false,
          note: "恢复发生冲突，原保存记录仍保留。这不是分支合并，没有可中止的合并。",
          snapshot: opened.snapshot,
        });
        renderStash();
        const moreBtn = await waitFor(() => {
          const node = document.querySelector<HTMLButtonElement>("[data-stash-more]");
          expect(node).toBeTruthy();
          return node!;
        });
        await fireEvent.click(moreBtn);
        await fireEvent.click(screen.getByRole("menuitem", { name: "恢复并保留记录" }));
        expect(await screen.findByRole("button", { name: "查看冲突 file.txt" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "中止合并" })).toBeNull();
        expect(screen.getByText(/没有可中止的合并/)).toBeTruthy();
        expect(applyStash).toHaveBeenCalledWith("/repo", "cccccccccccccccccccccccccccccccccccccccc", 3, 2);
      }],
      ["以单一任务 modal 打开，删除确认列出受影响记录且取消不写入", async () => {
        stashState.mockResolvedValue(modalPreview);
        renderModal();
        const dialog = await screen.findByRole("dialog");
        expect(dialog.getAttribute("data-task-modal")).toBe("stash");
        expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);

        const moreBtn = await waitFor(() => {
          const node = document.querySelector<HTMLButtonElement>("[data-stash-more]");
          expect(node).toBeTruthy();
          return node!;
        });
        await fireEvent.click(moreBtn);
        await fireEvent.click(screen.getByRole("menuitem", { name: "删除记录…" }));
        const confirm = await screen.findByRole("dialog", { name: /删除临时保存/ });
        expect(confirm).toBeTruthy();
        // 破坏性确认是叠在任务 modal 之上的确认层，不是第二个任务 modal。
        expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);
        const impact = screen.getByRole("list", { name: "受影响的临时保存记录" }).textContent ?? "";
        expect(impact).toContain("ccccccc");
        expect(impact).toContain("wip");
        expect(screen.getByText(/本应用不能恢复/)).toBeTruthy();
        expect(screen.getByRole("button", { name: "删除记录" }).className).toContain("btn-danger");

        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        expect(deleteStash).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog", { name: /删除临时保存/ })).toBeNull();
        expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);

        await fireEvent.click(moreBtn);
        await fireEvent.click(screen.getByRole("menuitem", { name: "删除记录…" }));
        await screen.findByRole("dialog", { name: /删除临时保存/ });
        await fireEvent.click(screen.getByRole("button", { name: "删除记录" }));
        await vi.waitFor(() =>
          expect(deleteStash).toHaveBeenCalledWith("/repo", "cccccccccccccccccccccccccccccccccccccccc", true, 3, 2),
        );
      }],
    ]);
  }, 4 * STEP_TIMEOUT);
});
