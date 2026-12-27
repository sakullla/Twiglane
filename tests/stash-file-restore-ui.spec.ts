import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";
import type {
  DiffResponse,
  OpenedRepository,
  StashDetail,
  StashRecord,
  StashRestoreFilePreview,
  StashRestoreFileResult,
  StashState,
} from "../src/lib/types";

const api = vi.hoisted(() => ({
  stashState: vi.fn(),
  stashDetail: vi.fn(),
  stashFileDiff: vi.fn(),
  stashRestoreFilePreview: vi.fn(),
  stashRestoreFile: vi.fn(),
  saveStash: vi.fn(),
  applyStash: vi.fn(),
  popStash: vi.fn(),
  deleteStash: vi.fn(),
  stashBranch: vi.fn(),
  exportPatch: vi.fn(),
  applyPatchPreview: vi.fn(),
  applyPatch: vi.fn(),
  readPatchFile: vi.fn(),
}));

const remoteHasCapability = vi.hoisted(() => vi.fn<(key: string, cap: string) => boolean>(() => true));
const remoteHasFeature = vi.hoisted(() => vi.fn<(key: string, feat: string) => boolean>(() => true));
const savePatchFile = vi.hoisted(() => vi.fn());
const pickPatchFile = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api,
  remoteHasCapability,
  remoteHasFeature,
  savePatchFile,
  pickPatchFile,
}));

import { resetDiffPrefs } from "../src/lib/diff-prefs.svelte";
import StashInlineView from "../src/lib/components/StashInlineView.svelte";
import StashPanel from "../src/lib/components/StashPanel.svelte";

const STASH_OID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PARENT_OID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeSnapshot(generation = 4) {
  return {
    generation,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: PARENT_OID,
      upstream: null,
      ahead: 0,
      behind: 0,
      liveRemoteChecked: false,
      remoteCheckedAtMs: null,
      remoteCheckStale: false,
    },
    files: [],
  };
}

function makeOpened(path = "/repo", generation = 4): OpenedRepository {
  return {
    summary: { name: "demo", path },
    generation,
    snapshot: makeSnapshot(generation),
    draft: "",
    watchDegraded: false,
  };
}

const RECORD: StashRecord = {
  oid: STASH_OID,
  message: "实验草稿",
  committedAt: 1_700_000_000,
  parentOid: PARENT_OID,
};

function makeStashState(generation = 4, records: StashRecord[] = [RECORD]): StashState {
  return {
    generation,
    preview: {
      trackedCount: 1,
      untrackedCount: 0,
      ignoredCount: 0,
      trackedPaths: ["src/app.ts"],
      untrackedPaths: [],
      ignoredPaths: [],
      includeUntracked: false,
      canSave: true,
      summary: "将保存 1 个已跟踪文件。",
    },
    records,
    snapshot: makeSnapshot(generation),
  };
}

const DETAIL: StashDetail = {
  generation: 4,
  oid: STASH_OID,
  message: RECORD.message,
  committedAt: RECORD.committedAt,
  files: [
    { path: "src/app.ts", originalPath: null, status: "modified", untracked: false, additions: 2, deletions: 1, binary: false },
    { path: "notes/draft.md", originalPath: null, status: "added", untracked: true, additions: 3, deletions: 0, binary: false },
  ],
};

function makeDiff(path: string, generation = 4): DiffResponse {
  return {
    generation,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "修改",
    additions: 1,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: false, startLine: 0, lineCount: 2 }],
    lines: [
      { kind: "hunk", text: "@@ -1,1 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "const x = 1;", oldNo: null, newNo: 2, hunkIndex: 0 },
    ],
    offset: 0,
    totalLines: 2,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDiffPrefs();
  remoteHasCapability.mockReturnValue(true);
  remoteHasFeature.mockReturnValue(true);
  api.stashState.mockResolvedValue(makeStashState());
  api.stashDetail.mockResolvedValue(DETAIL);
  api.stashFileDiff.mockImplementation(async (_repo: string, _oid: string, filePath: string) => makeDiff(filePath));
});

afterEach(() => {
  resetDiffPrefs();
  cleanup();
});

