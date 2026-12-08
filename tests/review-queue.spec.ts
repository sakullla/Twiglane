/**
 * 审查目录与已看（R3、R4）：目录 ⇄ 连续差异双向同步、文件头与目录行的「已看」勾选
 * （勾上后折叠并跳到下一个未看文件，末尾就地说明、不循环）、文件搜索，以及纯键盘的审阅流程。
 * 筛选段、隐藏已审阅、「标记并继续」与单文件模式都已删除，这里同时断言它们不再出现。
 *
 * 组件级用例直接渲染 ReviewWorkbench，审阅记录用 SvelteSet 模拟外壳的响应式集合；
 * App 级用例只用键盘（快捷键）完成已看、撤销与未看跳转。夹具全部写在本文件里。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revealInSystemLabel } from "../src/lib/menu-helpers";
import type { BranchInfo, DiffLine, DiffResponse, FileRow, OpenedRepository, StatusSnapshot, TaskFileChange, TaskReview } from "../src/lib/types";

const mocks = vi.hoisted(() => {
  const created = new Map<string, ReturnType<typeof vi.fn>>();
  const api = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (_target, name) => {
      if (typeof name !== "string") return undefined;
      if (!created.has(name)) created.set(name, vi.fn());
      return created.get(name)!;
    },
  });
  return { api, created, listenEvent: vi.fn(), pickDirectory: vi.fn(), pickFile: vi.fn() };
});

const deepLink = vi.hoisted(() => ({
  getCurrent: vi.fn(async (): Promise<string[] | null> => null),
  onOpenUrl: vi.fn(async (_handler: (urls: string[]) => void) => () => {}),
}));

vi.mock("@tauri-apps/plugin-deep-link", () => ({ getCurrent: deepLink.getCurrent, onOpenUrl: deepLink.onOpenUrl }));
vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";
import ReviewOutline from "../src/lib/components/review/ReviewOutline.svelte";
import ReviewWorkbench from "../src/lib/components/review/ReviewWorkbench.svelte";
import type { ReviewQueueControl } from "../src/lib/components/review/ReviewWorkbench.svelte";
import { resetClioraReview } from "../src/lib/cliora-review.svelte";
import { resetReviewComments, type ReviewComment } from "../src/lib/review-comments.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetReviewWorkbench } from "../src/lib/review-workbench.svelte";
import { shortcutCommand } from "../src/lib/shortcuts";
import { commandById, commandAvailable, commandReason, type CommandState } from "../src/lib/commands";
import { ALL_VIEWED, nextUnreviewedAfter, noMoreUnviewedAfter, reviewLayoutTier } from "../src/lib/ui";

/* ------------------------------ 夹具 ------------------------------ */

const WORKTREE = "C:/work/代码 demo";
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const REVIEW_A = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
const SESSION_A = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";
const PATHS = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];

const branch: BranchInfo = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: HEAD,
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  liveRemoteChecked: false,
  remoteCheckedAtMs: 0,
  remoteCheckStale: false,
};

const snapshot: StatusSnapshot = {
  generation: 4,
  branch,
  files: [{ path: "src/a.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false }],
};

const opened: OpenedRepository = { summary: { name: "demo", path: WORKTREE }, generation: 4, snapshot, draft: "", watchDegraded: false };

function taskFile(path: string): TaskFileChange {
  return { path, originalPath: null, status: "modified", additions: 1, deletions: 0, binary: false, oldSize: null, newSize: null, untracked: false, unmerged: false };
}

function taskFixture(paths: string[] = PATHS): TaskReview {
  return {
    generation: 4,
    worktree: WORKTREE,
    baselineRef: BASE,
    baselineOid: BASE,
    headOid: HEAD,
    branch,
    commits: [],
    commitCount: 0,
    commitsTruncated: false,
    files: paths.map(taskFile),
    filesTotal: paths.length,
    filesTruncated: false,
    additions: paths.length,
    deletions: 0,
    dirty: true,
    untrackedFiles: 0,
    conflicted: false,
    empty: paths.length === 0,
    rangeVersion: "range-1",
    message: `读取成功：最终净改动 ${paths.length} 个文件。`,
  };
}

function diffFor(path: string): DiffResponse {
  const lines: DiffLine[] = [
    { kind: "context", text: " keep", oldNo: 1, newNo: 1, hunkIndex: 0 },
    { kind: "add", text: "+" + path, oldNo: null, newNo: 2, hunkIndex: 0 },
  ];
  return {
    generation: 4,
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
    hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: true, startLine: 0, lineCount: 2 }],
    lines,
    offset: 0,
    totalLines: 2,
  };
}

