import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type {
  AmendOutcome,
  InteractiveRebasePlan,
  InteractiveRebaseResult,
  OpenedRepository,
  ReflogList,
  ReflogRestorePreview,
  ReflogRestoreResult,
} from "../src/lib/types";

const api = vi.hoisted(() => ({
  reflogList: vi.fn(),
  reflogRestorePreview: vi.fn(),
  reflogRestore: vi.fn(),
  interactiveRebasePlan: vi.fn(),
  interactiveRebaseStart: vi.fn(),
  amendCommit: vi.fn(),
  commitDetail: vi.fn(),
}));

const remoteHasCapability = vi.hoisted(() => vi.fn(() => true));

vi.mock("../src/lib/api", () => ({
  api,
  remoteHasCapability,
}));

import QuickCommitRewriteModal from "../src/lib/components/QuickCommitRewriteModal.svelte";
import QuickUndoModal from "../src/lib/components/QuickUndoModal.svelte";

const BASE = "0".repeat(40);
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);

function makeOpened(extra: Partial<OpenedRepository> = {}): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 5,
    snapshot: {
      generation: 5,
      branch: {
        name: "feature",
        detached: false,
        unborn: false,
        headOid: C2,
        upstream: "origin/feature",
        ahead: 2,
        behind: 0,
        liveRemoteChecked: true,
        remoteCheckedAtMs: 1,
        remoteCheckStale: false,
      },
      files: [],
    },
    draft: "",
    watchDegraded: false,
    ...extra,
  };
}

function makeReflogList(extra: Partial<ReflogList> = {}): ReflogList {
  return {
    generation: 5,
    headOid: C2,
    branch: "feature",
    detached: false,
    entries: [
      { index: 0, oid: C2, action: "commit", message: "commit: feat: second", at: 1_700_000_200, summary: "feat: second" },
      { index: 1, oid: C1, action: "commit", message: "commit: feat: first", at: 1_700_000_100, summary: "feat: first" },
    ],
    truncated: false,
    ...extra,
  };
}

function makeReflogPreview(extra: Partial<ReflogRestorePreview> = {}): ReflogRestorePreview {
  return {
    generation: 5,
    target: C1,
    headOid: C2,
    branch: "feature",
    dropped: [{ oid: C2, summary: "feat: second", authorName: "Ada", authoredAt: 1 }],
    droppedTruncated: false,
    recovered: [],
    recoveredTruncated: false,
    canRestore: true,
    blocker: null,
    note: "可安全回退",
    localPaths: [],
    ...extra,
  };
}

function makePlan(extra: Partial<InteractiveRebasePlan> = {}): InteractiveRebasePlan {
  return {
    generation: 6,
    base: BASE,
    headOid: C2,
    branch: "feature",
    commits: [
      { oid: C1, summary: "feat: first", message: "feat: first\n\nold body", authorName: "Ada", authoredAt: 1 },
      { oid: C2, summary: "feat: second", message: "feat: second", authorName: "Ada", authoredAt: 2 },
    ],
    published: false,
    publishedRefs: [],
    note: "",
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  remoteHasCapability.mockReturnValue(true);
  api.commitDetail.mockResolvedValue({
    generation: 6,
    commit: { oid: C1, parents: [BASE], summary: "feat: first", authorName: "Ada", authorEmail: "a@e.com", authoredAt: 1, labels: [] },
    body: "old body",
    root: false,
    merge: false,
    selectedParent: BASE,
    files: [{ path: "src/a.ts", originalPath: null, status: "modified" }],
  });
});

afterEach(() => cleanup());

