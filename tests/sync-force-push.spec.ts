import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ForcePushPreview, HistoryCommit, OpenedRepository, Theme } from "../src/lib/types";

const forcePushPreview = vi.hoisted(() => vi.fn());
const forcePushWithLease = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { forcePushPreview, forcePushWithLease },
}));

import ForcePushDialog from "../src/lib/components/ForcePushDialog.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";
import { forcePushOffered, pendingPushTitle } from "../src/lib/labels";

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  snapshot: {
    generation: 4,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: "origin/main",
      ahead: 1,
      behind: 1,
      liveRemoteChecked: true,
      remoteCheckedAtMs: 1,
      remoteCheckStale: false,
    },
    files: [],
  },
  draft: "",
  watchDegraded: false,
};

function preview(extra: Partial<ForcePushPreview> = {}): ForcePushPreview {
  return {
    generation: 5,
    branch: "main",
    upstream: "origin/main",
    remote: "origin",
    remoteRef: "refs/heads/main",
    expectedOid: "e".repeat(40),
    headOid: "a".repeat(40),
    overwritten: [{ oid: "b".repeat(40), summary: "被覆盖", authorName: "Bob", authoredAt: 1_700_000_000 }],
    overwrittenTruncated: false,
    pushing: [{ oid: "a".repeat(40), summary: "将推送", authorName: "Ada", authoredAt: 1_700_000_000 }],
    pushingTruncated: true,
    ...extra,
  };
}

