import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { executeBatch, prepareBatch, projectLocations, type ProjectLocation } from "../src/lib/batch-sync";
import type { BatchSyncPreview, BatchSyncSession, WorktreeItem } from "../src/lib/types";
import { OverviewVerification, type OverviewMemory } from "../src/lib/overview";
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
    commits: [{ oid: "a".repeat(40), summary: "fix: example" }], files: [{ status: "modified", path: "file.md", originalPath: null }],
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

  it("支持 workbench 布局、显示菜单状态筛选、统一 .checkbox 与可折叠预览控件（无裸 select/details）", async () => {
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

    // 通过显示菜单筛选「有冲突」仓库。
    await fireEvent.click(screen.getByRole("button", { name: "显示选项" }));
    await fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "有冲突 1" }));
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
    expect(screen.queryByRole("button", { name: /预览批量/ }), "没有勾选就没有批量操作").toBeNull();
  });

  it.each(["刷新本机", "返回总览"])("%s后只有部分勾选失效时，批量栏播报减少的目标", async (route) => {
    const gone = { ...status("/two"), missing: true, status: "missing" };
    const memory: OverviewMemory = {};
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const props = { locations, memory, nextId, currentPath: null, blockedReason: null, onWriting: noop };
    const view = render(ProjectOverview, props);
    await waitFor(() => expect(screen.getByLabelText("选择 repo /one")).toHaveProperty("disabled", false));
    await fireEvent.click(screen.getByLabelText("选择 repo /one"));
    await fireEvent.click(screen.getByLabelText("选择 repo /two"));
    if (route === "刷新本机") {
      mock.overview.mockResolvedValue({ items: [status("/one"), gone, status("/three")] });
      await click(/刷新本机/);
    } else {
      // 离开期间清单已标记来源异常，由挂载时的剔除处理，不依赖随后的读取。
      view.unmount();
      render(ProjectOverview, { ...props, locations: locations.map((row) => row.path === "/two" ? { ...row, projectError: "来源失效" } : row) });
    }
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 个位置失效，已取消勾选"));
    expect(screen.getByRole("button", { name: "已选 1 个位置" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /预览批量获取/ })).toHaveProperty("disabled", false);
    // 用户重新确认勾选范围后，提示才收起。
    await fireEvent.click(screen.getByLabelText("选择 repo /three"));
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("失效提示与阻断原因、错误信息并存，读取进度结束后仍在", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const props = { locations, nextId, currentPath: null, blockedReason: null, onWriting: noop };
    const view = render(ProjectOverview, props);
    await waitFor(() => expect(screen.getByLabelText("选择 repo /one")).toHaveProperty("disabled", false));
    await fireEvent.click(screen.getByLabelText("选择 repo /one"));
    await fireEvent.click(screen.getByLabelText("选择 repo /two"));
    let finish!: (value: { items: WorktreeItem[] }) => void;
    mock.overview.mockReturnValue(new Promise((resolve) => finish = resolve));
    await click(/刷新本机/);
    expect(screen.getByRole("status").textContent).toMatch(/本机/);
    finish({ items: [status("/one"), { ...status("/two"), missing: true, status: "missing" }, status("/three")] });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 个位置失效，已取消勾选"));
    await view.rerender({ ...props, blockedReason: "写入忙" });
    expect(screen.getByRole("status").textContent).toBe("1 个位置失效，已取消勾选 · 写入忙");
    await view.rerender(props);
    // 取消预览会留下说明，不能盖住目标已减少的事实。
    let connect!: (value: BatchSyncSession) => void;
    mock.connect.mockReturnValue(new Promise((resolve) => connect = resolve));
    await click(/预览批量获取/);
    await click(/停止预览/);
    expect(screen.getByRole("status").textContent).toBe("正在结束当前读取…");
    connect(session("one"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 个位置失效，已取消勾选 · 已取消预览"));
  });

  it("未核对的 SSH 不自动连接，未读位置不进入全选，本机刷新不覆盖过期记录", async () => {
    const remote = { ...locations[2], projectHostId: "remote", path: "ssh://host/repo" };
    mock.overview.mockResolvedValue({ items: [
      { ...status("/one"), remoteCheckStale: true, remoteCheckedAtMs: 10 },
      { ...status("/two"), status: "unknown", dirty: null },
    ] });
    render(ProjectOverview, { locations: [...locations.slice(0, 2), remote], nextId, currentPath: null,
      blockedReason: null, onWriting: noop });
    const all = await screen.findByLabelText(/全选筛选内的 1 个可用位置/);
    await waitFor(() => expect(all).toHaveProperty("disabled", false));
    expect(screen.queryByText("远程核对已过期"), "未勾选时不提示").toBeNull();
    await fireEvent.click(all);
    expect(screen.getByText("远程核对已过期")).toBeTruthy();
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
    await fireEvent.click(screen.getByLabelText(/全选筛选内的 2 个可用位置/));
    expect(screen.queryByText("远程核对已过期")).toBeNull();
    const now = Date.now() + 601000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await click(/刷新本机/);
      expect(await screen.findAllByText("远程核对已过期")).toHaveLength(2);
      await click(/^显示选项/);
      await fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "待核对 2" }));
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

describe("总览连续浏览、批量范围和写入回执", () => {
  const defaults = { locations, nextId, currentPath: null, blockedReason: null, onWriting: noop };
  const box = (path: string) => screen.getByLabelText("选择 repo " + path) as HTMLInputElement;
  const inspect = (path: string) => screen.getByRole("button", { name: "查看 repo 本机 " + path });
  const loadReady = async () => waitFor(() => expect(box("/one").disabled).toBe(false));

  it("只滚动未选中仓库时恢复阅读位置，不把默认首行当作已选择的目标", async () => {
    const memory: OverviewMemory = {};
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const first = render(ProjectOverview, { ...defaults, memory });
    await loadReady();
    const rows = first.container.querySelector<HTMLElement>(".rows")!;
    rows.scrollTop = 54;
    await fireEvent.scroll(rows);
    first.unmount();
    expect(memory).toMatchObject({ focus: "", scroll: 54 });
    const next = render(ProjectOverview, { ...defaults, memory });
    await waitFor(() => expect(next.container.querySelector(".rows")?.scrollTop).toBe(54));
    expect(document.activeElement).toBe(screen.getByLabelText("搜索仓库或分支"));
  });

  it("等待本机状态期间用户已开始操作时不过期恢复焦点", async () => {
    const memory: OverviewMemory = { focus: locations[0].key, scroll: 55 };
    let finish!: () => void;
    mock.overview.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ items: locations.map((row) => status(row.path!)) });
    }));
    const view = render(ProjectOverview, { ...defaults, memory });
    const field = screen.getByLabelText("搜索仓库或分支");
    await fireEvent.pointerDown(field);
    field.focus();
    finish();
    await loadReady();
    expect(document.activeElement).toBe(field);
    expect(view.container.querySelector(".rows")?.scrollTop).toBe(0);
  });

  it("键盘翻页、首尾、Shift 连选跳过失效位置，输入法不触发打开，Esc 优先清查询", async () => {
    mock.overview.mockResolvedValue({ items: [status("/one"), { ...status("/two"), missing: true, status: "missing" }, status("/three")] });
    const open = vi.fn();
    render(ProjectOverview, { ...defaults, onOpenRepo: open });
    await loadReady();
    const search = screen.getByLabelText("搜索仓库或分支");
    await fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(document.activeElement).toBe(inspect("/three"));
    await fireEvent.keyDown(inspect("/three"), { key: "Home" });
    expect(document.activeElement).toBe(inspect("/one"));
    await fireEvent.keyDown(inspect("/one"), { key: " " });
    await fireEvent.keyDown(inspect("/one"), { key: "PageDown" });
    expect(document.activeElement).toBe(inspect("/two"));
    await fireEvent.keyDown(inspect("/two"), { key: "End" });
    await fireEvent.keyDown(inspect("/three"), { key: " ", shiftKey: true });
    expect([box("/one").checked, box("/two").checked, box("/three").checked]).toEqual([true, false, true]);
    await fireEvent.keyDown(inspect("/three"), { key: "/" });
    expect(document.activeElement).toBe(search);
    await fireEvent.input(search, { target: { value: "origin/main /one" } });
    await fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(open).not.toHaveBeenCalled();
    await fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveProperty("value", "");
    expect(document.activeElement).toBe(search);
  });

  it("全选快捷键只处理行内可用项，核对清单时一键移除筛选外位置", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    render(ProjectOverview, defaults);
    await loadReady();
    const search = screen.getByLabelText("搜索仓库或分支");
    await fireEvent.keyDown(search, { key: "a", ctrlKey: true });
    expect(box("/one").checked).toBe(false);
    await fireEvent.keyDown(inspect("/one"), { key: "a", ctrlKey: true });
    expect(box("/three").checked).toBe(true);
    await fireEvent.input(search, { target: { value: "/two" } });
    await click(/已选 3 个位置 · 2 个在筛选外/);
    await click(/移除筛选外/);
    expect(screen.getByRole("button", { name: "已选 1 个位置" })).toBeTruthy();
    await click(/关闭清单/);
    await fireEvent.keyDown(search, { key: "Escape" });
    expect(box("/one").checked).toBe(false);
    expect(box("/two").checked).toBe(true);
    expect(box("/three").checked).toBe(false);
  });

  it("取消尚未建好的预览，释放临时会话，不读后续目标也不写入", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    let finish!: (result: BatchSyncSession) => void;
    mock.connect.mockImplementationOnce(() => new Promise<BatchSyncSession>((resolve) => { finish = resolve; }));
    const planned = session("cancel");
    render(ProjectOverview, defaults);
    await loadReady();
    await fireEvent.click(screen.getByLabelText(/全选筛选内的 3/));
    await click(/预览批量获取/);
    await waitFor(() => expect(mock.connect).toHaveBeenCalledOnce());
    await click(/停止预览/);
    finish(planned);
    await screen.findByText("已取消预览");
    expect(planned.close).toHaveBeenCalledOnce();
    expect(planned.preview).not.toHaveBeenCalled();
    expect(planned.apply).not.toHaveBeenCalled();
    expect(mock.connect).toHaveBeenCalledOnce();
    expect(box("/one").checked).toBe(true);
  });

  it("同名仓库可在快进预览排除，清空时不可写入，只执行剩余位置且释放全部会话", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const one = session("one");
    const two = session("two");
    const three = session("three", vi.fn(), "分支已分叉");
    mock.connect.mockResolvedValueOnce(one).mockResolvedValueOnce(two).mockResolvedValueOnce(three);
    const writing = vi.fn();
    const done = vi.fn();
    render(ProjectOverview, { ...defaults, onWriting: writing, onEnd: done });
    await loadReady();
    await fireEvent.click(screen.getByLabelText(/全选筛选内的 3/));
    await click(/预览批量拉取/);
    const a = await screen.findByLabelText("本次快进 repo · 本机 /one");
    const b = screen.getByLabelText("本次快进 repo · 本机 /two");
    expect(screen.queryByLabelText(/本次快进.*three/)).toBeNull();
    await fireEvent.click(a);
    await fireEvent.click(b);
    const zero = screen.getByRole("button", { name: "确认快进 0 项" });
    expect(zero).toHaveProperty("disabled", true);
    await fireEvent.click(zero);
    expect(writing).not.toHaveBeenCalled();
    await fireEvent.click(b);
    expect(screen.getByText(/1 项可执行 · 跳过 1 · 排除 1/)).toBeTruthy();
    await click(/确认快进 1 项/);
    await waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(one.apply).not.toHaveBeenCalled();
    expect(two.apply).toHaveBeenCalledOnce();
    expect(three.apply).not.toHaveBeenCalled();
    for (const connection of [one, two, three]) expect(connection.close).toHaveBeenCalledOnce();
    expect(screen.getByText(/成功 1 · 失败 0 · 待核对 0 · 跳过 2/)).toBeTruthy();
    expect(screen.getByText(/本次未勾选/)).toBeTruthy();
    expect(screen.queryByText(/仅重试失败项/)).toBeNull();
  });

  it("取消快进预览还原原勾选，新预览不继承排除项，获取不拆分共享引用", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const sessions = Array.from({ length: 6 }, () => session("shared"));
    for (const connection of sessions) mock.connect.mockResolvedValueOnce(connection);
    render(ProjectOverview, defaults);
    await loadReady();
    await fireEvent.click(box("/one"));
    await fireEvent.click(box("/two"));
    await click(/预览批量拉取/);
    await fireEvent.click(await screen.findByLabelText(/本次快进.*one/));
    await click(/取消/);
    expect(box("/one").checked && box("/two").checked).toBe(true);
    await click(/预览批量拉取/);
    expect(await screen.findByLabelText(/本次快进.*one/)).toHaveProperty("checked", true);
    await click(/取消/);
    await click(/预览批量获取/);
    expect(await screen.findByRole("button", { name: "确认获取 1 项" })).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    await click(/取消/);
    for (const connection of sessions) {
      expect(connection.apply).not.toHaveBeenCalled();
      expect(connection.close).toHaveBeenCalledOnce();
    }
  });

  it("大预览分段显示中文状态和重命名路径，搜索覆盖未渲染页且不更改实际范围", async () => {
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const one = session("one");
    const plan = await one.preview();
    plan.files = Array.from({ length: 2000 }, (_, index) => ({
      status: index === 1999 ? "renamed" : "modified",
      path: "src/part-" + index + ".ts", originalPath: index === 1999 ? "src/legacy.ts" : null,
    }));
    plan.commits = Array.from({ length: 500 }, (_, index) => ({
      ...plan.commits[0], summary: "new part " + index, authorName: "Lin", oid: index.toString().padStart(40, "0"),
    }));
    mock.connect.mockResolvedValueOnce(one);
    render(ProjectOverview, defaults);
    await loadReady();
    await fireEvent.click(box("/one"));
    await click(/预览批量拉取/);
    const toggle = await screen.findByRole("button", { name: /500 个提交 · 2000 个文件/ });
    expect(screen.queryByText("src/part-0.ts")).toBeNull();
    await fireEvent.click(toggle);
    expect(screen.getAllByRole("listitem").length).toBeLessThan(100);
    await click(/受影响的文件下一页/);
    expect(screen.getByText("src/part-32.ts")).toBeTruthy();
    const query = screen.getByLabelText("筛选本仓提交与文件");
    await fireEvent.input(query, { target: { value: "legacy 重命名" } });
    expect(screen.getByText("src/legacy.ts → src/part-1999.ts")).toBeTruthy();
    expect(screen.getByText(/匹配 0 个提交、1 个文件/)).toBeTruthy();
    await fireEvent.input(query, { target: { value: "LIN 499" } });
    expect(screen.getByText("new part 499")).toBeTruthy();
    await fireEvent.keyDown(query, { key: "Escape", isComposing: true });
    expect(query).toHaveProperty("value", "LIN 499");
    await fireEvent.keyDown(query, { key: "Escape" });
    expect(screen.getByText("src/part-0.ts")).toBeTruthy();
    await fireEvent.keyDown(query, { key: "Escape" });
    expect(document.activeElement).toBe(toggle);
    await click(/确认快进 1 项/);
    await waitFor(() => expect(one.apply).toHaveBeenCalledWith(false, plan, 1));
    expect(plan.files).toHaveLength(2000);
  });

  it("临时会话释放失败不会丢掉写入回执或阻断其他项", async () => {
    const a = session("a");
    const b = session("b");
    a.close.mockRejectedValueOnce(new Error("临时连接已断开"));
    const items = await prepareBatch(locations.slice(0, 2), true,
      vi.fn().mockResolvedValueOnce(a).mockResolvedValueOnce(b), nextId, noop, () => false);
    await executeBatch(items, true, nextId, noop, () => null);
    expect(items.map((item) => item.state)).toEqual(["done", "done"]);
    expect(items.every((item) => !item.session)).toBe(true);
    expect(b.close).toHaveBeenCalledOnce();
  });

  it("结果不明时锁定所有共享获取位置，跨范围保持，须到单仓核对后手动恢复，不留执行令牌", async () => {
    const verification = new OverviewVerification();
    const memory: OverviewMemory = {};
    mock.overview.mockResolvedValue({ items: locations.map((row) => status(row.path!)) });
    const a = session("shared", vi.fn().mockRejectedValueOnce({ code: "write_pending", message: "无回执" }));
    const b = session("shared");
    const c = session("c");
    mock.connect.mockResolvedValueOnce(a).mockResolvedValueOnce(b).mockResolvedValueOnce(c);
    const view = render(ProjectOverview, { ...defaults, verification, memory });
    await loadReady();
    await fireEvent.click(screen.getByLabelText(/全选筛选内的 3/));
    await click(/预览批量获取/);
    await fireEvent.click(await screen.findByRole("button", { name: "确认获取 2 项" }));
    await screen.findByText(/成功 1 · 失败 0 · 待核对 1 · 跳过 1/);
    await click(/只看未完成/);
    expect(screen.queryByText("/three")).toBeNull();
    expect(screen.queryByText(/仅重试失败项/)).toBeNull();
    await click(/返回总览/);
    expect(box("/one").disabled).toBe(true);
    expect(box("/two").disabled).toBe(true);
    expect(box("/three").disabled).toBe(false);
    view.unmount();
    expect(memory.result?.items.map((item) => item.state)).toEqual(["uncertain", "skipped", "done"]);
    expect(JSON.stringify(memory)).not.toMatch(/token|session|generation|commonId/);
    const alternative = locations.map((row) => ({ ...row, key: "project:" + row.key }));
    render(ProjectOverview, { ...defaults, locations: alternative, verification });
    await waitFor(() => expect(box("/three").disabled).toBe(false));
    expect(box("/one").disabled).toBe(true);
    await fireEvent.click(inspect("/one"));
    expect(screen.queryByRole("button", { name: /已在单仓核对/ })).toBeNull();
    verification.visit("/one");
    await fireEvent.click(await screen.findByRole("button", { name: /已在单仓核对/ }));
    await loadReady();
    expect(box("/one").checked).toBe(false);
    expect(box("/two").disabled).toBe(true);
  });
});
