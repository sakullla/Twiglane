import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { DiffLine, DiffResponse, FileChange, StatusSnapshot } from "../src/lib/types";

/* App 级夹具：只盯本轮改动涉及的就地反馈与写入边界，真实 api 由 vi.mock 顶替。 */
const repoPath = "C:/work/demo";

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

function change(path: string, staged: FileChange["staged"], unstaged: FileChange["unstaged"]): FileChange {
  return { path, originalPath: null, staged, unstaged, untracked: false, unmerged: false };
}

const changes: FileChange[] = [change("src/App.svelte", "modified", "none")];
const snapshot: StatusSnapshot = { generation: 4, branch, files: changes };

const discardPreview = {
  generation: 4,
  wrote: false,
  boundary: "取消不写入。",
  snapshot,
  files: [
    {
      path: "src/App.svelte",
      originalPath: null,
      staged: "modified" as const,
      unstaged: "none" as const,
      untracked: false,
      impact: "已暂存的修改会回到当前提交。",
      recovery: "放弃后 Git 不保留这份未提交内容。",
    },
  ],
};

function diffFor(path: string, staged: boolean): DiffResponse {
  const lines: DiffLine[] = Array.from({ length: 6 }, (_, index) => ({
    kind: "context" as const,
    text: ` row-${index}`,
    oldNo: index + 1,
    newNo: index + 1,
    hunkIndex: 0,
  }));
  return {
    generation: 4,
    path,
    staged,
    binary: false,
    text: null,
    summary: "6 行上下文。",
    additions: 0,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,6 +1,6 @@", complete: true, stageable: true, startLine: 0, lineCount: lines.length }],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  openRepository: vi.fn(),
  refreshStatus: vi.fn(),
  loadDiff: vi.fn(),
  commitChanges: vi.fn(),
  commitAndPush: vi.fn(),
  fetchRemote: vi.fn(),
  pushBranch: vi.fn(),
  discardChanges: vi.fn(),
  addRepository: vi.fn(),
  mergeSession: vi.fn(),
  remoteState: vi.fn(),
  saveDraft: vi.fn(),
  setTheme: vi.fn(),
  setPanelWidths: vi.fn(),
  cancelReads: vi.fn(),
  measureProbe: vi.fn(),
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

async function openRepo() {
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
  await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: {
      available: true,
      path: "git",
      version: "2.49.0",
      overridden: false,
      belowBaseline: false,
      message: "Git 2.49.0 可用",
    },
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
  mocks.remoteState.mockResolvedValue({ generation: 4, remotes: [], snapshot });
  mocks.saveDraft.mockResolvedValue(undefined);
  mocks.setTheme.mockResolvedValue(undefined);
  mocks.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
  mocks.cancelReads.mockResolvedValue(undefined);
  mocks.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
});

afterEach(() => cleanup());

it("提交与同步：推送失败只重推，提交失败保留草稿，确认层阻止切仓", async () => {
  await runSteps([
    ["推送失败保留本地提交结果，重试只推送且不会再次提交", async () => {
      mocks.commitAndPush.mockResolvedValueOnce({
        committed: true,
        pushed: false,
        retryPush: true,
        oid: "abcdef1234567",
        branch: "main",
        summary: "已提交 abcdef1",
        pushError: "远程不可达。",
        generation: 5,
        snapshot: { ...snapshot, generation: 5, files: [] },
      });
      let finishPush: (value: StatusSnapshot) => void = () => {};
      mocks.pushBranch.mockImplementation(() => new Promise((resolve) => (finishPush = resolve)));
      render(App);
      await openRepo();
      const summary = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
      await fireEvent.input(summary, { target: { value: "提交并推送" } });
      await fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));

      const row = await waitFor(() => {
        const node = document.querySelector<HTMLElement>("[data-push-error]");
        expect(node, "推送失败要留在提交区").toBeTruthy();
        return node!;
      });
      expect(row.textContent).toContain("推送失败");
      expect(row.textContent).toContain("本地提交 abcdef1 已完成");
      expect(row.textContent).toContain("不会再次提交");
      // R16：推送失败只在提交区就地说明一处，不再额外弹出重复的错误通知。
      expect(document.querySelector(".toast.error"), "推送失败不重复弹出错误通知").toBeNull();
      expect(mocks.commitAndPush).toHaveBeenCalledTimes(1);
      expect(document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")?.value, "本地提交成功后草稿清空").toBe("");

      const retry = screen.getByRole("button", { name: "重试推送" });
      const first = fireEvent.click(retry);
      const second = fireEvent.click(retry);
      await Promise.all([first, second]);
      expect(mocks.pushBranch, "写入在途时重复触发只启动一次").toHaveBeenCalledTimes(1);
      expect(mocks.commitAndPush, "重试推送不重复本地提交").toHaveBeenCalledTimes(1);
      expect(document.querySelector(".toast.ok .toast-text")?.textContent).toContain("正在重试推送，不会再次提交");

      finishPush({ ...snapshot, generation: 6, files: [] });
      await waitFor(() => expect(document.querySelector("[data-push-error]")).toBeNull());
      expect(mocks.pushBranch).toHaveBeenLastCalledWith(repoPath, 5, expect.any(Number));
      expect(mocks.commitAndPush).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(document.querySelector(".toast.ok .toast-text")?.textContent).toContain("推送已完成。没有再次创建提交。"),
      );
    }],
    ["本地提交失败保留草稿与暂存，错误说明阶段和重试范围", async () => {
      mocks.commitChanges.mockRejectedValueOnce({
        code: "hook_rejected",
        message: "提交钩子拒绝了这次提交。",
      });
      render(App);
      await openRepo();
      const summary = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
      await fireEvent.input(summary, { target: { value: "保留的提交说明" } });
      await fireEvent.click(screen.getByRole("button", { name: "提交到本地" }));

      const inline = await waitFor(() => {
        const node = document.querySelector<HTMLElement>("[data-commit-error]");
        expect(node, "提交区要就地说明失败").toBeTruthy();
        return node!;
      });
      expect(inline.textContent).toContain("本地提交失败");
      expect(inline.textContent).toContain("提交钩子拒绝了这次提交");
      expect(inline.textContent).toContain("草稿和已暂存内容都已保留");
      expect(summary.value, "失败后说明仍可编辑").toBe("保留的提交说明");
      expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("本地提交失败");
      expect(mocks.commitChanges).toHaveBeenCalledTimes(1);
      // 暂存范围没有因为失败被清掉，按钮仍可重试。
      expect(screen.getByRole("button", { name: "提交到本地" }).hasAttribute("disabled")).toBe(false);
    }],
    ["放弃确认层打开时，拖放与命令面板都不能切换仓库", async () => {
      mocks.discardChanges.mockResolvedValueOnce(discardPreview);
      render(App);
      await openRepo();
      await fireEvent.click(screen.getByRole("button", { name: "更多提交操作" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "放弃所选文件修改" }));
      await screen.findByRole("dialog", { name: "放弃文件修改" });

      await waitFor(() =>
        expect(mocks.listenEvent.mock.calls.some(([name]) => name === "tauri://drag-drop")).toBe(true),
      );
      const drop = mocks.listenEvent.mock.calls.find(([name]) => name === "tauri://drag-drop")![1] as (
        payload: { paths: string[] },
      ) => void;
      drop({ paths: ["C:/other"] });
      await waitFor(() =>
        expect(document.querySelector(".toast.ok .toast-text")?.textContent).toContain("请先关闭当前对话框"),
      );
      expect(mocks.addRepository, "确认层打开时不通过拖放切换仓库").not.toHaveBeenCalled();

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, metaKey: true, bubbles: true }));
      await tick();
      expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "放弃文件修改" }), "确认层保持打开").toBeTruthy();
    }],
  ]);
}, 3 * STEP_TIMEOUT);
