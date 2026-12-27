import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CommitDraft from "../src/lib/components/CommitDraft.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";
import FileList from "../src/lib/components/FileList.svelte";
import MultiFileDiff from "../src/lib/components/MultiFileDiff.svelte";
import { shortcutCommand, isTextEntry } from "../src/lib/shortcuts";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { reuseDiffContent } from "../src/lib/diff";
import { toasts } from "../src/lib/toasts.svelte";
import {
  batchSummary,
  batchTargets,
  blockTops,
  blockWindow,
  fileNavState,
  orderedRows,
  rangeSelection,
  reviewQueue,
  toggleSelection,
  ALL_REVIEWED,
  NO_MORE_UNREVIEWED,
  NO_REVIEW_FILES,
  FIRST_UNREVIEWED,
} from "../src/lib/ui";
import type {
  DiffLine,
  DiffResponse,
  FileChange,
  FileRow,
  FileSelection,
  HistoryCommit,
  OpenedRepository,
  StatusSnapshot,
} from "../src/lib/types";
import { commandState, repoPath } from "./helpers/commands";

// 应用级用例挂载完整外壳，原生调用由下方的 API 模拟替代。
const branch = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: "a".repeat(40),
  upstream: "origin/main",
  ahead: 1,
  behind: 0,
  liveRemoteChecked: true,
  remoteCheckedAtMs: 1,
  remoteCheckStale: false,
};

function change(
  path: string,
  staged: FileChange["staged"],
  unstaged: FileChange["unstaged"],
  extra: Partial<FileChange> = {},
): FileChange {
  return { path, originalPath: null, staged, unstaged, untracked: false, unmerged: false, ...extra };
}

const changes: FileChange[] = [
  change("src/App.svelte", "none", "modified"),
  change("src/app.css", "modified", "modified"),
  change("README.md", "modified", "none"),
  change("docs/start.md", "none", "deleted"),
  change("public/logo.png", "none", "modified"),
  change("src/lib/icon.ts", "none", "none", { untracked: true }),
];

const snapshot: StatusSnapshot = { generation: 4, branch, files: changes };

function diffFor(path: string, staged: boolean, count = 12): DiffResponse {
  const lines: DiffLine[] = Array.from({ length: count }, (_, index) => ({
    kind: index % 7 === 0 ? "add" : index % 11 === 0 ? "del" : "context",
    text: `${index % 7 === 0 ? "+" : index % 11 === 0 ? "-" : " "}line-${index}`,
    oldNo: index + 1,
    newNo: index + 1,
    hunkIndex: 0,
  }));
  const additions = lines.filter((line) => line.kind === "add").length;
  const deletions = lines.filter((line) => line.kind === "del").length;
  return {
    generation: 4,
    path,
    staged,
    binary: false,
    text: null,
    summary: `新增 ${additions} 行，删除 ${deletions} 行。`,
    additions,
    deletions,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: `@@ -1,${count} +1,${count} @@`, complete: true, stageable: true, startLine: 0, lineCount: count }],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

const commits: HistoryCommit[] = Array.from({ length: 12 }, (_, index) => ({
  oid: `${index.toString(16).padStart(4, "0")}${"a1b2c3d4".repeat(9)}`.slice(0, 40),
  parents: [`${(index + 100).toString(16).padStart(4, "0")}${"e5f6a7b8".repeat(9)}`.slice(0, 40)],
  summary: `提交 ${index}`,
  authorName: "Ada",
  authorEmail: "ada@example.com",
  authoredAt: 1_700_000_000 - index * 60,
  labels: [],
}));

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  openRepository: vi.fn(),
  addRepository: vi.fn(),
  createRepository: vi.fn(),
  closeRepository: vi.fn(),
  forgetRecent: vi.fn(),
  refreshStatus: vi.fn(),
  loadDiff: vi.fn(),
  stageFiles: vi.fn(),
  unstageFiles: vi.fn(),
  stageHunks: vi.fn(),
  stageLines: vi.fn(),
  commitChanges: vi.fn(),
  commitAndPush: vi.fn(),
  fetchRemote: vi.fn(),
  pullFastForward: vi.fn(),
  pushBranch: vi.fn(),
  publishBranch: vi.fn(),
  associateUpstream: vi.fn(),
  mergeSession: vi.fn(),
  saveDraft: vi.fn(),
  setTheme: vi.fn(),
  setPanelWidths: vi.fn(),
  cancelReads: vi.fn(),
  historyPage: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  fileHistory: vi.fn(),
  discardChanges: vi.fn(),
  undoCommit: vi.fn(),
  detectGit: vi.fn(),
  setGitExecutable: vi.fn(),
  clearGitExecutable: vi.fn(),
  cloneRepository: vi.fn(),
  remoteState: vi.fn(),
  branchState: vi.fn(),
  tagState: vi.fn(),
  stashState: vi.fn(),
  measureProbe: vi.fn(),
  measureSample: vi.fn(),
  measureFinish: vi.fn(),
  measureWait: vi.fn(),
  listenEvent: vi.fn(),
  pickDirectory: vi.fn(),
  pickFile: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: { ...mocks },
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";
import { paletteItems, REPO_SWITCH_PREFIX, type CommandState } from "../src/lib/commands";
import { createTextDiff } from "../src/lib/diff";
import { EXPAND_ROW_HEIGHT, HUNK_ROW_HEIGHT } from "../src/lib/diff-layout";
import { RULER_LINES, RULER_SAMPLE_CHARS } from "../src/lib/layout";
import { codeLine } from "./helpers/code";
import { diffPrefs, resetDiffPrefs, setHideWhitespaceOnly } from "../src/lib/diff-prefs.svelte";

/* ------------------------------------------------------------------ *
 * 组件级夹具：只关心差异密度与提交区形状。
 * ------------------------------------------------------------------ */

const selection: FileSelection = { path: "demo.txt", side: "unstaged" };

const diff: DiffResponse = {
  generation: 1,
  path: "demo.txt",
  staged: false,
  binary: false,
  text: null,
  summary: "新增 1 行，删除 1 行。",
  additions: 1,
  deletions: 1,
  complete: true,
  truncated: false,
  snapshot: "abc",
  offset: 0,
  totalLines: 2,
  hunks: [
    { index: 0, header: "@@ -1 +1 @@", complete: true, stageable: true, startLine: 0, lineCount: 2 },
    { index: 1, header: "@@ -8 +8 @@", complete: false, stageable: false, startLine: 2, lineCount: 1 },
  ],
  lines: [
    { kind: "hunk", text: "@@ -1 +1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+kept", oldNo: null, newNo: 1, hunkIndex: 0 },
    { kind: "hunk", text: "@@ -8 +8 @@", oldNo: null, newNo: null, hunkIndex: 1 },
  ],
};

function changedFile(path: string): FileChange {
  return {
    path,
    originalPath: null,
    staged: "none",
    unstaged: "modified",
    untracked: false,
    unmerged: false,
  };
}

const ROW_HEIGHT = 18;

/** 键盘层挂在 window 上，所以用真实事件派发；tick 保证 Svelte 已把状态刷进 DOM。 */
async function press(key: string) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true }));
  await tick();
}

/**
 * 窗口宽度是左栏收紧的唯一输入：改 innerWidth 再派发 resize，模拟桌面窗口缩放。
 * 用 defineProperty 覆盖，afterEach 里删掉这条自有属性即可回到 happy-dom 的默认视口。
 */
function resizeTo(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

function renderApp() {
  return render(App);
}

/** 打开夹具仓库，并等到改动视图与差异都就绪。 */
async function openRepo() {
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
  await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetCodePrefs();
  mocks.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
    recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
    settingsWarning: null,
  });
  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.pickFile.mockResolvedValue(null);
  mocks.openRepository.mockResolvedValue({
    summary: { name: "demo", path: repoPath },
    generation: 4,
    snapshot,
    draft: "",
    watchDegraded: false,
  });
  mocks.refreshStatus.mockResolvedValue(snapshot);
  mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => diffFor(path, staged));
  mocks.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: branch.headOid,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot,
  });
  mocks.saveDraft.mockResolvedValue(undefined);
  mocks.setTheme.mockResolvedValue(undefined);
  mocks.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
  mocks.cancelReads.mockResolvedValue(undefined);
  mocks.fetchRemote.mockResolvedValue(snapshot);
  mocks.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.historyPage.mockImplementation(async (_path: string, query: string, offset: number) => ({
    generation: 4,
    query,
    offset,
    pageSize: 100,
    hasMore: false,
    state: "ok",
    commits,
  }));
  mocks.commitDetail.mockImplementation(async (_path: string, oid: string) => {
    const commit = commits.find((item) => item.oid === oid) ?? commits[0];
    return {
      generation: 4,
      commit,
      body: "",
      root: false,
      merge: false,
      selectedParent: commit.parents[0],
      files: [{ path: "src/App.svelte", originalPath: null, status: "modified" }],
    };
  });
  mocks.commitFileDiff.mockImplementation(async (_path: string, _oid: string, _parent: string, path: string) => diffFor(path, false));
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "innerWidth");
});

describe("刷新差异内容复用", () => {
  it("相同补丁保留行和代码块，同时采用新的 generation", () => {
    const previous = diffFor("file.txt", false);
    const incoming = { ...diffFor("file.txt", false), generation: previous.generation + 1 };
    const result = reuseDiffContent(previous, incoming);
    expect(result.lines).toBe(previous.lines);
    expect(result.hunks).toBe(previous.hunks);
    expect(result.generation).toBe(incoming.generation);
  });

  it("内容、路径、暂存侧、分页变化和二进制预览都采用新结果", () => {
    const previous = diffFor("file.txt", false);
    for (const update of [
      { snapshot: "changed" }, { snapshot: "" }, { path: "other.txt" },
      { staged: true }, { offset: 1 }, { totalLines: 100 }, { lines: [] }, { binary: true },
    ]) {
      const incoming = { ...diffFor("file.txt", false), ...update };
      expect(reuseDiffContent(previous, incoming)).toBe(incoming);
    }
  });
});

