/**
 * 轻量编辑（T2）：编辑会话状态与外壳接线。
 *
 * - 会话层：草稿按「仓库 + 路径 + baseDigest」保留，保存只发基线摘要；外部修改不覆盖 dirty 草稿，
 *   保存失败保留草稿，冲突不自动重试，代次过期按新代次重发一次；
 * - 外壳：只有改动的未暂存一侧与任务净差异的工作区文件能进入编辑；保存后按真实快照刷新，
 *   不暂存、不提交；换仓库与返回 cliora 前必须保存、放弃或取消；cliora 来源保持不变。
 *
 * 真实文件与 Git 语义（摘要复核、BOM/行尾、原子替换、HEAD 与索引不变）由 Rust 夹具覆盖
 * （src-tauri/crates/twiglane-git/src/files.rs）；这里的 api 都是 mock，不代表真实写入。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { diffTool, useDiffTool } from "./helpers/diff-tools";
import { tick } from "svelte";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BranchInfo,
  DiffLine,
  DiffResponse,
  FileChange,
  RepositoryEditSnapshot,
  StatusSnapshot,
  TaskReview as TaskSnapshot,
} from "../src/lib/types";

const REPO = "C:/work/demo";
const OTHER = "C:/work/other";
const DIGEST = "a".repeat(64);
const NEXT = "b".repeat(64);
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);

const branch: BranchInfo = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: HEAD,
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  liveRemoteChecked: true,
  remoteCheckedAtMs: 1,
  remoteCheckStale: false,
};

function change(path: string, staged: FileChange["staged"], unstaged: FileChange["unstaged"], extra: Partial<FileChange> = {}): FileChange {
  return { path, originalPath: null, staged, unstaged, untracked: false, unmerged: false, ...extra };
}

const files: FileChange[] = [
  change("src/app.ts", "none", "modified"),
  change("docs/old.md", "none", "deleted"),
  change("README.md", "modified", "none"),
];
const snapshot: StatusSnapshot = { generation: 4, branch, files };

function editSnap(overrides: Partial<RepositoryEditSnapshot> = {}): RepositoryEditSnapshot {
  return {
    generation: 4,
    path: "src/app.ts",
    state: "editable",
    editable: true,
    size: 20,
    digest: DIGEST,
    text: "line 1\nline 2\nline 3\n",
    bom: false,
    lineEnding: "lf",
    finalNewline: true,
    message: "",
    ...overrides,
  };
}

function diffFor(path: string, staged = false): DiffResponse {
  const lines: DiffLine[] = Array.from({ length: 4 }, (_, index) => ({
    kind: index === 1 ? "add" : "context",
    text: index === 1 ? "+line 2" : ` line ${index + 1}`,
    oldNo: index === 1 ? null : index + 1,
    newNo: index + 1,
    hunkIndex: 0,
  }));
  return {
    generation: 4,
    path,
    staged,
    binary: false,
    text: null,
    summary: "新增 1 行。",
    additions: 1,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,3 +1,4 @@", complete: true, stageable: true, startLine: 0, lineCount: lines.length }],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

function taskFixture(): TaskSnapshot {
  return {
    generation: 4,
    worktree: REPO,
    baselineRef: BASE,
    baselineOid: BASE,
    headOid: HEAD,
    branch,
    commits: [],
    commitCount: 1,
    commitsTruncated: false,
    files: [
      { path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 0, binary: false, oldSize: null, newSize: null, untracked: false, unmerged: false },
    ],
    filesTotal: 1,
    filesTruncated: false,
    additions: 1,
    deletions: 0,
    dirty: true,
    untrackedFiles: 0,
    conflicted: false,
    empty: false,
    rangeVersion: "range-1",
    message: "读取成功。",
  };
}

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
  handler: null as null | ((urls: string[]) => void),
  getCurrent: vi.fn(),
  onOpenUrl: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: deepLink.getCurrent,
  onOpenUrl: deepLink.onOpenUrl,
}));

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));
// 沙箱里不起分词 Worker：只验证文本与交互，不验证着色。
vi.mock("../src/lib/syntax/client", () => ({ highlightLines: vi.fn(() => vi.fn()) }));

import App from "../src/App.svelte";
import { taskPanels } from "../src/lib/task-panels.svelte";
import { clioraReview, resetClioraReview } from "../src/lib/cliora-review.svelte";
import { createFileEditor, fileEditor, isDirty, saveBlocker } from "../src/lib/file-editor.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { remoteRepositoryKey } from "../src/lib/remote-worktree";
import { TERMINAL_CLOSE_REQUESTED_EVENT } from "../src/lib/terminal";
import { exitGuard, type ExitRequest } from "../src/lib/exit-guard";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";

vi.mock("../src/lib/exit-guard", () => ({ exitGuard: vi.fn() }));

const calls = (name: string) => mocks.created.get(name)?.mock.calls.length ?? 0;

function resetMocks() {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.listenEvent.mockReset();
  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.pickFile.mockResolvedValue(null);
  mocks.api.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
    recent: [
      { name: "demo", path: REPO, openedAtMs: 2 },
      { name: "other", path: OTHER, openedAtMs: 1 },
    ],
    settingsWarning: null,
  });
  mocks.api.detectGit.mockResolvedValue({ available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" });
  mocks.api.cancelReads.mockResolvedValue(undefined);
  mocks.api.saveDraft.mockResolvedValue(undefined);
  mocks.api.setTheme.mockResolvedValue(undefined);
  mocks.api.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
  mocks.api.openRepository.mockImplementation(async (path: string) => ({
    summary: { name: path.split("/").pop() ?? path, path },
    generation: 4,
    snapshot,
    draft: "",
    watchDegraded: false,
  }));
  mocks.api.refreshStatus.mockResolvedValue(snapshot);
  mocks.api.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => diffFor(path, staged));
  mocks.api.mergeSession.mockResolvedValue({
    generation: 4, operation: "none", canContinue: false, canAbort: false, source: null, target: "main",
    headOid: HEAD, conflicts: [], unresolved: 0, note: "当前没有进行中的合并。", snapshot,
  });
  mocks.api.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.api.repoHeads.mockResolvedValue([]);
  mocks.api.repositoryDirectory.mockImplementation(async (_repo: string, relative: string) => ({
    generation: 4,
    path: relative,
    entries:
      relative === ""
        ? [
            { name: "src", path: "src", kind: "directory", ignored: false, size: null, error: null },
            { name: "README.md", path: "README.md", kind: "file", ignored: false, size: 10, version: "r1", error: null },
          ]
        : relative === "src"
          ? [{ name: "app.ts", path: "src/app.ts", kind: "file", ignored: false, size: 20, version: "v1", error: null }]
          : [],
    errors: [],
  }));
  mocks.api.repositoryFileContent.mockImplementation(async (_repo: string, relative: string) => ({
    generation: 4, path: relative, kind: "text", size: 20, version: "v1", offset: 0,
    lines: ["line 1", "line 2", "line 3"], nextOffset: 3, hasMore: false, truncated: false, message: null,
  }));
  mocks.api.repositoryEditSnapshot.mockResolvedValue(editSnap());
  mocks.api.repositoryEditSave.mockImplementation(async (_repo: string, path: string, _digest: string, content: string) =>
    editSnap({ generation: 5, path, digest: NEXT, text: content }));
  mocks.api.historyPage.mockResolvedValue({
    generation: 4, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [],
    scope: "current", branches: ["main"], head: "main",
  });
  mocks.api.branchList.mockResolvedValue({ generation: 4, branches: [] });
  mocks.api.taskReview.mockResolvedValue(taskFixture());
  mocks.api.taskReviewToken.mockResolvedValue({ generation: 4, path: "src/app.ts", state: "unchanged", token: null, message: "" });
  mocks.api.loadTaskDiff.mockImplementation(async (_w: string, _b: string, _h: string, path: string) => diffFor(path));
  mocks.api.clioraReviewReceipt.mockResolvedValue(undefined);
  mocks.api.clioraReviewReturn.mockResolvedValue(undefined);
}

// 弹窗与历史面板按需加载：先载入模块，首次转换的耗时不计入用例里等待弹窗的时限。
beforeAll(async () => {
  await Promise.all([...Object.values(taskPanels).map((panel) => panel.load()), import("../src/lib/components/HistoryPanel.svelte")]);
}, 60_000);

beforeEach(() => {
  vi.mocked(exitGuard).mockReset().mockResolvedValue([]);
  resetMocks();
  resetClioraReview();
  resetReviewProgress();
  fileEditor.reset();
  deepLink.handler = null;
  deepLink.getCurrent.mockResolvedValue(null);
  deepLink.onOpenUrl.mockImplementation(async (handler: (urls: string[]) => void) => {
    deepLink.handler = handler;
    return () => {};
  });
});

afterEach(() => {
  cleanup();
  resetClioraReview();
  resetReviewProgress();
  fileEditor.reset();
});

const context = (generation = 4) => ({ generation, nextId: () => 9, onGeneration: vi.fn() });

async function switchToOther() {
  await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
  const popover = await screen.findByRole("dialog", { name: "切换仓库" });
  await fireEvent.click(within(popover).getByRole("option", { name: /other/ }));
}

const WORKTREE = "C:/work/wt";

function useWorktreeBranches() {
  const branches = [
    { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
    { name: "shared", remote: false, current: false, upstream: null, worktree: WORKTREE },
  ];
  const state = { generation: 4, branches, snapshot, defaultBranch: "main" };
  mocks.api.branchState.mockResolvedValue(state);
  mocks.api.branchList.mockResolvedValue(state);
}

const leaveDialog = () => screen.findByRole("dialog", { name: "有未保存的编辑" });

const opensOf = (path: string) => mocks.api.openRepository.mock.calls.filter((call) => call[0] === path).length;

/** 分支对话框里占用 shared 的那一行；取消后列表可能已重渲染，每次重新取。 */
async function sharedRow(): Promise<HTMLElement> {
  const dialog = await screen.findByRole("dialog", { name: "分支与标签" });
  return waitFor(() => {
    const found = [...dialog.querySelectorAll<HTMLElement>(".branch-row")].find(
      (item) => item.querySelector(".lr-title span")?.textContent === "shared",
    );
    if (!found) throw new Error("分支列表里没有 shared");
    return found;
  });
}

