import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/svelte";
import { CloneTasks, type CloneProgress as Progress } from "../src/lib/clone-task.svelte";
import CloneProgress from "../src/lib/components/CloneProgress.svelte";

function progress(percent: number | null): Progress {
  return { phase: "receiving", percent, path: "/repo/project", cancelling: false };
}

afterEach(() => vi.useRealTimers());

describe("克隆任务", () => {
  it("前后台共享一个任务，数字只代表当前阶段，迟到进度不会覆盖完成结果", async () => {
    vi.useFakeTimers();
    const tasks = new CloneTasks();
    let reply!: (value: Progress) => void;
    const port = {
      cloneTaskProgress: vi.fn().mockResolvedValueOnce(progress(32))
        .mockResolvedValueOnce(progress(null))
        .mockImplementation(() => new Promise<Progress>((resolve) => reply = resolve)),
      cancelCloneTask: vi.fn().mockResolvedValue(true),
    };
    const task = tasks.start("local:71", "本机", "/repo", port);
    task.background = true;
    expect(tasks.visible[0]).toBe(task);
    await vi.advanceTimersByTimeAsync(0);
    expect(task.percent).toBe(32);
    expect(task.label).toBe("接收对象");
    await vi.advanceTimersByTimeAsync(500);
    expect(task.percent).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    task.finish("completed", "", "/repo/project");
    reply(progress(90));
    await vi.advanceTimersByTimeAsync(1200);
    expect(task.label).toBe("克隆完成");
    expect(task.percent).toBeNull();
    expect(port.cloneTaskProgress).toHaveBeenCalledTimes(3);
    tasks.dispose();
  });

  it("取消只发给指定任务，等待真实结果；登记前的取消在确认任务运行后重试", async () => {
    vi.useFakeTimers();
    const tasks = new CloneTasks();
    const port = {
      cloneTaskProgress: vi.fn().mockResolvedValue(progress(23)),
      cancelCloneTask: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
    };
    const task = tasks.start("remote:origin", "主机 A", "/repo", port);
    const other = tasks.start("local:42", "本机", "/repo", port);
    await task.cancel();
    await task.cancel();
    expect(task.outcome).toBeNull();
    expect(other.cancelRequested).toBe(false);
    await vi.advanceTimersByTimeAsync(1100);
    expect(port.cancelCloneTask.mock.calls).toEqual([["remote:origin"], ["remote:origin"]]);
    task.finish("pending", "回执未确认");
    expect(task.label).toBe("结果待核对");
    expect(task.canCancel).toBe(false);
    tasks.dispose();
  });

  it("旧组件明确提示升级，无法停止时仍可保留后台结果", async () => {
    const tasks = new CloneTasks();
    const task = tasks.start("remote:old", "主机 B", "/src", {
      cloneTaskProgress: vi.fn().mockResolvedValue({ ...progress(null), phase: "unsupported" }),
      cancelCloneTask: vi.fn(),
    });
    const onOpen = vi.fn();
    render(CloneProgress, { props: { task, onOpen } });
    await screen.findByText(/升级组件后可用/);
    expect(screen.queryByRole("button", { name: "取消克隆" })).toBeNull();
    task.finish("completed", "", "key");
    await fireEvent.click(await screen.findByRole("button", { name: "打开仓库" }));
    expect(onOpen).toHaveBeenCalledWith("key");
    tasks.dispose();
  });
});
