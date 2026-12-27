// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

/*
 * 远端桥接（T7）：历史、分支、同步、stash、合并都经 op 白名单走同一个远端端口。
 * 这里顶替两处边界——Tauri 命令（本机）与远端端口（SSH）——断言每条远端入口都只发
 * 一次白名单 op、按会话代次组合 DTO，并且绝不回退到本机 Git。
 */
const invoke = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
);

const port = vi.hoisted(() => ({
  targets: vi.fn(),
  open: vi.fn(),
  cancelOpen: vi.fn(),
  close: vi.fn(),
  status: vi.fn(),
  diff: vi.fn(),
  write: vi.fn(),
  recover: vi.fn(),
  call: vi.fn(),
}));

const review = vi.hoisted(() => ({
  begin: vi.fn(),
  accept: vi.fn(),
  end: vi.fn(),
  returnReview: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));

vi.mock("../src/lib/remote-worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/remote-worktree")>();
  return { ...actual, remoteWorktreePort: port, remoteReviewPort: review };
});

import { api, openRemoteRepository } from "../src/lib/api";
import { remoteRepositoryKey } from "../src/lib/remote-worktree";

const hostA = {
  targetId: "host-a",
  targetRevision: "a".repeat(64),
  name: "构建主机 A",
  host: "build-alias",
  effectiveHost: "builder-a.example",
  user: "dev",
  port: 22,
  authMethod: "key",
  defaultPath: "/srv/repo",
};

const hostB = { ...hostA, targetId: "host-b", targetRevision: "b".repeat(64), name: "构建主机 B" };
const keyA = remoteRepositoryKey(hostA.targetId, "/srv/repo");

function snapshot(extra: Record<string, unknown> = {}) {
  return {
    repo: "repo-a",
    root: "/srv/repo",
    host: "build-a",
    head: "a".repeat(40),
    branch: "feature",
    generation: "g1",
    files: [
      { path: "small.txt", xy: " M" },
      { path: "staged.txt", xy: "M " },
      { path: "new.txt", xy: "??" },
    ],
    ...extra,
  };
}

function opened(sessionId = "session-a", snap: unknown = snapshot(), pendingWrite: unknown = null) {
  return { kind: "open", sessionId, snapshot: snap, pendingWrite };
}

