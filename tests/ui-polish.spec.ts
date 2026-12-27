import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

const windowMocks = vi.hoisted(() => ({
  isWindowMaximized: vi.fn(async () => false),
  watchWindowMaximized: vi.fn(async (_handler: (value: boolean) => void) => () => {}),
}));

const coreInvokeMock = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => undefined),
);

vi.mock("@tauri-apps/api/core", () => ({
  invoke: coreInvokeMock,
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
import StashPanel from "../src/lib/components/StashPanel.svelte";
import type { OpenedRepository, StashState } from "../src/lib/types";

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

afterEach(() => {
  vi.restoreAllMocks();
});

it("储藏恢复并删除：冲突保留记录，读取失败不冒充为空", async () => {
  await runSteps([
    ["支持记录筛选、展开预览已跟踪与未跟踪文件及只读差异，以及恢复并删除（含冲突保留记录）", async () => {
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
      expect(await screen.findByLabelText("未跟踪")).toBeTruthy();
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
    }],
    ["读取失败不冒充「没有可保存的改动」：摘要、保存按钮与记录区都说明失败，并可就地重新读取", async () => {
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
    }],
  ]);
}, 2 * STEP_TIMEOUT);
