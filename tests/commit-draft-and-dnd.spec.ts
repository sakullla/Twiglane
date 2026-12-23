import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONVENTIONAL_PREFIXES,
  appendCoAuthor,
  applyConventionalPrefix,
  applyFixupPrefix,
  applyPastedToSummary,
  combineCommitMessage,
  extractConventionalPrefixes,
  hasCommitBody,
  mergeRecentCommitMessage,
  splitCommitMessage,
  summaryMetrics,
} from "../src/lib/commit-message";
import { resetListViewPrefs } from "../src/lib/list-view-prefs.svelte";
import { toasts } from "../src/lib/toasts.svelte";
import type {
  DiffResponse,
  FileChange,
  FileSelection,
  InteractiveRebasePlan,
  InteractiveRebaseResult,
  OpenedRepository,
  StashDetail,
  StashState,
} from "../src/lib/types";

const apiMocks = vi.hoisted(() => ({
  interactiveRebasePlan: vi.fn(),
  interactiveRebaseStart: vi.fn(),
  stashState: vi.fn(),
  stashDetail: vi.fn(),
  stashFileDiff: vi.fn(),
  deleteStash: vi.fn(),
  applyStash: vi.fn(),
  popStash: vi.fn(),
  saveStash: vi.fn(),
  stashBranch: vi.fn(),
  stashRestoreFilePreview: vi.fn(),
  stashRestoreFile: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: apiMocks,
  remoteHasCapability: () => true,
  remoteHasFeature: () => true,
}));

import CommitDraft from "../src/lib/components/CommitDraft.svelte";
import FileList from "../src/lib/components/FileList.svelte";
import InteractiveRebaseModal from "../src/lib/components/InteractiveRebaseModal.svelte";
import StashPanel from "../src/lib/components/StashPanel.svelte";

function makeFile(overrides: Partial<FileChange> & { path: string }): FileChange {
  return {
    path: overrides.path,
    originalPath: overrides.originalPath ?? null,
    staged: overrides.staged ?? "none",
    unstaged: overrides.unstaged ?? "none",
    untracked: overrides.untracked ?? false,
    unmerged: overrides.unmerged ?? false,
    stagedLines: overrides.stagedLines ?? null,
    unstagedLines: overrides.unstagedLines ?? null,
  };
}

function makeOpened(): OpenedRepository {
  return {
    summary: { name: "twiglane", path: "/repo/twiglane" },
    generation: 5,
    snapshot: {
      generation: 5,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: "4".repeat(40),
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        liveRemoteChecked: true,
        remoteCheckedAtMs: 1,
        remoteCheckStale: false,
      },
      files: [],
    },
    draft: "",
    watchDegraded: false,
  };
}

