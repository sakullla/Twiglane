import { describe, expect, it, vi } from "vitest";
import { createWorkbenchObjects, ObjectList } from "../src/lib/workbench-objects.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

const a = { repo: "/a", generation: 5, epoch: 1 };
const b = { repo: "/b", generation: 5, epoch: 2 };
const current = () => true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { resolve, promise };
}

describe("工作台对象清单的读取生命周期", () => {
  it("工作台对象清单合并并发请求，丢弃换仓前的响应", async () => {
    await runSteps([
      ["分组独立完成，同一代次的并发请求只发一次", async () => {
        const objects = createWorkbenchObjects();
        const tags = deferred<[]>();
        const load = vi.fn(() => tags.promise);
        const task = objects.tags.load(a, load, current);
        await objects.tags.load(a, load, current);
        await objects.branches.load(a, async () => ({ generation: 5, branches: [] }), current);
        expect(load).toHaveBeenCalledTimes(1);
        expect(objects.tags.view(a)?.phase).toBe("loading");
        expect(objects.branches.view(a)?.phase).toBe("ready");
        tags.resolve([]);
        await task;
        expect(objects.tags.view(a)?.phase).toBe("ready");
      }],
      ["A → B → A 中第一份结果晚到时，路径和代次相同也不能覆盖新会话", async () => {
        const list = new ObjectList<string[]>();
        const slow = deferred<string[]>();
        const first = list.load(a, () => slow.promise, current);
        await list.load(b, async () => ["b"], current);
        expect(list.view(a)).toBeNull();
        const again = { ...a, epoch: 3 };
        await list.load(again, async () => ["new"], current);
        slow.resolve(["stale"]);
        await first;
        expect(list.view(again)?.value).toEqual(["new"]);
        expect(list.view(b)).toBeNull();
        expect(list.view(a)).toBeNull();
      }],
      ["同仓刷新失败保留上次清单，换仓失败不泄漏上一次结果，关闭后拒收在途响应", async () => {
        const list = new ObjectList<string[]>();
        const fail = async () => { throw new Error("读取失败"); };
        await list.load(a, async () => ["main"], current);
        await list.load({ ...a, generation: 6 }, fail, current);
        expect(list.view(a)).toMatchObject({ phase: "failed", value: ["main"] });
        await list.load(b, fail, current);
        expect(list.view(b)).toMatchObject({ phase: "failed", value: null });
        const slow = deferred<string[]>();
        const pending = list.load(b, () => slow.promise, current);
        list.reset();
        slow.resolve(["obsolete"]);
        await pending;
        expect(list.view(b)).toBeNull();
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
});
