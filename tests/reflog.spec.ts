import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

import HistoryPanel from "../src/lib/components/HistoryPanel.svelte";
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

describe("操作记录 modal", () => {
  it("列出动作、时间与提交；选中后预览两侧提交，并注明未提交内容无法找回、不推送", async () => {
    reflogList.mockResolvedValue(list());
    reflogRestorePreview.mockResolvedValue(preview());
    render(ReflogModal, props());

    const rows = await screen.findByRole("list", { name: "操作记录列表" });
    const entries = within(rows).getAllByRole("button");
    expect(entries).toHaveLength(2);
    expect(entries[0].textContent).toContain("变基");
    expect(entries[0].textContent).toContain("当前");
    expect(entries[1].textContent).toContain("切换");
    expect(entries[1].textContent).toContain("bbbbbbb");
    expect(entries[1].textContent).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    expect(reflogList).toHaveBeenCalledWith("/repo", 4, 1);
    expect(document.body.textContent).toContain("未提交的内容无法找回");
    expect(document.body.textContent).toContain("不会推送");
    expect(document.querySelector(".reflog-footnote")?.textContent).not.toContain("reset --keep");

    const restoreButton = screen.getByRole("button", { name: /恢复到这一步/ });
    expect((restoreButton as HTMLButtonElement).disabled, "未选中时不能恢复").toBe(true);

    await fireEvent.click(entries[1]);
    await waitFor(() => expect(reflogRestorePreview).toHaveBeenCalledWith("/repo", BEFORE, 5, 1));
    const dropped = await screen.findByRole("region", { name: "恢复后当前分支不再包含的提交" });
    expect(dropped.textContent).toContain("变基后的提交");
    const recovered = screen.getByRole("region", { name: "恢复后找回的提交" });
    expect(recovered.textContent).toContain("变基前的提交");
    expect(reflogRestore).not.toHaveBeenCalled();
  });

  it("恢复前必须再次确认；确认后用预览的目标与当前提交执行，且不推送", async () => {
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
  });

  it("未选中时右侧给出说明；在列表里按 ↓/↑ 切换记录并预览焦点所在的一条", async () => {
    reflogList.mockResolvedValue(list());
    reflogRestorePreview.mockResolvedValue(preview());
    render(ReflogModal, props());
    const rows = await screen.findByRole("list", { name: "操作记录列表" });
    expect(document.body.textContent).toContain("选择左侧一条记录");
    const entries = within(rows).getAllByRole("button");
    entries[0].focus();
    await fireEvent.keyDown(entries[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(entries[1]);
    await waitFor(() => expect(reflogRestorePreview).toHaveBeenCalledWith("/repo", BEFORE, 5, 1));
    expect(entries[1].getAttribute("aria-pressed")).toBe("true");
    await screen.findByRole("region", { name: "恢复预览" });
    // 已在最后一条：再按 ↓ 不重复请求。
    await fireEvent.keyDown(entries[1], { key: "ArrowDown" });
    expect(reflogRestorePreview).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(entries[1], { key: "Home" });
    expect(document.activeElement).toBe(entries[0]);
    await waitFor(() => expect(reflogRestorePreview).toHaveBeenCalledTimes(2));
  });

  it("焦点不在列表里（WebKit 点击不聚焦）时 ↑/↓ 仍从已选中的一条切换", async () => {
    reflogList.mockResolvedValue(list());
    reflogRestorePreview.mockResolvedValue(preview());
    render(ReflogModal, props());
    const rows = await screen.findByRole("list", { name: "操作记录列表" });
    const entries = within(rows).getAllByRole("button");
    // 没有任何选中、焦点在列表外：↓ 选中第一条。
    (document.activeElement as HTMLElement | null)?.blur();
    await fireEvent.keyDown(document.body, { key: "ArrowDown" });
    expect(document.activeElement).toBe(entries[0]);
    await waitFor(() => expect(entries[0].getAttribute("aria-pressed")).toBe("true"));
    // 焦点离开列表后：↓/↑ 从已选中的一条接着走。
    entries[0].blur();
    await fireEvent.keyDown(document.body, { key: "ArrowDown" });
    expect(document.activeElement).toBe(entries[1]);
    await waitFor(() => expect(entries[1].getAttribute("aria-pressed")).toBe("true"));
    entries[1].blur();
    await fireEvent.keyDown(document.body, { key: "ArrowUp" });
    expect(document.activeElement).toBe(entries[0]);
    await waitFor(() => expect(entries[0].getAttribute("aria-pressed")).toBe("true"));
  });

  it("工作区有未提交改动时只说明原因并列出文件，不能恢复", async () => {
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
  });

  it("预览后 HEAD 已变化：不恢复，作废旧预览并重新读取列表", async () => {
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
  });
});

describe("历史工具栏入口", () => {
  it("历史工具栏的更多菜单提供「操作记录…」，点击交给外壳打开", async () => {
    historyPage.mockResolvedValue({ generation: 4, commits: [], hasMore: false, offset: 0, pageSize: 100, state: "ok" });
    const onOpenReflog = vi.fn();
    render(HistoryPanel, {
      opened,
      filePath: null,
      disabled: false,
      nextId: () => 1,
      onGeneration: () => {},
      onFailure: () => {},
      onFilePath: () => {},
      onClearFile: () => {},
      onOpenReflog,
    });
    const trigger = await screen.findByRole("button", { name: "更多历史工具" });
    await fireEvent.click(trigger);
    const item = await screen.findByRole("menuitem", { name: /操作记录/ });
    await fireEvent.click(item);
    expect(onOpenReflog).toHaveBeenCalledTimes(1);
  });

  it("外壳不提供扩展入口时更多菜单只保留定位到 HEAD，不显示操作记录等入口", async () => {
    historyPage.mockResolvedValue({ generation: 4, commits: [], hasMore: false, offset: 0, pageSize: 100, state: "ok" });
    render(HistoryPanel, {
      opened,
      filePath: null,
      disabled: false,
      nextId: () => 1,
      onGeneration: () => {},
      onFailure: () => {},
      onFilePath: () => {},
      onClearFile: () => {},
    });
    await waitFor(() => expect(historyPage).toHaveBeenCalled());
    await fireEvent.click(screen.getByRole("button", { name: "更多历史工具" }));
    expect(await screen.findByRole("menuitem", { name: /定位到 HEAD/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /操作记录/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /撤销上一步操作/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /二分排查/ })).toBeNull();
  });
});
