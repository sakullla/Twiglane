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
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const host = "11111111-1111-4111-8111-111111111111";
function project(count = 60): Project {
  return { manifest: { schemaVersion: 1, workspaceId: "22222222-2222-4222-8222-222222222222", name: "业务项目", revision: 3,
    repositories: Array.from({ length: count }, (_, i) => ({ id: `repo-${i}`, name: i < 2 ? "demo" : `service-${i}`, locations: [{ hostId: host, path: `/work/team-${i}/demo` }] })),
  }, sourcePath: null, digest: null, error: null, favorites: ["repo-59"], bindings: {} };
}

const literal = String.raw`/tmp/team\service`;

const nested = "/tmp/team/service";

function mount(p = project()) {
  const data: Projects = { hostId: host, projects: [p] };
  const onData = vi.fn();
  render(ProjectManager, { data, selectedId: p.manifest.workspaceId, nextId: () => 1, onData, onSelect: vi.fn(), onClose: vi.fn() });
  return { p, data, onData };
}

function two(): Projects {
  const a = project(3);
  const b: Project = { ...project(2), manifest: { ...project(2).manifest, workspaceId: "33333333-3333-4333-8333-333333333333", name: "端到端" } };
  return { hostId: host, projects: [a, b] };
}

describe("项目与 checkout 的身份和持久成员", () => {
  it("项目位置身份：本机、SSH、POSIX、Windows 与子模块互不混同", async () => {
    await runSteps([
      ["60 个项目成员不依赖 recent30，收藏置前，状态未读保持 unknown，同名路径可分辨", () => {
        const p = project();
        const repos = projectRepos(p, host, []);
        expect(repos).toHaveLength(60);
        expect(repos[0].path).toBe("/work/team-59/demo");
        const groups = buildWorktreeGroups(repos, new Map(), new Map(), null);
        expect(groups.flatMap((g) => g.rows)).toHaveLength(60);
        expect(groups.every((g) => g.rows.every((r) => r.state === "unknown" && r.dirty === null && r.checkedAtMs === null))).toBe(true);
        expect(repos.filter((r) => r.name === "demo").map((r) => r.path)).toEqual(["/work/team-0/demo", "/work/team-1/demo"]);
      }],
      ["外机位置不成为本机 Git 目标，独立 recent 仍可打开", () => {
        const p = project(1); p.manifest.repositories[0].locations[0].hostId = "foreign";
        expect(projectRepos(p, host, [])).toEqual([]);
        const recent = [{ name: "alone", path: "/other/alone", openedAtMs: 1 }];
        expect(projectRepos(null, host, recent)).toBe(recent);
      }],
      ["已核验的 SSH 位置和同路径本机位置独立排序与打开", () => {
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
      }],
      ["批量纳入去重并把附属 worktree 合入同一个稳定仓库；子模块 common 不同独立保留", () => {
        const manifest = { ...project(0).manifest };
        const candidate = (path: string, commonDirectory: string) => ({ path, name: "demo", commonDirectory, repositoryId: null, error: null });
        const added = addCandidates(manifest, [candidate("/a", "/git/a"), candidate("/a", "/git/a"), candidate("/wt/a", "/git/a"), candidate("/a/submodule", "/git/module")], host);
        expect(added.repositories).toHaveLength(2);
        expect(added.repositories[0].locations.map((l) => l.path)).toEqual(["/a", "/wt/a"]);
        expect(manifest.repositories).toEqual([]);
      }],
      ["POSIX 大小写不同路径不合并，Windows 别名归同 checkout，A→B→A 恢复各自导航", () => {
        expect(checkoutKey("/work/Repo")).not.toBe(checkoutKey("/work/repo"));
        expect(checkoutKey("C:\\Work\\Demo\\")).toBe(checkoutKey("c:/work/demo"));
        const contexts = new CheckoutContexts<{ view: string; file: string; draft: string }>();
        contexts.save("/a", { view: "history", file: "old.ts", draft: "A draft" });
        contexts.save("/b", { view: "files", file: "new.ts", draft: "B draft" });
        expect(contexts.restore("/a")).toEqual({ view: "history", file: "old.ts", draft: "A draft" });
        expect(contexts.restore("/b")?.draft).toBe("B draft");
      }],
      ["主检出与附属 worktree 复用项目仓库身份，子模块不按父目录误归属", () => {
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
      }],
      ["helper 保留 POSIX 反斜杠与大小写，仅 Windows 语法做 Windows 规范化", () => {
        expect(checkoutKey(literal)).toBe(literal);
        expect(checkoutKey(literal)).not.toBe(checkoutKey(nested));
        expect(checkoutKey("/tmp/Team")).not.toBe(checkoutKey("/tmp/team"));
        expect(checkoutKey(String.raw`C:\Work\Demo`)).toBe(checkoutKey("c:/work/demo"));
        expect(checkoutKey(String.raw`\\Server\Share\Repo`)).toBe(checkoutKey("//server/share/repo"));
        expect(checkoutKey(String.raw`\\?\C:\Work\Demo`)).toBe(checkoutKey("c:/work/demo"));
        expect(checkoutKey(String.raw`\\?\UNC\Server\Share\Repo`)).toBe(checkoutKey("//server/share/repo"));
        expect(checkoutKey("/")).toBe("/");
      }],
      ["checkout 缓存不把字面反斜杠目录的草稿传给嵌套目录", () => {
        const contexts = new CheckoutContexts<{ draft: string }>();
        contexts.save(literal, { draft: "literal-only" });
        expect(contexts.restore(nested)).toBeUndefined();
        contexts.save(nested, { draft: "nested-only" });
        expect(contexts.restore(literal)?.draft).toBe("literal-only");
      }],
      ["候选去重与项目归属区分两个合法 POSIX 工作目录", () => {
        const candidate = (path: string) => ({ path, name: "service", commonDirectory: `${path}/.git`, repositoryId: null, error: null });
        const result = addCandidates(project(0).manifest, [candidate(literal), candidate(nested)], host);
        expect(result.repositories).toHaveLength(2);
        const p = { ...project(0), manifest: { ...result, repositories: [result.repositories[0]] } };
        expect(projectMemberForCheckout(p, host, nested, [])).toBeNull();
      }],
    ]);
  }, 9 * STEP_TIMEOUT);
});

