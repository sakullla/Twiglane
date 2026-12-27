import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { pickMenuItem, rootMenu } from "./helpers/menu";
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

import { trackNameFor } from "../src/lib/branches";
import CommitBranches from "../src/lib/components/CommitBranches.svelte";
import { tick } from "svelte";
import MergeModal from "../src/lib/components/MergeModal.svelte";
import MergePanel from "../src/lib/components/MergePanel.svelte";
import MergeReview from "../src/lib/components/MergeReview.svelte";
import MergeSetup from "../src/lib/components/MergeSetup.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";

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

describe("合并审阅", () => {
  beforeEach(() => {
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
  });
  afterEach(() => {
    cleanup();
    resetCodePrefs();
    restoreClipboard();
    document.body.innerHTML = "";
  });

  function renderReview(extra: Partial<MergePreview> = {}) {
    return render(MergeReview, {
      props: { opened, preview: preview(extra), disabled: false, nextId: () => 1, onGeneration: vi.fn(), onFailure: vi.fn() },
    });
  }

  it("默认先看文件的最终结果：预计冲突的文件排在最前并被选中", async () => {
    renderReview();
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent?.replace(/\d+/g, "").trim());
    expect(tabs.slice(0, 2)).toEqual(["文件", "提交"]);
    expect(screen.getByRole("tab", { name: /文件/ }).getAttribute("aria-selected")).toBe("true");
    const files = screen.getByRole("listbox", { name: "将带入的文件" });
    expect(within(files).getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
    expect(within(files).getAllByRole("option").map((row) => row.dataset.entry)).toEqual(["f:src/app.ts", "f:src/login.ts"]);
    // 文件的最终结果：共同祖先 → 来源顶端，不是逐个提交。
    await waitFor(() => expect(compareFileDiff).toHaveBeenCalledWith("/repo", "1".repeat(40), "2".repeat(40), "src/app.ts", 4, 1));
    expect(commitDetail).not.toHaveBeenCalled();
  });

  it("提交页选中第一个提交并读出它的明细；点另一个提交或用方向键切换", async () => {
    renderReview();
    await fireEvent.click(screen.getByRole("tab", { name: /提交/ }));
    const list = screen.getByRole("listbox", { name: "将带入的提交" });
    expect(within(list).getAllByRole("option")).toHaveLength(2);
    await waitFor(() => expect(commitDetail).toHaveBeenCalledWith("/repo", commitA.oid, null, 4, 1));
    expect(await screen.findByText("包含表单与校验")).toBeTruthy();
    expect(screen.getByText("还有 118 个更早的提交没有列出")).toBeTruthy();

    await fireEvent.click(within(list).getByText("修复登录跳转"));
    await waitFor(() => expect(commitDetail).toHaveBeenLastCalledWith("/repo", commitB.oid, null, 4, 1));
    expect(within(list).getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");

    await fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(within(list).getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
  });

  it("没有单独的冲突页：冲突文件带文字标识和说明，点开看共同祖先到来源顶端的差异", async () => {
    renderReview();
    await fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
    const files = screen.getByRole("listbox", { name: "将带入的文件" });
    expect(screen.queryByRole("tab", { name: /冲突/ })).toBeNull();
    expect(within(files).getAllByText("可能冲突")).toHaveLength(1);
    await fireEvent.click(within(files).getByText("login.ts"));
    await waitFor(() => expect(compareFileDiff).toHaveBeenLastCalledWith("/repo", "1".repeat(40), "2".repeat(40), "src/login.ts", 4, 1));
    await fireEvent.click(await screen.findByRole("button", { name: "上一个文件" }));
    await waitFor(() => expect(compareFileDiff).toHaveBeenLastCalledWith("/repo", "1".repeat(40), "2".repeat(40), "src/app.ts", 4, 1));
    expect(document.querySelector(".merge-detail-note")?.textContent).toContain("main 也改了这个文件");
    expect(document.querySelector(".merge-detail-scope")?.textContent).toContain("共同祖先 1111111 → feature");
    // 文件名与行数由差异工具栏给出，说明区不再重复。
    expect(document.querySelector(".merge-detail-lines, .merge-detail-title")).toBeNull();
  });

  it("预计冲突的文件不在已列出的文件里时也补进列表；筛选藏起冲突文件时直接提示", async () => {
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
  });

  it("筛选只留匹配的条目；没有共同祖先时不发差异读取并说明原因", async () => {
    renderReview({ baseOid: null });
    await fireEvent.click(screen.getByRole("tab", { name: /提交/ }));
    await fireEvent.input(screen.getByRole("textbox", { name: "筛选提交" }), { target: { value: "跳转" } });
    const list = screen.getByRole("listbox", { name: "将带入的提交" });
    expect(within(list).getAllByRole("option")).toHaveLength(1);
    await fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
    expect(await screen.findByText("暂时无法比较这个文件")).toBeTruthy();
    expect(compareFileDiff).not.toHaveBeenCalled();
  });

  it("合并复核文件差异与提交差异右键复制走统一回调，失败可见上报 onFailure", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onFailure = vi.fn();
    const onNotice = vi.fn();

    const { container } = render(MergeReview, {
      props: { opened, preview: preview(), disabled: false, nextId: () => 1, onGeneration: vi.fn(), onFailure, onNotice },
    });

    // 文件页 DiffView 右键复制 Patch 成功 → onNotice
    const fileAddRow = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".merge-detail-diff .diff-line.add");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.contextMenu(fileAddRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "此块差异（Patch）");
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已复制此块差异（Patch）"));

    // 剪贴板失败 → onFailure
    await fireEvent.contextMenu(fileAddRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() =>
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "clipboard", message: expect.stringContaining("剪贴板") })),
    );

    // 提交页 CommitDiffList 右键复制文件差异也走同一回调
    await fireEvent.click(screen.getByRole("tab", { name: /提交/ }));
    const commitAddRow = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".history-multi .diff-line.add");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.contextMenu(commitAddRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已复制当前文件差异"));
  });

  it("未传 onNotice 时复制成功显示可见状态提示条，不静默吞掉反馈", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container } = renderReview();
    const fileAddRow = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".merge-detail-diff .diff-line.add");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.contextMenu(fileAddRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() => expect(container.querySelector("[data-merge-copy-notice]")?.textContent).toContain("已复制当前文件差异"));
  });

  it("MergeModal -> MergePanel -> MergeSetup -> MergeReview 完整生产链路透传宿主 onNotice 与失败上报", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("clipboard denied"))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onNotice = vi.fn();
    const onFailure = vi.fn();

    mergeSession.mockResolvedValue({
      generation: 4,
      operation: "none",
      canContinue: false,
      canAbort: false,
      source: null,
      target: "main",
      headOid: "a".repeat(40),
      unresolved: 0,
      note: "",
      conflicts: [],
      snapshot: opened.snapshot,
    });
    branchState.mockResolvedValue({
      generation: 4,
      branches: [
        { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
        { name: "feature", remote: false, current: false, upstream: null, worktree: null },
      ],
      snapshot: opened.snapshot,
    });
    mergePreview.mockResolvedValue(preview());

    const { container } = render(MergeModal, {
      props: {
        opened,
        initialSource: "feature",
        initialTarget: "main",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onSnapshot: vi.fn(),
        onGeneration: vi.fn(),
        onFailure,
        onNotice,
        onOpenStash: vi.fn(),
      },
    });

    // 文件页 DiffView 右键复制 Patch 成功 → 经 context 触发 MergeModal 宿主的 onNotice，不退回本地提示条
    const fileAddRow = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".merge-detail-diff .diff-line.add");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.contextMenu(fileAddRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "此块差异（Patch）");
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已复制此块差异（Patch）"));
    expect(container.querySelector("[data-merge-copy-notice]")).toBeNull();

    // 剪贴板写入失败 → 上报宿主 onFailure
    await fireEvent.contextMenu(fileAddRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() =>
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "clipboard", message: expect.stringContaining("剪贴板") })),
    );

    // 提交页 CommitDiffList 右键复制文件差异 → 同样经 context 触发宿主 onNotice
    await fireEvent.click(screen.getByRole("tab", { name: /提交/ }));
    const commitAddRow = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".history-multi .diff-line.add");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.contextMenu(commitAddRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已复制当前文件差异"));
  });

  it("直接渲染 MergeSetup 时显式传入的 onNotice 会透传给内部 MergeReview", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onNotice = vi.fn();

    const { container } = render(MergeSetup, {
      props: {
        opened,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onFailure: vi.fn(),
        onNotice,
        branches: [
          { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
          { name: "feature", remote: false, current: false, upstream: null, worktree: null },
        ],
        mainBranches: ["main"],
        current: "main",
        source: "feature",
        target: "main",
        mode: "merge",
        message: "Merge branch 'feature' into main",
        preview: preview(),
        previewing: false,
        previewError: null,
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

    const fileAddRow = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".merge-detail-diff .diff-line.add");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.contextMenu(fileAddRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已复制当前文件差异"));
  });
});

describe("合并准备", () => {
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

  afterEach(() => {
    cleanup();
    resetCodePrefs();
    restoreClipboard();
    document.body.innerHTML = "";
  });

  it("快进场景默认展示快进/强制合并/压缩合并方式选择，选快进时说明直接前移不产生合并记录", () => {
    renderSetup({
      preview: preview({ fastForward: true, outgoing: 0, incoming: 3, conflictCheck: "clean", conflictPaths: [] }),
      mode: "ff-only",
    });
    expect(screen.getByText("可以快进，没有冲突")).toBeTruthy();
    const group = screen.getByRole("radiogroup", { name: "方式" });
    expect(within(group).getByRole("radio", { name: /快进/ }).getAttribute("aria-checked")).toBe("true");
    expect(within(group).getByRole("radio", { name: /强制创建合并提交/ }).getAttribute("aria-checked")).toBe("false");
    expect(within(group).getByRole("radio", { name: /压缩合并/ }).getAttribute("aria-checked")).toBe("false");
    const next = document.querySelector(".merge-next")?.textContent ?? "";
    expect(next).toContain("直接快进");
    expect(next).toContain("不产生合并记录");
  });

  it("分叉且无冲突时合并与变基都可选，选中状态仍是 aria-checked", () => {
    renderSetup({ preview: preview({ conflictCheck: "clean", conflictPaths: [] }), mode: "rebase" });
    const group = screen.getByRole("radiogroup", { name: "方式" });
    const merge = within(group).getByRole("radio", { name: /创建合并提交/ });
    const rebase = within(group).getByRole("radio", { name: "变基" });
    expect(merge.getAttribute("aria-checked")).toBe("false");
    expect(rebase.getAttribute("aria-checked")).toBe("true");
    expect(rebase.hasAttribute("disabled")).toBe(false);
  });

  it("预计冲突时给一句结论和逐处处理说明；冲突文件在下方列表里置前", () => {
    renderSetup();
    expect(screen.getByText("预计 1 个文件有冲突")).toBeTruthy();
    expect(document.querySelector(".merge-next")?.textContent).toContain("逐处解决冲突");
    expect(within(screen.getByRole("listbox", { name: "将带入的文件" })).getAllByRole("option")[0].textContent).toContain("可能冲突");
    expect(document.querySelector(".ms-stats, .ms-conflicts")).toBeNull();
  });

  it("没有要带入的提交时不放明细，只给一句说明", () => {
    renderSetup({ preview: preview({ incoming: 0, filesTotal: 0, files: [], commits: [], canStart: false, blocker: "up_to_date", conflictCheck: "clean", conflictPaths: [] }) });
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByText("没有要带入的改动")).toBeTruthy();
  });

  it("预计冲突数只在结论里出现一次；分叉仍有说明，无法预测时不显示为没有冲突", async () => {
    const view = renderSetup({
      preview: preview({ conflictPaths: ["src/app.ts", "src/extra.ts"], note: "将把 feature 合并到 main。" }),
    });
    const text = view.container.textContent ?? "";
    expect(text.match(/2 个文件/g)).toHaveLength(1);
    expect(document.querySelector("[data-merge-diverged]")?.textContent).toContain("main 另有 1 个独有提交，两边已分叉");
    cleanup();
    renderSetup({ preview: preview({ conflictCheck: "unknown", conflictPaths: [] }) });
    expect(screen.getByText("可以合并（无法提前预测冲突）").closest(".merge-verdict")?.classList.contains("warn")).toBe(true);
    expect(document.querySelector(".merge-next")?.textContent).toContain("无法提前预测冲突");
  });

  it("预检失败只给重试和检查说明，不展示合并方式", () => {
    renderSetup({ preview: null, previewError: "读取失败，请重试。" });
    expect(screen.getByText("没有完成检查")).toBeTruthy();
    expect(screen.getByText("读取失败，请重试。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "合并方式" })).toBeNull();
    expect(document.querySelector(".merge-next")?.textContent).toContain("检查通过前");
  });

  it("目标不是当前分支时变基不可选，合并方式仍然可用", () => {
    renderSetup({
      target: "release",
      preview: preview({ target: "release", needsSwitch: true, conflictCheck: "clean", conflictPaths: [] }),
    });
    const group = screen.getByRole("radiogroup", { name: "方式" });
    const rebase = within(group).getByRole("radio", { name: "变基" });
    expect(rebase.hasAttribute("disabled")).toBe(true);
    expect(rebase.getAttribute("title")).toContain("目标设为当前分支");
    expect(within(group).getByRole("radio", { name: /创建合并提交/ }).hasAttribute("disabled")).toBe(false);
    // 方向条句尾提醒开始时会先切换到目标。
    expect(screen.getByText(/开始时会先切换到 release/)).toBeTruthy();
  });

  it("方向、结论和方式自上而下排在同一页；常用组合收进下拉，当前方向标为当前", async () => {
    const onPick = vi.fn();
    render(MergeSetup, {
      props: {
        opened,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onFailure: vi.fn(),
        branches: branches.map((branch) => ({ ...branch, current: branch.name === "feature" })),
        mainBranches: ["main"],
        current: "feature",
        source: "main",
        target: "feature",
        mode: "merge",
        message: "Merge branch 'main' into feature",
        preview: preview({ source: "main", target: "feature", conflictCheck: "clean", conflictPaths: [] }),
        previewing: false,
        previewError: null,
        blocked: false,
        onSource: vi.fn(),
        onTarget: vi.fn(),
        onSwap: vi.fn(),
        onPick,
        onMode: vi.fn(),
        onMessage: vi.fn(),
        onRecheck: vi.fn(),
        onOpenStash: vi.fn(),
      },
    });
    const method = screen.getByRole("region", { name: "合并方式与说明" });
    expect(within(method).getByRole("radiogroup", { name: "方式" })).toBeTruthy();
    expect(within(method).getByRole("button", { name: "编辑合并说明" })).toBeTruthy();
    const bar = screen.getByRole("region", { name: "合并方向" });
    expect(bar.textContent).toContain("来源");
    expect(bar.textContent).toContain("目标");
    await fireEvent.click(within(bar).getByRole("button", { name: "常用合并" }));
    const menu = await screen.findByRole("listbox", { name: "常用合并" });
    const update = within(menu).getByRole("option", { name: /用 main 更新 feature/ });
    expect(update.textContent).toContain("当前");
    await fireEvent.click(within(menu).getByRole("option", { name: /把 feature 合并到 main/ }));
    expect(onPick).toHaveBeenCalledWith("feature", "main");
  });

  it("重新检查时保留上次结论并标明进行中", () => {
    renderSetup({ previewing: true });
    expect(screen.getByText("预计 1 个文件有冲突")).toBeTruthy();
    expect(screen.getByText(/正在按最新状态重新检查/)).toBeTruthy();
    expect(document.querySelector(".merge-next")?.textContent).toContain("逐处解决");
  });
});

describe("提交所在分支", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  const runLookup = () => vi.advanceTimersByTimeAsync(120);
  const membership = (oid: string, name: string) => ({
    generation: 4, oid, total: 1, current: name,
    branches: [{ name, remote: false, current: true }],
  });

  it("返回缓存命中的提交时，迟到响应不能覆盖它", async () => {
    let old: (value: ReturnType<typeof membership>) => void = () => {};
    commitBranches.mockResolvedValueOnce(membership("a", "cached-main"));
    const view = render(CommitBranches, { repo: "/cache-race", oid: "a", generation: 4, nextId: () => 1, onGeneration: vi.fn() });
    await runLookup();
    expect(screen.getByText("cached-main")).toBeTruthy();
    commitBranches.mockImplementationOnce(() => new Promise((resolve) => { old = resolve; }));
    await view.rerender({ oid: "b" });
    await runLookup();
    expect(commitBranches).toHaveBeenCalledTimes(2);
    await view.rerender({ oid: "a" });
    old(membership("b", "stale-topic"));
    await tick();
    expect(screen.queryByText("stale-topic")).toBeNull();
    expect(screen.getByText("cached-main")).toBeTruthy();
  });

  it("连续切换只运行两个查询；隐藏后不启动排队项或显示迟到结果", async () => {
    const pending: Array<(value: ReturnType<typeof membership>) => void> = [];
    commitBranches.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const view = render(CommitBranches, { repo: "/bounded-branches", oid: "a", generation: 4, nextId: () => 1, onGeneration: vi.fn() });
    await runLookup();
    expect(pending).toHaveLength(1);
    await view.rerender({ oid: "b" });
    await runLookup();
    expect(pending).toHaveLength(2);
    await view.rerender({ oid: "c" });
    await runLookup();
    expect(pending).toHaveLength(2);
    await view.rerender({ active: false });
    pending[0](membership("a", "old-a"));
    pending[1](membership("b", "old-b"));
    await tick();
    expect(document.querySelector(".cb-chip")).toBeNull();
    expect(pending).toHaveLength(2);
    view.unmount();
  });

  afterEach(() => {
    vi.useRealTimers();
    commitBranches.mockReset();
  });

  it("当前检出的分支排最前并标为当前；超过 6 个时折叠，可展开", async () => {
    const names = Array.from({ length: 8 }, (_, index) => ({ name: `release/${index}`, remote: false, current: false }));
    commitBranches.mockResolvedValue({
      generation: 4, oid: "e".repeat(40), total: 10, current: "main",
      branches: [{ name: "main", remote: false, current: true }, ...names, { name: "origin/main", remote: true, current: false }],
    });
    render(CommitBranches, { props: { repo: "/r1", oid: "e".repeat(40), generation: 4, nextId: () => 1, onGeneration: vi.fn() } });
    await runLookup();
    expect(document.querySelector(".cb-chip.current")?.textContent).toContain("main");
    expect(document.querySelectorAll(".cb-chip")).toHaveLength(6);
    await fireEvent.click(screen.getByRole("button", { name: "+4" }));
    expect(document.querySelectorAll(".cb-chip")).toHaveLength(10);
  });

  it("代次变化不重查所在分支，检出新分支时只更新标记", async () => {
    commitBranches.mockResolvedValue({
      generation: 4, oid: "a", total: 2, current: "main",
      branches: [
        { name: "topic", remote: false, current: false },
        { name: "origin/topic", remote: true, current: false },
      ],
    });
    const props = {
      repo: "/current-overlay", oid: "a", generation: 4, currentBranch: "main", nextId: () => 1, onGeneration: vi.fn(),
    };
    const view = render(CommitBranches, props);
    await runLookup();
    expect(screen.getByText(/不在当前分支 main/)).toBeTruthy();
    await view.rerender({ ...props, generation: 5 });
    await runLookup();
    expect(commitBranches).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".commit-branches .spinner")).toBeNull();
    await view.rerender({ ...props, generation: 9, currentBranch: "topic" });
    await runLookup();
    expect(commitBranches).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/不在当前分支/)).toBeNull();
    expect(document.querySelector(".cb-chip.current")?.textContent).toContain("topic");
    expect(document.querySelector(".commit-branches .spinner")).toBeNull();
  });

  it("当前分支不包含这次提交时明确提示；读取失败可以重试", async () => {
    commitBranches.mockRejectedValueOnce({ code: "history_failed", message: "读不到" });
    commitBranches.mockResolvedValueOnce({
      generation: 4, oid: "f".repeat(40), total: 1, current: "main",
      branches: [{ name: "topic", remote: false, current: false }],
    });
    render(CommitBranches, { props: { repo: "/r2", oid: "f".repeat(40), generation: 4, nextId: () => 1, onGeneration: vi.fn() } });
    await runLookup();
    await fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await runLookup();
    expect(screen.getByText(/不在当前分支 main/)).toBeTruthy();
    expect(commitBranches).toHaveBeenCalledTimes(2);
  });
});

