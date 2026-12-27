import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { diffTool, useDiffTool } from "./helpers/diff-tools";
import { createRawSnippet, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codePrefs, resetCodePrefs, setDiffLayout } from "../src/lib/code-prefs.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";
import { revealInSystemLabel } from "../src/lib/menu-helpers";
import { openSubmenu, pickMenuItem, rootMenu } from "./helpers/menu";
import { nextRelativeTimeChange, relativeTime } from "../src/lib/ui";
import {
  commitPrefix,
  commitFileLabel,
  commitLineTotalLabel,
  commitLineTotals,
  commitSelectionRange,
  historyAuthorSuggestions,
  historyConditions,
  historyDayBound,
  historyFilterChips,
  historyStatus,
  hashMatchLength,
  matchParts,
  mergeAbortAvailable,
  parentCaption,
  preferredCommitFile,
  commitBodyRest,
  refLabel,
  refPills,
  shortOid,
  shouldAppendHistory,
  stashPathBadge,
  toggleCommitSelection,
} from "../src/lib/history";
import type { DiffResponse, FileSelection, HistoryCommit, OpenedRepository, StashState } from "../src/lib/types";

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

describe("历史搜索命中与筛选标签", () => {
  it("不区分大小写标出每一处命中，空词或无命中返回整段", () => {
    expect(matchParts("Fix fix FIX", "fix")).toEqual([
      { text: "Fix", hit: true },
      { text: " ", hit: false },
      { text: "fix", hit: true },
      { text: " ", hit: false },
      { text: "FIX", hit: true },
    ]);
    expect(matchParts("修复合并冲突后状态未刷新", " 状态 ")).toEqual([
      { text: "修复合并冲突后", hit: false },
      { text: "状态", hit: true },
      { text: "未刷新", hit: false },
    ]);
    expect(matchParts("summary", "")).toEqual([{ text: "summary", hit: false }]);
    expect(matchParts("summary", "body-only")).toEqual([{ text: "summary", hit: false }]);
    // 字面匹配：正则元字符不被解释。
    expect(matchParts("a.b axb", ".")).toEqual([
      { text: "a", hit: false },
      { text: ".", hit: true },
      { text: "b axb", hit: false },
    ]);
  });

  it("只有至少 4 位的十六进制前缀才加亮哈希，长度不超过显示的缩写", () => {
    const oid = "abcdef1234567890abcdef1234567890abcdef12";
    expect(hashMatchLength(oid, "ABCD", 7)).toBe(4);
    expect(hashMatchLength(oid, "abcdef1234", 7)).toBe(7);
    expect(hashMatchLength(oid, "abc", 7)).toBe(0);
    expect(hashMatchLength(oid, "bcde", 7)).toBe(0);
    expect(hashMatchLength(oid, "fix bug", 7)).toBe(0);
  });

  it("生效条件按作者、日期、路径排列，空值不列出", () => {
    expect(historyFilterChips({ author: " Ada ", path: "", since: "2024-01-02", until: "" })).toEqual([
      { kind: "author", label: "Ada", title: "作者：Ada" },
      { kind: "since", label: "2024-01-02 起", title: "开始日期：2024-01-02（含当天）" },
    ]);
    expect(historyFilterChips({ author: "", path: "src/lib", since: "", until: "2024-02-01" }).map((chip) => chip.kind)).toEqual(["until", "path"]);
    expect(historyFilterChips({ author: "", path: " ", since: "", until: "" })).toEqual([]);
  });
});

describe("历史文案", () => {
  it("区分空仓库、无匹配和无文件历史", () => {
    expect(historyStatus("empty_repository")).toBe("这个仓库还没有任何提交。");
    expect(historyStatus("empty_branch")).toBe("当前分支还没有提交。范围是当前分支。");
    expect(historyStatus("no_match")).toBe("没有符合条件的提交。");
    expect(historyStatus("no_match")).not.toContain("作者");
    expect(historyStatus("no_file_history")).toBe("这个文件没有可用历史。");
    expect(historyStatus("ok")).toBeNull();
    expect(historyStatus("empty_repository")).not.toBe(historyStatus("no_match"));
    expect(historyStatus("no_match")).not.toBe(historyStatus("no_file_history"));
  });

  it("作者补全去重，并按姓名、邮箱与匹配位置排序", () => {
    const authors = [
      { authorName: "Grace", authorEmail: "grace@example.com" },
      { authorName: "Ada", authorEmail: "ada@example.com" },
      { authorName: "Ada", authorEmail: "ada@example.com" },
      { authorName: "Lin", authorEmail: "ada.work@example.com" },
      { authorName: "Other", authorEmail: "other@example.com" },
    ];
    expect(historyAuthorSuggestions(authors, "ada").map((item) => item.value)).toEqual(["Ada", "Lin"]);
    expect(historyAuthorSuggestions(authors, "example.com").map((item) => item.value)).toEqual(["Grace", "Ada", "Lin", "Other"]);
    expect(historyAuthorSuggestions(authors, "")).toHaveLength(4);
    expect(historyAuthorSuggestions(authors, "missing")).toEqual([]);
  });

  it("生效条件按交集书写，日期含当天，接近底部才追加", () => {
    const text = historyConditions({
      scope: "current",
      head: "main",
      author: "Ada",
      since: "2024-01-02",
      until: "2024-01-03",
      path: "docs",
      query: "needle",
    });
    expect(text).toContain("范围：当前分支 main");
    expect(text).toContain("作者：Ada");
    expect(text).toContain("路径：docs");
    expect(text).toContain("说明或哈希：needle");
    expect(text).toContain("含起止当天");
    expect(text).toContain("仓库没有被修改");
    const start = historyDayBound("2024-01-02", false);
    const end = historyDayBound("2024-01-02", true);
    expect(start).not.toBeNull();
    expect(end! - start!).toBe(86_399);
    expect(new Date(start! * 1000).getHours()).toBe(0);
    expect(new Date(end! * 1000).getDate()).toBe(2);
    expect(historyDayBound("2024-02-31", false)).toBeNull();
    expect(commitSelectionRange(["a", "b", "c"], "a", "c")).toEqual(["a", "b", "c"]);
    expect(toggleCommitSelection(["a"], "a")).toEqual(["a"]);
    expect(toggleCommitSelection(["a"], "b")).toEqual(["a", "b"]);
    expect(shouldAppendHistory(0, 0, 1000, true, false)).toBe(false);
    expect(shouldAppendHistory(800, 200, 1000, true, false)).toBe(true);
    expect(shouldAppendHistory(800, 200, 1000, false, false)).toBe(false);
  });

  it("说明父提交、引用、重命名后的路径和保存范围", () => {
    expect(parentCaption([])).toContain("空树");
    expect(parentCaption(["aaaaaaaa"])).toBe("父提交 aaaaaaa");
    expect(parentCaption(["aaaaaaaa", "bbbbbbbb"])).toContain("合并提交");
    expect(refLabel("branch", "feature", true)).toBe("分支 feature · 当前");
    expect(refLabel("tag", "v1", false)).toBe("标签 v1");
    expect(commitFileLabel("deleted")).toBe("删除");
    const renamed = preferredCommitFile(
      [{ path: "new.txt", originalPath: "old.txt" }],
      "old.txt",
    );
    expect(renamed?.path).toBe("new.txt");
    expect(stashPathBadge("tracked", false)).toBe("将保存");
    expect(stashPathBadge("untracked", false)).toBe("不保存");
    expect(stashPathBadge("untracked", true)).toBe("会一并保存");
    expect(stashPathBadge("ignored", true)).toBe("忽略不保存");
    expect(mergeAbortAvailable(false)).toBe(false);
  });

  it("引用胶囊把本地分支与同名远程合并，当前分支排最前", () => {
    const pills = refPills([
      { name: "origin/main", kind: "remote", current: false },
      { name: "v1.0", kind: "tag", current: false },
      { name: "main", kind: "branch", current: false },
      { name: "feature", kind: "branch", current: true },
      { name: "origin/HEAD", kind: "remote", current: false },
      { name: "origin/other", kind: "remote", current: false },
    ]);
    expect(pills.map((pill) => `${pill.kind}:${pill.name}`)).toEqual([
      "branch:feature",
      "branch:main",
      "tag:v1.0",
      "remote:origin/other",
    ]);
    expect(pills[1].remote).toBe("origin");
    expect(pills[1].label).toContain("origin/main");
  });

  it("详情只显示标题之后的正文", () => {
    expect(commitBodyRest("修复登录\n\n- 第一条\n- 第二条\n", "修复登录")).toBe("- 第一条\n- 第二条");
    expect(commitBodyRest("1\n", "1")).toBe("");
    expect(commitBodyRest("别的说明", "标题")).toBe("别的说明");
  });
});

