import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BisectActionResult, BisectState, HistoryCommit, OpenedRepository } from "../src/lib/types";

const api = vi.hoisted(() => ({
  historyPage: vi.fn(),
  bisectStart: vi.fn(),
}));
const remoteHasCapability = vi.hoisted(() => vi.fn(() => true));

vi.mock("../src/lib/api", () => ({
  api,
  remoteHasCapability,
}));

import BisectBanner from "../src/lib/components/BisectBanner.svelte";
import BisectModal from "../src/lib/components/BisectModal.svelte";
import MergeBanner, { mergeNotice } from "../src/lib/components/MergeBanner.svelte";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);
const C4 = "4".repeat(40);

const commits: HistoryCommit[] = [
  { oid: C4, parents: [C3], summary: "feat: broken change", authorName: "Ada", authorEmail: "a@e.com", authoredAt: 1_700_000_400, labels: [] },
  { oid: C3, parents: [C2], summary: "feat: middle", authorName: "Ada", authorEmail: "a@e.com", authoredAt: 1_700_000_300, labels: [] },
  { oid: C2, parents: [C1], summary: "feat: good base", authorName: "Ada", authorEmail: "a@e.com", authoredAt: 1_700_000_200, labels: [] },
  { oid: C1, parents: [], summary: "chore: init", authorName: "Ada", authorEmail: "a@e.com", authoredAt: 1_700_000_100, labels: [] },
];

function makeOpened(extra: Partial<OpenedRepository> = {}): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 5,
    snapshot: {
      generation: 5,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: C4,
        upstream: null,
        ahead: null,
        behind: null,
        liveRemoteChecked: false,
        remoteCheckedAtMs: null,
        remoteCheckStale: false,
      },
      files: [],
    },
    draft: "",
    watchDegraded: false,
    ...extra,
  };
}

function makeBisectState(extra: Partial<BisectState> = {}): BisectState {
  return {
    active: true,
    generation: 6,
    originalRef: "main",
    currentOid: C3,
    currentSummary: "feat: middle",
    badOid: C4,
    goodOids: [C1],
    skipOids: [],
    remainingSteps: 2,
    remainingCommits: 3,
    culpritOid: null,
    culpritSummary: null,
    statusNote: "二分排查进行中",
    ...extra,
  };
}

function makeActionResult(state: BisectState): BisectActionResult {
  return {
    generation: state.generation,
    bisectState: state,
    snapshot: { ...makeOpened().snapshot, generation: state.generation },
    note: "已启动二分排查",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  remoteHasCapability.mockReturnValue(true);
  api.historyPage.mockResolvedValue({
    generation: 5,
    query: "",
    offset: 0,
    pageSize: 50,
    hasMore: false,
    state: "ok",
    commits,
    scope: "current",
    branches: ["main"],
    head: C4,
  });
});

afterEach(() => cleanup());