describe("主工作台", () => {
  it("改动视图同屏显示文件列表与差异，并一次渲染 40 行以上差异", async () => {
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => diffFor(path, staged, 60));
    renderApp();
    await openRepo();

    const pane = document.querySelector(".changes");
    expect(pane?.querySelector(".file-list"), "同屏要有文件列表").toBeTruthy();
    expect(pane?.querySelector(".diff"), "同屏要有差异面板").toBeTruthy();
    expect(pane?.querySelectorAll("[data-diff-row]").length).toBeGreaterThanOrEqual(40);
    // 密度由行高 18px 决定：22px 的行高在 840px 里放不下 40 行。
    for (const row of document.querySelectorAll<HTMLElement>("[data-diff-row]")) {
      expect(row.style.height).toBe(`${ROW_HEIGHT}px`);
    }
    expect(Array.from(document.querySelectorAll<HTMLElement>("[data-titlebar-control][data-navigate]"),
      button => button.dataset.navigate)).toEqual([]);
  });

  it("提交区无多行说明，撤销提交与放弃修改只在溢出菜单里", async () => {
    renderApp();
    await openRepo();

    const composer = document.querySelector(".composer.compact");
    expect(composer).toBeTruthy();
    expect(composer?.querySelector("p"), "提交区不应再有说明性段落").toBeNull();
    expect(composer?.textContent).not.toContain("只创建本地提交，不会推送");
    // 首屏没有撤销/放弃入口
    expect(screen.queryByRole("button", { name: "撤销最近提交并保留改动" })).toBeNull();
    expect(screen.queryByRole("button", { name: "放弃所选文件修改" })).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "更多提交操作" }));
    const menu = screen.getByRole("menu", { name: "更多提交操作" });
    // 菜单项是带名称与一行说明的竖排菜单项，而不是只靠悬停提示的图标按钮。
    const undo = screen.getByRole("menuitem", { name: "撤销最近提交并保留改动" });
    const discard = screen.getByRole("menuitem", { name: "放弃所选文件修改" });
    expect(menu.contains(undo)).toBe(true);
    expect(menu.contains(discard)).toBe(true);
    expect(undo.textContent).toContain("仅限未推送的普通提交");
    expect(discard.textContent).toContain("确认后才写入");
  });

  it("从提交区菜单打开撤销确认，收起确认后菜单一起收起，焦点回到「更多」", async () => {
    mocks.undoCommit.mockResolvedValue({
      generation: 4,
      code: "undo_pushed",
      eligible: false,
      wrote: false,
      headOid: "a".repeat(40),
      parentOid: "b".repeat(40),
      summary: "已经推送",
      reason: "这个提交已经推送。",
      snapshot: { generation: 4, branch: {}, files: [] },
    });
    render(App);
    await openRepo();
    const more = screen.getByRole("button", { name: "更多提交操作" });
    await fireEvent.click(more);
    await fireEvent.click(screen.getByRole("menuitem", { name: "撤销最近提交并保留改动" }));
    const dialog = await screen.findByRole("dialog", { name: "撤销最近提交并保留改动" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("menu", { name: "更多提交操作" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(more));
  });

  it("运行环境正常时提交区菜单不放「运行依赖」，Git 缺失时它回到菜单里", async () => {
    renderApp();
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "更多提交操作" }));
    const healthy = screen.getByRole("menu", { name: "更多提交操作" });
    expect(healthy.textContent).not.toContain("运行依赖");
    expect(healthy.textContent).not.toContain("获取更新");
    expect(healthy.textContent).toContain("清理未跟踪文件");
    expect(healthy.textContent).toContain("发布分支");
    cleanup();

    mocks.getSettings.mockResolvedValue({
      theme: "dark",
      panelWidths: { sidebar: 256, files: 360 },
      git: { available: false, path: null, version: null, overridden: false, belowBaseline: false, message: "没有找到 Git" },
      recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
      settingsWarning: null,
    });
    renderApp();
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "更多提交操作" }));
    expect(screen.getByRole("menu", { name: "更多提交操作" }).textContent).toContain("运行依赖");
  });

  it("左栏头部与命令面板打开同一个任务 modal，且单槽只有一层", async () => {
    renderApp();
    await openRepo();

    await fireEvent.click(screen.getByRole("button", { name: "临时保存" }));
    expect(document.querySelector('.workbench-view[data-active="true"]')?.getAttribute("data-view-scope")).toBe("changes");
    // 首次载入也只占一层，随后由真实任务接管。再次打开应同步复用组件定义。
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    await waitFor(() => expect(document.querySelectorAll('[data-task-modal="stash"]')).toHaveLength(1));
    expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);

    await fireEvent.keyDown(screen.getByRole("dialog", { name: /临时保存/ }), { key: "Escape" });
    await waitFor(() => expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(0));

    await press("k");
    const palette = await screen.findByRole("dialog", { name: "命令面板" });
    await fireEvent.click(screen.getByRole("option", { name: /临时保存/ }));
    expect(palette.isConnected).toBe(false);
    expect(document.querySelectorAll('[data-task-modal="stash"]')).toHaveLength(1);
    expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);
  });

  it("命令面板与标题栏同步组走同一条命令", async () => {
    renderApp();
    await openRepo();

    await fireEvent.click(screen.getByRole("button", { name: /^获取更新/ }));
    expect(mocks.fetchRemote).toHaveBeenCalledTimes(1);

    await press("k");
    await screen.findByRole("dialog", { name: "命令面板" });
    await fireEvent.click(screen.getByRole("option", { name: /获取更新/ }));
    expect(mocks.fetchRemote).toHaveBeenCalledTimes(2);
    expect(mocks.fetchRemote.mock.calls[0][0]).toBe(repoPath);
  });

  it("命令注册表覆盖常用动作，标识唯一且禁用时有原因", () => {
    const items = paletteItems(commandState());
    const ids = items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["commit.local", "commit.push", "sync.fetch", "sync.pull", "sync.push"]));
    for (const id of ["stage.all", "unstage.all", "repo.copyPath", `${REPO_SWITCH_PREFIX}${repoPath}`]) {
      expect(items.find((item) => item.id === id)?.enabled, `${id} 应该可执行`).toBe(true);
    }
    expect(items.filter((item) => !item.enabled && !item.reason)).toEqual([]);
  });

  it("切库命令只给需要区分的条目带 detail：同名仓库带路径，当前仓库带标记", () => {
    const recentRepos = [
      { name: "demo", path: "/work/alpha/demo", openedAtMs: 3 },
      { name: "demo", path: "/work/beta/demo", openedAtMs: 2 },
      { name: "solo", path: "/work/solo", openedAtMs: 1 },
    ];
    const detailOf = (state: CommandState, path: string) =>
      paletteItems(state).find((item) => item.id === `${REPO_SWITCH_PREFIX}${path}`)?.detail;
    const plain = commandState({ recentRepos, currentRepoPath: null });
    expect(detailOf(plain, "/work/alpha/demo")).toBe("/work/alpha/demo");
    expect(detailOf(plain, "/work/beta/demo")).toBe("/work/beta/demo");
    expect(detailOf(plain, "/work/solo"), "名称唯一时不加路径").toBeUndefined();
    const current = commandState({ recentRepos, currentRepoPath: "/work/solo" });
    expect(detailOf(current, "/work/solo")).toBe("当前仓库 · 重新读取");
    expect(detailOf(current, "/work/alpha/demo")).toBe("/work/alpha/demo");
    // 只是补充说明：可用性仍与切换 guard 同源，当前仓库也能重新读取
    expect(paletteItems(current).find((item) => item.id === `${REPO_SWITCH_PREFIX}/work/solo`)?.enabled).toBe(true);
  });

  it("命令面板按仓库路径片段能筛出对应仓库，静态命令带的是检索别名而不是路径", async () => {
    // 注册表一侧：切库命令的关键词就是路径；静态命令带 Git 英文叫法等别名，不带路径
    const items = paletteItems(commandState());
    expect(items.find((item) => item.id === `${REPO_SWITCH_PREFIX}${repoPath}`)?.keywords).toBe(repoPath);
    expect(items.find((item) => item.id === "view.changes")?.keywords).toContain("status");
    // 切库条目的说明就是路径，已经由 keywords/detail 承担，不再重复成一行说明
    expect(items.find((item) => item.id === `${REPO_SWITCH_PREFIX}${repoPath}`)?.hint).toBeUndefined();
    expect(items.find((item) => item.id === "sync.pull")?.hint).toContain("快进");

    renderApp();
    await openRepo();
    await press("k");
    const palette = await screen.findByRole("dialog", { name: "命令面板" });
    const input = within(palette).getByRole("combobox", { name: "搜索命令" });

    // 路径片段（不是仓库名）也能筛出仓库，且大小写不敏感
    await fireEvent.input(input, { target: { value: "WORK/demo" } });
    // 列表末尾固定多一条「在文件内容中搜索 …」，命令命中排在它前面。
    const options = within(palette).getAllByRole("option");
    expect(options[options.length - 1].textContent).toContain("在文件内容中搜索“WORK/demo”");
    const byPath = options.slice(0, -1);
    expect(byPath, "路径片段只命中那一条仓库命令").toHaveLength(1);
    expect(byPath[0].textContent).toContain("切换到 demo");
    // 关键词只参与过滤、不参与显示：选项文案里不出现路径
    expect(byPath[0].textContent).not.toContain("C:/work");

    // 标题命中排在最前；别名与说明只参与匹配
    await fireEvent.input(input, { target: { value: "提交历史" } });
    const byTitle = within(palette).getAllByRole("option");
    expect(byTitle[0].textContent).toContain("提交历史");
    expect(byTitle[0].getAttribute("aria-selected")).toBe("true");

    // Git 的英文叫法能找到对应的中文命令
    await fireEvent.input(input, { target: { value: "stash" } });
    expect(within(palette).getAllByRole("option").map((item) => item.querySelector("span")?.textContent)).toEqual(["临时保存", "在文件内容中搜索“stash”"]);
  });

  it("面板里的全部暂存、全部取消暂存、复制路径与切换仓库都复用按钮的 handler", async () => {
    mocks.stageFiles.mockResolvedValue(snapshot);
    mocks.unstageFiles.mockResolvedValue(snapshot);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderApp();
    await openRepo();

    // 全部暂存：先点分组头按钮，再从面板触发，两次的目标路径必须一致
    await fireEvent.click(screen.getByRole("button", { name: "全部暂存" }));
    await waitFor(() => expect(mocks.stageFiles).toHaveBeenCalledTimes(1));
    await press("k");
    await screen.findByRole("dialog", { name: "命令面板" });
    await fireEvent.click(screen.getByRole("option", { name: /全部暂存/ }));
    await waitFor(() => expect(mocks.stageFiles).toHaveBeenCalledTimes(2));
    expect(mocks.stageFiles.mock.calls[1][0]).toBe(repoPath);
    expect(mocks.stageFiles.mock.calls[1][1]).toEqual([
      "src/App.svelte",
      "src/app.css",
      "docs/start.md",
      "public/logo.png",
      "src/lib/icon.ts",
    ]);
    expect(mocks.stageFiles.mock.calls[1][1]).toEqual(mocks.stageFiles.mock.calls[0][1]);

    // 全部取消暂存：同上，目标路径与分组头按钮完全一致
    await fireEvent.click(screen.getByRole("button", { name: "全部取消暂存" }));
    await waitFor(() => expect(mocks.unstageFiles).toHaveBeenCalledTimes(1));
    await press("k");
    await screen.findByRole("dialog", { name: "命令面板" });
    await fireEvent.click(screen.getByRole("option", { name: /全部取消暂存/ }));
    await waitFor(() => expect(mocks.unstageFiles).toHaveBeenCalledTimes(2));
    expect(mocks.unstageFiles.mock.calls[1][1]).toEqual(["src/app.css", "README.md"]);
    expect(mocks.unstageFiles.mock.calls[1][1]).toEqual(mocks.unstageFiles.mock.calls[0][1]);

    // 复制路径：与标题栏仓库菜单调的是同一个 copyPath
    await press("k");
    await screen.findByRole("dialog", { name: "命令面板" });
    await fireEvent.click(screen.getByRole("option", { name: /复制路径/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(repoPath));

    // 切换仓库：与仓库菜单里的条目调的是同一个 openRecent
    const openedBefore = mocks.openRepository.mock.calls.length;
    await press("k");
    await screen.findByRole("dialog", { name: "命令面板" });
    await fireEvent.click(screen.getByRole("option", { name: /切换到 demo/ }));
    await waitFor(() => expect(mocks.openRepository.mock.calls.length).toBe(openedBefore + 1));
    expect(mocks.openRepository.mock.lastCall?.[0]).toBe(repoPath);
  });

  it("提交失败时在提交区就地说明原因，两条提交路径都算，草稿与暂存都保留（R5）", async () => {
    // Rust 侧 classify_commit 的真实措辞：钩子拒绝与缺身份分别可辨，不是笼统的「提交失败」。
    const hookFailure = {
      code: "hook_rejected",
      message: "提交钩子拒绝了这次提交。.git/hooks/pre-commit 以 1 退出。 说明和已暂存内容都还保留。",
    };
    const identityFailure = {
      code: "identity_missing",
      message: "缺少提交身份。请配置 user.name 与 user.email 后再试。说明和已暂存内容都还保留。",
    };
    mocks.commitChanges.mockRejectedValueOnce(hookFailure);
    renderApp();
    await openRepo();

    const summaryInput = () => document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
    await fireEvent.input(summaryInput(), { target: { value: "重做工作台外壳" } });
    await fireEvent.click(screen.getByRole("button", { name: "提交到本地" }));

    const inline = await waitFor(() => {
      const node = document.querySelector<HTMLElement>("[data-commit-error]");
      expect(node, "提交区要就地给出失败原因").toBeTruthy();
      return node!;
    });
    expect(inline.textContent?.trim()).toContain("提交钩子拒绝了这次提交");
    expect(inline.getAttribute("title")).toContain("提交钩子拒绝了这次提交");
    // 通知条可以留着，但它不能是唯一渠道：两块文本同时说同一件事。
    await waitFor(() =>
      expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("提交钩子拒绝了这次提交"),
    );
    // 失败不吞掉输入：说明还在，按钮仍然可用（暂存也还在）。
    expect(summaryInput().value).toBe("重做工作台外壳");
    const localButton = screen.getByRole("button", { name: "提交到本地" });
    expect(localButton.hasAttribute("disabled")).toBe(false);
    expect(document.querySelector("[data-commit-blocker]"), "有失败原因时不再显示「草稿自动保存」").toBeNull();

    // 说明一改，上一次的原因就不再对应现在这条说明。
    await fireEvent.input(summaryInput(), { target: { value: "重做工作台外壳，补一句" } });
    expect(document.querySelector("[data-commit-error]")).toBeNull();

    // 第二条提交路径（提交并推送的「先完成本地提交」阶段）给出同一份就地原因。
    mocks.commitAndPush.mockRejectedValueOnce(identityFailure);
    await fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));
    await waitFor(() =>
      expect(document.querySelector("[data-commit-error]")?.textContent?.trim()).toContain("缺少提交身份"),
    );

    // 重试成功后就地原因消失，改由 blocker 说明下一次为什么点不动。
    mocks.commitChanges.mockResolvedValueOnce({
      oid: "abcdef1234567",
      generation: 5,
      branch: "main",
      summary: "已提交 abcdef1",
      files: ["src/app.css"],
      pushed: false,
      snapshot: { generation: 5, branch, files: [] },
    });
    await fireEvent.click(screen.getByRole("button", { name: "提交到本地" }));
    // Error is cleared when a retry starts. Wait for the native success snapshot and
    // the settled UI instead, including the saved message, empty draft and empty index.
    await waitFor(() => {
      expect(mocks.commitChanges).toHaveBeenCalledTimes(2);
      expect(mocks.commitChanges).toHaveBeenLastCalledWith(repoPath, "重做工作台外壳，补一句", 4, expect.any(Number));
      expect(document.querySelector(".toast.ok .toast-message")?.textContent).toBe("已提交 abcdef1");
      expect(summaryInput().value).toBe("");
      expect(document.querySelectorAll(".file-list .file-row")).toHaveLength(0);
      expect(document.querySelector("[data-commit-blocker]")?.textContent?.trim()).toBe("先暂存要提交的文件");
    });
    expect(document.querySelector("[data-commit-error]")).toBeNull();
    // 成功要看得见：提交区已经清空，通知条报出这次提交，而不是只有「领先」数字悄悄加一。
    expect(document.querySelector(".toast.ok .toast-message")?.textContent).toBe("已提交 abcdef1");
    // 通知离场带过渡（R16），等它从 DOM 移除。
    await waitFor(() => expect(document.querySelector(".toast.error"), "成功时不留着上一次的失败通知").toBeNull());
  });

  it("历史与改动来回切换后各自滚动与选中保留，浏览历史不写入", async () => {
    renderApp();
    await openRepo();

    const fileRow = document.querySelector<HTMLElement>('.file-row[title="README.md"]');
    expect(fileRow).toBeTruthy();
    await fireEvent.click(fileRow!);
    const fileList = document.querySelector<HTMLElement>(".file-list")!;
    fileList.scrollTop = 68;

    await press("2");
    const history = await waitFor(() => {
      const list = document.querySelector<HTMLElement>(".history-list");
      expect(list).toBeTruthy();
      expect(list!.querySelectorAll('[role="option"]').length).toBeGreaterThan(2);
      return list!;
    });
    await fireEvent.click(history.querySelectorAll<HTMLElement>('[role="option"]')[2]);
    await waitFor(() => expect(document.querySelector('.history-row[aria-selected="true"]')).toBeTruthy());
    history.scrollTop = 124;

    // 回到改动：选中与滚动都还在
    await press("1");
    expect(document.querySelector('.file-row[title="README.md"]')?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector<HTMLElement>(".file-list")!.scrollTop).toBe(68);

    // 再回历史：同一个列表节点、同一段滚动、同一个选中行
    await press("2");
    expect(document.querySelector(".history-list")).toBe(history);
    expect(history.scrollTop).toBe(124);
    expect(document.querySelector('.history-row[aria-selected="true"]')?.getAttribute("title")).toContain("提交 2");

    // 浏览历史不改变分支、暂存区与工作区
    expect(mocks.stageFiles).not.toHaveBeenCalled();
    expect(mocks.unstageFiles).not.toHaveBeenCalled();
    expect(mocks.commitChanges).not.toHaveBeenCalled();
    expect(mocks.refreshStatus).not.toHaveBeenCalled();
  });

  // 切视图时把焦点从被 inert 的旧视图救回来是 R4 的要求，但不能顺带丢掉 R2 的选择保留，
  // 也不能触发多余的差异重读（R3 只呈现当前目标）。这里把两者一起钉住，防回归。
  it("键盘切视图接住焦点时，选择保留且不额外重读差异（R2/R3/R4）", async () => {
    renderApp();
    await openRepo();

    const fileRow = document.querySelector<HTMLElement>('.file-row[title="README.md"]');
    expect(fileRow).toBeTruthy();
    await fireEvent.click(fileRow!);
    await waitFor(() => expect(document.querySelector('.file-row[title="README.md"]')?.getAttribute("aria-selected")).toBe("true"));

    // 焦点停在改动视图的视图切换按钮上，模拟用户正用键盘操作视图切换。
    const changesNav = document.querySelector<HTMLElement>(
      '.workbench-view[data-view-scope="changes"] nav[aria-label="视图"] [aria-current="page"]',
    )!;
    changesNav.focus();

    // ⌘3 切到文件视图：焦点接到文件视图的切换按钮，不掉到页面根部。
    mocks.loadDiff.mockClear();
    await press("3");
    await waitFor(() =>
      expect(document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view")).toBe("files"),
    );
    await tick();
    expect(document.activeElement, "焦点没有掉到页面根部").not.toBe(document.body);
    expect(document.activeElement?.closest('.workbench-view[data-active="true"]'), "焦点在当前激活视图里").toBeTruthy();
    // 文件视图不画改动差异：切过去不应再读 loadDiff。
    expect(mocks.loadDiff, "切到文件视图不重读改动差异").not.toHaveBeenCalled();

    // ⌘1 切回改动：原选择仍在，差异按当前选择重读一次。
    await press("1");
    await waitFor(() =>
      expect(document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view")).toBe("changes"),
    );
    expect(document.querySelector('.file-row[title="README.md"]')?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(mocks.loadDiff).toHaveBeenCalled());
    // 来回切不写入工作区。
    expect(mocks.stageFiles).not.toHaveBeenCalled();
    expect(mocks.commitChanges).not.toHaveBeenCalled();
  });

  it("⌘Enter 走同一条提交命令，⌘R 刷新", async () => {
    mocks.commitChanges.mockResolvedValue({
      oid: "abcdef1234567",
      generation: 5,
      branch: "main",
      summary: "已提交 abcdef1",
      files: ["src/app.css"],
      pushed: false,
      snapshot: { generation: 5, branch, files: [] },
    });
    renderApp();
    await openRepo();

    const summaryInput = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
    await fireEvent.input(summaryInput, { target: { value: "重做工作台外壳" } });
    await press("Enter");
    await waitFor(() => expect(mocks.commitChanges).toHaveBeenCalledTimes(1));
    expect(mocks.commitChanges.mock.calls[0][0]).toBe(repoPath);
    expect(mocks.commitChanges.mock.calls[0][1]).toBe("重做工作台外壳");

    await press("r");
    expect(mocks.refreshStatus).toHaveBeenCalledTimes(1);
  });

  it("刷新改动列表不把滚动位置拉回顶部（R3）", async () => {
    renderApp();
    await openRepo();
    const list = document.querySelector<HTMLElement>(".file-list")!;
    expect(list).toBeTruthy();
    // 给出视口并滚到非零位置，模拟用户已经向下看过改动列表。
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 90 });
    list.scrollTop = 60;
    await fireEvent.scroll(list);
    expect(list.scrollTop).toBe(60);

    // ⌘R 刷新：refreshStatus 返回同一批文件（generation 会在 App 里变化）。
    await press("r");
    await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
    await tick();

    // 同一个列表节点，滚动位置保留，刷新没有把它拉回顶部。
    expect(document.querySelector(".file-list")).toBe(list);
    expect(list.scrollTop).toBe(60);
  });

  it("⌘B、更多菜单与状态栏切换侧栏，恢复后保留宽度和列表", async () => {
    renderApp();
    await openRepo();
    const workspace = document.querySelector<HTMLElement>(".workspace")!;
    expect(workspace.dataset.sidebar).toBe("visible");
    expect(workspace.style.getPropertyValue("--files")).toBe("360px");

    await press("b");
    expect(workspace.dataset.sidebar).toBe("hidden");
    expect(screen.getByRole("button", { name: "显示侧栏" })).toBeTruthy();
    expect(document.querySelector(".file-list"), "隐藏不卸载，列表滚动位置才留得住").toBeTruthy();
    await press("b");
    expect(workspace.dataset.sidebar).toBe("visible");
    expect(workspace.style.getPropertyValue("--files"), "恢复原宽度").toBe("360px");
    expect(screen.queryByRole("button", { name: "显示侧栏" }), "侧栏可见时状态栏不占位").toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "更多工作区工具" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "隐藏侧栏" }));
    expect(workspace.dataset.sidebar).toBe("hidden");
    await fireEvent.click(screen.getByRole("button", { name: "显示侧栏" }));
    expect(workspace.dataset.sidebar).toBe("visible");
  });

  it("窗口变窄不自动隐藏左栏，只收紧渲染宽度，不改写已保存的宽度（R14）", async () => {
    resizeTo(1280);
    renderApp();
    await openRepo();
    const workspace = document.querySelector<HTMLElement>(".workspace")!;
    const width = () => workspace.style.getPropertyValue("--files");
    expect(width()).toBe("360px");

    resizeTo(900);
    await tick();
    expect(workspace.dataset.sidebar, "最小窗口仍显示文件列表").toBe("visible");
    expect(width(), "900 宽给主内容留 560").toBe("340px");
    expect(document.querySelector(".file-list")).toBeTruthy();

    resizeTo(720);
    await tick();
    expect(width(), "再窄也不低于 240").toBe("240px");
    expect(mocks.setPanelWidths, "收紧只影响显示").not.toHaveBeenCalled();

    resizeTo(1280);
    await tick();
    expect(width(), "窗口放宽后回到保存的宽度").toBe("360px");
  });

  it("手动隐藏后窗口缩放不改变选择（R14）", async () => {
    resizeTo(1280);
    renderApp();
    await openRepo();
    const workspace = document.querySelector<HTMLElement>(".workspace")!;
    await press("b");
    resizeTo(900);
    await tick();
    resizeTo(1280);
    await tick();
    expect(workspace.dataset.sidebar).toBe("hidden");
    await press("b");
    expect(workspace.style.getPropertyValue("--files")).toBe("360px");
  });

  it("拖动条改左栏宽度并保存；只点一下不保存，窄窗口的收紧值不会变成偏好", async () => {
    resizeTo(900);
    renderApp();
    await openRepo();
    const workspace = document.querySelector<HTMLElement>(".workspace")!;
    const slider = screen.getByRole("separator", { name: "调整侧栏宽度" });
    expect(slider.getAttribute("aria-valuenow")).toBe("340");

    await fireEvent.pointerDown(slider, { clientX: 340, pointerId: 1 });
    await fireEvent.pointerUp(slider, { clientX: 340, pointerId: 1 });
    expect(mocks.setPanelWidths).not.toHaveBeenCalled();

    await fireEvent.pointerDown(slider, { clientX: 340, pointerId: 1 });
    await fireEvent.pointerMove(slider, { clientX: 300, pointerId: 1 });
    expect(workspace.style.getPropertyValue("--files")).toBe("300px");
    await fireEvent.pointerUp(slider, { clientX: 300, pointerId: 1 });
    await waitFor(() => expect(mocks.setPanelWidths).toHaveBeenCalledTimes(1));
    expect(mocks.setPanelWidths.mock.calls[0][0]).toMatchObject({ files: 300 });

    await fireEvent.keyDown(slider, { key: "ArrowLeft" });
    await waitFor(() => expect(mocks.setPanelWidths).toHaveBeenCalledTimes(2));
    expect(mocks.setPanelWidths.mock.calls[1][0]).toMatchObject({ files: 284 });
  });

  it("窗口受限时继续调宽或拖回原位均不改写保存值", async () => {
    resizeTo(900);
    renderApp();
    await openRepo();
    const workspace = document.querySelector<HTMLElement>(".workspace")!;
    const slider = screen.getByRole("separator", { name: "调整侧栏宽度" });

    await fireEvent.keyDown(slider, { key: "ArrowRight" });
    await fireEvent.pointerDown(slider, { clientX: 340, pointerId: 1 });
    await fireEvent.pointerMove(slider, { clientX: 400, pointerId: 1 });
    await fireEvent.pointerUp(slider, { clientX: 400, pointerId: 1 });
    expect(mocks.setPanelWidths, "渲染宽度没变就不提交").not.toHaveBeenCalled();

    await fireEvent.pointerDown(slider, { clientX: 340, pointerId: 1 });
    await fireEvent.pointerMove(slider, { clientX: 300, pointerId: 1 });
    expect(workspace.style.getPropertyValue("--files")).toBe("300px");
    await fireEvent.pointerMove(slider, { clientX: 340, pointerId: 1 });
    await fireEvent.pointerUp(slider, { clientX: 340, pointerId: 1 });
    await tick();
    expect(mocks.setPanelWidths, "净变化为 0 不提交").not.toHaveBeenCalled();
    resizeTo(1280);
    await tick();
    expect(workspace.style.getPropertyValue("--files"), "内存里的宽度也要恢复").toBe("360px");
  });

  it("没有仓库时 ⌘B 不改写左栏状态，打开仓库后左栏可见", async () => {
    renderApp();
    await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
    await press("b");
    await openRepo();
    expect(document.querySelector<HTMLElement>(".workspace")!.dataset.sidebar).toBe("visible");
    expect(screen.queryByRole("button", { name: "显示侧栏" })).toBeNull();
  });

  it("历史视图用同一份左栏宽度：视图切换和拖动条在历史里同样可用", async () => {
    resizeTo(1280);
    renderApp();
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "提交历史" }));
    await waitFor(() => expect(document.querySelector(".history-pane .history-list")).toBeTruthy());
    const pane = document.querySelector<HTMLElement>(".history-pane")!;
    expect(within(pane).getByRole("button", { name: "提交历史" }).getAttribute("aria-current")).toBe("page");
    await fireEvent.keyDown(document.querySelector<HTMLElement>(".history-layout > .resizer")!, { key: "ArrowRight" });
    expect(document.querySelector<HTMLElement>(".workspace")!.style.getPropertyValue("--files")).toBe("376px");
    await fireEvent.click(within(pane).getByRole("button", { name: /^改动/ }));
    expect(document.querySelectorAll('.workbench-view[data-active="true"] .file-list').length).toBe(1);
  });
});

