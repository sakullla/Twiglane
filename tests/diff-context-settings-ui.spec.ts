import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadDiff: vi.fn(),
  commitFileDiff: vi.fn(),
  commitWorktreeFileDiff: vi.fn(),
  remoteSshSettings: vi.fn(),
  changeRequestInstances: vi.fn(),
  setRepoAutolinks: vi.fn(),
  remoteHasCapability: vi.fn((_repo: string, _cap: string) => true),
  remoteHasFeature: vi.fn((_repo: string, _feat: string) => true),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks,
  appVersion: () => Promise.resolve("0.3.87"),
  pickFile: vi.fn(),
  remoteHasCapability: mocks.remoteHasCapability,
  remoteHasFeature: mocks.remoteHasFeature,
}));

import DiffView from "../src/lib/components/DiffView.svelte";
import MultiFileDiff from "../src/lib/components/MultiFileDiff.svelte";
import CommitDiffList from "../src/lib/components/CommitDiffList.svelte";
import {
  DIFF_CONTEXT_CHOICES,
  clearDiffFilterRules,
  diffPrefs,
  hasCustomDiffFilters,
  parseStoredDiffPrefs,
  resetDiffPrefs,
  setContextLines,
  setHideWhitespaceOnly,
  setShowWhitespace,
} from "../src/lib/diff-prefs.svelte";
import { analyzeDiffSpecials, buildExpandedDiffLines, filterDiffHunks, parseHunkRange, toSideRows } from "../src/lib/diff";
import type { CommitDetail, DiffResponse, FileRow, OpenedRepository } from "../src/lib/types";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

const KEY = "twiglane.diffPrefs";

function stored(): unknown {
  return JSON.parse(localStorage.getItem(KEY) ?? "{}");
}

const DEFAULT_PREFS = {
  showWhitespace: false,
  hideWhitespaceOnly: false,
  whitespaceMode: "eol",
  ignoreBlankLines: false,
  ignoreCase: false,
  contextLines: 3,
};
/** 落盘格式带版本号：2 起默认忽略换行符差异。 */
const STORED_DEFAULT = { version: 2, ...DEFAULT_PREFS };

