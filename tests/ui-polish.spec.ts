import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickMenuItem, rootMenu } from "./helpers/menu";

const windowMocks = vi.hoisted(() => ({
  isWindowMaximized: vi.fn(async () => false),
  watchWindowMaximized: vi.fn(async (_handler: (value: boolean) => void) => () => {}),
}));

vi.mock("../src/lib/window", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/window")>();
  return {
    ...actual,
    isWindowMaximized: windowMocks.isWindowMaximized,
    watchWindowMaximized: windowMocks.watchWindowMaximized,
  };
});
import { api } from "../src/lib/api";
import BranchSwitcher from "../src/lib/components/BranchSwitcher.svelte";
import CommandPalette from "../src/lib/components/CommandPalette.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";
import FileList from "../src/lib/components/FileList.svelte";
import StashPanel from "../src/lib/components/StashPanel.svelte";
import StatusBar from "../src/lib/components/StatusBar.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";
import ViewSwitcher from "../src/lib/components/ViewSwitcher.svelte";
import Welcome from "../src/lib/components/Welcome.svelte";
import { MODIFIER_LABEL } from "../src/lib/brand";
import EmptyState from "../src/lib/components/EmptyState.svelte";
import FileNav from "../src/lib/components/FileNav.svelte";
import SelectMenu from "../src/lib/components/SelectMenu.svelte";
import { ICONS } from "../src/lib/icons";
import InlineCommentEditor from "../src/lib/components/review/InlineCommentEditor.svelte";
import ReviewCommentsDrawer from "../src/lib/components/review/ReviewCommentsDrawer.svelte";
import ReviewCompletionBar from "../src/lib/components/review/ReviewCompletionBar.svelte";
import ReviewSourceCard from "../src/lib/components/review/ReviewSourceCard.svelte";
import ReviewStatePanel from "../src/lib/components/review/ReviewStatePanel.svelte";
import type { ReviewSourceEntry } from "../src/lib/review-actions.svelte";
import type { ReviewComment, StaleCommentBatch } from "../src/lib/review-comments.svelte";
import { reviewCompletion } from "../src/lib/review-completion";
import type { DiffResponse, FileChange, OpenedRepository, StashState } from "../src/lib/types";