describe("差异与提交", () => {
  it("键盘移动后把选中文件滚进虚拟窗口", async () => {
    const files = Array.from({ length: 80 }, (_, index) => changedFile(`item-${index}.txt`));
    let selected: FileSelection = { path: "item-0.txt", side: "unstaged" };
    const props = () => ({
      files,
      selected,
      query: "",
      disabled: false,
      onQuery: () => {},
      onSelect: (next: FileSelection) => {
        selected = next;
      },
      onStage: () => {},
      onUnstage: () => {},
    });
    const view = render(FileList, { props: props() });
    const list = screen.getByRole("listbox", { name: "改动文件" });
    await fireEvent.keyDown(list, { key: "End" });
    expect(selected.path).toBe("item-79.txt");
    // 分组表头“未暂存的改动”占第 0 行，文件从第 1 行开始；单行文件行每行 30px。
    expect(list.scrollTop).toBe(80 * 30);
    await view.rerender(props());
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("item-79.txt");
    expect(screen.queryByText("item-0.txt")).toBeNull();
  });

  it("差异区域可聚焦并用键盘按行滚动", async () => {
    const lines: DiffLine[] = Array.from({ length: 80 }, (_, index) => ({
      kind: "context",
      text: `row-${index}`,
      oldNo: index + 1,
      newNo: index + 1,
      hunkIndex: 0,
    }));
    const longDiff: DiffResponse = {
      ...diff,
      summary: "长差异",
      totalLines: lines.length,
      lines,
      hunks: [],
    };
    render(DiffView, {
      props: {
        selection,
        diff: longDiff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
      },
    });
    const region = screen.getByRole("textbox", { name: "差异文本" });
    expect(region.getAttribute("tabindex")).toBe("0");
    region.focus();
    await fireEvent.keyDown(region, { key: "ArrowDown" });
    expect(region.scrollTop).toBe(ROW_HEIGHT);
    await fireEvent.keyDown(region, { key: "End" });
    expect(region.scrollTop).toBe(80 * ROW_HEIGHT);
    expect(screen.getByText(codeLine("row-79"))).toBeTruthy();
    // 虚拟窗口只保留可见附近的行：滚到底之后首行必须已经出窗。
    expect(screen.queryByText("row-0")).toBeNull();
    await fireEvent.keyDown(region, { key: "Home" });
    expect(region.scrollTop).toBe(0);
    expect(screen.getByText("row-0")).toBeTruthy();
    expect(screen.queryByText(codeLine("row-79"))).toBeNull();
  });

  it("冲突文件不画空白差异，说明原因并只给出这个文件的处理入口", async () => {
    const onResolve = vi.fn();
    render(DiffView, {
      props: {
        selection,
        diff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
        conflicted: true,
        onResolve,
      },
    });
    expect(screen.getByText("这个文件有未解决的冲突")).toBeTruthy();
    expect(document.querySelector("[data-diff-row]"), "不渲染三方合并的原始差异").toBeNull();
    expect(screen.queryByRole("button", { name: "去处理冲突" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "解决此文件冲突" }));
    expect(onResolve).toHaveBeenCalledTimes(1);
  });

  it("Git 判成二进制的文件可以按文本查看，按文本显示时说明只读并可恢复", async () => {
    const onViewAsText = vi.fn();
    const binary: DiffResponse = { ...diff, binary: true, lines: [], hunks: [], totalLines: 0, newSize: 19_938 };
    const view = render(DiffView, {
      props: {
        selection,
        diff: binary,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onViewAsText,
      },
    });
    expect(screen.getByText("二进制文件有变动")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "按文本查看" }));
    expect(onViewAsText).toHaveBeenCalledWith(true);
    await view.rerender({
      selection,
      diff,
      error: null,
      loading: false,
      disabled: false,
      onStageHunk: () => {},
      onLoadMore: () => {},
      onViewAsText,
      asText: true,
    });
    expect(document.querySelector("[data-diff-as-text]")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    expect(onViewAsText).toHaveBeenLastCalledWith(false);
  });

  it("已有差异上的后台重读很快结束时，工具条不闪加载环", async () => {
    vi.useFakeTimers();
    try {
      const props = (loading: boolean) => ({
        selection,
        diff,
        error: null,
        loading,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
      });
      const view = render(DiffView, { props: props(false) });
      const spinner = () => document.querySelector(".diff-toolbar .spinner");
      await view.rerender(props(true));
      await vi.advanceTimersByTimeAsync(300);
      expect(spinner(), "快速重读不显示").toBeNull();
      await view.rerender(props(false));
      await vi.advanceTimersByTimeAsync(1000);
      expect(spinner()).toBeNull();
      await view.rerender(props(true));
      await vi.advanceTimersByTimeAsync(800);
      expect(spinner(), "明显变慢时才显示").toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("完整文件按改动段落跳转；已读部分没有下一处时先续读再跳", async () => {
    const context = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ kind: "context", text: ` line-${from + i}`, oldNo: from + i, newNo: from + i, hunkIndex: 0 }));
    const lines: DiffLine[] = [
      { kind: "hunk", text: "@@ -1,80 +1,80 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      ...context(1, 30),
      { kind: "add", text: "+first", oldNo: null, newNo: 31, hunkIndex: 0 },
      ...context(32, 30),
      { kind: "del", text: "-second", oldNo: 62, newNo: null, hunkIndex: 0 },
      ...context(63, 30),
    ];
    const full: DiffResponse = { ...diff, lines, totalLines: lines.length + 500, hunks: [{ ...diff.hunks[0], lineCount: lines.length }] };
    const onLoadMore = vi.fn();
    const props = (value: DiffResponse) => ({ selection, diff: value, error: null, loading: false, disabled: false, fullFile: true, onFullFile: () => {}, onStageHunk: () => {}, onLoadMore });
    const view = render(DiffView, { props: props(full) });
    const region = screen.getByRole("textbox", { name: "差异文本" });
    const next = screen.getByRole("button", { name: "下一处改动" }) as HTMLButtonElement;
    await fireEvent.click(next);
    await tick();
    // 第一段改动在第 31 行（下标 31），落点往上留 3 行。
    expect(region.scrollTop).toBe(HUNK_ROW_HEIGHT + 27 * ROW_HEIGHT);
    await fireEvent.click(next);
    await tick();
    expect(region.scrollTop).toBe(HUNK_ROW_HEIGHT + 58 * ROW_HEIGHT);
    expect(next.disabled, "后面还有没读到的行，下一处仍可按").toBe(false);
    expect(onLoadMore).not.toHaveBeenCalled();
    await fireEvent.click(next);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    // 续读到的下一页里有第三段改动：到达后自动跳过去。
    const more = [...context(93, 20), { kind: "add", text: "+third", oldNo: null, newNo: 113, hunkIndex: 0 }, ...context(114, 10)];
    await view.rerender(props({ ...full, lines: [...lines, ...more], totalLines: lines.length + more.length }));
    await waitFor(() => expect(region.scrollTop).toBe(HUNK_ROW_HEIGHT + (lines.length - 1 + 20 - 3) * ROW_HEIGHT));
  });

  it("切换完整文件时留在同一行：按行号把视口顶上那一行放回原来的高度", async () => {
    const context = (from: number, count: number, hunkIndex = 0) =>
      Array.from({ length: count }, (_, i) => ({ kind: "context" as const, text: ` line-${from + i}`, oldNo: from + i, newNo: from + i, hunkIndex }));
    // 只看改动：两块，第二块从第 200 行开始。
    const hunks: DiffLine[] = [
      { kind: "hunk", text: "@@ -1,6 +1,6 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      ...context(1, 6),
      { kind: "hunk", text: "@@ -200,30 +200,30 @@", oldNo: null, newNo: null, hunkIndex: 1 },
      ...context(200, 30, 1),
    ];
    const compact: DiffResponse = { ...diff, lines: hunks, totalLines: hunks.length };
    // 完整文件：一块，第 1–400 行。
    const all: DiffLine[] = [{ kind: "hunk", text: "@@ -1,400 +1,400 @@", oldNo: null, newNo: null, hunkIndex: 0 }, ...context(1, 400)];
    const whole: DiffResponse = { ...diff, lines: all, totalLines: all.length, snapshot: "full" };
    const props = (value: DiffResponse, fullFile: boolean) => ({ selection, diff: value, error: null, loading: false, disabled: false, fullFile, onFullFile: () => {}, onStageHunk: () => {}, onLoadMore: () => {} });
    const view = render(DiffView, { props: props(compact, false) });
    const region = screen.getByRole("textbox", { name: "差异文本" });
    // 视口顶是第 210 行（第二块里的第 11 行，下标 8 + 10 = 18，前面有两个块头）。
    region.scrollTop = 2 * HUNK_ROW_HEIGHT + 16 * ROW_HEIGHT;
    await fireEvent.scroll(region);
    await tick();
    await view.rerender(props(compact, true));
    await view.rerender(props(whole, true));
    // 完整文件里第 210 行的下标是 210（第 0 行是块头）。
    await waitFor(() => expect(region.scrollTop).toBe(HUNK_ROW_HEIGHT + 209 * ROW_HEIGHT));
    // 切回只看改动：同一行回到第二块里。
    await view.rerender(props(whole, false));
    await view.rerender(props({ ...compact, snapshot: "compact-again" }, false));
    await waitFor(() => expect(region.scrollTop).toBe(2 * HUNK_ROW_HEIGHT + 16 * ROW_HEIGHT));
  });

  it("上一处、下一处把视口顶对齐到改动块头，走到头时焦点交给另一侧", async () => {
    render(DiffView, {
      props: {
        selection,
        diff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
      },
    });
    const region = screen.getByRole("textbox", { name: "差异文本" });
    const prev = screen.getByRole("button", { name: "上一处改动" }) as HTMLButtonElement;
    const next = screen.getByRole("button", { name: "下一处改动" }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    expect(prev.title).toBe("已经是第一处改动");
    expect(screen.getByText("1/2")).toBeTruthy();
    await fireEvent.click(next);
    await tick();
    expect(region.scrollTop).toBe(HUNK_ROW_HEIGHT + ROW_HEIGHT);
    expect(next.disabled).toBe(true);
    expect(next.title).toBe("已经是最后一处改动");
    expect(document.activeElement).toBe(prev);
    await fireEvent.click(prev);
    expect(region.scrollTop).toBe(0);
  });

  it("搜索框向下和回车进入文件列表，第一条向上回到搜索框", async () => {
    const files = [changedFile("a.ts"), changedFile("b.ts")];
    const picked: { current: FileSelection | null } = { current: null };
    const props = () => ({
      files,
      selected: picked.current,
      query: "",
      disabled: false,
      onQuery: () => {},
      onSelect: (next: FileSelection) => {
        picked.current = next;
      },
      onStage: () => {},
      onUnstage: () => {},
    });
    const view = render(FileList, { props: props() });
    const search = document.getElementById("file-search") as HTMLInputElement;
    const list = screen.getByRole("listbox", { name: "改动文件" });
    search.focus();
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(picked.current?.path).toBe("a.ts");
    await view.rerender(props());
    expect(document.activeElement).toBe(list);
    await fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(picked.current?.path).toBe("b.ts");
    await view.rerender(props());
    await fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(picked.current?.path).toBe("a.ts");
    await view.rerender(props());
    await fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(document.activeElement).toBe(search);
    search.focus();
    await fireEvent.keyDown(search, { key: "Enter" });
    expect(picked.current?.path).toBe("a.ts");
    expect(document.activeElement).toBe(list);
  });

  it("切换并排时保留文件，并拒绝截断代码块", async () => {
    render(DiffView, {
      props: {
        selection,
        diff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
      },
    });
    expect(screen.getByRole("button", { name: "并排" }).getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(screen.getByRole("button", { name: "并排" }));
    expect(screen.getByRole("button", { name: "并排" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(codeLine("kept"))).toBeTruthy();
    expect(screen.getByRole("button", { name: "暂存此块" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "已截断" }).hasAttribute("disabled")).toBe(true);
  });

  it("切换文件时不展示旧差异，加载后显示新文件内容", async () => {
    const view = render(DiffView, {
      props: {
        selection,
        diff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
      },
    });
    expect(screen.getByText(codeLine("kept"))).toBeTruthy();
    const nextSelection: FileSelection = { path: "other.txt", side: "unstaged" };
    await view.rerender({ selection: nextSelection, diff, error: null, loading: true, disabled: false, onStageHunk: () => {}, onLoadMore: () => {} });
    expect(screen.queryByText(codeLine("kept"))).toBeNull();
    expect(screen.getByText("正在读取差异")).toBeTruthy();
    const nextDiff: DiffResponse = {
      ...diff,
      path: "other.txt",
      lines: [{ kind: "add", text: "+new-file-content", oldNo: null, newNo: 1, hunkIndex: 0 }],
      totalLines: 1,
    };
    await view.rerender({ selection: nextSelection, diff: nextDiff, error: null, loading: false, disabled: false, onStageHunk: () => {}, onLoadMore: () => {} });
    expect(screen.getByText(codeLine("new-file-content"))).toBeTruthy();
    expect(screen.queryByText(codeLine("kept"))).toBeNull();
  });

  it("空暂存时提交不可用，范围改成计数入口而不是说明段落", async () => {
    const onScope = vi.fn();
    render(CommitDraft, {
      props: {
        branch: "main（尚无提交）",
        scope: "提交到 main（尚无提交） · 暂存区是空的",
        paths: [],
        value: "保留说明",
        disabled: false,
        onInput: () => {},
        onBlur: () => {},
        onCommit: () => {},
        onScope,
      },
    });
    expect(screen.getByText("提交到 main（尚无提交） · 暂存区是空的")).toBeTruthy();
    expect(screen.getByRole("button", { name: "提交到本地" }).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("button", { name: "提交并推送" }).getAttribute("aria-disabled")).toBe("true");
    // 暂存区为空的原因在可见文本里，且两种空态给的是不同的话
    expect(document.querySelector("[data-commit-blocker]")?.textContent?.trim()).toBe("先暂存要提交的文件");
    // 提交区不再有说明性段落，只剩一行以内的元信息
    expect(document.querySelector(".composer p")).toBeNull();
    const scopeButton = screen.getByRole("button", { name: "本次提交范围：0 个已暂存文件" });
    await fireEvent.click(scopeButton);
    expect(onScope).toHaveBeenCalledTimes(1);
  });
});

describe("差异工具条分段与空/失败状态（T3）", () => {
  const base = () => ({
    error: null as string | null,
    loading: false,
    disabled: false,
    onStageHunk: () => {},
    onLoadMore: () => {},
  });
  const nav = () => ({
    index: 1,
    total: 3,
    prevReason: null as string | null,
    nextReason: null as string | null,
    onPrev: () => {},
    onNext: () => {},
  });

  it("工具条按「位置与身份 → 显示方式 → 低频工具」排列，低频项不占主行", async () => {
    render(DiffView, {
      props: {
        ...base(),
        selection,
        diff,
        fileNav: nav(),
        onFileHistory: () => {},
        onFullFile: () => {},
      },
    });
    const toolbar = document.querySelector(".diff-toolbar") as HTMLElement;
    const groups = [...toolbar.children] as HTMLElement[];
    expect(groups).toHaveLength(3);
    expect(groups[0].className).toContain("context");
    // 第一段：上一个/下一个文件 + 路径与侧别，位置信息在前。
    expect(groups[0].querySelector(".file-nav")).toBeTruthy();
    expect(groups[0].querySelector(".diff-path")).toBeTruthy();
    // 第二段：显示方式（统一/并排）。
    expect(within(groups[1]).getByRole("group", { name: "差异布局" })).toBeTruthy();
    // 第三段：低频文件工具收在最右的溢出菜单，不在主行内联。
    expect(within(groups[1]).queryByRole("button", { name: "此文件历史" })).toBeNull();
    await fireEvent.click(within(groups[2]).getByRole("button", { name: /更多差异工具/ }));
    const dialog = screen.getByRole("dialog", { name: "差异工具" });
    expect(within(dialog).getByRole("option", { name: /此文件历史/ })).toBeTruthy();
    expect(within(dialog).getByRole("option", { name: /只看改动|完整文件/ })).toBeTruthy();
    // 语法高亮语言是菜单常驻行，挂在搜索框下而不是工具条上。
    expect(dialog.querySelector(".diff-tool-language .lang-chip")).toBeTruthy();
  });

  it("没有历史、完整文件这些动作时不画空段，溢出只剩复制路径", async () => {
    render(DiffView, { props: { ...base(), selection, diff: null } });
    const groups = [...(document.querySelector(".diff-toolbar") as HTMLElement).children] as HTMLElement[];
    expect(groups).toHaveLength(3);
    expect(groups[0].className).toContain("context");
    expect(groups[1].querySelector(".segmented")).toBeTruthy();
    expect(document.querySelectorAll(".diff-toolbar-group:empty")).toHaveLength(0);
    await fireEvent.click(within(groups[2]).getByRole("button", { name: /更多差异工具/ }));
    const options = within(screen.getByRole("dialog", { name: "差异工具" })).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain("复制文件路径");
  });

  it("读取失败时就地给出「重新读取」，走同一条读取回调", async () => {
    const onRetry = vi.fn();
    render(DiffView, { props: { ...base(), selection, diff: null, error: "索引被锁定", onRetry } });
    expect(screen.getByText("差异没有读取完成")).toBeTruthy();
    expect(screen.getByText("索引被锁定")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    document.body.innerHTML = "";
    // 多文件视图按块自己重读，不传 onRetry 时不能出现一个假的恢复入口。
    render(DiffView, { props: { ...base(), selection, diff: null, error: "索引被锁定" } });
    expect(screen.queryByRole("button", { name: "重新读取" })).toBeNull();
  });

  it("没有改动时右侧不再要求「选择一个文件」", () => {
    render(DiffView, { props: { ...base(), selection: null, diff: null, fileCount: 0 } });
    expect(screen.getByText("工作区没有未提交的改动")).toBeTruthy();
    expect(screen.queryByText("选择一个文件查看差异")).toBeNull();
    document.body.innerHTML = "";
    render(DiffView, { props: { ...base(), selection: null, diff: null, fileCount: 3 } });
    expect(screen.getByText("选择一个文件查看差异")).toBeTruthy();
    expect(screen.queryByText("工作区没有未提交的改动")).toBeNull();
  });
});

describe("差异空白显示与纯空白过滤（T3）", () => {
  /* 第一个块只改了缩进（空格 ↔ 制表符），第二个块是真的改了内容。 */
  const wsLines: DiffLine[] = [
    { kind: "hunk", text: "@@ -1 +1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
    { kind: "del", text: "-  const indent = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+\tconst indent = 1;", oldNo: null, newNo: 1, hunkIndex: 0 },
    { kind: "hunk", text: "@@ -9 +9 @@", oldNo: null, newNo: null, hunkIndex: 1 },
    { kind: "del", text: "-const value = 1;", oldNo: 9, newNo: null, hunkIndex: 1 },
    { kind: "add", text: "+const value = 2;", oldNo: null, newNo: 9, hunkIndex: 1 },
  ];
  const wsDiff: DiffResponse = {
    generation: 9,
    path: "demo.txt",
    staged: false,
    binary: false,
    text: null,
    summary: "新增 2 行，删除 2 行。",
    additions: 2,
    deletions: 2,
    complete: true,
    truncated: false,
    snapshot: "ws-snap",
    offset: 0,
    totalLines: wsLines.length,
    hunks: [
      { index: 0, header: "@@ -1 +1 @@", complete: true, stageable: true, startLine: 0, lineCount: 3 },
      { index: 1, header: "@@ -9 +9 @@", complete: true, stageable: true, startLine: 3, lineCount: 3 },
    ],
    lines: wsLines,
  };
  const base = (path = "demo.txt") => ({
    selection: { path, side: "unstaged" as const },
    diff: wsDiff,
    error: null,
    loading: false,
    disabled: false,
    onStageHunk: () => {},
    onLoadMore: () => {},
  });
  const button = (name: string) => screen.getByRole("button", { name });
  const moreTrigger = () => screen.getByRole("button", { name: /更多差异工具/ });
  const toolsDialog = () => screen.getByRole("dialog", { name: "差异工具" });
  /* 显示偏好常驻「更多差异工具」：菜单项的 aria-selected 对应原来内联按钮的 aria-pressed；
     条目可访问名带有状态文字，按前缀匹配。各类「忽略」规则在「比对规则」二级页里。 */
  const findTool = async (name: string) => {
    const root = within(toolsDialog()).queryByRole("option", { name: new RegExp(`^${name}`) });
    if (root) return root;
    await fireEvent.click(within(toolsDialog()).getByRole("option", { name: /^比对规则/ }));
    return within(toolsDialog()).getByRole("option", { name: new RegExp(`^${name}`) });
  };
  const openTool = async (name: string) => {
    if (!screen.queryByRole("dialog", { name: "差异工具" })) await fireEvent.click(moreTrigger());
    await fireEvent.click(await findTool(name));
    // 规则切换后菜单留着方便连改；测试按「点一次」语义关掉它。
    if (screen.queryByRole("dialog", { name: "差异工具" })) await fireEvent.keyDown(toolsDialog(), { key: "Escape" });
  };
  const toolSelected = async (name: string) => {
    await fireEvent.click(moreTrigger());
    const selected = (await findTool(name)).getAttribute("aria-selected");
    await fireEvent.keyDown(toolsDialog(), { key: "Escape" });
    return selected;
  };

  beforeEach(() => resetDiffPrefs());

  it("比对规则收在二级页：一级只有入口，规则连改不关菜单，搜索可直达", async () => {
    render(DiffView, { props: base() });
    await fireEvent.click(moreTrigger());
    // 一级只放入口：没有任何一条「忽略…」规则本身（入口的说明里会写当前生效的规则）。
    const options = () => [...toolsDialog().querySelectorAll(".diff-tool-name")].map((item) => item.textContent ?? "");
    expect(options().some((text) => text.startsWith("忽略"))).toBe(false);
    const entry = within(toolsDialog()).getByRole("option", { name: /^比对规则/ });
    expect(entry.textContent).toContain("默认");
    await fireEvent.click(entry);
    await fireEvent.click(within(toolsDialog()).getByRole("option", { name: /^忽略行尾空白/ }));
    await fireEvent.click(within(toolsDialog()).getByRole("option", { name: /^忽略大小写差异/ }));
    // 两项都生效，菜单仍开着，并多出一键恢复。
    expect(within(toolsDialog()).getByRole("option", { name: /^忽略行尾空白/ }).getAttribute("aria-selected")).toBe("true");
    expect(within(toolsDialog()).getByRole("option", { name: /^恢复默认比对/ })).toBeTruthy();
    await fireEvent.click(within(toolsDialog()).getByRole("option", { name: /^返回/ }));
    // 规则偏离默认时一级入口写「已调整」并列出生效规则；触发按钮不画圆点，只在可访问名里说明。
    const adjusted = within(toolsDialog()).getByRole("option", { name: /^比对规则/ });
    expect(adjusted.textContent).toContain("已调整");
    expect(adjusted.textContent).toContain("忽略行尾空白、忽略大小写");
    expect(moreTrigger().getAttribute("aria-label")).toContain("1 项已开启");
    expect(moreTrigger().getAttribute("data-active")).toBeNull();
    // 搜索跨两级，直接列出规则本身。
    await fireEvent.input(within(toolsDialog()).getByRole("combobox", { name: "搜索差异工具" }), { target: { value: "空行" } });
    expect(within(toolsDialog()).getByRole("option", { name: /^忽略纯空行改动/ })).toBeTruthy();
    // 第一次 Esc 清空搜索，第二次才收起。
    await fireEvent.keyDown(toolsDialog(), { key: "Escape" });
    await fireEvent.keyDown(toolsDialog(), { key: "Escape" });
    // 重新打开总是从一级开始。
    await fireEvent.click(moreTrigger());
    expect(within(toolsDialog()).getByRole("option", { name: /^比对规则/ })).toBeTruthy();
  });

  it("打开「显示空白」标出空格与制表符，代码文本仍是原文", async () => {
    render(DiffView, { props: base() });
    expect(document.querySelector(".diff .ws-space")).toBeNull();
    expect(await toolSelected("显示空白字符")).toBe("false");

    await openTool("显示空白字符");
    expect(await toolSelected("显示空白字符")).toBe("true");
    expect(document.querySelectorAll(".diff .ws-space").length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".diff .ws-tab").length).toBeGreaterThan(0);
    // 标记是纯视觉的：DOM 文本还是原始行，没有插入「·」「→」这类字符。
    expect(screen.getByText(codeLine("  const indent = 1;"))).toBeTruthy();
    expect(screen.getByText(codeLine("\tconst indent = 1;"))).toBeTruthy();
    // 偏好写进本机，再点一次回到原文。
    expect(JSON.parse(localStorage.getItem("twiglane.diffPrefs") ?? "{}").showWhitespace).toBe(true);
    await openTool("显示空白字符");
    expect(await toolSelected("显示空白字符")).toBe("false");
    expect(document.querySelector(".diff .ws-space")).toBeNull();
  });

  it("「忽略纯空白改动」只隐藏纯空白块，混合块与行号保持原样", async () => {
    render(DiffView, { props: base() });
    await openTool("忽略纯空白改动");

    // 只改了缩进的块整块隐藏（块头一起走），混合块两行都留着。
    expect(screen.queryByText(codeLine("  const indent = 1;"))).toBeNull();
    expect(screen.queryByText(codeLine("\tconst indent = 1;"))).toBeNull();
    expect(screen.getByText(codeLine("const value = 1;"))).toBeTruthy();
    expect(screen.getByText(codeLine("const value = 2;"))).toBeTruthy();
    // 不重排、不伪造行号：剩下的块还是原来的标题和 Git 行号。
    expect(screen.getByText("第 9 行")).toBeTruthy();
    const numbers = [...document.querySelectorAll<HTMLElement>(".diff-line .ln")].map((node) => node.textContent);
    expect(numbers).toContain("9");
    expect(numbers).not.toContain("1");
    // 持续状态 + 落盘。
    expect(document.querySelector("[data-diff-trimmed]")?.textContent).toContain("已隐藏 1 处");
    expect(JSON.parse(localStorage.getItem("twiglane.diffPrefs") ?? "{}").hideWhitespaceOnly).toBe(true);
  });

  it("显示偏好收进溢出时，「已隐藏 N 处」仍留在工具条上并可一键恢复", async () => {
    const spy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("diff-toolbar") ? 900 : 0;
    });
    try {
      setHideWhitespaceOnly(true);
      render(DiffView, { props: base() });
      await tick();
      expect(screen.queryByRole("button", { name: "忽略纯空白改动" })).toBeNull();
      const note = document.querySelector<HTMLButtonElement>("button[data-diff-trimmed]");
      expect(note?.textContent).toContain("已隐藏 1 处");
      // 不画圆点：「已隐藏 N 处」本身就是提示。
      expect(screen.getByRole("button", { name: /更多差异工具/ }).getAttribute("data-active")).toBeNull();
      await fireEvent.click(note!);
      expect(diffPrefs.hideWhitespaceOnly).toBe(false);
      expect(screen.getByText(codeLine("  const indent = 1;"))).toBeTruthy();
      expect(document.querySelector("[data-diff-trimmed]")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("全部被过滤时说明是被当前条件隐藏了，并给一键恢复", async () => {
    const indentOnly: DiffResponse = {
      ...wsDiff,
      additions: 1,
      deletions: 1,
      totalLines: 3,
      hunks: [wsDiff.hunks[0]],
      lines: wsLines.slice(0, 3),
    };
    render(DiffView, { props: { ...base(), diff: indentOnly } });
    await openTool("忽略纯空白改动");

    expect(screen.getByText("差异已被当前过滤条件隐藏")).toBeTruthy();
    expect(screen.queryByText("没有文本差异")).toBeNull();
    expect(screen.queryByText("工作区没有未提交的改动")).toBeNull();

    await fireEvent.click(button("显示空白改动"));
    expect(screen.queryByText("差异已被当前过滤条件隐藏")).toBeNull();
    expect(screen.getByText(codeLine("  const indent = 1;"))).toBeTruthy();
    expect(await toolSelected("忽略纯空白改动")).toBe("false");
  });

  it("显示空白时右键复制仍然是原始文本", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(DiffView, { props: base() });
    await openTool("显示空白字符");

    const row = document.querySelector<HTMLElement>('.diff-line[data-line="1"]')!;
    await fireEvent.contextMenu(row);
    await fireEvent.click(screen.getByRole("menuitem", { name: "复制此行代码" }));
    expect(writeText).toHaveBeenCalledWith("  const indent = 1;");
  });

  it("并排视图同样标出空白，过滤对两栏一起生效", async () => {
    render(DiffView, { props: base() });
    await fireEvent.click(button("并排"));
    await openTool("显示空白字符");
    expect(document.querySelector(".side-cell .ws-space")).toBeTruthy();

    await openTool("忽略纯空白改动");
    expect(screen.queryByText(codeLine("  const indent = 1;"))).toBeNull();
    expect(screen.getByText(codeLine("const value = 2;"))).toBeTruthy();
    expect(document.querySelector(".side-row")).toBeTruthy();
  });

  it("二进制、图片、截断与冲突内容不出现这两个开关", () => {
    for (const extra of [{ binary: true }, { truncated: true }]) {
      document.body.innerHTML = "";
      render(DiffView, { props: { ...base(), diff: { ...wsDiff, ...extra } } });
      expect(document.querySelectorAll(".diff-toolbar .diff-ws-btn")).toHaveLength(0);
    }
    document.body.innerHTML = "";
    render(DiffView, { props: { ...base(), conflicted: true, onResolve: () => {} } });
    expect(document.querySelectorAll(".diff-toolbar .diff-ws-btn")).toHaveLength(0);
  });
});

describe("差异横向滚动", () => {
  const longLine = `${"中文长行".repeat(40)}LINE-END`;

  function renderDiff() {
    return render(DiffView, {
      props: {
        selection: { path: "a.ts", side: "unstaged" },
        diff: createTextDiff("a.ts", "short\n", `short\n${longLine}\n`, 1),
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
      },
    });
  }

  it("标尺取全量最长行，内容不进文本和选区；并排时两栏各有一把只量本栏的标尺", async () => {
    renderDiff();
    const scroller = document.querySelector(".diff-scroll") as HTMLElement;
    const firstRuler = () => document.querySelector<HTMLElement>(".code-ruler span")?.dataset.text;
    expect(firstRuler()).toBe(longLine);
    expect(document.querySelector(".code-ruler")?.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector(".code-ruler")?.textContent).toBe("");
    expect(document.querySelector(".split-hbars")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /并排/ }));
    // 并排时滚动容器只管纵向，横向交给两栏各自的滚动条。
    expect(document.querySelector(".code-ruler")).toBeNull();
    expect(scroller.classList.contains("split-x")).toBe(true);
    const rulers = [...document.querySelectorAll(".split-hbars .split-ruler")].map((ruler) =>
      [...ruler.querySelectorAll<HTMLElement>("span")].map((span) => span.dataset.text),
    );
    expect(rulers).toEqual([["short"], [longLine, "short"]]);
    expect(document.querySelector(".split-hbars")?.textContent?.trim()).toBe("");
    expect(scroller.isConnected).toBe(true);
  });

  it("并排两栏各自横向滚动：每栏的滚动条只平移本栏的代码，横向滑动滚指针所在的栏", async () => {
    renderDiff();
    await fireEvent.click(screen.getByRole("button", { name: /并排/ }));
    const scroller = document.querySelector(".diff-scroll") as HTMLElement;
    const [left, right] = [...document.querySelectorAll<HTMLElement>(".split-hbar")];
    right.scrollLeft = 240;
    await fireEvent.scroll(right);
    expect(scroller.style.getPropertyValue("--code-xr")).toBe("240px");
    expect(scroller.style.getPropertyValue("--code-xl")).toBe("0px");
    left.scrollLeft = 30;
    await fireEvent.scroll(left);
    expect(scroller.style.getPropertyValue("--code-xl")).toBe("30px");
    expect(scroller.style.getPropertyValue("--code-xr")).toBe("240px");

    const inner = [...document.querySelectorAll(".side-cell.side-r .code-in")].find((node) => node.textContent === longLine);
    expect(inner?.getAttribute("data-sign")).toBe("+");
    // 行号、块标题都在 .code-in 之外，不跟着平移。
    expect(document.querySelector(".ln .code-in, .hunk-caption .code-in")).toBeNull();
    expect(document.querySelector(".code-stage .side-row")).not.toBeNull();

    // happy-dom 的 WheelEvent 不带 clientX / shiftKey：用触控板的横向滑动，指针不在左半栏时滚右栏。
    const wheel = new WheelEvent("wheel", { deltaX: 50, bubbles: true, cancelable: true });
    scroller.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    expect(right.scrollLeft).toBe(290);
    const vertical = new WheelEvent("wheel", { deltaY: 50, bubbles: true, cancelable: true });
    scroller.dispatchEvent(vertical);
    expect(vertical.defaultPrevented, "纵向滚动交给浏览器").toBe(false);
  });

  it("竖向滚动条增减时重读 clientWidth：内容变高和尺寸回调都会更新 --code-view", async () => {
    const callbacks: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          callbacks.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(920);
    try {
      const view = renderDiff();
      const scroller = document.querySelector(".diff-scroll") as HTMLElement;
      await tick();
      expect(scroller.style.getPropertyValue("--code-view")).toBe("920px");
      // 同一实例内内容变高：出现竖向滚动条，外框不变，bind:clientWidth 收不到通知。
      clientWidth.mockReturnValue(908);
      await view.rerender({ diff: createTextDiff("a.ts", "short\n", `short\n${longLine}\n${"more\n".repeat(200)}`, 1) });
      await tick();
      expect(document.querySelector(".diff-scroll")).toBe(scroller);
      expect(scroller.style.getPropertyValue("--code-view")).toBe("908px");
      // 只有滚动条变化、没有内容重算时，靠轨道和容器的 ResizeObserver。
      clientWidth.mockReturnValue(920);
      for (const callback of callbacks) callback();
      expect(scroller.style.getPropertyValue("--code-view")).toBe("920px");
    } finally {
      vi.unstubAllGlobals();
      clientWidth.mockRestore();
    }
  });

  // happy-dom 没有布局：宽度按当下 DOM 里的真实文字算，中间态的多余文字会如实反映出来。
  const widthFromText = () =>
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return (this.textContent?.length ?? 0) * 10;
    });
  const nextFrame = async () => {
    await tick();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  };

  it("已渲染行比标尺宽时撑大标尺，切布局不缩，内容换了才重新起算", async () => {
    const offsetWidth = widthFromText();
    try {
      const view = renderDiff();
      const scroller = document.querySelector(".diff-scroll") as HTMLElement;
      await nextFrame();
      const floor = `${longLine.length * 10}px`;
      expect(scroller.style.getPropertyValue("--code-floor")).toBe(floor);
      await fireEvent.click(screen.getByRole("button", { name: /并排/ }));
      await nextFrame();
      expect(scroller.style.getPropertyValue("--code-floor")).toBe(floor);
      await view.rerender({ diff: createTextDiff("a.ts", "short\n", "other\n", 1) });
      await nextFrame();
      expect(scroller.style.getPropertyValue("--code-floor")).toBe("50px");
    } finally {
      offsetWidth.mockRestore();
    }
  });

  it("内容相同的刷新不重算：不写 --code-floor，横向位置不动", async () => {
    const offsetWidth = widthFromText();
    try {
      const view = renderDiff();
      const scroller = document.querySelector(".diff-scroll") as HTMLElement;
      await nextFrame();
      scroller.scrollLeft = 500;
      await fireEvent.scroll(scroller);
      const writes: string[] = [];
      const setProperty = vi.spyOn(scroller.style, "setProperty").mockImplementation(function (this: CSSStyleDeclaration, name: string, value: string | null) {
        if (name === "--code-floor") writes.push(String(value));
      });
      await view.rerender({ diff: createTextDiff("a.ts", "short\n", `short\n${longLine}\n`, 2) });
      await nextFrame();
      setProperty.mockRestore();
      expect(writes).toEqual([]);
      expect(scroller.scrollLeft).toBe(500);
      expect(scroller.style.getPropertyValue("--code-x")).toBe("500px");
    } finally {
      offsetWidth.mockRestore();
    }
  });

  it("采样文字和总规模都相同、只有余量不同时也算内容换了，floor 不残留", async () => {
    // 长度从一行挪到另一行：总字符数和最长行的先后都不变，只有 restCh 能认出来。x 开头的行实测按两倍算。
    const offsetWidth = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      const text = this.textContent ?? "";
      return text.length * (text.startsWith("x") ? 20 : 10);
    });
    try {
      const x = "x".repeat(RULER_SAMPLE_CHARS);
      const y = "y".repeat(RULER_SAMPLE_CHARS);
      const content = (xRest: number, yRest: number) => `${x}${"p".repeat(xRest)}\n${y}${"p".repeat(yRest)}\n`;
      const view = render(DiffView, {
        props: {
          selection: { path: "a.ts", side: "unstaged" },
          diff: createTextDiff("a.ts", "", content(500, 10), 1),
          error: null,
          loading: false,
          disabled: false,
          onStageHunk: () => {},
          onLoadMore: () => {},
        },
      });
      const scroller = document.querySelector(".diff-scroll") as HTMLElement;
      await nextFrame();
      expect(scroller.style.getPropertyValue("--code-floor")).toBe(`${(RULER_SAMPLE_CHARS + 500) * 20}px`);
      await view.rerender({ diff: createTextDiff("a.ts", "", content(400, 110), 1) });
      await nextFrame();
      expect(scroller.style.getPropertyValue("--code-floor")).toBe(`${(RULER_SAMPLE_CHARS + 400) * 20}px`);
    } finally {
      offsetWidth.mockRestore();
    }
  });

  it("最长的几行不变、其余行换了时也重新起算，floor 不残留", async () => {
    // 标尺只留最长的几行：更短的行实测反而最宽（比如全角多的行）时，只有内容规模能认出它走了。
    const offsetWidth = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.textContent?.startsWith("wide") ? 9000 : (this.textContent?.length ?? 0) * 10;
    });
    try {
      const longest = Array.from({ length: RULER_LINES * 4 }, (_, index) => `${"long".repeat(20)}${index}`);
      const joined = (lines: string[]) => `${lines.join("\n")}\n`;
      const view = render(DiffView, {
        props: {
          selection: { path: "a.ts", side: "unstaged" },
          diff: createTextDiff("a.ts", "", joined(["wide", ...longest]), 1),
          error: null,
          loading: false,
          disabled: false,
          onStageHunk: () => {},
          onLoadMore: () => {},
        },
      });
      const scroller = document.querySelector(".diff-scroll") as HTMLElement;
      await nextFrame();
      expect(scroller.style.getPropertyValue("--code-floor")).toBe("9000px");
      await view.rerender({ diff: createTextDiff("a.ts", "", joined(longest), 1) });
      await nextFrame();
      expect(scroller.style.getPropertyValue("--code-floor")).not.toBe("9000px");
    } finally {
      offsetWidth.mockRestore();
    }
  });

  it("换内容时一次写入新宽度，不经过中间的 0", async () => {
    const offsetWidth = widthFromText();
    try {
      const view = renderDiff();
      const scroller = document.querySelector(".diff-scroll") as HTMLElement;
      await nextFrame();
      const writes: string[] = [];
      const original = scroller.style.setProperty.bind(scroller.style);
      const setProperty = vi.spyOn(scroller.style, "setProperty").mockImplementation((name: string, value: string | null) => {
        if (name === "--code-floor") writes.push(String(value));
        original(name, value);
      });
      await view.rerender({ diff: createTextDiff("a.ts", "short\n", "other\n", 1) });
      await nextFrame();
      setProperty.mockRestore();
      expect(writes).toEqual(["50px"]);
    } finally {
      offsetWidth.mockRestore();
    }
  });

  it("行文本长度和数据不一致的行不参与实测，卸载时取消未执行的帧", async () => {
    const offsetWidth = widthFromText();
    try {
      const view = renderDiff();
      const scroller = document.querySelector(".diff-scroll") as HTMLElement;
      await nextFrame();
      const before = scroller.style.getPropertyValue("--code-floor");
      const code = [...document.querySelectorAll<HTMLElement>(".code-in")].find((node) => node.textContent === longLine);
      code?.append("这段文字不属于这一行".repeat(50));
      await fireEvent.click(screen.getByRole("button", { name: /并排/ }));
      await fireEvent.click(screen.getByRole("button", { name: /统一/ }));
      await nextFrame();
      expect(scroller.style.getPropertyValue("--code-floor")).toBe(before);
      const cancel = vi.spyOn(globalThis, "cancelAnimationFrame");
      await fireEvent.click(screen.getByRole("button", { name: /并排/ }));
      view.unmount();
      expect(cancel).toHaveBeenCalled();
      cancel.mockRestore();
    } finally {
      offsetWidth.mockRestore();
    }
  });

  it("换文件时横向位置归零", async () => {
    const view = renderDiff();
    const scroller = document.querySelector(".diff-scroll") as HTMLElement;
    scroller.scrollLeft = 300;
    await fireEvent.scroll(scroller);
    await view.rerender({
      selection: { path: "b.ts", side: "unstaged" },
      diff: createTextDiff("b.ts", "x\n", "y\n", 1),
    });
    await tick();
    expect(scroller.scrollLeft).toBe(0);
    expect(scroller.style.getPropertyValue("--code-x")).toBe("0px");
  });
});

