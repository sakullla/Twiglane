import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import type { ProjectLocation } from "../src/lib/batch-sync";
import type { WorktreeItem } from "../src/lib/types";
import OverviewInspector from "../src/lib/components/OverviewInspector.svelte";

const api = vi.hoisted(() => ({ projectBatchSession: vi.fn(), refreshStatus: vi.fn() }));
vi.mock("../src/lib/api", () => ({ api }));

function props(path = "/code/service") {
  const row: ProjectLocation = { path, key: path, host: "本机", displayPath: path, name: "service" };
  const status: WorktreeItem = {
    path, branch: "main", detached: null, linked: false, locked: false, recent: true, mainPath: null,
    upstream: "origin/main", ahead: 0, behind: 1, remoteCheckedAtMs: Date.now(), remoteCheckStale: false,
    dirty: false, changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0,
    checkedAtMs: Date.now(), liveRemoteChecked: true, status: "ready", missing: false, note: "",
  };
  return {
    row, status, nextId: vi.fn(() => 23), busy: false, current: false,
    onClose: vi.fn(), onOpen: vi.fn(), onRefresh: vi.fn(), onManage: vi.fn(), onFetch: vi.fn(), onFastForward: vi.fn(),
  };
}

function session(summary: string) {
  return {
    preview: vi.fn().mockResolvedValue({
      generation: 9, targetOid: "a".repeat(40), token: "preview", branch: "main", upstream: "origin/main",
      commits: [{ oid: "a".repeat(40), authorName: "Dev", summary }],
    }),
    close: vi.fn().mockResolvedValue(undefined),
    apply: vi.fn(),
  };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("仓库详情", () => {
  it("本机只读预览标明分支、上游、核对时效，操作交给总览重新预览", async () => {
    const target = props();
    const local = session("更新网关");
    api.projectBatchSession.mockResolvedValue(local);
    target.status.remoteCheckStale = true;
    render(OverviewInspector, target);
    await screen.findByText("更新网关");
    expect(screen.getByText("origin/main")).toBeTruthy();
    expect(screen.getByText(/已过期/)).toBeTruthy();
    expect(api.projectBatchSession).toHaveBeenCalledWith(target.row.path);
    expect(local.preview).toHaveBeenCalledWith(false, 23);
    expect(local.close).toHaveBeenCalledTimes(1);
    await click("预览获取");
    await click(/预览快进/);
    expect(target.onFetch).toHaveBeenCalledTimes(1);
    expect(target.onFastForward).toHaveBeenCalledTimes(1);
    expect(target.onOpen).not.toHaveBeenCalled();
    expect(local.apply).not.toHaveBeenCalled();
    await click("关闭详情");
    expect(target.onClose).toHaveBeenCalledTimes(1);
  });

  it("冲突文件按预览代次读取并排在普通改动之前，阻止快进", async () => {
    const target = props();
    const local = session("不显示待拉取提交");
    api.projectBatchSession.mockResolvedValue(local);
    api.refreshStatus.mockResolvedValue({
      generation: 9, branch: { name: "main" },
      files: [...Array.from({ length: 9 }, (_, index) => ({ path: index + ".ts", unstaged: "modified" })),
        { path: "conflict.ts", unmerged: true }],
    });
    target.status = { ...target.status, dirty: true, changed: 10, conflicted: 1, linked: true };
    render(OverviewInspector, target);
    await screen.findByText("conflict.ts");
    expect(screen.getByText(/附属工作树/)).toBeTruthy();
    expect(api.refreshStatus).toHaveBeenCalledWith(target.row.path, 9, 23);
    expect(screen.queryByText("8.ts")).toBeNull();
    expect(screen.queryByText(/预览快进/)).toBeNull();
    expect(screen.queryByText("不显示待拉取提交")).toBeNull();
    await click("打开仓库处理冲突");
    expect(target.onOpen).toHaveBeenCalledTimes(1);
  });

  it("切换同名仓库后旧文件响应只释放对应会话", async () => {
    const old = props("/old/service");
    old.status = { ...old.status, dirty: true, changed: 1 };
    const first = session("旧提交");
    api.projectBatchSession.mockResolvedValueOnce(first).mockResolvedValueOnce(session("新提交"));
    let settle!: (result: unknown) => void;
    api.refreshStatus.mockImplementation(() => new Promise(resolve => { settle = resolve; }));
    const view = render(OverviewInspector, old);
    await waitFor(() => expect(api.refreshStatus).toHaveBeenCalledTimes(1));
    await view.rerender(props("/new/service"));
    await screen.findByText("新提交");
    settle({ generation: 9, branch: { name: "main" }, files: [{ path: "old.ts" }] });
    await waitFor(() => expect(first.close).toHaveBeenCalledTimes(1));
    expect(screen.getByText("新提交")).toBeTruthy();
    expect(screen.queryByText("old.ts")).toBeNull();
    expect(screen.getByText("/new/service")).toBeTruthy();
  });

  it("错误和仓库版本变化局限在详情，可手动重新核对", async () => {
    const target = props();
    const local = session("不匹配");
    local.preview.mockRejectedValueOnce({ code: "index_lock", message: "索引忙" })
      .mockResolvedValueOnce({ branch: "other" });
    api.projectBatchSession.mockResolvedValue(local);
    const view = render(OverviewInspector, target);
    await screen.findByText("索引忙");
    await click("重新核对");
    expect(target.onRefresh).toHaveBeenCalledTimes(1);
    await view.rerender({ status: { ...target.status, checkedAtMs: Date.now() } });
    await screen.findByText(/仓库状态已变化/);
    expect(local.close).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/预览快进/)).toBeNull();
  });

  it("SSH 仅按用户指令核对，未关联主机与缺失目录只提供管理入口", async () => {
    const target = props("ssh://host/code/service");
    target.row = { ...target.row, host: "SSH · dev", projectHostId: "host", displayPath: "/code/service" };
    const view = render(OverviewInspector, { ...target, status: undefined });
    expect(screen.getByText("SSH · dev")).toBeTruthy();
    await click("连接并核对 SSH");
    expect(target.onRefresh).toHaveBeenCalledTimes(1);
    await view.rerender({ status: target.status });
    expect(screen.queryByText(/正在读取详情/)).toBeNull();
    await view.rerender({ row: { ...target.row, path: undefined } });
    await click("管理项目关联");
    const missing = props();
    await view.rerender({ row: missing.row, status: { ...missing.status, status: "missing", missing: true } });
    await click("重新定位目录");
    expect(target.onManage).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("打开仓库")).toBeNull();
    expect(api.projectBatchSession).not.toHaveBeenCalled();
    expect(api.refreshStatus).not.toHaveBeenCalled();
  });

  it("先切换位置后到达旧状态，不能展示旧分支或快进入口", () => {
    const target = props("/new/service");
    render(OverviewInspector, { ...target, status: props("/other/service").status });
    expect(screen.getByText("/new/service")).toBeTruthy();
    expect(screen.queryByText("origin/main")).toBeNull();
    expect(screen.queryByText(/预览快进/)).toBeNull();
    expect(api.projectBatchSession).not.toHaveBeenCalled();
  });

  it("分叉、无上游和忙碌状态不提供错误的快进入口", async () => {
    const target = props();
    const view = render(OverviewInspector, { ...target, status: { ...target.status, ahead: 1 } });
    expect(screen.getByText(/已分叉/)).toBeTruthy();
    expect(screen.queryByText(/预览快进/)).toBeNull();
    await view.rerender({ status: { ...target.status, upstream: null }, busy: true });
    expect(screen.getByText(/关联上游/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "预览获取" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "打开仓库" })).toHaveProperty("disabled", true);
    expect(api.projectBatchSession).not.toHaveBeenCalled();
  });
});
