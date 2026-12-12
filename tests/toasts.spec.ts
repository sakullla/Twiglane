import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const motion = vi.hoisted(() => ({ reduced: true }));
vi.mock("svelte/motion", () => ({
  prefersReducedMotion: {
    get current() {
      return motion.reduced;
    },
  },
}));

import Toasts from "../src/lib/components/Toasts.svelte";
import { DEFAULT_TOAST_TIMEOUT, motionDuration, TOAST_LIMIT, ToastStore } from "../src/lib/toasts.svelte";

describe("通知队列 store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("按语气取默认时长：成功 6 秒、警告 10 秒、错误常驻", () => {
    expect(DEFAULT_TOAST_TIMEOUT).toMatchObject({ success: 6000, warn: 10000, error: null });
    const store = new ToastStore();
    const ok = store.success("已提交");
    const warn = store.warn("远程已更新");
    const error = store.error("推送失败");
    vi.advanceTimersByTime(5999);
    expect(store.has(ok)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(store.has(ok)).toBe(false);
    vi.advanceTimersByTime(4000);
    expect(store.has(warn)).toBe(false);
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(store.has(error)).toBe(true);
  });

  it("显式 timeout 覆盖默认值，null 与 0 都表示常驻", () => {
    const store = new ToastStore();
    const quick = store.push({ tone: "error", message: "a", timeout: 1000 });
    const sticky = store.push({ tone: "success", message: "b", timeout: null });
    const zero = store.push({ tone: "info", message: "c", timeout: 0 });
    vi.advanceTimersByTime(60_000);
    expect(store.has(quick)).toBe(false);
    expect(store.has(sticky)).toBe(true);
    expect(store.has(zero)).toBe(true);
  });

  it("最多同时显示 3 条：超出时最早的收起，前面的关闭后回到视野", () => {
    const store = new ToastStore();
    expect(TOAST_LIMIT).toBe(3);
    const ids = ["一", "二", "三", "四"].map((message) => store.error(message));
    expect(store.visible.map((toast) => toast.message)).toEqual(["二", "三", "四"]);
    expect(store.hiddenCount).toBe(1);
    store.dismiss(ids[3]);
    expect(store.visible.map((toast) => toast.message)).toEqual(["一", "二", "三"]);
    expect(store.hiddenCount).toBe(0);
  });

  it("相同 dedupeKey 合并为一条：累计次数、内容换成最新、计时重新开始并移到最新位置", () => {
    const store = new ToastStore();
    const first = store.warn("拉取失败", { dedupeKey: "fetch" });
    store.error("其他");
    vi.advanceTimersByTime(9000);
    const second = store.warn("拉取再次失败", { dedupeKey: "fetch", detail: "fatal: timeout" });
    expect(second).toBe(first);
    expect(store.items).toHaveLength(2);
    const merged = store.items.at(-1)!;
    expect(merged).toMatchObject({ id: first, count: 2, message: "拉取再次失败", detail: "fatal: timeout" });
    vi.advanceTimersByTime(9000);
    expect(store.has(first)).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(store.has(first)).toBe(false);
  });

  it("悬停与焦点分别暂停计时，两者都离开后按剩余时间继续", () => {
    const store = new ToastStore();
    const id = store.success("已暂存 3 个文件");
    vi.advanceTimersByTime(4000);
    store.pause(id, "hover");
    store.pause(id, "focus");
    vi.advanceTimersByTime(60_000);
    expect(store.has(id)).toBe(true);
    store.resume(id, "hover");
    vi.advanceTimersByTime(60_000);
    expect(store.has(id)).toBe(true);
    store.resume(id, "focus");
    vi.advanceTimersByTime(1999);
    expect(store.has(id)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(store.has(id)).toBe(false);
  });

  it("执行操作：默认先关闭再执行；有不可用原因时不执行；keepOpen 期间不能重复触发", async () => {
    const store = new ToastStore();
    const undo = vi.fn();
    const id = store.success("已提交", { actions: [{ label: "撤销提交", run: undo, primary: true }] });
    expect(store.runAction(id, 0)).toBe(true);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(store.has(id)).toBe(false);

    const blocked = vi.fn();
    const lockedId = store.success("已提交", { actions: [{ label: "撤销提交", run: blocked, disabledReason: "提交已推送，无法撤销" }] });
    expect(store.runAction(lockedId, 0)).toBe(false);
    expect(blocked).not.toHaveBeenCalled();
    expect(store.has(lockedId)).toBe(true);

    let release!: () => void;
    const slow = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const keepId = store.info("正在恢复", { actions: [{ label: "重试", run: slow, keepOpen: true }] });
    expect(store.runAction(keepId, 0)).toBe(true);
    expect(store.items.find((toast) => toast.id === keepId)?.busyAction).toBe(0);
    expect(store.runAction(keepId, 0)).toBe(false);
    expect(slow).toHaveBeenCalledTimes(1);
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.items.find((toast) => toast.id === keepId)?.busyAction).toBeNull();
  });

  it("操作失败时推送错误通知而不是留下未处理的拒绝", async () => {
    const store = new ToastStore();
    const id = store.success("已放弃改动", { actions: [{ label: "恢复", run: () => Promise.reject(new Error("备份已过期")) }] });
    store.runAction(id, 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.items.at(-1)).toMatchObject({ tone: "error", message: "恢复失败", detail: "备份已过期" });
  });

  it("update 原地修改内容、dismissKey 按键关闭、clear 清空并停止计时", () => {
    const store = new ToastStore();
    const id = store.success("已提交", { dedupeKey: "commit", actions: [{ label: "撤销提交", run: () => {} }] });
    store.update(id, { actions: [{ label: "撤销提交", run: () => {}, disabledReason: "HEAD 已变化" }] });
    expect(store.items[0].actions[0].disabledReason).toBe("HEAD 已变化");
    store.dismissKey("commit");
    expect(store.items).toEqual([]);
    store.error("a");
    store.success("b");
    store.clear();
    vi.advanceTimersByTime(60_000);
    expect(store.items).toEqual([]);
  });
});