/* ------------------------------------------------------------------ *
 * R19、R20：多选文件与上一个、下一个文件。
 * ------------------------------------------------------------------ */

function fileRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".file-row")];
}

function selectedNames(): string[] {
  return fileRows()
    .filter((row) => row.getAttribute("aria-selected") === "true")
    .map((row) => row.querySelector(".fn")?.textContent ?? "");
}

function blockPaths(): string[] {
  return [...document.querySelectorAll<HTMLElement>(".multi-stack .multi-file")].map((block) => block.dataset.path ?? "");
}

function altKey(key: string, target: EventTarget = window) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true }));
  return tick();
}

describe("上一个、下一个文件（R20）", () => {
  it("按列表顺序切换，列表选中同步，首尾不可用并说明原因", async () => {
    renderApp();
    await openRepo();
    const prev = screen.getByRole("button", { name: "上一个文件" }) as HTMLButtonElement;
    const next = screen.getByRole("button", { name: "下一个文件" }) as HTMLButtonElement;
    expect(selectedNames()).toEqual(["App.svelte"]);
    // 走到头时保持可聚焦并 aria-disabled，原因由提示浮层说明（R18）。
    expect(prev.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(prev.getAttribute("aria-describedby") ?? "")?.textContent).toBe("已经是第一个文件");

    await fireEvent.click(next);
    await waitFor(() => expect(selectedNames()).toEqual(["app.css"]));
    await waitFor(() => expect(document.querySelector(".diff-path")?.textContent).toContain("app.css"));
    expect(prev.hasAttribute("aria-disabled")).toBe(false);

    // 跨过未暂存分组走进已暂存：最后一行是 README.md。
    const rows = fileRows();
    await fireEvent.click(rows[rows.length - 1]);
    await waitFor(() => expect(next.getAttribute("aria-disabled")).toBe("true"));
    expect(document.getElementById(next.getAttribute("aria-describedby") ?? "")?.textContent).toBe("已经是最后一个文件");
    await fireEvent.click(prev);
    await waitFor(() => expect(selectedNames()).toEqual(["app.css"]));
    await waitFor(() => expect(mocks.loadDiff).toHaveBeenLastCalledWith(repoPath, "src/app.css", true, 4, expect.any(Number), null, 0, 0, undefined));
  });

  it("走到最后一个文件时焦点交给上一个文件按钮，不掉到 body", async () => {
    renderApp();
    await openRepo();
    const rows = fileRows();
    await fireEvent.click(rows[rows.length - 2]);
    const next = screen.getByRole("button", { name: "下一个文件" }) as HTMLButtonElement;
    await waitFor(() => expect(next.hasAttribute("aria-disabled")).toBe(false));
    next.focus();
    await fireEvent.click(next);
    await waitFor(() => expect(next.getAttribute("aria-disabled")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "上一个文件" })));
  });

  it("Alt+←/→ 切换文件，输入框聚焦时让给光标移动", async () => {
    renderApp();
    await openRepo();
    await altKey("ArrowRight");
    await waitFor(() => expect(selectedNames()).toEqual(["app.css"]));
    await altKey("ArrowLeft");
    await waitFor(() => expect(selectedNames()).toEqual(["App.svelte"]));

    await press("f");
    const input = document.getElementById("file-search") as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    const message = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
    message.focus();
    message.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
    await tick();
    expect(document.activeElement, "说明框里的查找留给输入").toBe(message);
    input.focus();
    await altKey("ArrowRight", input);
    await tick();
    expect(selectedNames()).toEqual(["App.svelte"]);

    // 到头时快捷键不动，只说明原因。
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }));
    await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("已经是第一个文件"));
  });

  it("有单行选区时 Ctrl+F 把选中文字带入文件筛选并全选，跨行选区不带入", async () => {
    renderApp();
    await openRepo();
    const name = fileRows().map((row) => row.querySelector(".fn")).find((node) => node?.textContent === "app.css")!;
    const range = document.createRange();
    range.setStart(name.firstChild!, 0);
    range.setEnd(name.firstChild!, 3);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await press("f");
    const input = document.getElementById("file-search") as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    await waitFor(() => expect(input.value).toBe("app"));
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 3]);

    input.blur();
    const multi = document.createElement("pre");
    multi.textContent = "one\ntwo";
    document.body.appendChild(multi);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.selectAllChildren(multi);
    await press("f");
    expect(input.value).toBe("app");
    multi.remove();
    window.getSelection()!.removeAllRanges();
  });

  it("Alt+↑/↓ 支持单个文件与多选堆叠，输入框保留自己的方向键", async () => {
    const lines: DiffLine[] = [
      { kind: "hunk", text: "@@ -1 +1 @@ first", oldNo: null, newNo: null, hunkIndex: 0 },
      ...Array.from({ length: 30 }, (_, index) => ({
        kind: "context" as const,
        text: ` a${index}`,
        oldNo: index + 1,
        newNo: index + 1,
        hunkIndex: 0,
      })),
      { kind: "hunk", text: "@@ -40 +40 @@ second", oldNo: null, newNo: null, hunkIndex: 1 },
      ...Array.from({ length: 10 }, (_, index) => ({
        kind: "add" as const,
        text: `+b${index}`,
        oldNo: null,
        newNo: 40 + index,
        hunkIndex: 1,
      })),
    ];
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => ({
      ...diffFor(path, staged),
      lines,
      totalLines: lines.length,
      hunks: [
        { index: 0, header: lines[0].text, complete: true, stageable: true, startLine: 0, lineCount: 31 },
        { index: 1, header: lines[31].text, complete: true, stageable: true, startLine: 31, lineCount: 11 },
      ],
    }));
    renderApp();
    await openRepo();
    const scroller = () => document.querySelector<HTMLElement>(".diff-scroll")!;
    const next = screen.getByRole("button", { name: "下一处改动" }) as HTMLButtonElement;
    const prev = screen.getByRole("button", { name: "上一处改动" }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    expect(prev.title).toBe("已经是第一处改动");
    await altKey("ArrowDown");
    // 两块之间有一行展开操作。代码、标题和操作按钮分别计高。
    expect(scroller().scrollTop).toBe(HUNK_ROW_HEIGHT + 30 * ROW_HEIGHT + EXPAND_ROW_HEIGHT);
    await altKey("ArrowUp");
    expect(scroller().scrollTop).toBe(0);

    const message = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
    message.focus();
    await altKey("ArrowDown", message);
    expect(scroller().scrollTop).toBe(0);

    message.blur();
    await fireEvent.click(fileRows()[1], { ctrlKey: true });
    await waitFor(() => expect(document.querySelector(".multi-stack")).toBeTruthy());
    const stack = document.querySelector<HTMLElement>(".multi-stack-scroll")!;
    await waitFor(() => expect(stack.querySelectorAll(".diff-scroll")).toHaveLength(2));
    expect(next.isConnected).toBe(false);
    await altKey("ArrowUp");
    await waitFor(() => expect(stack.scrollTop).toBe(0));
    await altKey("ArrowDown");
    await waitFor(() => expect(stack.scrollTop).toBeGreaterThan(0));
    expect(screen.getByRole("button", { name: "下一处改动" })).toBeTruthy();
    expect(document.querySelector(".multi-stack")).toBeTruthy();
  });

  it("命令面板能找到 file.prev、file.next，到头时给原因，快捷键映射不影响原有组合", () => {
    const items = paletteItems(commandState({ fileNav: { prevReason: "已经是第一个文件", nextReason: null } }));
    expect(items.find((item) => item.id === "file.prev")).toMatchObject({ enabled: false, reason: "已经是第一个文件" });
    expect(items.find((item) => item.id === "file.next")).toMatchObject({ enabled: true });
    expect(paletteItems(commandState()).find((item) => item.id === "file.next")).toMatchObject({ enabled: false, reason: "先选择一个文件" });
    expect(paletteItems(commandState()).find((item) => item.id === "diff.hunk.next")).toMatchObject({
      enabled: false,
      reason: "当前没有可跳转的改动块",
    });
    expect(paletteItems(commandState({ hunkNav: { prevReason: null, nextReason: null } })).find((item) => item.id === "diff.hunk.next")).toMatchObject({
      enabled: true,
    });
    expect(paletteItems(commandState({ hunkNav: { prevReason: null, nextReason: "已经是最后一处改动" } })).find((item) => item.id === "diff.hunk.prev")).toMatchObject({
      enabled: true,
    });

    expect(shortcutCommand({ key: "ArrowLeft", altKey: true })).toBe("file.prev");
    expect(shortcutCommand({ key: "ArrowRight", altKey: true })).toBe("file.next");
    expect(shortcutCommand({ key: "ArrowUp", altKey: true })).toBe("diff.hunk.prev");
    expect(shortcutCommand({ key: "ArrowDown", altKey: true })).toBe("diff.hunk.next");
    expect(shortcutCommand({ key: "f", ctrlKey: true })).toBe("view.find");
    // ⌘/Ctrl+Shift+F 是「在文件中搜索」（全仓库搜索），不是 ⌘/Ctrl+F。
    expect(shortcutCommand({ key: "f", metaKey: true, shiftKey: true })).toBe("files.search");
    expect(shortcutCommand({ key: "F", ctrlKey: true, shiftKey: true })).toBe("files.search");
    expect(shortcutCommand({ key: "ArrowDown", altKey: true, shiftKey: true })).toBeNull();
    expect(shortcutCommand({ key: "ArrowLeft", altKey: true, shiftKey: true })).toBe("review.prev");
    expect(shortcutCommand({ key: "ArrowRight", altKey: true, shiftKey: true })).toBe("review.next");
    expect(shortcutCommand({ key: "m", altKey: true })).toBe("review.toggle");
    expect(shortcutCommand({ key: "ArrowRight", altKey: true, ctrlKey: true })).toBeNull();
    expect(shortcutCommand({ key: "ArrowRight" })).toBeNull();
    expect(shortcutCommand({ key: "k", altKey: true })).toBeNull();
    expect(shortcutCommand({ key: "k", altKey: true, ctrlKey: true })).toBeNull();
    expect(isTextEntry(document.createElement("textarea"))).toBe(true);
    expect(isTextEntry(document.createElement("div"))).toBe(false);
  });

  it("fileNavState：筛掉当前文件时从第一个继续，空列表两侧都说明", () => {
    const go = vi.fn();
    const filtered = fileNavState(["a", "b"], -1, go);
    expect(filtered.prevReason).toBe("当前文件不在列表里");
    expect(filtered.nextReason).toBeNull();
    filtered.onNext();
    expect(go).toHaveBeenCalledWith("a");
    filtered.onPrev();
    expect(go).toHaveBeenCalledTimes(1);
    const empty = fileNavState([], -1, go);
    expect(empty.prevReason).toBe("没有可切换的文件");
    expect(empty.nextReason).toBe("没有可切换的文件");
  });
});