beforeEach(() => {
  localStorage.clear();
  resetListViewPrefs();
  toasts.clear();
  for (const fn of Object.values(apiMocks)) fn.mockReset();
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("commit-message 纯函数无损互转与写作辅助", () => {
  it("支持空草稿、单行摘要、标准摘要+正文、旧单换行草稿、仅正文与 CRLF 模板的无损互转", () => {
    expect(splitCommitMessage("")).toEqual({ summary: "", body: "" });
    expect(combineCommitMessage("", "")).toBe("");

    expect(splitCommitMessage("feat: 新增拖拽暂存")).toEqual({ summary: "feat: 新增拖拽暂存", body: "" });
    expect(combineCommitMessage("feat: 新增拖拽暂存", "")).toBe("feat: 新增拖拽暂存");

    const full = "feat: 新增拖拽暂存\n\n支持未暂存与已暂存双向拖拽。\n保留键盘操作。";
    const parts = splitCommitMessage(full);
    expect(parts).toEqual({
      summary: "feat: 新增拖拽暂存",
      body: "支持未暂存与已暂存双向拖拽。\n保留键盘操作。",
    });
    expect(combineCommitMessage(parts.summary, parts.body)).toBe(full);
    expect(hasCommitBody(full)).toBe(true);
    expect(hasCommitBody("feat: 仅摘要")).toBe(false);

    // 兼容旧单框单换行与 Windows CRLF 模板
    expect(splitCommitMessage("fix: 兼容模板\r\n\r\n模板正文第一行\r\n第二行")).toEqual({
      summary: "fix: 兼容模板",
      body: "模板正文第一行\n第二行",
    });
    expect(splitCommitMessage("fix: 单换行旧草稿\n正文直接跟在第二行")).toEqual({
      summary: "fix: 单换行旧草稿",
      body: "正文直接跟在第二行",
    });

    // 保留正文前额外空行
    const extraBlank = "docs: 保留空行\n\n\n第二段";
    const extraParts = splitCommitMessage(extraBlank);
    expect(combineCommitMessage(extraParts.summary, extraParts.body)).toBe(extraBlank);

    // 仅正文（如先插入共同作者）保留前导空行，不把正文顶成摘要
    const bodyOnly = "\n\nCo-authored-by: Alice <alice@example.com>";
    expect(splitCommitMessage(bodyOnly)).toEqual({
      summary: "",
      body: "Co-authored-by: Alice <alice@example.com>",
    });
    expect(combineCommitMessage("", "Co-authored-by: Alice <alice@example.com>")).toBe(bodyOnly);
  });

  it("50/72 字符引导、惯例前缀、共同作者、关联修复、最近说明合并与多行粘贴拆分均准确", () => {
    expect(summaryMetrics("a".repeat(50))).toMatchObject({ length: 50, tone: "", softLimit: 50, hardLimit: 72 });
    expect(summaryMetrics("a".repeat(51))).toMatchObject({ length: 51, tone: "near" });
    expect(summaryMetrics("a".repeat(73) + "\n\n正文不计入摘要长度")).toMatchObject({ length: 73, tone: "over" });

    expect(DEFAULT_CONVENTIONAL_PREFIXES).toEqual(["feat:", "fix:", "refactor:", "docs:", "test:", "chore:"]);
    expect(extractConventionalPrefixes([], 6)).toEqual(["feat:", "fix:", "refactor:", "docs:", "test:", "chore:"]);
    expect(applyConventionalPrefix("优化渲染\n\n保留正文", "refactor:")).toBe("refactor: 优化渲染\n\n保留正文");
    expect(applyConventionalPrefix("feat(ui): 优化渲染\n\n保留正文", "fix:")).toBe("fix: 优化渲染\n\n保留正文");

    const withCo = appendCoAuthor("feat: 结构化提交器", "Bob", "bob@example.com");
    expect(withCo).toBe("feat: 结构化提交器\n\nCo-authored-by: Bob <bob@example.com>");
    expect(appendCoAuthor(withCo, "Bob", "bob@example.com")).toBe(withCo);

    expect(applyFixupPrefix("原摘要\n\n正文", "fixup!", "fix: 目标提交")).toBe("fixup! fix: 目标提交\n\n正文");
    expect(mergeRecentCommitMessage("当前草稿", "fix: 最近说明", "replace")).toBe("fix: 最近说明");
    expect(mergeRecentCommitMessage("当前草稿", "fix: 最近说明", "append")).toBe("当前草稿\n\nfix: 最近说明");

    expect(applyPastedToSummary("", "", "feat: 粘贴摘要\n\n粘贴正文第一行\n第二行")).toEqual({
      summary: "feat: 粘贴摘要",
      body: "粘贴正文第一行\n第二行",
    });
  });
});

describe("CommitDraft 结构化摘要+正文与修订直达入口（R6）", () => {
  function renderComposer(extra: Record<string, unknown> = {}) {
    const onInput = vi.fn();
    const onCommit = vi.fn();
    const onAmend = vi.fn();
    const onCancelAmend = vi.fn();
    const view = render(CommitDraft, {
      props: {
        branch: "feature/ux",
        scope: "提交到 feature/ux · 2 个已暂存文件",
        paths: ["src/a.ts", "src/b.ts"],
        value: "",
        disabled: false,
        onInput,
        onBlur: () => {},
        onCommit,
        onScope: () => {},
        onAmend,
        ...extra,
      },
    });
    return { ...view, onInput, onCommit, onAmend, onCancelAmend };
  }

  it("默认呈现单行摘要输入，按需展开正文区，支持惯例前缀、多行粘贴与旧草稿/模板正文自动展开", async () => {
    let draft = "";
    const view = renderComposer({
      value: draft,
      onInput: (next: string) => {
        draft = next;
      },
    });
    const rerenderDraft = () =>
      view.rerender({
        branch: "feature/ux",
        scope: "提交到 feature/ux · 2 个已暂存文件",
        paths: ["src/a.ts", "src/b.ts"],
        value: draft,
        disabled: false,
        onInput: (next: string) => {
          draft = next;
        },
        onBlur: () => {},
        onCommit: view.onCommit,
        onScope: () => {},
        onAmend: view.onAmend,
      });

    const summary = document.querySelector<HTMLInputElement>("[data-commit-summary]")!;
    expect(summary).toBeTruthy();
    expect(document.querySelector("[data-commit-body]")).toBeNull();

    // 聚焦摘要后展示 6 个默认惯例提交前缀芯片
    await fireEvent.focus(summary);
    const chips = [...screen.getByRole("group", { name: "快捷规范前缀" }).querySelectorAll("button")].map(
      (btn) => btn.textContent,
    );
    expect(chips).toEqual(["feat:", "fix:", "refactor:", "docs:", "test:", "chore:"]);

    // 点击前缀写入摘要并实时显示 50/72 字符引导
    await fireEvent.click(screen.getByRole("button", { name: "插入前缀 feat:" }));
    await rerenderDraft();
    expect(draft).toBe("feat: ");

    await fireEvent.input(summary, { target: { value: "feat: " + "a".repeat(52) } });
    await rerenderDraft();
    expect(document.querySelector(".composer-count")?.textContent).toContain("58/72");
    expect(document.querySelector(".composer-count")?.className).toContain("near");

    // 在摘要框按 Enter 展开正文输入区并输入正文，自动合并为标准 summary\n\nbody
    await fireEvent.keyDown(summary, { key: "Enter" });
    await tick();
    const body = document.querySelector<HTMLTextAreaElement>("[data-commit-body]")!;
    expect(body).toBeTruthy();
    await fireEvent.input(body, { target: { value: "补充背景与验证说明" } });
    await rerenderDraft();
    expect(draft).toBe(`feat: ${"a".repeat(52)}\n\n补充背景与验证说明`);

    // 替换惯例前缀保留正文不丢失
    await fireEvent.click(screen.getByRole("button", { name: "插入前缀 test:" }));
    await rerenderDraft();
    expect(draft).toBe(`test: ${"a".repeat(52)}\n\n补充背景与验证说明`);

    // 外部载入多行模板或旧草稿时自动展开正文区
    draft = "docs: 模板标题\n\n模板正文内容";
    await rerenderDraft();
    expect(document.querySelector<HTMLInputElement>("[data-commit-summary]")!.value).toBe("docs: 模板标题");
    expect(document.querySelector<HTMLTextAreaElement>("[data-commit-body]")!.value).toBe("模板正文内容");
  });

  it("在摘要框粘贴多行文本自动拆分为摘要与正文并展开正文区", async () => {
    let draft = "";
    const onInput = vi.fn((next: string) => {
      draft = next;
    });
    renderComposer({ value: draft, onInput });
    const summary = document.querySelector<HTMLInputElement>("[data-commit-summary]")!;

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: () => "fix: 粘贴的摘要\n\n第一行正文\n第二行正文" },
    });
    summary.dispatchEvent(pasteEvent);
    await tick();

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenLastCalledWith("fix: 粘贴的摘要\n\n第一行正文\n第二行正文");
    expect(document.querySelector("[data-commit-body]")).toBeTruthy();
  });

  it("提交区头部提供清晰修订直达入口、禁用原因提示以及修订模式视觉状态与退出入口", async () => {
    const onAmend = vi.fn();
    const onCancelAmend = vi.fn();
    const view = renderComposer({
      onAmend,
      onCancelAmend,
      amendDisabledReason: null,
      amending: false,
    });

    const amendBtn = document.querySelector<HTMLButtonElement>("[data-commit-amend]")!;
    expect(amendBtn).toBeTruthy();
    expect(amendBtn.disabled).toBe(false);
    await fireEvent.click(amendBtn);
    expect(onAmend).toHaveBeenCalledTimes(1);

    // 尚无提交或写锁时禁用并说明原因
    await view.rerender({
      branch: "feature/ux",
      scope: "提交到 feature/ux · 2 个已暂存文件",
      paths: ["src/a.ts"],
      value: "",
      disabled: false,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onAmend,
      amendDisabledReason: "当前分支尚无提交可修订",
      amending: false,
    });
    expect(document.querySelector<HTMLButtonElement>("[data-commit-amend]")!.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("[data-commit-amend]")!.title).toContain("尚无提交");

    // 修订模式激活：展示修订模式横幅、目标摘要与退出入口，主按钮明确区分为「修订最近提交」
    const onCommitPush = vi.fn();
    await view.rerender({
      branch: "feature/ux",
      scope: "提交到 feature/ux · 2 个已暂存文件",
      paths: ["src/a.ts"],
      value: "fix: 修订摘要",
      disabled: false,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onCommitPush,
      onScope: () => {},
      onAmend,
      onCancelAmend,
      amending: true,
      amendTargetSummary: "abc1234 原提交摘要",
    });
    const banner = document.querySelector("[data-commit-amend-banner]")!;
    expect(banner.textContent).toContain("修订模式");
    expect(banner.textContent).toContain("abc1234 原提交摘要");
    expect(document.querySelector(".composer-commit-label")?.textContent).toBe("修订最近提交");

    // 修订模式下「提交并推送」必须禁用并说明不推送，点击不触发普通提交推送（R6 / R12）
    const pushBtn = screen.getByRole("button", { name: "提交并推送" });
    expect(pushBtn.getAttribute("aria-disabled")).toBe("true");
    const pushTip = (pushBtn.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(pushTip).toContain("修订模式只改写本地提交，不会推送");
    await fireEvent.click(pushBtn);
    expect(onCommitPush).not.toHaveBeenCalled();

    // 暂存区为空时修订模式仍允许仅修改最近提交说明，且不显示空暂存阻塞提示
    view.onCommit.mockClear();
    await view.rerender({
      branch: "feature/ux",
      scope: "提交到 feature/ux · 0 个已暂存文件",
      paths: [],
      value: "fix: 仅修正提交说明",
      disabled: false,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onCommitPush,
      onScope: () => {},
      onAmend,
      onCancelAmend,
      amending: true,
      amendTargetSummary: "abc1234 原提交摘要",
    });
    expect(document.querySelector("[data-commit-blocker]")).toBeNull();
    const amendCommitBtn = screen.getByRole("button", { name: "修订最近提交" });
    expect(amendCommitBtn.hasAttribute("aria-disabled")).toBe(false);
    await fireEvent.click(amendCommitBtn);
    expect(view.onCommit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "提交并推送" }).getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));
    expect(onCommitPush).not.toHaveBeenCalled();

    await fireEvent.click(document.querySelector("[data-exit-amend]")!);
    expect(onCancelAmend).toHaveBeenCalledTimes(1);
  });
});

