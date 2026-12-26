import { SvelteMap } from "svelte/reactivity";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rememberScroll } from "../src/lib/checkout-context";
import { fitWorkbenchFiles, fitWorkbenchSidebar, workbenchContentWidth } from "../src/lib/layout";
import { placePopover } from "../src/lib/popover";
import { createWorkbenchLayout } from "../src/lib/workbench-layout.svelte";

describe("按可用空间分配工作台列宽", () => {
  it("扣除边距、边框和可见对象栏，在窄窗给差异留出 560 像素", () => {
    expect(workbenchContentWidth(900, 0)).toBe(882);
    expect(fitWorkbenchFiles(360, 882)).toBe(321);
    expect(fitWorkbenchSidebar(500, 900)).toBe(225);
    expect(fitWorkbenchSidebar(500, 1900)).toBe(360);
    expect(fitWorkbenchSidebar(160, 1440)).toBe(200);
    expect(fitWorkbenchFiles(100, 800)).toBe(216);
    expect(fitWorkbenchFiles(500, workbenchContentWidth(900, 225))).toBe(256);
    expect(fitWorkbenchFiles(360, workbenchContentWidth(1440, 256))).toBe(360);
  });

  it("临时缩小窗口、主动展开和切换架构互不覆盖，不写回偏好", () => {
    const prefs = { experimental: true, windowWidth: 1440, widths: { files: 400, sidebar: 256 } };
    const inputs = new SvelteMap([["layout", prefs]]);
    const layout = createWorkbenchLayout(() => inputs.get("layout")!);
    expect([layout.hidden, layout.files]).toEqual([false, 400]);
    layout.setHidden(true);
    inputs.set("layout", { ...prefs, windowWidth: 900 });
    expect([layout.hidden, layout.files]).toEqual([true, 321]);
    layout.setHidden(false);
    expect([layout.hidden, layout.files]).toEqual([false, 256]);
    inputs.set("layout", { ...prefs, experimental: false });
    expect([layout.hidden, layout.files]).toEqual([false, 400]);
    layout.setHidden(true);
    inputs.set("layout", prefs);
    expect([layout.hidden, layout.files]).toEqual([true, 400]);
    inputs.set("layout", { ...prefs, windowWidth: 920 });
    expect([layout.hidden, layout.files, layout.sidebar]).toEqual([false, 256, 230]);
    inputs.set("layout", { ...prefs, experimental: false });
    expect(layout.hidden).toBe(true);
    expect(prefs.widths).toEqual({ files: 400, sidebar: 256 });
  });

  it("专注退出时以所在窗口档位恢复对象栏，主动显示则退出专注", () => {
    const state = new SvelteMap([["width", 1340]]);
    const layout = createWorkbenchLayout(() => ({
      experimental: true, widths: { files: 360, sidebar: 264 }, windowWidth: state.get("width")!,
    }));
    layout.setReading(true);
    expect(layout.hidden).toBe(true);
    state.set("width", 940);
    layout.setReading(false);
    expect(layout.hidden).toBe(true);
    layout.setReading(true);
    state.set("width", 1340);
    expect(layout.hidden).toBe(true);
    layout.setReading(false);
    expect(layout.hidden).toBe(false);
    layout.setReading(true);
    layout.setHidden(false);
    expect(layout.focused).toBe(false);
  });

  it("靠边的浮层保留安全边距，空间不足时改变展开方向", () => {
    const viewport = { innerWidth: 900, innerHeight: 600 };
    const options = { width: 320, maxHeight: 340, prefer: "up", align: "end" } as const;
    expect(placePopover({ top: 108, bottom: 132, left: 215, right: 239 }, viewport, options))
      .toEqual({ left: 8, top: 138, bottom: null, width: 320, maxHeight: 340 });
    expect(placePopover({ top: 362, bottom: 382, left: 881, right: 901 }, viewport, options))
      .toEqual({ left: 572, top: null, bottom: 244, width: 320, maxHeight: 340 });
  });
});

describe("滚动位置按仓库和文件隔离", () => {
  afterEach(() => vi.restoreAllMocks());

  function viewport() {
    const node = document.createElement("div");
    let height = 900;
    Object.defineProperties(node, {
      clientHeight: { value: 200 },
      clientWidth: { value: 260 },
      scrollWidth: { value: 840 },
      scrollHeight: { get: () => height },
    });
    let run: FrameRequestCallback | undefined;
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      run = callback;
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => { run = undefined; });
    return { node, request, flush: () => run?.(0), resize: (next: number) => { height = next; } };
  }

  it("快速切换取消旧恢复，缩短的差异只恢复到可用末行", () => {
    const { node, request, flush, resize } = viewport();
    const action = rememberScroll(node, "/a:changes:unstaged:source.ts");
    expect(request).not.toHaveBeenCalled();
    node.scrollTop = 510;
    node.scrollLeft = 24;
    node.dispatchEvent(new Event("scroll"));
    action.update("/b:changes:unstaged:source.ts");
    expect([node.scrollTop, node.scrollLeft]).toEqual([0, 0]);
    action.update("/a:changes:unstaged:source.ts");
    action.update("/c:changes:unstaged:source.ts");
    flush();
    expect(node.scrollTop).toBe(0);
    action.update("/a:changes:unstaged:source.ts");
    resize(380);
    flush();
    expect([node.scrollTop, node.scrollLeft]).toEqual([180, 24]);
    action.destroy();
  });

  it("用户主动滚动优先于迟到的恢复", () => {
    const { node, flush } = viewport();
    const action = rememberScroll(node, "/repo:tree");
    node.scrollTop = 140;
    action.update("/other:tree");
    action.update("/repo:tree");
    node.dispatchEvent(new WheelEvent("wheel"));
    node.scrollTop = 60;
    flush();
    expect(node.scrollTop).toBe(60);
    action.destroy();
  });
});