describe("多选文件（R19）", () => {
  const ctrlClick = (element: Element) => fireEvent.click(element, { ctrlKey: true });

  it("⌘/Ctrl+点击增减，主内容区按列表顺序堆叠，普通点击回到单选", async () => {
    renderApp();
    await openRepo();
    const rows = fileRows();
    await ctrlClick(rows[2]);
    await waitFor(() => expect(blockPaths()).toEqual(["src/App.svelte", "docs/start.md"]));
    expect(screen.getByText("已选 2 个文件")).toBeTruthy();
    expect(screen.getAllByRole("group", { name: "批量操作" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "退出多选" })).toHaveLength(1);
    expect(selectedNames()).toEqual(["App.svelte", "start.md"]);
    expect(document.querySelector(".file-list")?.getAttribute("aria-multiselectable")).toBe("true");

    await ctrlClick(rows[3]);
    await waitFor(() => expect(blockPaths()).toEqual(["src/App.svelte", "docs/start.md", "public/logo.png"]));
    // 点击已选文件取消选中；减到一个时回到单文件差异。
    await ctrlClick(fileRows()[3]);
    await ctrlClick(fileRows()[0]);
    await waitFor(() => expect(document.querySelector(".multi-stack")).toBeNull());
    expect(selectedNames()).toEqual(["start.md"]);

    await ctrlClick(fileRows()[0]);
    await waitFor(() => expect(blockPaths()).toHaveLength(2));
    await fireEvent.click(fileRows()[1]);
    await waitFor(() => expect(document.querySelector(".multi-stack")).toBeNull());
    expect(selectedNames()).toEqual(["app.css"]);
  });

  it("Shift+点击选连续范围，Shift+方向键扩展，Ctrl+A 全选当前列表，Esc 回单选", async () => {
    renderApp();
    await openRepo();
    await fireEvent.click(fileRows()[1]);
    await fireEvent.click(fileRows()[4], { shiftKey: true });
    await waitFor(() => expect(selectedNames()).toEqual(["app.css", "start.md", "logo.png", "icon.ts"]));

    await fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".multi-stack")).toBeNull());
    expect(selectedNames()).toEqual(["app.css"]);

    const list = document.querySelector<HTMLElement>(".file-list")!;
    await fireEvent.keyDown(list, { key: "ArrowDown", shiftKey: true });
    await fireEvent.keyDown(list, { key: "ArrowDown", shiftKey: true });
    await waitFor(() => expect(selectedNames()).toEqual(["app.css", "start.md", "logo.png"]));
    await fireEvent.keyDown(list, { key: "ArrowUp", shiftKey: true });
    await waitFor(() => expect(selectedNames()).toEqual(["app.css", "start.md"]));

    await fireEvent.keyDown(list, { key: "a", ctrlKey: true });
    await waitFor(() => expect(selectedNames()).toHaveLength(fileRows().length));
    // 筛选后 Ctrl+A 只选当前列表。
    await fireEvent.keyDown(window, { key: "Escape" });
    await fireEvent.input(document.getElementById("file-search")!, { target: { value: "app" } });
    await waitFor(() => expect(fileRows().length).toBeLessThan(5));
    await fireEvent.keyDown(document.querySelector(".file-list")!, { key: "a", metaKey: true });
    // app.css 在暂存和未暂存各出现一次，需区分行数与去重后的文件数。
    await waitFor(() => expect(screen.getByText("已选 3 项 · 2 个文件")).toBeTruthy());
    expect(screen.getByRole("button", { name: "放弃 2 个文件的更改" })).toBeTruthy();
  });

  it("Shift 扩展的起点不随上一个/下一个漂移，Esc 回单选后对齐焦点文件", async () => {
    renderApp();
    await openRepo();
    await fireEvent.click(fileRows()[1]);
    await fireEvent.click(fileRows()[3], { shiftKey: true });
    await waitFor(() => expect(selectedNames()).toEqual(["app.css", "start.md", "logo.png"]));
    await fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    await fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    await waitFor(() => expect(document.querySelector(".multi-file.focused")?.getAttribute("data-path")).toBe("public/logo.png"));
    // 起点还是 app.css，范围从它算，不是从定位到的 logo.png 算。
    await fireEvent.click(fileRows()[2], { shiftKey: true });
    await waitFor(() => expect(selectedNames()).toEqual(["app.css", "start.md"]));

    await fireEvent.click(fileRows()[4], { shiftKey: true });
    await fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    await fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".multi-stack")).toBeNull());
    expect(selectedNames()).toEqual(["start.md"]);
    await fireEvent.click(fileRows()[3], { shiftKey: true });
    await waitFor(() => expect(selectedNames()).toEqual(["start.md", "logo.png"]));
  });

  it("更多菜单、同步菜单、放弃确认打开时 Esc 不清多选，Alt+→ 不在背后切文件", async () => {
    mocks.discardChanges.mockResolvedValue({ generation: 4, wrote: false, boundary: "只影响所选文件。", snapshot, files: [] });
    renderApp();
    await openRepo();
    await ctrlClick(fileRows()[2]);
    await waitFor(() => expect(blockPaths()).toHaveLength(2));
    const focused = () => document.querySelector(".multi-file.focused")?.getAttribute("data-path");
    await fireEvent.click(screen.getByRole("button", { name: "上一个文件" }));
    await waitFor(() => expect(focused()).toBe("src/App.svelte"));

    const probe = async () => {
      await altKey("ArrowRight");
      await tick();
      expect(focused(), "背后不切文件").toBe("src/App.svelte");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await tick();
      await tick();
      expect(blockPaths(), "多选还在").toHaveLength(2);
    };

    await fireEvent.click(screen.getByRole("button", { name: "更多提交操作" }));
    await waitFor(() => expect(screen.getByRole("menu", { name: "更多提交操作" })).toBeTruthy());
    await probe();
    await waitFor(() => expect(screen.queryByRole("menu", { name: "更多提交操作" })).toBeNull());

    await fireEvent.click(document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-label^="更多同步"], .titlebar .menu-anchor button')!);
    await waitFor(() => expect(screen.getByRole("menu", { name: "更多同步" })).toBeTruthy());
    await probe();
    await waitFor(() => expect(screen.queryByRole("menu", { name: "更多同步" })).toBeNull());

    await fireEvent.click(screen.getByRole("button", { name: /放弃 2 个文件的更改/ }));
    const dialog = await screen.findByRole("dialog", { name: "放弃文件修改" });
    await altKey("ArrowRight");
    await tick();
    expect(focused(), "确认层打开时不切文件").toBe("src/App.svelte");
    await fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "放弃文件修改" })).toBeNull());
    expect(blockPaths(), "Esc 只关确认层").toHaveLength(2);
  });

  it("定位后焦点从块内收到滚动容器，退出多选交回文件列表", async () => {
    renderApp();
    await openRepo();
    await ctrlClick(fileRows()[2]);
    await waitFor(() => expect(document.querySelectorAll(".multi-stack .diff-scroll").length).toBeGreaterThan(0));
    await fireEvent.click(screen.getByRole("button", { name: "上一个文件" }));
    await waitFor(() => expect(document.querySelector(".multi-file.focused")?.getAttribute("data-path")).toBe("src/App.svelte"));
    document.querySelector<HTMLElement>(".multi-stack .diff-scroll")!.focus();
    await altKey("ArrowRight");
    const host = document.querySelector<HTMLElement>(".multi-stack-scroll")!;
    await waitFor(() => expect(document.activeElement).toBe(host));
    await fireEvent.keyDown(host, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".multi-stack")).toBeNull());
    expect(document.activeElement).toBe(document.querySelector(".file-list"));
  });

  it("输入框里的 Esc 和历史视图里的 Esc 不清除多选", async () => {
    renderApp();
    await openRepo();
    await ctrlClick(fileRows()[2]);
    await waitFor(() => expect(blockPaths()).toHaveLength(2));
    const input = document.getElementById("file-search") as HTMLInputElement;
    await fireEvent.keyDown(input, { key: "Escape" });
    await tick();
    expect(blockPaths()).toHaveLength(2);

    await press("2");
    await fireEvent.keyDown(window, { key: "Escape" });
    await press("1");
    expect(blockPaths()).toHaveLength(2);
  });

  it("多选时上一个、下一个只在选中文件之间走，到头说明原因", async () => {
    renderApp();
    await openRepo();
    await ctrlClick(fileRows()[2]);
    await ctrlClick(fileRows()[4]);
    await fireEvent.click(fileRows()[0], { ctrlKey: true });
    await fireEvent.click(fileRows()[0], { ctrlKey: true });
    await waitFor(() => expect(blockPaths()).toHaveLength(3));
    const next = screen.getByRole("button", { name: "下一个文件" }) as HTMLButtonElement;
    await waitFor(() => expect(document.querySelector(".multi-file.focused")?.getAttribute("data-path")).toBe("src/App.svelte"));
    await fireEvent.click(next);
    await waitFor(() => expect(document.querySelector(".multi-file.focused")?.getAttribute("data-path")).toBe("docs/start.md"));
    expect(selectedNames()).toHaveLength(3);
    await fireEvent.click(next);
    await waitFor(() => expect(next.getAttribute("aria-disabled")).toBe("true"));
    expect(document.getElementById(next.getAttribute("aria-describedby") ?? "")?.textContent).toBe("已经是最后一个选中文件");
  });

  it("刷新后按 path+side 收敛，提交后清理，只剩一个时回到单选", async () => {
    renderApp();
    await openRepo();
    await ctrlClick(fileRows()[1]);
    await ctrlClick(fileRows()[2]);
    await waitFor(() => expect(blockPaths()).toEqual(["src/App.svelte", "src/app.css", "docs/start.md"]));

    mocks.refreshStatus.mockResolvedValueOnce({ ...snapshot, generation: 5, files: changes.filter((file) => file.path !== "docs/start.md") });
    await press("r");
    await waitFor(() => expect(blockPaths()).toEqual(["src/App.svelte", "src/app.css"]));

    mocks.refreshStatus.mockResolvedValueOnce({ ...snapshot, generation: 6, files: changes.filter((file) => file.path !== "src/app.css") });
    await press("r");
    await waitFor(() => expect(document.querySelector(".multi-stack")).toBeNull());
    expect(selectedNames()).toEqual(["App.svelte"]);
  });

  it("切换分组后选中集合跟着文件走：批量暂存后仍是这些文件", async () => {
    mocks.stageFiles.mockImplementation(async (_repo: string, paths: string[]) => ({
      ...snapshot,
      generation: 4 + mocks.stageFiles.mock.calls.length,
      files: changes.map((file) => (paths.includes(file.path) || mocks.stageFiles.mock.calls.some(([, done]) => done.includes(file.path)) ? { ...file, staged: "modified", unstaged: "none", untracked: false } : file)),
    }));
    renderApp();
    await openRepo();
    await ctrlClick(fileRows()[2]);
    await waitFor(() => expect(blockPaths()).toHaveLength(2));
    await fireEvent.click(screen.getByRole("button", { name: "暂存 2 个文件" }));
    await waitFor(() => expect(mocks.stageFiles).toHaveBeenCalledTimes(2));
    expect(mocks.stageFiles.mock.calls.map((call) => call[1])).toEqual([["src/App.svelte"], ["docs/start.md"]]);
    expect(mocks.stageFiles.mock.calls.map((call) => call[2])).toEqual([4, 5]);
    await waitFor(() => expect(document.querySelectorAll('.multi-stack .diff-side.staged')).toHaveLength(2));
    expect(blockPaths().sort()).toEqual(["docs/start.md", "src/App.svelte"]);
  });

  it("纯函数：范围不分方向，切换可增可减，同名文件按 path+side 区分", () => {
    const rows: FileSelection[] = [
      { path: "a", side: "unstaged" },
      { path: "b", side: "unstaged" },
      { path: "a", side: "staged" },
    ];
    expect(rangeSelection(rows, rows[2], rows[1])).toEqual([rows[1], rows[2]]);
    expect(rangeSelection(rows, null, rows[1])).toEqual([rows[1]]);
    expect(rangeSelection(rows, rows[0], { path: "gone", side: "staged" })).toEqual([]);
    expect(toggleSelection([rows[0]], rows[2])).toEqual([rows[0], rows[2]]);
    expect(toggleSelection([rows[0], rows[2]], rows[0])).toEqual([rows[2]]);
    expect(orderedRows(changes).map((row) => `${row.side}:${row.path}`).slice(-2)).toEqual(["staged:src/app.css", "staged:README.md"]);
  });

  it("批量目标排除冲突文件，结论写清成功、失败和未处理", () => {
    const row = (path: string, side: FileRow["side"], unmerged = false): FileRow => ({ ...change(path, "modified", "modified", { unmerged }), side });
    expect(batchTargets([row("a", "unstaged"), row("a", "staged"), row("b", "staged"), row("c", "unstaged", true)])).toEqual({
      stage: ["a"],
      unstage: ["a", "b"],
      discard: ["a", "b"],
      conflicts: 1,
    });
    expect(batchSummary("暂存", 2, [{ path: "c.ts", message: "索引被锁定" }], 1)).toBe("已暂存 2 个文件，成功的改动已保留。失败 c.ts：索引被锁定。1 个文件未处理。");
    expect(batchSummary("暂存", 0, [{ path: "c.ts", message: "x" }], 0)).toContain("没有文件被暂存");
    // 后端原因自带句号时不叠成「。；」或「。。」。
    expect(batchSummary("暂存", 1, [{ path: "a", message: "索引被锁定。" }, { path: "b", message: "权限不足." }], 0)).toBe(
      "已暂存 1 个文件，成功的改动已保留。失败 a：索引被锁定；b：权限不足。",
    );
  });

  it("渲染窗口只覆盖视口附近的块，上下由占位补齐", () => {
    const tops = blockTops(Array.from({ length: 100 }, () => 100), 10);
    expect(tops[100]).toBe(11000);
    const near = blockWindow(tops, 2200, 400, 200);
    expect(near.start).toBe(18);
    expect(near.end).toBe(26);
    expect(near.before).toBe(tops[18]);
    expect(near.before + (tops[near.end] - tops[near.start]) + near.after).toBe(tops[100]);
    expect(blockWindow(tops, 0, 0, 200).end).toBe(6);
    expect(blockWindow(blockTops([], 10), 0, 300, 200)).toEqual({ start: 0, end: 0, before: 0, after: 0 });
  });
});

describe("MultiFileDiff 逐块懒加载（R19）", () => {
  type Pending = { path: string; resolve: (value: DiffResponse) => void; reject: (reason: unknown) => void };
  let pendingReads: Pending[] = [];

  const opened = (generation = 4, files: FileChange[] = []): OpenedRepository =>
    ({ summary: { name: "demo", path: repoPath }, generation, snapshot: { ...snapshot, generation, files }, draft: "", watchDegraded: false }) as OpenedRepository;
  const rowsOf = (count: number): FileRow[] => Array.from({ length: count }, (_, index) => ({ ...change(`gen/file-${index}.ts`, "none", "modified"), side: "unstaged" as const }));

  function props(overrides: Record<string, unknown> = {}) {
    const rows = (overrides.rows as FileRow[] | undefined) ?? rowsOf(100);
    return {
      opened: opened(),
      rows,
      focus: { path: rows[0].path, side: rows[0].side },
      nav: fileNavState(rows, 0, () => {}, "选中文件"),
      disabled: false,
      fullFile: false,
      fullContext: 1_000_000,
      stageCount: rows.length,
      unstageCount: 0,
      discardCount: rows.length,
      conflictCount: 0,
      nextId: () => 1,
      onFocus: vi.fn(),
      onStale: vi.fn(),
      onStageHunk: vi.fn(),
      onFullFile: vi.fn(),
      onFileHistory: vi.fn(),
      onStage: vi.fn(),
      onUnstage: vi.fn(),
      onDiscard: vi.fn(),
      onClear: vi.fn(),
      ...overrides,
    };
  }

  beforeEach(() => {
    pendingReads = [];
    mocks.loadDiff.mockImplementation(
      (_repo: string, path: string) => new Promise((resolve, reject) => pendingReads.push({ path, resolve, reject })),
    );
  });

  it("选 100 个文件时只挂载视口附近的块，读取最多并发 3 个，读完一个再补一个", async () => {
    render(MultiFileDiff, { props: props() });
    await waitFor(() => expect(pendingReads).toHaveLength(3));
    expect(document.querySelectorAll(".multi-file").length).toBeLessThanOrEqual(6);
    expect(screen.getByText("已选 100 个文件")).toBeTruthy();
    expect(pendingReads.map((read) => read.path)).toEqual(["gen/file-0.ts", "gen/file-1.ts", "gen/file-2.ts"]);

    pendingReads[0].resolve(diffFor("gen/file-0.ts", false));
    await waitFor(() => expect(pendingReads).toHaveLength(4));
    expect(pendingReads[3].path).toBe("gen/file-3.ts");
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    // 只堆叠块自己的内容：embedded 差异不画工具栏，也不留纵向滚动。
    expect(document.querySelector(".diff.embedded .diff-toolbar")).toBeNull();
  });

  it("单个文件失败只在该块显示原因，其它块继续", async () => {
    render(MultiFileDiff, { props: props({ rows: rowsOf(3) }) });
    await waitFor(() => expect(pendingReads).toHaveLength(3));
    pendingReads[1].reject({ code: "git", message: "读取 file-1 失败" });
    pendingReads[0].resolve(diffFor("gen/file-0.ts", false));
    pendingReads[2].resolve(diffFor("gen/file-2.ts", false));
    await screen.findByText("读取 file-1 失败");
    const failed = document.querySelector('.multi-file[data-path="gen/file-1.ts"]');
    expect(failed?.textContent).toContain("差异没有读取完成");
    await waitFor(() => expect(document.querySelector('.multi-file[data-path="gen/file-0.ts"] [data-diff-row]')).toBeTruthy());
    expect(document.querySelector('.multi-file[data-path="gen/file-2.ts"] [data-diff-row]')).toBeTruthy();
  });

  it("滚出预读区后释放差异，返回时重新读取而不是累积全部选中文件", async () => {
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string) => diffFor(path, false));
    const view = render(MultiFileDiff, { props: props() });
    try {
      await waitFor(() => expect(document.querySelector('[data-path="gen/file-0.ts"] [data-diff-row]')).toBeTruthy());
      const host = document.querySelector<HTMLElement>(".multi-stack-scroll")!;
      const initial = mocks.loadDiff.mock.calls.filter((call) => call[1] === "gen/file-0.ts").length;
      await fireEvent.wheel(host);
      host.scrollTop = 10_000;
      await fireEvent.scroll(host);
      await waitFor(() => expect(document.querySelector('[data-path="gen/file-0.ts"]')).toBeNull());
      host.scrollTop = 0;
      await fireEvent.scroll(host);
      await waitFor(() => expect(mocks.loadDiff.mock.calls.filter((call) => call[1] === "gen/file-0.ts")).toHaveLength(initial + 1));
      await waitFor(() => expect(document.querySelector('[data-path="gen/file-0.ts"] [data-diff-row]')).toBeTruthy());
    } finally {
      view.unmount();
      height.mockRestore();
    }
  });

  it("折叠时丢弃迟到内容，再展开重新读取；隐藏页面释放已读差异", async () => {
    const view = render(MultiFileDiff, { props: props({ rows: rowsOf(1) }) });
    await waitFor(() => expect(pendingReads).toHaveLength(1));
    await fireEvent.click(screen.getByRole("button", { name: "收起 gen/file-0.ts" }));
    pendingReads[0].resolve({ ...diffFor("gen/file-0.ts", false), additions: 111 });
    await tick();
    await fireEvent.click(screen.getByRole("button", { name: "展开 gen/file-0.ts" }));
    await waitFor(() => expect(pendingReads).toHaveLength(2));
    expect(document.body.textContent).not.toContain("+111");
    pendingReads[1].resolve(diffFor("gen/file-0.ts", false));
    await waitFor(() => expect(document.querySelector("[data-diff-row]")).toBeTruthy());
    await view.rerender({ active: false });
    expect(document.querySelector("[data-diff-row]")).toBeNull();
    await view.rerender({ active: true });
    await waitFor(() => expect(pendingReads).toHaveLength(3));
  });

  it("generation 变化后丢弃在途响应并重新读取；旧 generation 报 stale 时交给外壳刷新", async () => {
    const shown = props({ rows: rowsOf(2) });
    const view = render(MultiFileDiff, { props: shown });
    await waitFor(() => expect(pendingReads).toHaveLength(2));
    const old = pendingReads.slice();
    await view.rerender({ opened: opened(5) });
    // 旧响应还占着通道：并发上限跨轮次同样有效，只放进来一个新读取。
    await waitFor(() => expect(pendingReads).toHaveLength(3));

    old[0].resolve({ ...diffFor("gen/file-0.ts", false), additions: 111 });
    await waitFor(() => expect(pendingReads).toHaveLength(4));
    expect(document.body.textContent).not.toContain("+111");
    expect(mocks.loadDiff.mock.calls.slice(2).map((call) => call[3])).toEqual([5, 5]);
    pendingReads[2].resolve({ ...diffFor("gen/file-0.ts", false), additions: 222 });
    await screen.findByText("+222");
    expect(document.body.textContent).not.toContain("+111");

    old[1].reject({ code: "stale", message: "过期", generation: 9 });
    await tick();
    expect(shown.onStale, "旧轮次的失败同样丢弃").not.toHaveBeenCalled();
    pendingReads[3].reject({ code: "stale", message: "过期", generation: 9 });
    await waitFor(() => expect(shown.onStale).toHaveBeenCalledWith(9));
  });

  it("同一代次快速收起再打开，旧请求不能抢占新的文件块", async () => {
    const rows = rowsOf(1);
    render(MultiFileDiff, { props: props({ rows }) });
    await waitFor(() => expect(pendingReads).toHaveLength(1));
    await fireEvent.click(screen.getByRole("button", { name: "收起 gen/file-0.ts" }));
    await fireEvent.click(screen.getByRole("button", { name: "展开 gen/file-0.ts" }));
    await waitFor(() => expect(pendingReads).toHaveLength(2));
    pendingReads[1].resolve({ ...diffFor(rows[0].path, false), additions: 88 });
    await screen.findByText("+88");
    pendingReads[0].reject({ code: "git", message: "收起前的旧失败" });
    await tick();
    expect(document.body.textContent).not.toContain("收起前的旧失败");
    expect(screen.getByText("+88")).toBeTruthy();
  });

  it("刷新时旧差异只读，读取失败撤下旧内容，切换同名文件的仓库清除菜单和查找", async () => {
    const rows = rowsOf(1);
    const shown = props({ rows, findable: true });
    const view = render(MultiFileDiff, { props: shown });
    const loaded = diffFor(rows[0].path, false);
    const block = { ...loaded, lines: [{ kind: "hunk" as const, text: "@@ -1 +1 @@", oldNo: null, newNo: null, hunkIndex: 0 }, ...loaded.lines] };
    await waitFor(() => expect(pendingReads).toHaveLength(1));
    pendingReads[0].resolve(block);
    await waitFor(() => expect(document.querySelector(".multi-file .hunk-btn")).toBeTruthy());
    await view.rerender({ opened: opened(5) });
    const button = document.querySelector<HTMLButtonElement>(".multi-file .hunk-btn")!;
    expect(button.disabled).toBe(true);
    await fireEvent.click(button);
    expect(shown.onStageHunk).not.toHaveBeenCalled();
    pendingReads[1].reject({ code: "git", message: "新版本读取失败" });
    await screen.findByText("新版本读取失败");
    expect(document.querySelector(".multi-file .hunk-btn")).toBeNull();
    await view.rerender({ opened: opened(6) });
    await waitFor(() => expect(pendingReads).toHaveLength(3));
    pendingReads[2].resolve({ ...block, generation: 6 });
    await waitFor(() => expect(document.querySelector(".multi-file .hunk-btn")).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "在差异中查找" }));
    await fireEvent.click(screen.getByRole("button", { name: "gen/file-0.ts 的更多操作" }));
    expect(screen.getByRole("menu", { name: "gen/file-0.ts 的操作" })).toBeTruthy();
    await view.rerender({ opened: { ...opened(6), summary: { name: "other", path: "/other" } } });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "差异内查找关键词" })).toBeNull();
    expect(document.querySelector(".multi-file .hunk-btn")).toBeNull();
    await waitFor(() => expect(pendingReads).toHaveLength(4));
    pendingReads[3].resolve({ ...block, staged: true });
    await screen.findByText(/返回的文件或暂存状态不匹配/);
    expect(document.querySelector(".multi-file .hunk-btn")).toBeNull();
  });

  it("同一文件两侧只查当前侧，切换、折叠和收起查找均不残留旧高亮", async () => {
    const base = rowsOf(1)[0];
    const rows: FileRow[] = [base, { ...base, side: "staged" }];
    const view = render(MultiFileDiff, { props: props({ rows, findable: true }) });
    await waitFor(() => expect(pendingReads).toHaveLength(2));
    pendingReads[0].resolve(diffFor(base.path, false, 2));
    pendingReads[1].resolve(diffFor(base.path, true, 8));
    await fireEvent.click(screen.getByRole("button", { name: "在差异中查找" }));
    const input = screen.getByRole("textbox", { name: "差异内查找关键词" });
    await fireEvent.input(input, { target: { value: "line-" } });
    const current = () => document.querySelector(".find-current")?.closest<HTMLElement>(".multi-file")?.dataset.key;
    await waitFor(() => expect(current()).toBe("unstaged:" + base.path));
    expect(document.querySelectorAll(".find-hit")).toHaveLength(2);
    await view.rerender({ focus: { path: base.path, side: "staged" } });
    await waitFor(() => expect(current()).toBe("staged:" + base.path));
    expect(document.querySelectorAll(".find-hit")).toHaveLength(8);
    await fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(input.isConnected).toBe(true);
    await fireEvent.click(screen.getAllByRole("button", { name: "收起 gen/file-0.ts" })[1]);
    expect(document.querySelector(".find-count")?.textContent).toContain("文件已收起");
    expect(document.querySelectorAll(".find-hit")).toHaveLength(0);
    await fireEvent.keyDown(document.querySelector(".multi-stack-scroll")!, { key: "Escape" });
    expect(input.isConnected).toBe(false);
    expect(document.activeElement).toBe(document.querySelector(".multi-stack-scroll"));
  });

  it("块内不滚纵向：按外层视口算虚拟窗口，只渲染可见行", async () => {
    const rows = rowsOf(1);
    const long: DiffResponse = {
      ...diffFor(rows[0].path, false),
      lines: Array.from({ length: 2000 }, (_, index) => ({ kind: "context" as const, text: ` line-${index}`, oldNo: index + 1, newNo: index + 1, hunkIndex: 0 })),
    };
    mocks.loadDiff.mockImplementation(async () => long);
    render(MultiFileDiff, { props: props({ rows }) });
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    expect(document.querySelectorAll("[data-diff-row]").length).toBeLessThan(100);
    const space = document.querySelector<HTMLElement>(".diff.embedded .virtual-space")!;
    expect(space.style.height).toBe(`${2000 * 18}px`);
  });

  it("定位后用户拖滚动条（没有 wheel / pointerdown）也会放开定位，焦点跟着滚动走", async () => {
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string) => diffFor(path, false));
    const shown = props({ rows: rowsOf(3) });
    const view = render(MultiFileDiff, { props: shown });
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    // 程序定位到第 3 个文件：滚动容器由组件自己设置，不算用户滚动。
    await view.rerender({ focus: { path: "gen/file-2.ts", side: "unstaged" } });
    const host = document.querySelector<HTMLElement>(".multi-stack-scroll")!;
    const placed = host.scrollTop;
    await fireEvent.scroll(host);
    expect(shown.onFocus, "自己设的位置不回报焦点").not.toHaveBeenCalled();
    // 拖动滚动条只产生 scroll：位置偏离程序设的值，就按用户滚动处理。
    host.scrollTop = Math.max(0, placed - 300);
    await fireEvent.scroll(host);
    await waitFor(() => expect(shown.onFocus).toHaveBeenCalled());
  });

  it("整列总高度钉在列表的 min-height 上：换渲染窗口的中间态不会让内容变矮（WebKit 钳位导致滚不下去、点目录跳不过去）", async () => {
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string) => diffFor(path, false));
    render(MultiFileDiff, { props: props({ rows: rowsOf(12) }) });
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    const list = document.querySelector<HTMLElement>(".multi-stack-list")!;
    const minHeight = Number.parseFloat(list.style.minHeight);
    const before = Number.parseFloat(list.style.paddingTop) + Number.parseFloat(list.style.paddingBottom);
    // 12 个块（未实测的按估计高度）加 11 个间隔：远大于只渲染窗口里的那几块。
    expect(minHeight).toBeGreaterThan(before);
    expect(minHeight).toBeGreaterThanOrEqual(12 * 40 + 11 * 8);
  });

  it("连续阅读里 J/K 换文件、V 切换已看；输入框里不拦", async () => {
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string) => diffFor(path, false));
    const rows = rowsOf(3);
    const nav = { ...fileNavState(rows, 1, () => {}, "选中文件"), onNext: vi.fn(), onPrev: vi.fn() };
    const onToggleViewed = vi.fn();
    render(MultiFileDiff, { props: props({ rows, nav, focus: { path: rows[1].path, side: rows[1].side }, viewed: new Set<string>(), onToggleViewed }) });
    const host = document.querySelector<HTMLElement>(".multi-stack-scroll")!;
    await fireEvent.keyDown(host, { key: "j" });
    expect(nav.onNext).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(host, { key: "k" });
    expect(nav.onPrev).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(host, { key: "v" });
    expect(onToggleViewed).toHaveBeenCalledWith(rows[1].path);
    await fireEvent.keyDown(host, { key: "j", metaKey: true });
    expect(nav.onNext, "带修饰键不当作单键").toHaveBeenCalledTimes(1);
    // 结尾卡片说明进度并给出下一步。
    expect(document.querySelector(".multi-stack-end")?.textContent).toContain("已看 0/3");
    expect(screen.getByRole("button", { name: /去第一个未看文件/ })).toBeTruthy();
  });

  it("块标题菜单：文件历史、逐行追溯与复制路径；右键标题同样打开", async () => {
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string) => diffFor(path, false));
    const onBlame = vi.fn();
    const onCopyPath = vi.fn();
    const shown = props({ rows: rowsOf(2), onBlame, onCopyPath });
    render(MultiFileDiff, { props: shown });
    await fireEvent.click(screen.getByRole("button", { name: "gen/file-0.ts 的更多操作" }));
    const menu = await screen.findByRole("menu", { name: "gen/file-0.ts 的操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /逐行追溯/ }));
    expect(onBlame).toHaveBeenCalledWith("gen/file-0.ts", null);
    const head = document.querySelector<HTMLElement>('.multi-file[data-path="gen/file-1.ts"] .multi-file-head')!;
    await fireEvent.contextMenu(head, { clientX: 20, clientY: 20 });
    const second = await screen.findByRole("menu", { name: "gen/file-1.ts 的操作" });
    await fireEvent.click(within(second).getByRole("menuitem", { name: "复制" }));
    const copySub = await screen.findByRole("menu", { name: "复制" });
    await fireEvent.click(within(copySub).getByRole("menuitem", { name: "相对路径" }));
    expect(onCopyPath).toHaveBeenCalledWith("gen/file-1.ts");
    await fireEvent.contextMenu(head, { clientX: 20, clientY: 20 });
    await fireEvent.click(within(await screen.findByRole("menu", { name: "gen/file-1.ts 的操作" })).getByRole("menuitem", { name: /查看文件历史/ }));
    expect(shown.onFileHistory).toHaveBeenCalledWith("gen/file-1.ts");
  });

  it("给了 onHunkNav 时上报跨文件的上一处/下一处改动，卸载时清空", async () => {
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string) => diffFor(path, false));
    const onHunkNav = vi.fn();
    const view = render(MultiFileDiff, { props: props({ rows: rowsOf(2), onHunkNav }) });
    await waitFor(() => expect(onHunkNav).toHaveBeenCalled());
    const last = onHunkNav.mock.calls.at(-1)![0];
    expect(last.prevReason).toBe("已经是第一处改动");
    expect(typeof last.jump).toBe("function");
    expect(screen.getByRole("button", { name: "下一处改动" })).toBeTruthy();
    view.unmount();
    expect(onHunkNav).toHaveBeenLastCalledWith(null);
  });

  describe("整列统一横向滚动（R21）", () => {
    let widths: ReturnType<typeof vi.spyOn>[] = [];

    beforeEach(() => {
      mocks.loadDiff.mockImplementation(async (_repo: string, path: string) => diffFor(path, false));
      widths = [
        vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(2400),
        vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800),
      ];
    });

    afterEach(() => widths.forEach((spy) => spy.mockRestore()));

    const blockOf = (index = 0) => document.querySelector<HTMLElement>(`.multi-file[data-path="gen/file-${index}.ts"]`)!;
    const codes = () => [...document.querySelectorAll<HTMLElement>(".multi-file .diff-scroll")];
    const waitBar = () => waitFor(() => {
      const bar = document.querySelector<HTMLElement>(".multi-stack > .stack-hbar");
      expect(bar).toBeTruthy();
      expect(codes().length).toBe(2);
      return bar!;
    });

    it("整列只有一条横条：块内不再各自画横条，拖横条时所有块一起移动", async () => {
      render(MultiFileDiff, { props: props({ rows: rowsOf(2) }) });
      const bar = await waitBar();
      expect(document.querySelector(".diff-hbar")).toBeNull();
      expect(document.querySelectorAll(".stack-hbar")).toHaveLength(1);
      // 横向可滚距离取最长的块：2400 - 800。
      expect(Number.parseInt((bar.firstElementChild as HTMLElement).style.width, 10)).toBeGreaterThanOrEqual(1600);
      expect(document.querySelector(".diff.embedded")?.classList.contains("shared-x")).toBe(true);

      bar.scrollLeft = 640;
      await fireEvent.scroll(bar);
      await waitFor(() => expect(codes().map((code) => code.scrollLeft)).toEqual([640, 640]));
    });

    it("触控板横滑在整列上移动，纵向滚动不被拦截", async () => {
      render(MultiFileDiff, { props: props({ rows: rowsOf(2) }) });
      const bar = await waitBar();
      const stack = document.querySelector<HTMLElement>(".multi-stack-scroll")!;
      const sideways = new WheelEvent("wheel", { deltaX: 300, deltaY: 4, bubbles: true, cancelable: true });
      codes()[1].dispatchEvent(sideways);
      expect(sideways.defaultPrevented).toBe(true);
      await waitFor(() => expect(codes().map((code) => code.scrollLeft)).toEqual([300, 300]));
      expect(bar.scrollLeft).toBe(300);
      const down = new WheelEvent("wheel", { deltaX: 0, deltaY: 120, bubbles: true, cancelable: true });
      stack.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(false);
    });

    it("没有长行时不显示横条", async () => {
      widths[0].mockReturnValue(800);
      render(MultiFileDiff, { props: props({ rows: rowsOf(1) }) });
      await waitFor(() => expect(document.querySelector("[data-diff-row]")).toBeTruthy());
      expect(document.querySelector(".stack-hbar")).toBeNull();
      expect(document.querySelector(".diff-hbar")).toBeNull();
    });

    it("块收起再展开时接着整列的横向位置", async () => {
      render(MultiFileDiff, { props: props({ rows: rowsOf(2) }) });
      const bar = await waitBar();
      bar.scrollLeft = 520;
      await fireEvent.scroll(bar);
      await fireEvent.click(screen.getByRole("button", { name: "收起 gen/file-0.ts" }));
      await waitFor(() => expect(blockOf().querySelector(".diff-scroll")).toBeNull());
      await fireEvent.click(screen.getByRole("button", { name: "展开 gen/file-0.ts" }));
      await waitFor(() => expect(blockOf().querySelector<HTMLElement>(".diff-scroll")?.scrollLeft).toBe(520));
    });
  });

  it("按块暂存带上所在文件块的身份和差异，不是焦点文件的", async () => {
    const rows = rowsOf(2);
    const shown = props({ rows });
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => {
      const loaded = diffFor(path, staged);
      return { ...loaded, lines: [{ kind: "hunk", text: "@@ -1 +1 @@", oldNo: null, newNo: null, hunkIndex: 0 }, ...loaded.lines] };
    });
    render(MultiFileDiff, { props: shown });
    const block = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('.multi-file[data-path="gen/file-1.ts"]');
      expect(element?.querySelector(".hunk-btn")).toBeTruthy();
      return element!;
    });
    await fireEvent.click(block.querySelector(".hunk-btn")!);
    expect(shown.onStageHunk).toHaveBeenCalledWith(
      { path: "gen/file-1.ts", side: "unstaged" },
      expect.objectContaining({ path: "gen/file-1.ts" }),
      expect.objectContaining({ index: 0 }),
    );
  });

  it("文件离开选中集合后，它的迟到响应不再写入", async () => {
    const rows = rowsOf(2);
    const view = render(MultiFileDiff, { props: props({ rows }) });
    await waitFor(() => expect(pendingReads).toHaveLength(2));
    await view.rerender({ rows: rows.slice(0, 1) });
    pendingReads[1].resolve({ ...diffFor("gen/file-1.ts", false), additions: 333 });
    await tick();
    expect(document.body.textContent).not.toContain("+333");
    expect(blockPaths()).toEqual(["gen/file-0.ts"]);
  });

  it("每块可折叠，折叠的块不读取；工具栏批量动作说明排除了冲突文件", async () => {
    render(MultiFileDiff, { props: props({ rows: rowsOf(4), conflictCount: 1 }) });
    await waitFor(() => expect(pendingReads).toHaveLength(3));
    await fireEvent.click(screen.getByRole("button", { name: "收起 gen/file-3.ts" }));
    pendingReads.forEach((read) => read.resolve(diffFor(read.path, false)));
    await tick();
    await tick();
    expect(pendingReads).toHaveLength(3);
    expect(document.querySelector('.multi-file[data-path="gen/file-3.ts"] .multi-file-diff')).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "展开 gen/file-3.ts" }));
    await waitFor(() => expect(pendingReads).toHaveLength(4));
    expect(screen.getByRole("button", { name: "暂存 4 个文件" }).title).toContain("已排除 1 个冲突文件");
  });
});