function completed(snap: unknown, result: Record<string, unknown> = {}) {
  return {
    state: "completed",
    operationId: "op-1",
    snapshot: snap,
    head: (snap as { head?: string }).head ?? null,
    ...result,
  };
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function diffPage(text: string | Uint8Array, nextCursor: string | null = null) {
  const bytes = typeof text === "string" ? bytesOf(text) : text;
  return { data: btoa(String.fromCharCode(...bytes)), nextCursor };
}

async function openHost(target = hostA, key = keyA, sessionId = "session-a", snap: unknown = snapshot()) {
  port.open.mockResolvedValueOnce(opened(sessionId, snap));
  return api.openRepository(key, 1);
}

beforeEach(() => {
  invoke.mockClear();
  for (const fn of Object.values(port)) fn.mockReset();
  for (const fn of Object.values(review)) fn.mockReset();
  port.targets.mockResolvedValue([hostA, hostB]);
  port.open.mockResolvedValue(opened());
  port.close.mockResolvedValue(undefined);
  port.status.mockResolvedValue(snapshot());
  port.diff.mockResolvedValue(diffPage(""));
  port.write.mockResolvedValue({ state: "unknown", operationId: "x", message: "未准备" });
  port.recover.mockResolvedValue({ state: "unknown", operationId: "x", message: "未准备" });
  port.call.mockResolvedValue({});
  review.accept.mockResolvedValue(undefined);
  review.end.mockResolvedValue(undefined);
  review.returnReview.mockResolvedValue(undefined);
});

afterEach(async () => {
  await api.closeRepository().catch(() => undefined);
});

it("远端桥接：预览后才写，无凭据差异不可暂存，提交未登记不算完成", async () => {
  await runSteps([
    ["撤销合并的预览从远端读取影响，无确认时没有写入", async () => {
      const repository = await openHost();
      port.call.mockResolvedValueOnce({
        repo: "repo-a",
        merge: { generation: 13, wrote: false, paths: ["a.txt"], stashOids: [], note: "", snapshot: {} },
      });

      const preview = await api.abortMerge(keyA, false, repository.generation, 38);
      expect(preview.wrote).toBe(false);
      expect(preview.paths).toEqual(["a.txt"]);
      expect(port.call).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-a", op: "mergeAbortPreview", fields: {} });
    }],
    ["拒绝绕过远端工作区预览的删除与迟到代次的写入", async () => {
      const repository = await openHost();
      const removeFailure = await api.removeWorktree(keyA, false, 39).then(
        () => null,
        (thrown: { code?: string; message?: string }) => thrown,
      );
      expect(removeFailure?.code).toBe("remote_unsupported");
      expect(removeFailure?.message).toContain("所属 SSH 仓库核对这棵工作区的删除预览");
      await expect(api.renameBranch(keyA, "a", "b", repository.generation + 99, 40)).rejects.toMatchObject({ code: "stale" });
      expect(port.call).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(port.write).not.toHaveBeenCalled();
    }],
    ["放弃改动：远端只读预览，确认后只发送一次写入并返回路径处理结果", async () => {
      const repository = await openHost();
      const files = [{
        path: "small.txt", originalPath: null, staged: "none", unstaged: "modified",
        untracked: false, impact: "恢复到索引", recovery: "工作区改动将丢失",
      }];
      const result = { generation: 13, wrote: false, files, boundary: "仅影响所选文件", snapshot: repository.snapshot };
      port.call.mockResolvedValueOnce({ repo: "repo-a", discard: result });
      const preview = await api.discardChanges(keyA, ["small.txt"], false, repository.generation, 39);
      expect(preview.wrote).toBe(false);
      expect(preview.files.map((file) => file.path)).toEqual(["small.txt"]);
      expect(preview.snapshot.files.map((file) => file.path)).toContain("small.txt");
      expect(port.call).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-a", op: "discardPreview", fields: { paths: ["small.txt"] } });

      const after = snapshot({ generation: "g2", files: [{ path: "staged.txt", xy: "M " }] });
      port.call.mockResolvedValueOnce(completed(after, { discard: { ...result, wrote: true } }));
      const done = await api.discardChanges(keyA, ["small.txt"], true, repository.generation, 40);
      expect(port.call.mock.calls[1][0]).toMatchObject({ op: "discard", fields: { paths: ["small.txt"], confirm: true } });
      expect(port.call).toHaveBeenCalledTimes(2);
      expect(done.wrote).toBe(true);
      expect(done.files.map((file) => file.path)).toEqual(["small.txt"]);
      expect(done.snapshot.files.map((file) => file.path)).toEqual(["staged.txt"]);
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["待确认写入期间第二次写入不再发送，重试只核对不重发", async () => {
      const repository = await openHost();
      port.call.mockResolvedValueOnce({ state: "unknown", operationId: "op-9", message: "远端没有回执" });
      await expect(api.fetchRemote(keyA, repository.generation, 41)).rejects.toMatchObject({ code: "write_pending" });
      expect(port.call).toHaveBeenCalledTimes(1);

      await expect(api.fetchRemote(keyA, repository.generation, 42)).rejects.toMatchObject({ code: "write_pending" });
      expect(port.call).toHaveBeenCalledTimes(1);
      expect(port.write).not.toHaveBeenCalled();
    }],
    ["远端差异只有带真实快照和块证明才能进入局部暂存", async () => {
      const repository = await openHost();
      const patch = [
        "diff --git a/small.txt b/small.txt",
        "--- a/small.txt",
        "+++ b/small.txt",
        "@@ -1,1 +1,1 @@",
        "-one",
        "+one!",
        "",
      ].join("\n");

      port.diff.mockResolvedValueOnce({ ...diffPage(patch), hunksStageable: true });
      const legacy = await api.loadDiff(keyA, "small.txt", false, repository.generation, 43);
      expect(legacy.hunks.map((hunk) => hunk.stageable)).toEqual([false]);
      expect(legacy.hunksStageableReason).toContain("没有为这份差异提供可核对的局部暂存快照");

      port.diff.mockResolvedValueOnce({ ...diffPage(patch), hunksStageable: false, hunksStageableReason: "任务差异是只读视图，不能暂存。" });
      const plain = await api.loadDiff(keyA, "small.txt", true, repository.generation, 44);
      expect(plain.hunks[0].stageable).toBe(false);
      expect(plain.hunksStageableReason).toBe("任务差异是只读视图，不能暂存。");

      const token = "6".repeat(64);
      port.diff.mockResolvedValueOnce({
        ...diffPage(patch.replaceAll("small.txt", "current.txt")), hunksStageable: true,
        snapshot: token, stageableHunks: [0],
      });
      const capable = await api.loadDiff(keyA, "current.txt", false, repository.generation, 45);
      expect(capable.hunks.map((hunk) => hunk.stageable)).toEqual([true]);
      expect(capable.snapshot).toBe(token);
      port.call.mockResolvedValueOnce(completed(snapshot({ generation: "g2" })));
      await api.stageHunks(keyA, "current.txt", false, [0], capable.snapshot, repository.generation, 46);
      expect(port.call.mock.calls[0][0]).toMatchObject({
        op: "patch", generation: "g1",
        fields: { path: "current.txt", staged: false, snapshot: token, hunks: [0], original: null },
      });
      expect(port.call).toHaveBeenCalledTimes(1);
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["远端合入没有登记提交：只按 reviewed 送回，并提示无法作为 merged", async () => {
      port.open.mockResolvedValueOnce(opened("session-review"));
      const target = await openRemoteRepository(
        { kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo" },
        { reviewId: "review-3" },
      );
      expect(target.kind).toBe("opened");
      if (target.kind !== "opened") return;

      const oid = "f".repeat(40);
      port.call.mockResolvedValueOnce(completed(snapshot({ generation: "g2", head: oid }), {
        merge: { generation: 13, operation: "merge", oid, summary: "合并分支 feature", files: ["a.txt"], snapshot: {} },
      }));

      const done = await api.completeMerge(keyA, "合并分支 feature", target.repository.generation, 46, "merge");
      expect(done.operation).toBe("merge");
      // 只有远端审查账本确认了阶段，界面才能声明已合入。
      expect(port.call.mock.calls.map((call) => call[0].op)).toEqual(["mergeComplete"]);

      const sent = await api.remoteReturnReview(keyA);
      expect(review.returnReview).toHaveBeenLastCalledWith("review-3", "session-review");
      expect(sent).toMatchObject({ state: "sent", outcome: "reviewed" });
      expect(sent.state === "sent" ? sent.message : "").toContain("远端合入未记录提交，无法作为 merged 送回 Cliora");
      expect(sent).toMatchObject({ caveat: true });
    }],
  ]);
}, 6 * STEP_TIMEOUT);