describe("FileList 两层精简头部、拖拽暂存/取消暂存、冲突拦截与单文件部分储藏（R6 / R8）", () => {
  const FILES: FileChange[] = [
    makeFile({ path: "src/conflict.ts", unmerged: true, unstaged: "unmerged" }),
    makeFile({ path: "src/a.ts", unstaged: "modified" }),
    makeFile({ path: "src/b.ts", unstaged: "modified" }),
    makeFile({ path: "docs/guide.md", staged: "added" }),
  ];

  function renderFileList(extra: Record<string, unknown> = {}) {
    const onStage = vi.fn();
    const onUnstage = vi.fn();
    const onBatchStage = vi.fn();
    const onBatchUnstage = vi.fn();
    const onStashFile = vi.fn();
    const onBatchStash = vi.fn();
    const view = render(FileList, {
      props: {
        files: FILES,
        selected: { path: "src/a.ts", side: "unstaged" } as FileSelection,
        selectedSet: [],
        query: "",
        disabled: false,
        onQuery: vi.fn(),
        onSelect: vi.fn(),
        onMultiSelect: vi.fn(),
        onStage,
        onUnstage,
        onBatchStage,
        onBatchUnstage,
        onStashFile,
        onBatchStash,
        ...extra,
      },
    });
    return { ...view, onStage, onUnstage, onBatchStage, onBatchUnstage, onStashFile, onBatchStash };
  }

  it("头部收敛为精简两层控制区：目录树与状态筛选均收口在第二层，不再堆叠多余工具条", async () => {
    const { rerender } = renderFileList();
    // 切到目录树并启用状态筛选
    await fireEvent.click(screen.getByRole("button", { name: "目录" }));
    await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "修改" }));

    // 不再存在独立的 .file-tree-bar 与 .status-filter-bar 堆叠条
    expect(document.querySelector(".file-tree-bar")).toBeNull();
    expect(document.querySelector(".status-filter-bar")).toBeNull();
    const stageBar = document.querySelector("[data-stage-bar]")!;
    expect(stageBar).toBeTruthy();
    expect(within(stageBar as HTMLElement).getByRole("button", { name: "全部展开" })).toBeTruthy();
    expect(within(stageBar as HTMLElement).getByRole("button", { name: "全部折叠" })).toBeTruthy();
    expect(within(stageBar as HTMLElement).getByRole("button", { name: "清除状态筛选" })).toBeTruthy();

    // 多选态原位切换为批量操作条，原全选条隐藏（视觉上仍保持两层）
    await rerender({
      files: FILES,
      selected: { path: "src/a.ts", side: "unstaged" },
      selectedSet: [
        { path: "src/a.ts", side: "unstaged" },
        { path: "src/b.ts", side: "unstaged" },
      ],
      query: "",
      disabled: false,
      onQuery: vi.fn(),
      onSelect: vi.fn(),
      onMultiSelect: vi.fn(),
      onStage: vi.fn(),
      onUnstage: vi.fn(),
      onBatchStash: vi.fn(),
    });
    expect(document.querySelector("[data-stage-bar]")?.hasAttribute("hidden")).toBe(true);
    expect(screen.getByRole("region", { name: "多选批量操作" })).toBeTruthy();
  });

  it("支持单文件与多选集双向拖拽暂存/取消暂存，并在目标分组为空时提供投放区；拦截冲突文件拖拽", async () => {
    const { onStage, onUnstage, onBatchStage, rerender } = renderFileList();

    // 1. 单文件未暂存 → 已暂存分组头
    const rowA = screen.getByRole("option", { name: "src/a.ts" });
    const stagedHeader = document.querySelector<HTMLElement>('.file-group[data-section-side="staged"]')!;
    await fireEvent.dragStart(rowA);
    expect(document.querySelector('[data-drop-zone="staged"]')?.textContent).toContain("松开以暂存 1 个文件");
    await fireEvent.dragOver(stagedHeader);
    expect(stagedHeader.classList.contains("drop-target-active")).toBe(true);
    await fireEvent.drop(stagedHeader);
    expect(onStage).toHaveBeenCalledWith("src/a.ts");

    // 2. 单文件已暂存 → 未暂存分组头
    const rowGuide = screen.getByRole("option", { name: "docs/guide.md" });
    const unstagedHeader = document.querySelector<HTMLElement>('.file-group[data-section-side="unstaged"]')!;
    await fireEvent.dragStart(rowGuide);
    await fireEvent.dragOver(unstagedHeader);
    await fireEvent.drop(unstagedHeader);
    expect(onUnstage).toHaveBeenCalledWith("docs/guide.md");

    // 3. 冲突文件拖拽被直接拦截并弹出提示，不触发暂存
    onStage.mockClear();
    toasts.clear();
    const conflictRow = screen.getByRole("option", { name: "src/conflict.ts" });
    const conflictEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    conflictRow.dispatchEvent(conflictEvent);
    await tick();
    expect(conflictEvent.defaultPrevented).toBe(true);
    expect(document.querySelector("[data-drop-zone]")).toBeNull();
    expect(toasts.items.some((item) => item.message.includes("冲突"))).toBe(true);
    await fireEvent.drop(stagedHeader);
    expect(onStage).not.toHaveBeenCalled();

    // 4. 多选拖拽（含冲突文件自动排除）投放到投放区（验证目标分组为空时同样可拖拽暂存）
    toasts.clear();
    await rerender({
      files: [
        makeFile({ path: "src/conflict.ts", unmerged: true, unstaged: "unmerged" }),
        makeFile({ path: "src/a.ts", unstaged: "modified" }),
        makeFile({ path: "src/b.ts", unstaged: "modified" }),
      ],
      selected: { path: "src/a.ts", side: "unstaged" },
      selectedSet: [
        { path: "src/conflict.ts", side: "unstaged" },
        { path: "src/a.ts", side: "unstaged" },
        { path: "src/b.ts", side: "unstaged" },
      ],
      query: "",
      disabled: false,
      onQuery: vi.fn(),
      onSelect: vi.fn(),
      onMultiSelect: vi.fn(),
      onStage,
      onUnstage,
      onBatchStage,
    });
    await fireEvent.dragStart(screen.getByRole("option", { name: "src/a.ts" }));
    const dropZone = document.querySelector<HTMLElement>('[data-drop-zone="staged"]')!;
    expect(dropZone.textContent).toContain("松开以暂存 2 个文件");
    await fireEvent.dragOver(dropZone);
    await fireEvent.drop(dropZone);
    expect(onBatchStage).toHaveBeenCalledWith(["src/a.ts", "src/b.ts"]);
    expect(toasts.items.some((item) => item.message.includes("已自动排除 1 个冲突文件"))).toBe(true);
  });

  it("单文件右键菜单提供「仅储藏此文件…」，冲突文件禁用并说明原因", async () => {
    const { onStashFile } = renderFileList();

    await fireEvent.contextMenu(screen.getByRole("option", { name: "src/a.ts" }), { clientX: 60, clientY: 80 });
    const menu = await screen.findByRole("menu", { name: "a.ts 的操作" });
    const stashItem = within(menu).getByRole("menuitem", { name: "仅储藏此文件…" });
    await fireEvent.click(stashItem);
    expect(onStashFile).toHaveBeenCalledWith("src/a.ts");

    // 冲突文件右键菜单禁用「仅储藏此文件…」且点击不触发回调
    onStashFile.mockClear();
    await fireEvent.contextMenu(screen.getByRole("option", { name: "src/conflict.ts" }), { clientX: 60, clientY: 100 });
    const conflictMenu = await screen.findByRole("menu", { name: "conflict.ts 的操作" });
    const disabledStash = within(conflictMenu).getByRole("menuitem", { name: "仅储藏此文件…" }) as HTMLButtonElement;
    expect(disabledStash.getAttribute("aria-disabled")).toBe("true");
    expect(disabledStash.title).toContain("冲突");
    await fireEvent.click(disabledStash);
    expect(onStashFile).not.toHaveBeenCalled();
  });
});