describe("文件列表的目录分组和行数", () => {
  function listProps(files: FileChange[], query = "") {
    return {
      files,
      selected: null as FileSelection | null,
      query,
      disabled: false,
      onQuery: () => {},
      onSelect: () => {},
      onStage: vi.fn(),
      onUnstage: vi.fn(),
      onStageAll: vi.fn(),
      onUnstageAll: vi.fn(),
    };
  }

  it("默认每一项都是文件；目录分组只展开收起，暂存作用在文件上，搜索能展开到收起的文件", async () => {
    const files = [
      change("notes/todo.log", "none", "none", { untracked: true, unstagedLines: { additions: 3, deletions: 0 } }),
      change("notes/other.log", "none", "none", { untracked: true }),
      change("README.md", "none", "modified", { unstagedLines: { additions: 2, deletions: 1 } }),
      change("blob.bin", "none", "modified", { unstagedLines: { additions: null, deletions: null } }),
    ];
    const props = listProps(files);
    const view = render(FileList, { props });
    const names = () => [...document.querySelectorAll(".file-row .fn")].map((node) => node.textContent);
    expect(names()).toEqual(expect.arrayContaining(["todo.log", "other.log", "README.md", "blob.bin"]));
    expect(names()).not.toContain("notes");
    expect(screen.getByLabelText("新增 3 行，删除 0 行")).toBeTruthy();
    expect(screen.getByLabelText("新增 2 行，删除 1 行")).toBeTruthy();
    // 文件清单行里二进制不占位：大小留给差异工具条。
    expect(screen.queryByText("二进制")).toBeNull();
    expect([...document.querySelectorAll(".file-row")].find((row) => row.textContent?.includes("blob.bin"))?.querySelector(".diff-stats")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "目录" }));
    expect(screen.getByRole("button", { name: "目录" }).getAttribute("aria-pressed")).toBe("true");
    expect(props.onStage).not.toHaveBeenCalled();
    expect(props.onStageAll).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "列表" }));
    expect(props.onStage).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "目录" }));
    const folder = screen.getByRole("button", { name: /^notes/ });
    await fireEvent.click(folder);
    expect(screen.queryByRole("option", { name: /todo\.log/ })).toBeNull();
    await view.rerender({ ...props, query: "todo" });
    expect(await screen.findByRole("option", { name: /todo\.log/ })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "暂存 notes" }));
    expect(props.onStageAll).toHaveBeenCalledWith(["notes/todo.log"]);
  });


  it("改动视图的文件列表不显示任何审阅进度、工具条、行内已看切换与审阅完成/空态", async () => {
    const files = [change("a.ts", "none", "modified"), change("b.ts", "modified", "none")];
    // 文件列表只服务改动视图：审阅进度与工具都在审查工作台的目录里。
    render(FileList, { props: listProps(files) });
    expect(screen.getAllByRole("option").map((row) => row.getAttribute("aria-label"))).toEqual(["a.ts", "b.ts"]);
    expect(document.querySelector(".review-count, .review-ring, .review-bar, .review-toggle, .review-done")).toBeNull();
    expect(screen.queryByRole("button", { name: "审阅工具" })).toBeNull();
    expect(screen.queryByRole("button", { name: /已审阅/ })).toBeNull();
    expect(screen.queryByText("所有文件都已审阅")).toBeNull();
    expect(screen.queryByText("已审阅的文件都隐藏了")).toBeNull();
    expect(screen.queryByRole("status", { name: /已审阅/ })).toBeNull();
  });

  it("分区之间的分隔线只画在后面几个分区上，第一个表头不画", () => {
    const files = [
      change("a.ts", "none", "modified"),
      change("b.ts", "modified", "none"),
      change("c.ts", "unmerged", "unmerged", { unmerged: true }),
    ];
    const view = render(FileList, { props: listProps(files) });
    const heads = () => [...document.querySelectorAll(".file-group")] as HTMLElement[];
    expect(heads().map((head) => head.textContent?.trim().split(/\s/)[0])).toEqual(["冲突", "未暂存的改动", "已暂存"]);
    expect(heads()[0].className, "第一个表头上面就是搜索框").toContain("first");
    expect(heads()[1].className).not.toContain("first");
    expect(heads()[2].className).not.toContain("first");
    // 筛掉第一个分区后，新的第一个表头接手「不画线」，行高与虚拟化不受影响。
    return view.rerender({ ...listProps(files, "a.ts") }).then(() => {
      const filtered = heads();
      expect(filtered.map((head) => head.textContent?.trim().split(/\s/)[0])).toEqual(["未暂存的改动"]);
      expect(filtered[0].className).toContain("first");
    });
  });
});
/* ------------------------------------------------------------------ *
 * 行选暂存（R6）：统一/并排共用同一份行身份，过滤与偏好变化清空选择。
 * ------------------------------------------------------------------ */

/** 一个完整代码块：context、del、add 各就位；只用于行选断言，不经过真实 Git。 */
function pickableDiff(extra: Partial<DiffResponse> = {}): DiffResponse {
  const lines: DiffLine[] = [
    { kind: "hunk", text: "@@ -1,4 +1,4 @@", oldNo: null, newNo: null, hunkIndex: 0 },
    { kind: "context", text: " line 1", oldNo: 1, newNo: 1, hunkIndex: 0 },
    { kind: "del", text: "-old 2", oldNo: 2, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+new 2", oldNo: null, newNo: 2, hunkIndex: 0 },
    { kind: "context", text: " line 3", oldNo: 3, newNo: 3, hunkIndex: 0 },
  ];
  return {
    generation: 4,
    path: "demo.txt",
    staged: false,
    binary: false,
    text: null,
    summary: "新增 1 行，删除 1 行。",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,4 +1,4 @@", complete: true, stageable: true, startLine: 0, lineCount: 5 }],
    lines,
    offset: 0,
    totalLines: lines.length,
    ...extra,
  };
}

describe("行选暂存（R6）", () => {
  beforeEach(() => resetDiffPrefs());

  it("统一视图只交出选中的新增/删除行身份，并支持清除", async () => {
    const onStageLines = vi.fn();
    render(DiffView, {
      props: {
        selection,
        diff: pickableDiff(),
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onStageLines,
      },
    });
    const toggle = screen.getByRole("button", { name: "选择行" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    // 上下文行、块标题没有可选控件：只有新增/删除行能选。
    expect(screen.queryByRole("button", { name: /第 1 行/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /第 3 行/ })).toBeNull();

    const add = screen.getByRole("button", { name: "选择新增第 2 行" });
    const del = screen.getByRole("button", { name: "选择删除第 2 行" });
    // 每个可选控件都是真的 button：Tab 能到，Enter/Space 走原生按钮语义。
    expect(add.tagName).toBe("BUTTON");
    add.focus();
    expect(document.activeElement).toBe(add);
    await fireEvent.click(add);
    expect(add.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-line-count]")?.textContent).toContain("1");
    await fireEvent.click(del);
    expect(document.querySelector("[data-line-count]")?.textContent).toContain("2");

    await fireEvent.click(screen.getByRole("button", { name: "暂存选中行" }));
    expect(onStageLines).toHaveBeenCalledTimes(1);
    expect(onStageLines.mock.calls[0][0]).toEqual([
      { hunkIndex: 0, kind: "add", oldNo: null, newNo: 2 },
      { hunkIndex: 0, kind: "del", oldNo: 2, newNo: null },
    ]);

    await fireEvent.click(screen.getByRole("button", { name: "清除选中的行" }));
    expect(document.querySelector("[data-line-count]")?.textContent).toContain("0");
    expect(screen.getByRole("button", { name: "暂存选中行" }).hasAttribute("disabled")).toBe(true);

    // 全选可选行：一键把所有完整块的新增/删除行都勾上，已全选时禁用并说明原因。
    const selectAll = screen.getByRole("button", { name: "全选可选行" });
    expect(selectAll.hasAttribute("disabled")).toBe(false);
    await fireEvent.click(selectAll);
    expect(document.querySelector("[data-line-count]")?.textContent).toContain("2");
    expect(screen.getByRole("button", { name: "全选可选行" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "全选可选行" }).getAttribute("title")).toContain("已经选中全部可选行");

    // 焦点留在工具栏按钮上时按 Esc，同样退出选行模式并清空已选行。
    toggle.focus();
    await fireEvent.keyDown(toggle, { key: "Escape" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector("[data-line-count]")).toBeNull();
  });

  it("选行模式可直接点击新增或删除行，再次点击取消", async () => {
    render(DiffView, {
      props: {
        selection,
        diff: pickableDiff(),
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onStageLines: () => {},
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "选择行" }));
    const row = document.querySelector<HTMLElement>(".diff-line.add")!;
    expect(row.classList.contains("pickable")).toBe(true);
    await fireEvent.click(row);
    expect(row.classList.contains("picked")).toBe(true);
    expect(document.querySelector("[data-line-count]")?.textContent).toContain("1");
    await fireEvent.click(row);
    expect(row.classList.contains("picked")).toBe(false);
    expect(document.querySelector("[data-line-count]")?.textContent).toContain("0");
  });

  it("并排视图左右两侧用的是同一份行身份", async () => {
    const onStageLines = vi.fn();
    render(DiffView, {
      props: {
        selection,
        diff: pickableDiff(),
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onStageLines,
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "并排" }));
    await fireEvent.click(screen.getByRole("button", { name: "选择行" }));
    expect(document.querySelectorAll(".side-row").length).toBeGreaterThan(0);
    await fireEvent.click(screen.getByRole("button", { name: "选择删除第 2 行" }));
    await fireEvent.click(screen.getByRole("button", { name: "暂存选中行" }));
    expect(onStageLines.mock.calls[0][0]).toEqual([{ hunkIndex: 0, kind: "del", oldNo: 2, newNo: null }]);
  });

  it("并排视图可直接点击左右两侧的代码行", async () => {
    render(DiffView, {
      props: {
        selection,
        diff: pickableDiff(),
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onStageLines: () => {},
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "并排" }));
    await fireEvent.click(screen.getByRole("button", { name: "选择行" }));
    await fireEvent.click(document.querySelector<HTMLElement>(".side-cell.del")!);
    await fireEvent.click(document.querySelector<HTMLElement>(".side-cell.add")!);
    expect(document.querySelectorAll(".side-cell.picked")).toHaveLength(2);
    expect(document.querySelector("[data-line-count]")?.textContent).toContain("2");
  });

  it("不能逐行写入的位置给出禁用原因，历史只读视图没有入口", async () => {
    const base = {
      selection,
      error: null,
      loading: false,
      disabled: false,
      onStageHunk: () => {},
      onLoadMore: () => {},
      onStageLines: () => {},
    };
    const view = render(DiffView, { props: { ...base, diff: pickableDiff(), fullFile: true } });
    const toggle = () => screen.getByRole("button", { name: "选择行" }) as HTMLButtonElement;
    expect(toggle().disabled).toBe(true);
    expect(toggle().title).toContain("完整文件");

    await view.rerender({ ...base, diff: pickableDiff({ binary: true }), fullFile: false });
    expect(toggle().title).toContain("二进制");

    await view.rerender({ ...base, diff: pickableDiff({ truncated: true, complete: false }), fullFile: false });
    expect(toggle().title).toContain("截断");

    const whole: DiffLine[] = [
      { kind: "meta", text: "new file mode 100644", oldNo: null, newNo: null, hunkIndex: null },
      { kind: "hunk", text: "@@ -0,0 +1,1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+only", oldNo: null, newNo: 1, hunkIndex: 0 },
    ];
    await view.rerender({ ...base, diff: pickableDiff({ lines: whole }), fullFile: false });
    expect(toggle().title).toContain("文件本身");

    await view.rerender({ ...base, diff: pickableDiff(), fullFile: false, readOnly: true });
    expect(screen.queryByRole("button", { name: "选择行" })).toBeNull();
  });

  it("空白过滤打开时清空行选，隐藏的块不会被写进暂存", async () => {
    render(DiffView, {
      props: {
        selection,
        diff: pickableDiff(),
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
        onStageLines: () => {},
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "选择行" }));
    await fireEvent.click(screen.getByRole("button", { name: "选择新增第 2 行" }));
    expect(document.querySelector("[data-line-count]")?.textContent).toContain("1");

    await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /^比对规则/ }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /忽略纯空白改动/ }));
    await tick();
    // 可见行集合变了：选择与选行模式一起失效，看不见的行不会被写入。
    expect(document.querySelector("[data-line-count]")).toBeNull();
    expect(screen.getByRole("button", { name: "选择行" }).getAttribute("aria-pressed")).toBe("false");
  });
});
describe("改动视图的按行暂存（R6）", () => {
  it("选行后只把选中的行身份交给后端，并采用返回的快照", async () => {
    mocks.stageLines.mockResolvedValue({ ...snapshot, generation: 5 });
    renderApp();
    await openRepo();
    const toggle = await screen.findByRole("button", { name: "选择行" });
    expect(toggle.hasAttribute("disabled")).toBe(false);
    await fireEvent.click(toggle);
    const picks = [...document.querySelectorAll<HTMLButtonElement>("[data-line-pick]")];
    expect(picks.length).toBeGreaterThan(0);
    await fireEvent.click(picks[0]);
    await fireEvent.click(screen.getByRole("button", { name: "暂存选中行" }));
    await waitFor(() => expect(mocks.stageLines).toHaveBeenCalledTimes(1));
    const [repo, relative, staged, lines, snap, , requestId, original] = mocks.stageLines.mock.calls[0];
    expect(repo).toBe(repoPath);
    expect(relative).toBe("src/App.svelte");
    expect(staged).toBe(false);
    expect(snap).toBe("snap");
    expect(original).toBeNull();
    expect(requestId).toBeGreaterThan(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ hunkIndex: 0 });
    // 文件级与块级入口都还在：行级只是多一条路。
    expect(document.querySelector(".hunk-btn")).toBeTruthy();
  });

  it("行选失败只说明原因：草稿保留，暂存区不动", async () => {
    mocks.stageLines.mockRejectedValue({
      code: "stale_patch",
      message: "差异已变化，未应用过期的行。",
      generation: 5,
    });
    renderApp();
    await openRepo();
    const composer = () => document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
    await fireEvent.input(composer(), { target: { value: "保留的说明" } });
    await fireEvent.click(await screen.findByRole("button", { name: "选择行" }));
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-line-pick]")!);
    await fireEvent.click(screen.getByRole("button", { name: "暂存选中行" }));
    expect((await screen.findAllByText(/差异已变化/)).length).toBeGreaterThan(0);
    expect(composer().value).toBe("保留的说明");
    expect(mocks.stageFiles).not.toHaveBeenCalled();
    expect(mocks.unstageFiles).not.toHaveBeenCalled();
  });

  it("写入进行中时暂存选中行按钮禁用，返回后按新快照刷新", async () => {
    const pending: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    mocks.stageLines.mockImplementation(
      () =>
        new Promise<unknown>((done) => {
          pending.resolve = done;
        }),
    );
    renderApp();
    await openRepo();
    await fireEvent.click(await screen.findByRole("button", { name: "选择行" }));
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-line-pick]")!);
    await fireEvent.click(screen.getByRole("button", { name: "暂存选中行" }));
    await waitFor(() => expect(mocks.stageLines).toHaveBeenCalledTimes(1));
    await tick();
    const commitButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "暂存选中行" });
    // 写入没有回来之前，按钮必须是禁用的，不能重复提交同一次选择。
    expect(commitButton().disabled).toBe(true);
    pending.resolve?.({ ...snapshot, generation: 6 });
    // 写入回来后解除忙碌，可以继续调整选择。
    await waitFor(() => expect(commitButton().disabled).toBe(false));
  });
});