function sampleDiff(path = "src/app.ts", staged = false): DiffResponse {
  return {
    generation: 3,
    path,
    staged,
    binary: false,
    text: null,
    summary: "",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap-1",
    offset: 0,
    totalLines: 4,
    hunks: [{ index: 0, header: "@@ -1,3 +1,3 @@", complete: true, stageable: true, startLine: 0, lineCount: 4 }],
    lines: [
      { kind: "hunk", text: "@@ -1,3 +1,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "context", text: " const a = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
      { kind: "del", text: "-const b = 2;", oldNo: 2, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+const b = 3;", oldNo: null, newNo: 2, hunkIndex: 0 },
    ],
  };
}

function makeOpened(): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 3,
    draft: "",
    watchDegraded: false,
    snapshot: {
      generation: 3,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: "a".repeat(40),
        upstream: null,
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

beforeEach(() => {
  localStorage.clear();
  resetDiffPrefs();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => sampleDiff(path, staged));
  mocks.commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string | null, path: string) => sampleDiff(path, false));
  mocks.remoteSshSettings.mockResolvedValue({ enabled: false, targets: [] });
  mocks.changeRequestInstances.mockResolvedValue([]);
  mocks.setRepoAutolinks.mockImplementation(async (_repo: string, rules: unknown) => rules);
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

function baseProps(extra: Record<string, unknown> = {}) {
  return {
    selection: { path: "src/app.ts", side: "unstaged" as const },
    diff: sampleDiff(),
    error: null,
    loading: false,
    disabled: false,
    fullFile: false,
    onFullFile: vi.fn(),
    onStageHunk: vi.fn(),
    onLoadMore: vi.fn(),
    ...extra,
  };
}

describe("DiffView 上下文行数工具菜单与 R2/R8 护栏", () => {
  it("过滤后保留原始块索引，损坏的偏好退回默认，旧版远端退回 3 行", async () => {
    await runSteps([
      ["旧版 SSH 远端缺少 diff_options 特性时禁用非 3 行档位并展示升级提示（R7）", async () => {
        const reason = "远端组件版本过旧，请升级后使用自定义上下文行数";
        render(DiffView, { props: baseProps({ contextDisabledReason: reason }) });

        await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
        const dialog = screen.getByRole("dialog", { name: "差异工具" });
        const ctxGroup = within(dialog).getByRole("group", { name: "上下文行数" });
        expect(within(ctxGroup).getByRole("button", { name: "1 行" }).hasAttribute("disabled")).toBe(true);
        expect(within(ctxGroup).getByRole("button", { name: "3 行（默认）" }).hasAttribute("disabled")).toBe(false);
        expect(within(ctxGroup).getByRole("button", { name: "6 行" }).hasAttribute("disabled")).toBe(true);
        expect(within(ctxGroup).getByRole("button", { name: "15 行" }).hasAttribute("disabled")).toBe(true);
        expect(dialog.querySelector("[data-diff-context-note]")?.textContent).toContain(reason);
      }],
      ["MultiFileDiff 响应式透传 diffAlgorithm 与 diffPrefs.contextLines，旧版远端回退默认", async () => {
        let seq = 1;
        const rows: FileRow[] = [
          {
            path: "src/a.ts",
            originalPath: null,
            staged: "none",
            unstaged: "modified",
            untracked: false,
            unmerged: false,
            side: "unstaged",
          },
        ];
        const props = {
          opened: makeOpened(),
          rows,
          focus: { path: "src/a.ts", side: "unstaged" as const },
          nav: { index: 0, total: 1, prevReason: "首", nextReason: "尾", onPrev: vi.fn(), onNext: vi.fn() },
          disabled: false,
          fullFile: false,
          fullContext: 1_000_000,
          stageCount: 1,
          unstageCount: 0,
          discardCount: 1,
          conflictCount: 0,
          nextId: () => seq++,
          onFocus: vi.fn(),
          onStale: vi.fn(),
          onStageHunk: vi.fn(),
          onFullFile: vi.fn(),
          onFileHistory: vi.fn(),
          onStage: vi.fn(),
          onUnstage: vi.fn(),
          onDiscard: vi.fn(),
          diffAlgorithm: "histogram" as const,
        };
        setContextLines(6);
        const view = render(MultiFileDiff, { props });

        await waitFor(() => expect(mocks.loadDiff).toHaveBeenCalled());
        const firstCall = mocks.loadDiff.mock.calls.at(-1)!;
        expect(firstCall[8]).toBe(6);
        expect(firstCall[10]).toBe("histogram");

        // 修改 diffPrefs.contextLines 触发重新读取
        setContextLines(15);
        await waitFor(() => expect(mocks.loadDiff.mock.calls.at(-1)?.[8]).toBe(15));
        expect(mocks.loadDiff.mock.calls.at(-1)?.[10]).toBe("histogram");

        // 传入旧版远端降级原因时回退默认（不传非默认 context / algorithm）
        await view.rerender({ ...props, contextDisabledReason: "远端组件版本过旧，请升级后使用" });
        await waitFor(() => expect(mocks.loadDiff.mock.calls.length).toBeGreaterThanOrEqual(3));
        const degradedCall = mocks.loadDiff.mock.calls.at(-1)!;
        expect(degradedCall[8]).toBeUndefined();
        expect(degradedCall[10]).toBeUndefined();
      }],
      ["CommitDiffList 默认保持 8 参数签名，非默认算法或上下文时透传并响应式重读", async () => {
        let seq = 1;
        const detail: CommitDetail = {
          generation: 3,
          commit: {
            oid: "b".repeat(40),
            summary: "feat: demo",
            authorName: "Dev",
            authorEmail: "dev@example.com",
            authoredAt: 1_700_000_000,
            parents: ["a".repeat(40)],
            labels: [],
          },
          body: "",
          root: false,
          merge: false,
          selectedParent: "a".repeat(40),
          files: [{ path: "src/a.ts", originalPath: null, status: "modified" }],
        };
        const base = {
          opened: makeOpened(),
          detail,
          parent: "a".repeat(40),
          disabled: false,
          nextId: () => seq++,
          onGeneration: vi.fn(),
          onFailure: vi.fn(),
        };

        const view = render(CommitDiffList, { props: base });
        await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalledTimes(1));
        expect(mocks.commitFileDiff.mock.calls[0]).toHaveLength(8);

        // 切换上下文到 6 行
        setContextLines(6);
        await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalledTimes(2));
        expect(mocks.commitFileDiff.mock.calls[1]?.[8]).toBe(6);

        // 切换 Diff 算法到 patience
        await view.rerender({ ...base, diffAlgorithm: "patience" });
        await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalledTimes(3));
        expect(mocks.commitFileDiff.mock.calls[2]?.[8]).toBe(6);
        expect(mocks.commitFileDiff.mock.calls[2]?.[10]).toBe("patience");
      }],
      ["存储写不进去时只在本次会话生效，不抛错也不回滚", () => {
        vi.stubGlobal("localStorage", {
          getItem: () => null,
          setItem: () => {
            throw new Error("quota exceeded");
          },
          removeItem: () => {},
          clear: () => {},
        });
        try {
          expect(() => setShowWhitespace(true)).not.toThrow();
          expect(diffPrefs.showWhitespace).toBe(true);
          expect(() => setHideWhitespaceOnly(true)).not.toThrow();
          expect(diffPrefs.hideWhitespaceOnly).toBe(true);
        } finally {
          vi.unstubAllGlobals();
        }
        // 写失败时存下的还是打开设置前的那一份，会话里的值却已经生效。
        expect(stored()).toEqual(STORED_DEFAULT);
        // 存储恢复后下一次修改照常落盘。
        setHideWhitespaceOnly(false);
        expect(stored()).toEqual({ ...STORED_DEFAULT, showWhitespace: true });
      }],
      ["读取失败或内容坏掉时退回默认值，并兼容旧版本仅两字段的存储格式", () => {
        expect(parseStoredDiffPrefs(null)).toEqual(DEFAULT_PREFS);
        expect(parseStoredDiffPrefs("")).toEqual(DEFAULT_PREFS);
        expect(parseStoredDiffPrefs("{坏掉的 JSON")).toEqual(DEFAULT_PREFS);
        expect(parseStoredDiffPrefs("[1,2,3]")).toEqual(DEFAULT_PREFS);
        // 只认真正的 true：字符串 "true"、1 都不算用户打开过。
        expect(parseStoredDiffPrefs('{"showWhitespace":"true","hideWhitespaceOnly":1}')).toEqual(DEFAULT_PREFS);
        expect(parseStoredDiffPrefs('{"showWhitespace":true}')).toEqual({ ...DEFAULT_PREFS, showWhitespace: true });
        // 旧版本存下的 "none" 只是当时的默认值：迁到新默认；新版本里用户主动关掉的保持关闭。
        expect(parseStoredDiffPrefs('{"whitespaceMode":"none"}')).toEqual(DEFAULT_PREFS);
        expect(parseStoredDiffPrefs('{"version":2,"whitespaceMode":"none"}')).toEqual({ ...DEFAULT_PREFS, whitespaceMode: "none" });
        expect(parseStoredDiffPrefs('{"hideWhitespaceOnly":true}')).toEqual({
          ...DEFAULT_PREFS,
          hideWhitespaceOnly: true,
          whitespaceMode: "all",
        });
        expect(parseStoredDiffPrefs('{"version":2,"contextLines":99}')).toEqual(DEFAULT_PREFS);
        expect(parseStoredDiffPrefs('{"version":2,"contextLines":"6"}')).toEqual(DEFAULT_PREFS);
      }],
      ["支持差异上下文行数（1/3/6/15）持久化、非法值拦截与恢复默认", () => {
        expect(DIFF_CONTEXT_CHOICES).toEqual([1, 3, 6, 15]);
        expect(hasCustomDiffFilters(diffPrefs)).toBe(false);

        setContextLines(6);
        expect(diffPrefs.contextLines).toBe(6);
        expect(hasCustomDiffFilters(diffPrefs)).toBe(true);
        expect(stored()).toEqual({ ...STORED_DEFAULT, contextLines: 6 });
        expect(parseStoredDiffPrefs(localStorage.getItem(KEY))).toEqual({ ...DEFAULT_PREFS, contextLines: 6 });

        setContextLines(15);
        expect(diffPrefs.contextLines).toBe(15);
        expect(parseStoredDiffPrefs(localStorage.getItem(KEY)).contextLines).toBe(15);

        clearDiffFilterRules();
        expect(diffPrefs.contextLines).toBe(3);
        expect(hasCustomDiffFilters(diffPrefs)).toBe(false);
        expect(stored()).toEqual(STORED_DEFAULT);
      }],
      ["识别 LF ↔ CRLF 变化与 BOM 变化，并支持按规则过滤改动块", () => {
        const lines = [
          { kind: "hunk", text: "@@ -1,2 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
          { kind: "del", text: "-const a = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
          { kind: "add", text: "+const a = 1;", oldNo: null, newNo: 1, hunkIndex: 0, eol: "crlf" as const },
          { kind: "hunk", text: "@@ -5,1 +5,2 @@", oldNo: null, newNo: null, hunkIndex: 1 },
          { kind: "add", text: "+   ", oldNo: null, newNo: 5, hunkIndex: 1, eol: "crlf" as const },
          { kind: "hunk", text: "@@ -10,1 +11,1 @@", oldNo: null, newNo: null, hunkIndex: 2 },
          { kind: "del", text: "-SELECT * FROM users", oldNo: 10, newNo: null, hunkIndex: 2 },
          { kind: "add", text: "+select * from users", oldNo: null, newNo: 11, hunkIndex: 2 },
        ];
        const specials = analyzeDiffSpecials(lines);
        expect(specials.eolLabel).toBe("LF → 混合");
        expect(specials.eolOnlyHunks).toBe(1);
        expect(specials.bomChanged).toBe(false);

        expect([...filterDiffHunks(lines, { whitespaceMode: "eol", ignoreBlankLines: false, ignoreCase: false }).hunks]).toEqual([0]);
        expect([...filterDiffHunks(lines, { whitespaceMode: "none", ignoreBlankLines: true, ignoreCase: false }).hunks]).toEqual([1]);
        expect([...filterDiffHunks(lines, { whitespaceMode: "none", ignoreBlankLines: false, ignoreCase: true }).hunks]).toEqual([2]);
        expect([...filterDiffHunks(lines, { whitespaceMode: "eol", ignoreBlankLines: false, ignoreCase: true }).hunks]).toEqual([0, 2]);
      }],
      ["按段展开折叠上下文生成首尾与块间展开条，并保留原始块索引与并排跨栏行", () => {
        expect(parseHunkRange("@@ -10,2 +10,3 @@ fn demo")).toMatchObject({
          oldStart: 10,
          oldCount: 2,
          newStart: 10,
          newCount: 3,
          beforeOffset: 0,
          afterOffset: -1,
          gapBeforeEnd: 9,
          gapAfterStart: 13,
        });

        const base = [
          { kind: "hunk", text: "@@ -10,2 +10,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
          { kind: "context", text: " a", oldNo: 10, newNo: 10, hunkIndex: 0 },
          { kind: "add", text: "+b", oldNo: null, newNo: 11, hunkIndex: 0 },
          { kind: "context", text: " c", oldNo: 11, newNo: 12, hunkIndex: 0 },
          { kind: "hunk", text: "@@ -20,2 +21,2 @@", oldNo: null, newNo: null, hunkIndex: 1 },
          { kind: "context", text: " x", oldNo: 20, newNo: 21, hunkIndex: 1 },
          { kind: "context", text: " y", oldNo: 21, newNo: 22, hunkIndex: 1 },
        ];
        const origin = [2, 3, 4, 5, 6, 7, 8];

        const initial = buildExpandedDiffLines(base, origin, new Map(), null, true);
        expect(initial[0].kind).toBe("expand");
        expect(initial[0].expand).toMatchObject({ position: "top", startNew: 1, endNew: 9, remaining: 9 });
        expect(initial[1]).toMatchObject({ kind: "hunk", originIndex: 2 });

        const between = initial.find((line) => line.expand?.position === "between");
        expect(between?.expand).toMatchObject({ startNew: 13, endNew: 20, oldOffset: -1, remaining: 8 });
        const bottom = initial.find((line) => line.expand?.position === "bottom");
        expect(bottom?.expand).toMatchObject({ startNew: 23, endNew: null, oldOffset: -1, remaining: null });

        const expanded = buildExpandedDiffLines(
          base,
          origin,
          new Map([
            [13, "mid-13"],
            [14, "mid-14"],
          ]),
          22,
          true,
        );
        const inserted = expanded.filter((line) => line.expanded);
        expect(inserted).toEqual([
          expect.objectContaining({ kind: "context", text: " mid-13", oldNo: 12, newNo: 13, hunkIndex: null, originIndex: null, expanded: true }),
          expect.objectContaining({ kind: "context", text: " mid-14", oldNo: 13, newNo: 14, hunkIndex: null, originIndex: null, expanded: true }),
        ]);
        // 已知总行数 22 时不再显示底部展开条。
        expect(expanded.some((line) => line.expand?.position === "bottom")).toBe(false);
        // 并排视图把展开条映射为跨两栏行且不显示块暂存按钮。
        const side = toSideRows(expanded);
        expect(side.some((row) => row.span && row.left?.kind === "expand" && !row.showStage)).toBe(true);
      }],
    ]);
  }, 8 * STEP_TIMEOUT);
});
