import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { diffTool, useDiffTool } from "./helpers/diff-tools";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DiffView from "../src/lib/components/DiffView.svelte";
import FileList from "../src/lib/components/FileList.svelte";
import MultiFileDiff from "../src/lib/components/MultiFileDiff.svelte";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { toasts } from "../src/lib/toasts.svelte";
import { batchSummary, batchTargets, fileNavState } from "../src/lib/ui";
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
import { repoPath } from "./helpers/commands";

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
import { resetDiffPrefs } from "../src/lib/diff-prefs.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

/* ------------------------------------------------------------------ *
 * 组件级夹具：只关心差异密度与提交区形状。
 * ------------------------------------------------------------------ */

const selection: FileSelection = { path: "demo.txt", side: "unstaged" };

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

const ctrlClick = (element: Element) => fireEvent.click(element, { ctrlKey: true });

describe("主工作台", () => {
  it("两条提交路径失败都就地说明，草稿与暂存保留，重试成功", async () => {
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
});

/* ------------------------------------------------------------------ *
 * R19、R20：多选文件与上一个、下一个文件。
 * ------------------------------------------------------------------ */

function fileRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".file-row")];
}

function blockPaths(): string[] {
  return [...document.querySelectorAll<HTMLElement>(".multi-stack .multi-file")].map((block) => block.dataset.path ?? "");
}