describe("提交行数合计", () => {
  it("只累计有完整行数的文本文件，二进制与缺失统计记为未计入", () => {
    const totals = commitLineTotals([
      { additions: 2, deletions: 1 },
      { additions: 3, deletions: 0 },
      { additions: null, deletions: null, binary: true },
      { additions: 4, deletions: null },
      { additions: null, deletions: null },
    ]);
    expect(totals).toMatchObject({ additions: 5, deletions: 1, counted: 2, skipped: 3 });
    const label = commitLineTotalLabel(totals!);
    expect(label).toContain("这次提交新增 5 行，删除 1 行");
    expect(label).toContain("3 个文件未计入合计");
    expect(commitLineTotalLabel(totals!, "所选提交合计")).toContain("所选提交合计新增 5 行");
    const incomplete = commitLineTotalLabel(totals!, "所选提交合计", 1);
    expect(incomplete).toContain("1 个提交的详情未读取，合计不完整");
  });

  it("全部文件都不可统计时不给合计，不伪造 +0 −0", () => {
    expect(commitLineTotals([])).toBeNull();
    expect(commitLineTotals([{ additions: null, deletions: null, binary: true }])).toBeNull();
    expect(commitLineTotals([{ additions: 1, deletions: null }])).toBeNull();
    expect(commitLineTotals([{ additions: 0, deletions: 0 }])).toMatchObject({ counted: 1, skipped: 0 });
  });
});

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

  it("共享时钟只在可见时刷新列表与详情，恢复时无需重新读 Git", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      const row = commit(0);
      vi.setSystemTime((row.authoredAt + 16 * 60) * 1000);
      historyPage.mockResolvedValue({ generation: 3, commits: [row], hasMore: false, offset: 0, pageSize: 100, state: "ok" });
      const { unmount } = render(HistoryPanel, panelProps());
      const option = await screen.findByRole("option", { name: /commit-0/ });
      await waitFor(() => expect(document.querySelector(".commit-head")?.textContent).toContain("16 分钟前"));
      expect(option.textContent).toContain("16 分钟前");
      const requests = [historyPage.mock.calls.length, commitDetail.mock.calls.length];

      vi.advanceTimersByTime(60_000);
      await tick();
      expect(option.textContent).toContain("17 分钟前");
      expect(document.querySelector(".commit-head")?.textContent).toContain("17 分钟前");

      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      await tick();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(13 * 60_000);
      await tick();
      expect(option.textContent).toContain("17 分钟前");
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      await tick();
      expect(option.textContent).toContain("30 分钟前");
      expect([historyPage.mock.calls.length, commitDetail.mock.calls.length]).toEqual(requests);
      expect(vi.getTimerCount()).toBe(1);
      vi.setSystemTime((row.authoredAt + 31 * 86400) * 1000);
      document.dispatchEvent(new Event("visibilitychange"));
      await tick();
      expect(option.textContent).toContain(relativeTime(row.authoredAt));
      expect(vi.getTimerCount()).toBe(0);
      unmount();
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it("提交详情按签名状态显示徽标与说明，未签名与旧版远端不返回签名时完全不渲染签名徽标与多余分隔点", async () => {
    const row = commit(0);
    historyPage.mockResolvedValue({ generation: 3, commits: [row], hasMore: false, offset: 0, pageSize: 100, state: "ok" });
    const signedCases = [
      { status: "valid", label: "签名有效", signer: "signer@example.com", key: "SHA256:abc", note: "签名有效，签名者已受信任。" },
      { status: "invalid", label: "签名无效", signer: null, key: null, note: "签名与提交内容不符：提交可能被篡改。" },
      { status: "unverifiable", label: "签名无法验证", signer: null, key: null, note: "未配置 gpg.ssh.allowedSignersFile。" },
    ] as const;
    for (const item of signedCases) {
      commitDetail.mockResolvedValue({
        generation: 3,
        commit: row,
        body: "",
        root: false,
        merge: false,
        selectedParent: "parent0",
        files: [],
        signature: { status: item.status, signer: item.signer, key: item.key, note: item.note },
      });
      const { unmount } = render(HistoryPanel, panelProps());
      const badge = await waitFor(() => {
        const node = document.querySelector<HTMLElement>("[data-signature-status]");
        expect(node).toBeTruthy();
        return node!;
      });
      expect(badge.dataset.signatureStatus).toBe(item.status);
      expect(badge.className).toContain(item.status);
      expect(badge.textContent?.trim()).toBe(item.label);
      expect(badge.title).toContain(item.note);
      expect(badge.getAttribute("aria-label")).toBe(`${item.label}：${badge.title}`);
      expect(badge.getAttribute("tabindex")).toBe("0");
      badge.focus();
      expect(document.activeElement).toBe(badge);
      if (item.signer) expect(badge.title).toContain(`签名者：${item.signer}`);
      if (item.key) expect(badge.title).toContain(`密钥：${item.key}`);
      expect(document.querySelectorAll(".commit-byline .byline-sep")).toHaveLength(3);
      unmount();
      document.body.innerHTML = "";
    }

    // 未签名（unsigned）：完全不渲染签名徽标与对应分隔点，消除详情头噪音。
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: row,
      body: "",
      root: false,
      merge: false,
      selectedParent: "parent0",
      files: [],
      signature: { status: "unsigned", signer: null, key: null, note: "这个提交没有签名。" },
    });
    const unsignedView = render(HistoryPanel, panelProps());
    await waitFor(() => expect(document.querySelector(".commit-head .commit-title")).toBeTruthy());
    expect(document.querySelector("[data-signature-status]")).toBeNull();
    expect(document.querySelector(".commit-head")?.textContent).not.toContain("未签名");
    expect(document.querySelectorAll(".commit-byline .byline-sep")).toHaveLength(2);
    unsignedView.unmount();
    document.body.innerHTML = "";

    commitDetail.mockResolvedValue({
      generation: 3, commit: row, body: "", root: false, merge: false, selectedParent: "parent0", files: [],
    });
    const { unmount } = render(HistoryPanel, panelProps());
    await waitFor(() => expect(document.querySelector(".commit-head .commit-title")).toBeTruthy());
    expect(document.querySelector("[data-signature-status]")).toBeNull();
    expect(document.querySelectorAll(".commit-byline .byline-sep")).toHaveLength(2);
    unmount();
  });

  it("相对时间只在下一个文字边界需要刷新", () => {
    const seconds = 1_700_000_000;
    for (const age of [-60, 0, 44, 45, 89, 90, 3599, 3600, 86399, 86400, 29.9 * 86400]) {
      const now = (seconds + age) * 1000;
      const next = nextRelativeTimeChange(seconds, now);
      expect(next).toBeGreaterThan(now);
      expect(relativeTime(seconds, next - 1)).toBe(relativeTime(seconds, now));
      expect(relativeTime(seconds, next)).not.toBe(relativeTime(seconds, now));
    }
    expect(nextRelativeTimeChange(seconds, (seconds + 30 * 86400) * 1000)).toBe(Infinity);
    expect(nextRelativeTimeChange(0, Date.now())).toBe(Infinity);
  });

  it("历史右键撤销只针对 HEAD（非 HEAD 隐藏），先预览再确认且保留改动", async () => {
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
  });

  it("历史右键「从这里交互式变基…」收在改写历史子菜单交给外壳打开编辑窗口，根提交与合并提交不可用", async () => {
    const head = commit(0, { oid: "abc" });
    const middle = commit(1);
    const root = commit(2, { parents: [] });
    const merge = commit(3, { parents: ["a".repeat(40), "b".repeat(40)] });
    historyPage.mockResolvedValue({ generation: 3, commits: [head, middle, root, merge], hasMore: false, offset: 0, pageSize: 100, state: "ok" });
    const onInteractiveRebase = vi.fn();
    render(HistoryPanel, { ...panelProps(), onInteractiveRebase });
    await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-1/ }));
    const rewrite1 = await openSubmenu(rootMenu(), "改写历史");
    const entry = within(rewrite1).getByRole("menuitem", { name: "从这里交互式变基…" });
    expect(entry.getAttribute("aria-disabled")).not.toBe("true");
    await fireEvent.click(entry);
    expect(onInteractiveRebase).toHaveBeenCalledWith(expect.objectContaining({ oid: middle.oid }));

    await fireEvent.contextMenu(screen.getByRole("option", { name: /commit-2/ }));
    const rewrite2 = await openSubmenu(rootMenu(), "改写历史");
    expect(within(rewrite2).getByRole("menuitem", { name: "从这里交互式变基…" }).getAttribute("aria-disabled")).toBe("true");
    await fireEvent.keyDown(rewrite2, { key: "Escape" });
    await fireEvent.keyDown(rootMenu(), { key: "Escape" });
    await fireEvent.contextMenu(screen.getByRole("option", { name: /commit-3/ }));
    const rewrite3 = await openSubmenu(rootMenu(), "改写历史");
    expect(within(rewrite3).getByRole("menuitem", { name: "从这里交互式变基…" }).getAttribute("aria-disabled")).toBe("true");
    expect(onInteractiveRebase).toHaveBeenCalledTimes(1);
  });

  it("外壳不提供交互式变基时不显示入口", async () => {
    historyPage.mockResolvedValue({ generation: 3, commits: [commit(0, { oid: "abc" }), commit(1)], hasMore: false, offset: 0, pageSize: 100, state: "ok" });
    render(HistoryPanel, { props: panelProps() });
    await fireEvent.contextMenu(await screen.findByRole("option", { name: /commit-1/ }));
    expect(screen.queryByRole("menuitem", { name: /交互式变基/ })).toBeNull();
  });

  it("只有 HEAD 提供修订入口，非 HEAD 与合并 HEAD 不提供可执行修订", async () => {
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
  });

  it("历史 HEAD 修订预填完整说明、展示原提交与暂存范围，取消不写入", async () => {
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
  });

  it("历史 HEAD 修订成功更新快照并关闭弹层", async () => {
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
  });

  it("历史右键还原先展示预览，单个目标取消后不写入", async () => {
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
  });

  it("多个提交按历史顺序预览，清单与确认都保持后端返回的目标顺序", async () => {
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
  });

  it("还原停在冲突时先回写快照，再打开现有冲突面板", async () => {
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
  });

  it("还原失败保留就地错误；检测到仍在进行中的还原时刷新快照并打开面板", async () => {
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
  });

  it("还原确认失败且没有残留会话时就地保留错误，可以重试", async () => {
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
  });

  it("还原写入在途时取消不生效，结果落地后才收起", async () => {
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
  });

  it("长列表只渲染可见提交，并显示父提交和分支", async () => {
    const first = commit(0, {
      parents: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
      labels: [{ name: "feature", kind: "branch", current: true }],
    });
    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [first, ...Array.from({ length: 99 }, (_, index) => commit(index + 1))],
    });
    render(HistoryPanel, { props: panelProps() });
    expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
    // 合并提交在行内用紫色「合并」标记，完整父提交说明放在悬停提示里。
    expect(screen.getAllByTitle(/合并提交，父提交 aaaaaaa、bbbbbbb/).length).toBeGreaterThan(0);
    // 引用胶囊的可访问名称保留完整含义（种类、名称、是否当前）。
    expect(screen.getAllByLabelText("分支 feature · 当前").length).toBeGreaterThan(0);
    // 行内只显示短 Hash，复制等操作收进右键菜单，不再每行一个复制按钮。
    expect(screen.getAllByText(shortOid(first.oid)).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole("button", { name: /复制提交 .*完整 Hash/ })).toHaveLength(0);
    expect(screen.queryByRole("option", { name: /commit-99/ })).toBeNull();
    expect(historyPage).toHaveBeenCalledWith("/repo", "", 0, 3, 1);
  });

  it("刷新（generation 变化但浏览条件不变）不把历史列表拉回顶部（R3）", async () => {
    const commits = Array.from({ length: 100 }, (_, index) => commit(index));
    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits,
    });
    const view = render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    const list = document.querySelector<HTMLElement>(".history-list")!;
    expect(list).toBeTruthy();
    // 给出视口高度并滚到列表中部，模拟用户已经向下浏览。
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 520 });
    list.scrollTop = 1300;
    await fireEvent.scroll(list);
    expect(list.scrollTop).toBe(1300);

    // 刷新：同一仓库、同样的搜索/筛选，只有 generation 从 3 变成 4（refreshStatus 后 App 会 bump）。
    historyPage.mockResolvedValue({
      generation: 4,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits,
    });
    await view.rerender({ ...panelProps(), opened: { ...opened, generation: 4, snapshot: { ...opened.snapshot, generation: 4 } } });
    await waitFor(() => expect(historyPage).toHaveBeenCalledWith("/repo", "", 0, 4, 1));
    await tick();

    // 同一个列表节点，滚动位置保留，没有被刷新拉回顶部。
    expect(document.querySelector(".history-list")).toBe(list);
    expect(list.scrollTop).toBe(1300);
  });

  it("切换搜索条件时历史列表回到顶部（与刷新区分）", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const commits = Array.from({ length: 100 }, (_, index) => commit(index));
      historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits });
      render(HistoryPanel, { props: panelProps() });
      await vi.runAllTimersAsync();
      const list = document.querySelector<HTMLElement>(".history-list")!;
      Object.defineProperty(list, "clientHeight", { configurable: true, value: 520 });
      list.scrollTop = 1300;
      await fireEvent.scroll(list);
      expect(list.scrollTop).toBe(1300);

      // 真正改变浏览条件（搜索关键词）后应回到顶部。
      historyPage.mockResolvedValue({ generation: 3, query: "needle", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits });
      await fireEvent.input(screen.getByLabelText("搜索说明或提交哈希"), { target: { value: "needle" } });
      await vi.advanceTimersByTimeAsync(300);
      await vi.runAllTimersAsync();
      expect(historyPage).toHaveBeenCalledWith("/repo", "needle", 0, 3, 1);
      expect(list.scrollTop).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });


  it("搜索在停顿后把关键词交给全部历史，而不是立刻过滤", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      historyPage.mockResolvedValue({
        generation: 3,
        query: "",
        offset: 0,
        pageSize: 100,
        hasMore: false,
        state: "no_match",
        commits: [],
      });
      render(HistoryPanel, { props: panelProps() });
      await vi.runAllTimersAsync();
      historyPage.mockClear();
      await fireEvent.input(screen.getByLabelText("搜索说明或提交哈希"), { target: { value: "UNIQUE-NEEDLE" } });
      await vi.advanceTimersByTimeAsync(299);
      expect(historyPage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(historyPage).toHaveBeenCalledWith("/repo", "UNIQUE-NEEDLE", 0, 3, 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("空仓库、无搜索结果、文件无历史的空状态文案和图标都不同", async () => {
    const seen = new Map<string, string>();
    for (const [state, path] of [["empty_repository", null], ["no_match", null], ["no_file_history", "notes.txt"]] as const) {
      const page = { generation: 3, query: "", path, offset: 0, pageSize: 100, hasMore: false, state, commits: [] };
      historyPage.mockResolvedValue(page);
      fileHistory.mockResolvedValue(page);
      const view = render(HistoryPanel, { props: panelProps(path ?? undefined) });
      const text = await screen.findByText(historyStatus(state)!);
      const icon = text.closest(".empty")!.querySelector(".empty-icon svg")!.innerHTML;
      seen.set(text.textContent!, icon);
      view.unmount();
    }
    expect(seen.size).toBe(3);
    expect(new Set(seen.values()).size).toBe(3);
  });

  it("文件历史使用文件接口，并区分没有历史", async () => {
    fileHistory.mockResolvedValue({
      generation: 3,
      path: "notes.txt",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "no_file_history",
      commits: [],
    });
    render(HistoryPanel, { props: panelProps("notes.txt") });
    expect(await screen.findByText("这个文件没有可用历史。")).toBeTruthy();
    expect(document.querySelector(".history-list .empty-icon"), "空状态图标与其它两种不同").toBeTruthy();
    expect(fileHistory).toHaveBeenCalledWith("/repo", "notes.txt", 0, 3, 1);
    expect(historyPage).not.toHaveBeenCalled();
  });

  it("范围下拉框按设置分组：开启时按前缀成组，关闭时平铺；选中分支后按它读取", async () => {
    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [commit(0)],
      scope: "current",
      branches: ["main", "feature/a", "feature/b", "fix/x"],
      head: "main",
    });
    const view = render(HistoryPanel, { props: { ...panelProps(), branchGroups: true } });
    const trigger = () => screen.getByRole("button", { name: "历史范围" });
    const names = () => [...document.querySelectorAll<HTMLElement>('[role="option"] .branch-option-name')].map((node) => node.textContent);
    const groups = () => [...document.querySelectorAll<HTMLElement>("[data-branch-group]")].map((node) => node.dataset.branchGroup);
    await waitFor(() => expect(trigger().textContent).toContain("当前分支（main）"));
    await fireEvent.click(trigger());
    expect(names()).toEqual(["当前分支（main）", "未推送的提交", "全部分支", "多选分支…", "main"]);
    expect(groups()).toEqual(["feature", "fix"]);
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 feature" }));
    expect(names()).toEqual(["当前分支（main）", "未推送的提交", "全部分支", "多选分支…", "main", "feature/a", "feature/b"]);
    await fireEvent.keyDown(screen.getByLabelText("搜索历史范围"), { key: "Escape" });

    await view.rerender({ ...panelProps(), branchGroups: false });
    await fireEvent.click(trigger());
    expect(groups()).toEqual([]);
    expect(names()).toEqual(["当前分支（main）", "未推送的提交", "全部分支", "多选分支…", "main", "feature/a", "feature/b", "fix/x"]);
    historyPage.mockClear();
    await fireEvent.click(screen.getByRole("option", { name: "fix/x" }));
    expect(trigger().dataset.value).toBe("fix/x");
    await waitFor(() => expect(historyPage).toHaveBeenCalled());
    expect(JSON.stringify(historyPage.mock.calls.at(-1))).toContain("fix/x");
  });

  it("范围可选「未推送的提交」：按 unpushed 读取，没有结果时说明都已推送", async () => {
    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [commit(0)],
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    render(HistoryPanel, { props: panelProps() });
    const trigger = () => screen.getByRole("button", { name: "历史范围" });
    await waitFor(() => expect(trigger().textContent).toContain("当前分支（main）"));
    historyPage.mockClear();
    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "no_match",
      commits: [],
      scope: "unpushed",
      branches: ["main"],
      head: "main",
    });
    await fireEvent.click(trigger());
    await fireEvent.click(screen.getByRole("option", { name: "未推送的提交" }));
    expect(trigger().dataset.value).toBe("unpushed");
    await waitFor(() => expect(historyPage).toHaveBeenCalled());
    expect(JSON.stringify(historyPage.mock.calls.at(-1))).toContain("unpushed");
    expect(await screen.findByText("当前分支没有未推送的提交。")).toBeTruthy();
  });

  it("筛选取交集，清除路径时保留作者，当前分支没有提交时写明范围", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      historyPage.mockResolvedValue({
        generation: 3,
        query: "",
        offset: 0,
        pageSize: 100,
        hasMore: false,
        state: "ok",
        commits: [commit(0)],
        scope: "current",
        branches: ["main", "feature"],
        head: "main",
      });
      render(HistoryPanel, { props: panelProps() });
      await vi.runAllTimersAsync();
      historyPage.mockClear();
      // 作者、日期、路径收在「更多筛选」里，默认不占左栏首屏。
      expect(screen.queryByLabelText("作者")).toBeNull();
      const toggle = screen.getByRole("button", { name: "更多筛选" });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      await fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      await fireEvent.input(screen.getByLabelText("作者"), { target: { value: "Ada" } });
      await fireEvent.input(screen.getByLabelText("路径"), { target: { value: "docs" } });
      await fireEvent.input(screen.getByLabelText("搜索说明或提交哈希"), { target: { value: "needle" } });
      await fireEvent.input(screen.getByLabelText("开始日期"), { target: { value: "2024-01-02" } });
      await fireEvent.input(screen.getByLabelText("结束日期"), { target: { value: "2024-01-02" } });
      await vi.advanceTimersByTimeAsync(300);
      const since = historyDayBound("2024-01-02", false);
      const until = historyDayBound("2024-01-02", true);
      expect(historyPage).toHaveBeenCalledWith("/repo", "needle", 0, 3, 1, {
        author: "Ada",
        path: "docs",
        since,
        until,
      });
      // 收起后生效条件仍在，按钮上计数提示还有几项在生效。
      expect(screen.getByRole("button", { name: "更多筛选（已生效 4 项）" })).toBeTruthy();
      historyPage.mockClear();
      await fireEvent.click(screen.getByRole("button", { name: "清除路径" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(historyPage).toHaveBeenCalledWith("/repo", "needle", 0, 3, 1, {
        author: "Ada",
        since,
        until,
      });
      historyPage.mockResolvedValue({
        generation: 3,
        query: "",
        offset: 0,
        pageSize: 100,
        hasMore: false,
        state: "empty_branch",
        commits: [],
        scope: "current",
        branches: [],
        head: "main",
      });
      historyPage.mockClear();
      // 面板里一键清掉全部高级筛选条件；搜索词单独清除。
      await fireEvent.click(screen.getByRole("button", { name: /清除全部筛选条件/ }));
      await fireEvent.click(screen.getByRole("button", { name: "清除说明或哈希" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(await screen.findByText("当前分支还没有提交。范围是当前分支。")).toBeTruthy();
      expect(screen.getByText(/生效条件：范围：当前分支 main/)).toBeTruthy();
      expect(screen.getByText(/仓库没有被修改/)).toBeTruthy();
      expect(historyPage).toHaveBeenCalledWith("/repo", "", 0, 3, 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("起止日期形成区间约束，可分别清除并保留另一侧边界", async () => {
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
      commits: [commit(0)], scope: "current", branches: ["main"], head: "main",
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    await fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
    const sinceInput = screen.getByLabelText("开始日期") as HTMLInputElement;
    const untilInput = screen.getByLabelText("结束日期") as HTMLInputElement;
    expect(sinceInput.type).toBe("date");
    expect(untilInput.type).toBe("date");
    expect(document.querySelectorAll(".history-date-range input[type=\"date\"]")).toHaveLength(2);
    expect(document.querySelector(".history-date-range input[type=\"time\"]")).toBeNull();

    await fireEvent.input(sinceInput, { target: { value: "2024-01-02" } });
    await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1, {
      since: historyDayBound("2024-01-02", false),
    }));
    expect(untilInput.min).toBe("2024-01-02");
    expect(sinceInput.max).toBe("");

    await fireEvent.input(untilInput, { target: { value: "2024-01-05" } });
    await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1, {
      since: historyDayBound("2024-01-02", false),
      until: historyDayBound("2024-01-05", true),
    }));
    expect(sinceInput.max).toBe("2024-01-05");
    expect(untilInput.min).toBe("2024-01-02");

    await fireEvent.click(screen.getByRole("button", { name: "清除开始日期" }));
    await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1, {
      until: historyDayBound("2024-01-05", true),
    }));
    expect(sinceInput.value).toBe("");
    expect(untilInput.value).toBe("2024-01-05");
    expect(sinceInput.max).toBe("2024-01-05");
    expect(untilInput.min).toBe("");
    expect(screen.queryByRole("button", { name: "清除开始日期" })).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "清除结束日期" }));
    await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1));
    expect(sinceInput.value).toBe("");
    expect(untilInput.value).toBe("");
    expect(sinceInput.max).toBe("");
    expect(screen.queryByRole("button", { name: "清除结束日期" })).toBeNull();
  });

  it("搜索词在提交说明与哈希里加亮，收起筛选后生效条件成标签可逐项清除，计数改为匹配", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      historyPage.mockResolvedValue({
        generation: 3,
        query: "",
        offset: 0,
        pageSize: 100,
        hasMore: false,
        state: "ok",
        commits: [commit(0, { summary: "Fix sync state" })],
        scope: "current",
        branches: ["main"],
        head: "main",
      });
      render(HistoryPanel, { props: panelProps() });
      await vi.runAllTimersAsync();
      expect(screen.getByText("1 条提交")).toBeTruthy();
      await fireEvent.input(screen.getByLabelText("搜索说明或提交哈希"), { target: { value: "sync" } });
      await vi.advanceTimersByTimeAsync(300);
      const row = screen.getByRole("option", { name: /Fix sync state/ });
      expect([...row.querySelectorAll(".hr-summary mark")].map((mark) => mark.textContent)).toEqual(["sync"]);
      expect(screen.getByText("1 条匹配")).toBeTruthy();

      await fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
      await fireEvent.input(screen.getByLabelText("作者"), { target: { value: "Ada" } });
      await fireEvent.input(screen.getByLabelText("开始日期"), { target: { value: "2024-01-02" } });
      await vi.advanceTimersByTimeAsync(300);
      // 面板展开时不重复列标签；收起后标签替代面板说明哪些条件在生效。
      expect(screen.queryByRole("list", { name: "生效的筛选条件" })).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "更多筛选（已生效 2 项）" }));
      const chips = screen.getByRole("list", { name: "生效的筛选条件" });
      expect(within(chips).getAllByRole("listitem").map((item) => item.textContent?.trim())).toEqual(["Ada", "2024-01-02 起"]);

      historyPage.mockClear();
      await fireEvent.click(within(chips).getByRole("button", { name: "清除作者：Ada" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(historyPage).toHaveBeenLastCalledWith("/repo", "sync", 0, 3, 1, { since: historyDayBound("2024-01-02", false) });
      expect(screen.getByRole("button", { name: "更多筛选（已生效 1 项）" })).toBeTruthy();

      historyPage.mockClear();
      await fireEvent.click(within(chips).getByRole("button", { name: "清除开始日期：2024-01-02（含当天）" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(historyPage).toHaveBeenLastCalledWith("/repo", "sync", 0, 3, 1);
      expect(screen.queryByRole("list", { name: "生效的筛选条件" })).toBeNull();

      // 底栏「清除筛选」一次清掉搜索词与其余条件，计数回到「条提交」。
      historyPage.mockClear();
      await fireEvent.click(screen.getByRole("button", { name: /清除筛选/ }));
      await vi.advanceTimersByTimeAsync(0);
      expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1);
      expect(screen.queryByRole("list", { name: "生效的筛选条件" })).toBeNull();
      expect(screen.getByText("1 条提交")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("作者按姓名或邮箱补全，键盘选择后立即应用，Esc 分层关闭", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      historyPage.mockResolvedValue({
        generation: 3,
        query: "",
        offset: 0,
        pageSize: 100,
        hasMore: false,
        state: "ok",
        commits: [
          commit(0, { authorName: "Ada", authorEmail: "ada@example.com" }),
          commit(1, { authorName: "Grace", authorEmail: "grace@example.com" }),
        ],
        scope: "current",
        branches: ["main"],
        head: "main",
      });
      render(HistoryPanel, { props: panelProps() });
      await vi.runAllTimersAsync();
      await fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
      const input = screen.getByRole("combobox", { name: "作者" }) as HTMLInputElement;
      await fireEvent.focus(input);
      await fireEvent.input(input, { target: { value: "grace@" } });
      const suggestions = screen.getByRole("listbox", { name: "作者建议" });
      expect(within(suggestions).getByRole("option", { name: /Grace grace@example\.com/ })).toBeTruthy();
      expect(input.getAttribute("aria-expanded")).toBe("true");

      await fireEvent.keyDown(input, { key: "ArrowDown" });
      await fireEvent.keyDown(input, { key: "Enter" });
      expect(input.value).toBe("Grace");
      expect(screen.queryByRole("listbox", { name: "作者建议" })).toBeNull();
      await vi.runAllTimersAsync();
      expect(historyPage).toHaveBeenLastCalledWith("/repo", "", 0, 3, 1, { author: "Grace" });

      await fireEvent.focus(input);
      expect(screen.getByRole("listbox", { name: "作者建议" })).toBeTruthy();
      await fireEvent.keyDown(input, { key: "Escape" });
      expect(input.value).toBe("Grace");
      expect(screen.queryByRole("listbox", { name: "作者建议" })).toBeNull();
      await fireEvent.keyDown(input, { key: "Escape" });
      expect(input.value).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("接近底部追加更早提交，失败时保留已显示的提交", async () => {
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
  });

  it("已在最新时不摆灰按钮占位，只在离开顶部后给出「回到最新」", async () => {
    const rows = [commit(0), commit(1)];
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows,
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: rows[0], body: "", root: false, merge: false, selectedParent: "parent", files: [],
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    expect(screen.queryByRole("button", { name: "已在最新" })).toBeNull();
    expect(screen.queryByRole("button", { name: "回到最新" })).toBeNull();
    expect(screen.getByText("2 条提交")).toBeTruthy();
  });

  it("从其他视图切回历史保留滚动位置，读取条件变化才回到顶部", async () => {
    const rows = Array.from({ length: 20 }, (_, index) => commit(index));
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows,
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: rows[0], body: "", root: false, merge: false, selectedParent: "parent", files: [],
    });
    fileHistory.mockResolvedValue({ generation: 3, path: "notes.txt", offset: 0, pageSize: 100, hasMore: false, state: "no_file_history", commits: [] });
    const view = render(HistoryPanel, { props: { ...panelProps(), active: true } });
    await screen.findByRole("option", { name: /commit-0/ });
    const list = screen.getByRole("listbox", { name: "提交历史" });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 160 });
    const backToNewest = () => screen.getByRole<HTMLButtonElement>("button", { name: "回到最新" });
    expect(screen.queryByRole("button", { name: "回到最新" }), "已经在最新时不摆出动作").toBeNull();

    list.scrollTop = 320;
    await fireEvent.scroll(list);
    expect(backToNewest().disabled, "离开顶部后可以回到最新").toBe(false);
    expect(backToNewest().textContent?.trim()).toBe("回到最新");

    await view.rerender({ ...panelProps(), active: false });
    await view.rerender({ ...panelProps(), active: true });
    await waitFor(() => expect(historyPage).toHaveBeenCalledTimes(2));
    // 等实际状态，而不是等调用次数：读取队列把结果应用回容器需要一次渲染。
    await waitFor(() => expect(list.scrollTop, "切走再切回同一个浏览位置不回到顶部").toBe(320));
    expect(backToNewest().disabled, "回到浏览位置后按钮仍是可执行的「回到最新」").toBe(false);

    // generation 变了（暂存、外部写入、刷新）但浏览条件没变：这是同一批浏览，刷新不该把列表拉回顶部（R3）。
    const bumped = { ...opened, generation: 4, snapshot: { ...opened.snapshot, generation: 4 } };
    await view.rerender({ ...panelProps(), opened: bumped, active: true });
    await waitFor(() => expect(historyPage).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(list.scrollTop, "generation 变化（刷新）不回到顶部").toBe(320));

    list.scrollTop = 160;
    await fireEvent.scroll(list);
    await waitFor(() => expect(list.scrollTop).toBe(160));
    await view.rerender({ ...panelProps("notes.txt"), opened: bumped, active: true });
    await waitFor(() => expect(fileHistory).toHaveBeenCalledWith("/repo", "notes.txt", 0, 4, 1));
    await waitFor(() => expect(list.scrollTop, "换了读取条件回到顶部").toBe(0));
  });

  it("提交列表用 aria-activedescendant 指出键盘当前项，行带稳定 id", async () => {
    const rows = [commit(0), commit(1)];
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows,
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: rows[0], body: "", root: false, merge: false, selectedParent: "parent", files: [],
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    const list = screen.getByRole("listbox", { name: "提交历史" });
    const first = screen.getByRole("option", { name: /commit-0/ });
    const second = screen.getByRole("option", { name: /commit-1/ });
    expect(first.id).toBe("history-commit-" + rows[0].oid);
    expect(list.getAttribute("aria-activedescendant")).toBe(first.id);
    expect(document.getElementById(list.getAttribute("aria-activedescendant") as string)).toBe(first);

    await fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(list.getAttribute("aria-activedescendant")).toBe(second.id);
    expect(document.getElementById(second.id), "指向的元素真实存在").toBe(second);
  });

  it("搜索框向下和回车进入提交列表，第一条向上回到搜索框", async () => {
    const rows = [commit(0), commit(1)];
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows,
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: rows[0], body: "", root: false, merge: false, selectedParent: "parent", files: [],
    });
    render(HistoryPanel, { props: panelProps() });
    const search = await screen.findByRole("textbox", { name: "搜索说明或提交哈希" });
    const list = screen.getByRole("listbox", { name: "提交历史" });
    await screen.findByRole("option", { name: /commit-0/ });
    expect(screen.getByRole("option", { name: /commit-0/ }).getAttribute("aria-selected")).toBe("true");

    search.focus();
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /commit-1/ }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(list);

    await fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(screen.getByRole("option", { name: /commit-0/ }).getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(document.activeElement).toBe(search);
    expect(screen.getByRole("option", { name: /commit-0/ }).getAttribute("aria-selected")).toBe("true");

    await fireEvent.keyDown(search, { key: "Enter" });
    expect(document.activeElement).toBe(list);
    expect(screen.getByRole("option", { name: /commit-0/ }).getAttribute("aria-selected")).toBe("true");

    await fireEvent.input(search, { target: { value: "fix" } });
    expect(search).toHaveProperty("value", "fix");
    await fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveProperty("value", "");
  });

  it("追加失败时保留已加载提交并说明原因", async () => {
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
  });

  it("首页已有更早提交时，空的追加不会被当成结束", async () => {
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
  });

  it("PageDown/PageUp 按一屏移动提交选择，当前行保持可见", async () => {
    const rows = Array.from({ length: 20 }, (_, index) => commit(index));
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows,
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: rows[0], body: "", root: false, merge: false, selectedParent: "parent", files: [],
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    const list = screen.getByRole("listbox", { name: "提交历史" });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 160 });
    const selectedIndex = () =>
      [...list.querySelectorAll(".history-row")].findIndex((row) => row.getAttribute("aria-selected") === "true");

    await fireEvent.keyDown(list, { key: "PageDown" });
    expect(selectedIndex(), "一屏 160px 约三条，选择随翻页前进").toBe(3);
    expect(list.scrollTop, "当前行滚进视口").toBeGreaterThan(0);

    await fireEvent.keyDown(list, { key: "PageUp" });
    expect(selectedIndex()).toBe(0);
    expect(list.scrollTop).toBe(0);
  });

  it("单条与多条提交的菜单不同，多条显示两端之间的净文件清单", async () => {
    const first = commit(0);
    const second = commit(1);
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [first, second],
      scope: "current", branches: ["main"], head: "main",
    });
    compareFiles.mockResolvedValue({
      generation: 3,
      base: "parent1",
      head: first.oid,
      files: [
        { path: "a.txt", originalPath: null, status: "modified", additions: 1, deletions: 0 },
        { path: "c.txt", originalPath: null, status: "added", additions: 1, deletions: 0 },
      ],
    });
    const onNotice = vi.fn();
    const onSnapshot = vi.fn();
    render(HistoryPanel, { props: { ...panelProps(), onNotice, onSnapshot } });
    const row = await screen.findByRole("option", { name: /commit-0/ });
    await fireEvent.contextMenu(row);
    // 非 HEAD 单提交默认折叠模式：高频核心操作｜创建（一级独立分组）｜其余二级子菜单（「撤销最近提交」隐藏，复制收进「复制 ▸」）。
    expect(within(rootMenu()).getAllByRole("menuitem").map((item) => item.querySelector(".context-label")?.textContent)).toEqual([
      "检出此提交",
      "拣选到当前分支",
      "还原此提交…",
      "从此提交新建分支…",
      "复制",
    ]);
    expect(within(rootMenu()).queryByRole("menuitem", { name: "创建" })).toBeNull();
    expect(rootMenu().querySelectorAll('[role="separator"]')).toHaveLength(2);
    expect(screen.queryByRole("menuitem", { name: "撤销最近提交并保留改动" })).toBeNull();
    // 复制类菜单项：菜单随点击收起，成功要说明复制了什么。
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await pickMenuItem(rootMenu(), "复制", "提交说明");
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(first.summary));
    expect(onNotice).toHaveBeenCalledWith("已复制提交说明");
    await fireEvent.contextMenu(row);
    await fireEvent.click(screen.getByRole("menuitem", { name: "检出此提交" }));
    expect(await screen.findByText(/游离 HEAD/)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(checkoutCommit).not.toHaveBeenCalled();
    cherryPickCommits.mockResolvedValue({
      generation: 5,
      conflicted: false,
      skipped: [],
      note: "已按从旧到新拣选到当前分支。没有推送。",
      snapshot: opened.snapshot,
    });
    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }), { shiftKey: true });
    expect(await screen.findByText("已选择 2 个提交 · 最终结果")).toBeTruthy();
    // 最终结果：最早所选的第一父提交 → 最新所选，一次读出净文件清单，不逐个读提交详情。
    await waitFor(() => expect(compareFiles).toHaveBeenCalledWith("/repo", "parent1", first.oid, 3, 1));
    const union = await screen.findByRole("listbox", { name: "提交中的文件列表" });
    expect(await within(union).findByText("a.txt")).toBeTruthy();
    expect(within(union).getByText("c.txt")).toBeTruthy();
    // 中间改了又改回的文件（b.txt）不在净结果里。
    expect(within(union).queryByText("b.txt")).toBeNull();
    expect(commitDetail).not.toHaveBeenCalledWith("/repo", second.oid, null, 3, 1);
    await fireEvent.contextMenu(screen.getByRole("option", { name: /commit-1/ }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(["拣选这些提交", "还原这些提交…", "复制提交哈希"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "拣选这些提交" }));
    await waitFor(() => expect(cherryPickCommits).toHaveBeenCalledWith("/repo", [first.oid, second.oid], 3, 1));
    expect(onNotice).toHaveBeenCalledWith("已按从旧到新拣选到当前分支。没有推送。");
    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }), { ctrlKey: true });
    expect(screen.queryByText("已选择 2 个提交 · 最终结果")).toBeNull();
  });

  it("多选只读一份净差异：连续提交不加提示，不连续时写明中间提交也计入；差异是单一视图", async () => {
    const rows = chain(4);
    historyPage.mockResolvedValue({ generation: 3, commits: rows, offset: 0, pageSize: 100, hasMore: false, state: "ok" });
    compareFiles.mockResolvedValue({
      generation: 3, base: null, head: rows[0].oid,
      files: [{ path: "src/a.txt", originalPath: null, status: "modified", additions: 2, deletions: 1 }],
    });
    compareFileDiff.mockResolvedValue({ ...diff, path: "src/a.txt" });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    await fireEvent.click(screen.getByRole("option", { name: /commit-2/ }), { shiftKey: true });
    expect(await screen.findByText("已选择 3 个提交 · 最终结果")).toBeTruthy();
    await waitFor(() => expect(compareFiles).toHaveBeenCalledWith("/repo", rows[3].oid, rows[0].oid, 3, 1));
    await waitFor(() => expect(compareFileDiff).toHaveBeenCalledWith("/repo", rows[3].oid, rows[0].oid, "src/a.txt", 3, 1, 0, 0));
    expect(screen.getByText("所选提交合在一起后的最终变化。")).toBeTruthy();
    expect(screen.queryByText(/所选提交不连续/)).toBeNull();
    // 只有一份差异视图，带自己的工具条，没有按提交堆叠的块。
    await waitFor(() => expect(document.querySelectorAll(".commit-diff .diff-toolbar")).toHaveLength(1));
    expect(document.querySelector(".union-block")).toBeNull();
    expect(document.querySelector(".oid-chip")?.textContent).toContain(`${shortOid(rows[3].oid)}..${shortOid(rows[0].oid)}`);

    // 跳着选：中间没选的提交也会计入，界面要说清楚。
    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }), { ctrlKey: true });
    expect(await screen.findByText("已选择 2 个提交 · 最终结果")).toBeTruthy();
    expect(screen.getByText(/所选提交不连续/)).toBeTruthy();
  });

  it("多选：提交清单点一行只看那个提交，退出多选回到最新的一个", async () => {
    const commits = Array.from({ length: 4 }, (_, index) => commit(index));
    historyPage.mockResolvedValue({ generation: 3, commits, offset: 0, pageSize: 100, hasMore: false, state: "ok" });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    await fireEvent.click(screen.getByRole("option", { name: /commit-2/ }), { shiftKey: true });
    expect(await screen.findByText("已选择 3 个提交 · 最终结果")).toBeTruthy();
    const chosen = screen.getByRole("list", { name: "已选择的提交" });
    expect(within(chosen).getAllByRole("button").map((button) => button.textContent)).toEqual(
      commits.slice(0, 3).map((item) => expect.stringContaining(item.summary)),
    );
    await fireEvent.click(within(chosen).getByRole("button", { name: /commit-1/ }));
    expect(screen.queryByText("已选择 3 个提交 · 最终结果")).toBeNull();
    expect(screen.getByRole("option", { name: /commit-1/ }).getAttribute("aria-selected")).toBe("true");

    await fireEvent.click(screen.getByRole("option", { name: /commit-3/ }), { shiftKey: true });
    expect(await screen.findByText("已选择 3 个提交 · 最终结果")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: /退出多选/ }));
    expect(screen.queryByText("已选择 3 个提交 · 最终结果")).toBeNull();
    expect(screen.getByRole("option", { name: /commit-1/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("多选切换文件后立刻读取新文件的净差异，旧文件迟到的结果不落地", async () => {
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
    await tick();
    expect(screen.queryByText("obsolete selection")).toBeNull();
    pending[1].resolve({ ...diff, path: "b.txt", lines: [{ ...diff.lines[0], text: "+fresh b" }] });
    expect(await screen.findByText("fresh b")).toBeTruthy();
    view.unmount();
  });

  it("多选标题合计取净文件清单：二进制与没有统计的文件说明未计入，滚动不改变合计", async () => {
    const rows = chain(3);
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows,
      scope: "current", branches: ["main"], head: "main",
    });
    compareFiles.mockResolvedValue({
      generation: 3, base: rows[2].parents[0], head: rows[0].oid,
      files: [
        { path: "src/a.txt", originalPath: null, status: "modified", additions: 5, deletions: 3 },
        { path: "b.txt", originalPath: null, status: "added", additions: 1, deletions: 0 },
        { path: "logo.png", originalPath: null, status: "modified", binary: true },
        { path: "missing.txt", originalPath: null, status: "modified", additions: null, deletions: null },
      ],
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    await fireEvent.click(screen.getByRole("option", { name: /commit-2/ }), { shiftKey: true });
    const total = () => document.querySelector<HTMLElement>(".commit-files-head .commit-line-total");
    await waitFor(() => expect(total()).toBeTruthy());
    expect(total()!.textContent?.replace(/\s+/g, "")).toBe("+6−3");
    expect(total()!.getAttribute("aria-label")).toBe(
      "所选提交合起来新增 6 行，删除 3 行；另有 2 个文件未计入合计（二进制或没有行数统计）",
    );
    const files = await screen.findByRole("listbox", { name: "提交中的文件列表" });
    Object.defineProperty(files, "clientHeight", { configurable: true, value: 30 });
    files.scrollTop = 900;
    await fireEvent.scroll(files);
    expect(document.querySelectorAll(".history-union-files .file-row").length).toBe(0);
    expect(total()!.textContent?.replace(/\s+/g, "")).toBe("+6−3");
  });

  it("净文件清单读取中显示计算状态，失败时不冒充没有文件变化，并可原地重读", async () => {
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
  });

  it("最早所选是首个提交时按空树比较；切走期间不读取，回来再读", async () => {
    const rows = chain(2);
    rows[1] = { ...rows[1], parents: [] };
    historyPage.mockResolvedValue({ generation: 3, commits: rows, offset: 0, pageSize: 100, hasMore: false, state: "ok" });
    compareFiles.mockResolvedValue({
      generation: 3, base: null, head: rows[0].oid,
      files: [{ path: "root.txt", originalPath: null, status: "added", additions: 1, deletions: 0 }],
    });
    const view = render(HistoryPanel, { props: { ...panelProps(), active: false } });
    await tick();
    expect(compareFiles).not.toHaveBeenCalled();
    await view.rerender({ ...panelProps(), active: true });
    await screen.findByRole("option", { name: /commit-0/ });
    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }), { shiftKey: true });
    await waitFor(() => expect(compareFiles).toHaveBeenCalledWith("/repo", null, rows[0].oid, 3, 1));
    await waitFor(() => expect(compareFileDiff).toHaveBeenCalledWith("/repo", "", rows[0].oid, "root.txt", 3, 1, 0, 0));
    expect(document.querySelector(".oid-chip")?.textContent).toContain("空树");
  });

  it("变更文件栏和差异之间的分隔条可以拖动或用方向键调整，宽度记在本机", async () => {
    globalThis.localStorage?.removeItem("twiglane.commitFilesWidth");
    commitDetail.mockResolvedValue({
      generation: 3, commit: commit(0), body: "", root: false, merge: false, selectedParent: "parent0",
      files: [{ path: "a.txt", originalPath: null, status: "modified" }],
    });
    historyPage.mockResolvedValue({ generation: 3, commits: [commit(0)], offset: 0, pageSize: 100, hasMore: false, state: "ok" });
    render(HistoryPanel, { props: panelProps() });
    const handle = await screen.findByRole("separator", { name: "调整变更文件栏宽度" });
    const split = () => document.querySelector<HTMLElement>(".commit-split")!;
    expect(split().style.getPropertyValue("--commit-files")).toBe("248px");
    await fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(split().style.getPropertyValue("--commit-files")).toBe("264px");
    expect(globalThis.localStorage?.getItem("twiglane.commitFilesWidth")).toBe("264");
    await fireEvent.pointerDown(handle, { clientX: 300, pointerId: 1 });
    await fireEvent.pointerMove(handle, { clientX: 200, pointerId: 1 });
    await fireEvent.pointerUp(handle, { clientX: 200, pointerId: 1 });
    expect(split().style.getPropertyValue("--commit-files")).toBe("164px");
    expect(globalThis.localStorage?.getItem("twiglane.commitFilesWidth")).toBe("164");
    globalThis.localStorage?.removeItem("twiglane.commitFilesWidth");
  });

  it("提交中的文件行只有历史、复制路径和文件管理器", async () => {
    const only = commit(0);
    const onFailure = vi.fn();
    const onSnapshot = vi.fn();
    const onFilePath = vi.fn();
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: only,
      body: "",
      root: false,
      merge: false,
      selectedParent: only.parents[0],
      files: [{ path: "notes.txt", originalPath: null, status: "added", additions: 1, deletions: 0 }],
    });
    revealPath.mockRejectedValue({ code: "open_failed", message: "无法打开文件管理器。" });
    render(HistoryPanel, { props: { ...panelProps(), onFailure, onSnapshot, onFilePath } });
    await waitFor(() => expect(document.querySelector(".history-files .file-row")).toBeTruthy());
    const fileRow = document.querySelector<HTMLElement>(".history-files .file-row")!;
    const revealLabel = revealInSystemLabel(false);
    await fireEvent.contextMenu(fileRow);
    expect(screen.getAllByRole("menuitem").map((item) => item.querySelector(".context-label")?.textContent)).toEqual([
      "查看文件历史",
      revealLabel,
      "复制",
    ]);
    expect(screen.queryByRole("menuitem", { name: /拣选/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /检出/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /哈希/ })).toBeNull();
    await fireEvent.click(screen.getByRole("menuitem", { name: "查看文件历史" }));
    expect(onFilePath).toHaveBeenCalledWith("notes.txt");
    await fireEvent.contextMenu(fileRow);
    await fireEvent.click(screen.getByRole("menuitem", { name: revealLabel }));
    await waitFor(() => expect(revealPath).toHaveBeenCalledWith("/repo", "notes.txt"));
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "open_failed" }));
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(checkoutCommit).not.toHaveBeenCalled();
    expect(cherryPickCommits).not.toHaveBeenCalled();
  });

  it("单提交标题合计只统计文本文件，并说明未计入的文件", async () => {
    const only = commit(0);
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only],
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: only, body: "", root: false, merge: false, selectedParent: only.parents[0],
      files: [
        { path: "a.txt", originalPath: null, status: "modified", additions: 3, deletions: 1 },
        { path: "b.txt", originalPath: null, status: "added", additions: 2, deletions: 0 },
        { path: "logo.png", originalPath: null, status: "modified", binary: true, additions: null, deletions: null },
        { path: "missing.txt", originalPath: null, status: "modified", additions: null, deletions: null },
      ],
    });
    render(HistoryPanel, { props: panelProps() });
    await waitFor(() => expect(document.querySelector(".commit-files-head .commit-line-total")).toBeTruthy());
    const total = document.querySelector<HTMLElement>(".commit-files-head .commit-line-total")!;
    expect(total.textContent?.replace(/\s+/g, "")).toBe("+5−1");
    expect(total.getAttribute("aria-label")).toBe("这次提交新增 5 行，删除 1 行；另有 2 个文件未计入合计（二进制或没有行数统计）");
  });

  it("单提交全部文件都不可统计时不显示合计", async () => {
    const only = commit(0);
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only],
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: only, body: "", root: false, merge: false, selectedParent: only.parents[0],
      files: [
        { path: "logo.png", originalPath: null, status: "modified", binary: true },
        { path: "size.txt", originalPath: null, status: "modified", additions: null, deletions: null },
      ],
    });
    render(HistoryPanel, { props: panelProps() });
    await waitFor(() => expect(document.querySelector(".commit-head")).toBeTruthy());
    expect(document.querySelector(".commit-line-total"), "全部不可统计时不留 +0 −0").toBeNull();
  });

  it("切换仓库时不拿旧选择向新仓库查询提交", async () => {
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
  });

  it("首次读取历史时只显示加载状态，不先报未选择或空历史", async () => {
    let finish: (value: unknown) => void = () => {};
    historyPage.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    render(HistoryPanel, { props: panelProps() });
    expect(await screen.findByText("正在读取历史")).toBeTruthy();
    expect(screen.queryByText("未选择提交")).toBeNull();
    expect(screen.queryByText("这一页没有提交。")).toBeNull();
    expect(screen.queryByText("历史没有读取成功。")).toBeNull();

    finish({ generation: 3, commits: [commit(0)], offset: 0, pageSize: 100, hasMore: false, state: "ok" });
    expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("正在读取历史")).toBeNull());
  });

  it("重新读取时保留旧提交并安静上报进行中，不在面板里插横条，完成后换成新结果", async () => {
    const first = commit(0);
    historyPage.mockResolvedValueOnce({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [first],
      scope: "current", branches: ["main"], head: "main",
    });
    let finish: (value: unknown) => void = () => {};
    const onActivity = vi.fn();
    const view = render(HistoryPanel, { props: { ...panelProps(), onActivity } });
    expect(await screen.findByRole("option", { name: /commit-0/ })).toBeTruthy();
    // 首次读取有自己的空状态，不算后台活动。
    await waitFor(() => expect(onActivity).toHaveBeenLastCalledWith(false));
    const infobars = () => document.querySelectorAll(".history-view .infobar").length;
    const before = infobars();

    historyPage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const bumped = { ...opened, generation: 4, snapshot: { ...opened.snapshot, generation: 4 } };
    await view.rerender({ ...panelProps(), onActivity, opened: bumped });
    await waitFor(() => expect(onActivity).toHaveBeenLastCalledWith(true));
    // 刷新不在列表上方插横条，列表和详情不会被上下挤动。
    expect(infobars()).toBe(before);
    expect(screen.queryByText(/正在重新读取历史/)).toBeNull();
    expect(screen.getByRole("option", { name: /commit-0/ }), "旧提交在等待期间仍可读").toBeTruthy();

    finish({ generation: 4, commits: [commit(1)], offset: 0, pageSize: 100, hasMore: false, state: "ok" });
    expect(await screen.findByRole("option", { name: /commit-1/ })).toBeTruthy();
    await waitFor(() => expect(onActivity).toHaveBeenLastCalledWith(false));
  });

  it("重新读取失败保留旧提交并说明原因，重新读取可恢复", async () => {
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
  });

  it("详情读取失败不冒充未选择，并可原地重试", async () => {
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
  });

  it("首次读取失败与空结果区分，并提供重试", async () => {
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
  });

  it("无效或反向日期关联到日期组且零请求，修正或清除后恢复", async () => {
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
  });

  it("文件历史沿用同一日期拦截和单侧清除语义", async () => {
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
  });
});

