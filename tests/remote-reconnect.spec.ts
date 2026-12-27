import { cleanup } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";

/*
 * SSH 断线自动重连（R7）与分阶段打开进度（R9）的前端行为：
 * - 调度：断线（可重试码）后按 1/2/5/10/30 秒重试 5 次，之后停止并保留手动重连；
 *   不可重试码不自动重连。
 * - 重连：会话原地恢复，先按原操作 ID 核对待确认写入，核对完成前写入禁用，再刷新状态；
 *   旧终端失效，可以在新连接上新建终端。
 * - 状态栏与阶段进度组件的显示。
 */
const invoke = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
);

const port = vi.hoisted(() => ({
  targets: vi.fn(),
  open: vi.fn(),
  cancelOpen: vi.fn(),
  reconnect: vi.fn(),
  cancelReconnect: vi.fn(),
  close: vi.fn(),
  status: vi.fn(),
  diff: vi.fn(),
  write: vi.fn(),
  recover: vi.fn(),
  call: vi.fn(),
  events: vi.fn(),
  cancelReads: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

vi.mock("../src/lib/remote-worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/remote-worktree")>();
  return {
    ...actual,
    remoteWorktreePort: port,
    remoteReviewPort: { begin: vi.fn(), accept: vi.fn(), end: vi.fn(), returnReview: vi.fn() },
  };
});

import { api, reconnectRemoteRepository, remoteRepositoryState } from "../src/lib/api";
import { remoteRepositoryKey } from "../src/lib/remote-worktree";
import {
  RECONNECT_DELAYS_MS,
  RECONNECT_FINAL_CODES,
  RECONNECT_STABLE_MS,
  RemoteConnectionMonitor,
} from "../src/lib/remote-connection.svelte";

const host = {
  targetId: "host-a",
  targetRevision: "a".repeat(64),
  name: "构建主机 A",
  host: "build-alias",
  user: "dev",
  port: 22,
  authMethod: "key",
  defaultPath: "/srv/repo",
};

const key = remoteRepositoryKey(host.targetId, "/srv/repo");

function snapshot(extra: Record<string, unknown> = {}) {
  return {
    repo: "repo-a",
    root: "/srv/repo",
    host: "build-a",
    head: "a".repeat(40),
    branch: "main",
    generation: "g1",
    files: [{ path: "small.txt", xy: " M" }],
    ...extra,
  };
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

async function openAndDisconnect(code = "remote_disconnected") {
  port.open.mockResolvedValueOnce({ kind: "open", sessionId: "session-a", snapshot: snapshot(), pendingWrite: null, hostName: host.name });
  const repository = await api.openRepository(key, 1);
  port.status.mockRejectedValueOnce({ code, message: "SSH 已断开" });
  await expect(api.refreshStatus(key, repository.generation, 2)).rejects.toMatchObject({ code });
  return repository;
}

beforeEach(() => {
  invoke.mockClear();
  for (const fn of Object.values(port)) fn.mockReset();
  port.targets.mockResolvedValue([host]);
  port.close.mockResolvedValue(undefined);
  port.status.mockResolvedValue(snapshot());
  port.recover.mockResolvedValue({ state: "unknown", operationId: "x", message: "未准备" });
  port.cancelReconnect.mockResolvedValue(undefined);
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await api.closeRepository().catch(() => undefined);
});

it("自动重连：次数上限、最终错误码、计数沿用与切仓取消", async () => {
  await runSteps([
    ["断线后按 1/2/5/10/30 秒重试 5 次，之后停止并保留手动重连", async () => {
      vi.useFakeTimers();
      const reconnect = vi.fn(async () => {
        throw { code: "ssh_failed", message: "网络不可达" };
      });
      const monitor = new RemoteConnectionMonitor({ reconnect });
      monitor.update(key, { connected: true, disconnectCode: null });
      expect(monitor.status).toBe("connected");
      monitor.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      expect(monitor.status).toBe("reconnecting");
      expect(RECONNECT_DELAYS_MS).toEqual([1000, 2000, 5000, 10000, 30000]);
      let elapsed = 0;
      for (const [index, delay] of RECONNECT_DELAYS_MS.entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(reconnect, `第 ${index + 1} 次在 ${delay}ms 前不发起`).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(1);
        elapsed += delay;
        expect(reconnect, `累计 ${elapsed}ms 发起第 ${index + 1} 次`).toHaveBeenCalledTimes(index + 1);
        // 状态里的断线仍在：重复喂状态不会额外排定一次。
        monitor.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      }
      expect(monitor.status).toBe("disconnected");
      expect(monitor.final).toBe(false);
      expect(monitor.failure).toMatchObject({ code: "ssh_failed" });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reconnect).toHaveBeenCalledTimes(5);

      // 手动“重新连接”仍然可用：立即尝试一次，失败后停在已断开。
      await monitor.reconnectNow();
      expect(reconnect).toHaveBeenCalledTimes(6);
      expect(monitor.status).toBe("disconnected");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reconnect).toHaveBeenCalledTimes(6);
      monitor.dispose();
    }],
    ...[...RECONNECT_FINAL_CODES].map((code): Step => [
      `不可重试码 ${code} 不自动重连，只保留手动入口`,
      async () => {
        vi.useFakeTimers();
        const reconnect = vi.fn(async () => undefined);
        const monitor = new RemoteConnectionMonitor({ reconnect });
        monitor.update(key, { connected: false, disconnectCode: code });
        expect(monitor.status).toBe("disconnected");
        expect(monitor.final).toBe(true);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(reconnect).not.toHaveBeenCalled();
        await monitor.reconnectNow();
        expect(reconnect).toHaveBeenCalledTimes(1);
        expect(monitor.status).toBe("connected");
        monitor.dispose();
      },
    ]),
    ["重连在途时的中间状态不清零计数；连上又立刻断开沿用计数，5 次后停止", async () => {
      vi.useFakeTimers();
      let monitor!: RemoteConnectionMonitor<void>;
      // 每次“重连”都连上又立刻断开：在途时外壳先喂一次已连接，随后又断开。
      const reconnect = vi.fn(async () => {
        monitor.update(key, { connected: true, disconnectCode: null });
        monitor.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      });
      const onReconnected = vi.fn();
      monitor = new RemoteConnectionMonitor({ reconnect, onReconnected });
      monitor.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      for (let round = 0; round < 10; round += 1) {
        await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[Math.min(round, RECONNECT_DELAYS_MS.length - 1)]);
        // 成功返回后外壳看到的仍是断线：按断线重新调度，但计数沿用。
        monitor.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      }
      expect(reconnect).toHaveBeenCalledTimes(5);
      expect(monitor.status).toBe("disconnected");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reconnect).toHaveBeenCalledTimes(5);
      monitor.dispose();

      // 连接稳定超过一段时间后再断开：重新开始一轮。
      const stable = vi.fn(async () => undefined);
      const steady = new RemoteConnectionMonitor({ reconnect: stable });
      steady.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(steady.status).toBe("connected");
      await vi.advanceTimersByTimeAsync(RECONNECT_STABLE_MS);
      steady.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      expect(steady.attempt).toBe(0);
      expect(steady.label).toContain("1/5");
      steady.dispose();
    }],
    ["重试中遇到不可重试码立即停止；切换仓库丢弃旧的计划", async () => {
      vi.useFakeTimers();
      const reconnect = vi.fn(async () => {
        throw { code: "ssh_host_key_untrusted", message: "主机密钥不受信" };
      });
      const monitor = new RemoteConnectionMonitor({ reconnect });
      monitor.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(monitor.status).toBe("disconnected");
      expect(monitor.final).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reconnect).toHaveBeenCalledTimes(1);

      const other = remoteRepositoryKey("host-b", "/srv/repo");
      const second = vi.fn(async () => undefined);
      const switching = new RemoteConnectionMonitor({ reconnect: second });
      switching.update(key, { connected: false, disconnectCode: "remote_disconnected" });
      switching.update(other, { connected: true, disconnectCode: null });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(second).not.toHaveBeenCalled();
      expect(switching.status).toBe("connected");
      monitor.dispose();
      switching.dispose();
    }],
  ]);
}, 12 * STEP_TIMEOUT);

