import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import PaneResizer from "../src/lib/components/PaneResizer.svelte";

function setup(value = 420, reset: number | undefined = 360) {
  const onResize = vi.fn();
  const onCommit = vi.fn();
  render(PaneResizer, { props: { value, saved: value, label: "调整侧栏宽度", fit: (width: number) => width, onResize, onCommit, reset } });
  return { slider: screen.getByRole("separator", { name: "调整侧栏宽度" }), onResize, onCommit };
}

describe("分隔条的鼠标操作", () => {
  it("双击恢复默认宽度并保存", async () => {
    const { slider, onResize, onCommit } = setup();
    await fireEvent.dblClick(slider);
    expect(onResize).toHaveBeenCalledWith(360);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(slider.getAttribute("title")).toContain("双击恢复默认");
  });

  it("已经是默认宽度或没有默认值时双击不做事", async () => {
    const same = setup(360);
    await fireEvent.dblClick(same.slider);
    expect(same.onCommit).not.toHaveBeenCalled();
  });

  it("取消、丢失指针和卸载均还原持久化宽度，外来指针不改变布局", async () => {
    for (const end of ["cancel", "lost", "unmount"]) {
      const onResize = vi.fn();
      const onCommit = vi.fn();
      const view = render(PaneResizer, { props: {
        value: 250, saved: 480, label: "侧栏", onResize, onCommit,
        fit: (width) => Math.max(200, Math.min(300, width)),
      } });
      const splitter = view.getByRole("separator");
      expect(splitter.getAttribute("aria-valuemin")).toBe("200");
      expect(splitter.getAttribute("aria-valuemax")).toBe("300");
      await fireEvent.pointerDown(splitter, { button: 0, clientX: 100, pointerId: 1 });
      await fireEvent.pointerMove(splitter, { clientX: 110, pointerId: 2 });
      expect(onResize).not.toHaveBeenCalled();
      await fireEvent.pointerMove(splitter, { clientX: 60, pointerId: 1 });
      expect(onResize).toHaveBeenCalledWith(210);
      if (end === "cancel") await fireEvent.pointerCancel(splitter, { pointerId: 1 });
      if (end === "lost") await fireEvent(splitter, new PointerEvent("lostpointercapture", { pointerId: 1 }));
      view.unmount();
      expect(onCommit).not.toHaveBeenCalled();
      expect(onResize).toHaveBeenLastCalledWith(480);
      expect(document.documentElement.classList.contains("is-resizing-col")).toBe(false);
    }
  });

  it("拖动期间整页保持列宽光标、不选中文字；右键不开始拖动", async () => {
    const { slider, onResize, onCommit } = setup();
    await fireEvent.pointerDown(slider, { button: 2, clientX: 100, pointerId: 1 });
    expect(document.documentElement.classList.contains("is-resizing-col")).toBe(false);
    await fireEvent.pointerDown(slider, { button: 0, clientX: 100, pointerId: 1 });
    expect(document.documentElement.classList.contains("is-resizing-col")).toBe(true);
    expect(slider.classList.contains("dragging")).toBe(true);
    await fireEvent.pointerMove(slider, { clientX: 140, pointerId: 1 });
    expect(onResize).toHaveBeenLastCalledWith(460);
    await fireEvent.pointerUp(slider, { clientX: 140, pointerId: 1 });
    expect(document.documentElement.classList.contains("is-resizing-col")).toBe(false);
    expect(slider.classList.contains("dragging")).toBe(false);
    // 宿主没有采纳新宽度（value 未变）时按原规则回到已保存宽度，不写偏好。
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe("分隔条的语义与键盘", () => {
  it("是可聚焦的纵向 separator，带当前宽度与取值范围", () => {
    const { slider } = setup();
    expect(slider.getAttribute("role")).toBe("separator");
    expect(slider.tabIndex).toBe(0);
    expect(slider.getAttribute("aria-orientation")).toBe("vertical");
    expect(slider.getAttribute("aria-valuenow")).toBe("420");
    expect(Number(slider.getAttribute("aria-valuemin"))).toBeLessThan(Number(slider.getAttribute("aria-valuemax")));
    slider.focus();
    expect(document.activeElement).toBe(slider);
  });

  it("横向分栏响应上下、Shift、首尾与 Enter，输入法和其他组合键让位", async () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    const reset = vi.fn();
    const { getByRole } = render(PaneResizer, { props: {
      value: 210, min: 150, max: 290, orientation: "horizontal", step: 20, label: "高度",
      onResize, onCommit, reset, fit: (size) => size,
    } });
    const slider = getByRole("separator");
    for (const key of ["ArrowLeft", "ArrowRight"]) await fireEvent.keyDown(slider, { key });
    await fireEvent.keyDown(slider, { key: "ArrowDown", isComposing: true });
    await fireEvent.keyDown(slider, { key: "Home", metaKey: true });
    expect(onResize).not.toHaveBeenCalled();
    await fireEvent.keyDown(slider, { key: "ArrowDown" });
    await fireEvent.keyDown(slider, { key: "ArrowUp", shiftKey: true });
    for (const key of ["Home", "End", "Enter"]) await fireEvent.keyDown(slider, { key });
    expect(onResize.mock.calls.flat()).toEqual([230, 162, 150, 290]);
    expect(onCommit).toHaveBeenCalledTimes(4);
    expect(reset).toHaveBeenCalledOnce();
  });

  it.each(["blur", "Escape"])("%s 取消纵向拖动和捕获，不提交临时尺寸", async (end) => {
    const onResize = vi.fn();
    const onCancel = vi.fn();
    const onCommit = vi.fn();
    render(PaneResizer, { props: {
      value: 240, min: 150, max: 400, orientation: "horizontal", label: "高度",
      onResize, onCommit, onCancel, fit: (size) => size,
    } });
    const slider = screen.getByRole("separator");
    await fireEvent.pointerDown(slider, { clientY: 60, button: 0, pointerId: 1 });
    await fireEvent.pointerMove(slider, { clientY: 90, pointerId: 1 });
    expect(onResize).toHaveBeenCalledWith(270);
    expect(document.documentElement.classList.contains("is-resizing-row")).toBe(true);
    if (end === "blur") window.dispatchEvent(new Event("blur"));
    else await fireEvent.keyDown(slider, { key: "Escape" });
    await fireEvent.pointerUp(slider, { clientY: 90, pointerId: 1 });
    expect(document.documentElement.classList.contains("is-resizing-row")).toBe(false);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("方向键调整宽度并保存", async () => {
    const { slider, onResize, onCommit } = setup();
    await fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onResize).toHaveBeenCalled();
    expect(onResize.mock.calls[0][0]).toBeGreaterThan(420);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});
