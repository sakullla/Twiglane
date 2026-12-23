import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { executeBatch, prepareBatch, projectLocations, type ProjectLocation } from "../src/lib/batch-sync";
import type { BatchSyncPreview, BatchSyncSession, WorktreeItem } from "../src/lib/types";
import type { Project } from "../src/lib/workspaces";

const mock = vi.hoisted(() => ({ overview: vi.fn(), connect: vi.fn() }));
vi.mock("../src/lib/api", () => ({ api: { projectBatchSession: mock.connect, worktreeOverview: mock.overview } }));
import ProjectOverview from "../src/lib/components/ProjectOverview.svelte";

const locations: ProjectLocation[] = ["/one", "/two", "/three"].map((path) => ({
  path, key: path, displayPath: path, name: "repo", host: "本机",
}));
const status = (path: string) => ({
  path, branch: "main", upstream: "origin/main", status: "ready", dirty: false,
  checkedAtMs: 10, ahead: 0, behind: 1, conflicted: 0,
}) as WorktreeItem;
function session(commonId: string, apply = vi.fn(), blocker: string | null = null) {
  const plan = { commonId, token: blocker ? null : "token", generation: 1, targetOid: "a".repeat(40),
    branch: "main", upstream: "origin/main", blocker,
    commits: [{ oid: "a".repeat(40), summary: "fix: example" }], files: [{ status: "M", path: "file.md" }],
  } as BatchSyncPreview;
  return { apply, overview: vi.fn(), preview: vi.fn(async () => plan), close: vi.fn(async () => {}) } satisfies BatchSyncSession;
}
const noop = () => {};
const nextId = () => 1;
const click = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
describe("项目总览与批量同步", () => {
  it("同名本地路径与 SSH 不混用，未绑定主机不能当作本机", () => {
    const repositories = [{ id: "a", name: "same", locations: ["local", "remote", "unknown"].map((hostId) => ({ hostId, path: "/repo" })) }];
    const rows = projectLocations({ manifest: { repositories } } as Project, "local",
      [{ workspaceHostId: "remote", targetId: "a", host: "server" }], null);
    expect(rows).toHaveLength(3);
    expect(rows[0].path).toBe("/repo");
    expect(rows[1].path).toMatch(/^ssh:/);
    expect(rows[2].path).toBeUndefined();
  });

  it("显示清单与净文件，取消不写入，确认仅操作勾选项，部分失败只重试失败仓库", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const first = session("one");
    const second = session("two", vi.fn().mockRejectedValueOnce({ code: "stale", message: "上游变化" }));
    mock.connect.mockImplementation(async (path) => path === "/one" ? first : second);
    const onEnd = vi.fn();
    render(ProjectOverview, { locations, nextId, currentPath: null, blockedReason: null, onBack: noop, onWriting: noop, onEnd });
    await waitFor(() => expect(screen.getByLabelText("选择 repo /one")).not.toHaveProperty("disabled", true));
    await fireEvent.click(screen.getByLabelText("选择 repo /one"));
    await fireEvent.click(screen.getByLabelText("选择 repo /two"));
    await click(/预览批量拉取/);
    await waitFor(() => expect(screen.getAllByText(/file.md/)).toHaveLength(2));
    expect(mock.connect).toHaveBeenCalledTimes(2);
    await click(/取消/);
    expect(first.apply).not.toHaveBeenCalled();
    expect(first.close).toHaveBeenCalledTimes(1);
    await click(/预览批量拉取/);
    await fireEvent.click(await screen.findByRole("button", { name: "确认快进 2 项" }));
    await waitFor(() => expect(onEnd).toHaveBeenCalledTimes(1));
    await screen.findByText("上游变化");
    await screen.findByText(/成功 1 · 失败 1/);
    await click(/仅重试失败项/);
    await fireEvent.click(await screen.findByRole("button", { name: "确认快进 1 项" }));
    await waitFor(() => expect(onEnd).toHaveBeenCalledTimes(2));
    expect(first.apply).toHaveBeenCalledTimes(1);
    expect(second.apply).toHaveBeenCalledTimes(2);
    expect(mock.connect).not.toHaveBeenCalledWith("/three", undefined);
  });

  it("共享工作树仅获取一次，离线不影响其他仓库，待确认回执不作为可重试的失败", async () => {
    const first = session("shared", vi.fn().mockRejectedValue({ code: "write_pending", message: "待确认" }));
    const linked = session("shared");
    const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(linked)
      .mockRejectedValueOnce({ code: "offline", message: "断线" });
    const items = await prepareBatch(locations, true, connect, nextId, noop, () => false);
    await executeBatch(items, true, nextId, noop, () => null);
    expect(items.map((item) => item.state)).toEqual(["uncertain", "skipped", "failed"]);
    expect(first.apply).toHaveBeenCalledTimes(1);
    expect(linked.apply).not.toHaveBeenCalled();
    expect(linked.close).toHaveBeenCalledTimes(1);
  });

  it("写入后读回不明的项目不能与认证失败一起重试，不影响后续成功项", async () => {
    const failures = ["batch_unverified", "auth"].map((code) => session(code, vi.fn().mockRejectedValue({ code, message: code })));
    const connect = vi.fn().mockResolvedValueOnce(failures[0]).mockResolvedValueOnce(failures[1]).mockResolvedValueOnce(session("ok"));
    const items = await prepareBatch(locations, true, connect, nextId, noop, () => false);
    await executeBatch(items, true, nextId, noop, () => null);
    expect(items.map((item) => item.state)).toEqual(["uncertain", "failed", "done"]);
  });

  it("分叉、预览后写锁占用及取消均不执行", async () => {
    const first = session("a", vi.fn(), "已分叉");
    const second = session("b");
    const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const items = await prepareBatch(locations.slice(0, 2), false, connect, nextId, noop, () => false);
    await executeBatch(items, false, nextId, noop, () => "写入忙");
    expect(items.map((item) => item.message)).toEqual(["已分叉", "写入忙"]);
    expect(second.apply).not.toHaveBeenCalled();
    const cancelled = await prepareBatch(locations, true, connect, nextId, noop, () => true);
    expect(cancelled).toEqual([]);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("支持 workbench 布局、SelectMenu 状态筛选、统一 .checkbox 与可折叠预览控件（无裸 select/details）", async () => {
    mock.overview.mockResolvedValue({
      items: [
        { ...status("/one"), conflicted: 0, dirty: false },
        { ...status("/two"), conflicted: 2, dirty: true, changed: 2 },
        { ...status("/three"), conflicted: 0, dirty: true, changed: 1 },
      ],
    });
    const planSession = session("two");
    mock.connect.mockResolvedValue(planSession);

    const { container } = render(ProjectOverview, {
      locations,
      layout: "workbench",
      title: "工作台多仓总览",
      nextId,
      currentPath: null,
      blockedReason: null,
      onWriting: noop,
    });

    const root = container.querySelector<HTMLElement>("[data-overview-layout]");
    expect(root?.dataset.overviewLayout).toBe("workbench");
    expect(root?.classList.contains("is-workbench")).toBe(true);
    expect(screen.getByRole("heading", { name: "工作台多仓总览" })).toBeTruthy();
    // 不再使用裸原生 <select>；所有勾选框均使用统一 .checkbox。
    expect(container.querySelector("select")).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("选择 repo /two")).not.toHaveProperty("disabled", true));
    for (const box of container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      expect(box.classList.contains("checkbox")).toBe(true);
    }

    // 通过统一 SelectMenu 筛选「有冲突」仓库。
    await fireEvent.click(screen.getByRole("button", { name: "筛选仓库状态" }));
    await fireEvent.click(await screen.findByRole("option", { name: "有冲突" }));
    expect(screen.queryByText("/one")).toBeNull();
    expect(screen.getByText("/two")).toBeTruthy();

    // 进入预览后使用可访问折叠按钮，不再使用裸 <details>。
    await fireEvent.click(screen.getByLabelText("选择 repo /two"));
    await click(/预览批量拉取/);
    const toggle = await screen.findByRole("button", { name: /1 个提交 · 1 个文件/ });
    expect(container.querySelector("details")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });
});