describe("临时保存", () => {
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

  beforeEach(() => {
    stashState.mockReset();
    saveStash.mockReset();
    applyStash.mockReset();
    deleteStash.mockReset();
    stashState.mockResolvedValue(preview);
  });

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

  it("保存前声明跟踪、未跟踪和忽略范围", async () => {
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
  });

  it("几千个文件时只给数量，清单收起；展开后可筛选并说明只列出了一部分", async () => {
    const trackedPaths = Array.from({ length: 200 }, (_, index) => `src/generated/module-${index}.ts`);
    stashState.mockResolvedValue({
      ...preview,
      preview: {
        ...preview.preview,
        trackedCount: 3200,
        untrackedCount: 0,
        ignoredCount: 0,
        trackedPaths,
        untrackedPaths: [],
        ignoredPaths: [],
        summary: "将保存已跟踪的暂存和未暂存改动 3200 个。",
      },
    });
    renderStash();
    const toggle = await screen.findByRole("button", { name: /查看文件清单/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(/将保存已跟踪的暂存和未暂存改动 3200 个/)).toBeTruthy();
    expect(document.querySelectorAll(".stash-file")).toHaveLength(0);
    expect(screen.getByRole("button", { name: /临时保存 3200 个文件/ })).toBeTruthy();

    await fireEvent.click(toggle);
    expect(document.querySelectorAll(".stash-file")).toHaveLength(200);
    expect(screen.getByText(/共 3200 个，只列出前 200 个/)).toBeTruthy();
    await fireEvent.input(screen.getByLabelText("筛选保存范围里的文件"), { target: { value: "module-19" } });
    expect([...document.querySelectorAll(".stash-file")].map((row) => row.getAttribute("title"))).toEqual([
      "src/generated/module-19.ts",
      "src/generated/module-190.ts",
      "src/generated/module-191.ts",
      "src/generated/module-192.ts",
      "src/generated/module-193.ts",
      "src/generated/module-194.ts",
      "src/generated/module-195.ts",
      "src/generated/module-196.ts",
      "src/generated/module-197.ts",
      "src/generated/module-198.ts",
      "src/generated/module-199.ts",
    ]);
  });

  it("取消删除不会调用接口，确认后按标识删除", async () => {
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
  });

  it("冲突只提供改动入口，不提供中止合并", async () => {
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
  });
});

describe("临时保存 modal", () => {
  const preview: StashState = {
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

  beforeEach(() => {
    stashState.mockReset();
    deleteStash.mockReset();
    stashState.mockResolvedValue(preview);
  });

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

  it("以单一任务 modal 打开，删除确认列出受影响记录且取消不写入", async () => {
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
  });

  it("关闭按钮让出任务 modal 槽位", async () => {
    const { onClose } = renderModal();
    await screen.findByRole("dialog");
    await fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("提交详情的上一个、下一个文件（R20）", () => {
  const files = ["a.ts", "b.ts", "c.ts"].map((path) => ({ path, originalPath: null, status: "modified" }));

  beforeEach(() => {
    const only = commit(0);
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
    commitDetail.mockResolvedValue({ generation: 3, commit: only, body: "", root: false, merge: false, selectedParent: only.parents[0], files });
    commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string, path: string) => ({ ...diff, path }));
  });

  const selectedFile = () => document.querySelector('.history-files .file-row[aria-selected="true"] .fn')?.textContent;

  it("切换提交等待新详情时不把旧文件列表重新发给后端", async () => {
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
    await tick();
    expect(commitFileDiff).not.toHaveBeenCalled();
    finish({ generation: 3, commit: second, body: "", root: false, merge: false, selectedParent: second.parents[0], files: [{ path: "other.ts", originalPath: null, status: "modified" }] });
    await waitFor(() => expect(commitFileDiff.mock.calls.at(-1)?.[3]).toBe("other.ts"));
    expect(commitFileDiff.mock.calls.at(-1)?.[1]).toBe(second.oid);
  });

  it("差异工具栏切换变更文件，列表同步，首尾不可用并说明原因", async () => {
    render(HistoryPanel, { props: panelProps() });
    const next = (await screen.findByRole("button", { name: "下一个文件" })) as HTMLButtonElement;
    const prev = screen.getByRole("button", { name: "上一个文件" }) as HTMLButtonElement;
    await waitFor(() => expect(selectedFile()).toBe("a.ts"));
    expect(prev.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(prev.getAttribute("aria-describedby") ?? "")?.textContent).toBe("已经是第一个文件");

    await fireEvent.click(next);
    await waitFor(() => expect(selectedFile()).toBe("b.ts"));
    await waitFor(() => expect(commitFileDiff.mock.calls.at(-1)?.[3]).toBe("b.ts"));
    await fireEvent.click(next);
    await waitFor(() => expect(next.getAttribute("aria-disabled")).toBe("true"));
    expect(document.getElementById(next.getAttribute("aria-describedby") ?? "")?.textContent).toBe("已经是最后一个文件");
    await fireEvent.click(prev);
    await waitFor(() => expect(selectedFile()).toBe("b.ts"));
  });

  it("进入全部文件模式时列表高亮当前行，切回单文件接着看同一个文件", async () => {
    render(HistoryPanel, { props: panelProps() });
    await waitFor(() => expect(selectedFile()).toBe("a.ts"));
    await fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    await waitFor(() => expect(selectedFile()).toBe("b.ts"));
    await fireEvent.click(screen.getByRole("button", { name: /全部文件/ }));
    await waitFor(() => expect(document.querySelector(".multi-file.focused")?.getAttribute("data-path")).toBe("b.ts"));
    expect(selectedFile()).toBe("b.ts");
    await fireEvent.click(document.querySelector<HTMLElement>(".commit-facts [aria-label='下一个文件']")!);
    await waitFor(() => expect(selectedFile()).toBe("c.ts"));
    await fireEvent.click(screen.getByRole("button", { name: /单文件/ }));
    await waitFor(() => expect(commitFileDiff.mock.calls.at(-1)?.[3]).toBe("c.ts"));
    expect(selectedFile()).toBe("c.ts");
  });

  it("全部文件模式下滚动时 multiFocus 跟随，列表高亮移动且不反过来滚动视图", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    render(HistoryPanel, { props: panelProps() });
    await waitFor(() => expect(selectedFile()).toBe("a.ts"));
    await fireEvent.click(screen.getByRole("button", { name: /全部文件/ }));
    const host = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(".history-multi-scroll");
      expect(element?.querySelector('[data-path="b.ts"]')).toBeTruthy();
      return element!;
    });
    await tick();
    const blocks = [...host.querySelectorAll<HTMLElement>("[data-path]")];
    const rectTop = (top: number) => ({ top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) });
    let tops = [-500, -10, 400];
    host.getBoundingClientRect = () => rectTop(0);
    blocks.forEach((block, index) => (block.getBoundingClientRect = () => rectTop(tops[index])));

    // 程序定位的滚动不跟踪：用户没动过时不改焦点。
    await fireEvent.scroll(host);
    expect(selectedFile()).toBe("a.ts");

    scrollIntoView.mockClear();
    await fireEvent.wheel(host);
    await fireEvent.scroll(host);
    await waitFor(() => expect(selectedFile()).toBe("b.ts"));
    await tick();
    await new Promise((resolve) => queueMicrotask(() => resolve(null)));
    expect(scrollIntoView, "滚动上报的焦点不再定位").not.toHaveBeenCalled();

    tops = [-900, -500, -20];
    await fireEvent.scroll(host);
    await waitFor(() => expect(selectedFile()).toBe("c.ts"));
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("从单文件进入全部文件后，折叠不被定位逻辑抢回，下一个文件仍能定位并展开", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    // 「更多」菜单获得焦点时也会调用 scrollIntoView，这里只数文件块的定位。
    const locates = () => (scrollIntoView.mock.contexts as HTMLElement[]).filter((node) => node.dataset.path);
    const flush = async () => {
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await tick();
    };
    const expanded = () => document.querySelectorAll('.history-multi .multi-file-toggle[aria-expanded="true"]').length;
    try {
      render(HistoryPanel, { props: panelProps() });
      await waitFor(() => expect(selectedFile()).toBe("a.ts"));
      await fireEvent.click(screen.getByRole("button", { name: /全部文件/ }));
      await waitFor(() => expect(expanded()).toBe(3));
      await waitFor(() => expect(locates()).toHaveLength(1));
      const located = () => locates().at(-1)?.dataset.path;
      expect(located(), "进入时定位到当前文件").toBe("a.ts");

      // 全部收起：焦点文件也收得起来。
      await useDiffTool("全部收起");
      await flush();
      expect(expanded()).toBe(0);
      expect(locates()).toHaveLength(1);

      await useDiffTool("展开全部");
      await flush();
      expect(expanded()).toBe(3);

      // 单独折叠焦点文件和其它文件都不改滚动位置。
      const host = document.querySelector<HTMLElement>(".history-multi-scroll")!;
      host.scrollTop = 1063;
      await fireEvent.click(screen.getByRole("button", { name: "收起 a.ts" }));
      await flush();
      await fireEvent.click(screen.getByRole("button", { name: "收起 c.ts" }));
      await flush();
      expect(expanded()).toBe(1);
      expect(host.scrollTop).toBe(1063);
      expect(locates()).toHaveLength(1);

      // 换目标才再定位：下一个文件展开并滚到 b.ts，再下一个展开已收起的 c.ts。
      const next = within(document.querySelector<HTMLElement>(".commit-facts")!).getByRole("button", { name: "下一个文件" });
      await fireEvent.click(next);
      await flush();
      expect(locates()).toHaveLength(2);
      expect(located()).toBe("b.ts");
      await fireEvent.click(next);
      await flush();
      expect(locates()).toHaveLength(3);
      expect(located()).toBe("c.ts");
      expect(screen.getByRole("button", { name: "收起 c.ts" }).getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByRole("button", { name: "展开 a.ts" })).toBeTruthy();
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("把状态上报给外壳，全部文件模式也能切换并定位文件块", async () => {
    const onFileNav = vi.fn();
    render(HistoryPanel, { props: { ...panelProps(), onFileNav } });
    await screen.findByRole("button", { name: "下一个文件" });
    await waitFor(() => expect(onFileNav.mock.calls.at(-1)?.[0]).toMatchObject({ index: 0, total: 3, prevReason: "已经是第一个文件", nextReason: null }));

    await fireEvent.click(screen.getByRole("button", { name: /全部文件/ }));
    await waitFor(() => expect(document.querySelector(".history-multi")).toBeTruthy());
    const nav = within(document.querySelector<HTMLElement>(".commit-facts")!);
    await fireEvent.click(nav.getByRole("button", { name: "下一个文件" }));
    await waitFor(() => expect(document.querySelector(".multi-file.focused")?.getAttribute("data-path")).toBe("b.ts"));
    expect(selectedFile()).toBe("b.ts");
    onFileNav.mock.calls.at(-1)?.[0].onNext();
    await waitFor(() => expect(document.querySelector(".multi-file.focused")?.getAttribute("data-path")).toBe("c.ts"));
    expect(nav.getByRole("button", { name: "下一个文件" }).getAttribute("aria-disabled")).toBe("true");
  });
});

describe("历史分栏", () => {
  it("搜索、提交列表和分页在左栏，详情、变更文件和差异在主内容，差异模式在详情头部", async () => {
    const only = commit(0);
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: only,
      body: "",
      root: false,
      merge: false,
      selectedParent: only.parents[0],
      files: [{ path: "notes.txt", originalPath: null, status: "added", additions: 2, deletions: 0 }],
    });
    commitFileDiff.mockResolvedValue(diff);
    render(HistoryPanel, { props: panelProps() });
    await waitFor(() => expect(document.querySelector(".commit-head")).toBeTruthy());
    const pane = document.querySelector<HTMLElement>(".history-layout > .pane")!;
    const detail = document.querySelector<HTMLElement>(".history-layout > .history-detail")!;
    expect(within(pane).getByRole("textbox", { name: "搜索说明或提交哈希" })).toBeTruthy();
    expect(within(pane).getByRole("listbox", { name: "提交历史" })).toBeTruthy();
    expect(within(pane).getByText(/1 条提交/)).toBeTruthy();
    expect(pane.contains(document.querySelector(".commit-head")), "详情不进左栏").toBe(false);
    expect(within(detail).getByRole("group", { name: "历史差异模式" })).toBeTruthy();
    expect(detail.querySelector(".commit-files")).toBeTruthy();
    expect(detail.querySelector(".commit-diff")).toBeTruthy();
    const toggle = within(detail).getByRole("button", { name: "收起变更文件" });
    await fireEvent.click(toggle);
    expect(detail.querySelector(".commit-files.collapsed")).toBeTruthy();
    expect(within(detail).getByRole("button", { name: "展开变更文件" }).getAttribute("aria-expanded")).toBe("false");
    const byline = detail.querySelector<HTMLElement>(".commit-byline")!;
    expect(byline.querySelector(".commit-parents"), "父提交并入作者行，详情头不再堆成一列").toBeTruthy();
    expect(byline.querySelector(".hr-dot"), "折行时不留孤立的分隔点").toBeNull();
    const fileRow = detail.querySelector<HTMLElement>(".history-files .file-row");
    expect(fileRow).toBeTruthy();
    expect(fileRow?.textContent).toContain("+2");
    expect(fileRow?.textContent).toContain("−0");
    expect(within(detail).getByRole("button", { name: "目录" }).getAttribute("aria-pressed")).toBe("false");
    await fireEvent.contextMenu(fileRow!);
    expect(screen.queryByRole("menuitem", { name: "加入 .gitignore" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "加入 .git/info/exclude" })).toBeNull();
  });

  it("提交差异可以查看完整文件：切换交给外壳，开启后按整份文件重新读取", async () => {
    const only = commit(0);
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: only,
      body: "",
      root: false,
      merge: false,
      selectedParent: only.parents[0],
      files: [{ path: "notes.txt", originalPath: null, status: "modified", additions: 2, deletions: 0 }],
    });
    commitFileDiff.mockResolvedValue(diff);
    const onFullFile = vi.fn();
    const view = render(HistoryPanel, { props: { ...panelProps(), fullFile: false, onFullFile } });
    await waitFor(() => expect(commitFileDiff).toHaveBeenCalled());
    expect(commitFileDiff.mock.calls.at(-1)?.length, "默认读取不追加上下文参数").toBe(8);
    // 完整文件开关常驻「更多差异工具」：菜单项与主行的恢复提示共用同一个切换。
    const more = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(".diff-toolbar .diff-more-btn");
      if (button) return button;
      throw new Error("没有差异工具入口");
    });
    await fireEvent.click(more);
    await fireEvent.click(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /查看完整文件/ }));
    expect(onFullFile).toHaveBeenCalledWith(true);
    commitFileDiff.mockClear();
    await view.rerender({ ...panelProps(), fullFile: true, onFullFile });
    await waitFor(() => expect(commitFileDiff).toHaveBeenCalled());
    expect(commitFileDiff.mock.calls.at(-1)?.[8]).toBe(1_000_000);
  });

  describe("说明按实际溢出决定展开入口", () => {
    let overflow = { scrollWidth: 300, clientWidth: 300 };
    let observed: (() => void)[] = [];

    beforeEach(() => {
      overflow = { scrollWidth: 300, clientWidth: 300 };
      observed = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private callback: () => void) {
            observed.push(callback);
          }
          observe() {}
          disconnect() {
            observed = observed.filter((callback) => callback !== this.callback);
          }
        },
      );
      for (const key of ["scrollWidth", "clientWidth"] as const) {
        vi.spyOn(HTMLElement.prototype, key, "get").mockImplementation(function (this: HTMLElement) {
          if (key === "scrollWidth") return this.matches(".commit-body") ? overflow.scrollWidth : 0;
          return this.matches(".commit-body-row") ? overflow.clientWidth : 0;
        });
      }
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    async function renderBody(body: string) {
      const only = { ...commit(0), summary: "概要" };
      historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
      commitDetail.mockResolvedValue({ generation: 3, commit: only, body, root: false, merge: false, selectedParent: only.parents[0], files: [] });
      render(HistoryPanel, { props: panelProps() });
      await waitFor(() => expect(document.querySelector(".commit-body")).toBeTruthy());
    }

    const entry = () => screen.queryByRole("button", { name: "展开完整说明" });
    const resize = async (scrollWidth: number, clientWidth: number) => {
      overflow = { scrollWidth, clientWidth };
      for (const callback of observed) callback();
      await tick();
    };

    it("两行说明连成一行放得下时不给入口，内容都在可见文本里", async () => {
      await renderBody("概要\n\n第一行\n第二行");
      expect(document.querySelector(".commit-body.clamped")?.textContent).toContain("第二行");
      expect(entry()).toBeNull();
    });

    it("折叠预览去掉列表符号、用分隔点连接，展开后保留原文排版", async () => {
      overflow = { scrollWidth: 500, clientWidth: 300 };
      await renderBody("概要\n\n这次重新组织了主界面：\n- 顶栏集中同步操作\n* 改动列表分组\n1. 提交区记住草稿");
      const clamped = document.querySelector(".commit-body.clamped");
      expect(clamped?.textContent).toBe("这次重新组织了主界面： 顶栏集中同步操作 · 改动列表分组 · 提交区记住草稿");
      expect(clamped?.getAttribute("title")).toContain("- 顶栏集中同步操作");
      await fireEvent.click(entry()!);
      expect(document.querySelector(".commit-body")?.textContent).toBe("这次重新组织了主界面：\n- 顶栏集中同步操作\n* 改动列表分组\n1. 提交区记住草稿");
    });

    it("两行说明放不下时给入口", async () => {
      overflow = { scrollWidth: 500, clientWidth: 300 };
      await renderBody("概要\n\n第一行\n第二行");
      expect(entry()).toBeTruthy();
    });

    it("单行说明在窄宽下被截断也给入口，宽窄切换时重算", async () => {
      await renderBody("概要\n\n一行比较长的说明");
      expect(entry()).toBeNull();
      await resize(500, 200);
      expect(entry(), "变窄后截断").toBeTruthy();
      await resize(500, 700);
      expect(entry(), "变宽后放得下，入口按钮占过的宽度不算").toBeNull();
    });

    it("展开后能收起，展开期间不重新测量，收起后按当前宽度重算", async () => {
      overflow = { scrollWidth: 500, clientWidth: 300 };
      await renderBody("概要\n\n一行比较长的说明");
      await fireEvent.click(entry()!);
      expect(document.querySelector(".commit-body.clamped")).toBeNull();
      const collapse = screen.getByRole("button", { name: "收起说明" });
      overflow = { scrollWidth: 300, clientWidth: 300 };
      await fireEvent.click(collapse);
      await tick();
      expect(document.querySelector(".commit-body.clamped")).toBeTruthy();
      expect(entry(), "现在放得下，不留入口").toBeNull();
    });
  });

  it("长说明默认折叠", async () => {
    const only = {
      oid: "c".repeat(40), summary: "概要", authorName: "A", authorEmail: "a@e.com", authoredAt: 1, parents: ["d".repeat(40)], labels: [],
    };
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: only,
      body: "概要\n\n第一行\n第二行\n第三行",
      root: false,
      merge: false,
      selectedParent: only.parents[0],
      files: [],
    });
    render(HistoryPanel, { props: panelProps() });
    await waitFor(() => expect(document.querySelector(".commit-body.clamped")).toBeTruthy());
  });
});

