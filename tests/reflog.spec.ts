import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { OpenedRepository, ReflogList, ReflogRestorePreview, ReflogRestoreResult } from "../src/lib/types";

const reflogList = vi.hoisted(() => vi.fn());
const reflogRestorePreview = vi.hoisted(() => vi.fn());
const reflogRestore = vi.hoisted(() => vi.fn());
const pushBranch = vi.hoisted(() => vi.fn());
const forcePushWithLease = vi.hoisted(() => vi.fn());
const historyPage = vi.hoisted(() => vi.fn());
const commitDetail = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { reflogList, reflogRestorePreview, reflogRestore, pushBranch, forcePushWithLease, historyPage, commitDetail },
}));

import ReflogModal from "../src/lib/components/ReflogModal.svelte";

const HEAD = "a".repeat(40);
const BEFORE = "b".repeat(40);

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  snapshot: {
    generation: 4,
    branch: {
      name: "feature",
      detached: false,
      unborn: false,
      headOid: HEAD,
      upstream: "origin/feature",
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

function list(extra: Partial<ReflogList> = {}): ReflogList {
  return {
    generation: 5,
    headOid: HEAD,
    branch: "feature",
    detached: false,
    entries: [
      { index: 0, oid: HEAD, action: "rebase", message: "rebase (finish): returning to refs/heads/feature", at: 1_700_000_100, summary: "feat-2" },
      { index: 1, oid: BEFORE, action: "checkout", message: "checkout: moving from main to feature", at: 1_700_000_000, summary: "feat-2" },
    ],
    truncated: false,
    ...extra,
  };
}

function preview(extra: Partial<ReflogRestorePreview> = {}): ReflogRestorePreview {
  return {
    generation: 5,
    target: BEFORE,
    headOid: HEAD,
    branch: "feature",
    dropped: [{ oid: "c".repeat(40), summary: "变基后的提交", authorName: "Ada", authoredAt: 1 }],
    droppedTruncated: false,
    recovered: [{ oid: BEFORE, summary: "变基前的提交", authorName: "Ada", authoredAt: 1 }],
    recoveredTruncated: false,
    canRestore: true,
    blocker: null,
    note: "将把 feature 恢复到 bbbbbbb（reset --keep）。未提交的内容无法通过操作记录找回；恢复不会推送。",
    localPaths: [],
    ...extra,
  };
}

function restored(): ReflogRestoreResult {
  return {
    generation: 6,
    previousHead: HEAD,
    headOid: BEFORE,
    branch: "feature",
    snapshot: { ...opened.snapshot, generation: 6, branch: { ...opened.snapshot.branch, headOid: BEFORE } },
  };
}

function props(extra: Record<string, unknown> = {}) {
  return {
    opened,
    disabled: false,
    nextId: () => 1,
    onClose: vi.fn(),
    onDone: vi.fn(),
    onGeneration: vi.fn(),
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

it("操作记录重置：再次确认，脏工作区阻断，HEAD 变化作废预览", async () => {
  await runSteps([
    ["恢复前必须再次确认；确认后用预览的目标与当前提交执行，且不推送", async () => {
      reflogList.mockResolvedValue(list());
      reflogRestorePreview.mockResolvedValue(preview());
      reflogRestore.mockResolvedValue(restored());
      const onDone = vi.fn();
      render(ReflogModal, props({ onDone }));

      const rows = await screen.findByRole("list", { name: "操作记录列表" });
      await fireEvent.click(within(rows).getAllByRole("button")[1]);
      const ask = await screen.findByRole("button", { name: /恢复到这一步/ });
      await waitFor(() => expect((ask as HTMLButtonElement).disabled).toBe(false));
      await fireEvent.click(ask);
      expect(reflogRestore, "第一次点击只进入确认").not.toHaveBeenCalled();
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("确认把 feature 恢复到 bbbbbbb");
      expect(alert.textContent).toContain("不再包含 1 个提交");

      // 返回不执行。
      await fireEvent.click(screen.getByRole("button", { name: "返回" }));
      expect(reflogRestore).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByRole("button", { name: /恢复到这一步/ }));
      await fireEvent.click(screen.getByRole("button", { name: /确认恢复/ }));
      await waitFor(() => expect(reflogRestore).toHaveBeenCalledWith("/repo", BEFORE, HEAD, 5, 1));
      await waitFor(() => expect(onDone).toHaveBeenCalledWith(restored()));
      expect(pushBranch).not.toHaveBeenCalled();
      expect(forcePushWithLease).not.toHaveBeenCalled();
    }],
    ["工作区有未提交改动时只说明原因并列出文件，不能恢复", async () => {
      reflogList.mockResolvedValue(list());
      reflogRestorePreview.mockResolvedValue(preview({
        canRestore: false,
        blocker: "reflog_dirty",
        note: "暂存区或工作区有 1 处未提交改动。请先提交或临时保存，未恢复。",
        localPaths: ["src/a.ts"],
        dropped: [],
        recovered: [],
      }));
      render(ReflogModal, props());
      const rows = await screen.findByRole("list", { name: "操作记录列表" });
      await fireEvent.click(within(rows).getAllByRole("button")[1]);
      await screen.findByText(/有 1 处未提交改动/);
      expect(screen.getByRole("list", { name: "未提交的改动" }).textContent).toContain("src/a.ts");
      const ask = screen.getByRole("button", { name: /恢复到这一步/ }) as HTMLButtonElement;
      expect(ask.disabled).toBe(true);
      await fireEvent.click(ask);
      expect(reflogRestore).not.toHaveBeenCalled();
    }],
    ["预览后 HEAD 已变化：不恢复，作废旧预览并重新读取列表", async () => {
      reflogList.mockResolvedValueOnce(list()).mockResolvedValueOnce(list({ generation: 7 }));
      reflogRestorePreview.mockResolvedValue(preview());
      reflogRestore.mockRejectedValue({ code: "reflog_head_changed", message: "当前提交在预览后已经变化，未恢复。", generation: 7 });
      const onDone = vi.fn();
      const onGeneration = vi.fn();
      render(ReflogModal, props({ onDone, onGeneration }));
      const rows = await screen.findByRole("list", { name: "操作记录列表" });
      await fireEvent.click(within(rows).getAllByRole("button")[1]);
      const ask = await screen.findByRole("button", { name: /恢复到这一步/ });
      await waitFor(() => expect((ask as HTMLButtonElement).disabled).toBe(false));
      await fireEvent.click(ask);
      await fireEvent.click(screen.getByRole("button", { name: /确认恢复/ }));
      await waitFor(() => expect(reflogList).toHaveBeenCalledTimes(2));
      expect(onDone).not.toHaveBeenCalled();
      expect(onGeneration).toHaveBeenCalledWith(7);
      expect(await screen.findByText(/没有恢复/)).toBeTruthy();
      expect(screen.queryByRole("region", { name: "恢复预览" })).toBeNull();
    }],
  ]);
}, 3 * STEP_TIMEOUT);