function comment(path: string): ReviewComment {
  return {
    id: `c-${path}`,
    anchor: { path, hunkIndex: 0, kind: "add", oldNo: null, newNo: 2, quote: "+x" },
    body: "改一下",
    createdAt: 1,
    updatedAt: 1,
  };
}

function resetMocks(): void {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.listenEvent.mockReset();
  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.pickFile.mockResolvedValue(null);
  deepLink.getCurrent.mockReset();
  deepLink.onOpenUrl.mockReset();
  deepLink.getCurrent.mockResolvedValue(null);
  deepLink.onOpenUrl.mockResolvedValue(() => {});
  const git = { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" };
  mocks.api.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git,
    recent: [{ name: "demo", path: WORKTREE, openedAtMs: 1 }],
    settingsWarning: null,
  });
  mocks.api.detectGit.mockResolvedValue(git);
  mocks.api.cancelReads.mockResolvedValue(undefined);
  mocks.api.saveDraft.mockResolvedValue(undefined);
  mocks.api.setTheme.mockResolvedValue(undefined);
  mocks.api.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
  mocks.api.openRepository.mockResolvedValue(opened);
  mocks.api.refreshStatus.mockResolvedValue(snapshot);
  mocks.api.loadDiff.mockImplementation(async (_path: string, relative: string) => diffFor(relative));
  mocks.api.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: HEAD,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot,
  });
  mocks.api.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.api.repoHeads.mockResolvedValue([]);
  mocks.api.clioraReviewRequest.mockResolvedValue({ reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: BASE });
  mocks.api.clioraReviewSources.mockResolvedValue(null);
  mocks.api.clioraReviewReceipt.mockResolvedValue(undefined);
  mocks.api.clioraReviewReturn.mockResolvedValue(undefined);
  mocks.api.clioraReviewForget.mockResolvedValue(undefined);
  mocks.api.repositoryDirectory.mockImplementation(async (_repo: string, path: string) => ({ generation: 4, path, entries: [], errors: [] }));
  mocks.api.taskReview.mockResolvedValue(taskFixture());
  mocks.api.loadTaskDiff.mockImplementation(async (_w: string, _b: string, _h: string, path: string) => diffFor(path));
  mocks.api.taskReviewToken.mockImplementation(async (_w: string, baseline: string, _h: string, path: string) => ({
    generation: 4,
    path,
    baselineOid: baseline,
    state: "current",
    token: `tok:${path}`,
    status: "modified",
    untracked: false,
    message: "已确认当前快照。",
  }));
}

beforeEach(() => {
  resetMocks();
  resetClioraReview();
  resetReviewProgress();
  resetReviewComments();
  resetReviewWorkbench();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetClioraReview();
  resetReviewComments();
});

/* --------------------------- 组件级夹具 --------------------------- */

function workbenchProps(overrides: Record<string, unknown> = {}) {
  return {
    opened,
    active: true,
    request: { baseline: BASE, origin: "cliora" as const, nonce: 1 },
    nextId: () => 7,
    fullFile: false,
    onFullFile: vi.fn(),
    onGeneration: vi.fn(),
    reviewed: new SvelteSet<string>(),
    onToggleReview: vi.fn(),
    onSelection: vi.fn(),
    onReviewNav: vi.fn(),
    workbenchId: REVIEW_A,
    ...overrides,
  };
}