describe("只读差异", () => {
  it("历史差异不提供暂存，并可以进入文件历史", async () => {
    const selection: FileSelection = { path: "notes.txt", side: "unstaged" };
    const readOnlyDiff: DiffResponse = {
      ...diff,
      hunks: [{ index: 0, header: "@@ -1 +1 @@", complete: true, stageable: true, startLine: 0, lineCount: 1 }],
    };
    let openedPath = "";
    render(DiffView, {
      props: {
        selection,
        diff: readOnlyDiff,
        error: null,
        loading: false,
        disabled: false,
        readOnly: true,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onFileHistory: (path: string) => {
          openedPath = path;
        },
      },
    });
    expect(screen.queryByRole("button", { name: "暂存此块" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /此文件历史/ }));
    expect(openedPath).toBe("notes.txt");
  });

  it("提交详情不再挂「只读」标签，复制完整标识有可读反馈", async () => {
    const only = commit(0);
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only],
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: only, body: "", root: false, merge: false, selectedParent: only.parents[0],
      files: [{ path: "notes.txt", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    });
    commitFileDiff.mockResolvedValue(diff);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(HistoryPanel, { props: panelProps() });
    await waitFor(() => expect(document.querySelector(".commit-head")).toBeTruthy());

    // 历史提交本来就不可改，标签只是重复事实。
    expect(document.querySelector(".commit-byline .read-only-chip")).toBeNull();

    const live = document.querySelector<HTMLElement>(".commit-facts [aria-live]")!;
    expect(live.textContent, "还没复制时不播报").toBe("");
    await fireEvent.click(screen.getByRole("button", { name: "复制完整提交标识" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(only.oid));
    expect(live.textContent).toBe("已复制提交 " + shortOid(only.oid));
  });

  it("不显示 Git 文件头，块标题换成行号与所在函数，按块暂存仍对准原始块", async () => {
    const selection: FileSelection = { path: "notes.txt", side: "unstaged" };
    const withHeaders: DiffResponse = {
      ...diff,
      totalLines: 7,
      hunks: [{ index: 0, header: "@@ -68,6 +68,7 @@ fn render()", complete: true, stageable: true, startLine: 4, lineCount: 3 }],
      lines: [
        { kind: "meta", text: "diff --git a/notes.txt b/notes.txt", oldNo: null, newNo: null, hunkIndex: null },
        { kind: "meta", text: "index 833f1f8..b476ae7 100644", oldNo: null, newNo: null, hunkIndex: null },
        { kind: "meta", text: "--- a/notes.txt", oldNo: null, newNo: null, hunkIndex: null },
        { kind: "meta", text: "+++ b/notes.txt", oldNo: null, newNo: null, hunkIndex: null },
        { kind: "hunk", text: "@@ -68,6 +68,7 @@ fn render()", oldNo: null, newNo: null, hunkIndex: 0 },
        { kind: "context", text: " keep", oldNo: 68, newNo: 68, hunkIndex: 0 },
        { kind: "add", text: "+added", oldNo: null, newNo: 69, hunkIndex: 0 },
      ],
    };
    const staged: number[] = [];
    const view = render(DiffView, {
      props: {
        selection,
        diff: withHeaders,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: (hunk: { index: number }) => staged.push(hunk.index),
        onLoadMore: () => {},
      },
    });
    const text = view.container.querySelector(".diff-scroll")?.textContent ?? "";
    expect(text).not.toContain("diff --git");
    expect(text).not.toContain("index 833f1f8");
    expect(text).not.toContain("+++ b/notes.txt");
    expect(text).not.toContain("@@");
    expect(text).toContain("第 68–74 行");
    expect(text).toContain("fn render()");
    await fireEvent.click(screen.getByRole("button", { name: "暂存此块" }));
    expect(staged).toEqual([0]);
  });
});

describe("历史拓扑面板", () => {
  const headOid = opened.snapshot.branch.headOid!;
  const midOid = commit(1).oid;
  const rootOid = commit(2).oid;

  function rowOf(oid: string): HTMLElement {
    return document.getElementById("history-commit-" + oid) as HTMLElement;
  }
  function labelOf(oid: string): string {
    return document.getElementById("history-graph-" + oid)?.textContent ?? "";
  }
  /** 拓扑画在行外的绘图层里，按提交 Hash 找到本行那一段。 */
  function graphOf(oid: string): HTMLElement {
    return document.querySelector(`.hr-graph[data-graph-oid="${oid}"]`) as HTMLElement;
  }
  function pathsOf(oid: string): string[] {
    return [...graphOf(oid).querySelectorAll("path")].map((path) => path.getAttribute("d") ?? "");
  }
  function detailCalls(oid: string): number {
    return commitDetail.mock.calls.filter((call) => call[1] === oid).length;
  }

  beforeEach(() => {
    historyPage.mockReset();
    commitDetail.mockReset();
    commitFileDiff.mockReset();
    fileHistory.mockReset();
    globalThis.localStorage?.removeItem("twiglane.historyGraph");
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: commit(0),
      body: "",
      root: false,
      merge: false,
      selectedParent: null,
      files: [],
    });
    commitFileDiff.mockResolvedValue(diff);
  });

  it("线性历史每行只有自己的片段，绘图段占满行槽并与上下段首尾相接", async () => {
    const head = commit(0, { oid: headOid, parents: [midOid] });
    const mid = commit(1, { parents: [rootOid] });
    const root = commit(2, { parents: [] });
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
      commits: [head, mid, root], scope: "current", branches: ["main"], head: "main",
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    expect(document.querySelectorAll(".hr-graph").length).toBe(3);
    expect(pathsOf(headOid)).toHaveLength(1);
    expect(pathsOf(midOid)).toHaveLength(1);
    expect(pathsOf(rootOid)).toHaveLength(1);

    // 几何：绘图段不在行里（行有圆角裁切），而是与行槽等高（50px 行 + 2px 行距 = 52px），
    // 顶边对齐行槽顶边，节点落在行中线；上一段的底边就是下一段的顶边，线不会在行与行之间断开。
    const svg = graphOf(headOid).querySelector("svg")!;
    const height = Number(svg.getAttribute("height"));
    const row = rowOf(headOid);
    const rowTop = Number.parseFloat(row.style.top);
    const rowHeight = Number.parseFloat(row.style.height);
    expect(rowHeight).toBe(50);
    expect(height).toBe(rowHeight + 2);
    expect(Number.parseFloat(graphOf(headOid).style.top)).toBe(rowTop - 1);
    expect(Number.parseFloat(graphOf(midOid).style.top)).toBe(Number.parseFloat(graphOf(headOid).style.top) + height);
    expect(rowTop - 1 + height / 2).toBe(rowTop + rowHeight / 2);
    expect(row.querySelector(".hr-graph"), "行内只留等宽占位").toBeNull();
    expect(row.querySelector(".hr-graph-slot")).toBeTruthy();
    expect(svg.getAttribute("viewBox")).toBe(`0 0 ${svg.getAttribute("width")} ${height}`);
    const node = graphOf(headOid).querySelector(".node")!;
    expect(node.getAttribute("cy")).toBe(String(height / 2));
    expect(node.classList.contains("head")).toBe(true);
    expect(document.querySelectorAll(".hr-graph .node.head").length).toBe(1);
    // 同一 lane：上一行的下半段到底边结束，下一行从顶边开始，坐标在行边界上相接。
    expect(pathsOf(headOid)[0]).toBe(`M 7 ${height / 2} L 7 ${height}`);
    expect(pathsOf(midOid)[0]).toBe(`M 7 0 L 7 ${height}`);
    expect(pathsOf(rootOid)[0]).toBe(`M 7 0 L 7 ${height / 2}`);

    // 所有行宽度一致，提交说明不会逐行左右跳。
    const widths = [...document.querySelectorAll<HTMLElement>(".hr-graph")].map(
      (item) => item.style.getPropertyValue("--graph-width"),
    );
    expect(new Set(widths).size).toBe(1);
  });

  it("父提交说明走 aria-describedby，读屏名称仍以提交说明开头", async () => {
    const head = commit(0, { oid: headOid, parents: [midOid] });
    const mid = commit(1, { parents: [] });
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
      commits: [head, mid], scope: "current", branches: ["main"], head: "main",
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    expect(rowOf(headOid).getAttribute("aria-describedby")).toBe("history-graph-" + headOid);
    expect(labelOf(headOid)).toBe(`父提交 ${midOid}。`);
    // 完整父 Hash 只在说明里，不再挤进名称主体。
    expect(rowOf(headOid).textContent).not.toContain(midOid);
    expect(screen.getByRole("option", { name: /^commit-0/ })).toBe(rowOf(headOid));
    expect(labelOf(midOid)).toBe("根提交：没有父提交。");
    expect(document.querySelectorAll("[id^=\"history-graph-\"]").length).toBe(2);
  });

  it("结果外父提交写明真实 Hash，不连到后面的无关提交", async () => {
    const tip = commit(0, { oid: headOid, parents: ["ffffffffffffffffffffffffffffffffffffffff"] });
    const other = commit(1, { parents: [] });
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
      commits: [tip, other], scope: "current", branches: ["main"], head: "main",
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    expect(labelOf(headOid)).toContain("ffffffffffffffffffffffffffffffffffffffff");
    expect(labelOf(headOid)).toContain("不在当前结果中");
    // 终止标记只在本行：第二行不出现这条 lane 的连线，也不出现节点以外的线。
    expect(pathsOf(other.oid)).toHaveLength(0);
    expect(graphOf(other.oid).querySelector(".node")).toBeTruthy();
  });

  it("分叉的两个提交接到同一个父提交，各自只画行内斜线", async () => {
    const baseOid = commit(5).oid;
    const left = commit(0, { oid: headOid, parents: [baseOid] });
    const right = commit(1, { parents: [baseOid] });
    const base = commit(2, { oid: baseOid, parents: [] });
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
      commits: [left, right, base], scope: "current", branches: ["main"], head: "main",
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-1/ });
    // 第二行：父提交那条竖线继续穿过，外加一条从自己 lane 下来的斜线。
    expect(pathsOf(right.oid)).toEqual([
      "M 7 0 L 7 52",
      "M 19 26 L 7 52",
    ]);
    expect(pathsOf(baseOid)).toEqual(["M 7 0 L 7 26"]);
    expect(labelOf(right.oid)).toBe(`父提交 ${baseOid}。`);
  });

  it("追加页后页边界重新配对，先把上一页的父提交标成结果外", async () => {
    historyPage
      .mockResolvedValueOnce({
        generation: 3, query: "", offset: 0, pageSize: 2, hasMore: true, state: "ok",
        commits: [commit(0, { oid: headOid, parents: [midOid] }), commit(1, { parents: [rootOid] })],
        scope: "current", branches: ["main"], head: "main",
      })
      .mockResolvedValueOnce({
        generation: 3, query: "", offset: 2, pageSize: 2, hasMore: false, state: "ok",
        commits: [commit(2, { parents: [] })],
        scope: "current", branches: ["main"], head: "main",
      });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    expect(labelOf(midOid)).toContain("不在当前结果中");
    const list = screen.getByRole("listbox", { name: "提交历史" });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 120 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 400 });
    list.scrollTop = 300;
    await fireEvent.scroll(list);
    await screen.findByRole("option", { name: /commit-2/ });
    // 追加后同一条 lane 继续：父提交不再是结果外，也不再新起一条 lane。
    expect(labelOf(midOid)).toBe(`父提交 ${rootOid}。`);
    expect(pathsOf(midOid)).toEqual(["M 7 0 L 7 52"]);
    expect(pathsOf(rootOid)).toEqual(["M 7 0 L 7 26"]);
  });

  it("搜索或筛选换掉结果集时按新结果重建拓扑", async () => {
    historyPage
      .mockResolvedValueOnce({
        generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
        commits: [commit(0, { oid: headOid, parents: [midOid] }), commit(1, { parents: [rootOid] }), commit(2, { parents: [] })],
        scope: "current", branches: ["main"], head: "main",
      })
      .mockResolvedValueOnce({
        generation: 3, query: "commit-0", offset: 0, pageSize: 100, hasMore: false, state: "ok",
        commits: [commit(0, { oid: headOid, parents: [midOid] }), commit(2, { parents: [] })],
        scope: "current", branches: ["main"], head: "main",
      });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    expect(pathsOf(rootOid)).toEqual(["M 7 0 L 7 26"]);
    await fireEvent.input(screen.getByLabelText("搜索说明或提交哈希"), { target: { value: "commit-0" } });
    await waitFor(() => expect(historyPage).toHaveBeenLastCalledWith("/repo", "commit-0", 0, 3, 1));
    await waitFor(() => expect(document.querySelectorAll(".hr-graph").length).toBe(2));
    // 被搜索过滤掉的父提交变成结果外，后面的行也重新从 lane 0 开始。
    expect(labelOf(headOid)).toContain("不在当前结果中");
    expect(pathsOf(rootOid)).toHaveLength(0);
    expect(document.querySelectorAll("[id^=\"history-graph-\"]").length).toBe(2);
  });

  it("lane 超出紧凑宽度时丢弃越界线段，不让两条源线叠成一条", async () => {
    const parents = Array.from({ length: 7 }, (_, index) => `p${index}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`);
    const merge = commit(0, { oid: headOid, parents });
    const rest = [...parents].reverse().map((oid, index) => commit(index + 1, { oid, parents: [] }));
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
      commits: [merge, ...rest], scope: "current", branches: ["main"], head: "main",
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    const graphNode = graphOf(headOid);
    expect(graphNode.classList.contains("overflow")).toBe(true);
    expect(graphNode.querySelector(".hr-graph-more")?.textContent).toBe("+1");
    expect(labelOf(headOid)).toContain("另有 1 条分支线未画出");
    for (const oid of parents) expect(labelOf(headOid)).toContain(oid);
    // 只画 6 条 lane：一条竖线加五条分叉，第 7 条整条丢弃，坐标不越出绘图盒。
    const drawn = pathsOf(headOid);
    expect(drawn).toHaveLength(6);
    expect(new Set(drawn).size).toBe(6);
    const width = Number(graphNode.querySelector("svg")!.getAttribute("width"));
    const coordinates = drawn.flatMap((data) => data.slice(1).split(/[^0-9.]+/).filter(Boolean).map(Number));
    expect(Math.max(...coordinates)).toBeLessThanOrEqual(width - 2);
  });

  it("收起拓扑不影响选择、滚动和详情，展开后恢复同样的连线", async () => {
    const head = commit(0, { oid: headOid, parents: [midOid] });
    const mid = commit(1, { parents: [] });
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
      commits: [head, mid], scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3, commit: commit(1), body: "", root: false, merge: false, selectedParent: null, files: [],
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-1/ });
    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }));
    const list = screen.getByRole("listbox", { name: "提交历史" });
    list.scrollTop = 40;
    await fireEvent.scroll(list);
    const before = pathsOf(headOid);
    expect(before).toHaveLength(1);
    const toggle = screen.getByRole("button", { name: "收起提交拓扑" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "展开提交拓扑" }).getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelectorAll(".hr-graph").length).toBe(0);
    // 收起时连父提交说明一起收起，行上不再挂着指不到的 describedby。
    expect(document.getElementById("history-graph-" + headOid)).toBeNull();
    expect(rowOf(headOid).hasAttribute("aria-describedby")).toBe(false);
    expect(rowOf(midOid).getAttribute("aria-selected")).toBe("true");
    expect(list.scrollTop).toBe(40);
    expect(detailCalls(midOid)).toBeGreaterThan(0);
    expect(globalThis.localStorage?.getItem("twiglane.historyGraph")).toBe("0");
    await fireEvent.click(screen.getByRole("button", { name: "展开提交拓扑" }));
    expect(pathsOf(headOid)).toEqual(before);
    expect(rowOf(headOid).getAttribute("aria-describedby")).toBe("history-graph-" + headOid);
    expect(rowOf(midOid).getAttribute("aria-selected")).toBe("true");
  });
});


