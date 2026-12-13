import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import {
  DelayedFlag,
  MAX_STAGE_BATCH,
  StageQueue,
  optimisticChecked,
  WRITE_LOCK_DISPLAY_DELAY,
  type StageKind,
  type StageQueueOptions,
} from "../src/lib/stage-queue.svelte";
import { ToastStore } from "../src/lib/toasts.svelte";
import type { FileChange, StatusSnapshot } from "../src/lib/types";

const branch = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: "a".repeat(40),
  upstream: null,
  ahead: 0,
  behind: 0,
  liveRemoteChecked: true,
  remoteCheckedAtMs: 1,
  remoteCheckStale: false,
} as unknown as StatusSnapshot["branch"];

/** 一个最小的「仓库」：记录每个路径是否已暂存，按调用顺序生成递增 generation 的快照。 */
function fakeRepo(paths: string[]) {
  const staged = new Map(paths.map((path) => [path, false]));
  let generation = 1;
  const snapshot = (): StatusSnapshot => ({
    generation,
    branch,
    files: [...staged].map(([path, isStaged]): FileChange => ({
      path,
      originalPath: null,
      staged: isStaged ? "modified" : "none",
      unstaged: isStaged ? "none" : "modified",
      untracked: false,
      unmerged: false,
    })),
  });
  return {
    staged,
    get generation() {
      return generation;
    },
    snapshot,
    apply(kind: StageKind, list: string[]) {
      for (const path of list) staged.set(path, kind === "stage");
      generation += 1;
      return snapshot();
    },
  };
}

/** 可手动放行的 run：每次调用排进 calls，测试决定何时完成。 */
function controlledRun() {
  const calls: { kind: StageKind; paths: string[]; generation: number; resolve: (value: StatusSnapshot) => void; reject: (error: unknown) => void }[] = [];
  const run = vi.fn((kind: StageKind, paths: string[], generation: number) =>
    new Promise<StatusSnapshot>((resolve, reject) => {
      calls.push({ kind, paths, generation, resolve, reject });
    }),
  );
  return { run, calls };
}