/** 有状态的审阅记录：标记与撤销都改同一个响应式集合，像外壳一样。 */
function reviewState(initial: string[] = []) {
  const reviewed = new SvelteSet<string>(initial);
  const onToggleReview = vi.fn((path: string) => {
    if (reviewed.has(path)) reviewed.delete(path);
    else reviewed.add(path);
  });
  const onMarkReviewed = vi.fn(async (path: string) => {
    reviewed.add(path);
    return true;
  });
  return { reviewed, onToggleReview, onMarkReviewed };
}

function outline(): HTMLElement {
  return screen.getByRole("listbox", { name: "任务文件" });
}

function outlinePaths(): string[] {
  return [...outline().querySelectorAll<HTMLElement>(".review-outline-row")].map((row) => row.dataset.path ?? "");
}

function selectedPath(): string | null {
  return outline().querySelector<HTMLElement>('[aria-selected="true"]')?.dataset.path ?? null;
}

function outlineRow(path: string): HTMLElement {
  const row = outline().querySelector<HTMLElement>(`.review-outline-row[data-path="${path}"]`);
  if (!row) throw new Error(`目录里没有 ${path}`);
  return row;
}

function block(path: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.multi-file[data-path="${path}"]`);
}

function focusedBlock(): string | null {
  return document.querySelector<HTMLElement>(".multi-file.focused")?.dataset.path ?? null;
}

/* ------------------------------ 纯函数 ------------------------------ */

describe("目录纯函数与命令", () => {
  const rows = PATHS.map((path) => ({ path, side: "unstaged" as const }));

  it("下一站只往后找未看文件，到末尾返回 null 而不是回到开头", () => {
    const reviewed = new Set(["src/b.ts"]);
    expect(nextUnreviewedAfter(rows, "src/a.ts", reviewed)?.path).toBe("src/c.ts");
    expect(nextUnreviewedAfter(rows, "src/d.ts", reviewed)).toBeNull();
    // 当前文件不在目录里时从头找。
    expect(nextUnreviewedAfter(rows, "src/zzz.ts", reviewed)?.path).toBe("src/a.ts");
    expect(nextUnreviewedAfter(rows, "src/c.ts", new Set(["src/d.ts"]))).toBeNull();
    // 末尾说明只表示阅读进度，不说批准或完成。
    expect(ALL_VIEWED).toBe("已全部看完（仅表示阅读进度）");
    expect(noMoreUnviewedAfter(2)).toContain("前面还有 2 个未看");
    expect(`${ALL_VIEWED}${noMoreUnviewedAfter(1)}`).not.toMatch(/批准|通过|完成审查/);
  });

  it("工作台宽度分三档：≥1100、720–1100、<720", () => {
    expect(reviewLayoutTier(1280)).toBe("wide");
    expect(reviewLayoutTier(1100)).toBe("wide");
    expect(reviewLayoutTier(1099)).toBe("medium");
    expect(reviewLayoutTier(720)).toBe("medium");
    expect(reviewLayoutTier(719)).toBe("narrow");
    // 尚未测量时按宽档，不在首帧把目录收起来。
    expect(reviewLayoutTier(0)).toBe("wide");
  });

  it("Alt+Shift+M 与标记并继续、筛选、隐藏命令已删除；Alt+M 与 Alt+Shift+←/→ 保留", () => {
    expect(shortcutCommand({ key: "M", code: "KeyM", altKey: true, shiftKey: true })).toBeNull();
    // macOS ⌥⇧M 产生组合字符，也不再触发任何命令。
    expect(shortcutCommand({ key: "Â", code: "KeyM", altKey: true, shiftKey: true })).toBeNull();
    expect(shortcutCommand({ key: "m", code: "KeyM", altKey: true })).toBe("review.toggle");
    expect(shortcutCommand({ key: "ArrowRight", altKey: true, shiftKey: true })).toBe("review.next");
    expect(shortcutCommand({ key: "ArrowLeft", altKey: true, shiftKey: true })).toBe("review.prev");
    for (const id of ["review.markNext", "review.hide", "review.filter.all", "review.filter.unreviewed", "review.filter.commented"]) {
      expect(commandById(id)).toBeUndefined();
    }
  });

  it("命令可用性：上一个/下一个/已看只在审查视图可用，其他视图说明原因", () => {
    const base = { hasRepo: true, workspaceView: "task" } as CommandState;
    const review = { prevReason: null, nextReason: null, toggleReason: null, reviewed: false, remaining: 2, total: 3 };
    for (const id of ["review.prev", "review.next", "review.toggle"]) {
      const command = commandById(id)!;
      expect(commandAvailable(command, base)).toBe(false);
      expect(commandReason(command, base)).toBe("只在审查视图里可用");
      expect(commandAvailable(command, { ...base, review })).toBe(true);
      // 改动视图即使带着队列状态也不放行。
      expect(commandAvailable(command, { ...base, workspaceView: "changes", review })).toBe(false);
      expect(commandReason(command, { ...base, workspaceView: "changes", review })).toBe("只在审查视图里可用");
    }
  });
});

/* --------------------------- 组件：只有一种阅读方式 --------------------------- */

describe("单一阅读模式与被删入口（R3、R4）", () => {
  it("只有连续阅读：没有单文件/连续切换、筛选段、隐藏已审阅、标记并继续、按块/行暂存、范围内提交、回到提交区与编辑", async () => {
    render(ReviewWorkbench, { props: workbenchProps({ ...reviewState(), onFileHistory: vi.fn(), onCopyPaths: vi.fn(), onReveal: vi.fn() }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    expect(document.querySelector(".multi-stack")).toBeTruthy();
    expect(outlinePaths()).toEqual(PATHS);
    for (const name of [/^单文件$/, /^连续$/, /标记并继续/, /隐藏已审阅/, /^未审阅/, /^有意见/, /清除筛选/, /按块\/行暂存/, /范围内提交/, /回到提交区/, /^编辑/, /更多审查操作/, /回到单文件/, /退出多选/, /暂存/]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByRole("group", { name: "队列筛选" })).toBeNull();
    expect(screen.queryByRole("group", { name: "阅读模式" })).toBeNull();
    // 右键菜单只有阅读类动作。
    await fireEvent.contextMenu(outlineRow("src/b.ts"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "查看文件历史" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "复制相对路径" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: revealInSystemLabel(false) })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "在文件管理器中显示" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /暂存|已审阅|编辑/ })).toBeNull();
  });
});

/* --------------------------- 组件：目录 ⇄ 差异同步 --------------------------- */

describe("目录与连续差异双向同步（R3）", () => {
  it("点目录里的文件：右侧定位到这个文件块；再点当前文件也会重新定位", async () => {
    render(ReviewWorkbench, { props: workbenchProps({ ...reviewState() }) });
    await waitFor(() => expect(focusedBlock()).toBe("src/a.ts"));
    await fireEvent.click(outlineRow("src/c.ts"));
    await waitFor(() => expect(selectedPath()).toBe("src/c.ts"));
    await waitFor(() => expect(focusedBlock()).toBe("src/c.ts"));
    const scroller = document.querySelector<HTMLElement>(".multi-stack-scroll")!;
    const placed = scroller.scrollTop;
    // 用户滚开之后再点同一个文件：重新回到它的块首。
    await fireEvent.wheel(scroller);
    scroller.scrollTop = 0;
    await fireEvent.click(outlineRow("src/c.ts"));
    await waitFor(() => expect(scroller.scrollTop).toBe(placed));
  });

  it("用户滚动差异时，目录高亮跟随视口最上面的文件", async () => {
    const onSelection = vi.fn();
    render(ReviewWorkbench, { props: workbenchProps({ ...reviewState(), onSelection }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    const scroller = document.querySelector<HTMLElement>(".multi-stack-scroll")!;
    // 只有用户自己动过滚动才跟随：程序定位不会反向改选择。
    await fireEvent.wheel(scroller);
    scroller.scrollTop = 300;
    await fireEvent.scroll(scroller);
    await waitFor(() => expect(selectedPath()).toBe("src/b.ts"));
    expect(onSelection).toHaveBeenLastCalledWith("src/b.ts");
    expect(outline().getAttribute("aria-activedescendant")).toBe(outlineRow("src/b.ts").id);
  });

  it("目录键盘：↑/↓ 切换并定位，空格切换已看", async () => {
    const state = reviewState();
    render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    await fireEvent.keyDown(outline(), { key: "ArrowDown" });
    await waitFor(() => expect(selectedPath()).toBe("src/b.ts"));
    await waitFor(() => expect(focusedBlock()).toBe("src/b.ts"));
    await fireEvent.keyDown(outline(), { key: " " });
    await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/b.ts"));
    // 勾上后跳到 b 之后的下一个未看文件。
    await waitFor(() => expect(selectedPath()).toBe("src/c.ts"));
  });

  it("大任务目录按固定行高虚拟化：上万文件只挂载视口附近的行，当前文件仍可定位", async () => {
    const many = Array.from({ length: 12000 }, (_, index) => `src/f${String(index).padStart(5, "0")}.ts`);
    mocks.api.taskReview.mockResolvedValue(taskFixture(many));
    render(ReviewWorkbench, { props: workbenchProps({ ...reviewState() }) });
    await waitFor(() => expect(selectedPath()).toBe(many[0]));
    const space = outline().querySelector<HTMLElement>(".review-outline-space")!;
    expect(space.style.height).toBe(`${many.length * 30}px`);
    expect(outlinePaths().length).toBeLessThanOrEqual(60);
    // 滚动目录后只换一批行，行的纵向位置按在全表里的序号排。
    outline().scrollTop = 30 * 6000;
    await fireEvent.scroll(outline());
    await waitFor(() => expect(outlinePaths()).toContain(many[6000]));
    expect(outlinePaths().length).toBeLessThanOrEqual(60);
    expect(outlineRow(many[6000]).style.top).toBe(`${6000 * 30}px`);
  });

  it("目录隐藏期间当前文件变化：不做无效定位，重新显示时按真实滚动位置把当前文件滚进视口", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const rows: FileRow[] = Array.from({ length: 200 }, (_, index) => ({
      path: `src/f${String(index).padStart(3, "0")}.ts`,
      originalPath: null,
      staged: "none",
      unstaged: "modified",
      untracked: false,
      unmerged: false,
      side: "unstaged",
    }));
    const base = { rows, total: rows.length, query: "", onQuery: vi.fn(), viewed: new Set<string>(), onSelect: vi.fn() };
    const { rerender } = render(ReviewOutline, { props: { ...base, current: rows[0].path } });
    const host = document.querySelector<HTMLElement>(".review-outline-list")!;
    let height = 0; // 收起 / 抽屉关闭：display:none
    Object.defineProperty(host, "clientHeight", { configurable: true, get: () => height });
    const paths = () => [...host.querySelectorAll<HTMLElement>(".review-outline-row")].map((row) => row.dataset.path);

    await rerender({ ...base, current: rows[120].path });
    await tick();
    // 隐藏时不写 scrollTop，渲染窗口也不跳到一个真实滚动位置对不上的地方。
    expect(host.scrollTop).toBe(0);
    expect(paths()).toContain(rows[0].path);
    // 当前行不在已挂载的窗口里：不指向不存在的 id。
    expect(host.getAttribute("aria-activedescendant")).toBeNull();

    height = 300;
    for (const callback of [...callbacks]) callback([{ target: host } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    await tick();
    await waitFor(() => expect(host.scrollTop).toBe(121 * 30 - 300));
    await waitFor(() => expect(paths()).toContain(rows[120].path));
    const currentRow = host.querySelector<HTMLElement>(`.review-outline-row[data-path="${rows[120].path}"]`)!;
    expect(currentRow.getAttribute("aria-selected")).toBe("true");
    expect(host.getAttribute("aria-activedescendant")).toBe(currentRow.id);

    // 显示状态下用户手动把目录滚开：当前行被卸载时 activedescendant 也随之清空。
    host.scrollTop = 0;
    await fireEvent.scroll(host);
    await waitFor(() => expect(paths()).toContain(rows[0].path));
    expect(paths()).not.toContain(rows[120].path);
    expect(host.getAttribute("aria-activedescendant")).toBeNull();
  });

  it("文件搜索只缩小目录与差异，不改进度总数", async () => {
    render(ReviewWorkbench, { props: workbenchProps({ ...reviewState(["src/b.ts"]) }) });
    await waitFor(() => expect(outlinePaths()).toEqual(PATHS));
    await fireEvent.input(screen.getByLabelText("搜索任务文件"), { target: { value: "c.ts" } });
    await waitFor(() => expect(outlinePaths()).toEqual(["src/c.ts"]));
    expect(screen.getByLabelText("已看 1 个，共 4 个任务文件")).toBeTruthy();
    await fireEvent.input(screen.getByLabelText("搜索任务文件"), { target: { value: "zzz" } });
    await waitFor(() => expect(outline().textContent).toContain("没有匹配“zzz”的任务文件"));
    await fireEvent.click(within(outline()).getByRole("button", { name: "清除搜索" }));
    await waitFor(() => expect(outlinePaths()).toEqual(PATHS));
  });
});

/* --------------------------- 组件：已看 → 折叠 → 下一个 --------------------------- */

describe("已看勾选（R4）", () => {
  it("文件头勾选已看：确认快照后这个文件折叠，并定位到下一个未看文件（跳过已看的）", async () => {
    const state = reviewState(["src/b.ts"]);
    render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
    await waitFor(() => expect(block("src/a.ts")?.classList.contains("expanded")).toBe(true));
    // 已看的 b 一开始就是折叠的，勾选与文字同时标出。
    await waitFor(() => expect(block("src/b.ts")?.classList.contains("expanded")).toBe(false));
    const headBox = within(block("src/a.ts")!).getByRole("checkbox", { name: "已看 src/a.ts" }) as HTMLInputElement;
    expect(headBox.checked).toBe(false);
    await fireEvent.click(headBox);
    await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/a.ts"));
    await waitFor(() => expect(block("src/a.ts")?.classList.contains("expanded")).toBe(false));
    await waitFor(() => expect(selectedPath()).toBe("src/c.ts"));
    await waitFor(() => expect(focusedBlock()).toBe("src/c.ts"));
    expect((within(outlineRow("src/a.ts")).getByRole("checkbox", { name: "已看 src/a.ts" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByLabelText("已看 2 个，共 4 个任务文件")).toBeTruthy();
  });

  it("取消已看：只撤销记录并重新展开这个文件，不跳走", async () => {
    const state = reviewState(["src/b.ts"]);
    render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
    await waitFor(() => expect(block("src/b.ts")?.classList.contains("expanded")).toBe(false));
    await fireEvent.click(within(outlineRow("src/b.ts")).getByRole("checkbox", { name: "已看 src/b.ts" }));
    expect(state.onToggleReview).toHaveBeenCalledWith("src/b.ts");
    expect(state.onMarkReviewed).not.toHaveBeenCalled();
    await waitFor(() => expect(block("src/b.ts")?.classList.contains("expanded")).toBe(true));
    expect(selectedPath()).toBe("src/a.ts");
  });

  it("勾完最后一个未看文件：明确提示已全部看完（仅表示阅读进度），停在原处不循环", async () => {
    const state = reviewState(["src/a.ts", "src/b.ts", "src/c.ts"]);
    render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    await fireEvent.click(outlineRow("src/d.ts"));
    await waitFor(() => expect(selectedPath()).toBe("src/d.ts"));
    await fireEvent.click(within(outlineRow("src/d.ts")).getByRole("checkbox", { name: "已看 src/d.ts" }));
    const note = await screen.findByText(ALL_VIEWED);
    expect(note.closest("[role=status]")).toBeTruthy();
    expect(selectedPath()).toBe("src/d.ts");
    expect(document.body.textContent).not.toMatch(/批准/);
    // 主动去别的文件后说明收起。
    await fireEvent.click(outlineRow("src/a.ts"));
    await waitFor(() => expect(screen.queryByText(ALL_VIEWED)).toBeNull());
  });

  it("后面没有未看、前面还有时说明前面还剩几个，不回到开头", async () => {
    const state = reviewState();
    render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    await fireEvent.click(within(outlineRow("src/d.ts")).getByRole("checkbox", { name: "已看 src/d.ts" }));
    await screen.findByText(noMoreUnviewedAfter(3));
    expect(state.reviewed.has("src/a.ts")).toBe(false);
  });

  it("确认快照失败时停在原处：勾选不保持、也不跳走", async () => {
    const state = reviewState();
    state.onMarkReviewed.mockImplementationOnce(async () => false);
    render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    const box = within(outlineRow("src/a.ts")).getByRole("checkbox", { name: "已看 src/a.ts" }) as HTMLInputElement;
    await fireEvent.click(box);
    await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/a.ts"));
    await tick();
    await tick();
    expect(box.checked).toBe(false);
    expect(selectedPath()).toBe("src/a.ts");
    expect(block("src/a.ts")?.classList.contains("expanded")).toBe(true);
  });

  it("迟到的确认不覆盖更新的位置：确认期间用户点了别的文件，只保留标记、不跳走", async () => {
    const state = reviewState();
    let confirm!: (ok: boolean) => void;
    state.onMarkReviewed.mockImplementationOnce(
      (path: string) =>
        new Promise<boolean>((resolve) => {
          confirm = (ok) => {
            if (ok) state.reviewed.add(path);
            resolve(ok);
          };
        }),
    );
    render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    await fireEvent.click(within(block("src/a.ts")!).getByRole("checkbox", { name: "已看 src/a.ts" }));
    await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/a.ts"));
    // 确认还没回来：用户从目录去了 d。
    await fireEvent.click(outlineRow("src/d.ts"));
    await waitFor(() => expect(selectedPath()).toBe("src/d.ts"));
    confirm(true);
    await waitFor(() => expect(block("src/a.ts")?.classList.contains("expanded")).toBe(false));
    await tick();
    await tick();
    expect(state.reviewed.has("src/a.ts")).toBe(true);
    expect(selectedPath()).toBe("src/d.ts");
    expect(focusedBlock()).toBe("src/d.ts");
    expect(document.querySelector('[data-notice="viewed"]')).toBeNull();
  });

  it("迟到的确认不跨来源跳转：确认期间换了来源，新来源停在自己的位置", async () => {
    const state = reviewState();
    let confirm!: (ok: boolean) => void;
    state.onMarkReviewed.mockImplementationOnce(
      (path: string) =>
        new Promise<boolean>((resolve) => {
          confirm = (ok) => {
            if (ok) state.reviewed.add(path);
            resolve(ok);
          };
        }),
    );
    const view = render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    await fireEvent.click(within(outlineRow("src/c.ts")).getByRole("checkbox", { name: "已看 src/c.ts" }));
    await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/c.ts"));
    await view.rerender({ ...workbenchProps({ ...state }), workbenchId: "other-source" });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    confirm(true);
    await tick();
    await tick();
    await tick();
    // 旧来源里 c 之后的下一个未看是 d：不能带到新来源里。
    expect(selectedPath()).toBe("src/a.ts");
    expect(document.querySelector('[data-notice="viewed"]')).toBeNull();
  });

  it("控制面交给外壳：已看计数与切换同源，切换走同一条「折叠并跳到下一个」路径", async () => {
    const onQueue = vi.fn();
    const state = reviewState(["src/c.ts"]);
    render(ReviewWorkbench, { props: workbenchProps({ ...state, onQueue }) });
    await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
    await waitFor(() => expect(onQueue.mock.calls.at(-1)?.[0]).toMatchObject({ total: 4, reviewed: 1 }));
    (onQueue.mock.calls.at(-1)?.[0] as ReviewQueueControl).toggle("src/a.ts");
    await waitFor(() => expect(selectedPath()).toBe("src/b.ts"));
    await waitFor(() => expect(onQueue.mock.calls.at(-1)?.[0]).toMatchObject({ total: 4, reviewed: 2 }));
  });

  it("有意见的文件在目录行上标出意见数", async () => {
    render(ReviewWorkbench, { props: workbenchProps({ ...reviewState(), comments: [comment("src/c.ts")] }) });
    await waitFor(() => expect(outlinePaths()).toEqual(PATHS));
    expect(within(outlineRow("src/c.ts")).getByLabelText("1 条意见")).toBeTruthy();
    expect(within(outlineRow("src/a.ts")).queryByLabelText(/条意见/)).toBeNull();
  });
});

/* --------------------------- App：纯键盘流程 --------------------------- */

function reviewUrl(): string {
  return `twiglane://review?v=2&reviewId=${REVIEW_A}&sessionId=${SESSION_A}&worktreePath=${encodeURIComponent(WORKTREE)}&baseline=${BASE}`;
}

