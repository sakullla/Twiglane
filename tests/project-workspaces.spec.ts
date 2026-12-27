import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckoutContexts } from "../src/lib/checkout-context";
import { addCandidates, checkoutKey, projectMemberForCheckout, projectRepos, type Project, type Projects, type WorkspaceManifest } from "../src/lib/workspaces";
import { buildWorktreeGroups } from "../src/lib/recent";
import { remoteRepositoryKey } from "../src/lib/remote-worktree";
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  preview: vi.fn(),
  attach: vi.fn(),
  favorite: vi.fn(),
  discover: vi.fn(),
  candidates: vi.fn(),
  remove: vi.fn(),
  openInCliora: vi.fn(),
  repoHeads: vi.fn(),
  worktreeOverview: vi.fn(),
  remoteProjectCandidates: vi.fn(),
}));
vi.mock("../src/lib/api", () => ({
  api: {
    workspaceCreate: mocks.create,
    workspaceUpdate: mocks.update,
    workspacePreview: mocks.preview,
    workspaceAttach: mocks.attach,
    workspaceFavorite: mocks.favorite,
    workspaceDiscover: mocks.discover,
    workspaceCandidates: mocks.candidates,
    workspaceDelete: mocks.remove,
    workspaceOpenInCliora: mocks.openInCliora,
    repoHeads: mocks.repoHeads,
    worktreeOverview: mocks.worktreeOverview,
    remoteProjectCandidates: mocks.remoteProjectCandidates,
  },
  pickFile: vi.fn(async () => "/work/project.dev-workspace.json"), pickDirectories: vi.fn(async () => ["/work/new-repo"]), pickDirectory: vi.fn(async () => "/work"), saveWorkspaceFile: vi.fn(async () => "/work/new.dev-workspace.json"),
}));
import ProjectManager from "../src/lib/components/ProjectManager.svelte";
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const host = "11111111-1111-4111-8111-111111111111";
function project(count = 60): Project {
  return { manifest: { schemaVersion: 1, workspaceId: "22222222-2222-4222-8222-222222222222", name: "业务项目", revision: 3,
    repositories: Array.from({ length: count }, (_, i) => ({ id: `repo-${i}`, name: i < 2 ? "demo" : `service-${i}`, locations: [{ hostId: host, path: `/work/team-${i}/demo` }] })),
  }, sourcePath: null, digest: null, error: null, favorites: ["repo-59"], bindings: {} };
}

describe("项目与 checkout 的身份和持久成员", () => {
  it("60 个项目成员不依赖 recent30，收藏置前，状态未读保持 unknown，同名路径可分辨", () => {
    const p = project();
    const repos = projectRepos(p, host, []);
    expect(repos).toHaveLength(60);
    expect(repos[0].path).toBe("/work/team-59/demo");
    const groups = buildWorktreeGroups(repos, new Map(), new Map(), null);
    expect(groups.flatMap((g) => g.rows)).toHaveLength(60);
    expect(groups.every((g) => g.rows.every((r) => r.state === "unknown" && r.dirty === null && r.checkedAtMs === null))).toBe(true);
    expect(repos.filter((r) => r.name === "demo").map((r) => r.path)).toEqual(["/work/team-0/demo", "/work/team-1/demo"]);
  });
  it("选择项目后按当前仓库 → 收藏 → 最近打开 → 名称排序，而不是名单导入顺序", () => {
    const p = project(6);
    p.manifest.repositories.reverse();
    const recent = [
      { name: "service-3", path: "/work/team-3/demo", openedAtMs: 30 },
      { name: "service-4", path: "/work/team-4/demo", openedAtMs: 40 },
    ];
    p.favorites = ["repo-5"];
    const order = projectRepos(p, host, recent, "/work/team-2/demo").map((repo) => repo.path);
    expect(order).toEqual(["/work/team-2/demo", "/work/team-5/demo", "/work/team-4/demo", "/work/team-3/demo", "/work/team-1/demo", "/work/team-0/demo"]);
  });
  it("外机位置不成为本机 Git 目标，独立 recent 仍可打开", () => {
    const p = project(1); p.manifest.repositories[0].locations[0].hostId = "foreign";
    expect(projectRepos(p, host, [])).toEqual([]);
    const recent = [{ name: "alone", path: "/other/alone", openedAtMs: 1 }];
    expect(projectRepos(null, host, recent)).toBe(recent);
  });
  it("已核验的 SSH 位置和同路径本机位置独立排序与打开", () => {
    const p = project(1);
    const path = p.manifest.repositories[0].locations[0].path;
    p.manifest.repositories[0].locations.push({ hostId: "ssh-user-a", path }, { hostId: "ssh-user-b", path });
    const remoteHosts = [{ workspaceHostId: "ssh-user-a", targetId: "host-a", host: "A" }];
    const key = remoteRepositoryKey("host-a", path);
    const recent = [{ name: "demo", path: key, openedAtMs: 10 }];
    expect(projectRepos(p, host, recent, key, remoteHosts)).toEqual([
      { name: "demo", path: key, openedAtMs: 10, host: "A", remotePath: path, projectHostId: "ssh-user-a" },
      { name: "demo", path, openedAtMs: 0 },
    ]);
    expect(projectMemberForCheckout(p, "ssh-user-b", path, [])?.id).toBe("repo-0");
  });
  it("批量纳入去重并把附属 worktree 合入同一个稳定仓库；子模块 common 不同独立保留", () => {
    const manifest = { ...project(0).manifest };
    const candidate = (path: string, commonDirectory: string) => ({ path, name: "demo", commonDirectory, repositoryId: null, error: null });
    const added = addCandidates(manifest, [candidate("/a", "/git/a"), candidate("/a", "/git/a"), candidate("/wt/a", "/git/a"), candidate("/a/submodule", "/git/module")], host);
    expect(added.repositories).toHaveLength(2);
    expect(added.repositories[0].locations.map((l) => l.path)).toEqual(["/a", "/wt/a"]);
    expect(manifest.repositories).toEqual([]);
  });
  it("POSIX 大小写不同路径不合并，Windows 别名归同 checkout，A→B→A 恢复各自导航", () => {
    expect(checkoutKey("/work/Repo")).not.toBe(checkoutKey("/work/repo"));
    expect(checkoutKey("C:\\Work\\Demo\\")).toBe(checkoutKey("c:/work/demo"));
    const contexts = new CheckoutContexts<{ view: string; file: string; draft: string }>();
    contexts.save("/a", { view: "history", file: "old.ts", draft: "A draft" });
    contexts.save("/b", { view: "files", file: "new.ts", draft: "B draft" });
    expect(contexts.restore("/a")).toEqual({ view: "history", file: "old.ts", draft: "A draft" });
    expect(contexts.restore("/b")?.draft).toBe("B draft");
  });
});

