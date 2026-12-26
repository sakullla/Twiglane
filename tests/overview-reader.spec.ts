import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "../src/lib/batch-sync";
import { OverviewHistory, OverviewVerification, locationIssue, matchOverview, trackingLabel } from "../src/lib/overview";
import { OverviewReader } from "../src/lib/overview-reader";
import type { WorktreeItem } from "../src/lib/types";

const mock = vi.hoisted(() => ({ overview: vi.fn(), connect: vi.fn() }));
vi.mock("../src/lib/api", () => ({ api: { projectBatchSession: mock.connect, worktreeOverview: mock.overview } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

const location = (path: string, host?: string): ProjectLocation => ({
  key: path, name: "服务", path, host: host ?? "本机", projectHostId: host, displayPath: "/服务",
});
const status = (path: string, branch = "main") => ({
  path, branch, upstream: "origin/" + branch, status: "ready", dirty: false, ahead: 0, behind: 0, conflicted: 0,
}) as WorktreeItem;

afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

describe("总览读取", () => {
  const options = { scope: "local" as const, nextId: () => 1, onRead: vi.fn() };

  it("多批本机读取在一批失败后继续，主机不完整的 SSH 位置永远不混进本机", async () => {
    const reader = new OverviewReader();
    const local = Array.from({ length: 130 }, (_, index) => location("/service/" + index));
    const rows = [...local, location("ssh://host/服务"), location("ssh://host/other", "host"), location("/wrong", "host")];
    mock.overview.mockRejectedValueOnce({ code: "busy", message: "索引占用" })
      .mockImplementation(async (paths: string[]) => ({ items: paths.map((path) => status(path)) }));
    const progress = vi.fn();
    const verified = await reader.read(rows, { ...options, onProgress: progress });
    expect(mock.connect).not.toHaveBeenCalled();
    expect(mock.overview.mock.calls.map(([paths]) => paths.length)).toEqual([64, 64, 2]);
    expect(mock.overview.mock.calls.flatMap(([paths]) => paths)).toEqual(local.map((row) => row.path));
    expect(progress.mock.calls).toEqual([[0, 130], [64, 130], [128, 130]]);
    expect(verified).toHaveLength(66);
    expect(reader.errors.get(local[0].key)).toBe("索引占用");
    expect(options.onRead).toHaveBeenCalledTimes(130);
    reader.dispose();
  });

  it("较慢的清单响应不覆盖新分支，也不会再启动后续 SSH 查询", async () => {
    const reader = new OverviewReader();
    const row = location("/one");
    const first = deferred<unknown>();
    mock.overview.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ items: [status("/one", "new")] });
    const old = reader.read([row, location("ssh://host/repo", "host")], { ...options, scope: "selected" });
    await reader.read([row], options);
    first.resolve({ items: [status("/one", "old")] });
    expect(await old).toEqual([]);
    expect(mock.connect).not.toHaveBeenCalled();
    expect(options.onRead).toHaveBeenCalledTimes(1);
    expect(reader.statuses.get("/one")?.branch).toBe("new");
    reader.dispose();
  });

  it("切换范围期间才建立的连接只关闭，不再读取或污染同路径仓库", async () => {
    const reader = new OverviewReader();
    const session = { overview: vi.fn(), close: vi.fn() };
    const pending = deferred<typeof session>();
    mock.connect.mockReturnValueOnce(pending.promise);
    const loading = reader.read([location("ssh://host/one", "host")], { ...options, scope: "selected" });
    reader.dispose();
    pending.resolve(session);
    expect(await loading).toEqual([]);
    expect(session.close).toHaveBeenCalledOnce();
    expect(session.overview).not.toHaveBeenCalled();
    expect(options.onRead).not.toHaveBeenCalled();
  });

  it("只为确切获取成功的行补齐时间，过期后恢复待核对，销毁后不再更新", async () => {
    vi.useFakeTimers();
    const reader = new OverviewReader();
    const row = location("/service");
    reader.markFetched(row);
    mock.overview.mockResolvedValue({ items: [status(row.path!), status("/other")] });
    await reader.read([row, location("/other")], options);
    expect(reader.statuses.get(row.key)?.remoteCheckStale).toBe(false);
    expect(reader.statuses.get("/other")?.remoteCheckedAtMs).toBeUndefined();
    vi.advanceTimersByTime(600001);
    expect(reader.statuses.get(row.key)?.remoteCheckStale).toBe(true);
    reader.markFetched(row);
    await reader.read([row], options);
    reader.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("总览范围和待核对标记", () => {
  it("同范围恢复勾选，换范围只保留查询排序和阅读位置", () => {
    const history = new OverviewHistory();
    const project = history.enter("project");
    Object.assign(project, { checked: ["a"], order: "priority", filter: "conflict", query: "demo", scroll: 394 });
    expect(history.enter("project").checked).toEqual(["a"]);
    expect(history.enter("favorites")).toEqual({});
    expect(history.enter("project")).toEqual({ order: "priority", filter: "conflict", query: "demo", scroll: 394 });
  });

  it("未打开单仓不接受确认，本机和 SSH 同目录分别核对，新的写入会重置旧确认", () => {
    const verification = new OverviewVerification();
    verification.require("ssh://host/repo");
    verification.visit("/repo");
    expect(verification.acknowledge("ssh://host/repo")).toBe(false);
    verification.visit("ssh://host/repo");
    verification.require("ssh://host/repo");
    expect(verification.visited("ssh://host/repo")).toBe(false);
    verification.visit("ssh://host/repo");
    expect(verification.acknowledge("ssh://host/repo")).toBe(true);
    verification.require("C:/Workspace/Project");
    expect(verification.needed("c:/workspace/project/")).toBe(true);
    expect(verification.needed("ssh://host/repo")).toBe(false);
  });

  it("分叉、未知数字和未绑定主机都有明确语义，跨状态、上游、主机联合搜索", () => {
    const divergent = { ...status("/service"), ahead: 4, behind: 3 };
    expect(matchOverview(location("/service"), divergent, ["分叉", "origin", "本机"])).toBe(true);
    expect(trackingLabel(divergent)).toBe("↑4 ↓3");
    expect(trackingLabel({ ...divergent, ahead: 0 })).toBe("↓3");
    expect(trackingLabel({ ...divergent, behind: null })).toBe("↑4 ↓?");
    expect(trackingLabel({ ...divergent, ahead: null, behind: null })).toBe("未知");
    expect(trackingLabel({ ...divergent, upstream: null })).toBe("无上游");
    expect(locationIssue(location("ssh://host/service"))?.label).toBe("位置未关联");
    expect(locationIssue(location("ssh://host/service", "host"))?.problem).toBe(false);
  });
});