describe("R3 BisectModal 启动向导", () => {
  it("支持默认 HEAD 为坏提交、从近期提交挑选好提交并调用 bisectStart", async () => {
    const startedState = makeBisectState();
    api.bisectStart.mockResolvedValueOnce(makeActionResult(startedState));
    const onStarted = vi.fn();

    render(BisectModal, {
      opened: makeOpened(),
      disabled: false,
      nextId: () => 1,
      onClose: vi.fn(),
      onStarted,
    });

    const list = await screen.findByRole("list", { name: "候选提交列表" });
    expect(list.textContent).toContain("feat: broken change");
    expect(screen.getByRole("heading", { name: "开始二分排查" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("（Bisect）");
    expect(document.body.textContent).not.toContain("（Bad）");
    expect(document.body.textContent).not.toContain("（Good）");

    const badInput = document.querySelector("[data-bisect-bad-input]") as HTMLInputElement;
    expect(badInput.value).toBe(C4);

    // 未选好提交时开始按钮禁用
    const submitBtn = document.querySelector("[data-bisect-start-submit]") as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // 选中最早提交 C1 作为好提交
    const c1Row = document.querySelector(`[data-bisect-commit="${C1}"]`) as HTMLElement;
    const goodBtn = c1Row.querySelector("button:last-child") as HTMLButtonElement;
    await fireEvent.click(goodBtn);

    const goodInput = document.querySelector("[data-bisect-good-input]") as HTMLInputElement;
    expect(goodInput.value).toBe(C1);
    expect(submitBtn.disabled).toBe(false);

    await fireEvent.click(submitBtn);
    await waitFor(() => expect(api.bisectStart).toHaveBeenCalledWith("/repo", C4, C1, 5, 1));
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  it("好坏提交相同、脏工作区、进行中操作与旧版远端均阻断启动", async () => {
    // 1. 脏工作区
    const dirtyOpened = makeOpened({
      snapshot: {
        ...makeOpened().snapshot,
        files: [{ path: "a.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false }],
      },
    });
    const dirtyView = render(BisectModal, {
      opened: dirtyOpened,
      disabled: false,
      nextId: () => 1,
      onClose: vi.fn(),
      onStarted: vi.fn(),
    });
    expect(document.querySelector("[data-bisect-blocker]")?.textContent).toContain("未提交改动");
    expect((document.querySelector("[data-bisect-start-submit]") as HTMLButtonElement).disabled).toBe(true);
    dirtyView.unmount();

    // 2. 进行中操作（merge）
    const opView = render(BisectModal, {
      opened: makeOpened(),
      disabled: false,
      operation: "merge",
      nextId: () => 1,
      onClose: vi.fn(),
      onStarted: vi.fn(),
    });
    expect(document.querySelector("[data-bisect-blocker]")?.textContent).toContain("分支合并");
    expect((document.querySelector("[data-bisect-start-submit]") as HTMLButtonElement).disabled).toBe(true);
    opView.unmount();

    // 3. 好坏提交相同
    const sameView = render(BisectModal, {
      opened: makeOpened(),
      initialBad: C4,
      initialGood: C4,
      disabled: false,
      nextId: () => 1,
      onClose: vi.fn(),
      onStarted: vi.fn(),
    });
    expect(document.querySelector("[data-bisect-validation]")?.textContent).toContain("不能相同");
    expect((document.querySelector("[data-bisect-start-submit]") as HTMLButtonElement).disabled).toBe(true);
    sameView.unmount();

    // 4. 旧版 SSH 远端不支持 bisectStart
    remoteHasCapability.mockReturnValue(false);
    render(BisectModal, {
      opened: makeOpened({ summary: { name: "remote", path: "ssh://h1/repo", host: "u@h", remotePath: "/repo" } }),
      disabled: false,
      nextId: () => 1,
      onClose: vi.fn(),
      onStarted: vi.fn(),
    });
    expect(document.querySelector("[data-bisect-blocker]")?.textContent).toContain("升级远端组件");
    expect((document.querySelector("[data-bisect-start-submit]") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("R3 BisectBanner 进度横幅与 MergeBanner 互斥", () => {
  it("进行中展示待测提交、好/坏/跳过计数、剩余步数，支持一键 Good/Bad/Skip/Reset 与脏工作区确认", async () => {
    const onMark = vi.fn();
    const onReset = vi.fn();
    const onRevealCommit = vi.fn();

    const { rerender } = render(BisectBanner, {
      state: makeBisectState({ goodOids: [C1, C2], skipOids: [C3], remainingSteps: 1, remainingCommits: 2 }),
      onMark,
      onReset,
      onRevealCommit,
    });

    const banner = document.querySelector("[data-bisect-banner]") as HTMLElement;
    expect(banner.textContent).toContain("3333333");
    expect(banner.textContent).toContain("feat: middle");
    expect(banner.textContent).toContain("正常 2");
    expect(banner.textContent).toContain("有问题 1");
    expect(banner.textContent).toContain("跳过 1");
    expect(banner.textContent).toContain("约剩 1 步");
    expect(banner.querySelector('[data-bisect-action="good"]')?.textContent?.trim()).toBe("正常");
    expect(banner.querySelector('[data-bisect-action="bad"]')?.textContent?.trim()).toBe("有问题");
    expect(banner.querySelector('[data-bisect-action="skip"]')?.textContent?.trim()).toBe("跳过");
    expect(banner.querySelector('[data-bisect-action="reset"]')?.textContent?.trim()).toBe("结束排查");
    expect(banner.textContent).not.toMatch(/\(Good\)|\(Bad\)|\(Skip\)|\bBisect\b/);

    await fireEvent.click(banner.querySelector('[data-bisect-action="good"]') as HTMLButtonElement);
    await fireEvent.click(banner.querySelector('[data-bisect-action="bad"]') as HTMLButtonElement);
    await fireEvent.click(banner.querySelector('[data-bisect-action="skip"]') as HTMLButtonElement);
    await fireEvent.click(banner.querySelector('[data-bisect-action="reset"]') as HTMLButtonElement);

    expect(onMark).toHaveBeenNthCalledWith(1, "good");
    expect(onMark).toHaveBeenNthCalledWith(2, "bad");
    expect(onMark).toHaveBeenNthCalledWith(3, "skip");
    expect(onReset).toHaveBeenCalledWith(false);

    // 脏工作区 reset 二次确认，及继续点击 Good 时自动清理脏重置确认
    const onCancelDirtyReset = vi.fn();
    await rerender({
      state: makeBisectState(),
      dirtyResetConfirm: true,
      onMark,
      onReset,
      onCancelDirtyReset,
      onRevealCommit,
    });
    const confirmDirtyBtn = document.querySelector("[data-bisect-confirm-dirty-reset]") as HTMLButtonElement;
    expect(confirmDirtyBtn).toBeTruthy();
    await fireEvent.click(banner.querySelector('[data-bisect-action="good"]') as HTMLButtonElement);
    expect(onCancelDirtyReset).toHaveBeenCalledTimes(1);
    await fireEvent.click(confirmDirtyBtn);
    expect(onReset).toHaveBeenLastCalledWith(true);
  });

  it("收敛找到首个坏提交时高亮展示并提供查看提交详情与重置入口；旧版远端只读灰显写按钮", async () => {
    const onRevealCommit = vi.fn();
    const onReset = vi.fn();

    const view = render(BisectBanner, {
      state: makeBisectState({
        culpritOid: C3,
        culpritSummary: "feat: culprit regression",
        remainingSteps: 0,
        remainingCommits: 0,
      }),
      onRevealCommit,
      onReset,
    });

    expect(document.querySelector("[data-bisect-culprit]")?.textContent).toContain("3333333");
    expect(document.querySelector("[data-bisect-culprit]")?.textContent).toContain("feat: culprit regression");
    await fireEvent.click(document.querySelector("[data-bisect-reveal]") as HTMLButtonElement);
    expect(onRevealCommit).toHaveBeenCalledWith(C3);

    await view.rerender({
      state: makeBisectState(),
      canWrite: false,
      onRevealCommit,
      onReset,
    });
    expect(document.querySelector("[data-bisect-readonly]")?.textContent).toContain("升级远端组件");
    expect(document.querySelector("[data-bisect-readonly]")?.textContent).not.toContain("Bisect");
    expect((document.querySelector('[data-bisect-action="good"]') as HTMLButtonElement).disabled).toBe(true);
    expect((document.querySelector('[data-bisect-action="reset"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("紧凑模式压缩为两行并去除中英混排（正常/有问题/跳过/结束排查）", async () => {
    const onMark = vi.fn();
    const onReset = vi.fn();
    const onRevealCommit = vi.fn();

    render(BisectBanner, {
      state: makeBisectState(),
      compact: true,
      onMark,
      onReset,
      onRevealCommit,
    });

    const banner = document.querySelector('[data-bisect-banner][data-bisect-compact="true"]') as HTMLElement;
    expect(banner).toBeTruthy();
    expect(banner.querySelectorAll("[data-bisect-compact-row]")).toHaveLength(2);
    expect(banner.querySelector(".bisect-commit-box")).toBeNull();
    expect(banner.querySelector('[data-bisect-action="good"]')?.textContent?.trim()).toBe("正常");
    expect(banner.querySelector('[data-bisect-action="bad"]')?.textContent?.trim()).toBe("有问题");
    expect(banner.querySelector('[data-bisect-action="skip"]')?.textContent?.trim()).toBe("跳过");
    expect(banner.querySelector('[data-bisect-action="reset"]')?.textContent?.trim()).toBe("结束排查");
    expect(banner.textContent).not.toMatch(/\(Good\)|\(Bad\)|\(Skip\)|\bBisect\b/);

    await fireEvent.click(banner.querySelector("[data-bisect-reveal-current]") as HTMLButtonElement);
    expect(onRevealCommit).toHaveBeenCalledWith(C3);
  });

  it("紧凑模式定义基于令牌的 .btn-xs 尺寸且保持动作条可折行，避免 240–340px 窄栏水平裁切", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const source = readFileSync(path.resolve(__dirname, "../src/lib/components/BisectBanner.svelte"), "utf8");
    expect(source).toMatch(
      /\.bisect-banner\s+\.btn-xs\s*\{[^}]*height:\s*var\(--control-height-xs\);[^}]*padding:\s*0 var\(--space-6\);[^}]*gap:\s*var\(--space-4\);[^}]*font-size:\s*var\(--text-xs\);[^}]*border-radius:\s*var\(--radius-sm\);/s,
    );
    expect(source).toMatch(/\.bisect-banner\.compact\s+\.bisect-actions\s*\{[^}]*flex-wrap:\s*wrap;/s);
    expect(source).not.toMatch(/\.bisect-banner\.compact\s+\.bisect-actions\s*\{[^}]*flex-wrap:\s*nowrap;/s);
  });

  it("MergeBanner 在 operation === 'bisect' 时返回 null 且不渲染，避免与 BisectBanner 冲突重复", () => {
    expect(mergeNotice(0, true, "bisect")).toBeNull();
    expect(mergeNotice(1, true, "bisect")).toBeNull();
    const { container } = render(MergeBanner, {
      conflictCount: 0,
      mergeInProgress: true,
      operation: "bisect",
      onOpen: vi.fn(),
    });
    expect(container.querySelector("[data-merge-banner]")).toBeNull();
  });
});