describe("通知队列渲染", () => {
  afterEach(() => {
    motion.reduced = true;
    document.body.innerHTML = "";
  });

  it("错误以 alert 播报，其余以 status；重复次数、详情与操作按钮都渲染出来", async () => {
    const store = new ToastStore();
    const undo = vi.fn();
    store.error("推送被拒绝", { detail: "! [rejected] main -> main (fetch first)" });
    store.success("已提交", { dedupeKey: "commit", actions: [{ label: "撤销提交", run: undo, primary: true }] });
    store.success("已提交", { dedupeKey: "commit", actions: [{ label: "撤销提交", run: undo, primary: true }] });
    render(Toasts, { store });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("推送被拒绝");
    expect(within(alert).getByText("详情").isConnected).toBe(true);
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("×2");
    expect(status.textContent).toContain("已出现 2 次");
    await fireEvent.click(within(status).getByRole("button", { name: "撤销提交" }));
    expect(undo).toHaveBeenCalledTimes(1);
    await tick();
    expect(screen.queryByText("已提交")).toBeNull();
  });

  it("不可用的操作保持可聚焦，aria-disabled 并通过提示浮层说明原因，点击无效", async () => {
    const store = new ToastStore();
    const undo = vi.fn();
    store.success("已提交", { actions: [{ label: "撤销提交", run: undo, disabledReason: "提交已推送到远程，无法撤销" }] });
    render(Toasts, { store });
    const button = screen.getByRole("button", { name: "撤销提交" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    const describedBy = button.getAttribute("aria-describedby")!;
    expect(document.getElementById(describedBy)?.textContent).toContain("提交已推送到远程，无法撤销");
    await fireEvent.click(button);
    expect(undo).not.toHaveBeenCalled();
  });

  it("悬停与焦点进入时暂停，焦点在通知内部移动不恢复计时；Esc 关闭焦点所在通知", async () => {
    const store = new ToastStore();
    const id = store.success("已暂存", { actions: [{ label: "撤销", run: () => {} }] });
    render(Toasts, { store });
    const toast = screen.getByRole("status");
    await fireEvent.mouseEnter(toast);
    expect(store.isPaused(id)).toBe(true);
    await fireEvent.mouseLeave(toast);
    expect(store.isPaused(id)).toBe(false);
    const action = within(toast).getByRole("button", { name: "撤销" });
    const close = within(toast).getByRole("button", { name: "关闭通知" });
    await fireEvent.focusIn(action);
    expect(store.isPaused(id)).toBe(true);
    await fireEvent.focusOut(action, { relatedTarget: close });
    expect(store.isPaused(id)).toBe(true);
    await fireEvent.focusOut(close, { relatedTarget: document.body });
    expect(store.isPaused(id)).toBe(false);
    await fireEvent.keyDown(close, { key: "Escape" });
    await tick();
    expect(store.has(id)).toBe(false);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("超出 3 条时显示较早通知的计数", () => {
    const store = new ToastStore();
    for (const message of ["一", "二", "三", "四", "五"]) store.error(message);
    render(Toasts, { store });
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    expect(screen.getByText(/另有 2 条较早的通知/).isConnected).toBe(true);
  });

  it("离场过渡遵循减少动效：减少时时长为 0、立即移除；否则带过渡后移除", async () => {
    motion.reduced = true;
    expect(motionDuration(160)).toBe(0);
    const store = new ToastStore();
    const id = store.info("同步完成");
    render(Toasts, { store });
    store.dismiss(id);
    await tick();
    expect(screen.queryByText("同步完成")).toBeNull();

    document.body.innerHTML = "";
    motion.reduced = false;
    expect(motionDuration(160)).toBe(160);
    const animated = new ToastStore();
    const next = animated.info("拉取完成");
    render(Toasts, { store: animated });
    animated.dismiss(next);
    await waitFor(() => expect(screen.queryByText("拉取完成")).toBeNull());
  });
});