it("储藏单文件恢复：旧范围只读，过期不自动写，覆盖警示", async () => {
  await runSteps([
    ["仓库代次推进后旧范围只读，回车和按钮都不能越过未完成或失败的预览", async () => {
      const props = {
        opened: makeOpened(), disabled: false, nextId: () => 7,
        onGeneration: vi.fn(), onSnapshot: vi.fn(), onFailure: vi.fn(), onNotice: vi.fn(), onOpenChanges: vi.fn(),
      };
      const { rerender } = render(StashPanel, { props });
      const input = screen.getByLabelText("临时保存说明");
      const save = await screen.findByRole("button", { name: /临时保存 1 个文件/ }) as HTMLButtonElement;
      await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      expect(api.saveStash).not.toHaveBeenCalled();
      let reject!: (reason: Error) => void;
      api.stashState.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
      await rerender({ ...props, opened: makeOpened("/repo", 5) });
      expect(save.disabled).toBe(true);
      await fireEvent.keyDown(input, { key: "Enter" });
      expect(api.saveStash).not.toHaveBeenCalled();
      reject(new Error("读取范围失败"));
      await waitFor(() => expect(save.title).toContain("已过期"));
      await fireEvent.keyDown(input, { key: "Enter" });
      expect(api.saveStash).not.toHaveBeenCalled();
      api.stashState.mockResolvedValue(makeStashState(5));
      await fireEvent.click(document.querySelector("[data-stash-reload]")!);
      await waitFor(() => expect(save.disabled).toBe(false));
      api.saveStash.mockResolvedValue({ state: makeStashState(6), note: "已保存。" });
      await fireEvent.keyDown(input, { key: "Enter" });
      expect(api.saveStash).toHaveBeenCalledWith("/repo", false, "", 5, 7);
    }],
    ...(["工作台", "经典"] as const).map((layout): Step => [
      `${layout} 在恢复确认过期后不自动写入新代次，也不能再次提交旧确认`,
      async () => {
        api.stashRestoreFilePreview.mockResolvedValue({
          generation: 4, stashOid: STASH_OID, path: "src/app.ts", untracked: false,
          action: "write", worktreeExists: true, worktreeDirty: true, stagedDirty: false,
          willOverwriteWorktree: true, note: "写回 src/app.ts。",
        });
        api.stashRestoreFile.mockRejectedValue({ code: "stale", generation: 5, message: "状态已变化" });
        const onWriting = vi.fn();
        const props = {
          opened: makeOpened(), disabled: false, nextId: () => 7,
          onGeneration: vi.fn(), onSnapshot: vi.fn(), onFailure: vi.fn(), onNotice: vi.fn(), onOpenChanges: vi.fn(),
        };
        if (layout === "工作台") {
          render(StashInlineView, { props: { ...props, stash: RECORD, onWriting } });
        } else {
          render(StashPanel, { props });
          await fireEvent.click(await screen.findByRole("button", { name: /预览临时保存 aaaaaaa 内容/ }));
        }
        const file = await screen.findByRole("button", { name: /app\.ts/ });
        await fireEvent.contextMenu(file, { clientX: 80, clientY: 120 });
        await fireEvent.click(await screen.findByRole("menuitem", { name: "恢复此文件到工作区…" }));
        const dialog = await screen.findByRole("dialog", { name: /恢复.*工作区/ });
        const confirm = within(dialog).getByRole("button", { name: "恢复到工作区" }) as HTMLButtonElement;
        await fireEvent.click(confirm);
        await waitFor(() => expect(props.onFailure).toHaveBeenCalledOnce());
        expect(api.stashRestoreFile).toHaveBeenCalledOnce();
        expect(api.stashRestoreFile).toHaveBeenCalledWith("/repo", STASH_OID, "src/app.ts", false, 4, 7);
        expect(props.onSnapshot).not.toHaveBeenCalled();
        expect(confirm.getAttribute("aria-disabled")).toBe("true");
        expect(dialog.textContent).toContain("重新预览文件");
        await fireEvent.click(confirm);
        expect(api.stashRestoreFile).toHaveBeenCalledOnce();
        if (layout === "工作台") expect(onWriting.mock.calls).toEqual([[true], [false]]);
      },
    ]),
    ["即使未传 onOpenExternalDiff，预览文件行右键菜单与差异工具栏均提供「恢复此文件到工作区…」并完成覆盖警示与恢复", async () => {
      const previewRes: StashRestoreFilePreview = {
        generation: 5,
        stashOid: STASH_OID,
        path: "src/app.ts",
        untracked: false,
        action: "write",
        worktreeExists: true,
        worktreeDirty: true,
        stagedDirty: false,
        willOverwriteWorktree: true,
        note: "将用储藏版本写回 src/app.ts。",
      };
      api.stashRestoreFilePreview
        .mockRejectedValueOnce({ code: "stale", message: "stale", generation: 5 })
        .mockResolvedValue(previewRes);

      const restoreRes: StashRestoreFileResult = {
        generation: 6,
        stashOid: STASH_OID,
        path: "src/app.ts",
        untracked: false,
        action: "write",
        note: "已从临时保存恢复 src/app.ts 到工作区（原储藏记录已保留）。",
        snapshot: makeSnapshot(6),
      };
      api.stashRestoreFile.mockResolvedValue(restoreRes);

      const onSnapshot = vi.fn();
      const onNotice = vi.fn();
      const onGeneration = vi.fn();

      render(StashPanel, {
        props: {
          opened: makeOpened(),
          disabled: false,
          nextId: () => 7,
          onGeneration,
          onSnapshot,
          onFailure: vi.fn(),
          onNotice,
          onOpenChanges: vi.fn(),
        },
      });

      await fireEvent.click(await screen.findByRole("button", { name: /预览临时保存 aaaaaaa 内容/ }));
      const fileBtn = await screen.findByRole("button", { name: /app\.ts/ });

      // 未传 onOpenExternalDiff 时，右键菜单仍然可用且包含「恢复此文件到工作区…」
      await fireEvent.contextMenu(fileBtn, { clientX: 80, clientY: 120 });
      const ctxMenu = await screen.findByRole("menu", { name: "app.ts 的操作" });
      expect(within(ctxMenu).getByRole("menuitem", { name: "恢复此文件到工作区…" })).toBeTruthy();

      // 从菜单触发预览（验证 1 次 stale 重试）
      await fireEvent.click(within(ctxMenu).getByRole("menuitem", { name: "恢复此文件到工作区…" }));
      const confirmDialog = await screen.findByRole("dialog", { name: "恢复文件到工作区" });
      expect(api.stashRestoreFilePreview).toHaveBeenCalledTimes(2);
      expect(confirmDialog.textContent).toContain("src/app.ts");
      expect(confirmDialog.textContent).toContain("写回工作区");
      expect(confirmDialog.textContent).toContain("未提交改动");
      expect(confirmDialog.textContent).toContain("原临时保存记录会保持完整");

      // 取消不写入
      await fireEvent.click(within(confirmDialog).getByRole("button", { name: "取消" }));
      expect(api.stashRestoreFile).not.toHaveBeenCalled();

      // 从预览差异工具栏按钮触发并确认
      const toolbarBtn = document.querySelector<HTMLButtonElement>("[data-stash-restore-file]")!;
      await fireEvent.click(toolbarBtn);
      const confirmDialog2 = await screen.findByRole("dialog", { name: "恢复文件到工作区" });
      await fireEvent.click(within(confirmDialog2).getByRole("button", { name: "恢复到工作区" }));

      await waitFor(() =>
        expect(api.stashRestoreFile).toHaveBeenCalledWith("/repo", STASH_OID, "src/app.ts", false, 5, 7),
      );
      expect(onSnapshot).toHaveBeenCalledWith(restoreRes.snapshot);
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("src/app.ts"));
      // 原储藏记录仍在列表中
      expect(screen.getByText("实验草稿")).toBeTruthy();
    }],
    ["单文件恢复遇到 delete 动作展示「删除工作区文件」；遇到进行中操作阻止确认", async () => {
      api.stashRestoreFilePreview.mockResolvedValueOnce({
        generation: 4,
        stashOid: STASH_OID,
        path: "src/app.ts",
        untracked: false,
        action: "delete",
        worktreeExists: true,
        worktreeDirty: false,
        stagedDirty: false,
        willOverwriteWorktree: true,
        note: "此文件在该储藏中被删除。",
      } satisfies StashRestoreFilePreview);

      render(StashPanel, {
        props: {
          opened: makeOpened(),
          disabled: false,
          nextId: () => 8,
          onGeneration: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          onOpenChanges: vi.fn(),
        },
      });

      await fireEvent.click(await screen.findByRole("button", { name: /预览临时保存 aaaaaaa 内容/ }));
      await waitFor(() => expect(document.querySelector("[data-stash-restore-file]")).toBeTruthy());

      await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-stash-restore-file]")!);
      const delDialog = await screen.findByRole("dialog", { name: "恢复文件到工作区" });
      expect(delDialog.textContent).toContain("删除工作区文件");
      await fireEvent.click(within(delDialog).getByRole("button", { name: "取消" }));

      // 后端以 git_operation_active 阻断
      api.stashRestoreFilePreview.mockRejectedValueOnce({
        code: "git_operation_active",
        message: "仓库存在进行中的合并，无法恢复文件。",
      });
      await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-stash-restore-file]")!);
      const blockedDialog = await screen.findByRole("dialog", { name: "恢复文件到工作区" });
      expect(blockedDialog.textContent).toContain("仓库存在进行中的合并，无法恢复文件。");
      const submitBtn = within(blockedDialog).getByRole("button", { name: "恢复到工作区" }) as HTMLButtonElement;
      expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
      await fireEvent.click(submitBtn);
      expect(api.stashRestoreFile).not.toHaveBeenCalled();
    }],
  ]);
}, 5 * STEP_TIMEOUT);
