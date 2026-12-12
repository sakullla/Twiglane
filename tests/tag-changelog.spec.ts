import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangelogProgress } from "../src/lib/types";

const tagChangelogExport = vi.hoisted(() => vi.fn());
const cancelJob = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { tagChangelogExport, cancelJob },
}));

import ChangelogExportDialog from "../src/lib/components/tags/ChangelogExportDialog.svelte";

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
  render(ChangelogExportDialog, { props });
  return props;
}

const dialog = () => screen.getByRole("dialog", { name: "导出变更日志" });

describe("变更日志导出（R6）", () => {
  beforeEach(() => {
    tagChangelogExport.mockReset();
    cancelJob.mockReset();
    cancelJob.mockResolvedValue(true);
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