/* ------------------------------------------------------------------ *
 * R5：提交里的文档阅读入口与引用收起。
 * 单文件、全部文件、多提交对照三种差异都要能按真实来源读正文；
 * 引用收起只在引用多时出现，切换提交后仍是用户选的状态。
 * ------------------------------------------------------------------ */
describe("提交里的文档阅读与引用收起（R5）", () => {
  const mdPath = "docs/readme.md";
  const mdSides = {
    repository: "/repo",
    old: { revision: "parent0", path: mdPath },
    new: { revision: "abcdef0000abcdef0000abcdef0000abcdef0000abcd", path: mdPath },
  };

  function mdCommit(index = 0) {
    return commit(index, { oid: mdSides.new.revision });
  }

  it("单文件提交差异给出阅读入口，交给阅读窗口的是这次提交的正文来源", async () => {
    const only = mdCommit();
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
    commitDetail.mockResolvedValue({
      generation: 3, commit: only, body: "", root: false, merge: false, selectedParent: only.parents[0],
      files: [{ path: mdPath, originalPath: null, status: "modified", additions: 2, deletions: 1 }],
    });
    commitFileDiff.mockResolvedValue({ ...diff, path: mdPath, document: mdSides });
    const onReadDocument = vi.fn();
    render(HistoryPanel, { props: { ...panelProps(), onReadDocument } });
    await waitFor(() => expect(document.querySelector(".diff-more-btn")).toBeTruthy());
    const entry = await useDiffTool("阅读文档");
    expect(onReadDocument).toHaveBeenCalledWith(mdSides, "new", entry);
  });

  it("全部文件模式下每个 Markdown 文件块有入口，其它文件没有", async () => {
    const only = mdCommit();
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [only] });
    commitDetail.mockResolvedValue({
      generation: 3, commit: only, body: "", root: false, merge: false, selectedParent: only.parents[0],
      files: [
        { path: mdPath, originalPath: null, status: "modified", additions: 2, deletions: 1 },
        { path: "notes.txt", originalPath: null, status: "modified", additions: 1, deletions: 0 },
      ],
    });
    commitFileDiff.mockImplementation(async (_repo, _oid, _parent, path: string) =>
      path === mdPath ? { ...diff, path, document: mdSides } : { ...diff, path });
    const onReadDocument = vi.fn();
    render(HistoryPanel, { props: { ...panelProps(), onReadDocument } });
    await screen.findByRole("option", { name: /commit-0/ });
    await waitFor(() => expect(document.querySelector(".commit-head")).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: /全部文件/ }));
    const entry = await screen.findByRole("button", { name: `阅读 ${mdPath} 的文档` });
    expect(screen.queryByRole("button", { name: "阅读 notes.txt 的文档" })).toBeNull();
    await fireEvent.click(entry);
    expect(onReadDocument).toHaveBeenCalledWith(mdSides, "new", entry);
  });

  it("列表折叠为 +N 时详情铺开全部引用；列表已写全时详情不重复；收起选择跨提交保持", async () => {
    // 合并 main + origin/main 后共 4 个引用胶囊：满足 >=4 折叠阈值。
    const fourRefs = [
      { name: "main", kind: "branch" as const, current: true },
      { name: "origin/main", kind: "remote" as const, current: false },
      { name: "release", kind: "branch" as const, current: false },
      { name: "v1.0", kind: "tag" as const, current: false },
      { name: "v1.1", kind: "tag" as const, current: false },
    ];
    // 3 个引用胶囊（<=3）：不渲染收起引用按钮，全部直接展示。
    const threeRefs = [
      { name: "main", kind: "branch" as const, current: true },
      { name: "v1.0", kind: "tag" as const, current: false },
      { name: "v1.1", kind: "tag" as const, current: false },
    ];
    const rows = [commit(0, { labels: fourRefs }), commit(1, { labels: fourRefs }), commit(2, { labels: threeRefs })];
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows });
    commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 3, commit: rows.find((row) => row.oid === oid) ?? rows[0], body: "", root: false, merge: false,
      selectedParent: "parent", files: [{ path: "notes.txt", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    }));
    commitFileDiff.mockResolvedValue({ ...diff, path: "notes.txt" });
    render(HistoryPanel, { props: panelProps() });

    // 列表把其中一个折叠成 +N：详情默认直接写全，不用先展开。
    await screen.findByRole("button", { name: "收起提交引用" });
    expect(document.querySelector('[role="option"][aria-selected="true"] [data-ref-more]')).toBeTruthy();
    expect(document.querySelectorAll(".commit-byline .ref-pill").length).toBe(4);

    await fireEvent.click(screen.getByRole("button", { name: "收起提交引用" }));
    expect(screen.getByRole("button", { name: /展开提交引用/ }).textContent).toContain("引用 4");
    expect(document.querySelectorAll(".commit-byline .ref-pill").length).toBe(0);

    // 换一个同样 >=4 引用的提交：收起状态跟过来，不会突然又把引用铺开。
    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-1" })).toBeTruthy());
    expect(screen.getByRole("button", { name: /展开提交引用/ }).textContent).toContain("引用 4");
    expect(document.querySelectorAll(".commit-byline .ref-pill").length).toBe(0);

    // 切到列表已写全 3 个引用的提交：详情不重复，也没有收起按钮。
    await fireEvent.click(screen.getByRole("option", { name: /commit-2/ }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-2" })).toBeTruthy());
    expect(screen.queryByRole("button", { name: /提交引用/ })).toBeNull();
    expect(document.querySelectorAll(".commit-byline .ref-pill").length).toBe(0);
    expect(screen.getByRole("option", { name: /commit-2/ }).querySelectorAll(".ref-pill").length).toBe(3);

    // 回到 >=4 引用的提交：仍保持收起状态并可展开。
    await fireEvent.click(screen.getByRole("option", { name: /commit-0/ }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-0" })).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: /展开提交引用/ }));
    expect(document.querySelectorAll(".commit-byline .ref-pill").length).toBe(4);
  });

  it("收起引用后隐藏列表：1–3 个引用仍直接可见，回到多引用提交仍可再展开", async () => {
    const many = [
      { name: "main", kind: "branch" as const, current: true },
      { name: "release", kind: "branch" as const, current: false },
      { name: "v1.0", kind: "tag" as const, current: false },
      { name: "v1.1", kind: "tag" as const, current: false },
    ];
    // 仅 2 个引用（<=3）：不渲染收起按钮，全部直接可见。
    const two = [
      { name: "v2.0", kind: "tag" as const, current: false },
      { name: "v2.1", kind: "tag" as const, current: false },
    ];
    const rows = [commit(0, { labels: many }), commit(1, { labels: two })];
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows });
    commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 3, commit: rows.find((row) => row.oid === oid) ?? rows[0], body: "", root: false, merge: false,
      selectedParent: "parent", files: [{ path: "notes.txt", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    }));
    commitFileDiff.mockResolvedValue({ ...diff, path: "notes.txt" });
    render(HistoryPanel, { props: { ...panelProps(), listHidden: true } });
    // 手动收起以记录用户偏好。
    await fireEvent.click(await screen.findByRole("button", { name: "收起提交引用" }));
    expect(document.querySelectorAll(".commit-byline .ref-pill").length).toBe(0);

    // 列表隐藏时由详情给出引用；<=3 引用提交上收起状态不生效：2 个标签照常显示，且不渲染多余开关。
    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-1" })).toBeTruthy());
    const pills = document.querySelectorAll<HTMLElement>(".commit-byline .ref-pill");
    expect(pills).toHaveLength(2);
    expect(pills[0].textContent).toContain("v2.0");
    expect(screen.queryByRole("button", { name: /提交引用/ })).toBeNull();

    // 回到 >=4 引用提交：用户之前的收起状态仍在，开关能把引用重新展开。
    await fireEvent.click(screen.getByRole("option", { name: /commit-0/ }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-0" })).toBeTruthy());
    expect(document.querySelectorAll(".commit-byline .ref-pill").length).toBe(0);
    await fireEvent.click(screen.getByRole("button", { name: /展开提交引用/ }));
    expect(document.querySelectorAll(".commit-byline .ref-pill").length).toBe(4);
  });
});