function commit(index: number, summary: string): HistoryCommit {
  return {
    oid: String(index).repeat(40),
    parents: [],
    summary,
    authorName: "Ada",
    authorEmail: "ada@example.com",
    authoredAt: 1_700_000_000,
    labels: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("安全强推入口与待推送标题", () => {
  it("入口只在推送被拒或本地与上游分叉时出现，游离 HEAD 与无上游不提供", () => {
    const base = { failureCode: null, ahead: 1, behind: 0, upstream: "origin/main", detached: false };
    expect(forcePushOffered(base)).toBe(false);
    expect(forcePushOffered({ ...base, failureCode: "push_failed" })).toBe(false);
    expect(forcePushOffered({ ...base, failureCode: "push_rejected" })).toBe(true);
    expect(forcePushOffered({ ...base, behind: 2 })).toBe(true);
    expect(forcePushOffered({ ...base, behind: 2, detached: true })).toBe(false);
    expect(forcePushOffered({ ...base, failureCode: "push_rejected", upstream: null })).toBe(false);
  });

  it("有上游写待推送，没有上游写将发布；截断时说至少", () => {
    expect(pendingPushTitle(3, true)).toBe("待推送 3 个提交");
    expect(pendingPushTitle(2, false)).toBe("将发布 2 个提交");
    expect(pendingPushTitle(100, true, true)).toBe("待推送 至少 100 个提交");
  });
});

describe("强制推送确认对话框", () => {
  it("先只读预览两份清单，确认后才用预览的期望值推送", async () => {
    forcePushPreview.mockResolvedValue(preview());
    const snapshot = { ...opened.snapshot, generation: 6 };
    forcePushWithLease.mockResolvedValue(snapshot);
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(ForcePushDialog, { props: { opened, disabled: false, nextId: () => 7, onClose, onDone } });
    const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
    const removed = await within(dialog).findByRole("region", { name: "将从远程移除的提交" });
    expect(removed.textContent).toContain("bbbbbbb");
    expect(removed.textContent).toContain("被覆盖");
    expect(removed.textContent).toContain("Bob");
    const pushing = within(dialog).getByRole("region", { name: "将推送的本地提交" });
    expect(pushing.textContent).toContain("至少 1");
    expect(dialog.textContent).toContain("eeeeeee");
    expect(forcePushWithLease).not.toHaveBeenCalled();

    await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalled();
    expect(forcePushWithLease, "取消不推送").not.toHaveBeenCalled();

    await fireEvent.click(within(dialog).getByRole("button", { name: "确认强制推送" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(snapshot));
    // 带上预览时的本地 HEAD：本地提交在预览后变化时后端拒绝，不推送预览以外的提交。
    expect(forcePushWithLease).toHaveBeenCalledWith("/repo", "e".repeat(40), "a".repeat(40), 5, 7);
  });

  it("本地 HEAD 在预览后变化时返回 stale_preview：不推送，旧预览作废，重新预览后按新 HEAD 确认", async () => {
    forcePushPreview.mockResolvedValueOnce(preview());
    forcePushWithLease.mockRejectedValueOnce({
      code: "stale_preview", message: "本地 main 的提交在预览后已经变化，没有推送。请重新打开强制推送预览核对。", generation: 5,
    });
    const onDone = vi.fn();
    render(ForcePushDialog, { props: { opened, disabled: false, nextId: () => 3, onClose: vi.fn(), onDone } });
    const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
    await within(dialog).findByRole("region", { name: "将从远程移除的提交" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "确认强制推送" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("本地 main 的提交在预览后已经变化");
    expect(forcePushWithLease).toHaveBeenCalledWith("/repo", "e".repeat(40), "a".repeat(40), 5, 3);
    expect(onDone).not.toHaveBeenCalled();
    const confirm = within(dialog).getByRole("button", { name: "确认强制推送" }) as HTMLButtonElement;
    expect(confirm.disabled, "旧预览不能再确认").toBe(true);

    const moved = "c".repeat(40);
    forcePushPreview.mockResolvedValueOnce(preview({ headOid: moved, generation: 6 }));
    const snapshot = { ...opened.snapshot, generation: 7 };
    forcePushWithLease.mockResolvedValueOnce(snapshot);
    await fireEvent.click(within(dialog).getByRole("button", { name: /重新预览/ }));
    await waitFor(() => expect(confirm.disabled).toBe(false));
    await fireEvent.click(confirm);
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(snapshot));
    expect(forcePushWithLease).toHaveBeenLastCalledWith("/repo", "e".repeat(40), moved, 6, 3);
  });

  it("跟踪记录在预览后变化时不推送，要求重新预览后才能再确认", async () => {
    forcePushPreview.mockResolvedValueOnce(preview());
    forcePushWithLease.mockRejectedValue({ code: "stale_preview", message: "origin/main 的跟踪记录在预览后已经变化，没有推送。" });
    render(ForcePushDialog, { props: { opened, disabled: false, nextId: () => 1, onClose: vi.fn(), onDone: vi.fn() } });
    const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
    await within(dialog).findByRole("region", { name: "将从远程移除的提交" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "确认强制推送" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("没有推送");
    const confirm = within(dialog).getByRole("button", { name: "确认强制推送" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    forcePushPreview.mockResolvedValueOnce(preview({ expectedOid: "f".repeat(40), generation: 8 }));
    await fireEvent.click(within(dialog).getByRole("button", { name: /重新预览/ }));
    await waitFor(() => expect(confirm.disabled).toBe(false));
    expect(dialog.textContent).toContain("fffffff");
  });

  it("预览后工作区变化（generation 前进）时确认返回 stale：自动按最新状态重新预览，再确认即可完成", async () => {
    forcePushPreview.mockResolvedValueOnce(preview({ generation: 5 }));
    const snapshot = { ...opened.snapshot, generation: 10 };
    forcePushWithLease
      .mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化，请刷新后重试。", generation: 9 })
      .mockResolvedValueOnce(snapshot);
    const onDone = vi.fn();
    const onGeneration = vi.fn();
    render(ForcePushDialog, { props: { opened, disabled: false, nextId: () => 1, onClose: vi.fn(), onDone, onGeneration } });
    const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
    await within(dialog).findByRole("region", { name: "将从远程移除的提交" });

    forcePushPreview.mockResolvedValueOnce(preview({ generation: 9 }));
    await fireEvent.click(within(dialog).getByRole("button", { name: "确认强制推送" }));
    // 不需要关闭重开：用错误带回的最新 generation 重新预览，提示用户核对。
    await waitFor(() => expect(forcePushPreview).toHaveBeenCalledTimes(2));
    expect(forcePushPreview).toHaveBeenLastCalledWith("/repo", 9, 1);
    expect(onGeneration).toHaveBeenCalledWith(9);
    expect((await within(dialog).findByRole("status")).textContent).toContain("没有推送");
    expect(onDone).not.toHaveBeenCalled();

    const confirm = within(dialog).getByRole("button", { name: "确认强制推送" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    await fireEvent.click(confirm);
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(snapshot));
    expect(forcePushWithLease).toHaveBeenLastCalledWith("/repo", "e".repeat(40), "a".repeat(40), 9, 1);
  });

  it("预览读取期间遇到 stale 时按最新 generation 重读一次", async () => {
    forcePushPreview
      .mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化。", generation: 6 })
      .mockResolvedValueOnce(preview({ generation: 6 }));
    render(ForcePushDialog, { props: { opened, disabled: false, nextId: () => 1, onClose: vi.fn(), onDone: vi.fn() } });
    const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
    await within(dialog).findByRole("region", { name: "将从远程移除的提交" });
    expect(forcePushPreview).toHaveBeenNthCalledWith(2, "/repo", 6, 1);
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("预览失败时说明原因，不提供确认", async () => {
    forcePushPreview.mockRejectedValue({ code: "nothing_to_push", message: "本地与上游一致，不需要强制推送。" });
    render(ForcePushDialog, { props: { opened, disabled: false, nextId: () => 1, onClose: vi.fn(), onDone: vi.fn() } });
    const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
    expect((await within(dialog).findByRole("alert")).textContent).toContain("不需要强制推送");
    expect((within(dialog).getByRole("button", { name: "确认强制推送" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("同步菜单：待推送提交与安全强推", () => {
  const repo = { name: "demo", path: "/repo" };
  function titleProps(overrides: Record<string, unknown> = {}) {
    return {
      repo,
      branch: "main",
      theme: "dark" as Theme,
      onPalette: () => {},
      onRepo: () => {},
      onBranch: () => {},
      onFetch: () => {},
      onPull: () => {},
      onPush: () => {},
      onRemote: () => {},
      onTheme: () => {},
      onSettings: () => {},
      ...overrides,
    };
  }

  it("领先时可展开待推送列表：短 Hash、摘要、作者，点击交给外壳定位", async () => {
    const onLoadPending = vi.fn();
    const onRevealCommit = vi.fn();
    const props = titleProps({ ahead: 2, remoteState: "live", onLoadPending, onRevealCommit, pendingCommits: null });
    const view = render(TitleBar, { props: props as never });
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    const toggle = screen.getByRole("menuitem", { name: /查看 2 个待推送提交/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(toggle);
    expect(onLoadPending).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("menu", { name: "更多同步" }), "展开不关闭菜单").toBeTruthy();
    await view.rerender({
      ...props,
      pendingCommits: { commits: [commit(1, "第一条"), commit(2, "第二条")], truncated: false, loading: false, error: null },
    } as never);
    const list = await screen.findByRole("group", { name: "待推送 2 个提交" });
    expect(list.querySelector("[data-sync-pending-local]"), "已核对远程时不加注").toBeNull();
    const rows = within(list).getAllByRole("menuitem");
    expect(rows.map((row) => row.querySelector(".fp-oid")?.textContent)).toEqual(["1111111", "2222222"]);
    expect(rows[0].textContent).toContain("第一条");
    expect(rows[0].textContent).toContain("Ada");
    await fireEvent.click(rows[1]);
    expect(onRevealCommit).toHaveBeenCalledWith("2".repeat(40));
    expect(screen.queryByRole("menu", { name: "更多同步" }), "定位后收起菜单").toBeNull();
  });

  it("没有上游时写「将发布 N 个提交」，远程未核对时注明基于本地记录", async () => {
    render(TitleBar, {
      props: titleProps({
        upstreamMissing: true,
        ahead: 0,
        onLoadPending: vi.fn(),
        pendingCommits: { commits: [commit(3, "新分支的提交")], truncated: false, loading: false, error: null },
      }) as never,
    });
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: /查看将发布的提交/ }));
    const list = screen.getByRole("group", { name: "将发布 1 个提交" });
    expect(list.querySelector("[data-sync-pending-local]")?.textContent).toBe("基于本地记录");
  });

  it("与上游一致时不显示待推送；强推入口只在外壳给出时出现并回调", async () => {
    const onForcePush = vi.fn();
    const view = render(TitleBar, { props: titleProps({ ahead: 0, onLoadPending: vi.fn(), onForcePush }) as never });
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    expect(screen.queryByRole("menuitem", { name: /待推送/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /强制推送/ })).toBeNull();
    view.unmount();

    render(TitleBar, { props: titleProps({ ahead: 1, behind: 1, forcePushAvailable: true, onForcePush }) as never });
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: /强制推送（安全）/ }));
    expect(onForcePush).toHaveBeenCalledTimes(1);
  });
});