it("快捷撤销与改写：成功、阻断与已推送强阻断", async () => {
  await runSteps([
    ["自动定位最近可回退 Reflog 记录，展示预览并在确认后调用 reflogRestore", async () => {
      api.reflogList.mockResolvedValueOnce(makeReflogList());
      api.reflogRestorePreview.mockResolvedValueOnce(makeReflogPreview());
      const restoreRes: ReflogRestoreResult = {
        generation: 6,
        previousHead: C2,
        headOid: C1,
        branch: "feature",
        snapshot: { ...makeOpened().snapshot, generation: 6 },
      };
      api.reflogRestore.mockResolvedValueOnce(restoreRes);
      const onDone = vi.fn();

      render(QuickUndoModal, {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone,
      });

      await waitFor(() => expect(api.reflogRestorePreview).toHaveBeenCalledWith("/repo", C1, 5, 1));
      expect(document.querySelector("[data-quick-undo-last]")?.textContent).toContain("feat: second");
      const boundaryText = document.querySelector("[data-quick-undo-boundary]")?.textContent ?? "";
      expect(boundaryText).toContain("未提交工作区改动无法通过此入口找回");
      expect(boundaryText).not.toContain("reset --keep");

      const submitBtn = document.querySelector("[data-quick-undo-submit]") as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(false);
      await fireEvent.click(submitBtn);

      await waitFor(() => expect(api.reflogRestore).toHaveBeenCalledWith("/repo", C1, C2, 5, 1));
      expect(onDone).toHaveBeenCalledWith(restoreRes);
    }],
    ["工作区脏或游离 HEAD 时阻断确认并列出原因", async () => {
      api.reflogList.mockResolvedValueOnce(makeReflogList());
      api.reflogRestorePreview.mockResolvedValueOnce(
        makeReflogPreview({
          canRestore: false,
          blocker: "dirty",
          note: "工作区存在未提交改动，无法执行 reset --keep。",
          localPaths: ["src/dirty.ts"],
        }),
      );

      const view = render(QuickUndoModal, {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });

      await waitFor(() => expect(document.querySelector("[data-quick-undo-blocker]")?.textContent).toContain("未提交改动"));
      expect(document.body.textContent).toContain("src/dirty.ts");
      expect((document.querySelector("[data-quick-undo-submit]") as HTMLButtonElement).disabled).toBe(true);
      view.unmount();

      // 游离 HEAD
      api.reflogList.mockResolvedValueOnce(makeReflogList({ detached: true, branch: null }));
      render(QuickUndoModal, {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });
      await waitFor(() => expect(document.querySelector("[data-quick-undo-blocker]")?.textContent).toContain("游离 HEAD"));
      expect((document.querySelector("[data-quick-undo-submit]") as HTMLButtonElement).disabled).toBe(true);
    }],
    ["变基完成（多提交与单提交）时跳过中间条目，精准回退到 rebase (start) 之前的位置；缺失 start 时阻断", async () => {
      const preRebaseHead = "9".repeat(40);
      const midCommit = "8".repeat(40);
      const rebasedHead = "7".repeat(40);

      // 1. 多提交 rebase reflog：entries[0] 为 rebase (finish)，必须跳过中间 pick 与 start，定位到 entries[startIdx + 1]
      api.reflogList.mockResolvedValueOnce(
        makeReflogList({
          headOid: rebasedHead,
          entries: [
            { index: 0, oid: rebasedHead, action: "rebase", message: "rebase (finish): returning to refs/heads/feature", at: 1_700_000_500, summary: "second rebased" },
            { index: 1, oid: rebasedHead, action: "rebase", message: "rebase (pick): second", at: 1_700_000_499, summary: "second rebased" },
            { index: 2, oid: midCommit, action: "rebase", message: "rebase (pick): first", at: 1_700_000_498, summary: "first rebased" },
            { index: 3, oid: BASE, action: "rebase", message: "rebase (start): checkout main", at: 1_700_000_497, summary: "base" },
            { index: 4, oid: preRebaseHead, action: "commit", message: "commit: original second", at: 1_700_000_100, summary: "original second" },
          ],
        }),
      );
      api.reflogRestorePreview.mockResolvedValueOnce(makeReflogPreview({ target: preRebaseHead, headOid: rebasedHead }));

      const multiView = render(QuickUndoModal, {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });
      await waitFor(() => expect(api.reflogRestorePreview).toHaveBeenCalledWith("/repo", preRebaseHead, 5, 1));
      multiView.unmount();

      // 2. 单提交 rebase reflog（如单提交 reword）
      api.reflogRestorePreview.mockClear();
      api.reflogList.mockResolvedValueOnce(
        makeReflogList({
          headOid: rebasedHead,
          entries: [
            { index: 0, oid: rebasedHead, action: "rebase", message: "rebase (finish): returning to refs/heads/feature", at: 1_700_000_600, summary: "reworded" },
            { index: 1, oid: rebasedHead, action: "rebase", message: "rebase (reword): reworded", at: 1_700_000_599, summary: "reworded" },
            { index: 2, oid: BASE, action: "rebase", message: "rebase (start): checkout base", at: 1_700_000_598, summary: "base" },
            { index: 3, oid: preRebaseHead, action: "commit", message: "commit: before reword", at: 1_700_000_200, summary: "before reword" },
          ],
        }),
      );
      api.reflogRestorePreview.mockResolvedValueOnce(makeReflogPreview({ target: preRebaseHead, headOid: rebasedHead }));

      const singleView = render(QuickUndoModal, {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });
      await waitFor(() => expect(api.reflogRestorePreview).toHaveBeenCalledWith("/repo", preRebaseHead, 5, 1));
      singleView.unmount();

      // 3. 截断的 reflog 中缺少 rebase (start) -> 明确阻断，绝不落到中间条目
      api.reflogRestorePreview.mockClear();
      api.reflogList.mockResolvedValueOnce(
        makeReflogList({
          headOid: rebasedHead,
          truncated: true,
          entries: [
            { index: 0, oid: rebasedHead, action: "rebase", message: "rebase (finish): returning to refs/heads/feature", at: 1_700_000_600, summary: "rebased" },
            { index: 1, oid: midCommit, action: "rebase", message: "rebase (pick): mid", at: 1_700_000_599, summary: "mid" },
          ],
        }),
      );
      render(QuickUndoModal, {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });
      await waitFor(() => expect(document.querySelector("[data-quick-undo-blocker]")?.textContent).toContain("变基开始前"));
      expect(api.reflogRestorePreview).not.toHaveBeenCalled();
      expect((document.querySelector("[data-quick-undo-submit]") as HTMLButtonElement).disabled).toBe(true);
    }],
    ["未推送普通提交 Reword 经 interactiveRebaseStart(allowPublished=false) 改写说明", async () => {
      api.interactiveRebasePlan.mockResolvedValueOnce(makePlan());
      const rebaseRes: InteractiveRebaseResult = {
        generation: 7,
        completed: true,
        previousHead: C2,
        headOid: C3,
        branch: "feature",
        note: "已修改提交说明",
        snapshot: { ...makeOpened().snapshot, generation: 7 },
      };
      api.interactiveRebaseStart.mockResolvedValueOnce(rebaseRes);
      const onDone = vi.fn();

      render(QuickCommitRewriteModal, {
        opened: makeOpened(),
        commit: { oid: C1, summary: "feat: first", parents: [BASE], authorName: "Ada", authoredAt: 1 },
        mode: "reword",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone,
      });

      const textarea = (await screen.findByRole("textbox", { name: "提交说明" })) as HTMLTextAreaElement;
      expect(textarea.value).toBe("feat: first\n\nold body");
      const submitBtn = document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement;
      expect(submitBtn.disabled, "说明未改动时禁用").toBe(true);

      await fireEvent.input(textarea, { target: { value: "feat: first renamed\n\nupdated" } });
      expect(submitBtn.disabled).toBe(false);

      await fireEvent.click(submitBtn);
      await waitFor(() =>
        expect(api.interactiveRebaseStart).toHaveBeenCalledWith(
          "/repo",
          BASE,
          C2,
          [
            { oid: C1, action: "reword", message: "feat: first renamed\n\nupdated" },
            { oid: C2, action: "pick" },
          ],
          false,
          6,
          1,
        ),
      );
      expect(onDone).toHaveBeenCalledWith({ kind: "rebase", result: rebaseRes });
    }],
    ["未推送普通提交 Drop 经 interactiveRebaseStart(allowPublished=false) 丢弃；丢弃 HEAD 时复用 reflogRestore", async () => {
      // 1. 丢弃倒数第二条提交
      api.interactiveRebasePlan.mockResolvedValueOnce(makePlan());
      const rebaseRes: InteractiveRebaseResult = {
        generation: 7,
        completed: false,
        previousHead: C2,
        headOid: null,
        branch: "feature",
        note: "变基遇到冲突",
        snapshot: { ...makeOpened().snapshot, generation: 7 },
      };
      api.interactiveRebaseStart.mockResolvedValueOnce(rebaseRes);
      const onDone = vi.fn();

      const view = render(QuickCommitRewriteModal, {
        opened: makeOpened(),
        commit: { oid: C1, summary: "feat: first", parents: [BASE] },
        mode: "drop",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone,
      });

      await waitFor(() => expect(document.querySelector("[data-quick-drop-warning]")).toBeTruthy());
      await fireEvent.click(document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement);
      await waitFor(() =>
        expect(api.interactiveRebaseStart).toHaveBeenCalledWith(
          "/repo",
          BASE,
          C2,
          [
            { oid: C1, action: "drop" },
            { oid: C2, action: "pick" },
          ],
          false,
          6,
          1,
        ),
      );
      expect(onDone).toHaveBeenCalledWith({ kind: "rebase", result: rebaseRes });
      view.unmount();

      // 2. 丢弃最新未推送 HEAD（base..HEAD 仅 1 条提交）-> 安全复用 reflogRestore
      api.interactiveRebasePlan.mockResolvedValueOnce(
        makePlan({
          base: C1,
          commits: [{ oid: C2, summary: "feat: second", message: "feat: second", authorName: "Ada", authoredAt: 2 }],
        }),
      );
      const dropHeadRes: ReflogRestoreResult = {
        generation: 8,
        previousHead: C2,
        headOid: C1,
        branch: "feature",
        snapshot: { ...makeOpened().snapshot, generation: 8 },
      };
      api.reflogRestore.mockResolvedValueOnce(dropHeadRes);
      const onDoneHead = vi.fn();

      render(QuickCommitRewriteModal, {
        opened: makeOpened(),
        commit: { oid: C2, summary: "feat: second", parents: [C1] },
        mode: "drop",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: onDoneHead,
      });

      await waitFor(() => expect((document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement).disabled).toBe(false));
      await fireEvent.click(document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement);
      await waitFor(() => expect(api.reflogRestore).toHaveBeenCalledWith("/repo", C1, C2, 6, 1));
      expect(onDoneHead).toHaveBeenCalledWith({ kind: "dropHead", result: dropHeadRes });
    }],
    ["未推送根提交 HEAD 的 Reword 复用 amendCommit(includeStaged=false)", async () => {
      const amendPreview: AmendOutcome = {
        generation: 6,
        code: "ok",
        eligible: true,
        wrote: false,
        headOid: C1,
        parentOid: null,
        summary: "chore: init",
        message: "chore: init",
        files: [],
        stagedPaths: [],
        stagedToken: "tok-1",
        note: "",
        snapshot: makeOpened().snapshot,
      };
      const amendDone: AmendOutcome = { ...amendPreview, generation: 7, wrote: true, summary: "chore: init v2" };
      api.amendCommit.mockResolvedValueOnce(amendPreview).mockResolvedValueOnce(amendDone);
      const onDone = vi.fn();

      render(QuickCommitRewriteModal, {
        opened: makeOpened({
          snapshot: {
            ...makeOpened().snapshot,
            branch: { ...makeOpened().snapshot.branch, headOid: C1, upstream: null, ahead: null },
          },
        }),
        commit: { oid: C1, summary: "chore: init", parents: [] },
        mode: "reword",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone,
      });

      const textarea = (await screen.findByRole("textbox", { name: "提交说明" })) as HTMLTextAreaElement;
      await fireEvent.input(textarea, { target: { value: "chore: init v2" } });
      await fireEvent.click(document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement);

      await waitFor(() =>
        expect(api.amendCommit).toHaveBeenNthCalledWith(1, "/repo", C1, null, false, null, false, 5, 1),
      );
      await waitFor(() =>
        expect(api.amendCommit).toHaveBeenNthCalledWith(2, "/repo", C1, "chore: init v2", false, "tok-1", true, 6, 1),
      );
      expect(onDone).toHaveBeenCalledWith({ kind: "amend", result: amendDone });
    }],
    ["强阻断已推送提交、合并提交、脏工作区与根提交 Drop", async () => {
      // 1. 已推送提交 -> 强阻断并给出打开交互式变基入口
      api.interactiveRebasePlan.mockResolvedValueOnce(
        makePlan({ published: true, publishedRefs: ["origin/feature"] }),
      );
      const onOpenInteractiveRebase = vi.fn();
      const pubView = render(QuickCommitRewriteModal, {
        opened: makeOpened(),
        commit: { oid: C1, summary: "feat: first", parents: [BASE] },
        mode: "reword",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
        onOpenInteractiveRebase,
      });

      await waitFor(() => expect(document.querySelector('[data-quick-rewrite-blocker="published"]')).toBeTruthy());
      expect((document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement).disabled).toBe(true);
      await fireEvent.click(document.querySelector("[data-quick-rewrite-fallback-rebase]") as HTMLButtonElement);
      expect(onOpenInteractiveRebase).toHaveBeenCalledWith(BASE);
      pubView.unmount();

      // 2. 合并提交
      const mergeView = render(QuickCommitRewriteModal, {
        opened: makeOpened(),
        commit: { oid: C2, summary: "Merge branch", parents: [C1, BASE] },
        mode: "drop",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });
      expect(document.querySelector('[data-quick-rewrite-blocker="merge"]')).toBeTruthy();
      expect((document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement).disabled).toBe(true);
      mergeView.unmount();

      // 3. 脏工作区
      const dirtyView = render(QuickCommitRewriteModal, {
        opened: makeOpened({
          snapshot: {
            ...makeOpened().snapshot,
            files: [{ path: "dirty.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false }],
          },
        }),
        commit: { oid: C1, summary: "feat: first", parents: [BASE] },
        mode: "reword",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });
      expect(document.querySelector('[data-quick-rewrite-blocker="dirty"]')).toBeTruthy();
      expect((document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement).disabled).toBe(true);
      dirtyView.unmount();

      // 4. 根提交 Drop
      const rootDropView = render(QuickCommitRewriteModal, {
        opened: makeOpened(),
        commit: { oid: C1, summary: "chore: init", parents: [] },
        mode: "drop",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });
      expect(document.querySelector('[data-quick-rewrite-blocker="root_drop"]')).toBeTruthy();
      expect((document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement).disabled).toBe(true);
      rootDropView.unmount();

      // 5. 其他分支提交与当前分支共享已推送祖先（plan.published === true 且 commits 中不含目标提交）：
      // 必须按 not_in_range 拦截，不误报为已推送且不展示错误分支的交互式变基按钮。
      const otherBranchCommit = "f".repeat(40);
      api.interactiveRebasePlan.mockResolvedValueOnce(
        makePlan({
          base: BASE,
          headOid: C2,
          commits: [{ oid: C1, summary: "feat: first", message: "feat: first", authorName: "Ada", authoredAt: 1 }],
          published: true,
          publishedRefs: ["origin/feature"],
        }),
      );
      render(QuickCommitRewriteModal, {
        opened: makeOpened(),
        commit: { oid: otherBranchCommit, summary: "other branch work", parents: [BASE] },
        mode: "reword",
        disabled: false,
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
        onOpenInteractiveRebase: vi.fn(),
      });
      await waitFor(() => expect(document.querySelector('[data-quick-rewrite-blocker="not_in_range"]')).toBeTruthy());
      expect(document.querySelector("[data-quick-rewrite-fallback-rebase]")).toBeNull();
      expect((document.querySelector("[data-quick-rewrite-submit]") as HTMLButtonElement).disabled).toBe(true);
    }],
  ]);
}, 7 * STEP_TIMEOUT);