describe("历史详情：列表读不全引用时由详情补全", () => {
  const longName = "feature/2026-very-long-branch-name-for-release";
  function setupRefs(labels: HistoryCommit["labels"], extra: Record<string, unknown> = {}) {
    const row = commit(0, { labels });
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [row] });
    commitDetail.mockResolvedValue({
      generation: 3, commit: row, body: "", root: false, merge: false, selectedParent: "parent",
      files: [{ path: "notes.txt", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    });
    commitFileDiff.mockResolvedValue({ ...diff, path: "notes.txt" });
    return render(HistoryPanel, { props: { ...panelProps(), ...extra } });
  }
  const detailRefs = () => [...document.querySelectorAll(".commit-head .ref-pill")].map((pill) => pill.textContent?.trim());
  const ready = () => waitFor(() => expect(screen.getByRole("heading", { name: "commit-0" })).toBeTruthy());

  it("列表写全时详情不重复；隐藏列表后详情补上", async () => {
    const view = setupRefs([{ name: "release", kind: "branch", current: false }]);
    await ready();
    expect(detailRefs()).toEqual([]);
    await view.rerender({ ...panelProps(), listHidden: true });
    expect(detailRefs()).toEqual(["release"]);
  });

  it("放大详情后列表不可见，详情给出引用", async () => {
    setupRefs([{ name: "release", kind: "branch", current: false }]);
    await ready();
    expect(detailRefs()).toEqual([]);
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-history-focus-detail]")!);
    await waitFor(() => expect(detailRefs()).toEqual(["release"]));
  });

  it("首个引用名过长、在列表里被中间省略时，详情写出全名", async () => {
    setupRefs([{ name: longName, kind: "branch", current: false }]);
    await ready();
    await waitFor(() => expect(detailRefs()).toEqual([longName]));
  });

  it("引用超过 8 个时先收成计数，仍可一步展开读全", async () => {
    setupRefs(Array.from({ length: 10 }, (_, index) => ({ name: `v${index}.0`, kind: "tag" as const, current: false })));
    await ready();
    expect(detailRefs()).toEqual([]);
    const expand = screen.getByRole("button", { name: /展开提交引用/ });
    expect(expand.textContent).toContain("引用 10");
    await fireEvent.click(expand);
    expect(detailRefs()).toHaveLength(10);
  });
});

describe("历史详情：合并提交、多选与无任务范围", () => {

  beforeEach(() => {
    historyPage.mockReset();
    commitDetail.mockReset();
    commitFileDiff.mockReset();
    commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 3, commit: commit(0, { oid }), body: "", root: false, merge: false, selectedParent: "parent0", files: [],
    }));
    commitFileDiff.mockResolvedValue(diff);
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [commit(0), commit(1)],
      scope: "current", branches: ["main"], head: "main",
    });
  });

  it("历史不再接收审查任务范围：没有任务行，也没有「回到审查」，按当前分支读取", async () => {
    historyPage.mockResolvedValue({
      generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [commit(0)],
      scope: "current", branches: ["main"], head: "main",
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0/ });
    expect(screen.queryByRole("button", { name: /任务净差异/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "回到审查" })).toBeNull();
    expect(historyPage).toHaveBeenCalledWith("/repo", "", 0, 3, 1);
  });

  it("合并提交详情清晰标识两侧父提交比较基准与改动含义", async () => {
    const p1 = "1".repeat(40);
    const p2 = "2".repeat(40);
    const mergeRow = commit(0, {
      oid: "m".repeat(40),
      parents: [p1, p2],
      summary: "Merge branch 'feature/ui' into main",
    });
    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [mergeRow],
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    commitDetail.mockImplementation(async (_repo: string, _oid: string, parent: string | null) => ({
      generation: 3,
      commit: mergeRow,
      body: mergeRow.summary,
      root: false,
      merge: true,
      selectedParent: parent ?? p1,
      files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 2, deletions: 1 }],
    }));
    render(HistoryPanel, { props: panelProps() });
    const incomingBtn = await screen.findByRole("button", { name: /合入变更（相对 main · 1111111）/ });
    const mainlineBtn = screen.getByRole("button", { name: /主线原有（相对 feature\/ui · 2222222）/ });
    expect(incomingBtn.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".commit-compare-hint")?.textContent).toContain("展示从「feature/ui」带入「main」的净改动");

    await fireEvent.click(mainlineBtn);
    await waitFor(() => expect(mainlineBtn.getAttribute("aria-pressed")).toBe("true"));
    expect(document.querySelector(".commit-compare-hint")?.textContent).toContain("展示合并前「main」相对「feature/ui」已有的改动");
  });

  it("多选提交最终变更超过 8 个文件时可筛选，并支持一键复制单提交完整说明", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const rows = chain(3);
    historyPage.mockResolvedValue({
      generation: 3, commits: rows, offset: 0, pageSize: 100, hasMore: false, state: "ok",
      scope: "current", branches: ["main"], head: "main",
    });
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: rows[0],
      body: `${rows[0].summary}\n\n详细背景第一段\n详细背景第二段`,
      root: false,
      merge: false,
      selectedParent: rows[0].parents[0],
      files: [{ path: "src/index.ts", originalPath: null, status: "modified", additions: 2, deletions: 1 }],
    });
    compareFiles.mockResolvedValue({
      generation: 3,
      base: rows[1].parents[0],
      head: rows[0].oid,
      files: Array.from({ length: 10 }, (_, index) => ({
        path: `src/module-${index}.ts`,
        originalPath: null,
        status: "modified",
        additions: index + 1,
        deletions: 0,
      })),
    });

    render(HistoryPanel, { props: panelProps() });
    // 复制格式收在哈希芯片旁的菜单里：完整说明（摘要 + 正文）是其中一项。
    await fireEvent.click(await screen.findByRole("button", { name: "更多复制格式" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "复制完整提交说明" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${rows[0].summary}\n\n详细背景第一段\n详细背景第二段`));

    await fireEvent.click(screen.getByRole("option", { name: /commit-1/ }), { shiftKey: true });
    const filterInput = await screen.findByRole("textbox", { name: "筛选最终变更文件" });
    expect(document.querySelector(".commit-files-head .count")?.textContent).toBe("10");

    await fireEvent.input(filterInput, { target: { value: "module-7" } });
    expect(document.querySelector(".commit-files-head .count")?.textContent).toBe("1/10");
    const union = screen.getByRole("listbox", { name: "提交中的文件列表" });
    const unionOptions = within(union).getAllByRole("option");
    expect(unionOptions).toHaveLength(1);
    expect(unionOptions[0].textContent).toContain("module-7.ts");

    await fireEvent.input(filterInput, { target: { value: "not-found" } });
    expect(screen.getByText("没有匹配的文件。")).toBeTruthy();
    await fireEvent.keyDown(filterInput, { key: "Escape" });
    expect(document.querySelector(".commit-files-head .count")?.textContent).toBe("10");
  });
});

describe("checkout 历史阅读连续性", () => {
  it("A→B→A 恢复查询、提交选择和列表位置，不把 A 的选择套到 B", async () => {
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
  });
});

describe("历史多提交目录分组、高亮筛选、父提交跳转与短 Hash 复制", () => {
  it("多提交结果支持列表/目录分组与任意文件数下的高亮筛选", async () => {
    const rows = [commit(0), commit(1)];
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: rows });
    compareFiles.mockResolvedValue({
      generation: 3,
      files: [
        { path: "src/lib/alpha.ts", originalPath: null, status: "modified", additions: 4, deletions: 1, binary: false },
        { path: "src/lib/beta.ts", originalPath: null, status: "added", additions: 8, deletions: 0, binary: false },
        { path: "docs/guide.md", originalPath: null, status: "modified", additions: 2, deletions: 0, binary: false },
      ],
    });
    compareFileDiff.mockResolvedValue({
      generation: 3,
      path: "src/lib/alpha.ts",
      staged: false,
      binary: false,
      truncated: false,
      summary: "1 处改动",
      snapshot: "snap",
      offset: 0,
      totalLines: 1,
      hunks: [],
      lines: [{ kind: "add", oldNo: null, newNo: 1, text: "export const a = 1;", hunkIndex: 0 }],
    });

    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("option", { name: /commit-0\b/ });
    await fireEvent.click(screen.getByRole("option", { name: /commit-1\b/ }), { shiftKey: true });

    // 即使只有 3 个文件，也显示筛选框与列表/目录切换
    const filterInput = await screen.findByRole("textbox", { name: "筛选最终变更文件" });
    const dirBtn = within(screen.getByRole("group", { name: "最终变更文件排列" })).getByRole("button", { name: "目录" });
    await fireEvent.click(dirBtn);
    await waitFor(() => expect(screen.getByRole("button", { name: /src\/lib/ })).toBeTruthy());
    expect(screen.getByRole("button", { name: /docs/ })).toBeTruthy();

    // 输入筛选词并高亮匹配片段
    await fireEvent.input(filterInput, { target: { value: "alpha" } });
    await waitFor(() => {
      const marks = document.querySelectorAll(".history-union-files mark");
      expect(marks.length).toBeGreaterThan(0);
      expect(marks[0].textContent?.toLowerCase()).toBe("alpha");
    });
  });

  it("单提交详情支持点击父提交跳转、被筛选隐藏时清除筛选并定位，以及复制短 Hash + 摘要", async () => {
    const parentCommit = commit(1, { summary: "base change", parents: [] });
    const childCommit = commit(0, { summary: "feature work", parents: [parentCommit.oid] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    historyPage.mockImplementation(async (_repo: string, query: string) => ({
      generation: 3,
      query,
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: query ? [childCommit] : [childCommit, parentCommit],
    }));
    commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 3,
      commit: oid === childCommit.oid ? childCommit : parentCommit,
      body: "",
      root: oid === parentCommit.oid,
      merge: false,
      selectedParent: oid === childCommit.oid ? parentCommit.oid : null,
      files: [{ path: "src/a.ts", originalPath: null, status: "modified", additions: 1, deletions: 0, binary: false }],
    }));

    render(HistoryPanel, { props: { ...panelProps(), searchQuery: "feature" } });
    await screen.findByRole("heading", { name: "feature work" });

    // 复制短 Hash + 摘要：从哈希芯片旁的复制格式菜单里选
    const more = screen.getByRole("button", { name: "更多复制格式" });
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    await fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const formats = screen.getAllByRole("menuitem").map((item) => item.textContent?.trim());
    expect(formats).toEqual(["复制提交哈希", `复制短哈希（${childCommit.oid.slice(0, 7)}）`, "复制短哈希与摘要", "复制提交说明"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "复制短哈希与摘要" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${childCommit.oid.slice(0, 7)} feature work`));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // 详情头只剩一处「复制完整提交标识」直达按钮，不再并排多枚长得一样的复制按钮
    expect(screen.queryByRole("button", { name: "复制短哈希与摘要" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "复制完整提交标识" })).toHaveLength(1);

    // 当前处于搜索筛选，父提交不在列表中：点击父提交给出内联提示与「清除筛选并定位」
    const parentBtn = screen.getByRole("button", { name: new RegExp(`跳转到父提交 ${parentCommit.oid.slice(0, 7)}`) });
    await fireEvent.click(parentBtn);
    const clearBtn = await screen.findByRole("button", { name: "清除筛选并定位" });
    await fireEvent.click(clearBtn);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "base change" })).toBeTruthy();
    });
  });

  it("单提交右键「复制完整提交说明」：已加载详情直接复用，未加载按需读取并处理 stale 重试，失败不写入残缺摘要", async () => {
    const c0 = commit(0, { summary: "feat: first summary" });
    const c1 = commit(1, { summary: "fix: second summary" });
    const full0 = "feat: first summary\n\n第一条完整正文。";
    const full1 = "fix: second summary\n\n第二条完整正文。";
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onNotice = vi.fn();
    const onFailure = vi.fn();
    const onGeneration = vi.fn();

    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c1],
    });
    let secondCalls = 0;
    commitDetail.mockImplementation(async (_repo: string, oid: string) => {
      if (oid === c0.oid) {
        return {
          generation: 3,
          commit: c0,
          body: full0,
          root: false,
          merge: false,
          selectedParent: c0.parents[0] ?? null,
          files: [{ path: "src/lib/a.ts", originalPath: null, status: "modified", additions: 1, deletions: 0, binary: false }],
        };
      }
      secondCalls += 1;
      if (secondCalls === 1) {
        // 选中时触发的详情加载先挂起或慢于右键点击；这里模拟第一次按需拉取遇到 stale。
        throw { code: "stale", message: "仓库状态已更新", generation: 5 };
      }
      return {
        generation: 5,
        commit: c1,
        body: full1,
        root: false,
        merge: false,
        selectedParent: c1.parents[0] ?? null,
        files: [],
      };
    });

    render(HistoryPanel, { props: { ...panelProps(), onNotice, onFailure, onGeneration } });
    await screen.findByRole("heading", { name: "feat: first summary" });

    // 1. 当前提交详情已加载：直接复用 detail.body，不额外请求 commitDetail。
    const callsBefore = commitDetail.mock.calls.length;
    await fireEvent.contextMenu(screen.getByRole("option", { name: /feat: first summary/ }));
    await pickMenuItem(rootMenu(), "复制", "完整提交说明");
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(full0));
    expect(onNotice).toHaveBeenCalledWith("已复制完整提交说明");
    expect(commitDetail.mock.calls.length).toBe(callsBefore);

    // 2. 右键未加载详情的另一提交：按需拉取 commitDetail（支持 stale generation 重试）后写入完整正文。
    writeText.mockClear();
    onNotice.mockClear();
    // 阻断背景选中加载，让菜单点击触发的按需读取自行完成 stale → 重试。
    let resolveBg: ((val: unknown) => void) | null = null;
    commitDetail.mockReset();
    commitDetail
      .mockImplementationOnce(() => new Promise((resolve) => { resolveBg = resolve; }))
      .mockRejectedValueOnce({ code: "stale", message: "stale", generation: 6 })
      .mockResolvedValueOnce({
        generation: 6,
        commit: c1,
        body: full1,
        root: false,
        merge: false,
        selectedParent: null,
        files: [],
      });
    await fireEvent.contextMenu(screen.getByRole("option", { name: /fix: second summary/ }));
    await pickMenuItem(rootMenu(), "复制", "完整提交说明");
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(full1));
    expect(onGeneration).toHaveBeenCalledWith(6);
    expect(onNotice).toHaveBeenCalledWith("已复制完整提交说明");
    const finishBg = resolveBg as ((val: unknown) => void) | null;
    finishBg?.({ generation: 6, commit: c1, body: full1, root: false, merge: false, selectedParent: null, files: [] });

    // 3. 拉取失败时报错且绝不写入残缺摘要。
    writeText.mockClear();
    onFailure.mockClear();
    commitDetail.mockReset();
    commitDetail.mockRejectedValue({ code: "git_failed", message: "读取提交详情失败" });
    await fireEvent.contextMenu(screen.getByRole("option", { name: /feat: first summary/ }));
    await pickMenuItem(rootMenu(), "复制", "完整提交说明");
    await waitFor(() => expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "读取提交详情失败" })));
    expect(writeText).not.toHaveBeenCalled();
  });

  it("提交变更文件按目录分组时折叠箭头方向统一（折叠向右、展开向下）", async () => {
    const c0 = commit(0, { summary: "dir arrows" });
    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0],
    });
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: c0,
      body: "",
      root: false,
      merge: false,
      selectedParent: null,
      files: [
        { path: "src/lib/a.ts", originalPath: null, status: "modified", additions: 1, deletions: 0, binary: false },
        { path: "docs/b.md", originalPath: null, status: "added", additions: 2, deletions: 0, binary: false },
      ],
    });
    render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("heading", { name: "dir arrows" });

    const dirModeBtn = within(screen.getByRole("group", { name: "文件排列" })).getByRole("button", { name: "目录" });
    await fireEvent.click(dirModeBtn);
    const dirBtn = await screen.findByRole("button", { name: /src\/lib/ });
    expect(dirBtn.getAttribute("aria-expanded")).toBe("true");
    // 展开向下：chevron-down 路径，不使用反转 .flip。
    expect(dirBtn.querySelector("svg")?.classList.contains("flip")).toBe(false);
    expect(dirBtn.querySelector("svg path")?.getAttribute("d")).toBe("m6 9 6 6 6-6");

    await fireEvent.click(dirBtn);
    expect(dirBtn.getAttribute("aria-expanded")).toBe("false");
    // 折叠向右：chevron-right 路径。
    expect(dirBtn.querySelector("svg path")?.getAttribute("d")).toBe("m9 18 6-6-6-6");
  });
});