function activeWorkbench(): HTMLElement {
  return document.querySelector<HTMLElement>('.workbench-view[data-view-scope="review"] .review-workbench')!;
}

function appSelected(): string | null {
  return activeWorkbench().querySelector<HTMLElement>('[role="listbox"][aria-label="任务文件"] [aria-selected="true"]')?.dataset.path ?? null;
}

async function key(init: KeyboardEventInit): Promise<void> {
  window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
  await tick();
}

describe("纯键盘连续审阅（R4）", () => {
  it("只用键盘完成已看（折叠并跳到下一个）、撤销与未看跳转，末尾不循环", async () => {
    deepLink.getCurrent.mockResolvedValue([reviewUrl()]);
    render(App);
    await waitFor(() => expect(appSelected()).toBe("src/a.ts"), { timeout: 8000 });
    const progress = (reviewed: number) => within(activeWorkbench()).getByLabelText(`已看 ${reviewed} 个，共 4 个任务文件`);

    // 下一个/上一个未看：Alt+Shift+→/←。
    await key({ key: "ArrowRight", altKey: true, shiftKey: true });
    await waitFor(() => expect(appSelected()).toBe("src/b.ts"));
    await key({ key: "ArrowLeft", altKey: true, shiftKey: true });
    await waitFor(() => expect(appSelected()).toBe("src/a.ts"));

    // Alt+M：已看 → 折叠并跳到下一个未看。
    for (const [path, next, count] of [["src/a.ts", "src/b.ts", 1], ["src/b.ts", "src/c.ts", 2], ["src/c.ts", "src/d.ts", 3]] as const) {
      expect(appSelected()).toBe(path);
      await key({ key: "m", code: "KeyM", altKey: true });
      await waitFor(() => expect(progress(count)).toBeTruthy());
      await waitFor(() => expect(appSelected()).toBe(next));
    }
    expect(mocks.api.taskReviewToken).toHaveBeenCalledWith(WORKTREE, BASE, HEAD, "src/a.ts", expect.any(Number), expect.any(Number));
    // 已删除的 Alt+Shift+M 不再标记或跳转。
    await key({ key: "M", code: "KeyM", altKey: true, shiftKey: true });
    expect(appSelected()).toBe("src/d.ts");
    expect(progress(3)).toBeTruthy();
    // 最后一个：提示已全部看完，停在原处。
    await key({ key: "m", code: "KeyM", altKey: true });
    await waitFor(() => expect(progress(4)).toBeTruthy());
    await within(activeWorkbench()).findByText(ALL_VIEWED);
    await key({ key: "ArrowRight", altKey: true, shiftKey: true });
    expect(appSelected()).toBe("src/d.ts");

    // 撤销最后一个：Alt+M 再按一次，文件重新展开，不跳走。
    await key({ key: "m", code: "KeyM", altKey: true });
    await waitFor(() => expect(progress(3)).toBeTruthy());
    expect(appSelected()).toBe("src/d.ts");
    await key({ key: "ArrowLeft", altKey: true });
    await waitFor(() => expect(appSelected()).toBe("src/c.ts"));
    await key({ key: "ArrowRight", altKey: true, shiftKey: true });
    await waitFor(() => expect(appSelected()).toBe("src/d.ts"));

    // 全程没有 Git 写入。
    expect(mocks.api.stageFiles).not.toHaveBeenCalled();
    expect(mocks.api.commitChanges).not.toHaveBeenCalled();
  });
});