async function openWorktreeFromDialog(point: number) {
  await fireEvent.contextMenu(await sharedRow(), { clientX: 12, clientY: point });
  await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "打开此工作区" }));
}

/** 其他会离开当前仓库的入口：取消时一次目标调用都不发，草稿不动；放弃后才继续。 */
interface LeaveEntry {
  name: string;
  purpose: string;
  prepare?: () => void;
  start: (attempt: number) => Promise<unknown>;
  /** 确认之后才允许出现的调用次数。 */
  proceeded: () => number;
  cancelled?: () => Promise<unknown>;
}

const OPENED_OTHER = { summary: { name: "other", path: OTHER }, generation: 4, snapshot, draft: "", watchDegraded: false };

/** 仓库弹层里的某个按钮。上一次取消后弹层可能还开着，这时直接用它。 */
async function clickInSwitcher(name: string) {
  if (!screen.queryByRole("dialog", { name: "切换仓库" })) {
    await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
  }
  const popover = await screen.findByRole("dialog", { name: "切换仓库" });
  await fireEvent.click(within(popover).getByRole("button", { name }));
}

const leaveEntries: LeaveEntry[] = [
  {
    name: "添加已有仓库",
    purpose: "打开另一个仓库",
    prepare: () => {
      mocks.pickDirectory.mockResolvedValue(OTHER);
      mocks.api.addRepository.mockResolvedValue(OPENED_OTHER);
    },
    start: () => clickInSwitcher("打开本地仓库"),
    proceeded: () => calls("addRepository"),
  },
  {
    name: "新建仓库",
    purpose: "新建并打开仓库",
    start: () => clickInSwitcher("新建仓库"),
    proceeded: () => mocks.pickDirectory.mock.calls.filter(([title]) => title === "选择要新建仓库的目录").length,
  },
  {
    name: "打开远端仓库",
    purpose: "打开远端仓库",
    prepare: () => {
      mocks.api.remoteTargets.mockResolvedValue([{
        targetId: "host-a", targetRevision: "a".repeat(64), name: "构建主机 A", host: "builder-a.example",
        user: "dev", port: 22, authMethod: "key", defaultPath: "/srv/repo",
      }]);
      mocks.api.openRemoteRepository.mockReturnValue(new Promise(() => {}));
    },
    start: async (attempt) => {
      if (attempt === 1) {
        await fireEvent.keyDown(window, { key: "k", ctrlKey: true });
        const palette = await screen.findByRole("dialog", { name: "命令面板" });
        await fireEvent.click(within(palette).getByRole("option", { name: /^打开远端仓库/ }));
      }
      const picker = await screen.findByRole("dialog", { name: "打开远端仓库" });
      await within(picker).findByRole("option", { name: /构建主机 A/ });
      await fireEvent.click(within(picker).getByRole("button", { name: "打开仓库" }));
    },
    proceeded: () => calls("openRemoteRepository"),
  },
  {
    name: "按 cliora 链接打开另一个工作区",
    purpose: "按 cliora 审查链接打开另一个工作区",
    prepare: () => {
      mocks.api.clioraReviewRequest.mockImplementation(async (url: string) => {
        const reviewId = new URL(url).searchParams.get("reviewId")!;
        return { reviewId, sessionId: "session-leave", worktreePath: OTHER, baseline: null };
      });
    },
    start: async (attempt) => {
      await waitFor(() => expect(deepLink.handler).toBeTruthy());
      deepLink.handler!([`twiglane://review?v=1&reviewId=leave-${attempt}`]);
    },
    proceeded: () => opensOf(OTHER),
    cancelled: () => waitFor(() =>
      expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith("leave-1", "session-leave", false, "open_failed")),
  },
  {
    name: "关闭并移除当前仓库",
    purpose: "关闭并移除这个仓库",
    prepare: () => { mocks.api.forgetRecent.mockResolvedValue([]); },
    start: () => clickInSwitcher("从列表移除 demo"),
    proceeded: () => calls("forgetRecent") + calls("closeRepository"),
  },
];