describe("历史全部文件：布局持久化、自动换行与统一复制反馈", () => {
  const richDiff: DiffResponse = {
    generation: 3,
    path: "src/a.ts",
    staged: false,
    binary: false,
    text: null,
    summary: "修改",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap",
    offset: 0,
    totalLines: 3,
    hunks: [{ index: 0, header: "@@ -1,1 +1,1 @@", complete: true, stageable: false, startLine: 0, lineCount: 3 }],
    lines: [
      { kind: "hunk", text: "@@ -1,1 +1,1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "del", text: "-const prev = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+const next = 2;", oldNo: null, newNo: 1, hunkIndex: 0 },
    ],
  };

  beforeEach(() => {
    historyPage.mockReset();
    commitDetail.mockReset();
    commitFileDiff.mockReset();
    const only = commit(0, { summary: "multi-file prefs" });
    historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [only],
    });
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: only,
      body: "",
      root: false,
      merge: false,
      selectedParent: only.parents[0],
      files: [
        { path: "src/a.ts", originalPath: null, status: "modified", additions: 1, deletions: 1, binary: false },
        { path: "src/b.ts", originalPath: null, status: "modified", additions: 1, deletions: 1, binary: false },
      ],
    });
    commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string, path: string) => ({
      ...richDiff,
      path,
    }));
  });

  it("继承并实时响应/持久化 codePrefs.diffLayout，并支持头部自动换行切换", async () => {
    setDiffLayout("split");
    const { container } = render(HistoryPanel, { props: panelProps() });
    await screen.findByRole("heading", { name: "multi-file prefs" });

    await fireEvent.click(screen.getByRole("button", { name: "全部文件" }));
    const head = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".history-multi-head");
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => expect(container.querySelector(".history-multi .diff [data-line]")).toBeTruthy());

    expect((await diffTool("并排视图", head))?.on).toBe(true);
    expect((await diffTool("统一视图", head))?.on).toBe(false);
    expect(container.querySelector(".history-multi .side-cell")).toBeTruthy();

    // 切换为统一布局：写入 codePrefs 与 localStorage
    await useDiffTool("统一视图", head);
    expect(codePrefs.diffLayout).toBe("unified");
    expect(JSON.parse(localStorage.getItem("twiglane.codePrefs") ?? "{}").diffLayout).toBe("unified");
    expect((await diffTool("统一视图", head))?.on).toBe(true);
    await waitFor(() => expect(container.querySelector(".history-multi .diff-line.add")).toBeTruthy());

    // 外部修改 codePrefs.diffLayout：无需重新挂载即可实时同步
    setDiffLayout("split");
    await tick();
    expect((await diffTool("并排视图", head))?.on).toBe(true);

    // 自动换行按钮同步 codePrefs.diffWrap 与内部 .diff-wrap 类
    expect((await diffTool("自动换行", head))?.on).toBe(false);
    expect(container.querySelector(".history-multi .diff-scroll.diff-wrap")).toBeNull();

    await useDiffTool("自动换行", head);
    expect(codePrefs.diffWrap).toBe(true);
    expect((await diffTool("自动换行", head))?.on).toBe(true);
    await waitFor(() => expect(container.querySelector(".history-multi .diff-scroll.diff-wrap")).toBeTruthy());

    await useDiffTool("自动换行", head);
    expect(codePrefs.diffWrap).toBe(false);
    expect((await diffTool("自动换行", head))?.on).toBe(false);
    await waitFor(() => expect(container.querySelector(".history-multi .diff-scroll.diff-wrap")).toBeNull());
  });

  it("在历史全部文件差异中右键复制 Patch 与文件差异走统一提示渠道，剪贴板失败有错误反馈", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("clipboard denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onNotice = vi.fn();
    const onFailure = vi.fn();

    const { container } = render(HistoryPanel, { props: { ...panelProps(), onNotice, onFailure } });
    await screen.findByRole("heading", { name: "multi-file prefs" });
    await fireEvent.click(screen.getByRole("button", { name: "全部文件" }));

    const addRow = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".history-multi .diff-line.add");
      expect(el).toBeTruthy();
      return el!;
    });

    await fireEvent.contextMenu(addRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "此块差异（Patch）");
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已复制此块差异（Patch）"));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("+const next = 2;"));

    await fireEvent.contextMenu(addRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已复制当前文件差异"));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("-const prev = 1;\n+const next = 2;"));

    // 剪贴板写入失败时上报统一失败回调
    await fireEvent.contextMenu(addRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() =>
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "clipboard", message: expect.stringContaining("剪贴板") })),
    );
  });
});

describe("R5 历史深度检索、双提交直接对比与提交扩展入口", () => {
  beforeEach(() => {
    historyPage.mockReset();
    commitDetail.mockReset();
    commitFileDiff.mockReset();
    compareFiles.mockReset();
    compareFileDiff.mockReset();
    commitDetail.mockResolvedValue({
      generation: 3,
      commit: commit(0),
      body: "",
      root: false,
      merge: false,
      selectedParent: commit(0).parents[0],
      files: [],
    });
  });

  it("支持 Pickaxe（-S/-G）、正则、大小写、仅第一父提交、隐藏合并提交并显式区分 invalid_regex 语法错误", async () => {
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
  });

  it("多选两个提交可切换为直接对比（A..B）与方向交换，右键菜单分层触发重置/标签/修复提交/导出补丁/对比弹窗回调且导出补丁不误受写锁拦截", async () => {
    const rows = chain(3);
    historyPage.mockResolvedValue({ generation: 3, commits: rows, offset: 0, pageSize: 100, hasMore: false, state: "ok" });
    compareFiles.mockResolvedValue({
      generation: 3,
      base: rows[2].oid,
      head: rows[0].oid,
      files: [{ path: "diff.ts", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    });
    compareFileDiff.mockResolvedValue({
      generation: 3,
      path: "diff.ts",
      staged: false,
      binary: false,
      text: null,
      summary: "",
      additions: 1,
      deletions: 0,
      complete: true,
      truncated: false,
      snapshot: "s",
      hunks: [],
      lines: [],
      offset: 0,
      totalLines: 0,
    });
    const onResetCommit = vi.fn();
    const onCreateTag = vi.fn();
    const onFixupCommit = vi.fn();
    const onExportPatch = vi.fn();
    const onCompareCommits = vi.fn();
    const onOpenLocalReview = vi.fn();

    const view = render(HistoryPanel, {
      props: {
        ...panelProps(),
        onResetCommit,
        onCreateTag,
        onFixupCommit,
        onExportPatch,
        onCompareCommits,
        onOpenLocalReview,
      },
    });

    const row0 = await screen.findByRole("option", { name: /commit-0/ });
    const row2 = screen.getByRole("option", { name: /commit-2/ });

    // 单提交右键默认折叠模式：核心操作｜创建（一级直达）｜改写历史/复制/更多 3 个二级子菜单。
    await fireEvent.contextMenu(row0);
    expect(within(rootMenu()).getAllByRole("menuitem").map((item) => item.querySelector(".context-label")?.textContent)).toEqual([
      "检出此提交",
      "拣选到当前分支",
      "重置当前分支到此提交…",
      "还原此提交…",
      "从此提交新建分支…",
      "在此提交新建标签…",
      "改写历史",
      "复制",
      "更多",
    ]);
    expect(within(rootMenu()).queryByRole("menuitem", { name: "创建" })).toBeNull();
    await fireEvent.click(screen.getByRole("menuitem", { name: /重置当前分支到此提交/ }));
    expect(onResetCommit).toHaveBeenCalledWith(rows[0]);

    await fireEvent.contextMenu(row0);
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "在此提交新建标签…" }));
    expect(onCreateTag).toHaveBeenCalledWith(rows[0]);

    await fireEvent.contextMenu(row0);
    await pickMenuItem(rootMenu(), "改写历史", "创建修复提交");
    expect(onFixupCommit).toHaveBeenCalledWith(rows[0], "fixup!");

    await fireEvent.contextMenu(row0);
    await pickMenuItem(rootMenu(), "更多", "导出补丁文件…");
    expect(onExportPatch).toHaveBeenCalledWith([rows[0].oid]);

    // Ctrl+点击选中两个提交，切到「直接对比」调用 compareFiles(repo, rows[2].oid, rows[0].oid)。
    await fireEvent.click(row2, { ctrlKey: true });
    const directBtn = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-compare-two="direct"]');
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.click(directBtn);
    await waitFor(() => expect(compareFiles).toHaveBeenLastCalledWith("/repo", rows[2].oid, rows[0].oid, 3, expect.any(Number)));

    // 交换方向反转为 rows[0].oid..rows[2].oid。
    await fireEvent.click(document.querySelector("[data-direct-compare-swap]")!);
    await waitFor(() => expect(compareFiles).toHaveBeenLastCalledWith("/repo", rows[0].oid, rows[2].oid, 3, expect.any(Number)));

    // 多选对比头通过紧凑溢出入口打开独立对比弹窗与审阅工作台。
    const moreCompareBtn = document.querySelector<HTMLButtonElement>("[data-union-compare-more]")!;
    expect(moreCompareBtn).toBeTruthy();
    await fireEvent.click(moreCompareBtn);
    await fireEvent.click(screen.getByRole("menuitem", { name: "在独立对比弹窗中打开…" }));
    expect(onCompareCommits).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "commit", oid: rows[0].oid }),
      expect.objectContaining({ kind: "commit", oid: rows[2].oid }),
    );

    // 双提交右键菜单可打开独立对比弹窗与审阅工作台。
    await fireEvent.contextMenu(row0);
    await fireEvent.click(screen.getByRole("menuitem", { name: /在独立对比弹窗中打开/ }));
    expect(onCompareCommits).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "commit", oid: rows[2].oid }),
      expect.objectContaining({ kind: "commit", oid: rows[0].oid }),
    );

    await fireEvent.contextMenu(row0);
    await fireEvent.click(screen.getByRole("menuitem", { name: /在审阅工作台打开此范围/ }));
    expect(onOpenLocalReview).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "commit", oid: rows[2].oid }),
      expect.objectContaining({ kind: "commit", oid: rows[0].oid }),
    );

    // 写入锁（disabled=true）期间，多选「导出补丁文件…」属于只读操作，不被写锁误拦。
    onExportPatch.mockClear();
    await view.rerender({
      ...panelProps(),
      disabled: true,
      onResetCommit,
      onCreateTag,
      onFixupCommit,
      onExportPatch,
      onCompareCommits,
      onOpenLocalReview,
    });
    await fireEvent.contextMenu(row0);
    const exportItem = screen.getByRole("menuitem", { name: "导出补丁文件…" });
    expect(exportItem.getAttribute("aria-disabled")).not.toBe("true");
    await fireEvent.click(exportItem);
    expect(onExportPatch).toHaveBeenCalledWith([rows[0].oid, rows[2].oid]);
  });

  it("DiffView 右键菜单按上下文隐藏无效复制项、收拢变体进复制子菜单、修复仅 onLineHistory 时的分隔线并去除 git log -L", async () => {
    const sampleDiff: DiffResponse = {
      generation: 3,
      path: "src/demo.ts",
      staged: false,
      binary: false,
      text: null,
      summary: "修改",
      additions: 1,
      deletions: 1,
      complete: true,
      truncated: false,
      snapshot: "snap",
      offset: 0,
      totalLines: 3,
      hunks: [{ index: 0, header: "@@ -1,1 +1,1 @@", complete: true, stageable: false, startLine: 0, lineCount: 3 }],
      lines: [
        { kind: "hunk", text: "@@ -1,1 +1,1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
        { kind: "del", text: "-const oldValue = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
        { kind: "add", text: "+const newValue = 2;", oldNo: null, newNo: 1, hunkIndex: 0 },
      ],
    };
    const onLineHistory = vi.fn();
    const { container } = render(DiffView, {
      props: {
        selection: { path: "src/demo.ts", side: "unstaged" },
        diff: sampleDiff,
        error: null,
        loading: false,
        disabled: false,
        readOnly: true,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onLineHistory,
      },
    });

    // 1. 代码行且无文字选区：隐藏「复制选中内容」，主项为「复制此行代码」，其余变体收进「复制 ▸」；
    //    仅传入 onLineHistory 时「查看第 1 行历史」前仍有分隔线且主标签不裸露 git log -L。
    const addRow = container.querySelector<HTMLElement>(".diff-line.add")!;
    await fireEvent.contextMenu(addRow, { clientX: 60, clientY: 60 });
    const menu = rootMenu();
    const labels = within(menu).getAllByRole("menuitem").map((el) => el.querySelector(".context-label")?.textContent);
    expect(labels).toEqual(["复制此行代码", "复制", "查看第 1 行历史"]);
    expect(labels).not.toContain("复制选中内容");
    expect(labels.join(" ")).not.toContain("git log -L");
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1);
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "查看第 1 行历史" }));
    expect(onLineHistory).toHaveBeenCalledWith("src/demo.ts", 1, 1, "new");

    // 2. 非代码行（hunk 头）且无文字选区：隐藏「复制选中内容」与「复制此行代码」，主项退为「复制相对路径」。
    const hunkRow = container.querySelector<HTMLElement>(".diff-line.hunk")!;
    await fireEvent.contextMenu(hunkRow, { clientX: 60, clientY: 60 });
    const hunkLabels = within(rootMenu()).getAllByRole("menuitem").map((el) => el.querySelector(".context-label")?.textContent);
    expect(hunkLabels).toEqual(["复制相对路径", "复制", "查看选中行历史"]);
    expect(hunkLabels).not.toContain("复制选中内容");
    expect(hunkLabels).not.toContain("复制此行代码");
  });

  it("R5 单提交右键默认折叠模式提升「创建」至一级独立分组，平铺模式按功能区分隔线全展开且跳过空分组", async () => {
    /** 将菜单 DOM 按分隔线拆成二维标签数组，同时校验无首尾或连续分隔线。 */
    function menuGroups(menu: HTMLElement): string[][] {
      const children = [...menu.children] as HTMLElement[];
      expect(children.length).toBeGreaterThan(0);
      expect(children[0].getAttribute("role")).not.toBe("separator");
      expect(children[children.length - 1].getAttribute("role")).not.toBe("separator");
      const groups: string[][] = [[]];
      for (const child of children) {
        if (child.getAttribute("role") === "separator") {
          expect(groups[groups.length - 1].length, "不允许连续分隔线").toBeGreaterThan(0);
          groups.push([]);
        } else if (child.getAttribute("role") === "menuitem") {
          groups[groups.length - 1].push(child.querySelector(".context-label")?.textContent ?? "");
        }
      }
      return groups;
    }

    const rootCommit = commit(2, { parents: [], summary: "root-summary" });
    const prev = commit(1, { parents: [rootCommit.oid], summary: "prev-summary" });
    const head = commit(0, { oid: opened.snapshot.branch.headOid!, parents: [prev.oid], summary: "head-summary" });
    historyPage.mockResolvedValue({
      generation: 3,
      commits: [head, prev, rootCommit],
      hasMore: false,
      offset: 0,
      pageSize: 100,
      state: "ok",
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 3,
      commit: oid === head.oid ? head : prev,
      body: oid === head.oid ? "head-summary\n\nhead body" : "prev-summary\n\nprev body",
      root: false,
      merge: false,
      selectedParent: prev.oid,
      files: [],
    }));

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const onNotice = vi.fn();
    const onResetCommit = vi.fn();
    const onCreateTag = vi.fn();
    const onQuickCommitRewrite = vi.fn();
    const onInteractiveRebase = vi.fn();
    const onFixupCommit = vi.fn();
    const onStartBisect = vi.fn();
    const onExportPatch = vi.fn();

    const fullCallbacks = {
      onNotice,
      onResetCommit,
      onCreateTag,
      onQuickCommitRewrite,
      onInteractiveRebase,
      onFixupCommit,
      onStartBisect,
      onExportPatch,
    };

    const view = render(HistoryPanel, {
      props: {
        ...panelProps(),
        ...fullCallbacks,
      },
    });

    const headRow = await screen.findByRole("option", { name: /head-summary/ });
    const prevRow = screen.getByRole("option", { name: /prev-summary/ });
    const rootRow = screen.getByRole("option", { name: /root-summary/ });

    // 1. 默认折叠模式（nested）：HEAD 提交按 头部｜核心｜创建｜子菜单 分组；创建直接一级可点击。
    await fireEvent.contextMenu(headRow);
    const nestedHeadMenu = rootMenu();
    expect(menuGroups(nestedHeadMenu)).toEqual([
      ["修订最近提交…", "撤销最近提交并保留改动"],
      ["检出此提交", "拣选到当前分支", "重置当前分支到此提交…", "还原此提交…"],
      ["从此提交新建分支…", "在此提交新建标签…"],
      ["改写历史", "复制", "更多"],
    ]);
    expect(within(nestedHeadMenu).getByRole("menuitem", { name: "从此提交新建分支…" }).getAttribute("aria-haspopup")).toBeNull();
    expect(within(nestedHeadMenu).getByRole("menuitem", { name: "在此提交新建标签…" }).getAttribute("aria-haspopup")).toBeNull();
    expect(within(nestedHeadMenu).getByRole("menuitem", { name: "改写历史" }).getAttribute("aria-haspopup")).toBe("menu");
    expect(within(nestedHeadMenu).getByRole("menuitem", { name: "复制" }).getAttribute("aria-haspopup")).toBe("menu");
    expect(within(nestedHeadMenu).getByRole("menuitem", { name: "更多" }).getAttribute("aria-haspopup")).toBe("menu");
    await fireEvent.click(within(nestedHeadMenu).getByRole("menuitem", { name: "从此提交新建分支…" }));
    expect(await screen.findByRole("dialog", { name: "从此提交新建分支" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));

    // 2. 平铺模式（flat）HEAD 提交：无二级子菜单，6 个功能区以分隔线完整一级展开。
    await view.rerender({
      ...panelProps(),
      ...fullCallbacks,
      menuMode: "flat",
    });
    await fireEvent.contextMenu(headRow);
    const flatHeadMenu = rootMenu();
    expect(flatHeadMenu.querySelector('[aria-haspopup="menu"]')).toBeNull();
    expect(menuGroups(flatHeadMenu)).toEqual([
      ["修订最近提交…", "撤销最近提交并保留改动"],
      ["检出此提交", "拣选到当前分支", "重置当前分支到此提交…", "还原此提交…"],
      ["从此提交新建分支…", "在此提交新建标签…"],
      ["丢弃此提交…", "从这里交互式变基…"],
      ["创建修复提交", "创建合并修正提交"],
      ["复制提交哈希", "复制短哈希", "复制短哈希与摘要", "复制提交说明", "复制完整提交说明"],
      ["从这里开始二分排查…", "导出补丁文件…"],
    ]);
    expect(within(flatHeadMenu).getByRole("menuitem", { name: "丢弃此提交…" }).classList.contains("danger")).toBe(true);
    await fireEvent.click(within(flatHeadMenu).getByRole("menuitem", { name: "复制提交哈希" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(head.oid));
    expect(onNotice).toHaveBeenLastCalledWith(`已复制提交哈希 ${shortOid(head.oid)}`);

    await fireEvent.contextMenu(headRow);
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "复制短哈希与摘要" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(`${shortOid(head.oid)} ${head.summary}`));

    await fireEvent.contextMenu(headRow);
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "复制提交说明" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(head.summary));

    await fireEvent.contextMenu(headRow);
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "复制完整提交说明" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("head-summary\n\nhead body"));

    // 3. 平铺模式非 HEAD 提交：跳过空头部组、展示「修改此提交说明…」并保持点击回调与禁用原因一致。
    await fireEvent.contextMenu(prevRow);
    const flatPrevMenu = rootMenu();
    expect(menuGroups(flatPrevMenu)).toEqual([
      ["检出此提交", "拣选到当前分支", "重置当前分支到此提交…", "还原此提交…"],
      ["从此提交新建分支…", "在此提交新建标签…"],
      ["修改此提交说明…", "丢弃此提交…", "从这里交互式变基…"],
      ["创建修复提交", "创建合并修正提交"],
      ["复制提交哈希", "复制短哈希", "复制短哈希与摘要", "复制提交说明", "复制完整提交说明"],
      ["从这里开始二分排查…", "导出补丁文件…"],
    ]);
    await fireEvent.click(within(flatPrevMenu).getByRole("menuitem", { name: "修改此提交说明…" }));
    expect(onQuickCommitRewrite).toHaveBeenCalledWith(prev, "reword");

    await fireEvent.contextMenu(prevRow);
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "从这里开始二分排查…" }));
    expect(onStartBisect).toHaveBeenCalledWith(prev);

    await fireEvent.contextMenu(prevRow);
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "导出补丁文件…" }));
    expect(onExportPatch).toHaveBeenCalledWith([prev.oid]);

    // 根提交在平铺模式下禁用原因与折叠模式一致（不可交互式变基、不可丢弃）。
    await fireEvent.contextMenu(rootRow);
    const flatRootMenu = rootMenu();
    const rebaseItem = within(flatRootMenu).getByRole("menuitem", { name: "从这里交互式变基…" });
    expect(rebaseItem.getAttribute("aria-disabled")).toBe("true");
    expect(rebaseItem.title).toContain("根提交");
    const dropItem = within(flatRootMenu).getByRole("menuitem", { name: "丢弃此提交…" });
    expect(dropItem.getAttribute("aria-disabled")).toBe("true");
    expect(dropItem.title).toContain("根提交");
    await fireEvent.keyDown(flatRootMenu, { key: "Escape" });

    // 4. 平铺模式下若改写历史与更多回调均未提供，空分组自动跳过且无冗余分隔线。
    await view.rerender({
      ...panelProps(),
      menuMode: "flat",
      onResetCommit: undefined,
      onCreateTag: undefined,
      onQuickCommitRewrite: undefined,
      onInteractiveRebase: undefined,
      onFixupCommit: undefined,
      onStartBisect: undefined,
      onExportPatch: undefined,
    });
    await fireEvent.contextMenu(prevRow);
    expect(menuGroups(rootMenu())).toEqual([
      ["检出此提交", "拣选到当前分支", "还原此提交…"],
      ["从此提交新建分支…"],
      ["复制提交哈希", "复制短哈希", "复制短哈希与摘要", "复制提交说明", "复制完整提交说明"],
    ]);
    await fireEvent.keyDown(rootMenu(), { key: "Escape" });

    // 5. 多提交选中菜单在平铺模式下保持既有结构不变。
    await fireEvent.click(headRow);
    await fireEvent.click(prevRow, { ctrlKey: true });
    await fireEvent.contextMenu(prevRow);
    expect(menuGroups(rootMenu())).toEqual([
      ["拣选这些提交", "还原这些提交…"],
      ["复制提交哈希"],
    ]);
  });
});

