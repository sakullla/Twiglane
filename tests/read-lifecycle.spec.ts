// @vitest-environment node
import { expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import { LatestReadQueue } from "../src/lib/latest-read";
import { LatestBatchReadQueue } from "../src/lib/latest-batch-read";
import { TerminalRouter } from "../src/lib/terminal";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

it("读取队列：取消、乱序、失败释放与订阅清理", async () => {
  await runSteps([
    ["已启动的读取保持有界，过时的排队项不会执行", async () => {
      const queue = new LatestReadQueue();
      let finish!: (value: number) => void;
      const first = queue.run(() => new Promise<number>((resolve) => (finish = resolve)));
      const second = queue.run(() => new Promise<number>(() => {}));
      void second;
      const obsolete = vi.fn(async () => 3);
      const dropped = queue.run(obsolete).catch((error) => error.code);
      const newest = vi.fn(async () => 4);
      const last = queue.run(newest);
      await Promise.resolve();
      expect(obsolete).not.toHaveBeenCalled();
      expect(newest).not.toHaveBeenCalled();
      expect(await dropped).toBe("cancelled");
      finish(1);
      expect(await first).toBe(1);
      expect(await last).toBe(4);
      expect(obsolete).not.toHaveBeenCalled();
      queue.close();
    }],
    ["逐项交付已完成结果，取消后迟到结果不再上报", async () => {
      const queue = new LatestBatchReadQueue();
      const pending = [deferred<number>(), deferred<number>()];
      const progress = vi.fn();
      const result = queue.run([0, 1], (index) => pending[index].promise, progress).catch((error) => error.code);
      await Promise.resolve();
      pending[1].resolve(10);
      await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(10, 1));
      queue.cancel();
      pending[0].resolve(0);
      expect(await result).toBe("cancelled");
      await Promise.resolve();
      expect(progress).toHaveBeenCalledOnce();
    }],
    ["大选择最多并发两项，乱序完成仍按输入顺序返回", async () => {
      const queue = new LatestBatchReadQueue();
      const pending = Array.from({ length: 5 }, () => deferred<number>());
      const task = vi.fn((index: number) => pending[index].promise);
      const result = queue.run([0, 1, 2, 3, 4], task);
      await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(2));
      pending[1].resolve(10);
      await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(3));
      pending[2].resolve(20);
      await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(4));
      pending[3].resolve(30);
      await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(5));
      pending[4].resolve(40);
      pending[0].resolve(0);
      expect(await result).toEqual([0, 10, 20, 30, 40]);
    }],
    ["失败释放位置，取消和关闭清除尚未开始的读取", async () => {
      const queue = new LatestBatchReadQueue();
      const failure = deferred<number>();
      const task = vi.fn(() => failure.promise);
      const failed = queue.run([1, 2, 3], task).catch((error) => error.message);
      await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(2));
      failure.reject(new Error("read failed"));
      expect(await failed).toBe("read failed");
      expect(await queue.run([4], async (id) => id)).toEqual([4]);
      expect(task).toHaveBeenCalledTimes(2);
      const skipped = vi.fn(async () => 5);
      const cancelled = queue.run([5], skipped).catch((error) => error.code);
      queue.cancel();
      expect(await cancelled).toBe("cancelled");
      const closed = queue.run([6], skipped).catch((error) => error.code);
      queue.close();
      expect(await closed).toBe("cancelled");
      await expect(queue.run([7], skipped)).rejects.toMatchObject({ code: "cancelled" });
      expect(skipped).not.toHaveBeenCalled();
    }],
    ["取消与关闭后立即结算，不等旧的在途请求", async () => {
      const queue = new LatestBatchReadQueue();
      const stuck = vi.fn(() => new Promise<number>(() => {}));
      const running = queue.run([1, 2], stuck).catch((error) => error.code);
      await vi.waitFor(() => expect(stuck).toHaveBeenCalledTimes(2));
      queue.cancel();
      expect(await running).toBe("cancelled");
      const again = queue.run([3], stuck).catch((error) => error.code);
      await Promise.resolve();
      queue.close();
      expect(await again).toBe("cancelled");
      await expect(queue.run([4], stuck)).rejects.toMatchObject({ code: "cancelled" });
    }],
    ["第二个订阅失败时释放第一个，重试与销毁没有残留", async () => {
      const stopOutput = vi.fn();
      const stops = [vi.fn(), vi.fn()];
      const listen = vi.fn()
        .mockResolvedValueOnce(stopOutput)
        .mockRejectedValueOnce(new Error("listen failed"))
        .mockResolvedValueOnce(stops[0])
        .mockResolvedValueOnce(stops[1]);
      const router = new TerminalRouter(listen);
      await expect(router.start()).rejects.toThrow("listen failed");
      expect(stopOutput).toHaveBeenCalledTimes(1);
      await router.start();
      router.dispose();
      stops.forEach((stop) => expect(stop).toHaveBeenCalledTimes(1));
      await router.start();
      expect(listen).toHaveBeenCalledTimes(4);
    }],
    ["订阅还没完成就卸载，迟到的监听器立即释放", async () => {
      let finish!: (stop: () => void) => void;
      const stop = vi.fn();
      const listen = vi.fn(() => new Promise<() => void>((resolve) => { finish = resolve; }));
      const router = new TerminalRouter(listen);
      const ready = router.start();
      router.dispose();
      finish(stop);
      await ready;
      expect(stop).toHaveBeenCalledTimes(1);
      expect(listen).toHaveBeenCalledTimes(1);
    }],
  ]);
}, 7 * STEP_TIMEOUT);