/* ------------------------------------------------------------------ *
 * 会话层
 * ------------------------------------------------------------------ */
describe("编辑会话", () => {
  it("编辑保存只发基线摘要，冲突、失败和待确认都保留草稿", async () => {
    await runSteps([
      ["读取完整快照后才可编辑；保存只发基线摘要与 LF 文本，成功后换到新基线", async () => {
        const editor = createFileEditor();
        await editor.open(REPO, "src/app.ts", context());
        const session = editor.session(REPO, "src/app.ts")!;
        expect(session.phase).toBe("ready");
        expect(isDirty(session)).toBe(false);
        expect(saveBlocker(session)).toBe("没有未保存的修改");

        editor.input(REPO, "src/app.ts", "line 1\nchanged\n");
        expect(isDirty(editor.session(REPO, "src/app.ts"))).toBe(true);
        expect(editor.dirty(REPO).map((item) => item.path)).toEqual(["src/app.ts"]);
        const outcome = await editor.save(REPO, "src/app.ts", context());
        expect(outcome.ok).toBe(true);
        expect(mocks.api.repositoryEditSave).toHaveBeenCalledWith(REPO, "src/app.ts", DIGEST, "line 1\nchanged\n", 4, 9);
        const saved = editor.session(REPO, "src/app.ts")!;
        expect(saved.baseDigest).toBe(NEXT);
        expect(isDirty(saved)).toBe(false);
        expect(editor.dirty(REPO)).toEqual([]);
      }],
      ["后端判为只读时会话只读并带具体原因，不能输入或保存", async () => {
        mocks.api.repositoryEditSnapshot.mockResolvedValue(
          editSnap({ state: "binary", editable: false, digest: null, text: null, message: "二进制内容保持只读。" }),
        );
        const editor = createFileEditor();
        await editor.open(REPO, "assets/a.bin", context());
        const session = editor.session(REPO, "assets/a.bin")!;
        expect(session.phase).toBe("readonly");
        expect(session.error).toBe("二进制内容保持只读。");
        editor.input(REPO, "assets/a.bin", "x");
        expect(isDirty(editor.session(REPO, "assets/a.bin"))).toBe(false);
        expect((await editor.save(REPO, "assets/a.bin", context())).ok).toBe(false);
        expect(mocks.api.repositoryEditSave).not.toHaveBeenCalled();
      }],
      ["代次过期时按后端给的新代次重发一次；摘要冲突保留草稿且不重试", async () => {
        const editor = createFileEditor();
        const ctx = context();
        await editor.open(REPO, "src/app.ts", ctx);
        editor.input(REPO, "src/app.ts", "draft\n");
        mocks.api.repositoryEditSave.mockRejectedValueOnce({ code: "stale", message: "旧代次", generation: 6 });
        const first = await editor.save(REPO, "src/app.ts", ctx);
        expect(first.ok).toBe(true);
        expect(ctx.onGeneration).toHaveBeenCalledWith(6);
        expect(mocks.api.repositoryEditSave.mock.calls.map((call) => call[4])).toEqual([4, 6]);

        editor.input(REPO, "src/app.ts", "draft 2\n");
        mocks.api.repositoryEditSave.mockRejectedValueOnce({ code: "edit_conflict", message: "文件已被外部修改，保存未写入。" });
        const second = await editor.save(REPO, "src/app.ts", ctx);
        expect(second).toEqual({ ok: false, code: "edit_conflict", message: "文件已被外部修改，保存未写入。" });
        const session = editor.session(REPO, "src/app.ts")!;
        expect(session.draft).toBe("draft 2\n");
        expect(session.conflict).toBe("文件已被外部修改，保存未写入。");
        expect(saveBlocker(session)).toContain("外部修改");
        expect(mocks.api.repositoryEditSave).toHaveBeenCalledTimes(3);
      }],
      ["写入失败保留草稿与原基线，可以按同一基线重试", async () => {
        const editor = createFileEditor();
        await editor.open(REPO, "src/app.ts", context());
        editor.input(REPO, "src/app.ts", "draft\n");
        mocks.api.repositoryEditSave.mockRejectedValueOnce({ code: "edit_write_failed", message: "磁盘已满，原文件保持不变。" });
        const failed = await editor.save(REPO, "src/app.ts", context());
        expect(failed.ok).toBe(false);
        const session = editor.session(REPO, "src/app.ts")!;
        expect(session.draft).toBe("draft\n");
        expect(session.baseDigest).toBe(DIGEST);
        expect(session.error).toContain("磁盘已满");
        expect(saveBlocker(session)).toBeNull();
        expect((await editor.save(REPO, "src/app.ts", context())).ok).toBe(true);
        expect(mocks.api.repositoryEditSave.mock.calls.map((call) => call[2])).toEqual([DIGEST, DIGEST]);
      }],
      ["写入结果待确认时保留草稿和基线，且不会自动重发", async () => {
        const editor = createFileEditor();
        await editor.open(REPO, "src/app.ts", context());
        const original = editor.session(REPO, "src/app.ts")!.baseDigest;
        editor.input(REPO, "src/app.ts", "draft\n");
        mocks.api.repositoryEditSave.mockRejectedValueOnce({
          code: "write_pending",
          message: "请核对工作区目标和保留的临时内容。",
        });
        const failed = await editor.save(REPO, "src/app.ts", context());
        expect(failed).toMatchObject({ ok: false, code: "write_pending" });
        expect(editor.session(REPO, "src/app.ts")).toMatchObject({ draft: "draft\n", baseDigest: original });
        expect(mocks.api.repositoryEditSave).toHaveBeenCalledOnce();
      }],
      ["未暂存一侧可编辑；保存只写工作区文件并按新代次刷新状态与差异，不暂存不提交", async () => {
        render(App);
        await openRepo();
        await editFromChanges("line 1\nline 2 edited\nline 3\n");
        expect(mocks.api.repositoryEditSnapshot).toHaveBeenCalledWith(REPO, "src/app.ts", 4, expect.any(Number));
        const refreshes = calls("refreshStatus");
        await fireEvent.click(screen.getByRole("button", { name: "保存修改到工作区" }));
        await waitFor(() =>
          expect(mocks.api.repositoryEditSave).toHaveBeenCalledWith(REPO, "src/app.ts", DIGEST, "line 1\nline 2 edited\nline 3\n", 4, expect.any(Number)),
        );
        // 保存后的代次是后端给的新值：随后的状态刷新按它读取，而不是旧代次。
        await waitFor(() => expect(calls("refreshStatus")).toBeGreaterThan(refreshes));
        expect(mocks.api.refreshStatus).toHaveBeenLastCalledWith(REPO, 5, expect.any(Number));
        for (const name of ["stageFiles", "stageHunks", "stageLines", "commitChanges", "commitAndPush", "pushBranch"]) {
          expect(calls(name), name).toBe(0);
        }

        // 返回差异：回到改动视图同一文件的未暂存一侧，并重新读取差异。
        const diffs = calls("loadDiff");
        await fireEvent.click(screen.getByRole("button", { name: "返回差异" }));
        await waitFor(() => expect(activeView()).toBe("changes"));
        await waitFor(() => expect(calls("loadDiff")).toBeGreaterThan(diffs));
        expect(mocks.api.loadDiff.mock.calls.at(-1)?.slice(0, 3)).toEqual([REPO, "src/app.ts", false]);
      }],
      ["已暂存一侧（新侧是索引）与删除文件没有编辑入口", async () => {
        render(App);
        await openRepo();
        await waitFor(async () => expect(await diffTool("编辑工作区文件", activeDiffHost())).not.toBeNull());

        await fireEvent.click(changesRow("README.md"));
        await waitFor(() => expect(mocks.api.loadDiff.mock.calls.at(-1)?.slice(0, 3)).toEqual([REPO, "README.md", true]));
        await waitFor(async () => expect(await diffTool("编辑工作区文件", activeDiffHost())).toBeNull());

        await fireEvent.click(changesRow("docs/old.md"));
        await waitFor(() => expect(mocks.api.loadDiff.mock.calls.at(-1)?.slice(0, 3)).toEqual([REPO, "docs/old.md", false]));
        await waitFor(async () => expect(await diffTool("编辑工作区文件", activeDiffHost())).toBeNull());
        expect(mocks.api.repositoryEditSnapshot).not.toHaveBeenCalled();
      }],
    ]);
  }, 7 * STEP_TIMEOUT);

  it("外部修改、逆序复核、重读失败与保存中继续输入都不丢草稿", async () => {
    await runSteps([
      ["外部修改：干净会话换到新基线，dirty 草稿只标冲突；外部改回原样时冲突解除", async () => {
        const editor = createFileEditor();
        await editor.open(REPO, "src/app.ts", context());
        mocks.api.repositoryEditSnapshot.mockResolvedValue(editSnap({ digest: NEXT, text: "external\n" }));
        await editor.checkExternal(REPO, "src/app.ts", context());
        expect(editor.session(REPO, "src/app.ts")!.draft).toBe("external\n");
        expect(editor.session(REPO, "src/app.ts")!.baseDigest).toBe(NEXT);

        editor.input(REPO, "src/app.ts", "mine\n");
        mocks.api.repositoryEditSnapshot.mockResolvedValue(editSnap({ digest: "c".repeat(64), text: "other\n" }));
        await editor.checkExternal(REPO, "src/app.ts", context());
        let session = editor.session(REPO, "src/app.ts")!;
        expect(session.draft).toBe("mine\n");
        expect(session.baseDigest).toBe(NEXT);
        expect(session.conflict).toContain("被外部修改");

        mocks.api.repositoryEditSnapshot.mockResolvedValue(editSnap({ digest: NEXT, text: "external\n" }));
        await editor.checkExternal(REPO, "src/app.ts", context());
        session = editor.session(REPO, "src/app.ts")!;
        expect(session.conflict).toBeNull();
        expect(session.draft).toBe("mine\n");
      }],
      ["外部复核逆序返回，旧快照不能解除较新的冲突", async () => {
        const editor = createFileEditor();
        const file = "src/app.ts";
        await editor.open(REPO, file, context());
        editor.input(REPO, file, "保留这一行");
        let finish!: (value: RepositoryEditSnapshot) => void;
        mocks.api.repositoryEditSnapshot
          .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
          .mockResolvedValueOnce(editSnap({ digest: NEXT, text: "外部修改" }));
        const older = editor.checkExternal(REPO, file, context());
        await editor.checkExternal(REPO, file, context());
        const session = editor.session(REPO, file)!;
        expect(session.conflict).toContain("被外部修改");
        finish(editSnap());
        await older;
        expect(saveBlocker(session)).toContain("外部修改");
        expect(session.draft).toBe("保留这一行");
      }],
      ["确认放弃后重读失败、文件消失、读取期间修改都能保护原草稿和基线", async () => {
        const editor = createFileEditor();
        const file = "src/app.ts";
        await editor.open(REPO, file, context());
        editor.input(REPO, file, "草稿");
        mocks.api.repositoryEditSnapshot.mockResolvedValueOnce(editSnap({ digest: NEXT, text: "外部" }));
        await editor.checkExternal(REPO, file, context());
        const session = editor.session(REPO, file)!;
        const conflict = session.conflict;
        expect(conflict).toBeTruthy();
        mocks.api.repositoryEditSnapshot.mockRejectedValueOnce({ code: "io", message: "读取中断" });
        await editor.reload(REPO, file, context());
        expect(session).toMatchObject({ draft: "草稿", conflict, baseDigest: DIGEST, reloading: false });
        expect(session.error).toContain("读取中断");
        mocks.api.repositoryEditSnapshot.mockResolvedValueOnce(editSnap({
          state: "missing", editable: false, digest: null, text: null, message: "文件已删除。",
        }));
        await editor.reload(REPO, file, context());
        expect(session).toMatchObject({ draft: "草稿", phase: "ready", conflict, baseDigest: DIGEST, reloading: false });
        expect(session.error).toContain("已保留草稿");
        let finish!: (value: RepositoryEditSnapshot) => void;
        mocks.api.repositoryEditSnapshot.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const reading = editor.reload(REPO, file, context());
        expect(session.reloading).toBe(true);
        const calls = mocks.api.repositoryEditSnapshot.mock.calls.length;
        await editor.reload(REPO, file, context());
        expect(mocks.api.repositoryEditSnapshot).toHaveBeenCalledTimes(calls);
        editor.input(REPO, file, "新草稿");
        finish(editSnap({ digest: NEXT, text: "读取结果" }));
        await reading;
        expect(session).toMatchObject({ draft: "新草稿", conflict, baseDigest: DIGEST, reloading: false });
        expect(session.error).toContain("已保留新内容");
        expect(mocks.api.repositoryEditSave).not.toHaveBeenCalled();
      }],
      ["保存在途时读到的「外部变化」就是这次写入本身，不当成冲突；保存期间的新输入继续是草稿", async () => {
        const editor = createFileEditor();
        await editor.open(REPO, "src/app.ts", context());
        editor.input(REPO, "src/app.ts", "first\n");
        let finish!: (value: RepositoryEditSnapshot) => void;
        mocks.api.repositoryEditSave.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const saving = editor.save(REPO, "src/app.ts", context());
        // 保存期间文件版本前进：复核不发生（saving），也不会把本次写入标成外部冲突。
        mocks.api.repositoryEditSnapshot.mockResolvedValue(editSnap({ digest: NEXT, text: "first\n" }));
        await editor.checkExternal(REPO, "src/app.ts", context());
        editor.input(REPO, "src/app.ts", "first\nsecond\n");
        finish(editSnap({ generation: 5, digest: NEXT, text: "first\n" }));
        await saving;
        const session = editor.session(REPO, "src/app.ts")!;
        expect(session.conflict).toBeNull();
        expect(session.baseDigest).toBe(NEXT);
        expect(session.draft).toBe("first\nsecond\n");
        expect(isDirty(session)).toBe(true);
      }],
    ]);
  }, 4 * STEP_TIMEOUT);

  it("换仓、换工作区、克隆与返回 Cliora 前先处理草稿", async () => {
    await runSteps([
      ["换仓库时别的仓库里干净会话结束，未保存草稿保留；关闭后在途结果不写回", async () => {
        const editor = createFileEditor();
        await editor.open(REPO, "src/app.ts", context());
        await editor.open(REPO, "README.md", context());
        editor.input(REPO, "README.md", "draft\n");
        expect(editor.retainRepository(OTHER)).toEqual([`${REPO}:README.md`]);
        expect(editor.session(REPO, "src/app.ts")).toBeNull();
        expect(editor.session(REPO, "README.md")?.draft).toBe("draft\n");

        let finish!: (value: RepositoryEditSnapshot) => void;
        mocks.api.repositoryEditSnapshot.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const opening = editor.open(OTHER, "late.ts", context());
        editor.close(OTHER, "late.ts");
        finish(editSnap({ path: "late.ts" }));
        await opening;
        expect(editor.session(OTHER, "late.ts")).toBeNull();
      }],
      ["有 dirty 草稿时返回差异先问：取消留在编辑器，放弃后才回到差异", async () => {
        render(App);
        await openRepo();
        await editFromChanges("draft\n");
        await fireEvent.click(screen.getByRole("button", { name: "返回差异" }));
        const dialog = await screen.findByRole("dialog", { name: "有未保存的编辑" });
        expect(within(dialog).getByText("src/app.ts")).toBeTruthy();
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的编辑" })).toBeNull());
        expect(activeView()).toBe("files");
        expect(editorBox()!.value).toBe("draft\n");

        await fireEvent.click(screen.getByRole("button", { name: "返回差异" }));
        const again = await screen.findByRole("dialog", { name: "有未保存的编辑" });
        await fireEvent.click(within(again).getByRole("button", { name: "放弃修改" }));
        await waitFor(() => expect(activeView()).toBe("changes"));
        expect(mocks.api.repositoryEditSave).not.toHaveBeenCalled();
        expect(fileEditor.dirty(REPO)).toEqual([]);
      }],
      ["取消留在原仓库与草稿；放弃后才打开另一个仓库", async () => {
        render(App);
        await openRepo();
        await editFromChanges("draft\n");
        await switchToOther();
        const dialog = await screen.findByRole("dialog", { name: "有未保存的编辑" });
        expect(mocks.api.openRepository).toHaveBeenCalledTimes(1);
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的编辑" })).toBeNull());
        expect(mocks.api.openRepository).toHaveBeenCalledTimes(1);
        expect(editorBox()!.value).toBe("draft\n");

        await switchToOther();
        const again = await screen.findByRole("dialog", { name: "有未保存的编辑" });
        await fireEvent.click(within(again).getByRole("button", { name: "放弃修改" }));
        await waitFor(() => expect(mocks.api.openRepository).toHaveBeenLastCalledWith(OTHER, expect.any(Number)));
        expect(mocks.api.repositoryEditSave).not.toHaveBeenCalled();
        expect(fileEditor.session(REPO, "src/app.ts")).toBeNull();
      }],
      ["选择保存时先保存再切换；保存失败停在对话框里，草稿不丢、不切换", async () => {
        render(App);
        await openRepo();
        await editFromChanges("draft\n");
        mocks.api.repositoryEditSave.mockRejectedValueOnce({ code: "edit_write_failed", message: "磁盘已满，原文件保持不变。" });
        await switchToOther();
        const dialog = await screen.findByRole("dialog", { name: "有未保存的编辑" });
        await fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
        expect(await within(dialog).findByText(/src\/app\.ts 没有保存：磁盘已满/)).toBeTruthy();
        expect(mocks.api.openRepository).toHaveBeenCalledTimes(1);
        expect(fileEditor.session(REPO, "src/app.ts")?.draft).toBe("draft\n");

        // 同一个对话框里再保存一次：成功后才切换仓库。
        await fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
        await waitFor(() => expect(mocks.api.openRepository).toHaveBeenLastCalledWith(OTHER, expect.any(Number)));
        expect(mocks.api.repositoryEditSave.mock.calls.map((call) => call.slice(0, 4))).toEqual([
          [REPO, "src/app.ts", DIGEST, "draft\n"],
          [REPO, "src/app.ts", DIGEST, "draft\n"],
        ]);
      }],
      ["分支对话框打开另一个工作区：确认框叠在对话框上，取消后对话框、仓库与草稿都不变", async () => {
        useWorktreeBranches();
        render(App);
        await openRepo();
        await editFromChanges("draft\n");

        await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
        const switcher = await screen.findByRole("dialog", { name: "切换分支" });
        await fireEvent.click(within(switcher).getByRole("button", { name: /管理分支与标签/ }));
        await openWorktreeFromDialog(12);
        const dialog = await leaveDialog();
        expect(within(dialog).getByText("src/app.ts")).toBeTruthy();
        expect(opensOf(WORKTREE), "回答之前不读取另一个工作区").toBe(0);
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的编辑" })).toBeNull());
        expect(opensOf(WORKTREE)).toBe(0);
        expect(screen.getByRole("dialog", { name: "分支与标签" }), "取消后对话框留在原处").toBeTruthy();
        // 对话框还开着，背景是 inert：标题栏只按隐藏元素查。
        expect(screen.getByRole("button", { name: "当前仓库 demo", hidden: true })).toBeTruthy();
        expect(fileEditor.session(REPO, "src/app.ts")?.draft).toBe("draft\n");

        await openWorktreeFromDialog(20);
        await fireEvent.click(within(await leaveDialog()).getByRole("button", { name: "放弃修改" }));
        await waitFor(() => expect(mocks.api.openRepository).toHaveBeenLastCalledWith(WORKTREE, expect.any(Number)));
        await waitFor(() => expect(screen.getByRole("button", { name: "当前仓库 wt" })).toBeTruthy());
        expect(mocks.api.repositoryEditSave).not.toHaveBeenCalled();
        expect(fileEditor.session(REPO, "src/app.ts")).toBeNull();
      }],
      ["分支弹层打开另一个工作区：先收起弹层再问；取消不切换，保存后才打开", async () => {
        useWorktreeBranches();
        render(App);
        await openRepo();
        await editFromChanges("draft\n");

        const openFromSwitcher = async () => {
          await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
          const switcher = await screen.findByRole("dialog", { name: "切换分支" });
          await fireEvent.click(await within(switcher).findByRole("option", { name: /^shared/ }));
          await fireEvent.click(await within(switcher).findByRole("button", { name: "打开此工作区" }));
        };

        await openFromSwitcher();
        const dialog = await leaveDialog();
        expect(screen.queryByRole("dialog", { name: "切换分支" }), "弹层先收起，确认框不会被它的点外关闭吞掉").toBeNull();
        expect(opensOf(WORKTREE)).toBe(0);
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的编辑" })).toBeNull());
        expect(opensOf(WORKTREE)).toBe(0);
        expect(screen.getByRole("button", { name: "当前仓库 demo" })).toBeTruthy();
        expect(editorBox()!.value).toBe("draft\n");

        await openFromSwitcher();
        await fireEvent.click(within(await leaveDialog()).getByRole("button", { name: "保存" }));
        await waitFor(() => expect(mocks.api.openRepository).toHaveBeenLastCalledWith(WORKTREE, expect.any(Number)));
        expect(mocks.api.repositoryEditSave.mock.calls.map((call) => call.slice(0, 4))).toEqual([[REPO, "src/app.ts", DIGEST, "draft\n"]]);
        expect(opensOf(WORKTREE), "只打开一次").toBe(1);
      }],
      ["克隆完成时窗口还开着：先问草稿；取消不切换，克隆结果只记入最近仓库并把监听接回当前仓库", async () => {
        const cloned = { summary: { name: "fresh", path: "C:/parent/fresh" }, generation: 1, snapshot, draft: "", watchDegraded: false };
        let finish: (value: unknown) => void = () => {};
        mocks.api.cloneRepository.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        render(App);
        await openRepo();
        await editFromChanges("draft\n");
        mocks.pickDirectory.mockResolvedValue("C:/parent");

        await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
        await fireEvent.click(await screen.findByRole("button", { name: "克隆远程仓库" }));
        const clone = await screen.findByRole("dialog", { name: "克隆仓库" });
        await fireEvent.input(within(clone).getByLabelText("远程地址"), { target: { value: "https://e.com/fresh.git" } });
        await fireEvent.click(within(clone).getByRole("button", { name: /选择目录/ }));
        const start = within(clone).getByRole("button", { name: /开始克隆/ });
        await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
        await fireEvent.click(start);
        await waitFor(() => expect(mocks.api.cloneRepository).toHaveBeenCalled());
        const reopens = opensOf(REPO);

        finish({ path: "C:/parent/fresh", opened: cloned });
        const dialog = await leaveDialog();
        expect(screen.getByRole("dialog", { name: "克隆仓库", hidden: true }), "回答之前克隆窗口不收起（被确认框压在下面）").toBeTruthy();
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull());
        expect(screen.getByRole("button", { name: "当前仓库 demo" }), "没有切到克隆的仓库").toBeTruthy();
        expect(fileEditor.session(REPO, "src/app.ts")?.draft).toBe("draft\n");
        await waitFor(() => expect(document.body.textContent).toContain("未保存的编辑草稿已保留，没有切换仓库"));
        // 后端克隆会把监听切到新仓库：取消切换后重新打开当前仓库把监听接回来。
        await waitFor(() => expect(opensOf(REPO)).toBeGreaterThan(reopens));
      }],
      ["返回 cliora 前保存：按保存后的真实快照说明未提交改动，不再说只做了浏览", async () => {
        const clean: StatusSnapshot = { generation: 4, branch, files: [] };
        const dirty: StatusSnapshot = { generation: 5, branch, files: [change("src/app.ts", "none", "modified")] };
        mocks.api.openRepository.mockImplementation(async (path: string) => ({
          summary: { name: path.split("/").pop() ?? path, path },
          generation: 4,
          snapshot: clean,
          draft: "",
          watchDegraded: false,
        }));
        mocks.api.refreshStatus.mockResolvedValue(clean);
        mocks.api.repositoryEditSave.mockImplementation(async (_repo: string, path: string, _digest: string, content: string) => {
          // 保存后的状态读取慢一拍：不等它落定就统计，会拿到保存之前的干净快照。
          mocks.api.refreshStatus.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(dirty), 60)));
          return editSnap({ generation: 5, path, digest: NEXT, text: content });
        });
        mocks.api.clioraReviewRequest.mockResolvedValue({ reviewId: "review-3", sessionId: "session-3", worktreePath: REPO, baseline: BASE });
        render(App);
        await waitFor(() => expect(deepLink.handler).toBeTruthy());
        deepLink.handler!(["twiglane://review?v=1&reviewId=review-3"]);
        await waitFor(() => expect(clioraReview.source?.reviewId).toBe("review-3"), { timeout: 8000 });

        // 审查只读：工作区是干净的，从文件视图打开同一个文件再进入编辑。
        await switchView("files");
        const tree = await screen.findByRole("tree", { name: "仓库文件" });
        await fireEvent.click(await within(tree).findByRole("treeitem", { name: /^src/ }));
        await fireEvent.click(await within(tree).findByRole("treeitem", { name: /app\.ts/ }));
        const edit = await waitFor(() => {
          const found = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] button[aria-label="编辑这个工作区文件"]');
          if (!found) throw new Error("文件内容没有编辑入口");
          return found;
        });
        await fireEvent.click(edit);
        await waitFor(() => expect(editorBox()?.value).toBe("line 1\nline 2\nline 3\n"));
        await fireEvent.input(editorBox()!, { target: { value: "edited\n" } });

        await clickReviewReturn();
        const dialog = await screen.findByRole("dialog", { name: "有未保存的编辑" });
        await fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
        await waitFor(() => expect(mocks.api.clioraReviewReturn).toHaveBeenCalledWith("review-3", "session-3", "reviewed", null));
        await waitFor(() => expect(document.body.textContent).toContain("工作区还有 1 个未提交的改动"));
        expect(document.body.textContent).not.toContain("本次只做了浏览");
      }],
      ...leaveEntries.map((entry): Step => [`${entry.name}前先问草稿：取消不继续，放弃后才继续`, async () => {
        entry.prepare?.();
        render(App);
        await openRepo();
        await editFromChanges("draft\n");

        await entry.start(1);
        const dialog = await leaveDialog();
        expect(dialog.textContent, entry.name).toContain(`${entry.purpose}之前`);
        expect(entry.proceeded(), `${entry.name}：回答之前不继续`).toBe(0);
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的编辑" })).toBeNull());
        await entry.cancelled?.();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(entry.proceeded(), `${entry.name}：取消后不继续`).toBe(0);
        expect(fileEditor.session(REPO, "src/app.ts")?.draft, `${entry.name}：取消后草稿保留`).toBe("draft\n");

        await entry.start(2);
        await fireEvent.click(within(await leaveDialog()).getByRole("button", { name: "放弃修改" }));
        await waitFor(() => expect(entry.proceeded(), `${entry.name}：放弃后继续`).toBeGreaterThan(0));
        expect(mocks.api.repositoryEditSave, entry.name).not.toHaveBeenCalled();
      }]),
    ]);
  }, (8 + leaveEntries.length) * STEP_TIMEOUT);
});

