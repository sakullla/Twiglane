// @vitest-environment node
import { describe, expect, it } from "vitest";
import { emptyTrail, leavePoint, travel } from "../src/lib/navigation";
import { syncAdvice } from "../src/lib/sync-feedback";

describe("浏览与同步状态", () => {
  it("跳过失效位置，反方向仍能回到出发位置", () => {
    const start = leavePoint(leavePoint(emptyTrail<string>(), "A"), "B");
    const move = travel(start, "back", "C", (value) => value !== "B");
    expect(move).toEqual({ trail: { back: [], forward: ["C"] }, point: "A", skipped: 1 });
    expect(travel(move.trail, "forward", "A", () => true).point).toBe("C");
    expect(leavePoint(move.trail, "D").forward).toEqual([]);
    expect(travel(start, "back", "C", () => false).trail).toEqual(emptyTrail());
  });
  it("优先说明失败、分叉、无上游和状态过期", () => {
    const state = { ahead: 2, behind: 1, detached: false, upstreamMissing: false, live: true };
    expect(syncAdvice(state)).toContain("分叉");
    expect(syncAdvice({ ...state, failure: "auth" })).toContain("登录");
    expect(syncAdvice({ ...state, failure: "network" })).toContain("网络");
    expect(syncAdvice({ ...state, failure: "write_pending" })).toContain("待核对");
    expect(syncAdvice({ ...state, upstreamMissing: true })).toContain("发布");
    expect(syncAdvice({ ...state, behind: 0, live: false })).toContain("获取");
  });
});
