// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_SELECTION,
  orderedSelection,
  pruneSelection,
  replaceBatchResult,
  selectAllTags,
  selectTag,
  summarizeBatch,
  TagBatchRunner,
} from "../src/lib/tag-batch";

const names = ["v5", "v4", "v3", "v2", "v1"];

describe("标签多选模型", () => {
  it("普通点击单选并移动锚点；Ctrl 切换；Shift 选区间", () => {
    let state = selectTag(EMPTY_SELECTION, names, "v4");
    expect([...state.selected]).toEqual(["v4"]);
    expect(state.anchor).toBe("v4");

    state = selectTag(state, names, "v2", { toggle: true });
    expect(orderedSelection(state, names)).toEqual(["v4", "v2"]);
    state = selectTag(state, names, "v4", { toggle: true });
    expect(orderedSelection(state, names)).toEqual(["v2"]);

    state = selectTag(selectTag(EMPTY_SELECTION, names, "v4"), names, "v1", { range: true });
    expect(orderedSelection(state, names)).toEqual(["v4", "v3", "v2", "v1"]);
    expect(state.anchor, "区间选择不移动锚点").toBe("v4");
    state = selectTag(state, names, "v5", { range: true });
    expect(orderedSelection(state, names), "反向区间从锚点重新算").toEqual(["v5", "v4"]);
  });

  it("Ctrl+Shift 把区间并入已有选择；锚点不可见时从当前项开始", () => {
    let state = selectTag(EMPTY_SELECTION, names, "v5");
    state = selectTag(state, names, "v3", { toggle: true });
    state = selectTag(state, names, "v1", { toggle: true, range: true });
    expect(orderedSelection(state, names)).toEqual(["v5", "v3", "v2", "v1"]);
    const hidden = { selected: new Set(["gone"]), anchor: "gone" };
    expect([...selectTag(hidden, names, "v2", { range: true }).selected]).toEqual(["v2"]);
  });

  it("Ctrl+A 全选可见项；筛选后只保留仍可见的已选项，无变化时原样返回", () => {
    const all = selectAllTags(names);
    expect(all.selected.size).toBe(5);
    const pruned = pruneSelection(all, ["v4", "v2"]);
    expect(orderedSelection(pruned, ["v4", "v2"])).toEqual(["v4", "v2"]);
    expect(pruned.anchor, "锚点不可见时清空").toBeNull();
    expect(pruneSelection(pruned, ["v4", "v2", "v9"])).toBe(pruned);
    expect(pruneSelection(EMPTY_SELECTION, [])).toBe(EMPTY_SELECTION);
  });
});

describe("批量执行器", () => {
  it("串行执行、逐条记录成功与失败，一个失败不影响后续", async () => {
    const order: string[] = [];
    const step = vi.fn(async ([name]: string[]) => {
      order.push(name);
      if (name === "v4") throw { code: "push_rejected", message: "远程拒绝" };
    });
    const runner = new TagBatchRunner("push", ["v5", "v4", "v3"], step);
    const progress: number[] = [];
    await expect(runner.run(null, (done) => progress.push(done))).resolves.toEqual({ kind: "done" });
    expect(order).toEqual(["v5", "v4", "v3"]);
    expect(runner.results).toEqual([
      { name: "v5", status: "ok" },
      { name: "v4", status: "failed", reason: "远程拒绝" },
      { name: "v3", status: "ok" },
    ]);
    expect(progress).toEqual([0, 1, 2, 3]);
    expect(summarizeBatch(runner.results)).toEqual({ ok: 2, failed: 1, skipped: 0, cancelled: 0 });
  });

  it("取消后当前项完成即停止，剩余标记为已取消", async () => {
    let runner: TagBatchRunner;
    const step = vi.fn(async ([name]: string[]) => {
      if (name === "v5") runner.cancel();
    });
    runner = new TagBatchRunner("deleteLocal", ["v5", "v4", "v3"], step);
    await expect(runner.run()).resolves.toEqual({ kind: "cancelled" });
    expect(step).toHaveBeenCalledTimes(1);
    expect(runner.results.map((item) => item.status)).toEqual(["ok", "cancelled", "cancelled"]);
  });

  it("认证失败暂停在同一项，带凭据续跑；凭据仍被拒时把失败交回登录框", async () => {
    const auth = { code: "auth", message: "需要认证", authTarget: { scheme: "https", host: "example.com" } };
    const credential = { username: "alice", password: "tok", remember: false };
    const step = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(auth)
      .mockRejectedValueOnce(auth)
      .mockResolvedValue(undefined);
    const runner = new TagBatchRunner("push", ["v5", "v4", "v3"], step);
    const first = await runner.run();
    expect(first).toMatchObject({ kind: "auth", withCredential: false });
    expect(runner.pending).toEqual(["v4", "v3"]);
    const second = await runner.run(credential);
    expect(second).toMatchObject({ kind: "auth", withCredential: true });
    expect(runner.pending).toEqual(["v4", "v3"]);
    await expect(runner.run(credential)).resolves.toEqual({ kind: "done" });
    expect(step.mock.calls.map((call) => [call[0][0], call[1]])).toEqual([
      ["v5", null],
      ["v4", null],
      ["v4", credential],
      ["v4", credential],
      ["v3", credential],
    ]);
    expect(runner.results.map((item) => item.status)).toEqual(["ok", "ok", "ok"]);
  });

  it("放弃登录时剩余项记为跳过；拉取按批执行并逐项报告冲突", async () => {
    const runner = new TagBatchRunner("push", ["a", "b"], vi.fn().mockRejectedValue({ code: "auth", message: "x", authTarget: { scheme: "https", host: "h" } }));
    await runner.run();
    runner.skipRemaining("已取消登录");
    expect(runner.results).toEqual([
      { name: "a", status: "skipped", reason: "已取消登录" },
      { name: "b", status: "skipped", reason: "已取消登录" },
    ]);

    const names = Array.from({ length: 450 }, (_, index) => `t${index}`);
    const fetchStep = vi.fn(async (chunk: string[]) => chunk.map((name) => ({ name, ok: name !== "t7", reason: name === "t7" ? "本地同名标签指向不同提交，未覆盖" : undefined })));
    const fetcher = new TagBatchRunner("fetch", names, fetchStep);
    await fetcher.run();
    expect(fetchStep.mock.calls.map((call) => call[0].length), "每批不超过 200").toEqual([200, 200, 50]);
    expect(fetcher.results.find((item) => item.name === "t7")).toEqual({ name: "t7", status: "failed", reason: "本地同名标签指向不同提交，未覆盖" });
    expect(summarizeBatch(fetcher.results)).toMatchObject({ ok: 449, failed: 1 });
  });

  it("单项重试的结果替换原来那一条", () => {
    const results = [
      { name: "a", status: "ok" as const },
      { name: "b", status: "failed" as const, reason: "x" },
    ];
    expect(replaceBatchResult(results, { name: "b", status: "ok" })).toEqual([
      { name: "a", status: "ok" },
      { name: "b", status: "ok" },
    ]);
  });
});
