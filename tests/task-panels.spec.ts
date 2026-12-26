import { tick } from "svelte";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import PendingTask from "../src/lib/components/PendingTask.svelte";
import { openModalCount } from "../src/lib/components/Modal.svelte";
import { pendingPanel, taskPanel } from "../src/lib/task-panels.svelte";

afterEach(() => cleanup());

describe("按需加载任务界面", () => {
  it("同一个窗口共享在途请求，再次打开复用定义，不保存任务实例", async () => {
    const component = vi.fn();
    const read = vi.fn(async () => ({ default: component }));
    const panel = taskPanel("合并", read);
    expect(pendingPanel(null)).toBeNull();
    expect(pendingPanel("publish")).toBeNull();
    expect(panel.ready).toBe(false);
    await Promise.all([panel.load(), panel.load()]);
    await panel.load();
    expect(panel.ready).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(panel.component).toBe(component);
    expect(component).not.toHaveBeenCalled();
  });

  it("等待时隔离背景，Esc 可退出。离开后载入的组件不能打开窗口或抢回焦点", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    const component = vi.fn();
    let resolve!: (value: { default: typeof component }) => void;
    const panel = taskPanel("合并", () => new Promise<{ default: typeof component }>((finish) => { resolve = finish; }));
    const onClose = vi.fn();
    try {
      trigger.focus();
      const view = render(PendingTask, { props: { panel, returnFocus: trigger, onClose } });
      const dialog = screen.getByRole("dialog", { name: "正在加载界面" });
      expect(dialog.textContent).toContain("正在打开合并");
      expect(trigger.hasAttribute("inert")).toBe(true);
      expect(openModalCount()).toBe(1);
      await fireEvent.keyDown(dialog, { key: "Escape" });
      expect(onClose).toHaveBeenCalledOnce();
      view.unmount();
      resolve({ default: component });
      await panel.load();
      await tick();
      expect(openModalCount()).toBe(0);
      expect(document.activeElement).toBe(trigger);
      expect(trigger.hasAttribute("inert")).toBe(false);
      expect(component).not.toHaveBeenCalled();
    } finally {
      trigger.remove();
    }
  });

  it("失败后只重试界面资源，不执行任务，不显示内部文件路径", async () => {
    const component = vi.fn();
    const read = vi.fn(async () => ({ default: component }))
      .mockRejectedValueOnce(new Error("cannot load /private/bundle"));
    const panel = taskPanel("设置", read);
    const onClose = vi.fn();
    render(PendingTask, { props: { panel, returnFocus: null, onClose } });
    const failed = await screen.findByRole("dialog", { name: "无法打开设置" });
    expect(failed.textContent).not.toContain("/private/");
    expect(openModalCount()).toBe(1);
    await fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() => expect(panel.ready).toBe(true));
    expect(openModalCount()).toBe(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(component).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