/* ------------------------------------------------------------------ *
 * 外壳接线
 * ------------------------------------------------------------------ */

async function openRepo() {
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
  await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
}

const activeView = () => document.querySelector<HTMLElement>('.workbench-view[data-active="true"]')?.dataset.viewScope ?? null;

/** 切到左栏切换条上的某个视图（当前可见的那份切换条）。 */
async function switchView(view: "changes" | "history" | "files" | "review") {
  const item = await waitFor(() => {
    const found = document.querySelector<HTMLElement>(`.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="${view}"]`);
    if (!found) throw new Error(`切换条上没有 ${view}`);
    return found;
  });
  await fireEvent.click(item);
  await waitFor(() => expect(activeView()).toBe(view));
}

/** 返回 Cliora 只在审查视图的完成栏：先进入审查视图，再点完成栏的「返回 Cliora」。 */
async function clickReviewReturn() {
  if (activeView() !== "review") await switchView("review");
  const button = await waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-completion [data-completion-action="return"]');
    if (!found) throw new Error("完成栏没有返回入口");
    return found;
  });
  await fireEvent.click(button);
}
const editorBox = () => document.querySelector<HTMLTextAreaElement>('.workbench-view[data-active="true"] .text-editor-input');

function changesRow(path: string): HTMLElement {
  const row = [...document.querySelectorAll<HTMLElement>('.workbench-view[data-view-scope="changes"] .file-row')].find(
    (item) => item.getAttribute("title") === path,
  );
  if (!row) throw new Error(`改动列表里没有 ${path}`);
  return row;
}

