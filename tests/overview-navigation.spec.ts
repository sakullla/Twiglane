import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "../src/lib/batch-sync";
import OverviewNavigation from "../src/lib/components/OverviewNavigation.svelte";
import type { Project } from "../src/lib/workspaces";

afterEach(cleanup);

function project(id: number, count = 1): Project {
  return {
    manifest: {
      schemaVersion: 1, workspaceId: "ws-" + id, name: "业务项目 " + id, revision: 1,
      repositories: Array.from({ length: count }, (_, n) => ({ id: String(n), name: "repo" + n, locations: [] })),
    },
    sourcePath: "/work/team-" + id + ".json", digest: null, favorites: [], bindings: {}, error: null,
  };
}

const favorites: ProjectLocation[] = [
  { key: "a", host: "本机", name: "demo", displayPath: "/work/alpha/demo", path: "/work/alpha/demo" },
  { key: "b", host: "本机", name: "demo", displayPath: "/work/beta/demo", path: "/work/beta/demo" },
  { key: "c", host: "SSH · dev", name: "demo", displayPath: "/work/alpha/demo", path: "ssh://dev/work/alpha/demo", projectHostId: "dev" },
  { key: "d", host: "未关联主机", name: "lib", displayPath: "/work/lib" },
];

const props = () => ({
  projects: [project(1, 60), project(2)], scope: "ws-1", openCount: 2, recentCount: 12, favorites,
  disabled: false, onOpen: vi.fn(), onScope: vi.fn(), onManage: vi.fn(),
});

const button = (name: RegExp | string) => screen.getByRole("button", { name });

describe("工作台多仓导航", () => {
  it("显示持久项目成员数，切换范围和管理项目不打开仓库", async () => {
    const callbacks = props();
    const { rerender, container } = render(OverviewNavigation, callbacks);
    expect(button(/业务项目 1 60 个仓库/).getAttribute("aria-current")).toBe("true");
    await fireEvent.click(button(/已打开 2/));
    await fireEvent.click(button(/最近访问 12/));
    await fireEvent.click(button(/我的收藏 4/));
    await fireEvent.click(button(/业务项目 2/));
    expect(callbacks.onScope.mock.calls).toEqual([["open"], ["recent"], ["favorites"], ["ws-2"]]);
    await rerender({ scope: "favorites" });
    expect(container.querySelectorAll("[aria-current]")).toHaveLength(1);
    expect(button(/我的收藏/).getAttribute("aria-current")).toBe("true");
    await fireEvent.click(button("管理项目"));
    expect(callbacks.onManage).toHaveBeenCalledOnce();
    expect(callbacks.onOpen).not.toHaveBeenCalled();
  });

  it("按名称和清单路径筛选长名单，键盘可定位与恢复，输入法确认不触发切换", async () => {
    const callbacks = props();
    render(OverviewNavigation, { ...callbacks, projects: Array.from({ length: 60 }, (_, i) => project(i + 1)) });
    const input = screen.getByRole("textbox", { name: "搜索项目" });
    await fireEvent.input(input, { target: { value: "业务 TEAM-60" } });
    expect(screen.queryByRole("button", { name: /业务项目 1 / })).toBeNull();
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.activeElement).toBe(button(/业务项目 60/));
    expect(callbacks.onScope).not.toHaveBeenCalled();
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(callbacks.onScope).toHaveBeenCalledWith("ws-60");
    await fireEvent.input(input, { target: { value: "未找到" } });
    expect(screen.getByRole("status").textContent).toContain("没有匹配的项目");
    await fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByRole("button", { name: /业务项目/ })).toHaveLength(60);
    await fireEvent.keyDown(button(/业务项目 60/), { key: "ArrowUp" });
    expect(document.activeElement).toBe(button(/业务项目 59/));
    await fireEvent.keyDown(button(/业务项目 59/), { key: "End" });
    expect(document.activeElement).toBe(button("管理项目"));
    expect(callbacks.onScope).toHaveBeenCalledOnce();
  });

  it("同名收藏显示差异目录和远端主机，打开时保留位置身份，未关联项不能打开", async () => {
    const callbacks = props();
    render(OverviewNavigation, callbacks);
    const alpha = button(/本机.*alpha/);
    const beta = button(/本机.*beta/);
    const remote = button(/SSH · dev/);
    expect(alpha.textContent).toContain("alpha");
    expect(beta.textContent).toContain("beta");
    expect(remote.textContent).toContain("SSH · dev");
    await fireEvent.click(remote);
    expect(callbacks.onOpen).toHaveBeenCalledWith(favorites[2]);
    expect(callbacks.onScope).not.toHaveBeenCalled();
    expect(button(/未关联主机/)).toHaveProperty("disabled", true);
  });

  it("禁用所有跳转与搜索，空项目和空收藏保留管理入口", async () => {
    const callbacks = props();
    const { rerender } = render(OverviewNavigation, { ...callbacks, disabled: true });
    for (const entry of screen.getAllByRole("button")) expect(entry).toHaveProperty("disabled", true);
    const input = screen.getByRole("textbox", { name: "搜索项目" });
    expect(input).toHaveProperty("disabled", true);
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(callbacks.onScope).not.toHaveBeenCalled();
    await rerender({ disabled: false, projects: [], favorites: [] });
    expect(screen.getByText("在项目中收藏常用仓库")).toBeTruthy();
    expect(screen.getByText("在管理项目中创建或关联项目")).toBeTruthy();
    await fireEvent.click(button("管理项目"));
    expect(callbacks.onManage).toHaveBeenCalledOnce();
  });
});