describe("项目管理实际交互", () => {
  function mount(p = project()) {
    const data: Projects = { hostId: host, projects: [p] };
    const onData = vi.fn();
    render(ProjectManager, { data, selectedId: p.manifest.workspaceId, nextId: () => 1, onData, onSelect: vi.fn(), onClose: vi.fn() });
    return { p, data, onData };
  }
  it("从项目进入总览，按冲突筛选同名仓库，显式打开并在返回后恢复焦点", async () => {
    const p = project(3);
    const onOpenRepo = vi.fn();
    mocks.repoHeads.mockResolvedValueOnce([]);
    mocks.worktreeOverview.mockImplementationOnce(async (paths: string[]) => ({
      items: paths.map((path, i) => i === 2 ? { path, status: "missing", missing: true, note: "位置不存在" } : {
        path, status: "ready", branch: i ? "test" : "main", dirty: !!i, conflicted: i, changed: i,
        upstream: "origin/main", ahead: i, behind: 2, linked: !!i,
      }),
    }));
    render(ProjectManager, { data: { hostId: host, projects: [p] }, selectedId: p.manifest.workspaceId,
      nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn(), onOpenRepo });
    await fireEvent.click(screen.getByRole("button", { name: "总览与同步" }));
    const search = await screen.findByLabelText("搜索仓库或分支");
    await waitFor(() => expect(document.activeElement).toBe(search));
    expect(await screen.findByText("位置不存在")).toBeTruthy();
    expect(screen.getByLabelText("选择 service-2 /work/team-2/demo")).toHaveProperty("disabled", true);
    await fireEvent.click(screen.getByRole("button", { name: "显示选项" }));
    await fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /^有冲突/ }));
    expect(screen.queryByText("/work/team-0/demo")).toBeNull();
    expect(screen.getByText("/work/team-1/demo")).toBeTruthy();
    expect(screen.getByText(/↑1 ↓2/)).toBeTruthy();
    expect(onOpenRepo).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: /^打开 .*\/work\/team-1\/demo$/ }));
    expect(onOpenRepo).toHaveBeenCalledWith("/work/team-1/demo", undefined);
    await fireEvent.click(screen.getByRole("button", { name: "项目成员" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "总览与同步" })));
  });
  it("总览修复被成员搜索隐藏的位置，清空筛选后将焦点交给该行", async () => {
    const p = project(3);
    mocks.repoHeads.mockImplementation(async (paths: string[]) => paths.map((path) => ({
      path, mainPath: null, branch: null, detached: null, missing: path.includes("team-2"), worktree: false,
    })));
    mocks.worktreeOverview.mockImplementationOnce(async (paths: string[]) => ({
      items: paths.map((path) => ({ path, status: "missing", missing: true, note: "位置不存在" })),
    }));
    render(ProjectManager, { data: { hostId: host, projects: [p] }, selectedId: p.manifest.workspaceId,
      nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn(), onOpenRepo: vi.fn() });
    const repair = () => document.querySelector('[data-repository-id="repo-2"] .project-member-repair');
    await waitFor(() => expect(repair()?.textContent).toContain("重新关联"));
    await fireEvent.input(screen.getByLabelText("搜索项目仓库"), { target: { value: "team-0" } });
    expect(repair()).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "总览与同步" }));
    await fireEvent.click(await screen.findByRole("button", { name: /查看 service-2/ }));
    await fireEvent.click(await screen.findByRole("button", { name: "重新定位目录" }));
    await waitFor(() => expect(document.activeElement).toBe(repair()));
    expect(document.activeElement?.closest("[data-repository-id]")?.getAttribute("data-repository-id")).toBe("repo-2");
  });

  it("清单重读（例如窗口重新获得焦点）时分支标签保持显示，新结果到了再替换，不会消失再出现", async () => {
    const p = project(2);
    const heads = (branch: string) => async (paths: string[]) => paths.map((path) => ({
      path, mainPath: null, branch, detached: null, missing: false, worktree: false,
    }));
    mocks.repoHeads.mockImplementation(heads("develop"));
    const props = { data: { hostId: host, projects: [p] }, selectedId: p.manifest.workspaceId, nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn() };
    const view = render(ProjectManager, props);
    await waitFor(() => expect(document.querySelectorAll(".pm-branch")).toHaveLength(2));
    let release!: () => void;
    mocks.repoHeads.mockImplementation((paths: string[]) => new Promise((resolve) => {
      release = () => resolve(heads("release")(paths));
    }));
    // 同一份成员，新的对象：只是重读了清单。
    await view.rerender({ ...props, data: { hostId: host, projects: [{ ...p, manifest: { ...p.manifest } }] } });
    await waitFor(() => expect(mocks.repoHeads).toHaveBeenCalledTimes(2));
    expect([...document.querySelectorAll(".pm-branch")].map((chip) => chip.textContent?.trim())).toEqual(["develop", "develop"]);
    release();
    await waitFor(() => expect([...document.querySelectorAll(".pm-branch")].map((chip) => chip.textContent?.trim())).toEqual(["release", "release"]));
  });

  it("Windows 扩展长度前缀只在显示时去掉", async () => {
    const p = project(1);
    p.manifest.repositories[0].locations = [{ hostId: host, path: "\\\\?\\E:\\Project\\demo" }];
    mocks.repoHeads.mockResolvedValue([]);
    render(ProjectManager, { data: { hostId: host, projects: [p] }, selectedId: p.manifest.workspaceId, nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn() });
    expect(document.querySelector(".project-member .project-path bdi")?.textContent).toBe("E:\\Project\\demo");
  });

  it("将当前 SSH 路径与已核验主机写入项目，并用主机绑定重开成员", async () => {
    const p = project(0);
    const remoteHost = { workspaceHostId: "33333333-3333-4333-8333-333333333333", targetId: "native:target-a", host: "SSH A" };
    const path = "/work/远端 仓库";
    const key = remoteRepositoryKey(remoteHost.targetId, path);
    const data = { hostId: host, projects: [p] };
    const props = {
      data, selectedId: p.manifest.workspaceId, currentCheckout: { hostId: remoteHost.workspaceHostId, path, key, name: "remote repo" },
      remoteProjectHosts: [remoteHost], nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn(), onOpenRepo: vi.fn(),
    };
    mocks.update.mockResolvedValue(data);
    const view = render(ProjectManager, props);
    await fireEvent.click(screen.getByRole("button", { name: "纳入当前 SSH 仓库" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const [manifest] = mocks.update.mock.calls[0] as [WorkspaceManifest, number];
    expect(manifest.repositories[0].locations).toEqual([{ hostId: remoteHost.workspaceHostId, path }]);
    await view.rerender({ ...props, currentCheckout: null, data: { hostId: host, projects: [{ ...p, manifest }] } });
    await fireEvent.click(await screen.findByRole("button", { name: "打开 remote repo" }));
    expect(props.onOpenRepo).toHaveBeenCalledWith(key, remoteHost.workspaceHostId);
    expect(mocks.repoHeads).not.toHaveBeenCalled();
  });
  it("从当前 SSH 主机扫描项目候选并确认选择", async () => {
    const p = project(0);
    const sshHost = "44444444-4444-4444-8444-444444444444";
    const key = remoteRepositoryKey("host-a", "/work/current");
    const data = { hostId: host, projects: [p] };
    mocks.remoteProjectCandidates.mockResolvedValue({ candidates: [
      { name: "demo", path: "/work/repos/demo", repositoryId: null, commonDirectory: "/work/repos/demo/.git", error: null },
    ], cancelled: false, partial: false });
    mocks.update.mockResolvedValue(data);
    render(ProjectManager, {
      data, selectedId: p.manifest.workspaceId, currentCheckout: { hostId: sshHost, key, path: "/work/current", name: "current" },
      nextId: () => 12, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn(),
    });
    await fireEvent.click(screen.getByRole("button", { name: "添加 SSH 位置…" }));
    await fireEvent.input(screen.getByLabelText("远端绝对路径"), { target: { value: "/work/repos" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "从此 SSH 目录发现仓库" }));
    await fireEvent.click(screen.getByRole("button", { name: "发现远端仓库" }));
    await waitFor(() => expect(mocks.remoteProjectCandidates).toHaveBeenCalledWith(key, { root: "/work/repos" }, 12));
    expect(mocks.update).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole("button", { name: "确认纳入 1 个位置" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const [manifest] = mocks.update.mock.calls[0] as [WorkspaceManifest, number];
    expect(manifest.repositories[0].locations).toEqual([{ hostId: sshHost, path: "/work/repos/demo" }]);
    expect(mocks.discover).not.toHaveBeenCalled();
  });
  it("搜索完整路径、收藏与移除关联只提交目标项目成员", async () => {
    const { p, data } = mount();
    mocks.favorite.mockResolvedValue(data); mocks.update.mockResolvedValue(data);
    await fireEvent.input(screen.getByRole("textbox", { name: "搜索项目仓库" }), { target: { value: "team-48" } });
    expect(screen.queryByText("service-47")).toBeNull();
    expect(screen.getByText("service-48")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "收藏 service-48" }));
    await waitFor(() => expect(mocks.favorite).toHaveBeenCalledWith(p.manifest.workspaceId, "repo-48", true));
    await waitFor(() => expect(screen.getByRole("button", { name: "移除项目关联" }).hasAttribute("disabled")).toBe(false));
    const button = screen.getByRole("button", { name: "移除项目关联" });
    await fireEvent.click(button);
    const prompt = await screen.findByRole("dialog", { name: "从项目移除仓库" });
    expect(prompt.textContent).toContain("service-48");
    expect(prompt.textContent).toContain("/work/team-48/demo");
    expect(document.activeElement).toBe(within(prompt).getByRole("button", { name: "取消" }));
    await fireEvent.keyDown(prompt, { key: "Escape" });
    expect(mocks.update).not.toHaveBeenCalled();
    await fireEvent.click(button);
    await fireEvent.click(await screen.findByRole("button", { name: "移除关联" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    const [manifest, expected] = mocks.update.mock.calls[0] as [WorkspaceManifest, number];
    expect(expected).toBe(3); expect(manifest.repositories).toHaveLength(59);
    expect(manifest.repositories.some((r) => r.id === "repo-48")).toBe(false);
    expect(p.manifest.repositories).toHaveLength(60);
  });
  it("同一仓库的多个工作树必须先选择要替换的位置，保留其余工作树和其他主机", async () => {
    const p = project(1);
    const locations = p.manifest.repositories[0].locations;
    locations.push({ hostId: host, path: "/work/linked" }, { hostId: "another", path: "/work/linked" });
    const { data } = mount(p);
    mocks.update.mockResolvedValue(data);
    mocks.candidates.mockResolvedValue([{ path: "/work/new", name: "new", commonDirectory: "/work/new/.git", repositoryId: null, error: null }]);
    await fireEvent.click(screen.getByRole("button", { name: "重新关联目录" }));
    const submit = await screen.findByRole("button", { name: "确认重新关联" });
    expect(submit.hasAttribute("disabled")).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "选择原位置" }));
    await fireEvent.click(await screen.findByRole("option", { name: /work\/linked/ }));
    expect(submit.hasAttribute("disabled")).toBe(false);
    await fireEvent.click(submit);
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const [manifest] = mocks.update.mock.calls[0] as [WorkspaceManifest, number];
    expect(manifest.repositories[0].locations).toEqual([locations[0], { hostId: host, path: "/work/new" }, locations[2]]);
    expect(locations[1].path).toBe("/work/linked");
  });

  it("重新关联时已选目录被筛掉，直接说明并禁止确认", async () => {
    mount(project(1));
    mocks.candidates.mockResolvedValue(["/work/new", "/work/other"].map((path) => ({
      path, name: path.split("/").at(-1), commonDirectory: `${path}/.git`, repositoryId: null, error: null,
    })));
    await fireEvent.click(screen.getByRole("button", { name: "重新关联目录" }));
    const panel = within(await screen.findByRole("region", { name: "候选仓库" }));
    const choices = document.querySelectorAll<HTMLInputElement>('.candidate-panel input:is([type="radio"], [type="checkbox"])');
    if (![...choices].some((item) => item.checked)) await fireEvent.click(choices[0]);
    expect(panel.queryByText(/已选目录在筛选外/)).toBeNull();
    await fireEvent.input(panel.getByRole("textbox", { name: "搜索候选仓库" }), { target: { value: "没有匹配" } });
    expect(panel.getByText(/已选目录在筛选外/)).toBeTruthy();
    expect(panel.getByRole("button", { name: "确认重新关联" }).hasAttribute("disabled")).toBe(true);
  });

  it("候选按主机路径去重，搜索保留选择，明确清理筛选外后仅纳入可见项", async () => {
    const { data } = mount(project(1));
    mocks.update.mockResolvedValue(data);
    const candidates = ["/work/team-0/demo", "C:/WORK/one", "c:/work/one/", "/work/two"].map((path) => ({
      path, name: path.split("/").at(-1), commonDirectory: null, repositoryId: null, error: null,
    }));
    mocks.discover.mockResolvedValue({ candidates, partial: false, cancelled: false });
    await fireEvent.click(screen.getByRole("button", { name: "从目录发现" }));
    const panel = within(await screen.findByRole("region", { name: "候选仓库" }));
    expect(panel.getAllByRole("checkbox")).toHaveLength(3);
    expect(panel.getByText(/此位置已在项目中/)).toBeTruthy();
    expect(panel.getByRole("button", { name: "确认纳入 2 个位置" })).toBeTruthy();
    const search = panel.getByRole("textbox", { name: "搜索候选仓库" });
    await fireEvent.input(search, { target: { value: "two" } });
    expect(panel.getByText(/还会纳入筛选外的 1 个位置/)).toBeTruthy();
    await fireEvent.click(panel.getByRole("button", { name: "仅保留当前结果" }));
    await fireEvent.click(panel.getByRole("button", { name: "确认纳入 1 个位置" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const [manifest] = mocks.update.mock.calls[0] as [WorkspaceManifest, number];
    expect(manifest.repositories.map((item) => item.name)).toEqual(["demo", "two"]);
  });

  it("清单在确认前变化时禁止使用旧候选和移除目标，不发送写入", async () => {
    const p = project(1);
    const data = { hostId: host, projects: [p] };
    const view = render(ProjectManager, {
      data, selectedId: p.manifest.workspaceId, nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn(),
    });
    mocks.discover.mockResolvedValue({ candidates: [
      { name: "new", path: "/work/new", commonDirectory: null, repositoryId: null, error: null },
    ], cancelled: false, partial: false });
    await fireEvent.click(screen.getByRole("button", { name: "从目录发现" }));
    const apply = await screen.findByRole("button", { name: "确认纳入 1 个位置" });
    const next = { ...p, manifest: { ...p.manifest, revision: 4 } };
    await view.rerender({ data: { ...data, projects: [next] } });
    expect(apply.hasAttribute("disabled")).toBe(true);
    await fireEvent.click(apply);
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await fireEvent.click(screen.getByRole("button", { name: "移除项目关联" }));
    const remove = await screen.findByRole("button", { name: "移除关联" });
    await view.rerender({ data: { ...data, projects: [{ ...next, digest: "changed" }] } });
    expect(remove.getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(remove);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("方向键从搜索进入成员列表，翻页和首尾定位保持焦点，组字不触发", async () => {
    mount(project(10));
    const search = screen.getByRole("textbox", { name: "搜索项目仓库" });
    search.focus();
    const id = () => document.activeElement?.closest("[data-repository-id]")?.getAttribute("data-repository-id");
    await fireEvent.keyDown(search, { key: "ArrowDown", isComposing: true });
    expect(document.activeElement).toBe(search);
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(id()).toBe("repo-0");
    await fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(id()).toBe("repo-9");
    await fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
    expect(id()).toBe("repo-8");
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(search);
  });

  it("同 ID 不同内容先完整预览并明确勾选接收；取消没有写入", async () => {
    const { p } = mount();
    mocks.preview.mockResolvedValue({ manifest: p.manifest, path: "/work/project.dev-workspace.json", digest: "observed", conflict: true, sourceRepositoryId: null, attached: false });
    await fireEvent.click(screen.getByRole("button", { name: "打开项目清单" }));
    const preview = await screen.findByRole("region", { name: "项目清单预览" });
    expect(within(preview).getByText("/work/team-59/demo", { exact: false })).toBeTruthy();
    expect(within(preview).getByRole("button", { name: "关联此项目清单" }).hasAttribute("disabled")).toBe(true);
    await fireEvent.click(within(preview).getByRole("button", { name: "取消预览" }));
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("两千个发现结果只挂载当前页，搜索覆盖末页，批量纳入保留跨页选择", async () => {
    const { data } = mount(project(0));
    const found = Array.from({ length: 2000 }, (_, index) => ({
      name: `service-${index}`, path: `/scale/${index}`, commonDirectory: `/git/${index}`, repositoryId: null, error: null,
    }));
    mocks.discover.mockResolvedValue({ candidates: found, partial: false, cancelled: false });
    mocks.update.mockResolvedValue(data);
    await fireEvent.click(screen.getByRole("button", { name: "从目录发现" }));
    const region = within(await screen.findByRole("region", { name: "候选仓库" }));
    expect(region.getAllByRole("checkbox")).toHaveLength(100);
    await fireEvent.click(region.getByRole("button", { name: "下一页" }));
    await fireEvent.click(region.getByRole("checkbox", { name: "service-100 /scale/100" }));
    const search = region.getByRole("textbox", { name: "搜索候选仓库" });
    await fireEvent.input(search, { target: { value: "no-match" } });
    expect(region.getByText(/没有匹配的候选/)).toBeTruthy();
    await fireEvent.input(search, { target: { value: "service-1999 /scale/1999" } });
    expect(region.getAllByRole("checkbox")).toHaveLength(1);
    await fireEvent.click(region.getByRole("button", { name: "确认纳入 1999 个位置" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    const repos = mocks.update.mock.calls[0][0].repositories as WorkspaceManifest["repositories"];
    expect(repos).toHaveLength(1999);
    expect(repos.some((repo) => repo.name === "service-100")).toBe(false);
    expect(repos.at(-1)?.name).toBe("service-1999");
  });
  it("发现结果先选择再纳入，失败候选不写入；保留现有名单", async () => {
    const { p, data } = mount(project(1)); mocks.update.mockResolvedValue(data);
    mocks.discover.mockResolvedValue({ partial: true, cancelled: false, candidates: [
      { path: "/work/new", name: "new", commonDirectory: "/work/new/.git", repositoryId: null, error: null },
      { path: "/work/unreadable", name: "unreadable", commonDirectory: null, repositoryId: null, error: "无法读取" },
    ] });
    await fireEvent.click(screen.getByRole("button", { name: "从目录发现" }));
    expect(await screen.findByText(/发现未完成全部目录/)).toBeTruthy();
    expect(mocks.update).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "确认纳入 1 个位置" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    expect(mocks.update.mock.calls[0][0].repositories).toHaveLength(2);
    expect(mocks.update.mock.calls[0][0].repositories[0]).toEqual(p.manifest.repositories[0]);
  });
});

it("主检出与附属 worktree 复用项目仓库身份，子模块不按父目录误归属", () => {
  const p = project(1);
  const main = p.manifest.repositories[0].locations[0].path;
  const heads = [
    { path: main, mainPath: null, branch: "main", detached: null, missing: false, worktree: false },
    { path: "/other/linked", mainPath: main, branch: "feature", detached: null, missing: false, worktree: true },
    { path: `${main}/module`, mainPath: null, branch: "main", detached: null, missing: false, worktree: false },
  ];
  expect(projectMemberForCheckout(p, host, "/other/linked", heads)?.id).toBe(p.manifest.repositories[0].id);
  expect(projectMemberForCheckout(p, host, `${main}/module`, heads)).toBeNull();
  expect(projectMemberForCheckout(p, "foreign", "/other/linked", heads)).toBeNull();
});


describe("返修：POSIX 字面路径身份", () => {
  const literal = String.raw`/tmp/team\service`;
  const nested = "/tmp/team/service";
  it("helper 保留 POSIX 反斜杠与大小写，仅 Windows 语法做 Windows 规范化", () => {
    expect(checkoutKey(literal)).toBe(literal);
    expect(checkoutKey(literal)).not.toBe(checkoutKey(nested));
    expect(checkoutKey("/tmp/Team")).not.toBe(checkoutKey("/tmp/team"));
    expect(checkoutKey(String.raw`C:\Work\Demo`)).toBe(checkoutKey("c:/work/demo"));
    expect(checkoutKey(String.raw`\\Server\Share\Repo`)).toBe(checkoutKey("//server/share/repo"));
    expect(checkoutKey(String.raw`\\?\C:\Work\Demo`)).toBe(checkoutKey("c:/work/demo"));
    expect(checkoutKey(String.raw`\\?\UNC\Server\Share\Repo`)).toBe(checkoutKey("//server/share/repo"));
    expect(checkoutKey("/")).toBe("/");
  });
  it("checkout 缓存不把字面反斜杠目录的草稿传给嵌套目录", () => {
    const contexts = new CheckoutContexts<{ draft: string }>();
    contexts.save(literal, { draft: "literal-only" });
    expect(contexts.restore(nested)).toBeUndefined();
    contexts.save(nested, { draft: "nested-only" });
    expect(contexts.restore(literal)?.draft).toBe("literal-only");
  });
  it("候选去重与项目归属区分两个合法 POSIX 工作目录", () => {
    const candidate = (path: string) => ({ path, name: "service", commonDirectory: `${path}/.git`, repositoryId: null, error: null });
    const result = addCandidates(project(0).manifest, [candidate(literal), candidate(nested)], host);
    expect(result.repositories).toHaveLength(2);
    const p = { ...project(0), manifest: { ...result, repositories: [result.repositories[0]] } };
    expect(projectMemberForCheckout(p, host, nested, [])).toBeNull();
  });
});

describe("项目管理生命周期、筛选、打开与深链预览一次性消费", () => {
  it("成员按收藏置前，识别缺失目录并提供筛选胶囊、多词搜索、直接打开与在 Cliora 打开", async () => {
    const p: Project = {
      manifest: {
        schemaVersion: 1,
        workspaceId: "22222222-2222-4222-8222-222222222222",
        name: "共享平台",
        revision: 2,
        repositories: [
          { id: "repo-curr", name: "alpha-current", locations: [{ hostId: host, path: "/work/alpha" }] },
          { id: "repo-gone", name: "beta-missing", locations: [{ hostId: host, path: "/work/gone" }] },
          { id: "repo-fav", name: "gamma-fav", locations: [{ hostId: host, path: "/work/platform/gamma" }] },
        ],
      },
      sourcePath: "/work/shared.dev-workspace.json",
      digest: "d1",
      error: null,
      favorites: ["repo-fav"],
      bindings: {},
    };
    mocks.repoHeads.mockResolvedValue([
      { path: "/work/alpha", mainPath: null, branch: "main", detached: null, missing: false, worktree: false },
      { path: "/work/gone", mainPath: null, branch: null, detached: null, missing: true, worktree: false },
      { path: "/work/platform/gamma", mainPath: null, branch: "main", detached: null, missing: false, worktree: false },
    ]);
    mocks.openInCliora.mockResolvedValue(undefined);
    const onOpenRepo = vi.fn();
    render(ProjectManager, {
      data: { hostId: host, projects: [p] },
      selectedId: p.manifest.workspaceId,
      currentPath: "/work/alpha",
      nextId: () => 1,
      onData: vi.fn(),
      onSelect: vi.fn(),
      onOpenRepo,
      onClose: vi.fn(),
    });

    await waitFor(() => expect(screen.getByText(/目录不存在，请重新关联/)).toBeTruthy());
    // 收藏置前：gamma-fav 排在第一位，其余保持清单顺序。
    const items = [...document.querySelectorAll(".project-member")];
    expect(items.map((el) => el.querySelector("strong")?.textContent)).toEqual(["gamma-fav", "alpha-current", "beta-missing"]);
    expect(items[1].querySelector(".pm-current-badge")?.textContent).toBe("当前");
    expect(items[2].classList.contains("broken")).toBe(true);
    // 失效成员的修复是可读的文字主操作，原因只说一次。
    expect(items[2].querySelector(".project-member-repair")?.textContent?.trim()).toBe("重新关联");
    expect(items[2].querySelector(".missing-note")).toBeNull();

    // 筛选胶囊：待处理只留缺失目录项，再点恢复全部。
    const filters = screen.getByRole("group", { name: "筛选项目成员" });
    await fireEvent.click(within(filters).getByRole("button", { name: /待处理 1/ }));
    expect([...document.querySelectorAll(".project-member strong")].map((el) => el.textContent)).toEqual(["beta-missing"]);
    await fireEvent.click(within(filters).getByRole("button", { name: "全部" }));

    // 多词跨名称与路径匹配 + 清空按钮。
    const search = screen.getByRole("textbox", { name: "搜索项目仓库" }) as HTMLInputElement;
    await fireEvent.input(search, { target: { value: "platform gamma" } });
    expect([...document.querySelectorAll(".project-member strong")].map((el) => el.textContent)).toEqual(["gamma-fav"]);
    await fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(search.value).toBe("");
    expect(document.querySelectorAll(".project-member")).toHaveLength(3);

    // 来源仓库直达挂在成员行：项目级入口不再冒充某个仓库。
    expect(screen.queryByRole("button", { name: "在 Cliora 打开" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "在 Cliora 中定位 gamma-fav" }));
    await waitFor(() => expect(mocks.openInCliora).toHaveBeenCalledWith("/work/shared.dev-workspace.json", "repo-fav"));
    await fireEvent.click(screen.getByRole("button", { name: "打开 gamma-fav" }));
    expect(onOpenRepo).toHaveBeenCalledWith("/work/platform/gamma", undefined);
  });

  it("v2 深链接受关联后直接打开来源仓库，取消预览则既不关联也不打开", async () => {
    const shared = project(2);
    shared.sourcePath = "/work/shared.dev-workspace.json";
    shared.digest = "d1";
    mocks.repoHeads.mockResolvedValue([
      { path: "/work/team-0/demo", mainPath: null, branch: "main", detached: null, missing: false, worktree: false },
    ]);
    const onOpenRepo = vi.fn();
    const preview = {
      manifest: shared.manifest,
      path: "/work/shared.dev-workspace.json",
      digest: "d1",
      conflict: false,
      sourceRepositoryId: "repo-0",
      attached: false,
    };
    const data: Projects = { hostId: host, projects: [shared] };
    mocks.attach.mockResolvedValue(data);
    const onConsumeInitialPreview = vi.fn();
    const { unmount } = render(ProjectManager, {
      data,
      selectedId: null,
      initialPreview: preview,
      nextId: () => 1,
      onData: vi.fn(),
      onSelect: vi.fn(),
      onOpenRepo,
      onConsumeInitialPreview,
      onClose: vi.fn(),
    });

    const region = await screen.findByRole("region", { name: "项目清单预览" });
    expect(onConsumeInitialPreview).toHaveBeenCalledTimes(1);
    // 取消即消费掉这次意图：不关联、不打开，也不会留下可重放的来源仓库。
    await fireEvent.click(within(region).getByRole("button", { name: "取消预览" }));
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(onOpenRepo).not.toHaveBeenCalled();
    unmount();

    render(ProjectManager, {
      data,
      selectedId: null,
      initialPreview: preview,
      nextId: () => 1,
      onData: vi.fn(),
      onSelect: vi.fn(),
      onOpenRepo,
      onConsumeInitialPreview: vi.fn(),
      onClose: vi.fn(),
    });
    await fireEvent.click(within(await screen.findByRole("region", { name: "项目清单预览" })).getByRole("button", { name: "关联此项目清单" }));
    await waitFor(() => expect(mocks.attach).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onOpenRepo).toHaveBeenCalledWith("/work/team-0/demo"));
  });

  it("来源仓库位置失效时留在项目里说明原因，不用另一个仓库顶替", async () => {
    const shared = project(2);
    shared.sourcePath = "/work/shared.dev-workspace.json";
    shared.digest = "d1";
    mocks.repoHeads.mockImplementation(async (paths: string[]) => paths.map((path) => ({
      path, mainPath: null, branch: null, detached: null, missing: path === "/work/team-0/demo", worktree: false,
    })));
    const onOpenRepo = vi.fn();
    const onSelect = vi.fn();
    render(ProjectManager, {
      data: { hostId: host, projects: [shared] },
      selectedId: null,
      initialPreview: { manifest: shared.manifest, path: shared.sourcePath, digest: "d1", conflict: false, sourceRepositoryId: "repo-0", attached: true },
      nextId: () => 1,
      onData: vi.fn(),
      onSelect,
      onOpenRepo,
      onConsumeInitialPreview: vi.fn(),
      onClose: vi.fn(),
    });

    // 已关联（attached）的链接不再弹预览，而是直接续接来源仓库。
    await waitFor(() => expect(screen.queryByRole("region", { name: "项目清单预览" })).toBeNull());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("在本机没有可用位置"));
    expect(onOpenRepo).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith(shared.manifest.workspaceId);
    // 落点是被续接的那个成员行的重新关联入口，而不是别的仓库。
    expect(document.activeElement?.getAttribute("aria-label")).toBe("重新关联目录");
    expect(document.activeElement?.closest("[data-repository-id]")?.getAttribute("data-repository-id")).toBe("repo-0");
  });

  it("移除本地项目与取消关联共享清单均需明确确认，且切换选中项目", async () => {
    const shared: Project = { ...project(1), sourcePath: "/work/shared.dev-workspace.json", digest: "d1" };
    const local: Project = {
      ...project(1),
      manifest: { ...project(1).manifest, workspaceId: "99999999-9999-4999-8999-999999999999", name: "本机项目" },
    };
    const nextData: Projects = { hostId: host, projects: [local] };
    mocks.remove.mockResolvedValue(nextData);
    mocks.repoHeads.mockResolvedValue([]);
    const onData = vi.fn();
    const onSelect = vi.fn();
    render(ProjectManager, {
      data: { hostId: host, projects: [shared, local] },
      selectedId: shared.manifest.workspaceId,
      nextId: () => 1,
      onData,
      onSelect,
      onClose: vi.fn(),
    });

    await fireEvent.click(screen.getByRole("button", { name: "更多项目操作" }));
    await screen.findByRole("menuitem", { name: "取消关联清单…" });
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "更多项目操作" })));
    await fireEvent.click(screen.getByRole("button", { name: "更多项目操作" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "取消关联清单…" }));
    const confirmRegion = screen.getByRole("region", { name: "确认取消关联清单" });
    expect(confirmRegion.textContent).toContain(".dev-workspace.json");
    expect(mocks.remove).not.toHaveBeenCalled();
    await fireEvent.click(within(confirmRegion).getByRole("button", { name: "确认取消关联" }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(shared.manifest.workspaceId));
    expect(onData).toHaveBeenCalledWith(nextData);
    expect(onSelect).toHaveBeenCalledWith(local.manifest.workspaceId);
  });

});

describe("管理项目页：新建项目", () => {
  it("没有项目时只有一个新建入口；点开后搜索词带入名称并能创建", async () => {
    mocks.repoHeads.mockResolvedValue([]);
    const created = project(1);
    mocks.create.mockResolvedValue({ hostId: host, projects: [created] });
    const onData = vi.fn();
    render(ProjectManager, { data: { hostId: host, projects: [] }, selectedId: null, nextId: () => 1, onData, onSelect: vi.fn(), onClose: vi.fn() });
    expect(screen.queryByRole("textbox", { name: "新项目名称" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /新建项目/ })).toHaveLength(1);
    await fireEvent.input(screen.getByRole("textbox", { name: "搜索项目" }), { target: { value: "34343" } });
    await fireEvent.click(screen.getByRole("button", { name: /新建项目/ }));
    const input = (await screen.findByRole("textbox", { name: "新项目名称" })) as HTMLInputElement;
    expect(input.value).toBe("34343");
    await fireEvent.click(screen.getByRole("button", { name: /创建项目/ }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith("34343"));
    expect(onData).toHaveBeenCalled();
  });
});

describe("管理项目页：项目列表、右键与浏览不改范围", () => {
  function two(): Projects {
    const a = project(3);
    const b: Project = { ...project(2), manifest: { ...project(2).manifest, workspaceId: "33333333-3333-4333-8333-333333333333", name: "端到端" } };
    return { hostId: host, projects: [a, b] };
  }

  it("搜索筛掉当前查看的项目时，右侧写出名称、数量和当前范围", async () => {
    mocks.repoHeads.mockResolvedValue([]);
    const data = two();
    render(ProjectManager, { data, selectedId: data.projects[0].manifest.workspaceId, nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn() });
    const heading = screen.getByRole("heading", { name: "业务项目" });
    expect(heading.classList.contains("sr-only"), "左侧已列出时不重复").toBe(true);
    await fireEvent.input(screen.getByRole("textbox", { name: "搜索项目" }), { target: { value: "端到" } });
    expect(heading.classList.contains("sr-only")).toBe(false);
    expect(heading.parentElement?.parentElement?.textContent).toContain("3 个仓库");
    expect(heading.parentElement?.parentElement?.textContent).toContain("当前范围");
  });

  it("左侧列出全部项目并可搜索；点选只切换查看，不改标题栏范围，「设为当前范围」才改", async () => {
    mocks.repoHeads.mockResolvedValue([]);
    const data = two();
    const onSelect = vi.fn();
    render(ProjectManager, { data, selectedId: data.projects[0].manifest.workspaceId, nextId: () => 1, onData: vi.fn(), onSelect, onClose: vi.fn() });
    expect(screen.getByRole("dialog", { name: "管理项目" })).toBeTruthy();
    const list = screen.getByRole("group", { name: "全部项目" });
    expect(within(list).getAllByRole("button").map((b) => b.querySelector(".pmx-project-name")?.textContent)).toEqual(["业务项目", "端到端"]);
    await fireEvent.input(screen.getByRole("textbox", { name: "搜索项目" }), { target: { value: "端到" } });
    expect(within(list).getAllByRole("button")).toHaveLength(1);
    await fireEvent.click(within(list).getByRole("button", { name: /端到端/ }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "端到端" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "设为当前范围" }));
    expect(onSelect).toHaveBeenCalledWith("33333333-3333-4333-8333-333333333333");
  });

  it("项目与成员行右键是应用菜单（不出原生菜单）：重命名、编辑成员、删除；成员可复制路径、移除", async () => {
    mocks.repoHeads.mockResolvedValue([]);
    const data = two();
    mocks.update.mockResolvedValue(data);
    render(ProjectManager, { data, selectedId: null, nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn() });
    const row = within(screen.getByRole("group", { name: "全部项目" })).getByRole("button", { name: /端到端/ });
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    row.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    let menu = await screen.findByRole("menu", { name: "端到端 的操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(
      expect.arrayContaining(["设为当前范围", "重命名…", "编辑成员…", "刷新清单", "移除本地项目…"]),
    );
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "重命名…" }));
    const field = await screen.findByRole("textbox", { name: "项目显示名称" });
    await fireEvent.input(field, { target: { value: "端到端测试" } });
    await fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    expect(mocks.update.mock.calls[0][0].name).toBe("端到端测试");

    const member = document.querySelector<HTMLElement>(".project-member")!;
    await fireEvent.contextMenu(member, { clientX: 20, clientY: 20 });
    menu = await screen.findByRole("menu", { name: /的操作$/ });
    expect(within(menu).getByRole("menuitem", { name: "复制完整路径" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "从项目移除" })).toBeTruthy();
  });

  it("从标题栏菜单带来的意图：直接定位项目并展开删除确认", async () => {
    mocks.repoHeads.mockResolvedValue([]);
    const data = two();
    render(ProjectManager, {
      data,
      selectedId: data.projects[0].manifest.workspaceId,
      focus: { id: "33333333-3333-4333-8333-333333333333", action: "delete" },
      nextId: () => 1,
      onData: vi.fn(),
      onSelect: vi.fn(),
      onClose: vi.fn(),
    });
    expect(await screen.findByRole("region", { name: "确认移除本地项目" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "端到端" })).toBeTruthy();
  });
});