describe("InteractiveRebaseModal 鼠标拖拽重排与实时落点线/预览更新（R8）", () => {
  const BASE = "0".repeat(40);
  const C1 = "1".repeat(40);
  const C2 = "2".repeat(40);
  const C3 = "3".repeat(40);

  const plan: InteractiveRebasePlan = {
    generation: 6,
    base: BASE,
    headOid: C3,
    branch: "main",
    commits: [
      { oid: C1, message: "feat: first", summary: "feat: first", authorName: "Ada", authoredAt: 1 },
      { oid: C2, message: "fix: second", summary: "fix: second", authorName: "Ada", authoredAt: 2 },
      { oid: C3, message: "docs: third", summary: "docs: third", authorName: "Ada", authoredAt: 3 },
    ],
    published: false,
    publishedRefs: [],
    note: "只改写当前分支上起点之后的提交。",
  };

  it("拖拽提交行显示实时落点线并在松手后更新顺序、最终预览与提交步骤", async () => {
    apiMocks.interactiveRebasePlan.mockResolvedValueOnce(plan);
    const doneResult: InteractiveRebaseResult = {
      generation: 7,
      completed: true,
      previousHead: C3,
      headOid: "9".repeat(40),
      branch: "main",
      note: "已按计划改写。",
      snapshot: makeOpened().snapshot,
    };
    apiMocks.interactiveRebaseStart.mockResolvedValueOnce(doneResult);
    const onDone = vi.fn();

    render(InteractiveRebaseModal, {
      props: {
        opened: makeOpened(),
        base: BASE,
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone,
      },
    });

    const list = await screen.findByRole("list", { name: "变基步骤" });
    const row1 = list.querySelector<HTMLElement>(`[data-irb-oid="${C1}"]`)!;
    const row3 = list.querySelector<HTMLElement>(`[data-irb-oid="${C3}"]`)!;

    // 拖拽 C3 到 C1 上方：实时显示 drop-above 落点线
    await fireEvent.dragStart(row3);
    expect(row3.classList.contains("dragging")).toBe(true);
    await fireEvent.dragOver(row1);
    expect(row1.dataset.dropPosition).toBe("above");
    expect(row1.classList.contains("drop-above")).toBe(true);

    await fireEvent.drop(row1);
    const order = [...list.querySelectorAll<HTMLElement>("[data-irb-oid]")].map((el) => el.dataset.irbOid);
    expect(order).toEqual([C3, C1, C2]);

    // 预览与变更摘要即时更新，确认后按新顺序提交
    const previewItems = within(screen.getByRole("list", { name: "变基后的提交" })).getAllByRole("listitem");
    expect(previewItems.map((el) => el.textContent)).toEqual([
      expect.stringContaining("docs: third"),
      expect.stringContaining("feat: first"),
      expect.stringContaining("fix: second"),
    ]);
    expect(screen.getByText("顺序已调整")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "开始变基" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(doneResult));
    expect(apiMocks.interactiveRebaseStart.mock.calls[0][3]).toEqual([
      { oid: C3, action: "pick" },
      { oid: C1, action: "pick" },
      { oid: C2, action: "pick" },
    ]);
  });
});

