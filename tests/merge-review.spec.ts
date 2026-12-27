import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import type { BranchRecord, MergePreview, OpenedRepository } from "../src/lib/types";

const commitDetail = vi.hoisted(() => vi.fn());
const commitFileDiff = vi.hoisted(() => vi.fn());
const compareFileDiff = vi.hoisted(() => vi.fn());
const commitBranches = vi.hoisted(() => vi.fn());
const mergeSession = vi.hoisted(() => vi.fn());
const branchState = vi.hoisted(() => vi.fn());
const mergePreview = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { commitDetail, commitFileDiff, compareFileDiff, commitBranches, mergeSession, branchState, mergePreview },
}));

import MergePanel from "../src/lib/components/MergePanel.svelte";
import MergeReview from "../src/lib/components/MergeReview.svelte";
import MergeSetup from "../src/lib/components/MergeSetup.svelte";

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  draft: "",
  watchDegraded: false,
  snapshot: {
    generation: 4,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      liveRemoteChecked: true,
      remoteCheckedAtMs: 1,
      remoteCheckStale: false,
    },
    files: [],
  },
} as OpenedRepository;

const commitA = { oid: "c".repeat(40), parents: ["b".repeat(40)], summary: "加上登录页", authorName: "Ada", authorEmail: "a@x", authoredAt: 1, labels: [] };
const commitB = { oid: "d".repeat(40), parents: ["c".repeat(40)], summary: "修复登录跳转", authorName: "Grace", authorEmail: "g@x", authoredAt: 2, labels: [] };

function preview(extra: Partial<MergePreview> = {}): MergePreview {
  return {
    generation: 4,
    source: "feature",
    target: "main",
    headOid: "a".repeat(40),
    dirty: false,
    localPaths: [],
    canStart: true,
    operation: "none",
    note: "",
    current: "main",
    needsSwitch: false,
    incoming: 120,
    outgoing: 1,
    upToDate: false,
    fastForward: false,
    commits: [commitA, commitB],
    files: [
      { path: "src/login.ts", originalPath: null, status: "added" },
      { path: "src/app.ts", originalPath: null, status: "modified" },
    ],
    filesTotal: 2,
    conflictCheck: "conflicts",
    conflictPaths: ["src/app.ts"],
    blocker: null,
    baseOid: "1".repeat(40),
    sourceOid: "2".repeat(40),
    ...extra,
  } as MergePreview;
}

function diffOf(path: string) {
  return {
    generation: 4, path, staged: false, binary: false, text: null, summary: "", additions: 1, deletions: 0,
    complete: true, truncated: false, snapshot: "s", offset: 0, totalLines: 2,
    hunks: [{ index: 0, header: "@@ -0,0 +1 @@", complete: true, stageable: false, startLine: 0, lineCount: 2 }],
    lines: [
      { kind: "hunk", text: "@@ -0,0 +1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+export const login = true;", oldNo: null, newNo: 1, hunkIndex: 0 },
    ],
  };
}

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function restoreClipboard() {
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
}

function renderReview(extra: Partial<MergePreview> = {}) {
  return render(MergeReview, {
    props: { opened, preview: preview(extra), disabled: false, nextId: () => 1, onGeneration: vi.fn(), onFailure: vi.fn() },
  });
}

const branches: BranchRecord[] = [
  { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
  { name: "feature", remote: false, current: false, upstream: null, worktree: null },
  { name: "release", remote: false, current: false, upstream: null, worktree: null },
  { name: "origin/main", remote: true, current: false, upstream: null, worktree: null },
];

function renderSetup(options: {
  preview?: MergePreview | null;
  previewing?: boolean;
  previewError?: string | null;
  source?: string;
  target?: string;
  current?: string;
  mode?: "merge" | "rebase" | "ff-only";
} = {}) {
  const utils = render(MergeSetup, {
    props: {
      opened,
      nextId: () => 1,
      onGeneration: vi.fn(),
      onFailure: vi.fn(),
      branches,
      mainBranches: ["main"],
      current: options.current ?? "main",
      source: options.source ?? "feature",
      target: options.target ?? "main",
      mode: options.mode ?? "merge",
      message: "Merge branch 'feature' into main",
      preview: options.preview === undefined ? preview() : options.preview,
      previewing: options.previewing ?? false,
      previewError: options.previewError ?? null,
      blocked: false,
      onSource: vi.fn(),
      onTarget: vi.fn(),
      onSwap: vi.fn(),
      onPick: vi.fn(),
      onMode: vi.fn(),
      onMessage: vi.fn(),
      onRecheck: vi.fn(),
      onOpenStash: vi.fn(),
      onOpenChanges: vi.fn(),
    },
  });
  return utils;
}

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
let short = true;
const listeners = new Set<() => void>();

function renderPanel() {
  return render(MergePanel, {
    props: {
      opened,
      initialSource: "feature",
      initialTarget: "main",
      disabled: false,
      nextId: () => 1,
      onSnapshot: vi.fn(),
      onGeneration: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onOpenStash: vi.fn(),
    },
  });
}

/** 合并审阅的默认响应。 */
function prepareReview() {
  resetCodePrefs();
  commitDetail.mockReset();
  commitFileDiff.mockReset();
  compareFileDiff.mockReset();
  mergeSession.mockReset();
  branchState.mockReset();
  mergePreview.mockReset();
  commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
    generation: 4,
    commit: oid === commitA.oid ? commitA : commitB,
    body: "加上登录页\n\n包含表单与校验",
    root: false,
    merge: false,
    selectedParent: "b".repeat(40),
    files: [{ path: "src/login.ts", originalPath: null, status: "added", additions: 1, deletions: 0 }],
  }));
  commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string, path: string) => diffOf(path));
  compareFileDiff.mockImplementation(async (_repo: string, _base: string, _head: string, path: string) => diffOf(path));
}