/* ------------------------------------------------------------------ *
 * R2：差异工具条随面板宽度有序收敛。
 * happy-dom 没有布局，这里用 clientWidth 夹具决定落在哪一档；真实浏览器里由
 * ResizeObserver 读同一份宽度，并对估算阈值兜底。
 * ------------------------------------------------------------------ */
describe("差异工具条随面板宽度收敛（R2）", () => {
  const nav = () => ({
    index: 1,
    total: 3,
    prevReason: null as string | null,
    nextReason: null as string | null,
    onPrev: () => {},
    onNext: () => {},
  });
  const baseProps = () => ({
    selection,
    diff,
    error: null,
    loading: false,
    disabled: false,
    onStageHunk: () => {},
    onLoadMore: () => {},
    fileNav: nav(),
    onFileHistory: () => {},
    onFullFile: () => {},
  });

  /** 只让 .diff-toolbar 有宽度，其它元素保持 happy-dom 的 0，避免影响差异本身的布局判断。 */
  function stubToolbarWidth(initial: number) {
    let width = initial;
    const spy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("diff-toolbar") ? width : 0;
    });
    return {
      set(next: number) {
        width = next;
      },
      restore() {
        spy.mockRestore();
      },
    };
  }

  function stubObservers() {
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
    return {
      flush() {
        for (const callback of [...callbacks]) callback([], {} as ResizeObserver);
      },
      restore() {
        vi.unstubAllGlobals();
      },
    };
  }

  it("低频工具任何宽度都在溢出菜单；900 宽布局仍直接可见，560 再收布局", async () => {
    resetDiffPrefs();
    const width = stubToolbarWidth(1200);
    try {
      render(DiffView, { props: baseProps() });
      await tick();
      // 宽窗口主行也只留核心动作与布局切换：语言、显示偏好、历史与完整文件始终在溢出里。
      expect(screen.queryByRole("button", { name: "显示空白字符" })).toBeNull();
      expect(screen.queryByRole("button", { name: "此文件历史" })).toBeNull();
      expect(screen.getByRole("button", { name: /更多差异工具/ })).toBeTruthy();
      expect((document.querySelector(".diff-toolbar") as HTMLElement).children).toHaveLength(3);

      cleanup();
      width.set(900);
      render(DiffView, { props: baseProps() });
      await tick();
      expect(screen.queryByRole("button", { name: "显示空白字符" })).toBeNull();
      expect(screen.getByRole("group", { name: "差异布局" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "此文件历史" })).toBeNull();
      expect(screen.getByRole("button", { name: /更多差异工具/ })).toBeTruthy();

      cleanup();
      width.set(560);
      render(DiffView, { props: baseProps() });
      await tick();
      // 最小窗口：只留文件/改动块导航、当前路径与溢出入口；长路径靠完整提示辨认。
      expect(screen.queryByRole("group", { name: "差异布局" })).toBeNull();
      expect(screen.queryByRole("button", { name: "显示空白字符" })).toBeNull();
      expect(screen.getByRole("button", { name: "上一个文件" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "上一处改动" })).toBeTruthy();
      expect(document.querySelector(".diff-path")?.getAttribute("title")).toBe("demo.txt（未暂存）");
      await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
      const dialog = screen.getByRole("dialog", { name: "差异工具" });
      expect(within(dialog).getByRole("option", { name: /显示空白字符/ })).toBeTruthy();
      expect(within(dialog).getByRole("option", { name: /此文件历史/ })).toBeTruthy();
      expect(dialog.querySelector(".diff-tool-language .lang-chip")).toBeTruthy();
    } finally {
      width.restore();
    }
  });

  it("溢出条目的生效状态、执行结果与键盘焦点和直接入口一致", async () => {
    resetDiffPrefs();
    const width = stubToolbarWidth(560);
    try {
      render(DiffView, { props: baseProps() });
      await tick();
      const trigger = () => screen.getByRole("button", { name: /更多差异工具/ });
      expect(trigger().getAttribute("aria-label")).toBe("更多差异工具");

      await fireEvent.click(trigger());
      const dialog = screen.getByRole("dialog", { name: "差异工具" });
      const search = within(dialog).getByRole("combobox", { name: "搜索差异工具" });
      expect(document.activeElement).toBe(search);
      expect(search.getAttribute("aria-activedescendant")).toMatch(/-0$/);
      await fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(search.getAttribute("aria-activedescendant")).toMatch(/-1$/);
      const closed = within(dialog).getByRole("option", { name: /显示空白字符/ });
      expect(closed.getAttribute("aria-selected")).toBe("false");
      expect(closed.textContent).not.toContain("已开启");
      await fireEvent.click(closed);

      expect(screen.queryByRole("dialog", { name: "差异工具" })).toBeNull();
      expect(JSON.parse(localStorage.getItem("twiglane.diffPrefs") ?? "{}").showWhitespace).toBe(true);
      expect(document.activeElement).toBe(trigger());
      expect(trigger().getAttribute("aria-label")).toContain("1 项已开启");

      await fireEvent.click(trigger());
      const open = within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /显示空白字符/ });
      expect(open.getAttribute("aria-selected")).toBe("true");
      expect(open.textContent).toContain("已开启");
      await fireEvent.keyDown(screen.getByRole("dialog", { name: "差异工具" }), { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "差异工具" })).toBeNull();
      expect(document.activeElement).toBe(trigger());
    } finally {
      width.restore();
    }
  });

  it("溢出入口可搜索，回车执行同一动作并交回焦点", async () => {
    const onFullFile = vi.fn();
    const width = stubToolbarWidth(560);
    try {
      render(DiffView, { props: { ...baseProps(), onFullFile } });
      await tick();
      const trigger = screen.getByRole("button", { name: /更多差异工具/ });
      await fireEvent.click(trigger);
      const dialog = screen.getByRole("dialog", { name: "差异工具" });
      const search = within(dialog).getByRole("combobox", { name: "搜索差异工具" });
      await fireEvent.input(search, { target: { value: "完整文件" } });
      await tick();
      expect(within(dialog).getAllByRole("option")).toHaveLength(1);
      await fireEvent.keyDown(search, { key: "Enter" });
      expect(onFullFile).toHaveBeenCalledWith(true);
      expect(screen.queryByRole("dialog", { name: "差异工具" })).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      width.restore();
    }
  });

  it("窄工具条把「清除」收进溢出，未选中时说明原因，选中后显示行数", async () => {
    const width = stubToolbarWidth(560);
    try {
      render(DiffView, { props: { ...baseProps(), onStageLines: () => {} } });
      await tick();
      await fireEvent.click(screen.getByRole("button", { name: "选择行" }));
      // 写入入口留在原位，只有「清除」进了溢出。
      expect(screen.queryByRole("button", { name: "清除选中的行" })).toBeNull();
      expect(screen.getByRole("button", { name: "暂存选中行" }).hasAttribute("disabled")).toBe(true);

      const trigger = screen.getByRole("button", { name: /更多差异工具/ });
      await fireEvent.click(trigger);
      const dialog = () => screen.getByRole("dialog", { name: "差异工具" });
      let clear = within(dialog()).getByRole("option", { name: /清除选中的行/ });
      expect(clear.getAttribute("aria-disabled")).toBe("true");
      expect(clear.textContent).toContain("还没有选中任何行");
      // 禁用条目不执行，也不把弹层关掉让用户以为已经清空。
      await fireEvent.click(clear);
      expect(dialog()).toBeTruthy();
      await fireEvent.keyDown(dialog(), { key: "Escape" });

      await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-line-pick]")!);
      expect(document.querySelector("[data-line-count]")?.textContent).toBe("1 行");
      await fireEvent.click(trigger);
      clear = within(dialog()).getByRole("option", { name: /清除选中的行/ });
      expect(clear.getAttribute("aria-disabled")).toBeNull();
      expect(clear.textContent).toContain("已选 1 行");
      await fireEvent.click(clear);
      expect(document.querySelector("[data-line-count]")?.textContent).toBe("0 行");
    } finally {
      width.restore();
    }
  });

  it("文件身份只留有信息量的部分：不画装饰图标，未暂存不再标出，已暂存仍提醒", async () => {
    const width = stubToolbarWidth(1200);
    try {
      render(DiffView, { props: baseProps() });
      await tick();
      const file = document.querySelector(".diff-toolbar .diff-file") as HTMLElement;
      expect(file.querySelector(":scope > .icon"), "文件名前不再放一个没有含义的文件图标").toBeNull();
      expect(file.querySelector(".diff-side")).toBeNull();
      expect(file.textContent).not.toContain("未暂存");
      // 侧别仍在路径提示里可读。
      expect(file.querySelector(".diff-path")?.getAttribute("title")).toBe("demo.txt（未暂存）");

      cleanup();
      render(DiffView, {
        props: { ...baseProps(), selection: { path: "demo.txt", side: "staged" as const }, diff: { ...diff, staged: true } },
      });
      await tick();
      expect(document.querySelector(".diff-toolbar .diff-side.staged")?.textContent).toBe("已暂存");
    } finally {
      width.restore();
    }
  });

  it("文件名被挤到截断时继续收缩工具，而不是让文件名消失", async () => {
    resetDiffPrefs();
    const width = stubToolbarWidth(1200);
    const observers = stubObservers();
    // happy-dom 没有排版：文字自然宽度 120，实际只分到 40，即文件名被省略。
    const rangeRect = vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({ width: 120 } as DOMRect);
    const original = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.matches(".diff-path strong")) return { width: 40 } as DOMRect;
      return original.call(this);
    });
    try {
      render(DiffView, { props: baseProps() });
      await tick();
      await tick();
      await tick();
      // 宽度本该是完整档，但文件名放不下：布局与显示偏好都收进溢出。
      await waitFor(() => expect(screen.queryByRole("group", { name: "差异布局" })).toBeNull());
      expect(screen.queryByRole("button", { name: "显示空白字符" })).toBeNull();
      expect(screen.getByRole("button", { name: /更多差异工具/ })).toBeTruthy();

      // 文件名放得下之后，宽度变化会从完整档重新量；布局回到直接可见，
      // 显示偏好作为低频工具仍在溢出菜单里，不回主行。
      rangeRect.mockReturnValue({ width: 40 } as DOMRect);
      width.set(1260);
      observers.flush();
      await tick();
      await waitFor(() => expect(screen.getByRole("group", { name: "差异布局" })).toBeTruthy());
      expect(screen.queryByRole("button", { name: "显示空白字符" })).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
      expect(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /显示空白字符/ })).toBeTruthy();
    } finally {
      rect.mockRestore();
      rangeRect.mockRestore();
      observers.restore();
      width.restore();
    }
  });

  it("窗口缩放只改显示档位，显示偏好与差异布局不被重置", async () => {
    resetDiffPrefs();
    const width = stubToolbarWidth(560);
    const observers = stubObservers();
    try {
      render(DiffView, { props: baseProps() });
      await tick();
      const trigger = () => screen.getByRole("button", { name: /更多差异工具/ });
      await fireEvent.click(trigger());
      await fireEvent.click(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /并排视图/ }));
      await fireEvent.click(trigger());
      await fireEvent.click(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /显示空白字符/ }));

      width.set(900);
      observers.flush();
      await tick();
      expect(screen.getByRole("button", { name: "并排" }).getAttribute("aria-pressed")).toBe("true");
      // 900 属于中间档：布局回到直接可见；显示偏好与文件工具仍在溢出里，
      // 溢出入口不画圆点，只在可访问名里说明有开关在生效。
      expect(screen.queryByRole("button", { name: "显示空白字符" })).toBeNull();
      expect(trigger().getAttribute("data-active")).toBeNull();
      expect(trigger().getAttribute("aria-label")).toContain("1 项已开启");
      expect(screen.queryByRole("button", { name: "此文件历史" })).toBeNull();

      width.set(560);
      observers.flush();
      await tick();
      expect(screen.queryByRole("button", { name: "显示空白字符" })).toBeNull();
      await fireEvent.click(trigger());
      const dialog = screen.getByRole("dialog", { name: "差异工具" });
      // 收进溢出后仍读到同一份偏好，缩放没有把用户选择重置回默认。
      expect(within(dialog).getByRole("option", { name: /并排视图/ }).getAttribute("aria-selected")).toBe("true");
      expect(within(dialog).getByRole("option", { name: /显示空白字符/ }).getAttribute("aria-selected")).toBe("true");
    } finally {
      observers.restore();
      width.restore();
    }
  });
});

/* ------------------------------------------------------------------ *
 * R5：差异里的 Markdown 阅读入口。
 * 入口只在差异真的带 `document` 来源时出现，交给阅读窗口的是这一侧的真实版本；
 * 「阅读文档」是主行的上下文动作，只在最窄一档从溢出入口进。
 * ------------------------------------------------------------------ */
describe("差异里的文档阅读入口（R5）", () => {
  const selection = { path: "docs/readme.md", side: "unstaged" as const };
  const documentSides = {
    repository: repoPath,
    old: { revision: "index", path: "docs/readme.md" },
    new: { revision: "worktree", path: "docs/readme.md" },
  };

  function markdownDiff(extra: Partial<DiffResponse> = {}): DiffResponse {
    return { ...diffFor("docs/readme.md", false), document: documentSides, ...extra };
  }

  function widthStub(initial: number) {
    let width = initial;
    const spy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("diff-toolbar") ? width : 0;
    });
    return {
      set(next: number) {
        width = next;
      },
      restore() {
        spy.mockRestore();
      },
    };
  }

  function viewProps(overrides: Record<string, unknown> = {}) {
    return {
      selection,
      diff: markdownDiff(),
      error: null,
      loading: false,
      disabled: false,
      onStageHunk: () => {},
      onLoadMore: () => {},
      ...overrides,
    };
  }

  it("Markdown 差异给出版本明确的阅读入口，普通文本差异不出现", async () => {
    const onReadDocument = vi.fn();
    const view = render(DiffView, { props: viewProps({ onReadDocument }) });
    const button = await screen.findByRole("button", { name: "阅读文档" });
    expect(button.getAttribute("title")).toContain("改动后");
    await fireEvent.click(button);
    expect(onReadDocument).toHaveBeenCalledTimes(1);
    expect(onReadDocument.mock.calls[0][0]).toEqual(documentSides);
    expect(onReadDocument.mock.calls[0][1]).toBe("new");
    expect(onReadDocument.mock.calls[0][2]).toBe(button);

    // 同一个组件换成没有文档来源的差异：入口整体消失，不留一个点了没反应的按钮。
    await view.rerender(viewProps({ onReadDocument, diff: { ...diffFor("docs/readme.md", false), document: undefined } }));
    expect(screen.queryByRole("button", { name: "阅读文档" })).toBeNull();

    // 删除侧只剩改动前：默认落在真实存在的那一侧，不伪造改动后正文。
    await view.rerender(viewProps({ onReadDocument, diff: markdownDiff({ document: { ...documentSides, new: null } }) }));
    const onlyOld = await screen.findByRole("button", { name: "阅读文档" });
    expect(onlyOld.getAttribute("title")).toContain("改动前");
    await fireEvent.click(onlyOld);
    expect(onReadDocument.mock.calls.at(-1)?.[1]).toBe("old");
  });

  it("窄工具条把入口收进溢出，仍然带着真实来源与触发控件", async () => {
    const width = widthStub(560);
    try {
      const onReadDocument = vi.fn();
      render(DiffView, { props: viewProps({ onReadDocument }) });
      await tick();
      expect(screen.queryByRole("button", { name: "阅读文档" })).toBeNull();
      const trigger = screen.getByRole("button", { name: /更多差异工具/ });
      await fireEvent.click(trigger);
      const item = within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /阅读文档/ });
      expect(item.textContent).toContain("改动前 / 改动后两个版本");
      await fireEvent.click(item);
      expect(onReadDocument).toHaveBeenCalledTimes(1);
      expect(onReadDocument.mock.calls[0][0]).toEqual(documentSides);
      // 关闭阅读窗口后焦点回到仍然存在的溢出触发按钮，而不是已经卸掉的菜单项。
      expect(onReadDocument.mock.calls[0][2]).toBe(trigger);
    } finally {
      width.restore();
    }
  });

  it("堆叠多文件在块标题给阅读入口，非 Markdown 块不出现", async () => {
    const rows = [
      { ...change("docs/readme.md", "none", "modified"), side: "unstaged" as const },
      { ...change("gen/plain.ts", "none", "modified"), side: "unstaged" as const },
    ];
    const openOnce = {
      summary: { name: "demo", path: repoPath },
      generation: 4,
      snapshot: { ...snapshot, generation: 4, files: rows },
      draft: "",
      watchDegraded: false,
    } as OpenedRepository;
    mocks.loadDiff.mockImplementation(async (_repo: string, path: string) =>
      path === "docs/readme.md" ? { ...diffFor(path, false), document: documentSides } : diffFor(path, false),
    );
    const onReadDocument = vi.fn();
    render(MultiFileDiff, {
      props: {
        opened: openOnce,
        rows,
        focus: { path: rows[0].path, side: rows[0].side },
        nav: fileNavState(rows, 0, () => {}, "选中文件"),
        disabled: false,
        fullFile: false,
        fullContext: 1_000_000,
        stageCount: 2,
        unstageCount: 0,
        discardCount: 2,
        conflictCount: 0,
        nextId: () => 1,
        onFocus: vi.fn(),
        onStale: vi.fn(),
        onStageHunk: vi.fn(),
        onFullFile: vi.fn(),
        onFileHistory: vi.fn(),
        onReadDocument,
        onStage: vi.fn(),
        onUnstage: vi.fn(),
        onDiscard: vi.fn(),
        onClear: vi.fn(),
      },
    });
    const entry = await screen.findByRole("button", { name: "阅读 docs/readme.md 的文档" });
    expect(screen.queryByRole("button", { name: "阅读 gen/plain.ts 的文档" })).toBeNull();
    await fireEvent.click(entry);
    expect(onReadDocument).toHaveBeenCalledWith(documentSides, "new", entry);
  });
});
/* ------------------------------------------------------------------ *
 * T3：任务与改动共用的连续审阅队列。
 * 队列语义是纯函数，这里盯去重、只走未审阅、队尾不循环与三类原因文案。
 * ------------------------------------------------------------------ */
describe("连续审阅队列（R2）", () => {
  const rows: FileRow[] = [
    { ...change("a.ts", "none", "modified"), side: "unstaged" },
    { ...change("b.ts", "modified", "modified"), side: "unstaged" },
    { ...change("b.ts", "modified", "modified"), side: "staged" },
    { ...change("c.ts", "modified", "none"), side: "staged" },
  ];

  it("同一路径在两侧只算一个文件，队列按给定顺序", () => {
    const nav = reviewQueue(rows, new Set<string>(), null, () => {});
    expect(nav.total).toBe(3);
    expect(nav.remaining).toBe(3);
    expect(nav.index).toBe(-1);
    expect(nav.nextReason).toBeNull();
    // 当前不在队列里：上一个从队尾开始，下一个从队首开始。
    const go = vi.fn();
    const fromNone = reviewQueue(rows, new Set<string>(), null, go);
    fromNone.onPrev();
    expect(go).toHaveBeenLastCalledWith(expect.objectContaining({ path: "c.ts" }));
    fromNone.onNext();
    expect(go).toHaveBeenLastCalledWith(expect.objectContaining({ path: "a.ts" }));
  });

  it("只访问未审阅文件，到队尾不回到开头", () => {
    const reviewed = new Set(["a.ts"]);
    const go = vi.fn();
    const middle = reviewQueue(rows, reviewed, { path: "b.ts", side: "unstaged" }, go);
    expect(middle.remaining).toBe(2);
    expect(middle.index).toBe(0);
    expect(middle.prevReason).toBe(FIRST_UNREVIEWED);
    expect(middle.nextReason).toBeNull();
    middle.onNext();
    expect(go).toHaveBeenLastCalledWith(expect.objectContaining({ path: "c.ts" }));

    const tail = reviewQueue(rows, reviewed, { path: "c.ts", side: "staged" }, go);
    expect(tail.nextReason).toBe(NO_MORE_UNREVIEWED);
    expect(tail.prevReason).toBeNull();
    expect(tail.index).toBe(1);
    // 队尾不循环：下一个没有目标，回调不会被调用。
    go.mockClear();
    tail.onNext();
    expect(go).not.toHaveBeenCalled();
    tail.onPrev();
    expect(go).toHaveBeenLastCalledWith(expect.objectContaining({ path: "b.ts" }));
  });

  it("三类情况各自给出明确原因", () => {
    const empty = reviewQueue([], new Set<string>(), null, () => {});
    expect(empty.prevReason).toBe(NO_REVIEW_FILES);
    expect(empty.nextReason).toBe(NO_REVIEW_FILES);

    const done = reviewQueue(rows, new Set(["a.ts", "b.ts", "c.ts"]), { path: "a.ts", side: "unstaged" }, () => {});
    expect(done.remaining).toBe(0);
    expect(done.reviewed).toBe(3);
    expect(done.prevReason).toBe(ALL_REVIEWED);
    expect(done.nextReason).toBe(ALL_REVIEWED);
  });
});

