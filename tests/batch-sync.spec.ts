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

  it("跨搜索词展示隐藏目标，可以逐个清除，取消不会执行", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const plan = session("one");
    mock.connect.mockResolvedValue(plan);
    render(ProjectOverview, { locations, nextId, currentPath: null, blockedReason: null, onWriting: noop });
    const first = screen.getByLabelText("选择 repo /one");
    await waitFor(() => expect(first).toHaveProperty("disabled", false));
    await fireEvent.click(first);
    const search = screen.getByLabelText("搜索仓库或分支");
    await fireEvent.input(search, { target: { value: "main /two" } });
    await fireEvent.click(screen.getByLabelText("选择 repo /two"));
    await click(/已选 2 个位置 · 1 个在筛选外/);
    await fireEvent.click(screen.getAllByRole("button", { name: "取消勾选" })[1]);
    await click(/预览批量拉取/);
    expect(await screen.findByText("筛选外")).toBeTruthy();
    expect(mock.connect).toHaveBeenCalledWith("/one", undefined);
    expect(mock.connect).toHaveBeenCalledTimes(1);
    await click(/取消/);
    expect(plan.apply).not.toHaveBeenCalled();
  });

  it("返回同范围恢复键盘勾选，目录失效后排除并提示", async () => {
    const memory = {};
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const props = { locations, memory, nextId, currentPath: null, blockedReason: null, onWriting: noop };
    const view = render(ProjectOverview, props);
    await fireEvent.input(screen.getByLabelText("搜索仓库或分支"), { target: { value: "repo /one" } });
    await waitFor(() => expect(screen.getByLabelText("选择 repo /one")).toHaveProperty("disabled", false));
    await fireEvent.keyDown(screen.getByRole("button", { name: /查看 repo 本机 \/one/ }), { key: " " });
    expect(screen.getByLabelText("选择 repo /one")).toHaveProperty("checked", true);
    view.unmount();
    mock.overview.mockResolvedValue({ items: [{ ...status("/one"), missing: true, status: "missing" }] });
    render(ProjectOverview, props);
    expect(screen.getByLabelText("搜索仓库或分支")).toHaveProperty("value", "repo /one");
    expect(await screen.findByText(/1 个位置失效/)).toBeTruthy();
    expect(screen.getByLabelText("选择 repo /one")).toHaveProperty("checked", false);
    expect(screen.getByRole("button", { name: /预览批量拉取/ })).toHaveProperty("disabled", true);
  });

  it("未核对的 SSH 不自动连接，未读位置不进入全选，本机刷新不覆盖过期记录", async () => {
    const remote = { ...locations[2], projectHostId: "remote", path: "ssh://host/repo" };
    mock.overview.mockResolvedValue({ items: [
      { ...status("/one"), remoteCheckStale: true, remoteCheckedAtMs: 10 },
      { ...status("/two"), status: "unknown", dirty: null },
    ] });
    render(ProjectOverview, { locations: [...locations.slice(0, 2), remote], nextId, currentPath: null,
      blockedReason: null, onWriting: noop });
    await screen.findByText("已过期");
    await fireEvent.click(screen.getByLabelText(/全选筛选内的 1 个可用位置/));
    expect(screen.getByLabelText("选择 repo /two")).toHaveProperty("checked", false);
    await click(/刷新本机/);
    expect(mock.overview).toHaveBeenLastCalledWith(["/one", "/two"], 1);
    expect(mock.connect).not.toHaveBeenCalled();
  });

  it("获取按工作树去重，临时核对时间到期后各位置回到待核对", async () => {
    const pair = locations.slice(0, 2);
    const items = pair.map((row) => ({ ...status(row.path!), remoteCheckedAtMs: 10, remoteCheckStale: true }));
    mock.overview.mockResolvedValue({ items });
    mock.connect.mockImplementation(async () => session("common"));
    render(ProjectOverview, { locations: pair, nextId, currentPath: null, blockedReason: null, onWriting: noop });
    const all = await screen.findByLabelText(/全选筛选内的 2 个可用位置/);
    await waitFor(() => expect(all).toHaveProperty("disabled", false));
    await fireEvent.click(all);
    await click(/预览批量获取/);
    await screen.findByText("2 个位置 · 1 项可执行 · 跳过 1");
    await click(/确认获取 1 项/);
    const back = await screen.findByRole("button", { name: "返回总览" });
    await waitFor(() => expect(back).toHaveProperty("disabled", false));
    await fireEvent.click(back);
    expect(screen.queryByText("已过期")).toBeNull();
    const now = Date.now() + 601000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await click(/刷新本机/);
      expect(await screen.findAllByText("已过期")).toHaveLength(2);
      await click(/待核对/);
      expect(screen.getAllByLabelText(/选择 repo/)).toHaveLength(2);
      mock.overview.mockResolvedValue({ items: items.map((item) => ({ ...item, remoteCheckedAtMs: now, remoteCheckStale: false })) });
      await click(/刷新本机/);
      await waitFor(() => expect(screen.queryAllByLabelText(/选择 repo/)).toHaveLength(0));
    } finally {
      clock.mockRestore();
    }
  });

  it("显式 SSH 快进后先解锁再回传本次目标状态，不混入同路径本机或其他工作树", async () => {
    const path = "ssh://host/one";
    const remote = { ...locations[0], name: "远端", host: "SSH · host", projectHostId: "host-id", path, key: path };
    const plan = session("remote");
    plan.overview.mockResolvedValueOnce({ items: [status(path)] })
      .mockResolvedValueOnce({ items: [status("/one"), status("ssh://host/other"), { ...status(path), behind: 0 }] });
    mock.connect.mockResolvedValue(plan);
    mock.overview.mockResolvedValue({ items: [status("/one")] });
    const writing = vi.fn();
    const end = vi.fn();
    render(ProjectOverview, { locations: [locations[0], remote], nextId, currentPath: null, blockedReason: null,
      onWriting: writing, onEnd: end });
    await click(/查看 远端/);
    const read = await screen.findByRole("button", { name: "连接并核对 SSH" });
    await waitFor(() => expect(read).toHaveProperty("disabled", false));
    await fireEvent.click(read);
    const box = screen.getByLabelText("选择 远端 /one");
    await waitFor(() => expect(box).toHaveProperty("disabled", false));
    await fireEvent.click(box);
    await click(/预览批量拉取/);
    await fireEvent.click(await screen.findByRole("button", { name: "确认快进 1 项" }));
    await waitFor(() => expect(end).toHaveBeenCalledWith([expect.objectContaining({ path, behind: 0 })]));
    expect(writing.mock.calls).toEqual([[true], [false]]);
    expect(writing.mock.invocationCallOrder[1]).toBeLessThan(end.mock.invocationCallOrder[0]);
    expect(mock.connect).toHaveBeenCalledTimes(3);
    expect(mock.overview).toHaveBeenCalledTimes(1);
  });

  it("全跳过时在确认前显示跳过数量且不可写入", async () => {
    mock.overview.mockResolvedValue({ items: [status("/one")] });
    mock.connect.mockResolvedValue(session("one", vi.fn(), "已分叉"));
    render(ProjectOverview, { locations: locations.slice(0, 1), nextId, currentPath: null, blockedReason: null, onWriting: noop });
    const all = await screen.findByLabelText(/全选筛选内的 1 个可用位置/);
    await waitFor(() => expect(all).toHaveProperty("disabled", false));
    await fireEvent.click(all);
    await click(/预览批量拉取/);
    await screen.findByText("1 个位置 · 0 项可执行 · 跳过 1");
    expect(screen.getByRole("button", { name: "确认快进 0 项" })).toHaveProperty("disabled", true);
  });

  it("按回车打开实际获得焦点的行，方向键浏览不会改变勾选", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const onOpenRepo = vi.fn();
    render(ProjectOverview, { locations, nextId, currentPath: null, blockedReason: null, onWriting: noop, onOpenRepo });
    await waitFor(() => expect(screen.getByLabelText("选择 repo /two")).toHaveProperty("disabled", false));
    const second = screen.getByRole("button", { name: /查看 repo 本机 \/two/ });
    second.focus();
    await fireEvent.keyDown(second, { key: "Enter" });
    expect(onOpenRepo).toHaveBeenCalledWith("/two", undefined);
    await fireEvent.keyDown(second, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /查看 repo 本机 \/three/ })));
    expect(screen.getByLabelText("选择 repo /three")).toHaveProperty("checked", false);
  });
});
