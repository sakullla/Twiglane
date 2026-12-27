// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";

/*
 * 主窗口验收（T6）：远端仓库在主窗口和本机仓库共用同一套 DTO 与同一批 API 方法。
 * 这里顶替的是两处边界——Tauri 命令（本机）与远端端口（SSH）——然后断言：
 * 打开/刷新/分页差异/暂存/提交都返回同一套 DTO；仓库键隔离两台主机的同名路径；
 * 迟到的响应、断线只读与待确认写入都不会回退到本机 Git。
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
  events: vi.fn(),
  cancelReads: vi.fn(),
}));

const review = vi.hoisted(() => ({
  begin: vi.fn(),
  accept: vi.fn(),
  end: vi.fn(),
  returnReview: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const tauriListeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, callback: (event: { payload: unknown }) => void) => {
    tauriListeners.set(name, callback);
    return () => {
      if (tauriListeners.get(name) === callback) tauriListeners.delete(name);
    };
  }),
}));

vi.mock("../src/lib/remote-worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/remote-worktree")>();
  return { ...actual, remoteWorktreePort: port, remoteReviewPort: review };
});

import { api, listenEvent, openRemoteRepository, remoteRepositoryState, resetBackgroundFetchRounds } from "../src/lib/api";
import {
  REMOTE_AGENT_FEATURES,
  REMOTE_READ_OPS,
  REMOTE_TERMINAL_OPS,
  REMOTE_WRITE_OPS,
  remoteRepositoryKey,
} from "../src/lib/remote-worktree";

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
const keyB = remoteRepositoryKey(hostB.targetId, "/srv/repo");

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

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function page(text: string | Uint8Array, nextCursor: string | null = null) {
  const bytes = typeof text === "string" ? bytesOf(text) : text;
  return { data: btoa(String.fromCharCode(...bytes)), nextCursor };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function openHost(target = hostA, key = keyA, sessionId = "session-a", snap: unknown = snapshot()) {
  port.open.mockResolvedValueOnce({ ...opened(sessionId, snap), hostName: target.name });
  return api.openRepository(key, 1);
}

type Call = [string, Record<string, unknown> | undefined];
let fetchHold: { resolve: (value: unknown) => void; reject: (reason: unknown) => void };
let cancelRejects: unknown;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function calls(): Call[] {
  return invoke.mock.calls as Call[];
}

beforeEach(() => {
  invoke.mockClear();
  for (const fn of Object.values(port)) fn.mockReset();
  for (const fn of Object.values(review)) fn.mockReset();
  port.targets.mockResolvedValue([hostA, hostB]);
  port.open.mockResolvedValue(opened());
  port.close.mockResolvedValue(undefined);
  port.status.mockResolvedValue(snapshot());
  port.diff.mockResolvedValue(page(""));
  port.write.mockResolvedValue({ state: "unknown", operationId: "x", message: "未准备" });
  port.recover.mockResolvedValue({ state: "unknown", operationId: "x", message: "未准备" });
  review.accept.mockResolvedValue(undefined);
  review.end.mockResolvedValue(undefined);
  review.returnReview.mockResolvedValue(undefined);
});

afterEach(async () => {
  await api.closeRepository().catch(() => undefined);
});

/** 本地仓库后台获取的默认响应。 */
function prepareLocalFetch() {
  resetBackgroundFetchRounds();
  invoke.mockReset();
  cancelRejects = { code: "cancelled", message: "已取消远程操作。", generation: 6 };
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "fetch_remote" && args?.background) {
      return new Promise((resolve, reject) => {
        fetchHold = { resolve, reject };
      });
    }
    if (command === "cancel_remote") {
      // 后端取消在途的后台获取：获取以 cancelled 结束，代次已推进一格（后端确认是唯一变化才带代次）。
      if (cancelRejects) fetchHold.reject(cancelRejects);
      return undefined;
    }
    return { generation: (args?.generation as number) + 1, committed: true };
  });
}

afterEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async () => ({ ok: true }));
});

it("远端命令白名单与特性清单和 Rust 协议对齐", async () => {
  await runSteps([
    ["白名单与 Rust 侧的 BRIDGE_READ_OPS / BRIDGE_WRITE_OPS 逐项一致", async () => {
      const { readFileSync } = await import("node:fs");
      const source = readFileSync(new URL("../src-tauri/crates/twiglane-remote/src/remote_worktree.rs", import.meta.url), "utf8");
      const declared = (name: string): string[] => {
        const marker = `const ${name}: &[&str] = &[`;
        const start = source.indexOf(marker);
        expect(start, `缺少 ${name}`).toBeGreaterThanOrEqual(0);
        const end = source.indexOf("];", start);
        const block = source.slice(start + marker.length, end);
        return [...block.matchAll(/"([A-Za-z]+)"/g)].map((match) => match[1]);
      };
      expect([...REMOTE_READ_OPS]).toEqual(declared("BRIDGE_READ_OPS"));
      expect([...REMOTE_WRITE_OPS]).toEqual(declared("BRIDGE_WRITE_OPS"));
      expect([...REMOTE_TERMINAL_OPS]).toEqual(declared("TERMINAL_OPS"));
      // 有独立命令的 op 不经桥接，避免同一条能力出现两个入口。
      for (const op of ["open", "status", "diff", "write", "recover"]) {
        expect([...REMOTE_READ_OPS, ...REMOTE_WRITE_OPS]).not.toContain(op);
      }
    }],
    ["REMOTE_READ_OPS / REMOTE_WRITE_OPS / REMOTE_AGENT_FEATURES 与 Rust 声明逐项一致", async () => {
      const { readFileSync } = await import("node:fs");
      const { resolve } = await import("node:path");
      const bridgeSource = readFileSync(resolve(process.cwd(), "src-tauri/crates/twiglane-remote/src/remote_worktree.rs"), "utf8");
      const serverSource = readFileSync(resolve(process.cwd(), "remote-agent/v2/src/server.rs"), "utf8");

      const declared = (source: string, name: string): string[] => {
        const marker = `const ${name}: &[&str] = &[`;
        const start = source.indexOf(marker);
        expect(start, `缺少 ${name}`).toBeGreaterThanOrEqual(0);
        const end = source.indexOf("];", start);
        const block = source.slice(start + marker.length, end);
        return [...block.matchAll(/"([A-Za-z0-9_]+)"/g)].map((match) => match[1]);
      };

      expect([...REMOTE_READ_OPS]).toEqual(declared(bridgeSource, "BRIDGE_READ_OPS"));
      expect([...REMOTE_WRITE_OPS]).toEqual(declared(bridgeSource, "BRIDGE_WRITE_OPS"));
      expect([...REMOTE_AGENT_FEATURES]).toEqual(declared(serverSource, "AGENT_FEATURES"));

      expect(REMOTE_READ_OPS).toContain("stashCount");
      expect(REMOTE_READ_OPS).toContain("stashRestoreFilePreview");
      expect(REMOTE_WRITE_OPS).toContain("stashRestoreFile");
      expect(REMOTE_AGENT_FEATURES).toContain("diff_options");
      expect(REMOTE_AGENT_FEATURES).toContain("stash_export_patch");
      expect(REMOTE_AGENT_FEATURES).toContain("history_multi_branches");
    }],
  ]);
}, 2 * STEP_TIMEOUT);