describe("差异逐行选择交互：Shift 连选与 Esc 退出", () => {
  beforeEach(() => resetDiffPrefs());

  it("Shift+点击按区间连选或批量取消可选行，按 Esc 退出选行模式并清空选择", async () => {
    const onStageLines = vi.fn();
    const lines: DiffLine[] = [
      { kind: "hunk", text: "@@ -1,5 +1,6 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "context", text: " head", oldNo: 1, newNo: 1, hunkIndex: 0 },
      { kind: "del", text: "-old1", oldNo: 2, newNo: null, hunkIndex: 0 },
      { kind: "del", text: "-old2", oldNo: 3, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+new1", oldNo: null, newNo: 2, hunkIndex: 0 },
      { kind: "add", text: "+new2", oldNo: null, newNo: 3, hunkIndex: 0 },
      { kind: "add", text: "+new3", oldNo: null, newNo: 4, hunkIndex: 0 },
      { kind: "context", text: " tail", oldNo: 4, newNo: 5, hunkIndex: 0 },
    ];
    const diff = pickableDiff({
      path: "src/range.ts",
      lines,
      totalLines: lines.length,
      hunks: [{ index: 0, header: "@@ -1,5 +1,6 @@", complete: true, stageable: true, startLine: 0, lineCount: lines.length }],
    });
    render(DiffView, {
      props: {
        selection: { path: "src/range.ts", side: "unstaged" },
        diff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onStageLines,
        onLoadMore: () => {},
      },
    });

    await fireEvent.click(screen.getByRole("button", { name: "选择行" }));
    const picks = () => [...document.querySelectorAll<HTMLButtonElement>("[data-line-pick]")];
    expect(picks()).toHaveLength(5);

    // 先点第 1 个可选行（old1），再 Shift+点第 4 个可选行（new2）：中间行一并选入。
    await fireEvent.click(picks()[0]);
    expect(document.querySelector("[data-line-count]")?.textContent).toBe("1 行");
    await fireEvent.click(picks()[3], { shiftKey: true });
    expect(document.querySelector("[data-line-count]")?.textContent).toBe("4 行");

    // 单点取消第 2 个可选行（old2），再 Shift+点第 4 个可选行：这一段批量取消，只剩第 1 行。
    await fireEvent.click(picks()[1]);
    expect(document.querySelector("[data-line-count]")?.textContent).toBe("3 行");
    await fireEvent.click(picks()[3], { shiftKey: true });
    expect(document.querySelector("[data-line-count]")?.textContent).toBe("1 行");

    await fireEvent.click(screen.getByRole("button", { name: "暂存选中行" }));
    expect(onStageLines).toHaveBeenCalledWith([
      expect.objectContaining({ kind: "del", oldNo: 2, newNo: null }),
    ]);

    // 聚焦差异滚动容器后按 Esc 直接退出选行模式并清掉已选状态。
    const scroller = screen.getByRole("textbox", { name: "差异文本" });
    await fireEvent.keyDown(scroller, { key: "Escape" });
    expect(screen.getByRole("button", { name: "选择行" }).getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector("[data-line-count]")).toBeNull();
  });

  it("点击可操作行的行号列直接进入选行模式并支持 Shift 连选，且支持按块/按行放弃确认与防过期", async () => {
    const onStageHunk = vi.fn();
    const onStageLines = vi.fn();
    const onDiscardHunk = vi.fn().mockResolvedValue(undefined);
    const onDiscardLines = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn();
    const onExpandContext = vi.fn().mockResolvedValue({
      generation: 1,
      path: "src/range.ts",
      staged: false,
      startLine: 1,
      totalLines: 30,
      lines: ["ctx-1", "ctx-2", "ctx-3"],
    });
    const lines: DiffLine[] = [
      { kind: "hunk", text: "@@ -4,4 +4,5 @@ fn demo", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "context", text: " head", oldNo: 4, newNo: 4, hunkIndex: 0 },
      { kind: "del", text: "-old1", oldNo: 5, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+new1", oldNo: null, newNo: 5, hunkIndex: 0 },
      { kind: "add", text: "+new2", oldNo: null, newNo: 6, hunkIndex: 0 },
      { kind: "context", text: " tail", oldNo: 6, newNo: 7, hunkIndex: 0 },
    ];
    const baseDiff = pickableDiff({
      path: "src/range.ts",
      snapshot: "snap-v1",
      lines,
      totalLines: lines.length,
      hunks: [{ index: 0, header: "@@ -4,4 +4,5 @@ fn demo", complete: true, stageable: true, startLine: 0, lineCount: lines.length }],
    });
    const view = render(DiffView, {
      props: {
        selection: { path: "src/range.ts", side: "unstaged" },
        diff: baseDiff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk,
        onStageLines,
        onDiscardHunk,
        onDiscardLines,
        onExpandContext,
        onRetry,
        onLoadMore: () => {},
      },
    });

    // 1. 按段展开上方折叠上下文，不禁用按块暂存。
    await fireEvent.click(screen.getByRole("button", { name: /展开上方 3 行/ }));
    expect(onExpandContext).toHaveBeenCalledWith(1, 3);
    await waitFor(() => expect(document.body.textContent).toContain("ctx-1"));
    const stageHunkBtn = screen.getByRole("button", { name: "暂存此块" });
    expect((stageHunkBtn as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(stageHunkBtn);
    expect(onStageHunk).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));

    // 2. 未开启选行模式时直接点击删除行号列自动进入选行，再 Shift+点击新增行号列连选。
    const lnNodes = [...document.querySelectorAll<HTMLElement>(".diff-line .ln.ln-pickable")];
    expect(lnNodes.length).toBeGreaterThanOrEqual(4);
    await fireEvent.click(lnNodes[0]);
    expect(screen.getByRole("button", { name: "选择行" }).getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-line-count]")?.textContent).toBe("1 行");
    await fireEvent.click(lnNodes[lnNodes.length - 1], { shiftKey: true });
    expect(document.querySelector("[data-line-count]")?.textContent).toBe("3 行");

    // 3. 按行放弃经 ConfirmDialog 确认：取消零写入，确认才触发回调。
    await fireEvent.click(screen.getByRole("button", { name: "放弃选中行" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("src/range.ts");
    expect(dialog.textContent).toContain("3 行");
    await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(onDiscardLines).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole("button", { name: "放弃选中行" }));
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "放弃选中行" }));
    await waitFor(() => expect(onDiscardLines).toHaveBeenCalledTimes(1));

    // 4. 按块放弃时若快照过期，拒绝写入并触发刷新。
    await fireEvent.click(screen.getByRole("button", { name: "放弃此块" }));
    const hunkDialog = screen.getByRole("dialog");
    await view.rerender({
      selection: { path: "src/range.ts", side: "unstaged" },
      diff: { ...baseDiff, snapshot: "snap-v2" },
      error: null,
      loading: false,
      disabled: false,
      onStageHunk,
      onStageLines,
      onDiscardHunk,
      onDiscardLines,
      onExpandContext,
      onRetry,
      onLoadMore: () => {},
    });
    await fireEvent.click(within(hunkDialog).getByRole("button", { name: "放弃此块" }));
    expect(onDiscardHunk).not.toHaveBeenCalled();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(hunkDialog.textContent).toContain("差异快照已过期");
  });

  it("右键菜单提供「放弃选中行」并复用确认框，未选行或受阻时给出明确中文原因", async () => {
    const onDiscardLines = vi.fn().mockResolvedValue(undefined);
    const lines: DiffLine[] = [
      { kind: "hunk", text: "@@ -1,2 +1,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "context", text: " a", oldNo: 1, newNo: 1, hunkIndex: 0 },
      { kind: "add", text: "+b", oldNo: null, newNo: 2, hunkIndex: 0 },
      { kind: "context", text: " c", oldNo: 2, newNo: 3, hunkIndex: 0 },
    ];
    const baseDiff = pickableDiff({
      path: "src/ctx-menu.ts",
      snapshot: "snap-ctx",
      lines,
      totalLines: lines.length,
      hunks: [{ index: 0, header: "@@ -1,2 +1,3 @@", complete: true, stageable: true, startLine: 0, lineCount: lines.length }],
    });
    const view = render(DiffView, {
      props: {
        selection: { path: "src/ctx-menu.ts", side: "unstaged" },
        diff: baseDiff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onStageLines: () => {},
        onDiscardLines,
        onLoadMore: () => {},
      },
    });

    const openContextMenu = async () => {
      const row = document.querySelector<HTMLElement>("[data-line='2']")!;
      await fireEvent.contextMenu(row, { clientX: 80, clientY: 80 });
      return screen.getByRole("menu", { name: "差异操作" });
    };

    // 1. 未选行时禁用并说明原因。
    let menu = await openContextMenu();
    let item = within(menu).getByRole("menuitem", { name: /放弃选中行/ });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.getAttribute("title")).toContain("先选中要放弃的新增或删除行");
    await fireEvent.keyDown(menu, { key: "Escape" });

    // 2. 选中行后右键触发「放弃选中行」进入 ConfirmDialog，确认后调用 onDiscardLines。
    const ln = document.querySelector<HTMLElement>(".diff-line .ln.ln-pickable")!;
    await fireEvent.click(ln);
    menu = await openContextMenu();
    item = within(menu).getByRole("menuitem", { name: /放弃选中行/ });
    expect(item.getAttribute("aria-disabled")).toBeNull();
    await fireEvent.click(item);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("src/ctx-menu.ts");
    await fireEvent.click(within(dialog).getByRole("button", { name: "放弃选中行" }));
    await waitFor(() =>
      expect(onDiscardLines).toHaveBeenCalledWith([
        expect.objectContaining({ hunkIndex: 0, kind: "add", newNo: 2 }),
      ]),
    );

    // 3. 未跟踪、已暂存、完整文件、远端与写入中受阻时均给出明确中文原因。
    const blockedCases: Array<{ props: Record<string, unknown>; expected: string }> = [
      { props: { untracked: true }, expected: "未跟踪文件不能按块或按行放弃" },
      {
        props: { selection: { path: "src/ctx-menu.ts", side: "staged" }, diff: { ...baseDiff, staged: true } },
        expected: "已暂存内容不能直接放弃",
      },
      { props: { fullFile: true }, expected: "完整文件视图不能按块或按行放弃" },
      { props: { discardBlockedReason: "远端 SSH 仓库暂不支持按块或按行放弃修改" }, expected: "远端 SSH 仓库暂不支持" },
      { props: { disabled: true }, expected: "正在读取或写入" },
    ];
    for (const c of blockedCases) {
      await view.rerender({
        selection: { path: "src/ctx-menu.ts", side: "unstaged" },
        diff: baseDiff,
        error: null,
        loading: false,
        disabled: false,
        untracked: false,
        fullFile: false,
        discardBlockedReason: null,
        onStageHunk: () => {},
        onStageLines: () => {},
        onDiscardLines,
        onLoadMore: () => {},
        ...c.props,
      });
      const m = await openContextMenu();
      const entry = within(m).getByRole("menuitem", { name: /放弃选中行/ });
      expect(entry.getAttribute("aria-disabled")).toBe("true");
      expect(entry.getAttribute("title")).toContain(c.expected);
      await fireEvent.keyDown(m, { key: "Escape" });
    }
  });
});

describe("吸顶块头：长块的块头滚出视口后仍可操作", () => {
  const hunkLines = [
    { kind: "hunk" as const, text: "@@ -1,60 +1,60 @@ function demo()", oldNo: null, newNo: null, hunkIndex: 0 },
    ...Array.from({ length: 60 }, (_, index) => ({ kind: "add" as const, text: `+line-${index}`, oldNo: null, newNo: index + 1, hunkIndex: 0 })),
  ];
  const longDiff: DiffResponse = {
    generation: 9, path: "long.txt", staged: false, binary: false, text: null, summary: "", additions: 60, deletions: 0,
    complete: true, truncated: false, snapshot: "long-snap", offset: 0, totalLines: hunkLines.length,
    hunks: [{ index: 0, header: "@@ -1,60 +1,60 @@ function demo()", complete: true, stageable: true, startLine: 0, lineCount: 61 }],
    lines: hunkLines,
  };

  beforeEach(() => resetDiffPrefs());

  it("块头可见时不画；滚过块头后浮出同一块的位置与暂存入口，点块头回到块首", async () => {
    const onStageHunk = vi.fn();
    render(DiffView, { props: { selection: { path: "long.txt", side: "unstaged" as const }, diff: longDiff, error: null, loading: false, disabled: false, onStageHunk, onLoadMore: () => {} } });
    await tick();
    expect(document.querySelector("[data-hunk-sticky]")).toBeNull();
    const scroller = document.querySelector<HTMLElement>(".diff-scroll")!;
    scroller.scrollTop = 18 * 10;
    await fireEvent.scroll(scroller);
    const sticky = await waitFor(() => {
      const node = document.querySelector<HTMLElement>("[data-hunk-sticky]");
      expect(node).toBeTruthy();
      return node!;
    });
    expect(sticky.textContent).toContain("function demo()");
    await fireEvent.click(within(sticky).getByRole("button", { name: "暂存此块" }));
    expect(onStageHunk).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await fireEvent.click(within(sticky).getByTitle("回到这一块的开头"));
    expect(scroller.scrollTop).toBe(0);
  });
});

describe("改动列表复选框直连暂存与顶部三态全选（R2）", () => {
  it("首行聚焦时单击行左侧复选框直连单文件暂存与取消暂存，不误入多选；失败时不伪造勾选态", async () => {
    const initialFiles: FileChange[] = [
      change("src/a.ts", "none", "modified"),
      change("src/b.ts", "none", "modified"),
      change("src/c.ts", "none", "modified"),
    ];
    let currentFiles = initialFiles.map((item) => ({ ...item }));
    let gen = 10;
    const makeSnap = () => ({ generation: gen, branch, files: currentFiles.map((item) => ({ ...item })) });

    mocks.openRepository.mockResolvedValueOnce({
      summary: { name: "demo", path: repoPath },
      generation: gen,
      snapshot: makeSnap(),
      draft: "",
      watchDegraded: false,
    });
    mocks.stageFiles.mockImplementation(async (_repo: string, paths: string[]) => {
      gen += 1;
      currentFiles = currentFiles.map((item) =>
        paths.includes(item.path) ? { ...item, staged: "modified", unstaged: "none", untracked: false } : item,
      );
      return makeSnap();
    });
    mocks.unstageFiles.mockImplementation(async (_repo: string, paths: string[]) => {
      gen += 1;
      currentFiles = currentFiles.map((item) =>
        paths.includes(item.path) ? { ...item, staged: "none", unstaged: "modified" } : item,
      );
      return makeSnap();
    });

    renderApp();
    await openRepo();

    // 默认焦点在首行 src/a.ts，顶部全选框处于未勾态
    expect(document.querySelector('.file-row[aria-selected="true"]')?.getAttribute("aria-label")).toBe("src/a.ts");
    const stageAll = () => document.querySelector<HTMLButtonElement>("[data-stage-all]")!;
    expect(stageAll().getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector(".file-stage-summary")?.textContent).toContain("已暂存 0/3");

    // 单击首行左侧复选框：仅暂存 src/a.ts，不进入多选，提交区待提交计数更新为 1
    const firstCheck = screen.getByRole("checkbox", { name: "暂存 src/a.ts" });
    expect(firstCheck.getAttribute("aria-checked")).toBe("false");
    await fireEvent.click(firstCheck);

    await waitFor(() => expect(mocks.stageFiles).toHaveBeenCalledWith(repoPath, ["src/a.ts"], 10, expect.any(Number)));
    expect(document.querySelector(".multi-stack")).toBeNull();
    expect(document.querySelector(".file-batch-bar")).toBeNull();

    const stagedCheck = await screen.findByRole("checkbox", { name: "取消暂存 src/a.ts" });
    expect(stagedCheck.getAttribute("aria-checked")).toBe("true");
    expect(stagedCheck.classList.contains("checked")).toBe(true);
    expect(document.querySelector(".composer")?.textContent).toContain("1 个已暂存文件");
    expect(stageAll().getAttribute("aria-checked")).toBe("mixed");
    expect(document.querySelector(".file-stage-summary")?.textContent).toContain("已暂存 1/3");

    // 再次单击该已暂存行复选框：取消暂存 src/a.ts，顶部恢复未勾态
    await fireEvent.click(stagedCheck);
    await waitFor(() => expect(mocks.unstageFiles).toHaveBeenCalledWith(repoPath, ["src/a.ts"], 11, expect.any(Number)));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "暂存 src/a.ts" }).getAttribute("aria-checked")).toBe("false"));
    expect(stageAll().getAttribute("aria-checked")).toBe("false");

    // 暂存失败时不伪造勾选态，保持最新快照真实状态
    mocks.stageFiles.mockRejectedValueOnce({ code: "stale_state", message: "快照已过期" });
    await fireEvent.click(screen.getByRole("checkbox", { name: "暂存 src/b.ts" }));
    await waitFor(() => expect(mocks.stageFiles).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("checkbox", { name: "暂存 src/b.ts" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("checkbox", { name: "取消暂存 src/b.ts" })).toBeNull();
  });

  it("顶部三态全选复选框覆盖空工作区、未勾/半选/全勾、部分暂存与无 onStageAll 回退", async () => {
    const onStage = vi.fn();
    const onUnstage = vi.fn();
    const onStageAll = vi.fn();
    const onUnstageAll = vi.fn();
    const baseProps = (files: FileChange[], extra: Record<string, unknown> = {}) => ({
      files,
      selected: null as FileSelection | null,
      query: "",
      disabled: false,
      onQuery: () => {},
      onSelect: () => {},
      onStage,
      onUnstage,
      onStageAll,
      onUnstageAll,
      ...extra,
    });

    // 空工作区隐藏顶部全选条
    const view = render(FileList, { props: baseProps([]) });
    expect(document.querySelector("[data-stage-bar]")).toBeNull();

    // 全部未暂存（即使不传 onMultiSelect，行复选框依然常显渲染）
    const allUnstaged = [
      change("a.ts", "none", "modified"),
      change("b.ts", "none", "modified"),
      change("c.ts", "none", "none", { untracked: true }),
    ];
    await view.rerender(baseProps(allUnstaged));
    expect(document.querySelectorAll(".file-row .file-check")).toHaveLength(3);
    const stageAllBtn = () => document.querySelector<HTMLButtonElement>("[data-stage-all]")!;
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("false");
    expect(stageAllBtn().title).toContain("3 个未暂存文件");
    await fireEvent.click(stageAllBtn());
    expect(onStageAll).toHaveBeenLastCalledWith(["a.ts", "b.ts", "c.ts"]);

    // 部分文件已暂存 -> 半选态，单击暂存剩余未暂存文件
    await view.rerender(baseProps([
      change("a.ts", "modified", "none"),
      change("b.ts", "none", "modified"),
      change("c.ts", "none", "modified"),
    ]));
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("mixed");
    expect(stageAllBtn().querySelector(".file-check")?.classList.contains("indeterminate")).toBe(true);
    expect(stageAllBtn().title).toContain("2 个未暂存文件");
    await fireEvent.click(stageAllBtn());
    expect(onStageAll).toHaveBeenLastCalledWith(["b.ts", "c.ts"]);

    // 单文件部分块暂存（同时在未暂存与已暂存分区）-> 半选态，保留双分区显示，单击暂存剩余改动
    await view.rerender(baseProps([
      change("partial.ts", "modified", "modified"),
    ]));
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("mixed");
    expect(document.querySelector(".file-stage-summary")?.textContent).toContain("已暂存 1/1（含部分暂存 1）");
    expect(screen.getByRole("checkbox", { name: "暂存 partial.ts" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("checkbox", { name: "取消暂存 partial.ts" }).getAttribute("aria-checked")).toBe("true");
    await fireEvent.click(stageAllBtn());
    expect(onStageAll).toHaveBeenLastCalledWith(["partial.ts"]);

    // 全部已暂存 -> 全勾态，单击执行全部取消暂存
    await view.rerender(baseProps([
      change("a.ts", "modified", "none"),
      change("b.ts", "added", "none"),
    ]));
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("true");
    expect(stageAllBtn().title).toContain("2 个已暂存文件");
    await fireEvent.click(stageAllBtn());
    expect(onUnstageAll).toHaveBeenLastCalledWith(["a.ts", "b.ts"]);

    // 未传 onStageAll / onUnstageAll 时回退逐条调用 onStage / onUnstage
    onStage.mockClear();
    onUnstage.mockClear();
    await view.rerender(baseProps([change("x.ts", "none", "modified"), change("y.ts", "none", "modified")], {
      onStageAll: undefined,
      onUnstageAll: undefined,
    }));
    await fireEvent.click(stageAllBtn());
    expect(onStage.mock.calls.map((c) => c[0])).toEqual(["x.ts", "y.ts"]);

    await view.rerender(baseProps([change("x.ts", "modified", "none")], {
      onStageAll: undefined,
      onUnstageAll: undefined,
    }));
    await fireEvent.click(stageAllBtn());
    expect(onUnstage).toHaveBeenCalledWith("x.ts");
  });

  it("冲突行与写锁忙态复选框禁用并说明原因；顶部全选跳过冲突且在目录分组模式下行为一致", async () => {
    const onStage = vi.fn();
    const onUnstage = vi.fn();
    const onStageAll = vi.fn();
    const onUnstageAll = vi.fn();
    const mixedFiles = [
      change("src/conflict.ts", "unmerged", "unmerged", { unmerged: true }),
      change("src/a.ts", "none", "modified"),
      change("docs/b.md", "modified", "none"),
    ];
    const props = (files: FileChange[], disabled = false) => ({
      files,
      selected: null as FileSelection | null,
      query: "",
      disabled,
      onQuery: () => {},
      onSelect: () => {},
      onStage,
      onUnstage,
      onStageAll,
      onUnstageAll,
    });

    const view = render(FileList, { props: props(mixedFiles) });
    const conflictCheck = screen.getByRole("checkbox", { name: "暂存 src/conflict.ts（存在未解决冲突）" }) as HTMLButtonElement;
    expect(conflictCheck.disabled).toBe(true);
    expect(conflictCheck.getAttribute("aria-checked")).toBe("false");
    expect(conflictCheck.title).toContain("冲突");
    await fireEvent.click(conflictCheck);
    expect(onStage).not.toHaveBeenCalled();

    // 顶部全选仅操作非冲突文件并在提示里说明跳过冲突
    const stageAllBtn = () => document.querySelector<HTMLButtonElement>("[data-stage-all]")!;
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("mixed");
    expect(stageAllBtn().title).toContain("1 个未暂存文件");
    expect(stageAllBtn().title).toContain("跳过 1 个冲突文件");
    await fireEvent.click(stageAllBtn());
    expect(onStageAll).toHaveBeenCalledWith(["src/a.ts"]);

    // 切换到目录分组模式，行复选框与顶部全选一致工作
    await fireEvent.click(screen.getByRole("button", { name: "目录" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "暂存 src/a.ts" }));
    expect(onStage).toHaveBeenCalledWith("src/a.ts");
    await fireEvent.click(screen.getByRole("checkbox", { name: "取消暂存 docs/b.md" }));
    expect(onUnstage).toHaveBeenCalledWith("docs/b.md");

    // 写锁忙态：禁用态延迟 300ms 呈现（ADR-U1），短暂忙碌不闪；期间的点击被拦下并说明原因
    onStage.mockClear();
    onStageAll.mockClear();
    toasts.clear();
    await view.rerender(props(mixedFiles, true));
    expect(stageAllBtn().disabled).toBe(false);
    await fireEvent.click(stageAllBtn());
    expect(onStageAll).not.toHaveBeenCalled();
    expect(toasts.items.map((item) => item.message)).toContain("正在读取或写入，稍后再试");
    toasts.clear();
    // 超过 300ms 后全部复选框禁用并提示 BUSY_REASON
    await waitFor(() => expect(stageAllBtn().disabled).toBe(true), { timeout: 1000 });
    expect(stageAllBtn().title).toContain("正在读取或写入");
    const busyRowCheck = screen.getByRole("checkbox", { name: "暂存 src/a.ts" }) as HTMLButtonElement;
    expect(busyRowCheck.disabled).toBe(true);
    expect(busyRowCheck.title).toContain("正在读取或写入");
    await fireEvent.click(stageAllBtn());
    await fireEvent.click(busyRowCheck);
    expect(onStageAll).not.toHaveBeenCalled();
    expect(onStage).not.toHaveBeenCalled();

    // 全为冲突文件时顶部全选框禁用并写明原因
    await view.rerender(props([change("src/conflict.ts", "unmerged", "unmerged", { unmerged: true })], false));
    expect(stageAllBtn().disabled).toBe(true);
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("false");
    expect(stageAllBtn().title).toContain("冲突");
    expect(document.querySelector(".file-stage-summary")?.textContent).toContain("仅含 1 个冲突");
  });

  it("搜索或状态筛选激活时，顶部全选仅作用于当前可见非冲突文件并标明操作数", async () => {
    const onStageAll = vi.fn();
    const onUnstageAll = vi.fn();
    const files = [
      change("src/a.ts", "none", "modified"),
      change("src/b.ts", "modified", "none"),
      change("docs/readme.md", "none", "modified"),
      change("src/new.ts", "none", "none", { untracked: true }),
    ];
    const props = (query = "") => ({
      files,
      selected: null as FileSelection | null,
      query,
      disabled: false,
      onQuery: () => {},
      onSelect: () => {},
      onStage: vi.fn(),
      onUnstage: vi.fn(),
      onStageAll,
      onUnstageAll,
    });

    const view = render(FileList, { props: props("src/") });
    const stageAllBtn = () => document.querySelector<HTMLButtonElement>("[data-stage-all]")!;
    expect(stageAllBtn().textContent).toContain("筛选内全选");
    expect(document.querySelector(".file-stage-summary")?.textContent).toContain("筛选内已暂存 1/3");
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("mixed");
    expect(stageAllBtn().title).toContain("当前筛选可见的 2 个未暂存文件");
    await fireEvent.click(stageAllBtn());
    expect(onStageAll).toHaveBeenLastCalledWith(["src/a.ts", "src/new.ts"]);

    // 叠加状态筛选「新增与未跟踪」：仅命中 src/new.ts（未勾态，操作数 1）
    await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "新增与未跟踪" }));
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("false");
    expect(stageAllBtn().title).toContain("当前筛选可见的 1 个未暂存文件");
    expect(document.querySelector(".file-stage-summary")?.getAttribute("title")).toContain("本次提交共 1 个文件，不受筛选影响");
    await fireEvent.click(stageAllBtn());
    expect(onStageAll).toHaveBeenLastCalledWith(["src/new.ts"]);

    // 状态筛选命中仅已暂存文件：全勾态，点击仅取消暂存可见文件
    await view.rerender(props("src/b.ts"));
    await fireEvent.click(screen.getByRole("button", { name: "清除状态筛选" }));
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("true");
    expect(stageAllBtn().title).toContain("当前筛选可见的 1 个文件");
    await fireEvent.click(stageAllBtn());
    expect(onUnstageAll).toHaveBeenLastCalledWith(["src/b.ts"]);

    // 筛选无匹配：顶部全选框禁用并提示原因
    await view.rerender(props("not-exists-xyz"));
    expect(stageAllBtn().disabled).toBe(true);
    expect(stageAllBtn().getAttribute("aria-checked")).toBe("false");
    expect(stageAllBtn().title).toContain("当前筛选没有可暂存的文件");
  });
});