describe("项目管理实际交互", () => {
  it("移除与取消关联要确认，筛掉当前项目时说明范围", async () => {
    await runSteps([
      ["搜索完整路径、收藏与移除关联只提交目标项目成员", async () => {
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
      }],
      ["移除本地项目与取消关联共享清单均需明确确认，且切换选中项目", async () => {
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
      }],
      ["搜索筛掉当前查看的项目时，右侧写出名称、数量和当前范围", async () => {
        mocks.repoHeads.mockResolvedValue([]);
        const data = two();
        render(ProjectManager, { data, selectedId: data.projects[0].manifest.workspaceId, nextId: () => 1, onData: vi.fn(), onSelect: vi.fn(), onClose: vi.fn() });
        const heading = screen.getByRole("heading", { name: "业务项目" });
        expect(heading.classList.contains("sr-only"), "左侧已列出时不重复").toBe(true);
        await fireEvent.input(screen.getByRole("textbox", { name: "搜索项目" }), { target: { value: "端到" } });
        expect(heading.classList.contains("sr-only")).toBe(false);
        expect(heading.parentElement?.parentElement?.textContent).toContain("3 个仓库");
        expect(heading.parentElement?.parentElement?.textContent).toContain("当前范围");
      }],
      ["左侧列出全部项目并可搜索；点选只切换查看，不改标题栏范围，「设为当前范围」才改", async () => {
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
      }],
    ]);
  }, 4 * STEP_TIMEOUT);
  it("重新关联与候选纳入说明筛选外的选择，清单变化时禁止写入", async () => {
    await runSteps([
      ["同一仓库的多个工作树必须先选择要替换的位置，保留其余工作树和其他主机", async () => {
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
      }],
      ["重新关联时已选目录被筛掉，直接说明并禁止确认", async () => {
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
      }],
      ["候选按主机路径去重，搜索保留选择，明确清理筛选外后仅纳入可见项", async () => {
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
      }],
      ["清单在确认前变化时禁止使用旧候选和移除目标，不发送写入", async () => {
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
      }],
      ["同 ID 不同内容先完整预览并明确勾选接收；取消没有写入", async () => {
        const { p } = mount();
        mocks.preview.mockResolvedValue({ manifest: p.manifest, path: "/work/project.dev-workspace.json", digest: "observed", conflict: true, sourceRepositoryId: null, attached: false });
        await fireEvent.click(screen.getByRole("button", { name: "打开项目清单" }));
        const preview = await screen.findByRole("region", { name: "项目清单预览" });
        expect(within(preview).getByText("/work/team-59/demo", { exact: false })).toBeTruthy();
        expect(within(preview).getByRole("button", { name: "关联此项目清单" }).hasAttribute("disabled")).toBe(true);
        await fireEvent.click(within(preview).getByRole("button", { name: "取消预览" }));
        expect(mocks.attach).not.toHaveBeenCalled();
        expect(mocks.update).not.toHaveBeenCalled();
      }],
      ["发现结果先选择再纳入，失败候选不写入；保留现有名单", async () => {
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
      }],
    ]);
  }, 6 * STEP_TIMEOUT);
});

describe("项目管理生命周期、筛选、打开与深链预览一次性消费", () => {
  it("深链取消不打开，来源失效不用其他仓库顶替", async () => {
    await runSteps([
      ["v2 深链接受关联后直接打开来源仓库，取消预览则既不关联也不打开", async () => {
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
      }],
      ["来源仓库位置失效时留在项目里说明原因，不用另一个仓库顶替", async () => {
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
      }],
    ]);
  }, 2 * STEP_TIMEOUT);
});