const activeDiffHost = () => document.querySelector<HTMLElement>('.workbench-view[data-active="true"]')!;

async function openEditFromDiff() {
  await waitFor(() => expect(activeDiffHost().querySelector(".diff-more-btn")).toBeTruthy());
  await useDiffTool("编辑工作区文件", activeDiffHost());
}

/** 从改动差异进入编辑并输入一份草稿。 */
async function editFromChanges(draft: string) {
  await openEditFromDiff();
  await waitFor(() => expect(activeView()).toBe("files"));
  await waitFor(() => expect(editorBox()).toBeTruthy());
  await waitFor(() => expect(editorBox()!.value).toBe("line 1\nline 2\nline 3\n"));
  await fireEvent.input(editorBox()!, { target: { value: draft } });
}

describe("正常关窗和退出应用", () => {
  const sessions = [{ sessionId: "s1", repoPath: REPO }];
  const draft = async (repository = REPO, path = "src/app.ts", text = "draft", generation = 4) => {
    mocks.api.repositoryEditSnapshot.mockResolvedValueOnce(editSnap({ path, generation }));
    await fileEditor.open(repository, path, { generation, nextId: () => 1 });
    fileEditor.input(repository, path, text);
  };
  async function mount() {
    render(App);
    await openRepo();
    await waitFor(() => expect(exitGuard).toHaveBeenCalledWith("ready"));
    const handler = mocks.listenEvent.mock.calls.find(([name]) => name === TERMINAL_CLOSE_REQUESTED_EVENT)![1] as (event: ExitRequest) => void;
    return (active = false, requestId = "exit-1") => handler({ sessions: active ? sessions : [], requestId });
  }
  const filesDialog = () => screen.findByRole("dialog", { name: "有未保存的编辑" });
  const terminalsDialog = () => screen.findByRole("dialog", { name: "结束终端并关闭应用" });

  it("关窗和退出：保存一次，冲突保留，终端复核，旧请求不生效", async () => {
    await runSteps([
      ["无风险直接答复同一请求，无额外确认或终止终端", async () => {
        const close = await mount();
        close();
        await waitFor(() => expect(exitGuard).toHaveBeenCalledWith("finish", "exit-1"));
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(calls("terminateTerminals")).toBe(0);
      }],
      ["先放弃再取消终端确认或终止失败，均保留原编辑内容", async () => {
        const close = await mount();
        await editFromChanges("keep me");
        close(true);
        await fireEvent.click(within(await filesDialog()).getByRole("button", { name: "放弃修改" }));
        await fireEvent.click(within(await terminalsDialog()).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(exitGuard).toHaveBeenCalledWith("cancel", "exit-1"));
        expect(editorBox()!.value).toBe("keep me");
        expect(calls("terminateTerminals")).toBe(0);
        mocks.api.terminateTerminals.mockRejectedValueOnce({ code: "terminal_stop", message: "无法结束终端" });
        close(true, "exit-2");
        await fireEvent.click(within(await filesDialog()).getByRole("button", { name: "放弃修改" }));
        await fireEvent.click(within(await terminalsDialog()).getByRole("button", { name: "结束终端并关闭" }));
        expect(await screen.findByText("无法结束终端")).toBeTruthy();
        expect(fileEditor.dirty(REPO)[0].draft).toBe("keep me");
        expect(calls("repositoryEditSave")).toBe(0);
        expect(exitGuard).not.toHaveBeenCalledWith("finish", "exit-2");
      }],
      ["本机和 SSH 同名文件以原工作树代次保存，远端断线时保留剩余草稿和已保存记录", async () => {
        const close = await mount();
        const remote = remoteRepositoryKey("server-1", "/demo");
        await draft(REPO, "src/app.ts", "local");
        await draft(remote, "src/app.ts", "remote", 17);
        mocks.api.repositoryEditSave.mockResolvedValueOnce(editSnap({ text: "local", generation: 5 }))
          .mockRejectedValueOnce({ code: "remote_disconnected", message: "连接断开" });
        close(true);
        const dialog = await filesDialog();
        expect(within(dialog).getAllByText("src/app.ts")).toHaveLength(2);
        expect(dialog.textContent).toContain("SSH · server-1 · /demo");
        await fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
        expect((await within(dialog).findByRole("alert")).textContent).toContain("连接断开");
        expect(within(dialog).getByText("已保存")).toBeTruthy();
        expect(mocks.api.repositoryEditSave.mock.calls.map((call) => call.slice(0, 5))).toEqual([
          [REPO, "src/app.ts", DIGEST, "local", 4],
          [remote, "src/app.ts", DIGEST, "remote", 17],
        ]);
        expect(fileEditor.pendingExit().map((file) => file.draft)).toEqual(["remote"]);
        expect(calls("terminateTerminals")).toBe(0);
        expect(exitGuard).not.toHaveBeenCalledWith("finish", "exit-1");
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消退出" }));
        expect(fileEditor.dirty(remote)[0].draft).toBe("remote");
      }],
      ["连续关窗只保存一次，冲突保留文件，明确放弃再继续", async () => {
        const close = await mount();
        await draft();
        let fail!: (reason: unknown) => void;
        mocks.api.repositoryEditSave.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
        close();
        const dialog = await filesDialog();
        const save = within(dialog).getByRole("button", { name: "保存" }) as HTMLButtonElement;
        await fireEvent.click(save);
        close();
        await tick();
        expect(save.disabled).toBe(true);
        expect(screen.getAllByRole("dialog")).toHaveLength(1);
        fail({ code: "edit_conflict", message: "文件已在外部修改" });
        expect((await within(dialog).findByRole("alert")).textContent).toContain("文件已在外部修改");
        expect(fileEditor.dirty(REPO)[0].draft).toBe("draft");
        expect(calls("repositoryEditSave")).toBe(1);
        expect(exitGuard).not.toHaveBeenCalledWith("finish", "exit-1");
        await fireEvent.click(within(dialog).getByRole("button", { name: "放弃修改" }));
        await waitFor(() => expect(exitGuard).toHaveBeenCalledWith("finish", "exit-1"));
      }],
      ["保存后原生端复核到新终端，仍需确认后才能退出", async () => {
        const close = await mount();
        await draft();
        vi.mocked(exitGuard).mockResolvedValueOnce(sessions);
        close();
        await fireEvent.click(within(await filesDialog()).getByRole("button", { name: "保存" }));
        const dialog = await terminalsDialog();
        expect(fileEditor.dirty(REPO)).toHaveLength(0);
        expect(calls("terminateTerminals")).toBe(0);
        await fireEvent.click(within(dialog).getByRole("button", { name: "结束终端并关闭" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(calls("terminateTerminals")).toBe(1);
        expect(vi.mocked(exitGuard).mock.calls.filter(([action]) => action === "finish")).toHaveLength(2);
      }],
      ["正在保存时不再次提交，保存期间新增的编辑必须单独确认", async () => {
        const close = await mount();
        await draft();
        let finish!: (result: RepositoryEditSnapshot) => void;
        mocks.api.repositoryEditSave.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const saving = fileEditor.save(REPO, "src/app.ts", { generation: 4, nextId: () => 19 });
        fileEditor.input(REPO, "src/app.ts", editSnap().text!);
        close();
        const dialog = await filesDialog();
        const save = within(dialog).getByRole("button", { name: "保存" }) as HTMLButtonElement;
        expect(save.disabled).toBe(true);
        expect((within(dialog).getByRole("button", { name: "放弃修改" }) as HTMLButtonElement).disabled).toBe(true);
        fileEditor.input(REPO, "src/app.ts", "new draft");
        finish(editSnap({ text: "draft", digest: NEXT }));
        await saving;
        await waitFor(() => expect(save.disabled).toBe(false));
        expect(fileEditor.dirty(REPO)[0].draft).toBe("new draft");
        expect(calls("repositoryEditSave")).toBe(1);
        expect(exitGuard).not.toHaveBeenCalledWith("finish", "exit-1");
        await fireEvent.click(save);
        await waitFor(() => expect(exitGuard).toHaveBeenCalledWith("finish", "exit-1"));
        expect(mocks.api.repositoryEditSave.mock.calls[1].slice(0, 4)).toEqual([REPO, "src/app.ts", NEXT, "new draft"]);
      }],
      ["旧请求返回不能收起刚出现的终端确认", async () => {
        const close = await mount();
        let finish!: () => void;
        vi.mocked(exitGuard).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve([]); }));
        close();
        await waitFor(() => expect(exitGuard).toHaveBeenCalledWith("finish", "exit-1"));
        close(true, "exit-2");
        await terminalsDialog();
        finish();
        await tick();
        const dialog = await terminalsDialog();
        await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(exitGuard).toHaveBeenCalledWith("cancel", "exit-2"));
      }],
    ]);
  }, 7 * STEP_TIMEOUT);
});
