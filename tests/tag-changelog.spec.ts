import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangelogProgress } from "../src/lib/types";

const tagChangelogExport = vi.hoisted(() => vi.fn());
const cancelJob = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { tagChangelogExport, cancelJob },
}));

import ChangelogExportDialog from "../src/lib/components/tags/ChangelogExportDialog.svelte";
import ChangelogJobsStrip from "../src/lib/components/tags/ChangelogJobsStrip.svelte";
import { changelogJobs } from "../src/lib/components/tags/changelog-jobs.svelte";

const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);

function mount(extra: Record<string, unknown> = {}) {
  const props = {
    path: "/repo",
    generation: 3,
    nextId: () => 7,
    tagName: "v2.0.0",
    baseName: "v1.0.0",
    headOid: HEAD,
    baseOid: BASE,
    total: 120,
    onNotice: vi.fn(),
    onClose: vi.fn(),
    pickPath: vi.fn(async () => "C:/out/CHANGELOG-v2.0.0.md"),
    writeClipboard: vi.fn(async () => {}),
    ...extra,
  };
  const view = render(ChangelogExportDialog, { props });
  return Object.assign(props, { unmount: () => view.unmount() });
}

const dialog = () => screen.getByRole("dialog", { name: "导出变更日志" });

describe("变更日志导出（R6）", () => {
  beforeEach(() => {
    tagChangelogExport.mockReset();
    cancelJob.mockReset();
    cancelJob.mockResolvedValue(true);
    changelogJobs.reset();
  });

  it("生成期间对话框不锁定：可「在后台继续」，进度与取消移到非模态任务条，结束后任务条显示结果", async () => {
    let report: ((progress: ChangelogProgress) => void) | null = null;
    let finish: (value: unknown) => void = () => {};
    tagChangelogExport.mockImplementation((...args: unknown[]) => {
      report = args[6] as (progress: ChangelogProgress) => void;
      return new Promise((resolve) => (finish = resolve));
    });
    render(ChangelogJobsStrip, { props: { path: "/repo" } });
    const props = mount();
    await fireEvent.click(within(dialog()).getByRole("button", { name: /保存为文件/ }));
    await vi.waitFor(() => expect(tagChangelogExport).toHaveBeenCalledTimes(1));
    const jobId = tagChangelogExport.mock.calls[0][5] as string;
    // 对话框里已有进度时，任务条不重复显示。
    expect(document.querySelector("[data-changelog-jobs]")).toBeNull();

    await fireEvent.click(within(dialog()).getByRole("button", { name: "在后台继续" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("后台继续生成"));
    // 宿主收到 onClose 后卸载对话框；导出任务不随之中断。
    props.unmount();
    const strip = await vi.waitFor(() => {
      const element = document.querySelector<HTMLElement>(`[data-changelog-job="${jobId}"]`);
      expect(element).toBeTruthy();
      return element!;
    });
    expect(strip.dataset.state).toBe("running");

    report!({ jobId, phase: "writing", done: 30, total: 120 });
    await vi.waitFor(() => expect(strip.textContent).toContain("30 / 120"));
    await fireEvent.click(within(strip).getByRole("button", { name: "取消导出" }));
    expect(cancelJob).toHaveBeenCalledWith(jobId);
    await vi.waitFor(() => expect(within(strip).getByRole("button", { name: "正在取消…" })).toBeTruthy());

    finish({ jobId, baseOid: BASE, headOid: HEAD, total: 120, written: 120, bytes: 4000, path: "C:/out/CHANGELOG-v2.0.0.md" });
    await vi.waitFor(() => expect(document.querySelector(`[data-changelog-job="${jobId}"]`)?.getAttribute("data-state")).toBe("ok"));
    expect(document.querySelector(`[data-changelog-job="${jobId}"]`)?.textContent).toContain("已保存 120 个提交");
    expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("已导出 v2.0.0 的变更日志"));
    await fireEvent.click(screen.getByRole("button", { name: "关闭 v2.0.0 变更日志导出结果" }));
    expect(document.querySelector("[data-changelog-jobs]")).toBeNull();
  });

  it("生成期间按 Esc 关闭对话框同样转到后台，其它仓库的任务不显示", async () => {
    tagChangelogExport.mockImplementation(() => new Promise(() => {}));
    render(ChangelogJobsStrip, { props: { path: "/other" } });
    const props = mount();
    await fireEvent.click(within(dialog()).getByRole("button", { name: /保存为文件/ }));
    await vi.waitFor(() => expect(tagChangelogExport).toHaveBeenCalledTimes(1));
    await fireEvent.keyDown(dialog(), { key: "Escape" });
    await vi.waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
    props.unmount();
    expect(changelogJobs.list).toHaveLength(1);
    expect(changelogJobs.list[0].attached).toBe(false);
    expect(document.querySelector("[data-changelog-jobs]")).toBeNull();
  });

  it("先显示规模，保存为文件时以端点 oid 导出并回报进度", async () => {
    let report: ((progress: ChangelogProgress) => void) | null = null;
    let finish: (value: unknown) => void = () => {};
    tagChangelogExport.mockImplementation((...args: unknown[]) => {
      report = args[6] as (progress: ChangelogProgress) => void;
      return new Promise((resolve) => (finish = resolve));
    });
    const props = mount();
    expect(within(dialog()).getByText("120")).toBeTruthy();
    expect(document.querySelector("[data-changelog-scale]")?.textContent).toContain("共 120 个提交");

    await fireEvent.click(within(dialog()).getByRole("button", { name: /保存为文件/ }));
    await vi.waitFor(() => expect(tagChangelogExport).toHaveBeenCalledTimes(1));
    expect(props.pickPath).toHaveBeenCalledWith("CHANGELOG-v2.0.0.md", "markdown");
    const call = tagChangelogExport.mock.calls[0];
    expect(call.slice(0, 5)).toEqual(["/repo", BASE, HEAD, { grouping: "time", includeMerges: true, format: "markdown" }, { kind: "file", path: "C:/out/CHANGELOG-v2.0.0.md" }]);
    const jobId = call[5] as string;
    expect(call.slice(7)).toEqual([3, 7]);

    report!({ jobId, phase: "writing", done: 60, total: 120 });
    await vi.waitFor(() => expect(document.querySelector("[data-changelog-progress]")?.textContent).toContain("60 / 120"));
    expect(dialog().querySelector("progress")?.getAttribute("value")).toBe("60");

    finish({ jobId, baseOid: BASE, headOid: HEAD, total: 120, written: 120, bytes: 4000, path: "C:/out/CHANGELOG-v2.0.0.md" });
    await vi.waitFor(() => expect(document.querySelector('[data-changelog-outcome="ok"]')?.textContent).toContain("已保存 120 个提交"));
    expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("已导出 v2.0.0 的变更日志"));
  });

  it("生成中可取消：调用 cancelJob，取消后说明没有留下不完整的文件", async () => {
    let fail: (reason: unknown) => void = () => {};
    tagChangelogExport.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
    mount();
    await fireEvent.click(within(dialog()).getByRole("button", { name: /保存为文件/ }));
    await vi.waitFor(() => expect(tagChangelogExport).toHaveBeenCalled());
    const jobId = tagChangelogExport.mock.calls[0][5];
    await fireEvent.click(await within(dialog()).findByRole("button", { name: "取消导出" }));
    expect(cancelJob).toHaveBeenCalledWith(jobId);
    fail({ code: "cancelled", message: "任务已取消。" });
    await vi.waitFor(() => expect(document.querySelector('[data-changelog-outcome="warn"]')?.textContent).toContain("已取消导出"));
  });

  it("超过剪贴板上限时「复制到剪贴板」不可用并提示保存为文件", async () => {
    mount({ total: 120_000 });
    const copy = within(dialog()).getByRole("button", { name: /复制到剪贴板/ });
    expect(copy.getAttribute("aria-disabled")).toBe("true");
    expect(document.querySelector("[data-changelog-clipboard-blocked]")?.textContent).toContain("请保存为文件");
    await fireEvent.click(copy);
    expect(tagChangelogExport).not.toHaveBeenCalled();
  });

  it("剪贴板目标转入后台后完成：不自动写剪贴板，由任务条上的「复制」写入", async () => {
    let finish: (value: unknown) => void = () => {};
    tagChangelogExport.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    render(ChangelogJobsStrip, { props: { path: "/repo" } });
    const props = mount();
    await fireEvent.click(within(dialog()).getByRole("button", { name: /复制到剪贴板/ }));
    await vi.waitFor(() => expect(tagChangelogExport).toHaveBeenCalledTimes(1));
    const jobId = tagChangelogExport.mock.calls[0][5] as string;
    await fireEvent.click(within(dialog()).getByRole("button", { name: "在后台继续" }));
    props.unmount();

    finish({ jobId, baseOid: BASE, headOid: HEAD, total: 120, written: 120, bytes: 900, content: "## v2.0.0" });
    const strip = await vi.waitFor(() => {
      const element = document.querySelector<HTMLElement>(`[data-changelog-job="${jobId}"]`);
      expect(element?.dataset.state).toBe("ok");
      return element!;
    });
    expect(props.writeClipboard).not.toHaveBeenCalled();
    expect(strip.textContent).toContain("点「复制」写入剪贴板");
    await fireEvent.click(within(strip).getByRole("button", { name: /复制/ }));
    await vi.waitFor(() => expect(props.writeClipboard).toHaveBeenCalledWith("## v2.0.0"));
    await vi.waitFor(() => expect(strip.textContent).toContain("已复制 120 个提交"));
    expect(strip.querySelector("[data-changelog-job-copy]")).toBeNull();
  });

  it("上限内复制：后端在内存生成正文后写入剪贴板；选项随分组与合并开关传入", async () => {
    tagChangelogExport.mockResolvedValue({ jobId: "x", baseOid: BASE, headOid: HEAD, total: 120, written: 118, bytes: 900, content: "## v2.0.0" });
    const props = mount();
    await fireEvent.click(dialog().querySelector<HTMLButtonElement>('[data-changelog-grouping="conventional"]')!);
    await fireEvent.click(dialog().querySelector<HTMLInputElement>("[data-changelog-merges]")!);
    await fireEvent.click(within(dialog()).getByRole("button", { name: /复制到剪贴板/ }));
    await vi.waitFor(() => expect(props.writeClipboard).toHaveBeenCalledWith("## v2.0.0"));
    expect(tagChangelogExport.mock.calls[0][3]).toEqual({ grouping: "conventional", includeMerges: false, format: "markdown" });
    expect(tagChangelogExport.mock.calls[0][4]).toEqual({ kind: "clipboard" });
  });

  it("取消选择保存位置时不导出；后端报剪贴板超限时说明改为保存文件", async () => {
    const props = mount({ pickPath: vi.fn(async () => null) });
    await fireEvent.click(within(dialog()).getByRole("button", { name: /保存为文件/ }));
    await vi.waitFor(() => expect(props.pickPath).toHaveBeenCalled());
    expect(tagChangelogExport).not.toHaveBeenCalled();

    tagChangelogExport.mockRejectedValue({ code: "clipboard_too_large", message: "too large" });
    await fireEvent.click(within(dialog()).getByRole("button", { name: /复制到剪贴板/ }));
    await vi.waitFor(() => expect(document.querySelector('[data-changelog-outcome="warn"]')?.textContent).toContain("请改为保存为文件"));
  });
});
