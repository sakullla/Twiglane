import { SvelteMap } from "svelte/reactivity";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHistorySplit, splitBounds } from "../src/lib/history-layout.svelte";

describe("历史图谱与详情布局", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  function setup() {
    const bounds = new SvelteMap([["size", { width: 980, height: 600 }]]);
    const split = createHistorySplit(() => bounds.get("size")!);
    return { split, change: (width: number, height: number) => bounds.set("size", { width, height }) };
  }

  it("自动高度对齐整行，临时预览不改偏好，重置后重新随容器变化", () => {
    const { split, change } = setup();
    expect(split.value).toBe(248);
    split.resize(336);
    expect(split.value).toBe(336);
    split.cancel();
    expect(split.value).toBe(248);
    expect(localStorage.length).toBe(0);
    split.resize(336);
    split.commit();
    expect(setup().split.value).toBe(336);
    change(980, 400);
    expect(split.value).toBe(199);
    change(980, 650);
    expect(split.value).toBe(336);
    split.reset();
    expect(split.value).toBe(278);
    expect(localStorage.getItem("twiglane.historySplitHeight")).toBeNull();
  });

  it("两种方向独立记忆，切换方向自动取消未提交的预览", () => {
    const { split, change } = setup();
    split.resize(268);
    split.commit();
    split.resize(300);
    split.select("left-right");
    expect(split.value).toBe(431);
    split.resize(520);
    split.commit();
    expect(setup().split.value).toBe(520);
    change(640, 600);
    expect(split.value).toBe(300);
    expect(localStorage.getItem("twiglane.historySplitWidth")).toBe("520");
    split.reset();
    split.select("top-bottom");
    expect(split.value).toBe(268);
  });

  it("侧栏和终端挤占空间时缩小最小值，损坏的设置或存储不可用时仍可调整", () => {
    expect(splitBounds(true, 250)).toEqual({ min: 117, max: 117 });
    expect(splitBounds(false, 550)).toEqual({ min: 258, max: 258 });
    localStorage.setItem("twiglane.historySplitHeight", "bad");
    localStorage.setItem("twiglane.historySplit", "unknown");
    expect(setup().split.value).toBe(248);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("unavailable"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("unavailable"); });
    const { split } = setup();
    split.resize(214);
    split.commit();
    expect(split.value).toBe(214);
  });
});