afterEach(() => {
  cleanup();
  resetCodePrefs();
  restoreClipboard();
  document.body.innerHTML = "";
});

afterEach(() => {
  cleanup();
  resetCodePrefs();
  restoreClipboard();
  document.body.innerHTML = "";
});

/** 矮窗口：配置区可以折叠为摘要条。 */
function prepareShortWindow() {
  short = true;
  listeners.clear();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      get matches() {
        return query === "(max-height: 720px)" ? short : false;
      },
      media: query,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }),
  });
  for (const mock of [commitDetail, commitFileDiff, compareFileDiff, mergeSession, branchState, mergePreview]) mock.mockReset();
  compareFileDiff.mockImplementation(async (_repo: string, _base: string, _head: string, path: string) => diffOf(path));
  mergeSession.mockResolvedValue({
    generation: 4, operation: "none", canContinue: false, canAbort: false, source: null, target: "main",
    headOid: "a".repeat(40), unresolved: 0, note: "", conflicts: [], snapshot: opened.snapshot,
  });
  branchState.mockResolvedValue({
    generation: 4,
    branches: [
      { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
      { name: "feature", remote: false, current: false, upstream: null, worktree: null },
    ],
    snapshot: opened.snapshot,
  });
  mergePreview.mockResolvedValue(preview({ conflictCheck: "clean", conflictPaths: [] }));
}

afterEach(() => {
  cleanup();
  if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
  else Reflect.deleteProperty(window, "matchMedia");
  document.body.innerHTML = "";
});

it("合并风险提示：筛选藏起冲突、无共同祖先、预检失败与收起后的说明", async () => {
  await runSteps([
    ["预计冲突的文件不在已列出的文件里时也补进列表；筛选藏起冲突文件时直接提示", async () => {
      prepareReview();
      renderReview({ conflictPaths: ["src/app.ts", "lib/unlisted.ts"], filesTotal: 9 });
      const files = screen.getByRole("listbox", { name: "将带入的文件" });
      expect(within(files).getAllByRole("option").slice(0, 2).map((row) => row.dataset.entry)).toEqual(["f:src/app.ts", "f:lib/unlisted.ts"]);
      expect(within(files).getByText("还有 6 个文件没有列出")).toBeTruthy();
      expect(screen.queryByText("筛选隐藏了可能冲突的文件")).toBeNull();
      const input = screen.getByRole("textbox", { name: "筛选文件" });
      await fireEvent.input(input, { target: { value: "login" } });
      expect(screen.getByText("筛选隐藏了可能冲突的文件")).toBeTruthy();
      await fireEvent.input(input, { target: { value: "" } });
      expect(screen.queryByText("筛选隐藏了可能冲突的文件")).toBeNull();
    }],
    ["筛选只留匹配的条目；没有共同祖先时不发差异读取并说明原因", async () => {
      prepareReview();
      renderReview({ baseOid: null });
      await fireEvent.click(screen.getByRole("tab", { name: /提交/ }));
      await fireEvent.input(screen.getByRole("textbox", { name: "筛选提交" }), { target: { value: "跳转" } });
      const list = screen.getByRole("listbox", { name: "将带入的提交" });
      expect(within(list).getAllByRole("option")).toHaveLength(1);
      await fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
      expect(await screen.findByText("暂时无法比较这个文件")).toBeTruthy();
      expect(compareFileDiff).not.toHaveBeenCalled();
    }],
    ["预检失败只给重试和检查说明，不展示合并方式", () => {
      renderSetup({ preview: null, previewError: "读取失败，请重试。" });
      expect(screen.getByText("没有完成检查")).toBeTruthy();
      expect(screen.getByText("读取失败，请重试。")).toBeTruthy();
      expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
      expect(screen.queryByRole("radiogroup", { name: "合并方式" })).toBeNull();
      expect(document.querySelector(".merge-next")?.textContent).toContain("检查通过前");
    }],
    ["收起时仍说明无法预测冲突、切换分支、不自动提交与改写历史", async () => {
      prepareShortWindow();
      mergePreview.mockResolvedValue(preview({ conflictCheck: "unknown", conflictPaths: [] }));
      const { container } = renderPanel();
      const summary = () => container.querySelector<HTMLElement>("[data-merge-setup-summary]")!;
      await waitFor(() => expect(summary().textContent).toContain("无法提前预测冲突"));
      for (const [mode, text] of [["squash", "不会自动创建提交"], ["rebase", "将改写当前分支"]] as const) {
        await fireEvent.click(container.querySelector<HTMLElement>(`[data-merge-mode="${mode}"]`)!);
        expect(summary().textContent).toContain(text);
      }
    }],
    ["检查失败或不能开始时不收起：原因与恢复操作直接可见", async () => {
      prepareShortWindow();
      mergePreview.mockRejectedValue({ code: "git_failed", message: "读取失败" });
      const { container } = renderPanel();
      await waitFor(() => expect(screen.getByText("没有完成检查")).toBeTruthy());
      expect(container.querySelector("[data-setup-collapsed]")).toBeNull();
      expect(container.querySelector("[data-merge-setup-summary]")).toBeNull();
      mergePreview.mockResolvedValue(preview({ canStart: false, blocker: "dirty", localPaths: ["a.ts"], note: "工作区有未提交改动。" }));
      await fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await waitFor(() => expect(screen.getByText("先处理本地改动")).toBeTruthy());
      expect(container.querySelector("[data-setup-collapsed]")).toBeNull();
      expect(screen.getByRole("button", { name: "临时保存" })).toBeTruthy();
      expect(container.querySelectorAll(".btn-primary")).toHaveLength(1);
    }],
  ]);
}, 5 * STEP_TIMEOUT);