describe("StashPanel 就地逐文件差异浏览、键盘切换与删除确认边界（R8）", () => {
  const STASH_OID = "a".repeat(40);
  const stashState: StashState = {
    generation: 5,
    snapshot: makeOpened().snapshot,
    preview: {
      includeUntracked: false,
      canSave: true,
      summary: "将保存 1 个所选文件。",
      trackedCount: 1,
      untrackedCount: 0,
      ignoredCount: 0,
      trackedPaths: ["src/a.ts"],
      untrackedPaths: [],
      ignoredPaths: [],
    },
    records: [
      {
        oid: STASH_OID,
        message: "部分储藏实验",
        committedAt: 1_700_000_000,
        parentOid: "4".repeat(40),
      },
    ],
  };

  const detail: StashDetail = {
    generation: 5,
    oid: STASH_OID,
    message: "部分储藏实验",
    committedAt: 1_700_000_000,
    files: [
      { path: "src/a.ts", originalPath: null, status: "modified", untracked: false, binary: false, additions: 3, deletions: 1, oldSize: null, newSize: null },
      { path: "src/b.ts", originalPath: null, status: "added", untracked: false, binary: false, additions: 5, deletions: 0, oldSize: null, newSize: null },
    ],
  };

  function diffFor(path: string, lineText: string): DiffResponse {
    return {
      generation: 5,
      path,
      staged: false,
      binary: false,
      text: null,
      summary: "1 行新增。",
      additions: 1,
      deletions: 0,
      complete: true,
      truncated: false,
      snapshot: "snap",
      hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: false, startLine: 0, lineCount: 2 }],
      lines: [
        { kind: "hunk", text: "@@ -1,1 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
        { kind: "add", text: `+${lineText}`, oldNo: null, newNo: 1, hunkIndex: 0 },
      ],
      offset: 0,
      totalLines: 2,
    };
  }

  it("选中储藏即就地展示统计头部与逐文件差异，支持键盘上下切换与确认后删除，并说明部分储藏范围", async () => {
    apiMocks.stashState.mockResolvedValue(stashState);
    apiMocks.stashDetail.mockResolvedValue(detail);
    apiMocks.stashFileDiff.mockImplementation(async (_repo: string, _oid: string, path: string) =>
      diffFor(path, path === "src/a.ts" ? "const alpha = 1;" : "const beta = 2;"),
    );
    apiMocks.deleteStash.mockResolvedValue({ ...stashState, generation: 6, records: [] });

    render(StashPanel, {
      props: {
        opened: makeOpened(),
        disabled: false,
        initialPaths: ["src/a.ts"],
        nextId: () => 1,
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenChanges: vi.fn(),
      },
    });

    // 部分储藏范围明确提示其余未选改动保持不动
    expect(await screen.findByText(/其余未选改动保持不动/)).toBeTruthy();

    // 选中储藏即就地加载首个文件差异并展示统计摘要
    await fireEvent.click(screen.getByRole("button", { name: /预览临时保存 aaaaaaa 内容/ }));
    const head = await waitFor(() => {
      const node = document.querySelector("[data-stash-preview-head]");
      expect(node).toBeTruthy();
      return node!;
    });
    expect(head.textContent).toContain("共 2 个文件");
    expect(head.textContent).toContain("+8");
    expect(head.textContent).toContain("-1");
    await waitFor(() => expect(document.body.textContent).toContain("const alpha = 1;"));

    // 键盘 ArrowDown 直接切到下一个文件并加载差异
    const fileButtons = [...document.querySelectorAll<HTMLButtonElement>(".stash-preview-file")];
    fileButtons[0].focus();
    await fireEvent.keyDown(fileButtons[0], { key: "ArrowDown" });
    await waitFor(() => expect(document.body.textContent).toContain("const beta = 2;"));

    // 通过预览区快捷「删除…」仍必须走 ConfirmDialog 二次确认，取消不删除
    await fireEvent.click(within(head as HTMLElement).getByRole("button", { name: "删除…" }));
    const confirm = await screen.findByRole("dialog", { name: "删除临时保存" });
    await fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(apiMocks.deleteStash).not.toHaveBeenCalled();

    // 确认后才执行删除
    await fireEvent.click(within(head as HTMLElement).getByRole("button", { name: "删除…" }));
    const confirm2 = await screen.findByRole("dialog", { name: "删除临时保存" });
    await fireEvent.click(within(confirm2).getByRole("button", { name: "删除记录" }));
    await waitFor(() => expect(apiMocks.deleteStash).toHaveBeenCalledWith("/repo/twiglane", STASH_OID, true, 5, 1));
  });
});