it("远端提交与推送：被拒、结果未知、丢失回执", async () => {
  await runSteps([
    ["暂存与提交复用同一个 StatusSnapshot / CommitResult，且不落回本机 Git", async () => {
      const repository = await openHost();
      const staged = snapshot({ generation: "g2" });
      port.call.mockResolvedValueOnce({ state: "completed", operationId: "op-1", snapshot: staged });

      const afterStage = await api.stageFiles(keyA, ["small.txt", "new.txt"], repository.generation, 7);
      expect(port.call).toHaveBeenCalledExactlyOnceWith({
        sessionId: "session-a", op: "stage", fields: { paths: ["small.txt", "new.txt"] }, generation: "g1",
      });
      expect(afterStage.generation).toBeGreaterThan(repository.generation);

      port.status.mockResolvedValue(staged);
      port.write.mockResolvedValueOnce({
        state: "completed",
        operationId: "op-2",
        snapshot: snapshot({ generation: "g3", files: [], head: "b".repeat(40) }),
      });
      const commit = await api.commitChanges(keyA, "远端提交\n\n正文不进入 summary", afterStage.generation, 8);
      expect(port.write.mock.calls[0][0]).toMatchObject({ op: "commit", message: "远端提交\n\n正文不进入 summary" });
      expect(commit).toMatchObject({ oid: "b".repeat(40), branch: "feature", pushed: false, summary: "远端提交" });
      expect(commit.snapshot.files).toEqual([]);
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["uses the Git snapshot for hunk and line writes, and sends batches as arrays", async () => {
      const repo = await openHost();
      const token = "f".repeat(64);
      port.diff.mockResolvedValueOnce({
        ...page("@@ -1 +1 @@\n-old\n+new\n"),
        snapshot: token, hunksStageable: true, stageableHunks: [0],
      });
      const diff = await api.loadDiff(keyA, "small.txt", false, repo.generation, 1);
      expect(diff.snapshot).toBe(token);
      expect(diff.hunks[0].stageable).toBe(true);
      const success = { state: "completed", operationId: "patch", snapshot: snapshot({ generation: "g2" }) };
      port.call.mockResolvedValue(success);
      const staged = await api.stageHunks(keyA, "small.txt", false, [0], diff.snapshot, repo.generation, 2, "before.txt");
      const lines = [{ hunkIndex: 0, kind: "add", oldNo: null, newNo: 1 }] as const;
      await api.stageLines(keyA, "small.txt", true, [...lines], diff.snapshot, staged.generation, 3);
      await api.unstageFiles(keyA, ["small.txt", "new.txt"], staged.generation, 4);
      expect(port.call.mock.calls.map(([request]) => [request.op, request.fields])).toEqual([
        ["patch", { path: "small.txt", staged: false, hunks: [0], original: "before.txt", snapshot: token }],
        ["patch", { path: "small.txt", staged: true, lines, original: null, snapshot: token }],
        ["unstage", { paths: ["small.txt", "new.txt"] }],
      ]);
      expect(port.write).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["retains the confirmed commit after a rejected push and only pushes after reconnect", async () => {
      const repo = await openHost();
      const head = "c".repeat(40);
      const committed = snapshot({ generation: "g2", head, files: [] });
      const continuation = { head, branch: "feature", commitOperationId: "commit1" };
      port.write.mockResolvedValueOnce({
        state: "completed", operationId: "commit1", snapshot: committed, pushContinuations: [continuation],
      });
      port.call.mockResolvedValueOnce({
        state: "failed", operationId: "push1", code: "push_failed", message: "upstream rejected the push",
      });
      port.status.mockResolvedValue(committed);
      const report = await api.commitAndPush(keyA, "new commit", repo.generation, 1);
      expect(report).toMatchObject({ committed: true, pushed: false, retryPush: true, oid: head });
      expect(port.write).toHaveBeenCalledWith(expect.objectContaining({ op: "commit", pushAfter: true }));

      port.open.mockResolvedValueOnce({ ...opened("session-reopened", committed), pushContinuations: [continuation] });
      const reopened = await api.openRepository(keyA, 2);
      expect(remoteRepositoryState(keyA)?.pushContinuation).toEqual(continuation);
      await expect(api.commitAndPush(keyA, "do not repeat", reopened.generation, 3))
        .rejects.toMatchObject({ code: "push_pending" });
      port.call.mockResolvedValueOnce({
        state: "completed", operationId: "push2", snapshot: committed, pushContinuations: [],
      });
      await api.retryRemotePush(keyA, reopened.generation);
      expect(port.write).toHaveBeenCalledTimes(1);
      expect(port.call.mock.calls.map(([request]) => [request.op, request.fields])).toEqual([
        ["resumePush", { commitOperationId: "commit1" }],
        ["resumePush", { commitOperationId: "commit1" }],
      ]);
      expect(remoteRepositoryState(keyA)?.pushContinuation).toBeNull();
    }],
    ["reconciles the original uncertain push after reconnect without repeating either stage", async () => {
      const repo = await openHost();
      const head = "c".repeat(40);
      const committed = snapshot({ generation: "g2", head, files: [] });
      const continuation = { head, branch: "feature", commitOperationId: "commit1" };
      port.write.mockResolvedValueOnce({
        state: "completed", operationId: "commit1", snapshot: committed, pushContinuations: [continuation],
      });
      port.call.mockResolvedValueOnce({ state: "unknown", operationId: "push1", op: "resumePush", message: "连接已断开" });
      const report = await api.commitAndPush(keyA, "new commit", repo.generation, 1);
      expect(report).toMatchObject({ committed: true, pushed: false, oid: head, pushUnconfirmed: true });
      expect(remoteRepositoryState(keyA)?.pending).toBe(true);

      port.open.mockResolvedValueOnce({
        ...opened("session-reopened", committed, { operationId: "push1", op: "resumePush" }),
        pushContinuations: [continuation],
      });
      port.recover.mockResolvedValueOnce({
        state: "completed", operationId: "push1", snapshot: committed, pushContinuations: [],
      });
      await api.openRepository(keyA, 2);
      expect(port.recover).toHaveBeenCalledExactlyOnceWith("session-reopened", "push1");
      expect(port.write).toHaveBeenCalledTimes(1);
      expect(port.call).toHaveBeenCalledTimes(1);
      expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false, pushContinuation: null });
    }],
    ["reconciles a lost commit receipt and only pushes the confirmed commit", async () => {
      const repo = await openHost();
      const head = "c".repeat(40);
      const committed = snapshot({ generation: "g2", head, files: [] });
      port.write.mockImplementationOnce(async (request) => ({
        state: "unknown", operationId: request.operationId, op: "commitAndPush", message: "连接已断开",
      }));
      await expect(api.commitAndPush(keyA, "new commit", repo.generation, 1)).rejects.toMatchObject({ code: "write_pending" });
      const pendingWrite = { operationId: port.write.mock.lastCall![0].operationId, op: "commitAndPush" };
      const continuation = { head, branch: "feature", commitOperationId: pendingWrite.operationId };
      expect(port.call).not.toHaveBeenCalled();

      port.open.mockResolvedValueOnce(opened("session-reopened", committed, pendingWrite));
      port.recover.mockResolvedValueOnce({
        state: "completed", operationId: pendingWrite.operationId, snapshot: committed, pushContinuations: [continuation],
      });
      const reopened = await api.openRepository(keyA, 2);
      expect(port.recover).toHaveBeenCalledExactlyOnceWith("session-reopened", pendingWrite.operationId);
      expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false, pushContinuation: continuation });
      port.call.mockResolvedValueOnce({
        state: "completed", operationId: "push1", snapshot: committed, pushContinuations: [],
      });
      await api.retryRemotePush(keyA, reopened.generation);
      expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["resumePush"]);
      expect(port.write).toHaveBeenCalledTimes(1);
    }],
    ["shows an incomplete push after some remote refs were updated", async () => {
      const repo = await openHost();
      const message = "部分远程引用已更新。Git 拒绝了其他引用。";
      port.call.mockResolvedValueOnce({
        state: "partial", operationId: "push1", code: "push_rejected", phase: "refs_pushed", message,
      });
      port.status.mockResolvedValueOnce(snapshot({ generation: "g2" }));
      await expect(api.pushBranch(keyA, repo.generation, 1)).rejects.toMatchObject({ code: "push_rejected", message });
      expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false, recoveryNotice: message });
      expect(port.call).toHaveBeenCalledTimes(1);
    }],
  ]);
}, 6 * STEP_TIMEOUT);