it("重连核对：核对前禁写，未知、未执行、部分完成与再次断开", async () => {
  await runSteps([
    ["先核对待确认写入、核对前写入禁用，再刷新状态", async () => {
      const repository = await openAndDisconnect();
      expect(remoteRepositoryState(key)).toMatchObject({ connected: false, disconnectCode: "remote_disconnected" });
      port.reconnect.mockImplementationOnce(async (_session: string, progress: (value: unknown) => void) => {
        progress({ phase: "connecting" });
        progress({ phase: "verifying" });
        return {
          kind: "open", sessionId: "session-a", snapshot: snapshot({ repo: "repo-a2", generation: "g2" }),
          pendingWrite: { operationId: "op-1", op: "commit" }, events: false,
        };
      });
      const receipt = deferred<unknown>();
      port.recover.mockReturnValueOnce(receipt.promise);
      port.status.mockResolvedValue(snapshot({ repo: "repo-a2", generation: "g3" }));
      const onProgress = vi.fn();
      const reconnecting = reconnectRemoteRepository(key, { onProgress });
      await vi.waitFor(() => expect(port.recover).toHaveBeenCalledWith("session-a", "op-1"));
      expect(port.reconnect).toHaveBeenCalledWith("session-a", expect.any(Function));
      expect(onProgress.mock.calls.map(([value]) => value.phase)).toEqual(["connecting", "verifying"]);

      // 核对期间：仍是断线只读，写入不会发出。
      expect(remoteRepositoryState(key)).toMatchObject({ connected: false, reconnecting: true, pending: true });
      port.write.mockClear();
      port.call.mockClear();
      await expect(api.stageFiles(key, ["small.txt"], repository.generation, 3)).rejects.toMatchObject({ code: "remote_disconnected" });
      expect(port.write).not.toHaveBeenCalled();
      expect(port.status).toHaveBeenCalledTimes(1);

      receipt.resolve({ state: "completed", operationId: "op-1", snapshot: snapshot({ repo: "repo-a2", generation: "g3" }) });
      const result = await reconnecting;
      // 断线时在途的提交已完成：结果如实返回给外壳展示。
      expect(result.write).toMatchObject({ op: "commit", state: "completed", message: "上一次远端操作（提交）已完成。" });
      // 回执核对在刷新状态之前。
      expect(port.status).toHaveBeenCalledTimes(2);
      expect(port.recover.mock.invocationCallOrder[0]).toBeLessThan(port.status.mock.invocationCallOrder[1]);
      expect(remoteRepositoryState(key)).toMatchObject({ connected: true, reconnecting: false, pending: false, disconnectCode: null });
    }],
    ["回执仍未知时恢复连接但写入保持禁用", async () => {
      await openAndDisconnect();
      port.reconnect.mockResolvedValueOnce({
        kind: "open", sessionId: "session-a", snapshot: snapshot({ generation: "g2" }),
        pendingWrite: { operationId: "op-2", op: "stage" }, events: false,
      });
      port.recover.mockResolvedValueOnce({ state: "unknown", operationId: "op-2", message: "回执未知" });
      const result = await reconnectRemoteRepository(key);
      expect(result.write).toMatchObject({ op: "stage", state: "unknown", reason: "回执未知" });
      expect(result.write?.message).toContain("仍无法确认");
      expect(remoteRepositoryState(key)).toMatchObject({ connected: true, pending: true });
      port.write.mockClear();
      const { generation } = await api.refreshStatus(key, 0, 4);
      await expect(api.stageFiles(key, ["small.txt"], generation, 5)).rejects.toMatchObject({ code: "write_pending" });
      expect(port.write).not.toHaveBeenCalled();
    }],
    ["在途提交远端核实没有执行：返回未执行及原因，待确认清除、写入恢复", async () => {
      await openAndDisconnect();
      port.reconnect.mockResolvedValueOnce({
        kind: "open", sessionId: "session-a", snapshot: snapshot({ generation: "g2" }),
        pendingWrite: { operationId: "op-3", op: "commit" }, events: false,
      });
      port.recover.mockResolvedValueOnce({ state: "failed", operationId: "op-3", code: "hook_rejected", message: "钩子拒绝了提交" });
      const result = await reconnectRemoteRepository(key);
      expect(result.write).toEqual({
        op: "commit", state: "not_executed", reason: "钩子拒绝了提交",
        message: "上一次远端操作（提交）没有执行：钩子拒绝了提交。",
      });
      expect(remoteRepositoryState(key)).toMatchObject({ connected: true, pending: false });
      expect(port.recover).toHaveBeenCalledExactlyOnceWith("session-a", "op-3");
      expect(port.write).not.toHaveBeenCalled();
    }],
    ["在途写入只完成一部分：返回部分完成及说明", async () => {
      await openAndDisconnect();
      port.reconnect.mockResolvedValueOnce({
        kind: "open", sessionId: "session-a", snapshot: snapshot({ generation: "g2" }),
        pendingWrite: { operationId: "op-4", op: "commitAndPush" }, events: false,
      });
      port.recover.mockResolvedValueOnce({
        state: "partial", operationId: "op-4", code: "push_failed", message: "已提交，推送没有完成。",
        snapshot: snapshot({ generation: "g3" }),
      });
      const result = await reconnectRemoteRepository(key);
      expect(result.write).toMatchObject({ op: "commitAndPush", state: "partial", reason: "已提交，推送没有完成。" });
      expect(result.write?.message).toBe("上一次远端操作（提交并推送）只完成了一部分：已提交，推送没有完成。");
      expect(remoteRepositoryState(key)).toMatchObject({ connected: true, pending: false });
    }],
    ...[
      ["completed", { state: "completed", operationId: "op-6", snapshot: snapshot({ generation: "g3" }) }, "上一次远端操作（提交）已完成。"],
      ["not_executed", { state: "failed", operationId: "op-6", code: "hook_rejected", message: "钩子拒绝了提交" }, "上一次远端操作（提交）没有执行：钩子拒绝了提交。"],
    ].map(([state, receipt, message]): Step => [
      `回执落定为 ${state} 后刷新又断开：下一次重连成功仍报告该结果，交出后清除`,
      async () => {
        const repository = await openAndDisconnect();
        port.reconnect.mockResolvedValueOnce({
          kind: "open", sessionId: "session-a", snapshot: snapshot({ generation: "g2" }),
          pendingWrite: { operationId: "op-6", op: "commit" }, events: false,
        });
        port.recover.mockResolvedValueOnce(receipt);
        port.status.mockRejectedValueOnce({ code: "remote_disconnected", message: "SSH 又断开了" });
        await expect(reconnectRemoteRepository(key)).rejects.toMatchObject({ code: "remote_disconnected" });
        expect(remoteRepositoryState(key)).toMatchObject({ connected: false, pending: false });

        // 后端日志已被消费：第二次重连不再带待确认写入，但落定的结果仍要交给用户。
        port.reconnect.mockResolvedValueOnce({ kind: "open", sessionId: "session-a", snapshot: snapshot({ generation: "g4" }), pendingWrite: null, events: false });
        port.status.mockResolvedValueOnce(snapshot({ generation: "g4" }));
        const result = await reconnectRemoteRepository(key);
        expect(result.write).toMatchObject({ op: "commit", state, message });
        expect(port.recover).toHaveBeenCalledTimes(1);

        // 已交出：之后的重连不会重复报告。
        port.status.mockRejectedValueOnce({ code: "remote_disconnected", message: "SSH 已断开" });
        await expect(api.refreshStatus(key, 0, 9)).rejects.toMatchObject({ code: "remote_disconnected" });
        port.reconnect.mockResolvedValueOnce({ kind: "open", sessionId: "session-a", snapshot: snapshot({ generation: "g5" }), pendingWrite: null, events: false });
        port.status.mockResolvedValueOnce(snapshot({ generation: "g5" }));
        await expect(reconnectRemoteRepository(key)).resolves.toEqual({ write: null });
      },
    ]),
    ["部分完成按回执状态判定：消息为空也不当成没有执行", async () => {
      await openAndDisconnect();
      port.reconnect.mockResolvedValueOnce({
        kind: "open", sessionId: "session-a", snapshot: snapshot({ generation: "g2" }),
        pendingWrite: { operationId: "op-7", op: "commitAndPush" }, events: false,
      });
      port.recover.mockResolvedValueOnce({ state: "partial", operationId: "op-7", code: "push_failed", phase: "fetched", message: "" });
      port.status.mockResolvedValue(snapshot({ generation: "g3" }));
      const result = await reconnectRemoteRepository(key);
      expect(result.write).toMatchObject({ op: "commitAndPush", state: "partial", reason: null });
      expect(result.write?.message).toBe("上一次远端操作（提交并推送）只完成了一部分。");
    }],
    ["查回执时传输断开：这次重连算失败，保持断线与待确认", async () => {
      await openAndDisconnect();
      port.reconnect.mockResolvedValueOnce({
        kind: "open", sessionId: "session-a", snapshot: snapshot({ generation: "g2" }),
        pendingWrite: { operationId: "op-5", op: "commit" }, events: false,
      });
      port.recover.mockRejectedValueOnce({ code: "remote_disconnected", message: "SSH 又断开了" });
      await expect(reconnectRemoteRepository(key)).rejects.toMatchObject({ code: "remote_disconnected" });
      expect(remoteRepositoryState(key)).toMatchObject({ connected: false, reconnecting: false, pending: true, disconnectCode: "remote_disconnected" });
    }],
    ["连上后刷新状态时又断开：这次重连算失败，不当成已连接", async () => {
      await openAndDisconnect();
      port.reconnect.mockResolvedValueOnce({ kind: "open", sessionId: "session-a", snapshot: snapshot(), pendingWrite: null, events: false });
      port.status.mockRejectedValueOnce({ code: "remote_disconnected", message: "SSH 又断开了" });
      await expect(reconnectRemoteRepository(key)).rejects.toMatchObject({ code: "remote_disconnected" });
      expect(remoteRepositoryState(key)).toMatchObject({ connected: false, reconnecting: false, disconnectCode: "remote_disconnected" });
    }],
  ]);
}, 9 * STEP_TIMEOUT);