async function settle() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function queueWith(overrides: Partial<StageQueueOptions> & Pick<StageQueueOptions, "run">) {
  const toasts = new ToastStore();
  const onSnapshot = vi.fn();
  const onSettled = vi.fn();
  const onBusyChange = vi.fn();
  const queue = new StageQueue({ generation: () => 1, onSnapshot, onSettled, onBusyChange, toasts, ...overrides });
  return { queue, toasts, onSnapshot, onSettled, onBusyChange };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("暂存队列：串行、合并与乐观状态（R15）", () => {
  it("快速连续勾选 10 个文件：不丢操作，全部最终暂存；执行中的点击排队并合并为一次写入", async () => {
    const files = Array.from({ length: 10 }, (_, index) => `src/file-${index}.ts`);
    const repo = fakeRepo(files);
    const { run, calls } = controlledRun();
    const { queue, onSnapshot, onSettled, onBusyChange } = queueWith({ run, generation: () => repo.generation });

    const results = files.map((path) => queue.stage([path]));
    // 入队即刻乐观显示为已暂存，队列忙碌
    expect(queue.busy).toBe(true);
    expect(queue.size).toBe(10);
    expect(files.every((path) => queue.sideOf(path) === "staged")).toBe(true);
    expect(onBusyChange).toHaveBeenLastCalledWith(true);

    // 第一项单独执行；其余 9 项在它完成后合并为一次调用
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0].paths).toEqual([files[0]]);
    calls[0].resolve(repo.apply("stage", calls[0].paths));
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1].paths).toEqual(files.slice(1));
    expect(calls[1].generation).toBe(2);
    // 列表仍冻结：中途成功也保留乐观值
    expect(queue.busy).toBe(true);
    expect(queue.sideOf(files[0])).toBe("staged");
    calls[1].resolve(repo.apply("stage", calls[1].paths));
    await settle();

    expect([...repo.staged.values()].every(Boolean)).toBe(true);
    expect(queue.busy).toBe(false);
    expect(queue.optimistic.size).toBe(0);
    expect(onSnapshot).toHaveBeenCalledTimes(2);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled.mock.calls[0][0].done).toEqual(files);
    expect(onSettled.mock.calls[0][0].failed).toEqual([]);
    const outcomes = await Promise.all(results);
    expect(outcomes.every((outcome) => outcome.ok && !outcome.dropped)).toBe(true);
  });

  it("同一文件先暂存再取消：按点击顺序执行，乐观值以最后一次点击为准；不同类请求不合并", async () => {
    const repo = fakeRepo(["a.ts"]);
    const { run, calls } = controlledRun();
    const { queue } = queueWith({ run, generation: () => repo.generation });

    void queue.stage(["a.ts"]);
    void queue.unstage(["a.ts"]);
    expect(queue.sideOf("a.ts")).toBe("unstaged");
    await settle();
    expect(calls.map((call) => call.kind)).toEqual(["stage"]);
    calls[0].resolve(repo.apply("stage", ["a.ts"]));
    await settle();
    expect(calls.map((call) => call.kind)).toEqual(["stage", "unstage"]);
    calls[1].resolve(repo.apply("unstage", ["a.ts"]));
    await settle();
    expect(repo.staged.get("a.ts")).toBe(false);
    expect(queue.busy).toBe(false);
  });

  it("失败项回滚乐观值并以 toast 提供重试；合并调用失败时拆回原请求，只有真正失败的那一项回滚", async () => {
    const repo = fakeRepo(["ok-1.ts", "bad.ts", "ok-2.ts", "first.ts"]);
    const run = vi.fn(async (kind: StageKind, paths: string[]) => {
      if (paths.includes("bad.ts")) throw { code: "git_failed", message: "bad.ts 无法暂存" };
      return repo.apply(kind, paths);
    });
    const { queue, toasts, onSettled } = queueWith({ run, generation: () => repo.generation });

    void queue.stage(["first.ts"]);
    void queue.stage(["ok-1.ts"]);
    void queue.stage(["bad.ts"]);
    const last = queue.stage(["ok-2.ts"]);
    expect(queue.sideOf("bad.ts")).toBe("staged");
    const outcome = await last;
    await settle();

    // first 单独执行；ok-1、bad、ok-2 合并失败后逐个重试
    expect(run.mock.calls.map((call) => call[1])).toEqual([
      ["first.ts"],
      ["ok-1.ts", "bad.ts", "ok-2.ts"],
      ["ok-1.ts"],
      ["bad.ts"],
      ["ok-2.ts"],
    ]);
    expect(outcome.ok).toBe(true);
    expect(repo.staged.get("ok-1.ts")).toBe(true);
    expect(repo.staged.get("ok-2.ts")).toBe(true);
    expect(repo.staged.get("bad.ts")).toBe(false);
    expect(queue.sideOf("bad.ts")).toBeUndefined();
    expect(onSettled.mock.calls[0][0].failed).toEqual([{ path: "bad.ts", message: "bad.ts 无法暂存" }]);

    expect(toasts.items).toHaveLength(1);
    const toast = toasts.items[0];
    expect(toast.tone).toBe("error");
    expect(toast.message).toContain("暂存失败：bad.ts");
    expect(toast.detail).toBe("bad.ts 无法暂存");
    expect(toast.actions.map((action) => action.label)).toEqual(["重试"]);

    // 重试：重新入队同一路径
    run.mockImplementation(async (kind: StageKind, paths: string[]) => repo.apply(kind, paths));
    expect(toasts.runAction(toast.id, 0)).toBe(true);
    expect(queue.sideOf("bad.ts")).toBe("staged");
    await queue.whenIdle();
    expect(repo.staged.get("bad.ts")).toBe(true);
  });

  it("失败后用户又点了同一文件：回滚只撤销旧请求的乐观值，不覆盖之后的点击", async () => {
    const { run, calls } = controlledRun();
    const { queue } = queueWith({ run, merge: false });
    void queue.stage(["a.ts"]);
    await settle();
    void queue.unstage(["a.ts"]);
    calls[0].reject({ code: "git_failed", message: "失败" });
    await settle();
    expect(queue.sideOf("a.ts")).toBe("unstaged");
  });

  it("stale 什么都没写：收下新 generation 重试同一项，超过上限才算失败", async () => {
    const repo = fakeRepo(["a.ts"]);
    let attempts = 0;
    const onGeneration = vi.fn();
    const run = vi.fn(async (kind: StageKind, paths: string[], generation: number) => {
      attempts += 1;
      if (attempts <= 2) throw { code: "stale", message: "过期", generation: 7 + attempts };
      expect(generation).toBe(9);
      return repo.apply(kind, paths);
    });
    const { queue, toasts } = queueWith({ run, onGeneration });
    const result = await queue.stage(["a.ts"]);
    expect(result.ok).toBe(true);
    expect(run).toHaveBeenCalledTimes(3);
    expect(onGeneration).toHaveBeenCalledWith(9);
    expect(toasts.items).toHaveLength(0);

    const always = vi.fn(async () => {
      throw { code: "stale", message: "过期", generation: 20 };
    });
    const second = queueWith({ run: always, staleRetries: 2 });
    const failed = await second.queue.stage(["b.ts"]);
    expect(failed.ok).toBe(false);
    expect(always).toHaveBeenCalledTimes(3);
    expect(failed.error?.message).toContain("重试 2 次后停止");
    expect(second.queue.sideOf("b.ts")).toBeUndefined();
  });

  it("仓库切换：排队的请求作废，在途请求返回后不应用快照；reset 清空乐观状态", async () => {
    let scope = "/repo-a";
    const { run, calls } = controlledRun();
    const { queue, onSnapshot } = queueWith({ run, scope: () => scope, merge: false });
    const first = queue.stage(["a.ts"]);
    const second = queue.stage(["b.ts"]);
    await settle();
    expect(calls).toHaveLength(1);

    scope = "/repo-b";
    queue.reset();
    expect(queue.optimistic.size).toBe(0);
    expect((await second).dropped).toBe(true);
    // 在途的一项仍算忙碌，返回后作废
    expect(queue.busy).toBe(true);
    calls[0].resolve({ generation: 3, branch, files: [] });
    expect((await first).dropped).toBe(true);
    await settle();
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(queue.busy).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("执行前归属已变化的请求直接作废，不发出写入", async () => {
    let scope = "/repo-a";
    const { run, calls } = controlledRun();
    const { queue, onSnapshot } = queueWith({ run, scope: () => scope, merge: false });
    void queue.stage(["a.ts"]);
    const second = queue.stage(["b.ts"]);
    await settle();
    scope = "/repo-b";
    calls[0].resolve({ generation: 3, branch, files: [] });
    const outcome = await second;
    expect(outcome.dropped).toBe(true);
    expect(calls).toHaveLength(1);
    expect(onSnapshot).not.toHaveBeenCalled();
    await settle();
    expect(queue.busy).toBe(false);
  });

  it("失败的重试绑定原仓库：切换仓库后 reset 收起失败通知，已持有的重试不会写入新仓库", async () => {
    let scope = "/repo-a";
    const run = vi.fn(async (_kind: StageKind, paths: string[]) => {
      throw { code: "git_failed", message: `${paths[0]} 无法暂存：index.lock 被占用` };
    });
    const { queue, toasts } = queueWith({ run, scope: () => scope });
    await queue.stage(["src/a.ts"]);
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(toasts.items).toHaveLength(1);
    const failure = toasts.items[0];
    const retry = failure.actions[0].run;

    scope = "/repo-b";
    queue.reset();
    // 切换仓库时收起旧仓库的失败通知
    expect(toasts.items.find((item) => item.id === failure.id)).toBeUndefined();

    // 即使拿到了旧的重试（例如通知在收起前被点击），也不会在 repo-b 入队
    retry();
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(queue.busy).toBe(false);
    expect(queue.optimistic.size).toBe(0);
    const notice = toasts.items.at(-1)!;
    expect(notice.tone).toBe("warn");
    expect(notice.message).toContain("已切换仓库，没有重试暂存：src/a.ts");
    expect(notice.detail).toContain("/repo-a");
  });

  it("自定义 onFailure 收到的 retry 同样绑定原仓库：同一仓库内重新入队，切换后返回 false", async () => {
    let scope = "/repo-a";
    let fail = true;
    const run = vi.fn(async (kind: StageKind, paths: string[]) => {
      if (fail) throw { code: "git_failed", message: "失败" };
      return { generation: 2, branch, files: [] } as StatusSnapshot;
    });
    const retries: (() => boolean)[] = [];
    const onFailure = vi.fn((_failure, _kind, _paths, retry: () => boolean) => retries.push(retry));
    const { queue, toasts, onSnapshot } = queueWith({ run, scope: () => scope, onFailure });
    await queue.stage(["a.ts"]);
    await queue.stage(["b.ts"]);
    await settle();
    expect(retries).toHaveLength(2);
    expect(toasts.items).toHaveLength(0);

    fail = false;
    expect(retries[0]()).toBe(true);
    await settle();
    expect(run).toHaveBeenLastCalledWith("stage", ["a.ts"], expect.any(Number));
    expect(onSnapshot).toHaveBeenCalledTimes(1);

    scope = "/repo-b";
    queue.reset();
    expect(retries[1]()).toBe(false);
    await settle();
    expect(run).toHaveBeenCalledTimes(3);
    expect(toasts.items.at(-1)?.message).toContain("已切换仓库");
  });

  it("whenIdle 让其他写操作排在队列之后", async () => {
    const { run, calls } = controlledRun();
    const { queue } = queueWith({ run });
    await expect(queue.whenIdle()).resolves.toBeUndefined();
    void queue.stage(["a.ts"]);
    const order: string[] = [];
    const idle = queue.whenIdle().then(() => order.push("idle"));
    await settle();
    expect(order).toEqual([]);
    calls[0].resolve({ generation: 2, branch, files: [] });
    await idle;
    expect(order).toEqual(["idle"]);
  });

  it("空路径不入队；重复路径去重", async () => {
    const { run, calls } = controlledRun();
    const { queue } = queueWith({ run });
    const empty = await queue.stage([]);
    expect(empty.ok).toBe(true);
    expect(queue.busy).toBe(false);
    void queue.stage(["a.ts", "a.ts", ""]);
    await settle();
    expect(calls[0].paths).toEqual(["a.ts"]);
  });

  it("超过单批上限的大批量全选自动分片提交，且相邻请求合并不会越过上限", async () => {
    expect(MAX_STAGE_BATCH).toBe(200);
    const files = Array.from({ length: 584 }, (_, index) => `docs/file-${index}.png`);
    const repo = fakeRepo(files);
    const run = vi.fn(async (kind: StageKind, paths: string[], _generation: number) => repo.apply(kind, paths));
    const { queue, onSnapshot, onSettled, toasts } = queueWith({ run, generation: () => repo.generation });

    const outcome = await queue.stage(files);
    await settle();
    expect(outcome.ok).toBe(true);
    expect(outcome.paths).toHaveLength(584);
    expect(run.mock.calls.map((call) => call[1].length)).toEqual([200, 200, 184]);
    expect(run.mock.calls.map((call) => call[2])).toEqual([1, 2, 3]);
    expect(onSnapshot).toHaveBeenCalledTimes(3);
    expect(onSettled.mock.calls[0][0].done).toHaveLength(584);
    expect(onSettled.mock.calls[0][0].failed).toEqual([]);
    expect(toasts.items).toHaveLength(0);
    expect([...repo.staged.values()].every(Boolean)).toBe(true);

    // 合并相邻同类请求时也不超过 maxBatchSize。
    const small = Array.from({ length: 5 }, (_, index) => `src/f-${index}.ts`);
    const smallRepo = fakeRepo(small);
    const { run: cRun, calls } = controlledRun();
    const { queue: capped } = queueWith({ run: cRun, generation: () => smallRepo.generation, maxBatchSize: 2 });
    void capped.stage([small[0]]);
    void capped.stage([small[1]]);
    void capped.stage([small[2]]);
    void capped.stage([small[3]]);
    await settle();
    expect(calls[0].paths).toEqual([small[0]]);
    calls[0].resolve(smallRepo.apply("stage", calls[0].paths));
    await settle();
    expect(calls[1].paths).toEqual([small[1], small[2]]);
    calls[1].resolve(smallRepo.apply("stage", calls[1].paths));
    await settle();
    expect(calls[2].paths).toEqual([small[3]]);
    calls[2].resolve(smallRepo.apply("stage", calls[2].paths));
    await capped.whenIdle();
  });

  it("大批量分片中途失败：保留已成功分片，只回滚并重试剩余分片", async () => {
    const files = ["a.png", "b.png", "c.png", "d.png", "e.png"];
    const repo = fakeRepo(files);
    let failSecond = true;
    const run = vi.fn(async (kind: StageKind, paths: string[]) => {
      if (failSecond && paths.includes("c.png")) {
        throw { code: "git_failed", message: "索引写入失败" };
      }
      return repo.apply(kind, paths);
    });
    const { queue, toasts, onSettled } = queueWith({ run, generation: () => repo.generation, maxBatchSize: 2 });

    const outcome = await queue.stage(files);
    await settle();
    expect(outcome.ok).toBe(false);
    expect(repo.staged.get("a.png")).toBe(true);
    expect(repo.staged.get("b.png")).toBe(true);
    expect(repo.staged.get("c.png")).toBe(false);
    expect(onSettled.mock.calls[0][0].done).toEqual(["a.png", "b.png"]);
    expect(onSettled.mock.calls[0][0].failed.map((item: { path: string }) => item.path)).toEqual(["c.png", "d.png", "e.png"]);
    expect(toasts.items).toHaveLength(1);
    expect(toasts.items[0].message).toContain("c.png 等 3 个文件");

    // 点击重试只重新提交剩余 3 个文件，不再重跑前 2 个。
    failSecond = false;
    run.mockClear();
    expect(toasts.runAction(toasts.items[0].id, 0)).toBe(true);
    await queue.whenIdle();
    expect(run.mock.calls.map((call) => call[1])).toEqual([["c.png", "d.png"], ["e.png"]]);
    expect([...repo.staged.values()].every(Boolean)).toBe(true);
  });

  it("optimisticChecked：乐观值优先，其次按行所在分组", () => {
    expect(optimisticChecked("unstaged", "staged")).toBe(true);
    expect(optimisticChecked("staged", "unstaged")).toBe(false);
    expect(optimisticChecked("staged", undefined)).toBe(true);
    expect(optimisticChecked("unstaged", undefined)).toBe(false);
  });
});

describe("写锁禁用态延迟呈现（ADR-U1）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("忙碌超过 300ms 才呈现为禁用；恢复空闲立即撤下；初始即忙碌直接呈现", () => {
    expect(WRITE_LOCK_DISPLAY_DELAY).toBe(300);
    const flag = new DelayedFlag(false);
    flag.set(true);
    flushSync();
    expect(flag.value).toBe(false);
    vi.advanceTimersByTime(299);
    expect(flag.value).toBe(false);
    vi.advanceTimersByTime(1);
    expect(flag.value).toBe(true);
    flag.set(false);
    expect(flag.value).toBe(false);

    // 短暂忙碌：不闪
    flag.set(true);
    vi.advanceTimersByTime(120);
    flag.set(false);
    vi.advanceTimersByTime(500);
    expect(flag.value).toBe(false);

    expect(new DelayedFlag(true).value).toBe(true);
    const disposed = new DelayedFlag(false);
    disposed.set(true);
    disposed.dispose();
    vi.advanceTimersByTime(500);
    expect(disposed.value).toBe(false);
  });
});