it("远端明确失败与结果未知", async () => {
  await runSteps([
    ["hook_rejected、hook_failed 与 signing_failed 都是确定没写入：不留待核对，可以直接重试", async () => {
      const repo = await openHost();
      for (const [index, code] of ["hook_rejected", "hook_failed", "signing_failed"].entries()) {
        port.write.mockRejectedValueOnce({ code, message: `远端拒绝：${code}` });
        await expect(api.commitChanges(keyA, "远端提交", repo.generation, 20 + index)).rejects.toMatchObject({ code });
        expect(remoteRepositoryState(keyA)?.pending, `${code} 不等于结果未知`).toBe(false);
      }
      expect(port.write).toHaveBeenCalledTimes(3);
      expect(port.recover).not.toHaveBeenCalled();
    }],
    ["后台获取回「未知」时按操作 ID 查回执：确认未生效即清除待核对，后续写入照常", async () => {
      const repo = await openHost();
      port.call.mockResolvedValueOnce({ state: "unknown", operationId: "bg1", op: "fetch", message: "连接抖动" });
      port.recover.mockResolvedValueOnce({ state: "failed", operationId: "bg1", code: "fetch_failed", message: "获取没有执行。" });
      await expect(api.fetchRemote(keyA, repo.generation, 1, null, { background: true }))
        .rejects.toMatchObject({ code: "fetch_failed" });
      expect(port.recover).toHaveBeenCalledWith("session-a", "bg1");
      expect(remoteRepositoryState(keyA)?.pending).toBe(false);
      port.call.mockResolvedValueOnce({ state: "completed", operationId: "stage1", snapshot: snapshot({ generation: "g2" }) });
      const staged = await api.stageFiles(keyA, ["small.txt"], repo.generation, 2);

      // 回执确认已完成：这一轮算成功，状态随之推进。
      port.call.mockResolvedValueOnce({ state: "unknown", operationId: "bg2", op: "fetch", message: "连接抖动" });
      port.recover.mockResolvedValueOnce({ state: "completed", operationId: "bg2", snapshot: snapshot({ generation: "g3" }) });
      const fetched = await api.fetchRemote(keyA, staged.generation, 3, null, { background: true });
      expect(fetched.generation).toBeGreaterThan(staged.generation);
      expect(port.recover).toHaveBeenLastCalledWith("session-a", "bg2");
      expect(remoteRepositoryState(keyA)?.pending).toBe(false);
    }],
    ["后台获取连回执都拿不到时保留待核对并以 write_pending 报出（同步按钮标注），不静默", async () => {
      const repo = await openHost();
      port.call.mockRejectedValueOnce({ code: "remote_io", message: "broken pipe" });
      await expect(api.fetchRemote(keyA, repo.generation, 1, null, { background: true }))
        .rejects.toMatchObject({ code: "write_pending", message: expect.stringContaining("后台获取的结果没有确认") });
      expect(remoteRepositoryState(keyA)?.pending).toBe(true);
      expect(port.recover).not.toHaveBeenCalled();
    }],
    ["新增写前拒绝码清掉 pending，不卡死在 write_pending；非明确错误保留待确认", async () => {
      port.open.mockResolvedValueOnce({
        kind: "open",
        sessionId: "session-definitive",
        snapshot: snapshot(),
        pendingWrite: null,
        hostName: hostA.name,
        capabilities: ["open", "status", "patch", "discardHunks", "stashRestoreFile"],
        features: ["diff_options"],
      });
      const repo = await api.openRepository(keyA, 1);
      const gen = repo.generation;

      for (const code of [
        "full_file_patch_unsupported",
        "stash_missing",
        "file_missing",
        "invalid_oid",
        "not_text",
        "truncated_diff",
        "discard_staged_unsupported",
        "discard_untracked_unsupported",
        "remote_unsupported",
      ]) {
        port.call.mockRejectedValueOnce({ code, message: `拒绝：${code}` });
        await expect(api.stashRestoreFile(keyA, "a".repeat(40), "src/app.ts", false, gen, 30)).rejects.toMatchObject({ code });
        expect(remoteRepositoryState(keyA)?.pending, code).toBe(false);
      }

      // 非预写拒绝错误（如写入中途未知失败）进入待确认态
      port.call.mockResolvedValueOnce({ state: "unknown", operationId: "op-unk", message: "连接中断" });
      await expect(api.stashRestoreFile(keyA, "a".repeat(40), "src/app.ts", false, gen, 31)).rejects.toMatchObject({
        code: "write_pending",
      });
      expect(remoteRepositoryState(keyA)?.pending).toBe(true);
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("远端后台获取与写入让行", async () => {
  await runSteps([
    ["后台获取在途时手动暂存、提交等它结束再写入，代次随获取推进，不被 write_pending 拒绝", async () => {
      const repo = await openHost();
      const hold = deferred<unknown>();
      port.call.mockReturnValueOnce(hold.promise);
      const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
      // 在途的后台获取不算「待核对」，界面不显示重新打开提示。
      expect(remoteRepositoryState(keyA)?.pending).toBe(false);

      port.call.mockResolvedValueOnce({ state: "completed", operationId: "stage1", snapshot: snapshot({ generation: "g3" }) });
      port.write.mockResolvedValueOnce({
        state: "completed", operationId: "commit1", snapshot: snapshot({ generation: "g4", files: [], head: "b".repeat(40) }),
      });
      const staged = api.stageFiles(keyA, ["small.txt"], repo.generation, 2);
      const committed = staged.then((next) => api.commitChanges(keyA, "提交", next.generation, 3));
      await new Promise((resolve) => setTimeout(resolve, 0));
      // 获取没结束前不发出任何手动写入。
      expect(port.call).toHaveBeenCalledTimes(1);
      expect(port.write).not.toHaveBeenCalled();

      hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
      const fetched = await background;
      expect(fetched.generation).toBeGreaterThan(repo.generation);
      // 暂存拿的是获取前的代次：只隔了这一轮获取，换成获取后的代次与令牌。
      const afterStage = await staged;
      expect(port.call.mock.calls[1][0]).toMatchObject({ op: "stage", fields: { paths: ["small.txt"] }, generation: "g2" });
      await expect(committed).resolves.toMatchObject({ oid: "b".repeat(40), pushed: false });
      expect(port.write.mock.calls[0][0]).toMatchObject({ op: "commit", generation: "g3" });
      expect(afterStage.generation).toBeGreaterThan(fetched.generation);
      expect(remoteRepositoryState(keyA)?.pending).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["后台获取在途时提交并推送等待其结束后照常完成", async () => {
      const repo = await openHost();
      const head = "c".repeat(40);
      const hold = deferred<unknown>();
      port.call.mockReturnValueOnce(hold.promise);
      const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
      const committed = snapshot({ generation: "g3", head, files: [] });
      const continuation = { head, branch: "feature", commitOperationId: "commit1" };
      port.write.mockResolvedValueOnce({ state: "completed", operationId: "commit1", snapshot: committed, pushContinuations: [continuation] });
      port.call.mockResolvedValueOnce({ state: "completed", operationId: "push1", snapshot: committed, pushContinuations: [] });
      const report = api.commitAndPush(keyA, "new commit", repo.generation, 2);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(port.write).not.toHaveBeenCalled();
      hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
      await background;
      await expect(report).resolves.toMatchObject({ committed: true, pushed: true, oid: head, pushUnconfirmed: false });
      expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["fetch", "resumePush"]);
    }],
    ["后台获取期间远端状态有外部变化时不换代次：拿获取前代次的暂存以 stale 拒绝、不发送", async () => {
      const repo = await openHost();
      const hold = deferred<unknown>();
      port.call.mockReturnValueOnce(hold.promise);
      const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
      const staged = api.stageFiles(keyA, ["small.txt"], repo.generation, 2);
      // 获取在途时刷新发现远端工作树被外部改动（令牌变化，代次推进）。
      port.status.mockResolvedValueOnce(snapshot({ generation: "g-external" }));
      await api.refreshStatus(keyA, repo.generation, 3);
      hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
      await background;
      await expect(staged).rejects.toMatchObject({ code: "stale" });
      expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["fetch"]);
    }],
    ["后台获取在途时远端放弃修改只等待、不换代次：即使获取是唯一变化也以 stale 拒绝", async () => {
      const repo = await openHost();
      const hold = deferred<unknown>();
      port.call.mockReturnValueOnce(hold.promise);
      const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
      const discard = api.discardChanges(keyA, ["small.txt"], true, repo.generation, 2);
      hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
      await background;
      await expect(discard).rejects.toMatchObject({ code: "stale" });
      expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["fetch"]);
    }],
    ["远端不换代次名单（解决冲突、应用临时保存、还原、修订提交）：以获取前代次发送仍以 stale 拒绝、不发送", async () => {
      const send: Array<[string, (generation: number, requestId: number) => Promise<unknown>]> = [
        ["resolveConflict", (generation, id) => api.resolveConflict(keyA, "a.txt", "ours", null, generation, id)],
        ["stashApply", (generation, id) => api.applyStash(keyA, "f".repeat(40), generation, id)],
        ["revert", (generation, id) => api.revertCommits(keyA, ["f".repeat(40)], "e".repeat(40), true, generation, id)],
        ["amendCommit", (generation, id) => api.amendCommit(keyA, "e".repeat(40), "msg", false, null, true, generation, id)],
      ];
      let id = 10;
      for (const [op, run] of send) {
        await api.closeRepository().catch(() => undefined);
        resetBackgroundFetchRounds();
        port.call.mockReset();
        const repo = await openHost();
        // 获取在途时发起：等获取结束，但不把获取前的代次换成获取后的代次。
        const hold = deferred<unknown>();
        port.call.mockReturnValueOnce(hold.promise);
        const background = api.fetchRemote(keyA, repo.generation, id++, null, { background: true });
        const during = run(repo.generation, id++);
        hold.resolve({ state: "completed", operationId: `bg-${op}`, snapshot: snapshot({ generation: "g2" }) });
        const fetched = await background;
        await expect(during, `${op} 在获取期间`).rejects.toMatchObject({ code: "stale" });
        // 获取已经结束后再拿获取前的代次发起：同样不换代次。
        await expect(run(repo.generation, id++), `${op} 在获取之后`).rejects.toMatchObject({ code: "stale" });
        expect(port.call.mock.calls.map(([request]) => request.op), op).toEqual(["fetch"]);
        expect(remoteRepositoryState(keyA)?.pending, op).toBe(false);
        // 对照：拿获取后的代次照常发送。
        port.call.mockResolvedValueOnce({ state: "failed", operationId: `w-${op}`, code: "nothing", message: "x" });
        await run(fetched.generation, id++).catch(() => undefined);
        expect(port.call.mock.calls.at(-1)?.[0], op).toMatchObject({ op });
      }
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("本地后台获取与写入让行", async () => {
  await runSteps([
    ["提交并推送：先取消后台获取再执行，代次换成获取后的值，不报「正在执行」或「状态已变化」", async () => {
      prepareLocalFetch();
      const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
      const report = api.commitAndPush("/repo", "msg", 5, 2);
      await expect(background).rejects.toMatchObject({ code: "cancelled" });
      await expect(report).resolves.toMatchObject({ committed: true });
      expect(calls().map(([command]) => command)).toEqual(["fetch_remote", "cancel_remote", "commit_and_push"]);
      // 只取消后台获取：带 background，后端确认后台获取仍在途才取消，不碰用户自己的远程操作。
      expect(calls()[1][1]).toEqual({ path: "/repo", background: true });
      expect(calls()[2][1]).toMatchObject({ path: "/repo", message: "msg", generation: 6, requestId: 2 });
    }],
    ["安全强推：后台获取已完成时沿用获取后的代次，lease 期望值原样带上", async () => {
      prepareLocalFetch();
      cancelRejects = null;
      const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
      const pushed = api.forcePushWithLease("/repo", "e".repeat(40), "a".repeat(40), 5, 2);
      await flush();
      // 取消没能打断（例如进程已在收尾）：等获取自己结束，不并发发出强推。
      expect(calls().map(([command]) => command)).toEqual(["fetch_remote", "cancel_remote"]);
      fetchHold.resolve({ generation: 6, fetchedGeneration: 6, branch: null, files: [] });
      // 后端的 fetchedGeneration 不出现在返回给界面的状态里。
      expect(await background).not.toHaveProperty("fetchedGeneration");
      await pushed;
      expect(calls()[2]).toEqual([
        "force_push_with_lease",
        { path: "/repo", expectedOid: "e".repeat(40), expectedHead: "a".repeat(40), generation: 6, requestId: 2 },
      ]);
      // 获取结束后才到达、仍拿着获取前代次的写入同样换代次，不再取消。
      await api.stageFiles("/repo", ["a.txt"], 5, 3);
      expect(calls()[3]).toEqual(["stage_files", { path: "/repo", paths: ["a.txt"], generation: 6, requestId: 3 }]);
      expect(calls().filter(([command]) => command === "cancel_remote")).toHaveLength(1);
    }],
    ["多个手动写入同时等待时只取消一次，都换成获取后的代次", async () => {
      prepareLocalFetch();
      const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
      const first = api.pushBranch("/repo", 5, 2);
      const second = api.stageFiles("/repo", ["a.txt"], 5, 3);
      await expect(background).rejects.toMatchObject({ code: "cancelled" });
      await Promise.all([first, second]);
      expect(calls().filter(([command]) => command === "cancel_remote")).toHaveLength(1);
      expect(calls().filter(([command]) => command !== "fetch_remote" && command !== "cancel_remote").map(([command, args]) => [command, args?.generation]).sort())
        .toEqual([["push_branch", 6], ["stage_files", 6]]);
    }],
    ["获取期间外部文件变更（repo-changed）后不换代次：放弃修改与暂存按原代次发送，由后端以 stale 拒绝", async () => {
      prepareLocalFetch();
      const changes: unknown[] = [];
      const stop = await listenEvent("repo-changed", (payload) => changes.push(payload));
      const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
      // 编辑器保存文件：watcher 推进代次并发出 repo-changed。
      tauriListeners.get("repo-changed")?.({ payload: { path: "/repo", generation: 6, degraded: false } });
      expect(changes).toHaveLength(1);
      const base = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
        // 后端写锁：外部变更后代次已是 7，拿 5（或换算出的 6）来的写入都过期。
        if ((command === "discard_changes" || command === "stage_files") && args?.generation !== 7) {
          throw { code: "stale", message: "仓库状态已变化，请查看刷新后的结果。", generation: 7 };
        }
        return base(command, args);
      });
      const discard = api.discardChanges("/repo", ["a.txt"], true, 5, 2);
      await expect(background).rejects.toMatchObject({ code: "cancelled" });
      await expect(discard).rejects.toMatchObject({ code: "stale" });
      expect(calls().find(([command]) => command === "discard_changes")?.[1]).toMatchObject({ generation: 5 });
      await expect(api.stageFiles("/repo", ["a.txt"], 5, 3)).rejects.toMatchObject({ code: "stale" });
      expect(calls().at(-1)).toEqual(["stage_files", { path: "/repo", paths: ["a.txt"], generation: 5, requestId: 3 }]);
      stop();
    }],
    ["后端没有确认获取是唯一变化（缺 fetchedGeneration、读回代次又变了、失败不带代次）时不换代次", async () => {
      prepareLocalFetch();
      cancelRejects = null;
      let background = api.fetchRemote("/repo", 5, 1, null, { background: true });
      await flush();
      fetchHold.resolve({ generation: 7, fetchedGeneration: null, branch: null, files: [] });
      await background;
      await api.stageFiles("/repo", ["a.txt"], 5, 2);
      expect(calls().at(-1)?.[1]).toMatchObject({ generation: 5 });

      background = api.fetchRemote("/repo", 5, 3, null, { background: true });
      await flush();
      // 获取自己推进到 6，但读回状态时代次已是 7：期间有别的变化。
      fetchHold.resolve({ generation: 7, fetchedGeneration: 6, branch: null, files: [] });
      await background;
      await api.stageFiles("/repo", ["a.txt"], 5, 4);
      expect(calls().at(-1)?.[1]).toMatchObject({ generation: 5 });

      background = api.fetchRemote("/repo", 5, 5, null, { background: true });
      await flush();
      fetchHold.reject({ code: "fetch_failed", message: "获取失败" });
      await expect(background).rejects.toMatchObject({ code: "fetch_failed" });
      await api.stageFiles("/repo", ["a.txt"], 5, 6);
      expect(calls().at(-1)?.[1]).toMatchObject({ generation: 5 });
    }],
    ["破坏性操作与依赖远程跟踪引用的切换/更新分支：即使获取是唯一变化也只等待、不换代次", async () => {
      prepareLocalFetch();
      const send: Array<[string, (generation: number, requestId: number) => Promise<unknown>]> = [
        ["discard_changes", (generation, id) => api.discardChanges("/repo", ["a.txt"], true, generation, id)],
        ["checkout_commit", (generation, id) => api.checkoutCommit("/repo", "f".repeat(40), generation, id)],
        ["undo_commit", (generation, id) => api.undoCommit("/repo", "f".repeat(40), true, generation, id)],
        ["switch_branch", (generation, id) => api.switchBranch("/repo", "origin/feature", generation, id)],
        ["update_branch", (generation, id) => api.updateBranch("/repo", "feature", generation, id)],
        ["resolve_conflict", (generation, id) => api.resolveConflict("/repo", "a.txt", "ours", null, generation, id)],
        ["pop_stash", (generation, id) => api.popStash("/repo", "f".repeat(40), generation, id)],
        ["apply_stash", (generation, id) => api.applyStash("/repo", "f".repeat(40), generation, id)],
        ["revert_commits", (generation, id) => api.revertCommits("/repo", ["f".repeat(40)], "e".repeat(40), true, generation, id)],
        ["amend_commit", (generation, id) => api.amendCommit("/repo", "e".repeat(40), "msg", false, null, true, generation, id)],
      ];
      let id = 10;
      for (const [command, run] of send) {
        const background = api.fetchRemote("/repo", 5, id++, null, { background: true });
        const pending = run(5, id++);
        await expect(background).rejects.toMatchObject({ code: "cancelled" });
        await pending;
        const sent = calls().filter(([name]) => name === command).at(-1);
        expect(sent?.[1], command).toMatchObject({ generation: 5 });
      }
    }],
  ]);
}, 6 * STEP_TIMEOUT);

it("远端会话隔离：旧响应、两台主机、断线只读与只核对不重发", async () => {
  await runSteps([
    ["刷新只在远端状态令牌变化时推进数值代次，旧响应不会被当成新代次", async () => {
      const repository = await openHost();
      const first = repository.generation;

      const same = await api.refreshStatus(keyA, first, 2);
      expect(same.generation).toBe(first);

      port.status.mockResolvedValueOnce(snapshot({ generation: "g2", branch: "other" }));
      const next = await api.refreshStatus(keyA, first, 3);
      expect(next.generation).toBeGreaterThan(first);
      expect(next.branch.name).toBe("other");
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["两台主机的同名工作树路径是不同的仓库,切换后旧会话不再接受写入", async () => {
      await openHost(hostA, keyA, "session-a");
      await openHost(hostB, keyB, "session-b");

      expect(keyA).not.toBe(keyB);
      expect(port.close).toHaveBeenCalledWith("session-a");
      expect(remoteRepositoryState(keyA)).toBeNull();
      expect(remoteRepositoryState(keyB)).toMatchObject({ host: "构建主机 B", path: "/srv/repo" });

      await expect(api.refreshStatus(keyA, 1, 9)).rejects.toMatchObject({ code: "remote_disconnected" });
      await expect(api.stageFiles(keyA, ["small.txt"], 1, 10)).rejects.toMatchObject({ code: "remote_disconnected" });
    }],
    ["迟到的差异响应无法写到另一个仓库上", async () => {
      const repository = await openHost(hostA, keyA, "session-a");
      const lateDiff = deferred<{ data: string; nextCursor: string | null }>();
      port.diff.mockReturnValueOnce(lateDiff.promise);

      const pending = api.loadDiff(keyA, "small.txt", false, repository.generation, 11);
      await openHost(hostB, keyB, "session-b");
      lateDiff.resolve(page("+old host\n"));

      await expect(pending).rejects.toMatchObject({ code: "remote_disconnected" });
    }],
    ["断线后只读：状态读取失败即停止发送写入，已读内容不被改写", async () => {
      const repository = await openHost();
      port.status.mockRejectedValueOnce({ code: "remote_disconnected", message: "SSH 已断开" });

      await expect(api.refreshStatus(keyA, repository.generation, 12)).rejects.toMatchObject({
        code: "remote_disconnected",
      });
      expect(remoteRepositoryState(keyA)).toMatchObject({ connected: false });

      port.write.mockClear();
      await expect(api.stageFiles(keyA, ["small.txt"], repository.generation, 13)).rejects.toMatchObject({
        code: "remote_disconnected",
      });
      await expect(api.loadDiff(keyA, "small.txt", false, repository.generation, 14)).rejects.toMatchObject({
        code: "remote_disconnected",
      });
      // 断线不会发出写入，也不会改用本机 Git。
      expect(port.write).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["待确认写入在打开时只核对回执，不重发原操作", async () => {
      const pendingWrite = { op: "commit", operationId: "5d751ed7-c132-4ae8-b48f-b801db4db2ba" };
      const recovered = snapshot({ generation: "g9", files: [], head: "c".repeat(40) });
      port.open.mockResolvedValueOnce(opened("session-a", snapshot(), pendingWrite));
      port.recover.mockResolvedValueOnce({ state: "completed", operationId: pendingWrite.operationId, snapshot: recovered });

      const repository = await api.openRepository(keyA, 1);
      expect(port.recover).toHaveBeenCalledWith("session-a", pendingWrite.operationId);
      expect(port.write).not.toHaveBeenCalled();
      expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false });
      expect(repository.snapshot.files).toEqual([]);
      expect(repository.snapshot.branch.headOid).toBe("c".repeat(40));
    }],
    ["回执仍未知时保持待确认并禁用写入", async () => {
      const pendingWrite = { op: "stage", operationId: "6d751ed7-c132-4ae8-b48f-b801db4db2ba" };
      port.open.mockResolvedValueOnce(opened("session-a", snapshot(), pendingWrite));
      port.recover.mockResolvedValueOnce({ state: "unknown", operationId: pendingWrite.operationId, message: "远端没有足够证据" });

      const repository = await api.openRepository(keyA, 1);
      expect(remoteRepositoryState(keyA)).toMatchObject({ pending: true });
      await expect(api.stageFiles(keyA, ["small.txt"], repository.generation, 15)).rejects.toMatchObject({
        code: "write_pending",
      });
      await expect(api.commitChanges(keyA, "不应发送", repository.generation, 16)).rejects.toMatchObject({ code: "write_pending" });
      expect(port.write).not.toHaveBeenCalled();
    }],
  ]);
}, 6 * STEP_TIMEOUT);

it("远端打开与克隆：凭据留在桌面，精确取消，保留回执与详情", async () => {
  await runSteps([
    ...[undefined, "https://git.example:8443/tools/gitlab"].map((gitlabInstanceUrl): Step => [
      `keeps PR credentials on the desktop for SSH (explicit GitLab instance: ${gitlabInstanceUrl})`,
      async () => {
        const repository = await openHost();
        const generation = repository.generation;
        const expected = {
          provider: gitlabInstanceUrl ? "gitlab" : "gitea",
          host: "git.example",
          repository: "owner/project",
          repositoryWeb: `${gitlabInstanceUrl ?? "https://git.example"}/owner/project`,
          sourceBranch: "feature",
          ...(gitlabInstanceUrl && { gitlabInstance: { url: gitlabInstanceUrl, remoteFingerprint: "a".repeat(64) } }),
        };
        const ready = { ...expected, status: "ready", remote: "origin", choices: [], providerLabel: gitlabInstanceUrl ? "GitLab" : "Gitea", targetBranch: "main", defaultBranch: "main" };
        invoke.mockResolvedValueOnce(ready);
        const prepared = await api.prepareChangeRequest(keyA, null, generation, 1, gitlabInstanceUrl);
        expect(invoke).toHaveBeenLastCalledWith("remote_change_request", {
          request: { sessionId: "session-a", generation: "g1", action: "prepare", remote: null, ...(gitlabInstanceUrl && { gitlabInstanceUrl }) },
        });
        await api.setChangeRequestToken(keyA, "origin", "test-only-token", generation, 2, prepared);
        expect(invoke).toHaveBeenLastCalledWith("remote_change_request", {
          request: { sessionId: "session-a", generation: "g1", action: "token", remote: "origin", expected, credential: { operation: "set", token: "test-only-token" } },
        });
        await api.createChangeRequest(keyA, "origin", "main", "Deploy", "", generation, 3, prepared);
        expect(invoke).toHaveBeenLastCalledWith("remote_change_request", {
          request: { sessionId: "session-a", generation: "g1", action: "create", remote: "origin", expected, targetBranch: "main", title: "Deploy", body: "" },
        });
        expect(port.call).not.toHaveBeenCalled();
      },
    ]),
    ...["recent", "project", "linked"].map((route): Step => [
      `forwards SSH progress and cancels the exact ${route} shortcut without replacing its anchor`,
      async () => {
        await openHost();
        const path = "/srv/other";
        const key = remoteRepositoryKey(hostA.targetId, path);
        port.call.mockResolvedValueOnce({ repo: "repo-a", worktrees: { items: [{ path, missing: false }] } });
        port.cancelOpen.mockResolvedValue(undefined);
        const started = deferred<void>();
        const reply = deferred<ReturnType<typeof opened>>();
        const progress = { phase: "installing", sentBytes: 1, totalBytes: 10 };
        let lateProgress!: () => void;
        port.open.mockImplementationOnce((_request, notify) => {
          notify(progress);
          lateProgress = () => notify({ phase: "opening" });
          started.resolve();
          return reply.promise;
        });
        const controller = new AbortController();
        const feedback = { signal: controller.signal, onProgress: vi.fn(), onAdopting: vi.fn() };
        const opening = route === "recent" ? api.openRepository(key, 2, feedback)
          : route === "project" ? api.openRemoteProjectRepository(key, "project-host", feedback)
          : api.openLinkedWorktree(keyA, path, feedback);
        await started.promise;
        const request = port.open.mock.lastCall![0];
        expect(request).toMatchObject({ path, targetId: hostA.targetId, targetRevision: hostA.targetRevision, allowInstall: false });
        if (route === "project") expect(request.projectHostId).toBe("project-host");
        expect(feedback.onProgress).toHaveBeenCalledExactlyOnceWith(progress);
        controller.abort();
        lateProgress();
        expect(port.cancelOpen).toHaveBeenCalledExactlyOnceWith(request.requestId);
        expect(feedback.onProgress).toHaveBeenCalledTimes(1);
        reply.resolve(opened("late-session", snapshot({ repo: "late", root: path })));
        await expect(opening).rejects.toMatchObject({ code: "cancelled" });
        expect(port.close).toHaveBeenCalledWith("late-session");
        expect(feedback.onAdopting).not.toHaveBeenCalled();
        expect(remoteRepositoryState(keyA)).toMatchObject({ connected: true, connectionId: "session-a" });
      },
    ]),
    ["keeps an SSH clone receipt when connection cancellation races with provisioning", async () => {
      const controller = new AbortController();
      port.cancelOpen.mockResolvedValueOnce(undefined);
      const operationId = "90246be1-b60b-4a6b-8069-bab76060e3f1";
      const reply = { kind: "provision_pending" as const, operationId, message: "结果待核对" };
      const task = vi.fn();
      port.open.mockImplementationOnce(async () => {
        controller.abort();
        return reply;
      });
      const location = { kind: "ssh" as const, hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv" };
      const provision = { kind: "clone" as const, url: "https://git.example/r.git", name: "r" };
      await expect(openRemoteRepository(location, {
        signal: controller.signal, provision, onCloneTask: task,
      })).resolves.toEqual(reply);
      expect(task).toHaveBeenCalledWith("remote:" + port.open.mock.calls[0][0].requestId);
      port.open.mockResolvedValueOnce(reply);
      await expect(openRemoteRepository(location, {
        provision, checkPendingProvision: operationId, keepBackground: () => true,
      })).resolves.toEqual(reply);
      expect(port.open.mock.lastCall?.[0]).toMatchObject({ checkPendingProvision: operationId });
      expect(port.open.mock.lastCall?.[0]).not.toHaveProperty("replacePendingProvision");
    }],
    ...[
      { code: "clone_open", message: "克隆已完成，请直接打开 /srv/r。" },
      { code: "cancelled", message: "已取消克隆，请检查残留目录 /srv/r。" },
    ].map((failure): Step => [
      `保留克隆详情：${failure.code}`,
      async () => {
        const controller = new AbortController();
        port.cancelOpen.mockResolvedValueOnce(undefined);
        port.open.mockImplementationOnce(async () => {
          controller.abort();
          throw failure;
        });
        await expect(openRemoteRepository({
          kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv",
        }, {
          signal: controller.signal,
          provision: { kind: "clone", url: "https://git.example/r.git", name: "r" },
        })).rejects.toMatchObject(failure);
      },
    ]),
    ["安装需要显式确认；未确认不发起传输", async () => {
      port.open.mockResolvedValueOnce({ kind: "install_required", version: "v2", size: 2048, confirmationId: "offer-1" });

      const offer = await openRemoteRepository({
        kind: "ssh",
        hostId: hostA.targetId,
        hostRevision: hostA.targetRevision,
        path: "/srv/repo",
      });
      expect(offer).toMatchObject({ kind: "install_required", version: "v2", size: 2048, confirmationId: "offer-1" });
      expect(port.open.mock.calls[0][0]).toMatchObject({ allowInstall: false });
      expect(port.open.mock.calls[0][0].installConfirmation).toBeUndefined();

      port.open.mockResolvedValueOnce(opened("session-installed"));
      const installed = await openRemoteRepository(
        { kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo" },
        { allowInstall: true, installConfirmation: "offer-1" },
      );
      expect(installed.kind).toBe("opened");
      expect(port.open.mock.calls[1][0]).toMatchObject({ allowInstall: true, installConfirmation: "offer-1" });
    }],
  ]);
}, 9 * STEP_TIMEOUT);

it("远端不可逆操作：强推 lease、放弃、删除工作区、批量部分失败", async () => {
  await runSteps([
    ["bridges the safe force push as an optional preview + lease write on the SSH host", async () => {
      const repo = await openHost();
      const expectedOid = "e".repeat(40);
      const preview = {
        generation: 99, branch: "main", upstream: "origin/main", remote: "origin", remoteRef: "refs/heads/main",
        expectedOid, headOid: "a".repeat(40), overwritten: [], overwrittenTruncated: false, pushing: [], pushingTruncated: false,
      };
      port.call.mockResolvedValueOnce({ repo: "repo-a", preview });
      const read = await api.forcePushPreview(keyA, repo.generation, 1);
      expect(read).toMatchObject({ expectedOid, generation: repo.generation });
      expect(port.call.mock.calls[0][0]).toMatchObject({ sessionId: "session-a", op: "forcePushPreview" });
      port.call.mockResolvedValueOnce({ state: "completed", operationId: "force1", snapshot: snapshot({ generation: "g2" }) });
      const expectedHead = "a".repeat(40);
      const pushed = await api.forcePushWithLease(keyA, expectedOid, expectedHead, repo.generation, 2);
      expect(port.call.mock.calls[1][0]).toMatchObject({
        sessionId: "session-a", op: "forcePushWithLease", fields: { expectedOid, expectedHead },
      });
      // 旧组件没有这项可选能力：提示更新组件，不当成协议不匹配，也不回退本机 Git。
      const latest = { generation: pushed.generation };
      port.call.mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
      await expect(api.forcePushPreview(keyA, latest.generation, 3)).rejects.toMatchObject({ code: "remote_unsupported" });
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["bridges hunk/line discard and stash pop as SSH writes with receipts", async () => {
      const repo = await openHost();
      const after = snapshot({ generation: "g2", status: { ...repo.snapshot, backupId: "backup-hunk", backupSkipped: [] } });
      port.call.mockResolvedValueOnce({ state: "completed", operationId: "d1", snapshot: after });
      const discarded = await api.discardHunks(keyA, "small.txt", false, [0], "snap-1", repo.generation, 1);
      expect(port.call.mock.calls[0][0]).toMatchObject({
        sessionId: "session-a", op: "discardHunks", fields: { path: "small.txt", staged: false, snapshot: "snap-1", hunks: [0] },
      });
      expect(discarded.generation).toBeGreaterThan(repo.generation);
      expect(discarded.backupId).toBe("backup-hunk");

      const lines = [{ hunk: 0, line: 1 }] as never;
      port.call.mockResolvedValueOnce({ state: "completed", operationId: "d2", snapshot: snapshot({ generation: "g3" }) });
      const byLine = await api.discardLines(keyA, "small.txt", false, lines, "snap-2", discarded.generation, 2);
      expect(byLine.backupId).toBeUndefined();
      expect(port.call.mock.calls[1][0]).toMatchObject({ op: "discardLines", fields: { path: "small.txt", snapshot: "snap-2", lines } });

      // 快照已变：远端整体拒绝，明确没有放弃任何内容，不留待确认记录。
      port.call.mockResolvedValueOnce({ state: "failed", operationId: "d3", code: "stale_patch", message: "差异已变化，未写入。" });
      await expect(api.discardHunks(keyA, "small.txt", false, [0], "old", byLine.generation, 3)).rejects.toMatchObject({ code: "stale_patch" });
      expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false });

      const oid = "1".repeat(40);
      port.call.mockResolvedValueOnce({
        state: "completed", operationId: "p1", snapshot: snapshot({ generation: "g4" }),
        stash: { generation: 100, oid, kept: false, operation: "stash", conflicted: false, conflictPaths: [], canAbortMerge: false, note: "", snapshot: {} },
      });
      const popped = await api.popStash(keyA, oid, byLine.generation, 4);
      expect(port.call.mock.calls[3][0]).toMatchObject({ op: "stashPop", fields: { oid } });
      expect(popped).toMatchObject({ kept: false, conflicted: false });
      expect(popped.snapshot.generation).toBe(popped.generation);
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["creates a linked worktree on the SSH host and removes one together with its branches from the anchor session", async () => {
      const repo = await openHost();
      port.call.mockResolvedValueOnce({
        state: "completed", operationId: "w1", snapshot: snapshot({ generation: "g2" }),
        worktree: { path: "/srv/repo-spike", branch: "spike", generation: 100 },
      });
      const created = await api.createWorktree(keyA, "spike", "main", "/srv", "repo-spike", repo.generation, 1);
      expect(port.call.mock.calls[0][0]).toMatchObject({
        sessionId: "session-a", op: "worktreeCreate", fields: { name: "spike", start: "main", parent: "/srv", directory: "repo-spike" },
      });
      expect(created).toMatchObject({ path: "/srv/repo-spike", branch: "spike" });

      const target = "/srv/repo-spike";
      const plan = { branch: "spike", branchMerged: true, remoteBranch: "origin/spike", remoteMerged: true, mergeBases: ["main"] };
      port.call.mockResolvedValueOnce({ repo: "repo-a", target, plan });
      expect(await api.linkedWorktreeBranchPlan(keyA, target)).toEqual(plan);
      expect(port.call.mock.calls[1][0]).toMatchObject({ op: "worktreeBranchPlan", fields: { target } });
      port.call.mockResolvedValueOnce({ repo: "repo-a", target: "/srv/other", plan });
      await expect(api.linkedWorktreeBranchPlan(keyA, target)).rejects.toMatchObject({ code: "remote_protocol" });

      const preview = { target, token: "f".repeat(64), branch: "spike", head: "a".repeat(40) };
      const removal = { branch: "spike", branchDeleted: true, remoteBranch: "origin/spike", remoteDeleted: true, removedWorktree: target };
      port.call.mockResolvedValueOnce({ state: "completed", operationId: "w2", snapshot: snapshot({ generation: "g3" }), removal });
      const outcome = await api.removeLinkedWorktreeWithBranches(keyA, preview, false, true, true, created.generation);
      expect(port.call.mock.calls[3][0]).toMatchObject({
        op: "worktreeRemoveWithBranches",
        fields: { target, targetToken: preview.token, force: false, deleteBranch: true, deleteRemote: true },
      });
      expect(outcome.removal).toMatchObject({ branchDeleted: true, remoteDeleted: true });
      expect(outcome.snapshot.generation).toBeGreaterThan(created.generation);

      // 按工作区路径直接调用：要求在所属仓库核对，不再是“暂不支持”。
      const linkedKey = remoteRepositoryKey(hostA.targetId, target);
      await expect(api.worktreeBranchPlan(linkedKey)).rejects.toMatchObject({ message: expect.not.stringContaining("暂不支持") });
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["文件保存保留版本摘要，并把已确认的编辑冲突和预期回执区分开", async () => {
      const { generation } = await openHost();
      port.call
        .mockResolvedValueOnce({ state: "failed", operationId: "first", code: "edit_conflict", message: "文件在编辑期间已变化" })
        .mockResolvedValueOnce({
          state: "completed", operationId: "second", snapshot: snapshot({ generation: "g2" }),
          edit: { path: "小.txt", text: "next\n", digest: "b".repeat(64), generation: 2 },
        });
      await expect(api.repositoryEditSave(keyA, "小.txt", "a".repeat(64), "draft", generation, 81)).rejects.toMatchObject({ code: "edit_conflict" });
      expect(remoteRepositoryState(keyA)?.pending).toBe(false);
      const saved = await api.repositoryEditSave(keyA, "小.txt", "c".repeat(64), "next\n", generation, 82);
      expect(saved).toMatchObject({ text: "next\n", digest: "b".repeat(64) });
      expect(saved.generation).toBeGreaterThan(generation);
      expect(port.call.mock.calls[1][0]).toEqual({
        sessionId: "session-a", op: "editSave", generation: "g1",
        fields: { path: "小.txt", expectedDigest: "c".repeat(64), content: "next\n" },
      });
      expect(invoke).not.toHaveBeenCalled();
    }],
    ["远端批量删除保留实际部分失败，重复删除不会切成永久模式", async () => {
      const { generation } = await openHost();
      port.call.mockResolvedValueOnce({
        state: "completed", operationId: "delete", snapshot: snapshot({ generation: "g2" }),
        delete: { deleted: ["one.txt"], skipped: [], failures: [{ path: "two.txt", code: "trash_failed", message: "回收站不可用" }] },
      });
      const result = await api.repositoryDeleteEntries(keyA, ["one.txt", "two.txt"], false, generation, 85);
      expect(result.deleted).toEqual(["one.txt"]);
      expect(result.failures).toMatchObject([{ path: "two.txt", code: "trash_failed" }]);
      expect(port.call).toHaveBeenCalledOnce();
      expect(port.call.mock.calls[0][0].fields.permanent).toBe(false);
    }],
  ]);
}, 5 * STEP_TIMEOUT);