const styles = path.resolve(__dirname, "../src/styles");
/** 去掉注释后的样式文本：只按真实规则判定。 */
const css = (name: string) => readFileSync(path.join(styles, name), "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
/** 选择器对应的全部声明块（同一选择器可能出现在多条规则或逗号列表里），合并后返回。 */
function declarations(sheet: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const bodies = [...sheet.matchAll(new RegExp(`(?:^|[}\\n,])\\s*${escaped}\\s*(?:,[^{]*)?\\{([^}]*)\\}`, "g"))].map((match) => match[1]);
  if (bodies.length === 0) throw new Error(`缺少样式规则：${selector}`);
  return bodies.join(";");
}
/** svg 图标的路径签名：同一个图标名渲染出同一组 path。 */
const iconOf = (node: Element | null) => [...(node?.querySelectorAll("svg.icon path") ?? [])].map((item) => item.getAttribute("d")).join("|");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UI/UX 交互与视觉细节", () => {
  it("命令面板高亮命中片段、显示底部提示与匹配计数，并支持 Ctrl+N/Ctrl+P 导航", async () => {
    const runFirst = vi.fn();
    const runSecond = vi.fn();
    render(CommandPalette, {
      props: {
        open: true,
        commands: [
          { id: "a", group: "同步", title: "推送到远程", run: runFirst },
          { id: "b", group: "提交", title: "提交并推送", run: runSecond },
        ],
        onClose: vi.fn(),
      },
    });

    const input = screen.getByRole("combobox", { name: "搜索命令" });
    await fireEvent.input(input, { target: { value: "推送" } });

    const marks = [...document.querySelectorAll(".palette-item mark")].map((node) => node.textContent);
    expect(marks).toEqual(["推送", "推送"]);
    expect(document.querySelector(".palette-foot-count")?.textContent).toBe("共 2 项");

    await fireEvent.keyDown(input, { key: "n", ctrlKey: true });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");

    await fireEvent.keyDown(input, { key: "p", ctrlKey: true });
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
  });

  it("改动文件列表在筛选时高亮文件名与目录、显示匹配数，并支持 / 键聚焦搜索", async () => {
    const files: FileChange[] = [
      {
        path: "src/lib/AppShell.svelte",
        originalPath: null,
        staged: "none",
        unstaged: "modified",
        untracked: false,
        unmerged: false,
      },
      {
        path: "docs/readme.md",
        originalPath: null,
        staged: "none",
        unstaged: "modified",
        untracked: false,
        unmerged: false,
      },
    ];
    let query = "lib";
    const onQuery = vi.fn((next: string) => {
      query = next;
    });
    render(FileList, {
      props: {
        files,
        selected: { path: "src/lib/AppShell.svelte", side: "unstaged" },
        query,
        disabled: false,
        onQuery,
        onSelect: vi.fn(),
        onStage: vi.fn(),
        onUnstage: vi.fn(),
      },
    });

    expect(document.querySelector(".field-count")?.textContent).toBe("1/2");
    expect(document.querySelector(".file-name mark")?.textContent).toBe("lib");

    const listbox = screen.getByRole("listbox", { name: "改动文件" });
    listbox.focus();
    await fireEvent.keyDown(listbox, { key: "/" });
    expect(document.activeElement?.id).toBe("file-search");
  });

  it("分支弹层搜索无匹配时提供带入搜索词的新建分支入口，并高亮匹配分支名", async () => {
    const opened = {
      generation: 1,
      summary: { name: "twiglane", path: "/repo/twiglane", isWorktree: false },
      snapshot: {
        branch: { name: "main", headOid: "abc1234", detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
        files: [],
        mergeInProgress: false,
      },
    } as unknown as OpenedRepository;

    vi.spyOn(api, "branchList").mockResolvedValue({
      generation: 1,
      defaultBranch: "main",
      mergeBases: ["main"],
      branches: [
        { name: "main", remote: false, current: true, upstream: null, oid: "abc1234", merged: false, worktree: null },
        { name: "feature/ux-polish", remote: false, current: false, upstream: null, oid: "def5678", merged: false, worktree: null },
      ],
    } as never);
    vi.spyOn(api, "branchTracking").mockResolvedValue({ generation: 1, branches: [] } as never);

    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    const onCreateBranch = vi.fn();
    const onCreateWorktree = vi.fn();

    render(BranchSwitcher, {
      props: {
        anchor,
        opened,
        blockedReason: null,
        nextId: () => 1,
        onBusy: vi.fn(),
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onCommand: vi.fn(),
        onCreateBranch,
        onCreateWorktree,
        onClose: vi.fn(),
      },
    });

    const input = await screen.findByPlaceholderText("搜索本地或远程分支");
    await waitFor(() => expect(document.querySelectorAll(".branch-option").length).toBeGreaterThanOrEqual(1));

    await fireEvent.input(input, { target: { value: "ux" } });
    await waitFor(() => expect(document.querySelector(".branch-option-name mark")?.textContent).toBe("ux"));

    await fireEvent.input(input, { target: { value: "feature/new-flow" } });
    const createBtn = await screen.findByRole("button", { name: "以「feature/new-flow」新建分支" });
    await fireEvent.click(createBtn);
    expect(onCreateBranch).toHaveBeenCalledWith(undefined, "feature/new-flow");
    // 同一个名字也可以直接放进新工作区（本机仓库才传这个回调）。
    await fireEvent.click(screen.getByRole("button", { name: "在新工作区新建" }));
    expect(onCreateWorktree).toHaveBeenCalledWith("feature/new-flow");
    anchor.remove();
  });

  it("差异区支持 ] 与 [ 键跳转改动块，并在滚动后为工具栏添加 scrolled 状态", async () => {
    const diff: DiffResponse = {
      generation: 1,
      path: "src/app.ts",
      staged: false,
      binary: false,
      truncated: false,
      text: "",
      summary: "",
      complete: true,
      snapshot: "",
      offset: 0,
      totalLines: 8,
      additions: 2,
      deletions: 0,
      lines: [
        { kind: "hunk", text: "@@ -1,2 +1,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
        { kind: "context", text: " a", oldNo: 1, newNo: 1, hunkIndex: 0 },
        { kind: "add", text: "+b", oldNo: null, newNo: 2, hunkIndex: 0 },
        { kind: "context", text: " c", oldNo: 2, newNo: 3, hunkIndex: 0 },
        { kind: "hunk", text: "@@ -10,2 +11,3 @@", oldNo: null, newNo: null, hunkIndex: 1 },
        { kind: "context", text: " x", oldNo: 10, newNo: 11, hunkIndex: 1 },
        { kind: "add", text: "+y", oldNo: null, newNo: 12, hunkIndex: 1 },
        { kind: "context", text: " z", oldNo: 11, newNo: 13, hunkIndex: 1 },
      ],
      hunks: [
        { index: 0, header: "@@ -1,2 +1,3 @@", complete: true, stageable: true, startLine: 0, lineCount: 4 },
        { index: 1, header: "@@ -10,2 +11,3 @@", complete: true, stageable: true, startLine: 4, lineCount: 4 },
      ],
    };

    render(DiffView, {
      props: {
        selection: { path: "src/app.ts", side: "unstaged" },
        diff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: vi.fn(),
        onLoadMore: vi.fn(),
      },
    });

    const scroller = document.querySelector<HTMLElement>(".diff-scroll")!;
    const toolbar = document.querySelector<HTMLElement>(".diff-toolbar")!;
    expect(toolbar.classList.contains("scrolled")).toBe(false);

    scroller.focus();
    await fireEvent.keyDown(scroller, { key: "]" });
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(toolbar.classList.contains("scrolled")).toBe(true);

    await fireEvent.keyDown(scroller, { key: "[" });
    expect(scroller.scrollTop).toBe(0);
    expect(toolbar.classList.contains("scrolled")).toBe(false);
  });

  describe("审查工作台：状态除颜色外都有图标、文字或形状提示", () => {
    const entry = (overrides: Partial<ReviewSourceEntry>): ReviewSourceEntry => ({
      reviewId: "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8",
      repoName: "twiglane",
      projectLabel: "独立仓库",
      active: false,
      inCurrentRepo: true,
      order: null,
      acceptedLabel: "刚刚",
      acceptedAt: 1,
      comments: 0,
      unsent: 0,
      drafts: 0,
      reviewed: 0,
      total: null,
      hue: 238,
      badge: "T",
      details: [],
      ...overrides,
    });

    it("完成栏的警告、错误与成功分项各有不同图标与文字，不只是换颜色", async () => {
      const model = reviewCompletion({
        source: "local",
        commentCount: 2,
        draftCount: 1,
        staleCount: 1,
        handoff: { state: "failed", message: "无法写入意见交接文件" },
        gitResult: { kind: "committed", oid: "abcdef1234567890" },
        worktree: { state: "unknown" },
        returnState: { state: "returned", revision: 1 },
        writeLocked: false,
        canFeedback: true,
      });
      render(ReviewCompletionBar, { props: { model } });
      // 常驻一句最关键的状态（这里是交接失败），其余分项在「详情」浮层里。
      const main = document.querySelector<HTMLElement>(".review-completion-status .review-completion-item")!;
      expect(main.dataset.tone).toBe("error");
      expect(main.querySelector("svg.icon")).not.toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "详情" }));
      const items = [...document.querySelectorAll("#review-completion-details .review-completion-item")];
      expect(items.length).toBeGreaterThan(3);
      for (const item of items) {
        expect(item.querySelector("svg.icon"), item.textContent ?? "").not.toBeNull();
        expect(item.textContent?.trim().length ?? 0).toBeGreaterThan(2);
      }
      const byTone = (tone: string) => items.filter((item) => item.getAttribute("data-tone") === tone);
      const neutral = iconOf(byTone("neutral")[0]);
      const warn = iconOf(byTone("warn")[0]);
      const error = iconOf(byTone("error")[0]);
      const success = iconOf(byTone("success")[0]);
      expect(new Set([neutral, warn, error, success]).size).toBe(4);
      expect(byTone("warn").map((item) => item.textContent?.trim())).toEqual(
        expect.arrayContaining(["1 条草稿未保存", "1 条意见已失效，不会送回", "没有读到工作区状态（按未知处理）"]),
      );
      expect(byTone("error")[0].textContent).toContain("没有被唤起");
      expect(document.querySelector(".review-completion")?.getAttribute("data-tone")).toBe("error");
    });

    it("整页错误态是 alert 并带错误图标，警告态与正常态的图标不同", () => {
      const { unmount } = render(ReviewStatePanel, { props: { kind: "read-failed", title: "读取任务范围失败", message: "起点不可用。", detail: "错误码 baseline_missing" } });
      const failed = document.querySelector("[data-review-state=read-failed]");
      expect(failed?.getAttribute("role")).toBe("alert");
      expect(failed?.querySelector(".empty-icon.err svg.icon")).not.toBeNull();
      const errorIcon = iconOf(failed);
      unmount();
      render(ReviewStatePanel, { props: { kind: "source-expired", title: "审查来源已失效", message: "请重新发起。" } });
      const expired = document.querySelector("[data-review-state=source-expired]");
      expect(expired?.getAttribute("role")).toBe("status");
      expect(expired?.querySelector(".empty-icon.warn svg.icon")).not.toBeNull();
      expect(iconOf(expired)).not.toBe(errorIcon);
    });

    it("来源菜单用文字标出当前来源与最新/较早发起，当前项带 aria-current", async () => {
      render(ReviewSourceCard, {
        props: {
          entries: [
            entry({ active: true, order: "最新发起" }),
            entry({ reviewId: "7a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9", repoName: "review", badge: "R", order: "较早发起", comments: 2, unsent: 1 }),
          ],
          onChoose: vi.fn(),
          onClose: vi.fn(),
        },
      });
      await fireEvent.click(screen.getByRole("button", { name: "选择 Cliora 审查来源" }));
      const rows = [...document.querySelectorAll(".review-source-menu li")];
      expect(rows[0].querySelector("[data-tag=current]")?.textContent).toBe("当前");
      expect(rows[0].querySelector(".review-source-switch")?.getAttribute("aria-current")).toBe("true");
      expect(rows[0].querySelector("[data-order]")?.textContent).toBe("最新发起");
      expect(rows[1].querySelector("[data-tag=current]")).toBeNull();
      expect(rows[1].querySelector("[data-order]")?.textContent).toBe("较早发起");
      expect(rows[1].textContent).toContain("2 条意见（1 条未送回）");
    });

    it("意见编辑器的错误带图标与 alert，失效意见带「已失效」文字标签", () => {
      const anchor = { path: "src/App.svelte", hunkIndex: 0, kind: "del" as const, oldNo: 3, newNo: null, quote: "import x" };
      const { unmount } = render(InlineCommentEditor, { props: { anchor, body: "", error: "意见正文不能为空。", onInput: vi.fn(), onSave: vi.fn(), onCancel: vi.fn() } });
      const error = document.querySelector(".inline-comment-error");
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.querySelector("svg.icon")).not.toBeNull();
      expect(document.querySelector(".inline-comment-editor textarea")?.getAttribute("aria-invalid")).toBe("true");
      unmount();
      const comment: ReviewComment = { id: "c1", anchor, body: "旧意见", createdAt: 1, updatedAt: 1 };
      const stale: StaleCommentBatch[] = [{
        scope: { reviewId: "r", sessionId: "s", worktree: "/w", baselineOid: "a", headOid: "b", rangeVersion: "v", generation: 1 },
        comments: [comment],
        reason: "任务范围已经变化。",
      }];
      render(ReviewCommentsDrawer, { props: { comments: [], stale } });
      const section = document.querySelector(".review-comment-stale");
      expect(section?.querySelector(".review-comment-group-head svg.icon")).not.toBeNull();
      expect(section?.querySelector(".review-stale-tag")?.textContent).toContain("已失效");
      expect(section?.querySelector(".review-comment-card.stale")).not.toBeNull();
    });

    it("当前选择、已审阅与已有意见在样式上有形状提示（选中条、描边、常显）", () => {
      const components = css("components.css");
      // 当前选择：选中行左侧的实心条。
      expect(declarations(components, '.file-row[aria-selected="true"]::before')).toMatch(/content:\s*""/);
      expect(declarations(components, '.file-row[aria-selected="true"]::before')).toMatch(/width:\s*2\.5px/);
      // 已看：复选框本身是形状提示，已看的文件头勾选区再多一圈描边；目录当前行同样有选中条。
      const reviewCss = css("review.css");
      expect(declarations(reviewCss, ".viewed-check.on")).toMatch(/box-shadow:\s*inset 0 0 0 1px currentColor/);
      expect(declarations(reviewCss, '.review-outline-row[aria-selected="true"]::before')).toMatch(/width:\s*2\.5px/);
      // 已有意见：行标记与块标记都有描边，行标记常显、未挂意见的只在悬停/聚焦时出现。
      expect(declarations(components, ".hunk-btn.line-comment.commented")).toMatch(/box-shadow:\s*inset 0 0 0 1px currentColor/);
      expect(declarations(components, ".hunk-btn.hunk-comment.commented")).toMatch(/box-shadow:\s*inset 0 0 0 1px currentColor/);
      expect(components).toMatch(/\.diff-line \.line-comment:not\(\.commented\)[^{]*\{[^}]*opacity:\s*0/);
      // 审查视图的状态点：警告时从圆点换成方块（形状），不只换颜色。
      const review = css("review.css");
      expect(declarations(review, ".view-review-dot")).toMatch(/border-radius:\s*50%/);
      expect(declarations(review, '.view-review-dot[data-tone="warn"]')).toMatch(/border-radius:\s*var\(--radius-xs\)/);
    });
  });

  describe("临时保存预览、筛选、恢复并删除与远端降级", () => {
    const baseOpened = {
      generation: 5,
      summary: { name: "twiglane", path: "/repo/twiglane" },
      draft: "",
      watchDegraded: false,
      snapshot: {
        generation: 5,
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
    } as OpenedRepository;

    const stashStateData: StashState = {
      generation: 5,
      preview: {
        trackedCount: 0,
        untrackedCount: 0,
        ignoredCount: 0,
        trackedPaths: [],
        untrackedPaths: [],
        ignoredPaths: [],
        includeUntracked: false,
        canSave: false,
        summary: "没有可保存的改动。",
      },
      records: [
        { oid: "1111111111111111111111111111111111111111", message: "实验性重构", committedAt: 1_700_000_100 },
        { oid: "2222222222222222222222222222222222222222", message: "修样式细节", committedAt: 1_700_000_000 },
      ],
      snapshot: baseOpened.snapshot,
    };

    it("支持记录筛选、展开预览已跟踪与未跟踪文件及只读差异，以及恢复并删除（含冲突保留记录）", async () => {
      vi.spyOn(api, "stashState").mockResolvedValue(stashStateData);
      const detailSpy = vi.spyOn(api, "stashDetail").mockResolvedValue({
        generation: 5,
        oid: stashStateData.records[0].oid,
        message: stashStateData.records[0].message,
        committedAt: stashStateData.records[0].committedAt,
        files: [
          { path: "src/app.ts", originalPath: null, status: "modified", untracked: false, additions: 2, deletions: 1, binary: false },
          { path: "notes/draft.md", originalPath: null, status: "added", untracked: true, additions: 1, deletions: 0, binary: false },
        ],
      });
      const diffSpy = vi.spyOn(api, "stashFileDiff").mockImplementation(async (_repo, _oid, rel, untracked) => ({
        generation: 5,
        path: rel,
        staged: false,
        binary: false,
        text: null,
        summary: untracked ? "未跟踪新增" : "修改",
        additions: 1,
        deletions: 0,
        complete: true,
        truncated: false,
        snapshot: `stash-${rel}`,
        hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: false, startLine: 0, lineCount: 2 }],
        lines: [
          { kind: "hunk", text: "@@ -1,1 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
          { kind: "add", text: untracked ? "+草稿内容" : "+const ok = true;", oldNo: null, newNo: 1, hunkIndex: 0 },
        ],
        offset: 0,
        totalLines: 2,
      }));
      const popSpy = vi.spyOn(api, "popStash").mockResolvedValue({
        generation: 6,
        oid: stashStateData.records[0].oid,
        kept: true,
        operation: "stash",
        conflicted: true,
        conflictPaths: ["src/app.ts"],
        canAbortMerge: false,
        note: "恢复发生冲突，原保存记录仍保留。",
        snapshot: baseOpened.snapshot,
      });
      const onOpenChanges = vi.fn();

      render(StashPanel, {
        props: {
          opened: baseOpened,
          disabled: false,
          nextId: () => 1,
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          onOpenChanges,
        },
      });

      expect(await screen.findByText("实验性重构")).toBeTruthy();
      expect(screen.getByText("修样式细节")).toBeTruthy();

      // 筛选记录
      const filterInput = screen.getByLabelText("筛选临时保存记录");
      await fireEvent.input(filterInput, { target: { value: "重构" } });
      expect(screen.queryByText("修样式细节")).toBeNull();
      expect(screen.getByText("实验性重构")).toBeTruthy();

      // 展开预览已跟踪与未跟踪文件及只读 DiffView
      await fireEvent.click(screen.getByRole("button", { name: /预览临时保存 1111111 内容/ }));
      await waitFor(() => expect(detailSpy).toHaveBeenCalledWith("/repo/twiglane", stashStateData.records[0].oid, 5, 1));
      expect(await screen.findByText("未跟踪")).toBeTruthy();
      await waitFor(() => expect(diffSpy).toHaveBeenCalledWith("/repo/twiglane", stashStateData.records[0].oid, "src/app.ts", false, 5, 1, null, 0, 0));
      expect(document.body.textContent).toContain("const ok = true;");

      // 切换到未跟踪文件预览
      await fireEvent.click(screen.getByRole("button", { name: /draft\.md/ }));
      await waitFor(() => expect(diffSpy).toHaveBeenCalledWith("/repo/twiglane", stashStateData.records[0].oid, "notes/draft.md", true, 5, 1, null, 0, 0));
      expect(document.body.textContent).toContain("草稿内容");

      // 恢复并删除（冲突时保留记录并提供冲突文件入口）
      await fireEvent.click(screen.getByRole("button", { name: "恢复并删除" }));
      await waitFor(() => expect(popSpy).toHaveBeenCalledWith("/repo/twiglane", stashStateData.records[0].oid, 5, 1));
      const conflictBtn = await screen.findByRole("button", { name: "查看冲突 src/app.ts" });
      await fireEvent.click(conflictBtn);
      expect(onOpenChanges).toHaveBeenCalledWith("src/app.ts");
    });

    it("读取失败不冒充「没有可保存的改动」：摘要、保存按钮与记录区都说明失败，并可就地重新读取", async () => {
      const stateSpy = vi.spyOn(api, "stashState")
        .mockRejectedValueOnce(new Error("无法读取仓库状态。"))
        .mockResolvedValue(stashStateData);
      const onFailure = vi.fn();

      render(StashPanel, {
        props: {
          opened: baseOpened,
          disabled: false,
          nextId: () => 1,
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure,
          onNotice: vi.fn(),
          onOpenChanges: vi.fn(),
        },
      });

      await waitFor(() => expect(onFailure).toHaveBeenCalled());
      const summary = document.querySelector(".stash-summary")!;
      expect(summary.classList.contains("failed")).toBe(true);
      expect(summary.textContent).toContain("没有读到可保存的范围");
      expect(summary.textContent).not.toContain("正在确认");
      expect(screen.queryByText("没有可保存的改动。")).toBeNull();
      // 保存按钮的提示要说清是「还没读到」，而不是「没有改动」。
      const save = screen.getByRole("button", { name: /^临时保存$/ });
      expect(save.getAttribute("title")).toBe("还没读到可保存的范围，先重新读取");
      expect(save.hasAttribute("disabled")).toBe(true);
      // 记录区也不能把「没读到」说成「还没有记录」。
      expect(screen.getByText(/记录没有读到/)).toBeTruthy();
      expect(screen.queryByText("还没有临时保存记录。")).toBeNull();

      // 失败提示里就有恢复入口：不必关掉面板再打开。
      await fireEvent.click(document.querySelector<HTMLElement>("[data-stash-reload]")!);
      await waitFor(() => expect(stateSpy).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(document.querySelector(".stash-summary")?.classList.contains("failed")).toBe(false));
      expect(document.querySelector(".stash-summary")?.textContent?.trim()).toBe("没有可保存的改动。");
      expect(document.querySelector("[data-stash-reload]")).toBeNull();
      expect(screen.getByText("实验性重构")).toBeTruthy();
    });

    it("记录详情读取失败可以就地重新读取这条记录", async () => {
      vi.spyOn(api, "stashState").mockResolvedValue(stashStateData);
      const detailSpy = vi.spyOn(api, "stashDetail")
        .mockRejectedValueOnce(new Error("读取失败"))
        .mockResolvedValue({
          generation: 5,
          oid: stashStateData.records[0].oid,
          message: stashStateData.records[0].message,
          committedAt: stashStateData.records[0].committedAt,
          files: [],
        });

      render(StashPanel, {
        props: {
          opened: baseOpened,
          disabled: false,
          nextId: () => 1,
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          onOpenChanges: vi.fn(),
        },
      });

      expect(await screen.findByText("实验性重构")).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: /预览临时保存 1111111 内容/ }));
      const retry = await screen.findByRole("button", { name: "重新读取这条记录" });
      expect(detailSpy).toHaveBeenCalledTimes(1);
      await fireEvent.click(retry);
      await waitFor(() => expect(detailSpy).toHaveBeenCalledTimes(2));
      expect(await screen.findByText("这条临时保存记录中没有可展示的文件改动。")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "重新读取这条记录" })).toBeNull();
    });

    it("SSH 远端仓库不再有逐行追溯、按块/行放弃、展开上下文、临时保存预览/恢复并删除与工作区的“暂不支持”分支", () => {
      // 这些操作改由远端组件的可选能力提供：旧组件缺少能力时由桥接回 remote_unsupported（「请更新远端组件」），
      // 界面不再预先按「远端仓库」关掉入口。能力缺失的行为见 remote-worktree-ui.spec.ts。
      const source = (file: string) => readFileSync(path.resolve(__dirname, "..", file), "utf8");
      for (const file of [
        "src/App.svelte",
        "src/lib/api.ts",
        "src/lib/types.ts",
        "src/lib/commands.ts",
        "src/lib/components/StashPanel.svelte",
        "src/lib/components/BranchDialog.svelte",
        "src/lib/components/FileTree.svelte",
      ]) {
        const text = source(file);
        expect(text, file).not.toMatch(/暂不支持(逐行追溯|按块|按段展开|预览临时保存|新建工作区|顺手删除分支)/);
        expect(text, file).not.toContain("REMOTE_WORKTREE_REASON");
        expect(text, file).not.toMatch(/REMOTE_(DISCARD_PATCH|CONTEXT_EXPAND|STASH_EXTENDED)_UNSUPPORTED_REASON/);
      }
      expect(source("src/lib/components/StashPanel.svelte")).not.toContain("isRemoteRepositoryKey");
    });

    it("展开预览文件清单统一使用 .st 状态徽标而非未定义的 .badge.status-*", async () => {
      vi.spyOn(api, "stashState").mockResolvedValue(stashStateData);
      vi.spyOn(api, "stashDetail").mockResolvedValue({
        generation: 5,
        oid: stashStateData.records[0].oid,
        message: stashStateData.records[0].message,
        committedAt: stashStateData.records[0].committedAt,
        files: [
          { path: "src/app.ts", originalPath: null, status: "modified", untracked: false, additions: 2, deletions: 1, binary: false },
          { path: "src/added.ts", originalPath: null, status: "added", untracked: false, additions: 3, deletions: 0, binary: false },
          { path: "src/removed.ts", originalPath: null, status: "deleted", untracked: false, additions: 0, deletions: 4, binary: false },
          { path: "src/moved.ts", originalPath: "src/old.ts", status: "renamed", untracked: false, additions: 0, deletions: 0, binary: false },
          { path: "notes/draft.md", originalPath: null, status: "added", untracked: true, additions: 1, deletions: 0, binary: false },
        ],
      });
      vi.spyOn(api, "stashFileDiff").mockResolvedValue({
        generation: 5,
        path: "src/app.ts",
        staged: false,
        binary: false,
        text: null,
        summary: "修改",
        additions: 1,
        deletions: 0,
        complete: true,
        truncated: false,
        snapshot: "snap",
        hunks: [],
        lines: [],
        offset: 0,
        totalLines: 0,
      });

      render(StashPanel, {
        props: {
          opened: baseOpened,
          disabled: false,
          nextId: () => 1,
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          onOpenChanges: vi.fn(),
        },
      });

      await fireEvent.click(await screen.findByRole("button", { name: /预览临时保存 1111111 内容/ }));
      await waitFor(() => expect(document.querySelectorAll(".stash-preview-file .st").length).toBe(5));
      expect(document.querySelector(".stash-preview-file .badge")).toBeNull();
      const badges = [...document.querySelectorAll<HTMLElement>(".stash-preview-file .st")].map((node) => ({
        className: [...node.classList].filter((cls) => !cls.startsWith("svelte-")).join(" "),
        letter: node.textContent?.trim(),
      }));
      expect(badges).toEqual([
        { className: "st st-mod", letter: "M" },
        { className: "st st-add", letter: "A" },
        { className: "st st-del", letter: "D" },
        { className: "st st-ren", letter: "R" },
        { className: "st st-new", letter: "U" },
      ]);
    });

    it("StashPanel 预览差异内复制 Patch 与文件差异走统一 Toast/错误反馈回调", async () => {
      const baseOpened = {
        generation: 1,
        summary: { name: "twiglane", path: "/repo/twiglane" },
        snapshot: {
          generation: 1,
          branch: { name: "main", headOid: "abc1234", detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
          files: [],
        },
        draft: "",
        watchDegraded: false,
      } as unknown as OpenedRepository;

      vi.spyOn(api, "stashState").mockResolvedValue({
        generation: 1,
        snapshot: baseOpened.snapshot,
        preview: {
          includeUntracked: false,
          canSave: false,
          summary: "没有可保存的改动。",
          trackedCount: 0,
          untrackedCount: 0,
          ignoredCount: 0,
          trackedPaths: [],
          untrackedPaths: [],
          ignoredPaths: [],
        },
        records: [{ oid: "2222222222222222222222222222222222222222", message: "复制补丁测试", committedAt: 1_700_000_000 }],
      } as StashState);

      vi.spyOn(api, "stashDetail").mockResolvedValue({
        generation: 1,
        oid: "2222222222222222222222222222222222222222",
        message: "复制补丁测试",
        committedAt: 1_700_000_000,
        files: [
          { path: "src/stash.ts", originalPath: null, status: "modified", untracked: false, binary: false, additions: 1, deletions: 0, oldSize: null, newSize: null },
        ],
      });

      vi.spyOn(api, "stashFileDiff").mockResolvedValue({
        generation: 1,
        path: "src/stash.ts",
        staged: false,
        binary: false,
        text: null,
        summary: "1 行新增。",
        additions: 1,
        deletions: 0,
        complete: true,
        truncated: false,
        snapshot: "snap",
        hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: false, startLine: 0, lineCount: 3 }],
        lines: [
          { kind: "hunk", text: "@@ -1,1 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
          { kind: "context", text: " const a = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
          { kind: "add", text: "+const b = 2;", oldNo: null, newNo: 2, hunkIndex: 0 },
        ],
        offset: 0,
        totalLines: 3,
      });

      const writeText = vi.fn().mockResolvedValue(undefined);
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      try {
        const onNotice = vi.fn();
        const onFailure = vi.fn();

        render(StashPanel, {
          props: {
            opened: baseOpened,
            disabled: false,
            nextId: () => 1,
            onGeneration: vi.fn(),
            onSnapshot: vi.fn(),
            onFailure,
            onNotice,
            onOpenChanges: vi.fn(),
          },
        });

        await fireEvent.click(await screen.findByRole("button", { name: /预览临时保存 2222222 内容/ }));
        const diffLine = await waitFor(() => {
          const node = document.querySelector<HTMLElement>(".stash-preview-diff .diff-line.add");
          expect(node).toBeTruthy();
          return node!;
        });

        // 成功复制此块 Patch → 触发 onNotice 全局 Toast（DiffView 已将复制变体收进「复制」子菜单）
        await fireEvent.contextMenu(diffLine, { clientX: 60, clientY: 60 });
        await pickMenuItem(rootMenu(), "复制", /复制此块差异（Patch）/);
        await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已复制此块差异（Patch）。"));
        expect(writeText).toHaveBeenCalledWith(expect.stringContaining("+const b = 2;"));

        // 剪贴板写入失败 → 触发 onFailure 全局错误反馈
        writeText.mockRejectedValueOnce(new Error("denied"));
        await fireEvent.contextMenu(diffLine, { clientX: 60, clientY: 60 });
        await pickMenuItem(rootMenu(), "复制", /复制当前文件差异/);
        await waitFor(() =>
          expect(onFailure).toHaveBeenCalledWith(
            expect.objectContaining({ code: "clipboard", message: "无法写入剪贴板，请手动复制当前文件差异。" }),
          ),
        );
      } finally {
        if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
        else delete (navigator as { clipboard?: unknown }).clipboard;
      }
    });
  });

  describe("T2 视觉质感、焦点闭环与窄窗边界修复", () => {
    it("TitleBar 修复 Windows 最大化/还原与系统主题 monitor 图标，补齐菜单键盘闭环与快捷键提示", async () => {
      let notifyMaximized: ((value: boolean) => void) | null = null;
      windowMocks.isWindowMaximized.mockResolvedValue(false);
      windowMocks.watchWindowMaximized.mockImplementation(async (listener) => {
        notifyMaximized = listener;
        return () => {};
      });

      const onTheme = vi.fn();
      const onRevealRepo = vi.fn();
      const onCopyRepoPath = vi.fn();
      const { rerender } = render(TitleBar, {
        props: {
          repo: { name: "twiglane", path: "/repo/twiglane" },
          branch: "main",
          ahead: 2,
          behind: 1,
          remoteState: "stale",
          theme: "system",
          platform: "windows",
          onPalette: vi.fn(),
          onRepo: vi.fn(),
          onBranch: vi.fn(),
          onFetch: vi.fn(),
          onPull: vi.fn(),
          onPush: vi.fn(),
          onLoadPending: vi.fn(),
          forcePushAvailable: true,
          onForcePush: vi.fn(),
          onRemote: vi.fn(),
          onTheme,
          onSettings: vi.fn(),
          onRevealRepo,
          onCopyRepoPath,
        },
      });

      // 设置按钮提示为简洁的「打开设置」，仓库按钮右键补齐资源管理器与复制路径；显式非 macOS 平台不受宿主 navigator.platform 干扰
      expect(screen.getByRole("button", { name: "设置" }).getAttribute("title")).toBe("打开设置");
      const platformDesc = Object.getOwnPropertyDescriptor(navigator, "platform");
      Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
      try {
        await fireEvent.contextMenu(screen.getByRole("button", { name: "当前仓库 twiglane" }), { clientX: 30, clientY: 20 });
        await fireEvent.click(await screen.findByRole("menuitem", { name: "在资源管理器中显示" }));
        expect(onRevealRepo).toHaveBeenCalledTimes(1);
        await fireEvent.contextMenu(screen.getByRole("button", { name: "当前仓库 twiglane" }), { clientX: 30, clientY: 20 });
        await fireEvent.click(await screen.findByRole("menuitem", { name: "复制仓库路径" }));
        expect(onCopyRepoPath).toHaveBeenCalledTimes(1);
      } finally {
        if (platformDesc) Object.defineProperty(navigator, "platform", platformDesc);
      }

      // 系统主题按钮使用 monitor 图标（非 eye）
      const themeTrigger = screen.getByRole("button", { name: "主题：跟随系统" });
      expect(iconOf(themeTrigger)).toBe(ICONS.monitor.join("|"));

      // Windows 窗口控制按钮使用 window-maximize / window-restore
      const maxBtn = screen.getByRole("button", { name: "最大化窗口" });
      expect(iconOf(maxBtn)).toBe(ICONS["window-maximize"].join("|"));
      await waitFor(() => expect(notifyMaximized).not.toBeNull());
      await Promise.resolve();
      notifyMaximized!(true);
      await waitFor(() => expect(screen.getByRole("button", { name: "还原窗口" })).toBeTruthy());
      expect(iconOf(screen.getByRole("button", { name: "还原窗口" }))).toBe(ICONS["window-restore"].join("|"));

      // 分支提示透出切换分支快捷键
      const branchBtn = screen.getByRole("button", { name: /当前分支 main/ });
      expect(branchBtn.getAttribute("title")).toContain(`${MODIFIER_LABEL} ⇧ B`);

      // 平铺拉取/推送按钮透出快捷键，更多同步菜单支持 Home/End/Tab/Esc 键盘闭环
      expect(screen.getByRole("button", { name: /^拉取/ }).getAttribute("title")).toContain(`${MODIFIER_LABEL} ⇧ L`);
      expect(screen.getByRole("button", { name: /^推送/ }).getAttribute("title")).toContain(`${MODIFIER_LABEL} ⇧ U`);
      const syncTrigger = screen.getByRole("button", { name: /^更多同步/ });
      syncTrigger.focus();
      await fireEvent.keyDown(syncTrigger, { key: "ArrowDown" });
      await waitFor(() => expect(screen.getByRole("menu", { name: "更多同步" })).toBeTruthy());
      const syncItems = [...document.querySelectorAll<HTMLButtonElement>(".sync-menu .menu-item")];
      expect(syncItems.length).toBeGreaterThanOrEqual(2);
      expect(document.activeElement).toBe(syncItems[0]);

      await fireEvent.keyDown(syncItems[0], { key: "End" });
      expect(document.activeElement).toBe(syncItems[syncItems.length - 1]);
      await fireEvent.keyDown(syncItems[syncItems.length - 1], { key: "Home" });
      expect(document.activeElement).toBe(syncItems[0]);

      // Tab 收起更多同步菜单
      await fireEvent.keyDown(syncItems[0], { key: "Tab" });
      await waitFor(() => expect(screen.queryByRole("menu", { name: "更多同步" })).toBeNull());

      // 主题菜单支持 ArrowUp 打开末项与 Esc 归还焦点
      themeTrigger.focus();
      await fireEvent.keyDown(themeTrigger, { key: "ArrowUp" });
      await waitFor(() => expect(screen.getByRole("menu", { name: "主题" })).toBeTruthy());
      const themeItems = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="主题"] .menu-item')];
      expect(document.activeElement).toBe(themeItems[themeItems.length - 1]);
      await fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu", { name: "主题" })).toBeNull());
      expect(document.activeElement).toBe(themeTrigger);

      await rerender({ theme: "dark" });
      expect(iconOf(screen.getByRole("button", { name: "主题：深色" }))).toBe(ICONS.moon.join("|"));
    });

    it("FileList 搜索时自动展开折叠分组且清空后恢复原折叠态，目录行折叠向右展开向下", async () => {
      const files: FileChange[] = [
        { path: "src/alpha.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
        { path: "docs/guide.md", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
      ];
      let query = "";
      const onSelect = vi.fn();
      const { rerender } = render(FileList, {
        props: {
          files,
          selected: null,
          query,
          disabled: false,
          onQuery: (next: string) => {
            query = next;
          },
          onSelect,
          onStage: vi.fn(),
          onUnstage: vi.fn(),
        },
      });

      // 先折叠「未暂存的改动」分组
      const groupToggle = screen.getByRole("button", { name: /未暂存的改动/ });
      await fireEvent.click(groupToggle);
      expect(groupToggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelectorAll(".file-row")).toHaveLength(0);

      // 输入搜索词后，已折叠分组自动展开展示命中项，计数与可见行一致且支持 ArrowDown/Enter
      await rerender({ query: "alpha" });
      expect(document.querySelector(".field-count")?.textContent).toBe("1/2");
      expect(document.querySelectorAll(".file-row")).toHaveLength(1);
      const searchInput = screen.getByLabelText("搜索改动文件");
      await fireEvent.keyDown(searchInput, { key: "Enter" });
      expect(onSelect).toHaveBeenCalledWith({ path: "src/alpha.ts", side: "unstaged" });

      // 清空搜索词后恢复原先的折叠态
      await rerender({ query: "" });
      expect(screen.getByRole("button", { name: /未暂存的改动/ }).getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelectorAll(".file-row")).toHaveLength(0);

      // 展开分组并切到按目录分组，校验目录折叠箭头方向（展开向下，折叠向右）
      await fireEvent.click(screen.getByRole("button", { name: /未暂存的改动/ }));
      await fireEvent.click(screen.getByRole("button", { name: "目录" }));
      const dirBtn = screen.getByRole("button", { name: /src/ });
      expect(dirBtn.getAttribute("aria-expanded")).toBe("true");
      expect(iconOf(dirBtn)).toBe(ICONS["chevron-down"].join("|"));
      await fireEvent.click(dirBtn);
      expect(dirBtn.getAttribute("aria-expanded")).toBe("false");
      expect(iconOf(dirBtn)).toBe(ICONS["chevron-right"].join("|"));
    });

    it("Welcome 最近仓库点击与搜索回车均严格遵循 disabled 拦截", async () => {
      const recent = Array.from({ length: 6 }, (_, index) => ({
        name: `repo-${index + 1}`,
        path: `/work/repo-${index + 1}`,
        openedAtMs: 1_700_000_000_000 + index * 1000,
      }));
      const onOpen = vi.fn();
      const { rerender } = render(Welcome, {
        props: {
          recent,
          disabled: true,
          disabledReason: "正在初始化 Git 环境",
          onAdd: vi.fn(),
          onClone: vi.fn(),
          onCreate: vi.fn(),
          onOpenRemote: vi.fn(),
          onOpen,
        },
      });

      const firstRow = document.querySelector<HTMLButtonElement>(".welcome-recent > button")!;
      expect(firstRow.disabled).toBe(true);
      await fireEvent.click(firstRow);
      expect(onOpen).not.toHaveBeenCalled();

      const search = screen.getByLabelText("搜索最近仓库");
      await fireEvent.input(search, { target: { value: "repo-2" } });
      await fireEvent.keyDown(search, { key: "Enter" });
      expect(onOpen).not.toHaveBeenCalled();

      // 解除禁用后恢复正常打开
      await rerender({ disabled: false });
      await fireEvent.keyDown(search, { key: "Enter" });
      expect(onOpen).toHaveBeenCalledWith("/work/repo-2");

      // 宿主显式区分写锁与切换阻塞时，recentDisabled=false 允许在写锁下改切其他最近仓库
      onOpen.mockClear();
      await rerender({ disabled: true, recentDisabled: false });
      expect(document.querySelector<HTMLButtonElement>(".welcome-recent > button")!.disabled).toBe(false);
      await fireEvent.keyDown(search, { key: "Enter" });
      expect(onOpen).toHaveBeenCalledWith("/work/repo-2");

      // 兼容 App.svelte SSH 读取连接态：disabledReason="正在读取，稍后再试" 且未传 recentDisabled 时仍允许改切最近仓库
      onOpen.mockClear();
      await rerender({ disabled: true, recentDisabled: undefined, disabledReason: "正在读取，稍后再试" });
      expect(document.querySelector<HTMLButtonElement>(".welcome-recent > button")!.disabled).toBe(false);
      await fireEvent.keyDown(search, { key: "Enter" });
      expect(onOpen).toHaveBeenCalledWith("/work/repo-2");

      // 写入锁（正在写入，稍后再试）仍严格拦截点击与回车
      onOpen.mockClear();
      await rerender({ disabled: true, recentDisabled: undefined, disabledReason: "正在写入，稍后再试" });
      expect(document.querySelector<HTMLButtonElement>(".welcome-recent > button")!.disabled).toBe(true);
      await fireEvent.keyDown(search, { key: "Enter" });
      expect(onOpen).not.toHaveBeenCalled();

      // 无搜索框且最近仓库禁用时，操作卡 ArrowDown 不聚焦到禁用的最近仓库行
      await rerender({ recent: recent.slice(0, 2), disabled: false, recentDisabled: true });
      const firstAction = document.querySelector<HTMLButtonElement>(".welcome-actions > .action-card")!;
      firstAction.focus();
      await fireEvent.keyDown(firstAction, { key: "ArrowDown" });
      expect(document.activeElement).toBe(firstAction);
    });

    it("StatusBar 健康点在降级/警告态聚焦时即显可读说明，失焦或 Esc 收起且 Enter/Space 仍可触发刷新", async () => {
      const onRefresh = vi.fn();
      const { rerender } = render(StatusBar, {
        props: {
          hasRepo: true,
          degraded: true,
          onRefresh,
        },
      });

      const healthBtn = screen.getByRole("button", { name: "文件监听已降级，改动可能需要手动刷新" });
      expect(healthBtn.tagName).toBe("BUTTON");
      expect(healthBtn.getAttribute("title")).toBe("文件监听已降级，改动可能需要手动刷新");

      // 聚焦降级健康点时立即展示状态说明，不依赖鼠标悬停
      await fireEvent.focus(healthBtn);
      expect(document.querySelector(".sb-health-note")?.textContent).toBe("文件监听已降级，改动可能需要手动刷新");

      // 失焦收起说明，再次聚焦后仍可按 Enter / Space 触发手动刷新
      await fireEvent.blur(healthBtn);
      expect(document.querySelector(".sb-health-note")).toBeNull();

      healthBtn.focus();
      await fireEvent.focus(healthBtn);
      expect(document.activeElement).toBe(healthBtn);
      await fireEvent.keyDown(healthBtn, { key: "Enter" });
      expect(onRefresh).toHaveBeenCalledTimes(1);
      await fireEvent.keyDown(healthBtn, { key: " " });
      expect(onRefresh).toHaveBeenCalledTimes(2);

      // 后台有警告时聚焦同样立即显说明，Esc 收起
      await rerender({ hasRepo: true, degraded: false, warning: "磁盘写入受限", onRefresh });
      const warnBtn = screen.getByRole("button", { name: "后台有警告：磁盘写入受限" });
      await fireEvent.focus(warnBtn);
      expect(document.querySelector(".sb-health-note")?.textContent).toBe("后台有警告：磁盘写入受限");
      await fireEvent.keyDown(warnBtn, { key: "Escape" });
      expect(document.querySelector(".sb-health-note")).toBeNull();

      await rerender({ hasRepo: true, degraded: false, warning: null, onRefresh });
      const okBtn = screen.getByRole("button", { name: "后台运行正常" });
      await fireEvent.focus(okBtn);
      expect(document.querySelector(".sb-health-note")).toBeNull();
      await fireEvent.keyDown(okBtn, { key: "Enter" });
      expect(document.querySelector(".sb-health-note")?.textContent).toBe("后台运行正常");
      await fireEvent.keyDown(okBtn, { key: "Escape" });
      expect(document.querySelector(".sb-health-note")).toBeNull();

      // 活动日志按钮默认隐藏，仅在展开中或存在失败计数时浮现；二分排查文案统一中文
      const onToggleActivityLog = vi.fn();
      await rerender({
        hasRepo: true,
        degraded: false,
        warning: null,
        onRefresh,
        activityLogOpen: false,
        activityErrorCount: 0,
        onToggleActivityLog,
        sidebarHidden: true,
        bisectState: {
          active: true,
          generation: 1,
          originalRef: "main",
          currentOid: "abcdef1234567890",
          currentSummary: "test",
          badOid: null,
          goodOids: [],
          skipOids: [],
          remainingSteps: 3,
          remainingCommits: 6,
          culpritOid: null,
          culpritSummary: null,
          statusNote: "",
        },
        onOpenBisect: vi.fn(),
      });
      expect(document.querySelector("[data-activity-log-toggle]")).toBeNull();
      expect(document.querySelector("[data-bisect-status]")?.textContent).toContain("二分排查");
      expect(document.querySelector("[data-bisect-status]")?.textContent).not.toContain("Bisect");

      await rerender({ hasRepo: true, activityLogOpen: false, activityErrorCount: 1, onToggleActivityLog });
      expect(document.querySelector("[data-activity-log-toggle]")).toBeTruthy();
      expect(document.querySelector("[data-activity-error-count]")?.textContent?.trim()).toBe("1");
    });

    it("ViewSwitcher 审查警告角标与计数并列且区分本地审阅与 Cliora 提示，样式层完成窄窗、容器查询、色相与未定义令牌清理", async () => {
      const { rerender } = render(ViewSwitcher, {
        props: {
          view: "review",
          changeCount: 3,
          review: { comments: 4, tone: "warn", mode: "cliora" },
          onView: vi.fn(),
        },
      });
      const reviewBtn = document.querySelector<HTMLButtonElement>('[data-view="review"]')!;
      expect(reviewBtn.querySelector(".count")?.textContent).toBe("4");
      expect(reviewBtn.querySelector('.view-review-dot[data-tone="warn"]')).toBeTruthy();
      expect(reviewBtn.getAttribute("title")).toContain("Cliora 审查工作台");

      await rerender({
        view: "review",
        changeCount: 3,
        review: { comments: 1, tone: "ok", mode: "local" },
        onView: vi.fn(),
      });
      expect(reviewBtn.getAttribute("title")).toContain("本地审阅工作台");
      expect(reviewBtn.getAttribute("title")).not.toContain("Cliora");

      const componentsCss = css("components.css");
      const layoutCss = css("layout.css");
      const reviewCss = css("review.css");

      // 未定义令牌清理
      expect(componentsCss).not.toContain("--scrollbar-gutter");
      // --space-10 已在 tokens.css 补齐为正式刻度（R20 令牌收敛），引用它不再是未定义令牌。
      expect(css("tokens.css")).toMatch(/--space-10:\s*10px;/);
      expect(componentsCss).not.toContain("--text-2xs");

      // Toast 避让终端与三条 @container 修复
      expect(componentsCss).toMatch(/data-terminal-open="true"[\s\S]*--terminal-toast-offset/);
      expect(reviewCss).toMatch(/data-terminal-open="true"[\s\S]*--terminal-toast-offset/);
      expect(reviewCss).not.toMatch(/:root:has\(\.workbench-view\[data-active="true"\] \.review-completion\):not\(:has\(\[data-modal-backdrop\]\)\):not\(:has\(\.modal-fill\)\) \.toasts\s*\{[^}]*--terminal-toast-offset/);
      expect(componentsCss).toContain("container-name: file-content;");
      expect(componentsCss).toContain("@container file-content (max-width: 520px)");
      expect(componentsCss).toContain("@container review (max-width: 720px)");
      expect(componentsCss).not.toMatch(/@container history-detail \(max-width:\s*720px\)\s*\{\s*\.task-split/);
      expect(reviewCss).toContain("container-name: review-outline;");
      expect(reviewCss).toContain("@container review-outline (max-width: 240px)");

      // 审查来源徽标按 --badge-hue 派生色相
      expect(declarations(reviewCss, ".review-source-badge")).toContain("--badge-hue");
      expect(declarations(reviewCss, ".review-source-badge")).toContain("--repo-badge-fg-sat");
      expect(declarations(reviewCss, '.view-review-dot[data-tone="warn"]')).toMatch(/position:\s*static/);

      // 窄窗规则：Welcome 4 入口 2x2、TitleBar 同步文案折叠与窄窗紧凑内边距、ViewSwitcher 最小命中区、FileList 分组头省略、CommitDraft 范围截断
      expect(layoutCss).toMatch(/@media \(max-width:\s*960px\)[\s\S]*\.sync-btn\s*\{[^}]*padding:\s*0 var\(--space-4\)/);
      expect(layoutCss).toMatch(/@media \(max-width:\s*960px\)[\s\S]*\.welcome-actions\.has-remote-action\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
      expect(layoutCss).toMatch(/@media \(max-width:\s*1120px\)[\s\S]*\.sync-btn-label\s*\{\s*display:\s*none;/);
      expect(layoutCss).toMatch(/@media \(max-width:\s*1120px\)[\s\S]*\.sync-pill-label\s*\{\s*display:\s*none;/);
      expect(componentsCss).toMatch(/@container pane-head \(max-width:\s*200px\)[\s\S]*min-width:\s*28px/);
      expect(componentsCss).toContain(".file-group-toggle > span:not(.count)");
      expect(declarations(componentsCss, ".composer-scope")).toMatch(/flex:\s*0 1 auto/);
      expect(declarations(componentsCss, ".composer-scope")).toMatch(/min-width:\s*0/);
    });
  });
});

/** 提示浮层（use:tooltip）经 aria-describedby 关联的文字。 */
function describedText(element: Element): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();
}

describe("R18 不可用原因可达：保持可聚焦、aria-disabled、提示浮层说明原因", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("SelectMenu 带原因不可用时触发按钮可聚焦、点击与方向键都不展开；没有原因时仍是原生 disabled", async () => {
    const onChange = vi.fn();
    const options = [
      { value: "a", label: "甲" },
      { value: "b", label: "乙" },
    ];
    const view = render(SelectMenu, { props: { label: "签名策略", value: "a", options, onChange, disabled: true, disabledReason: "正在读取或写入，稍后再试" } });
    const trigger = screen.getByRole("button", { name: "签名策略" }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    expect(trigger.hasAttribute("title")).toBe(false);
    expect(describedText(trigger)).toBe("正在读取或写入，稍后再试");
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    await fireEvent.click(trigger);
    await fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await view.rerender({ label: "签名策略", value: "a", options, onChange, disabled: true, disabledReason: undefined });
    expect(trigger.disabled).toBe(true);
    expect(trigger.hasAttribute("aria-disabled")).toBe(false);
  });

  it("FileNav 走到头的按钮保持可聚焦，原因可读到，点击不触发", async () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const onBack = vi.fn();
    render(FileNav, {
      props: {
        nav: {
          index: 0,
          total: 3,
          prevReason: "已经是第一个文件",
          nextReason: null,
          onPrev,
          onNext,
          history: { backReason: "没有更早打开的文件", forwardReason: null, recent: [], onBack, onForward: vi.fn(), onOpen: vi.fn() },
        } as never,
      },
    });
    const prev = screen.getByRole("button", { name: "上一个文件" }) as HTMLButtonElement;
    const back = screen.getByRole("button", { name: "后退" }) as HTMLButtonElement;
    for (const [button, reason] of [[prev, "已经是第一个文件"], [back, "没有更早打开的文件"]] as const) {
      expect(button.disabled).toBe(false);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      button.focus();
      expect(document.activeElement).toBe(button);
      expect(describedText(button)).toBe(reason);
      await fireEvent.click(button);
    }
    expect(onPrev).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    const next = screen.getByRole("button", { name: "下一个文件" });
    expect(next.hasAttribute("aria-disabled")).toBe(false);
    expect(describedText(next)).toContain("下一个文件");
    await fireEvent.click(next);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it("EmptyState 由用户操作引起的空状态可选择以 role=status 播报，默认不打断朗读", () => {
    const { container, unmount } = render(EmptyState, { props: { title: "没有匹配的文件" } });
    expect(container.querySelector(".empty-state")?.getAttribute("role")).toBeNull();
    unmount();
    const announced = render(EmptyState, { props: { title: "没有匹配的文件", announce: true } });
    expect(announced.container.querySelector(".empty-state")?.getAttribute("role")).toBe("status");
  });
});
