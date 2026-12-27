import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import { openSubmenu } from "./helpers/menu";
import type { DiffLine, DiffResponse, FileChange, StatusSnapshot } from "../src/lib/types";
import { commitScope, groupFiles } from "../src/lib/labels";

const repoPath = "C:/work/demo";

const branch = {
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
};

function change(path: string, staged: FileChange["staged"], unstaged: FileChange["unstaged"], extra: Partial<FileChange> = {}): FileChange {
  return { path, originalPath: null, staged, unstaged, untracked: false, unmerged: false, ...extra };
}

const files: FileChange[] = [
  change("src/App.svelte", "none", "modified"),
  change("src/app.css", "modified", "none"),
  change("notes/todo.log", "none", "none", { untracked: true }),
  change("src/merge.ts", "unmerged", "unmerged", { unmerged: true }),
];

const snapshot: StatusSnapshot = { generation: 4, branch, files };

function diffFor(path: string, staged: boolean): DiffResponse {
  const lines: DiffLine[] = [
    { kind: "hunk", text: "@@ -1,2 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
    { kind: "context", text: " keep", oldNo: 1, newNo: 1, hunkIndex: 0 },
    { kind: "del", text: "-const a = 1;", oldNo: 2, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+const a = 2;", oldNo: null, newNo: 2, hunkIndex: 0 },
  ];
  return {
    generation: 4,
    path,
    staged,
    binary: false,
    text: null,
    summary: "",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "s",
    hunks: [{ index: 0, header: "@@ -1,2 +1,2 @@", complete: true, stageable: true, startLine: 0, lineCount: 4 }],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

const mocks = vi.hoisted(() => {
  const names = [
    "getSettings", "openRepository", "addRepository", "createRepository", "closeRepository", "forgetRecent",
    "refreshStatus", "loadDiff", "stageFiles", "unstageFiles", "stageHunks", "commitChanges", "commitAndPush",
    "fetchRemote", "pullFastForward", "pushBranch", "publishBranch", "associateUpstream", "mergeSession",
    "saveDraft", "setTheme", "setPanelWidths", "cancelReads", "historyPage", "commitDetail", "commitFileDiff",
    "fileHistory", "discardChanges", "undoCommit", "detectGit", "setGitExecutable", "clearGitExecutable",
    "cloneRepository", "remoteState", "branchState", "tagState", "stashState", "measureProbe", "measureSample",
    "measureFinish", "measureWait", "revealPath", "openPath", "ignorePath", "listenEvent", "pickDirectory", "pickFile",
    "repositoryDirectory", "repositoryFileContent", "repositoryContentSearch", "filePreview",
  ];
  return Object.fromEntries(names.map((name) => [name, vi.fn()])) as Record<string, ReturnType<typeof vi.fn>>;
});

vi.mock("../src/lib/api", () => ({
  api: { ...mocks },
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";

const writeText = vi.fn(async () => {});

async function openRepo() {
  render(App);
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
}

function row(path: string): HTMLElement {
  const name = path.split("/").pop() ?? path;
  const found = [...document.querySelectorAll<HTMLElement>(".file-row")].find((element) => element.querySelector(".fn")?.textContent === name);
  if (!found) throw new Error(`没有 ${path} 这一行`);
  return found;
}

async function rightClick(element: Element) {
  await fireEvent.contextMenu(element, { clientX: 200, clientY: 150 });
  return screen.getByRole("menu");
}

const manyFiles: FileChange[] = [
  change("src/App.svelte", "none", "modified"),
  change("src/app.css", "none", "modified"),
  change("src/util.ts", "none", "modified"),
  change("src/merge.ts", "unmerged", "unmerged", { unmerged: true }),
];

async function selectThree() {
  await openRepo();
  await waitFor(() => expect(document.querySelector('.file-row[aria-selected="true"]')).toBeTruthy());
  await fireEvent.click(row("src/App.svelte"));
  await fireEvent.click(row("src/app.css"), { ctrlKey: true });
  await fireEvent.click(row("src/merge.ts"), { ctrlKey: true });
  await waitFor(() => expect(document.querySelectorAll('.file-row[aria-selected="true"]')).toHaveLength(3));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  mocks.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
    recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
    settingsWarning: null,
  });
  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.openRepository.mockResolvedValue({ summary: { name: "demo", path: repoPath }, generation: 4, snapshot, draft: "", watchDegraded: false });
  mocks.refreshStatus.mockResolvedValue(snapshot);
  mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => diffFor(path, staged));
  mocks.mergeSession.mockResolvedValue({ generation: 4, operation: "none", canContinue: false, canAbort: false, source: null, target: "main", headOid: null, conflicts: [], unresolved: 0, note: "", snapshot });
  mocks.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.saveDraft.mockResolvedValue(undefined);
  mocks.revealPath.mockResolvedValue(undefined);
  mocks.openPath.mockResolvedValue(undefined);
  mocks.repositoryDirectory.mockImplementation(async (_repo: string, relative: string, _ignored: boolean, generation: number) => {
    const entry = (path: string, kind: "file" | "directory") => ({
      name: path.split("/").pop() ?? path,
      path,
      kind,
      ignored: false,
      size: kind === "file" ? 12 : null,
      error: null,
    });
    if (relative === "") return { generation, path: "", entries: [entry("src", "directory"), entry("notes", "directory")], errors: [] };
    if (relative === "src") return { generation, path: "src", entries: [entry("src/App.svelte", "file"), entry("src/app.css", "file"), entry("src/merge.ts", "file")], errors: [] };
    if (relative === "notes") return { generation, path: "notes", entries: [entry("notes/todo.log", "file")], errors: [] };
    return { generation, path: relative, entries: [], errors: [] };
  });
  mocks.repositoryFileContent.mockResolvedValue({ generation: 4, path: "src/App.svelte", size: 12, truncated: false, binary: false, encoding: "utf-8", text: "x", lines: 1 });
  mocks.ignorePath.mockResolvedValue({
    snapshot: { ...snapshot, generation: 5, files: files.filter((file) => !file.untracked) },
    note: "已把规则写入 .gitignore。这次修改会出现在改动列表里。",
  });
  mocks.discardChanges.mockImplementation(async (_repo: string, paths: string[], confirm: boolean) => ({
    generation: 4,
    wrote: confirm,
    boundary: "确认只影响所选文件。取消不写入。",
    snapshot,
    files: paths.map((path) => ({ path, originalPath: null, staged: "none", unstaged: "modified", untracked: false, impact: "回到当前提交。", recovery: "不能找回。" })),
  }));
});

afterEach(() => {
  document.body.innerHTML = "";
});

/** 多选文件：仓库里有多个改动，暂存会推进代次。 */
function prepareManyFiles() {
  const many = { ...snapshot, files: manyFiles };
  mocks.openRepository.mockResolvedValue({ summary: { name: "demo", path: repoPath }, generation: 4, snapshot: many, draft: "", watchDegraded: false });
  mocks.refreshStatus.mockResolvedValue(many);
  let generation = 4;
  mocks.stageFiles.mockImplementation(async (_repo: string, paths: string[]) => {
    generation += 1;
    return { ...many, generation, files: manyFiles.filter((file) => !paths.includes(file.path)) };
  });
}

it("文件批量操作：列出影响，中途失败，代次推进与有限重试", async () => {
  await runSteps([
    ["冲突文件单独成组，不再同时出现在未暂存和已暂存里；已暂存数与提交范围一致", () => {
      const groups = groupFiles(files);
      expect(groups.conflicted.map((file) => file.path)).toEqual(["src/merge.ts"]);
      expect(groups.unstaged.map((file) => file.path)).toEqual(["src/App.svelte", "notes/todo.log"]);
      expect(groups.staged.map((file) => file.path)).toEqual(["src/app.css"]);
      expect(commitScope("main", files).paths).toHaveLength(groups.staged.length);
    }],
    ["右键已选文件作用于全部选中，冲突文件排除并说明，未选中的文件不动，复制与导出补丁收进子菜单", async () => {
      prepareManyFiles();
      await selectThree();
      const menu = await rightClick(row("src/app.css"));
      expect(menu.textContent).toContain("已选 3 个文件");
      expect(menu.textContent).toContain("已排除 1 个冲突文件");
      const copySub = await openSubmenu(menu, "复制");
      expect(within(copySub).getByRole("menuitem", { name: "相对路径" })).toBeTruthy();
      expect(within(menu).getByRole("menuitem", { name: /导出所选 2 个文件的补丁/ })).toBeTruthy();
      expect(within(menu).queryByRole("menuitem", { name: "更多" })).toBeNull();
      await fireEvent.click(within(menu).getByRole("menuitem", { name: /暂存 2 个文件/ }));
      await waitFor(() => expect(mocks.stageFiles).toHaveBeenCalledTimes(2));
      expect(mocks.stageFiles.mock.calls.map((call) => call[1])).toEqual([["src/App.svelte"], ["src/app.css"]]);
    }],
    ["放弃先列出全部影响，取消不写入，冲突文件不在清单里", async () => {
      prepareManyFiles();
      await selectThree();
      const menu = await rightClick(row("src/App.svelte"));
      await fireEvent.click(within(menu).getByRole("menuitem", { name: /放弃 2 个文件的更改/ }));
      const dialog = await screen.findByRole("dialog", { name: "放弃文件修改" });
      expect(mocks.discardChanges).toHaveBeenLastCalledWith(repoPath, ["src/App.svelte", "src/app.css"], false, 4, expect.any(Number));
      expect(dialog.textContent).toContain("src/App.svelte");
      expect(dialog.textContent).toContain("src/app.css");
      expect(dialog.textContent).not.toContain("src/merge.ts");
      await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "放弃文件修改" })).toBeNull());
      expect(mocks.discardChanges.mock.calls.some((call) => call[2] === true)).toBe(false);
      expect(document.querySelectorAll('.file-row[aria-selected="true"]')).toHaveLength(3);
    }],
    ["中途失败说明是哪个文件，已成功的保留，其余继续", async () => {
      prepareManyFiles();
      mocks.stageFiles
        .mockRejectedValueOnce({ code: "git", message: "索引被锁定" })
        .mockImplementationOnce(async () => ({ ...snapshot, generation: 5, files: manyFiles.filter((file) => file.path !== "src/app.css") }));
      await selectThree();
      const menu = await rightClick(row("src/app.css"));
      await fireEvent.click(within(menu).getByRole("menuitem", { name: /暂存 2 个文件/ }));
      const toast = await waitFor(() => {
        const element = document.querySelector(".toast.error");
        expect(element).toBeTruthy();
        return element as HTMLElement;
      });
      expect(toast.textContent).toContain("已暂存 1 个文件");
      expect(toast.textContent).toContain("src/App.svelte：索引被锁定");
      expect(mocks.stageFiles).toHaveBeenCalledTimes(2);
    }],
    ["批量暂存时监视器推进 generation，后续文件分别重试且只写一次", async () => {
      prepareManyFiles();
      let backend = 4;
      const written: string[] = [];
      mocks.stageFiles.mockImplementation(async (_repo: string, paths: string[], generation: number) => {
        if (generation !== backend) throw { code: "stale", message: "仓库状态已变化。", generation: backend };
        written.push(...paths);
        // 下一次写入开始前，监视器已把代次推进到本次返回值之后。
        const settled = backend++;
        return { ...snapshot, generation: settled, files: manyFiles.filter((file) => !written.includes(file.path)) };
      });
      await selectThree();
      await fireEvent.click(row("src/util.ts"), { ctrlKey: true });
      const menu = await rightClick(row("src/app.css"));
      await fireEvent.click(within(menu).getByRole("menuitem", { name: /暂存 3 个文件/ }));
      await waitFor(() => expect(written).toEqual(["src/App.svelte", "src/app.css", "src/util.ts"]), { timeout: 3000 });
      await waitFor(() => expect(screen.getByRole("button", { name: "刷新工作区" })).toHaveProperty("disabled", false), { timeout: 3000 });
      expect(mocks.stageFiles.mock.calls.length, "第 2、3 个文件各被 stale 拒绝一次").toBe(5);
      expect(document.querySelector(".toast.error")).toBeNull();
    }],
    ["stale 只重试当前文件，连续 6 次后才停下并说明，已成功的保留", async () => {
      prepareManyFiles();
      let attempts = 0;
      mocks.stageFiles.mockImplementation(async (_repo: string, paths: string[]) => {
        if (paths[0] === "src/App.svelte") return { ...snapshot, generation: 5, files: manyFiles.filter((file) => file.path !== "src/App.svelte") };
        attempts += 1;
        throw { code: "stale", message: "仓库状态已变化", generation: 5 + attempts };
      });
      await selectThree();
      await fireEvent.click(row("src/util.ts"), { ctrlKey: true });
      const menu = await rightClick(row("src/app.css"));
      await fireEvent.click(within(menu).getByRole("menuitem", { name: /暂存 3 个文件/ }));
      await waitFor(() => expect(document.querySelector(".toast.error")?.textContent).toContain("1 个文件未处理"));
      expect(attempts, "首次加 6 次重试").toBe(7);
      const text = document.querySelector(".toast.error")?.textContent ?? "";
      expect(text).toContain("已暂存 1 个文件");
      expect(text).toContain("src/app.css：仓库状态持续变化，重试 6 次后停止");
    }],
    ["没有新 generation 的 stale 不盲目重试", async () => {
      prepareManyFiles();
      mocks.stageFiles.mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化" });
      await selectThree();
      const menu = await rightClick(row("src/app.css"));
      await fireEvent.click(within(menu).getByRole("menuitem", { name: /暂存 2 个文件/ }));
      await waitFor(() => expect(document.querySelector(".toast.error")?.textContent).toContain("1 个文件未处理"));
      expect(mocks.stageFiles).toHaveBeenCalledTimes(1);
    }],
  ]);
}, 7 * STEP_TIMEOUT);