describe("多选文件（R19）", () => {
  it("全选与批量暂存只作用于可见的非冲突文件，部分失败说明结果", async () => {
    await runSteps([
      ["切换分组后选中集合跟着文件走：批量暂存后仍是这些文件", async () => {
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
      }],
      ["批量目标排除冲突文件，结论写清成功、失败和未处理", () => {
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
      }],
      ["首行聚焦时单击行左侧复选框直连单文件暂存与取消暂存，不误入多选；失败时不伪造勾选态", async () => {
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
        expect(document.querySelector('.file-group[data-section-side="staged"]')).toBeNull();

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
        // 已暂存数量只在分组标题出现。
        expect(document.querySelector('.file-group[data-section-side="staged"] .count')?.textContent).toBe("1");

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
      }],
      ["顶部三态全选复选框覆盖空工作区、未勾/半选/全勾、部分暂存与无 onStageAll 回退", async () => {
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
        expect([...document.querySelectorAll("[data-partial-stage]")].map((item) => item.textContent), "两侧的行都标出部分").toEqual(["部分", "部分"]);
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
      }],
      ["冲突行与写锁忙态复选框禁用并说明原因；顶部全选跳过冲突且在目录分组模式下行为一致", async () => {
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
        expect(document.querySelector('.file-group[data-section-side="conflicted"] .count')?.textContent).toBe("1");
      }],
      ["搜索或状态筛选激活时，顶部全选仅作用于当前可见非冲突文件并标明操作数", async () => {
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
        expect(stageAllBtn().getAttribute("aria-checked")).toBe("mixed");
        expect(stageAllBtn().title).toContain("当前筛选可见的 2 个未暂存文件");
        await fireEvent.click(stageAllBtn());
        expect(onStageAll).toHaveBeenLastCalledWith(["src/a.ts", "src/new.ts"]);

        // 叠加状态筛选「新增与未跟踪」：仅命中 src/new.ts（未勾态，操作数 1）
        await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
        await fireEvent.click(screen.getByRole("menuitemradio", { name: "新增与未跟踪" }));
        expect(stageAllBtn().getAttribute("aria-checked")).toBe("false");
        expect(stageAllBtn().title).toContain("当前筛选可见的 1 个未暂存文件");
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
      }],
    ]);
  }, 6 * STEP_TIMEOUT);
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

  it("多文件差异懒加载：并发上限、迟到响应、代次过期与块身份", async () => {
    await runSteps([
      ["选 100 个文件时只挂载视口附近的块，读取最多并发 3 个，读完一个再补一个", async () => {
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
      }],
      ["折叠时丢弃迟到内容，再展开重新读取；隐藏页面释放已读差异", async () => {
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
      }],
      ["generation 变化后丢弃在途响应并重新读取；旧 generation 报 stale 时交给外壳刷新", async () => {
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
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(shown.onStale, "旧轮次的失败同样丢弃").not.toHaveBeenCalled();
        pendingReads[3].reject({ code: "stale", message: "过期", generation: 9 });
        await waitFor(() => expect(shown.onStale).toHaveBeenCalledWith(9));
      }],
      ["同一代次快速收起再打开，旧请求不能抢占新的文件块", async () => {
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
      }],
      ["刷新时旧差异只读，读取失败撤下旧内容，切换同名文件的仓库清除菜单和查找", async () => {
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
      }],
      ["按块暂存带上所在文件块的身份和差异，不是焦点文件的", async () => {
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
      }],
      ["文件离开选中集合后，它的迟到响应不再写入", async () => {
        const rows = rowsOf(2);
        const view = render(MultiFileDiff, { props: props({ rows }) });
        await waitFor(() => expect(pendingReads).toHaveLength(2));
        await view.rerender({ rows: rows.slice(0, 1) });
        pendingReads[1].resolve({ ...diffFor("gen/file-1.ts", false), additions: 333 });
        await tick();
        expect(document.body.textContent).not.toContain("+333");
        expect(blockPaths()).toEqual(["gen/file-0.ts"]);
      }],
    ]);
  }, 7 * STEP_TIMEOUT);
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

  it("按行暂存只交出选中的行，失败、在途和过滤都不误写", async () => {
    await runSteps([
      ["统一视图只交出选中的新增/删除行身份，并支持清除", async () => {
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
        expect((await diffTool("选择行"))?.on).toBe(false);
        const toggle = await useDiffTool("选择行");
        expect((await diffTool("选择行"))?.on).toBe(true);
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
        expect((await diffTool("选择行"))?.on).toBe(false);
        expect(document.querySelector("[data-line-count]")).toBeNull();
      }],
      ["不能逐行写入的位置给出禁用原因，历史只读视图没有入口", async () => {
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
        const pick = () => diffTool("选择行");
        expect((await pick())?.disabled).toBe(true);
        expect((await pick())?.text).toContain("完整文件");

        await view.rerender({ ...base, diff: pickableDiff({ binary: true }), fullFile: false });
        expect((await pick())?.text).toContain("二进制");

        await view.rerender({ ...base, diff: pickableDiff({ truncated: true, complete: false }), fullFile: false });
        expect((await pick())?.text).toContain("截断");

        const whole: DiffLine[] = [
          { kind: "meta", text: "new file mode 100644", oldNo: null, newNo: null, hunkIndex: null },
          { kind: "hunk", text: "@@ -0,0 +1,1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
          { kind: "add", text: "+only", oldNo: null, newNo: 1, hunkIndex: 0 },
        ];
        await view.rerender({ ...base, diff: pickableDiff({ lines: whole }), fullFile: false });
        expect((await pick())?.text).toContain("文件本身");

        await view.rerender({ ...base, diff: pickableDiff(), fullFile: false, readOnly: true });
        expect(await diffTool("选择行")).toBeNull();
      }],
      ["空白过滤打开时清空行选，隐藏的块不会被写进暂存", async () => {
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
        await useDiffTool("选择行");
        await fireEvent.click(screen.getByRole("button", { name: "选择新增第 2 行" }));
        expect(document.querySelector("[data-line-count]")?.textContent).toContain("1");

        await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
        await fireEvent.click(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /^比对规则/ }));
        await fireEvent.click(within(screen.getByRole("dialog", { name: "差异工具" })).getByRole("option", { name: /忽略纯空白改动/ }));
        await tick();
        // 可见行集合变了：选择与选行模式一起失效，看不见的行不会被写入。
        expect(document.querySelector("[data-line-count]")).toBeNull();
        expect(document.querySelector("[data-line-pick]")).toBeNull();
      }],
      ["选行后只把选中的行身份交给后端，并采用返回的快照", async () => {
        mocks.stageLines.mockResolvedValue({ ...snapshot, generation: 5 });
        renderApp();
        await openRepo();
        await waitFor(() => expect(document.querySelector("[data-diff-row]")).toBeTruthy());
        expect((await diffTool("选择行"))?.disabled).toBe(false);
        await useDiffTool("选择行");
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
      }],
      ["行选失败只说明原因：草稿保留，暂存区不动", async () => {
        mocks.stageLines.mockRejectedValue({
          code: "stale_patch",
          message: "差异已变化，未应用过期的行。",
          generation: 5,
        });
        renderApp();
        await openRepo();
        const composer = () => document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
        await fireEvent.input(composer(), { target: { value: "保留的说明" } });
        await useDiffTool("选择行");
        await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-line-pick]")!);
        await fireEvent.click(screen.getByRole("button", { name: "暂存选中行" }));
        expect((await screen.findAllByText(/差异已变化/)).length).toBeGreaterThan(0);
        expect(composer().value).toBe("保留的说明");
        expect(mocks.stageFiles).not.toHaveBeenCalled();
        expect(mocks.unstageFiles).not.toHaveBeenCalled();
      }],
      ["写入进行中时暂存选中行按钮禁用，返回后按新快照刷新", async () => {
        const pending: { resolve: ((value: unknown) => void) | null } = { resolve: null };
        mocks.stageLines.mockImplementation(
          () =>
            new Promise<unknown>((done) => {
              pending.resolve = done;
            }),
        );
        renderApp();
        await openRepo();
        await useDiffTool("选择行");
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
      }],
    ]);
  }, 6 * STEP_TIMEOUT);
});

describe("差异逐行选择交互：Shift 连选与 Esc 退出", () => {
  beforeEach(() => resetDiffPrefs());

  it("按块与按行放弃要确认、防过期并说明受阻原因", async () => {
    await runSteps([
      ["点击可操作行的行号列直接进入选行模式并支持 Shift 连选，且支持按块/按行放弃确认与防过期", async () => {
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
        expect((await diffTool("选择行"))?.on).toBe(true);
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
      }],
      ["右键菜单提供「放弃选中行」并复用确认框，未选行或受阻时给出明确中文原因", async () => {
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
      }],
    ]);
  }, 2 * STEP_TIMEOUT);
});