describe("R1 / R14 / R19 引用胶囊、标签操作、外部对比与紧凑头部", () => {
  const labels = [
    { name: "feature/very-long-branch-name-for-login-flow-v2", kind: "branch" as const, current: true },
    { name: "release", kind: "branch" as const, current: false },
    { name: "v1.0", kind: "tag" as const, current: false },
    { name: "v1.1", kind: "tag" as const, current: false },
  ];

  function setup(
    extra: Record<string, unknown> = {},
    files = [{ path: "notes.txt", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    rowLabels = labels,
  ) {
    const row = commit(0, { labels: rowLabels });
    historyPage.mockResolvedValue({ generation: 3, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [row] });
    commitDetail.mockResolvedValue({ generation: 3, commit: row, body: "", root: false, merge: false, selectedParent: row.parents[0], files });
    commitFileDiff.mockResolvedValue({ ...diff, path: "notes.txt" });
    const props = { ...panelProps(), onNotice: vi.fn(), onSnapshot: vi.fn(), ...extra };
    render(HistoryPanel, { props });
    return { row, props };
  }

  it("列表行首个引用完整显示（过长时中间省略），标签直接显示，其余折叠为 +N，可用菜单展开全部", async () => {
    setup();
    const option = await screen.findByRole("option", { name: /commit-0/ });
    const pills = option.querySelectorAll<HTMLElement>(".ref-pill");
    expect([...pills].map((pill) => pill.getAttribute("data-ref-pill"))).toEqual([
      "feature/very-long-branch-name-for-login-flow-v2",
      "v1.0",
      "v1.1",
    ]);
    expect(pills[0].classList.contains("lead")).toBe(true);
    expect(pills[0].textContent).toContain("…");
    expect(pills[0].getAttribute("title")).toContain("feature/very-long-branch-name-for-login-flow-v2");
    const more = option.querySelector<HTMLButtonElement>("[data-ref-more]")!;
    expect(more.textContent).toBe("+1");
    expect(more.getAttribute("aria-label")).toContain("release");
    await fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "提交的全部引用" });
    const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim());
    expect(items).toEqual([expect.stringContaining("release")]);
  });

  it("列表行标签不折叠：标签胶囊直接可点开标签操作且不选中该行，多出的标签与其余引用仍进 +N", async () => {
    const onRevealTag = vi.fn();
    const rowLabels = [
      { name: "master", kind: "branch" as const, current: true },
      { name: "release", kind: "branch" as const, current: false },
      { name: "v2.0", kind: "tag" as const, current: false },
      { name: "v2.0.1", kind: "tag" as const, current: false },
      { name: "v2.0.2", kind: "tag" as const, current: false },
    ];
    setup({ onRevealTag }, undefined, rowLabels);
    const option = await screen.findByRole("option", { name: /commit-0/ });
    expect([...option.querySelectorAll<HTMLElement>(".ref-pill")].map((pill) => pill.getAttribute("data-ref-pill"))).toEqual([
      "master",
      "v2.0",
      "v2.0.1",
    ]);
    const more = option.querySelector<HTMLButtonElement>("[data-ref-more]")!;
    expect(more.textContent).toBe("+2");
    expect(more.getAttribute("aria-label")).toContain("release、v2.0.2");

    const tagPill = option.querySelector<HTMLButtonElement>('[data-ref-pill="v2.0"]')!;
    expect(tagPill.tagName).toBe("BUTTON");
    // 按住 Ctrl 点击只打开标签操作，不冒泡成整行的选中（否则该行会被摘出选中）。
    await fireEvent.click(tagPill, { ctrlKey: true });
    expect(option.getAttribute("aria-selected"), "点标签胶囊不冒泡成整行的选中").toBe("true");
    const tagMenu = screen.getByRole("menu", { name: "标签 v2.0 的操作" });
    await fireEvent.click(within(tagMenu).getByRole("menuitem", { name: "在标签视图中查看" }));
    expect(onRevealTag).toHaveBeenCalledWith("v2.0");

    // 折叠的标签仍在 +N 菜单里，带标签操作子菜单。
    await fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "提交的全部引用" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent?.trim())).toEqual([expect.stringContaining("release"), expect.stringContaining("v2.0.2")]);
    expect(items[1].getAttribute("aria-haspopup")).toBe("menu");
  });

  it("列表行首个引用本身是标签时计入直接显示的标签数，多出的标签折叠", async () => {
    const rowLabels = [
      { name: "v3.0", kind: "tag" as const, current: false },
      { name: "v3.0.1", kind: "tag" as const, current: false },
      { name: "v3.0.2", kind: "tag" as const, current: false },
    ];
    setup({}, undefined, rowLabels);
    const option = await screen.findByRole("option", { name: /commit-0/ });
    const pills = option.querySelectorAll<HTMLElement>(".ref-pill");
    expect([...pills].map((pill) => pill.getAttribute("data-ref-pill"))).toEqual(["v3.0", "v3.0.1"]);
    expect(pills[0].classList.contains("lead")).toBe(true);
    const more = option.querySelector<HTMLButtonElement>("[data-ref-more]")!;
    expect(more.textContent).toBe("+1");
    expect(more.getAttribute("aria-label")).toContain("v3.0.2");
  });

  it("标签胶囊可交互：检出标签（说明游离 HEAD）、基于标签新建分支（起点显示标签名）、新建工作区与在标签视图中查看交给外壳", async () => {
    const onRevealTag = vi.fn();
    const onCreateBranchFrom = vi.fn();
    checkoutCommit.mockResolvedValue({ ...opened.snapshot, generation: 4 });
    const { row, props } = setup({ onRevealTag, onCreateBranchFrom });
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-0" })).toBeTruthy());
    // 列表折叠了部分引用，详情直接铺开；标签胶囊是可聚焦的按钮。
    const tagPill = document.querySelector<HTMLButtonElement>('.commit-byline [data-ref-pill="v1.0"]')!;
    expect(tagPill.tagName).toBe("BUTTON");
    await fireEvent.click(tagPill);
    let menu = screen.getByRole("menu", { name: "标签 v1.0 的操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      "在标签视图中查看",
      "检出此标签…",
      "基于此标签新建分支…",
      "基于此标签新建工作区…",
      "复制标签名",
    ]);
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "基于此标签新建工作区…" }));
    expect(onCreateBranchFrom).toHaveBeenCalledWith({ oid: row.oid, label: "标签 v1.0", tag: "v1.0", worktree: true });

    await fireEvent.click(tagPill);
    menu = screen.getByRole("menu", { name: "标签 v1.0 的操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "在标签视图中查看" }));
    expect(onRevealTag).toHaveBeenCalledWith("v1.0");

    await fireEvent.click(tagPill);
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "检出此标签…" }));
    const dialog = await screen.findByRole("dialog", { name: "检出标签" });
    expect(dialog.textContent).toContain("游离 HEAD");
    await fireEvent.click(within(dialog).getByRole("button", { name: "检出" }));
    await waitFor(() => expect(checkoutCommit).toHaveBeenCalledWith("/repo", row.oid, 3, 1));
    await waitFor(() => expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("已检出标签 v1.0")));
  });

  it("右键标签胶囊打开标签操作（不冒泡成提交菜单）；行菜单（键盘可达）也列出提交上的标签子菜单", async () => {
    const onCreateBranchFrom = vi.fn();
    setup({ onCreateBranchFrom });
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-0" })).toBeTruthy());
    await fireEvent.contextMenu(document.querySelector<HTMLButtonElement>('.commit-byline [data-ref-pill="v1.0"]')!, { clientX: 20, clientY: 20 });
    let menu = screen.getByRole("menu", { name: "标签 v1.0 的操作" });
    expect(within(menu).getByRole("menuitem", { name: "检出此标签…" })).toBeTruthy();
    expect(screen.queryByRole("menu", { name: /提交 .* 的操作/ })).toBeNull();
    await fireEvent.keyDown(menu, { key: "Escape" });

    const option = await screen.findByRole("option", { name: /commit-0/ });
    await fireEvent.contextMenu(option);
    menu = screen.getByRole("menu", { name: /提交 .* 的操作/ });
    const tagItems = within(menu).getAllByRole("menuitem").filter((item) => item.textContent?.trim().startsWith("标签 "));
    expect(tagItems.map((item) => item.textContent?.trim())).toEqual(["标签 v1.0", "标签 v1.1"]);
    expect(tagItems[0].getAttribute("aria-haspopup")).toBe("menu");
  });

  it("没有外壳接管时，基于标签新建分支用面板内表单，起点显示标签名并以提交 oid 创建", async () => {
    createBranchFrom.mockResolvedValue({ generation: 4, branches: [], snapshot: { ...opened.snapshot, generation: 4 } });
    const { row } = setup();
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-0" })).toBeTruthy());
    await fireEvent.click(document.querySelector<HTMLButtonElement>('.commit-byline [data-ref-pill="v1.1"]')!);
    const menu = screen.getByRole("menu", { name: "标签 v1.1 的操作" });
    expect(within(menu).queryByRole("menuitem", { name: /新建工作区/ })).toBeNull();
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "基于此标签新建分支…" }));
    const dialog = await screen.findByRole("dialog", { name: /基于标签 v1.1新建分支/ });
    expect(dialog.textContent).toContain("起点：标签 v1.1");
    await fireEvent.input(within(dialog).getByLabelText("分支名称"), { target: { value: "hotfix" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "创建并切换" }));
    await waitFor(() => expect(createBranchFrom).toHaveBeenCalledWith("/repo", "hotfix", row.oid, true, 3, 1));
  });

  it("提交详情文件行可用外部对比工具查看：发出 oldRev=父提交、newRev=本提交", async () => {
    const onOpenExternalDiff = vi.fn();
    const { row } = setup({ onOpenExternalDiff });
    await waitFor(() => expect(document.querySelector(".history-files .file-row")).toBeTruthy());
    await fireEvent.contextMenu(document.querySelector<HTMLElement>(".history-files .file-row")!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "用外部对比工具查看" }));
    expect(onOpenExternalDiff).toHaveBeenCalledWith({ path: "notes.txt", oldPath: null, oldRev: row.parents[0], newRev: row.oid, toolId: null });
  });

  describe("R11：历史详情外部对比入口与其他入口一致（工具名、用…对比、未配置置灰）", () => {
    const empty = () => ({ presetId: null, executable: "", args: [] });
    const configWith = (tools: Array<{ id: string; name: string; executable: string }>) => ({
      editor: empty(),
      terminal: empty(),
      diffTool: empty(),
      mergeTool: empty(),
      tools: tools.map((tool) => ({ ...tool, kind: "diffTool" as const, presetId: null, args: [] })),
      defaults: tools.length > 0 ? { diffTool: tools[0].id } : {},
      repoDefaults: {},
    });

    it("主项显示默认工具名，「用…对比」子菜单透传 toolId", async () => {
      const onOpenExternalDiff = vi.fn();
      const { row } = setup({
        onOpenExternalDiff,
        externalTools: {
          repoKey: "/repo",
          config: configWith([
            { id: "bc", name: "Beyond Compare", executable: "C:/BCompare.exe" },
            { id: "meld", name: "Meld", executable: "C:/Meld.exe" },
          ]),
        },
      });
      await waitFor(() => expect(document.querySelector(".history-files .file-row")).toBeTruthy());
      await fireEvent.contextMenu(document.querySelector<HTMLElement>(".history-files .file-row")!);
      await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "用 Beyond Compare 对比" }));
      expect(onOpenExternalDiff).toHaveBeenLastCalledWith({
        path: "notes.txt",
        oldPath: null,
        oldRev: row.parents[0],
        newRev: row.oid,
        toolId: null,
      });

      await fireEvent.contextMenu(document.querySelector<HTMLElement>(".history-files .file-row")!);
      await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "用 Meld 对比" }));
      expect(onOpenExternalDiff).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "notes.txt", oldRev: row.parents[0], newRev: row.oid, toolId: "meld" }),
      );
    });

    it("未配置对比工具时不在顶层灰显占位，避免撑长菜单", async () => {
      const onOpenExternalDiff = vi.fn();
      const onOpenSettings = vi.fn();
      setup({ onOpenExternalDiff, externalTools: { repoKey: "/repo", config: configWith([]), onOpenSettings } });
      await waitFor(() => expect(document.querySelector(".history-files .file-row")).toBeTruthy());
      await fireEvent.contextMenu(document.querySelector<HTMLElement>(".history-files .file-row")!);
      expect(within(rootMenu()).queryByRole("menuitem", { name: /外部对比工具/ })).toBeNull();
      expect(onOpenExternalDiff).not.toHaveBeenCalled();
    });
  });

  it("新增文件只有一侧时外部对比不可用并说明原因", async () => {
    setup({ onOpenExternalDiff: vi.fn() }, [{ path: "new.txt", originalPath: null, status: "added", additions: 1, deletions: 0 }]);
    await waitFor(() => expect(document.querySelector(".history-files .file-row")).toBeTruthy());
    await fireEvent.contextMenu(document.querySelector<HTMLElement>(".history-files .file-row")!);
    const item = screen.getByRole("menuitem", { name: /用外部对比工具查看/ });
    expect(item.getAttribute("aria-disabled") === "true" || item.hasAttribute("disabled")).toBe(true);
  });

  it("历史详情头部可收起为单行标题，作者行隐藏、列表未写全的引用保留，再展开恢复", async () => {
    setup();
    await waitFor(() => expect(screen.getByRole("heading", { name: "commit-0" })).toBeTruthy());
    const fold = screen.getByRole("button", { name: "收起提交信息" });
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".commit-byline")).toBeTruthy();
    await fireEvent.click(fold);
    expect(document.querySelector(".commit-author")).toBeNull();
    // 列表折叠成 +N 的引用收起后仍读得到。
    expect(document.querySelectorAll("[data-folded-refs] .ref-pill").length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "commit-0" }).classList.contains("folded")).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "展开提交信息" }));
    expect(document.querySelector(".commit-byline")).toBeTruthy();
  });
});

describe("约定式提交前缀", () => {
  it("拆出类型、范围与正文，拼回去与原说明一致", () => {
    expect(commitPrefix("fix(ui): align rows")).toEqual({ type: "fix", scope: "(ui):", rest: "align rows", tone: "fix" });
    expect(commitPrefix("refactor(sync)!: drop v1")).toEqual({ type: "refactor", scope: "(sync)!:", rest: "drop v1", tone: "change" });
    expect(commitPrefix("chore: 发布 0.3.95")?.rest).toBe("发布 0.3.95");
  });

  it("普通句子、未知类型、没有正文或合并提交都不着色", () => {
    for (const text of ["Note: keep this", "修复: 中文前缀", "fix:", "fix without colon", "Merge branch 'fix: x'", ""]) {
      expect(commitPrefix(text), text).toBeNull();
    }
  });
});
