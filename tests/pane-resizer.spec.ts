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

  it("方向键调整宽度并保存", async () => {
    const { slider, onResize, onCommit } = setup();
    await fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onResize).toHaveBeenCalled();
    expect(onResize.mock.calls[0][0]).toBeGreaterThan(420);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});