describe("多远程", () => {
  afterEach(() => {
    cleanup();
    resetCodePrefs();
    restoreClipboard();
    document.body.innerHTML = "";
  });

  it("远程短名被占用时给出不冲突的本地名", () => {
    const local = (name: string) => ({ name, remote: false, current: false, upstream: null, worktree: null });
    expect(trackNameFor("upstream/main", [local("main")])).toBe("upstream-main");
    expect(trackNameFor("upstream/feature/x", [local("upstream-feature/x")])).toBe("upstream-feature/x-2");
  });

  function renderBar(extra: Record<string, unknown> = {}) {
    const props = {
      repo: { name: "demo", path: "/repo" },
      branch: "main",
      theme: "light",
      platform: "macos",
      upstream: "origin/main",
      remotes: ["origin", "upstream", "mirror"],
      onPalette: vi.fn(), onRepo: vi.fn(), onBranch: vi.fn(), onFetch: vi.fn(), onPull: vi.fn(), onPush: vi.fn(),
      onRemote: vi.fn(), onTheme: vi.fn(), onSettings: vi.fn(), onSyncOpen: vi.fn(), onPushTo: vi.fn(), onPushAll: vi.fn(), onCancelSync: vi.fn(),
      ...extra,
    };
    render(TitleBar, { props: props as never });
    return props;
  }

  it("同步菜单列出上游以外的远程，可单独推送或推送到全部", async () => {
    const props = renderBar();
    expect(screen.getByRole("button", { name: /^推送/ }).getAttribute("title")).toContain("到 origin/main");
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    expect(props.onSyncOpen).toHaveBeenCalled();
    expect(screen.queryByRole("menuitem", { name: /^推送到 origin/ })).toBeNull();
    await fireEvent.click(screen.getByRole("menuitem", { name: /^推送到 upstream/ }));
    expect(props.onPushTo).toHaveBeenCalledWith("upstream");
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: /推送到全部 3 个远程/ }));
    expect(props.onPushAll).toHaveBeenCalledTimes(1);
  });

  it("远程操作进行中：其他项不可用，取消项可用", async () => {
    const props = renderBar({ disabled: true, remoteBusy: true, pending: "push" });
    expect((screen.getByRole("button", { name: /^推送/ }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    expect((screen.getByRole("menuitem", { name: /^推送到 upstream/ }) as HTMLButtonElement).disabled).toBe(true);
    const cancel = screen.getByRole("menuitem", { name: /取消正在进行的同步/ }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    await fireEvent.click(cancel);
    expect(props.onCancelSync).toHaveBeenCalledTimes(1);
  });
});

describe("R19 矮窗口合并配置区折叠为摘要条", () => {
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  let short = true;
  const listeners = new Set<() => void>();

  beforeEach(() => {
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
  });

  afterEach(() => {
    cleanup();
    if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
    else Reflect.deleteProperty(window, "matchMedia");
    document.body.innerHTML = "";
  });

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

  it("高度 ≤ 720px 时只显示一行摘要（方向、方式、结论），展开后恢复完整配置；窗口变高后摘要条消失", async () => {
    const { container } = renderPanel();
    const summary = await waitFor(() => {
      const node = container.querySelector<HTMLElement>("[data-merge-setup-summary]");
      expect(node).toBeTruthy();
      return node!;
    });
    await waitFor(() => expect(summary.textContent).toContain("可以开始，没有冲突"));
    expect(summary.textContent).toContain("feature");
    expect(summary.textContent).toContain("main");
    expect(summary.textContent).toContain("创建合并提交");
    const host = container.querySelector<HTMLElement>(".mp-setup-host")!;
    expect(host.hasAttribute("data-setup-collapsed")).toBe(true);
    // 明细区（提交与文件）不随配置折叠，仍在页面上。
    expect(host.querySelector(".ms-review")).toBeTruthy();

    const toggle = within(summary).getByRole("button", { name: /修改配置/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(toggle);
    expect(host.hasAttribute("data-setup-collapsed")).toBe(false);
    expect(within(summary).getByRole("button", { name: /收起配置/ }).getAttribute("aria-expanded")).toBe("true");

    short = false;
    for (const listener of listeners) listener();
    await waitFor(() => expect(container.querySelector("[data-merge-setup-summary]")).toBeNull());
    expect(host.hasAttribute("data-setup-collapsed")).toBe(false);
  });

  it("摘要含预计冲突的文件数与分叉；展开后结论只在配置区出现", async () => {
    mergePreview.mockResolvedValue(preview({ conflictPaths: ["src/app.ts", "src/login.ts"] }));
    const { container } = renderPanel();
    await waitFor(() => expect(container.querySelector("[data-merge-setup-summary]")?.textContent).toContain("预计 2 个文件有冲突"));
    const summary = container.querySelector<HTMLElement>("[data-merge-setup-summary]")!;
    expect(summary.textContent).toContain("main 另有 1 个独有提交");
    await fireEvent.click(within(summary).getByRole("button", { name: /修改配置/ }));
    expect(summary.textContent).not.toContain("有冲突");
  });

  it("收起时仍说明无法预测冲突、切换分支、不自动提交与改写历史", async () => {
    mergePreview.mockResolvedValue(preview({ conflictCheck: "unknown", conflictPaths: [] }));
    const { container } = renderPanel();
    const summary = () => container.querySelector<HTMLElement>("[data-merge-setup-summary]")!;
    await waitFor(() => expect(summary().textContent).toContain("无法提前预测冲突"));
    for (const [mode, text] of [["squash", "不会自动创建提交"], ["rebase", "将改写当前分支"]] as const) {
      await fireEvent.click(container.querySelector<HTMLElement>(`[data-merge-mode="${mode}"]`)!);
      expect(summary().textContent).toContain(text);
    }
  });

  it("检查失败或不能开始时不收起：原因与恢复操作直接可见", async () => {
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
  });
});
