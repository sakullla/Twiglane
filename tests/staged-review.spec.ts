import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ScopeModal from "../src/lib/components/ScopeModal.svelte";
import { commitScope } from "../src/lib/labels";
import { pruneStagedMarks } from "../src/lib/staged-review";
import type { DiffResponse, FileChange, OpenedRepository } from "../src/lib/types";

const loadDiff = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api", () => ({ api: { loadDiff } }));

function file(path: string, extra: Partial<FileChange> = {}): FileChange {
  return { path, originalPath: null, staged: "modified", unstaged: "none", unmerged: false, untracked: false, ...extra };
}

let repoId = 0;
function repo(files: FileChange[], path = "/repo/" + ++repoId, generation = 1): OpenedRepository {
  return {
    summary: { name: "fixture", path }, generation, draft: "保留此草稿", watchDegraded: false,
    snapshot: {
      files, generation,
      branch: {
        name: "main", detached: false, unborn: false, headOid: "1".repeat(40), upstream: null,
        ahead: null, behind: null, liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: true,
      },
    },
  };
}

function page(path: string, extra: Partial<DiffResponse> = {}): DiffResponse {
  return {
    generation: 1, path, staged: true, snapshot: "version:" + path,
    binary: false, text: null, summary: "新增 1 行", additions: 1, deletions: 0,
    complete: true, truncated: false, hunks: [], offset: 0, totalLines: 1,
    lines: [{ kind: "add", text: "+staged-only-" + path, oldNo: null, newNo: 1, hunkIndex: null }],
    ...extra,
  };
}

let requestId = 0;
const nextId = () => ++requestId;

function props(opened: OpenedRepository) {
  const scope = commitScope("main", opened.snapshot.files);
  return { opened, nextId, paths: scope.paths, scopeLabel: scope.label, onClose: vi.fn() };
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const start = () => click("审阅已暂存差异");
const mark = () => click("标记已审阅");
const diffContent = () => screen.getByRole("region", { name: "差异详情" }).textContent;
const expectPage = (path: string) => waitFor(() => expect(diffContent()).toContain("staged-only-" + path));

describe("提交范围内审阅 HEAD 到暂存区的差异", () => {
  beforeEach(() => {
    loadDiff.mockReset().mockImplementation((_repo: string, path: string, staged: boolean, generation: number) =>
      Promise.resolve(page(path, { generation, staged })));
  });
  afterEach(cleanup);

  it("清单按真实路径直达重命名文件，返回、重开和换仓各自恢复选择", async () => {
    const files = [file("one"), file("dir/new.ts", { originalPath: "old.ts", staged: "renamed" }), file("last")];
    const initial = repo(files);
    const first = render(ScopeModal, { props: props(initial) });
    await click("审阅 old.ts → dir/new.ts");
    await expectPage("dir/new.ts");
    expect(loadDiff.mock.calls[0][5]).toBe("old.ts");
    await click("返回文件清单");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "审阅 old.ts → dir/new.ts" }));
    await start();
    await expectPage("dir/new.ts");
    first.unmount();
    const reopened = render(ScopeModal, { props: props(initial) });
    await start();
    await expectPage("dir/new.ts");
    await reopened.rerender(props(repo(files)));
    await expectPage("one");
    await reopened.rerender(props(initial));
    await expectPage("dir/new.ts");
    await reopened.rerender(props(repo([files[2]], initial.summary.path, 2)));
    await expectPage("last");
  });

  it("目录支持折叠、旧文件名搜索和未审阅筛选，标记并继续在末尾说明还有未审阅", async () => {
    const initial = repo([file("first"), file("src/new", { originalPath: "old" }), file("src/last")]);
    render(ScopeModal, { props: props(initial) });
    await start();
    await expectPage("first");
    if (!screen.queryByLabelText("搜索审阅目录")) await click("目录");
    await click("src");
    expect(screen.queryByRole("button", { name: "src/new，未审阅" })).toBeNull();
    const search = screen.getByLabelText("搜索审阅目录");
    await fireEvent.input(search, { target: { value: "old" } });
    await fireEvent.keyDown(search, { key: "Enter" });
    await expectPage("src/new");
    await fireEvent.click(screen.getByRole("checkbox", { name: "仅看未审阅" }));
    await click("标记并继续");
    await expectPage("src/last");
    expect(screen.getByText("已审阅 1/3")).toBeTruthy();
    expect(screen.getByText("没有匹配的文件")).toBeTruthy();
    await click("返回文件清单");
    await start();
    await expectPage("src/last");
    expect((screen.getByLabelText("搜索审阅目录") as HTMLInputElement).value).toBe("old");
    expect((screen.getByLabelText("仅看未审阅") as HTMLInputElement).checked).toBe(true);
    await click("标记并继续");
    expect(await screen.findByText(/已到末尾，前面还有未审阅的文件/)).toBeTruthy();
    await click("下一未审阅");
    await expectPage("first");
    await click("标记并继续");
    expect((await screen.findByText("已审阅 3/3")).classList.contains("done")).toBe(true);
    expect(screen.queryByText(/已到末尾/)).toBeNull();
  });

  it("两个全暂存加一个部分暂存计入三个文件，未暂存及冲突不混入提交", () => {
    const initial = repo([
      file("a"), file("b"), file("partial", { unstaged: "modified" }),
      file("pending", { staged: "none", unstaged: "deleted" }), file("conflict", { unmerged: true }),
    ]);
    render(ScopeModal, { props: props(initial) });
    expect(screen.getByText(/3 个已暂存文件/)).toBeTruthy();
    expect(screen.getByText(/完全暂存 2 个，部分暂存 1 个。另有 2 个文件/)).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "审阅 partial" }).textContent).toContain("部分暂存");
  });

  it("重进长文件按快照核验已读分页，切换补丁后不会沿用旧页", async () => {
    const initial = repo([file("many")]);
    const first = page("many", { totalLines: 401 });
    first.lines = Array.from({ length: 400 }, (_, i) => ({ ...first.lines[0], newNo: i + 1 }));
    const last = page("many", { offset: 400, totalLines: 401 });
    loadDiff.mockResolvedValueOnce(first).mockResolvedValueOnce(last)
      .mockResolvedValueOnce(first).mockResolvedValueOnce(last)
      .mockResolvedValueOnce({ ...first, snapshot: "changed" });
    render(ScopeModal, { props: props(initial) });
    await start();
    await expectPage("many");
    await click("继续加载");
    await waitFor(() => expect(screen.queryByRole("button", { name: "继续加载" })).toBeNull());
    await click("返回文件清单");
    await start();
    await expectPage("many");
    expect(loadDiff).toHaveBeenCalledTimes(4);
    expect(screen.queryByRole("button", { name: "继续加载" })).toBeNull();
    await click("返回文件清单");
    await start();
    expect(await screen.findByRole("button", { name: "继续加载" })).toBeTruthy();
    expect(loadDiff).toHaveBeenCalledTimes(5);
  });

  it("范围筛选不影响审阅队列，部分暂存只读取索引，键盘切换不触发写入，返回后保留筛选", async () => {
    const files = [
      file("partial.css", { unstaged: "modified" }),
      file("untracked.md", { staged: "none", untracked: true }),
      file("conflict", { unmerged: true }),
      file("new.md", { staged: "renamed", originalPath: "old.md" }),
      ...Array.from({ length: 8 }, (_, i) => file("src/" + i)),
    ];
    const opened = repo(files);
    render(ScopeModal, { props: { ...props(opened), context: 6, diffAlgorithm: "histogram" } });
    await fireEvent.input(screen.getByLabelText("筛选提交文件"), { target: { value: "old.md" } });
    expect(screen.getByText(/匹配 1 \/ 10/)).toBeTruthy();
    await start();
    await expectPage("partial.css");
    expect(screen.getByText(/另有未暂存改动/)).toBeTruthy();
    expect(screen.getByText("已审阅 0/10")).toBeTruthy();
    expect(loadDiff.mock.calls[0]).toEqual([opened.summary.path, "partial.css", true, 1, expect.any(Number), null, 0, 400, 6, undefined, "histogram"]);
    expect(screen.queryByRole("button", { name: /取消暂存|放弃修改|选行/ })).toBeNull();

    await fireEvent.keyDown(screen.getByRole("dialog"), { altKey: true, key: "ArrowRight" });
    await expectPage("new.md");
    expect(screen.getByText("old.md → new.md")).toBeTruthy();
    expect(loadDiff.mock.calls[1][5]).toBe("old.md");
    await fireEvent.keyDown(screen.getByRole("dialog"), { altKey: true, key: "ArrowLeft" });
    await expectPage("partial.css");
    await click("返回文件清单");
    expect((screen.getByLabelText("筛选提交文件") as HTMLInputElement).value).toBe("old.md");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "审阅已暂存差异" }));
    expect(opened.draft).toBe("保留此草稿");
  });

  it("重新进入和工作区刷新核对 2/2，部分重新暂存只撤销对应文件，基线变化全部失效", async () => {
    const files = [file("one"), file("two")];
    const initial = repo(files);
    const { rerender, unmount } = render(ScopeModal, { props: props(initial) });
    await start();
    await expectPage("one");
    await mark();
    await click("下一未审阅");
    await expectPage("two");
    await mark();
    expect(screen.getByText("已审阅 2/2")).toBeTruthy();

    const modified = [file("one", { unstaged: "modified" }), file("two")];
    const refreshed = repo(modified, initial.summary.path, 2);
    await rerender(props(refreshed));
    expect(await screen.findByText("已审阅 2/2")).toBeTruthy();
    unmount();
    const view = render(ScopeModal, { props: props(refreshed) });
    await start();
    expect(await screen.findByText("已审阅 2/2")).toBeTruthy();

    loadDiff.mockImplementation((_key: string, path: string, _staged: boolean, generation: number) =>
      Promise.resolve(page(path, { generation, snapshot: path === "two" ? "changed" : "version:one" })));
    await view.rerender(props(repo(files, initial.summary.path, 3)));
    expect(await screen.findByText("已审阅 1/2")).toBeTruthy();
    await click("下一未审阅");
    await expectPage("two");
    await mark();
    expect(screen.getByText("已审阅 2/2")).toBeTruthy();
    await click("撤销已审阅");
    expect(screen.getByText("已审阅 1/2")).toBeTruthy();
    const changedHead = repo(files, initial.summary.path, 4);
    changedHead.snapshot.branch.headOid = "2".repeat(40);
    await view.rerender(props(changedHead));
    expect(await screen.findByText("已审阅 0/2")).toBeTruthy();
  });

  it("支持首次提交、删除、二进制与截断提示，移出后再加入从未读开始", async () => {
    const added = file("first", { staged: "added" });
    const removed = file("gone", { staged: "deleted" });
    const initial = repo([added, removed, file("data.bin"), file("huge")]);
    initial.snapshot.branch.unborn = true;
    initial.snapshot.branch.headOid = null;
    loadDiff.mockImplementation((_key: string, path: string) => Promise.resolve(page(path,
      path === "data.bin" ? { binary: true, lines: [], totalLines: 0 } :
      path === "huge" ? { truncated: true, complete: false } : {})));
    const view = render(ScopeModal, { props: props(initial) });
    await start();
    await expectPage("first");
    await mark();
    await click("下一个文件");
    await expectPage("gone");
    expect(screen.getByText("删除")).toBeTruthy();
    await click("下一个文件");
    expect(await screen.findByText("二进制文件有变动")).toBeTruthy();
    await click("下一个文件");
    expect(await screen.findByText(/差异超过预览上限/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "标记已审阅" }).hasAttribute("disabled")).toBe(true);
    await view.rerender(props({ ...initial, snapshot: { ...initial.snapshot, files: [removed] } }));
    expect(await screen.findByText("已审阅 0/1")).toBeTruthy();
    await view.rerender(props(initial));
    expect(await screen.findByText("已审阅 0/4")).toBeTruthy();
  });

  it("远端直接读取原主机，断线时清除已核对计数，不采纳迟到的旧版本或其他主机进度", async () => {
    loadDiff.mockImplementation((_key: string, path: string, _staged: boolean, generation: number) =>
      Promise.resolve(page(path, { generation, snapshot: "a".repeat(64) })));
    const files = [file("only")];
    const first = repo(files, "ssh://alpha/project");
    const view = render(ScopeModal, { props: { ...props(first), disconnected: false } });
    await start();
    await expectPage("only");
    await mark();
    expect(screen.getByText("已审阅 1/1")).toBeTruthy();
    expect(loadDiff.mock.calls[0][0]).toBe("ssh://alpha/project");
    let resolve!: (value: DiffResponse) => void;
    loadDiff.mockReturnValueOnce(new Promise<DiffResponse>((done) => { resolve = done; }));
    await view.rerender(props(repo(files, first.summary.path, 2)));
    await view.rerender({ disconnected: true });
    expect(await screen.findByText(/SSH 连接已断开/)).toBeTruthy();
    expect(screen.getByText("已审阅 0/1")).toBeTruthy();
    const second = repo(files, "ssh://beta/project");
    await view.rerender({ ...props(second), disconnected: false });
    await expectPage("only");
    resolve(page("only", { generation: 2, snapshot: "a".repeat(64) }));
    await tick();
    expect(screen.getByText("已审阅 0/1")).toBeTruthy();
  });

  it("未取得可信远端文件快照仍可阅读，不能沿用会话代次作为审阅证据", async () => {
    loadDiff.mockResolvedValueOnce(page("one", { snapshot: "43" }));
    render(ScopeModal, { props: props(repo([file("one")], "ssh://old/project")) });
    await start();
    await expectPage("one");
    expect(screen.getByText(/若使用旧版 SSH 组件，请先升级/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "标记已审阅" }).hasAttribute("disabled")).toBe(true);
  });

  it("旧 SSH 组件只提供会话代次时可继续读完 401 行，首页和尾页均说明无法标记", async () => {
    const first = page("large", { snapshot: "43", totalLines: 401 });
    first.lines = Array.from({ length: 400 }, (_, i) => ({ ...first.lines[0], newNo: i + 1 }));
    loadDiff.mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page("large", { snapshot: "43", offset: 400, totalLines: 401 }));
    render(ScopeModal, { props: props(repo([file("large")], "ssh://old/long")) });
    await start();
    await expectPage("large");
    expect(screen.getByText(/若使用旧版 SSH 组件，请先升级/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "标记已审阅" }).hasAttribute("disabled")).toBe(true);
    await click("继续加载");
    await waitFor(() => expect(screen.queryByRole("button", { name: "继续加载" })).toBeNull());
    expect(loadDiff.mock.calls[1][6]).toBe(400);
    expect(screen.queryByText(/暂存差异分页内容已变化/)).toBeNull();
    expect(diffContent()).toContain("staged-only-large");
    expect(screen.getByText(/若使用旧版 SSH 组件，请先升级/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "标记已审阅" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("已审阅 0/1")).toBeTruthy();
  });

  it("旧 SSH 的截断提示不受分页影响，会话代次变化时拒绝拼接两页", async () => {
    loadDiff.mockResolvedValueOnce(page("huge", { snapshot: "43", totalLines: 2, truncated: true, complete: false }))
      .mockResolvedValueOnce(page("huge", { snapshot: "44", offset: 1, totalLines: 2 }));
    render(ScopeModal, { props: props(repo([file("huge")], "ssh://old/huge")) });
    await start();
    await expectPage("huge");
    expect(screen.getByText(/差异超过预览上限/)).toBeTruthy();
    expect(screen.getByText(/若使用旧版 SSH 组件，请先升级/)).toBeTruthy();
    await click("继续加载");
    expect(await screen.findByText(/暂存差异分页内容已变化/)).toBeTruthy();
  });

  it("前页截断不会被完整的尾页覆盖，禁止标记并继续", async () => {
    loadDiff.mockResolvedValueOnce(page("huge", { totalLines: 2, truncated: true, complete: false }))
      .mockResolvedValueOnce(page("huge", { totalLines: 2, offset: 1 }));
    render(ScopeModal, { props: props(repo([file("huge")])) });
    await start();
    await expectPage("huge");
    await click("继续加载");
    await waitFor(() => expect(screen.queryByRole("button", { name: "继续加载" })).toBeNull());
    expect(screen.getByText(/差异超过预览上限/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "标记并继续" }).hasAttribute("disabled")).toBe(true);
  });

  it("审阅关闭期间清空暂存区再原样加入不能恢复已审阅标记", async () => {
    const opened = repo([file("note")]);
    const view = render(ScopeModal, { props: props(opened) });
    await start();
    await expectPage("note");
    await mark();
    expect(screen.getByText("已审阅 1/1")).toBeTruthy();
    view.unmount();
    pruneStagedMarks(repo([], opened.summary.path, 2));
    render(ScopeModal, { props: props(repo(opened.snapshot.files, opened.summary.path, 3)) });
    await start();
    await expectPage("note");
    expect(screen.getByText("已审阅 0/1")).toBeTruthy();
  });

  it("旧文件的迟到响应不能替换正在核对的新文件，完整分页后可标记", async () => {
    const opened = repo([file("old"), file("current")]);
    let resolve!: (value: DiffResponse) => void;
    loadDiff.mockReturnValueOnce(new Promise<DiffResponse>((done) => { resolve = done; }))
      .mockResolvedValueOnce(page("current", { totalLines: 2 }))
      .mockResolvedValueOnce(page("current", { totalLines: 2, offset: 1 }));
    render(ScopeModal, { props: props(opened) });
    await start();
    await click("下一个文件");
    await expectPage("current");
    resolve(page("old"));
    await tick();
    expect(diffContent()).not.toContain("staged-only-old");
    await click("继续加载");
    await mark();
    expect(screen.getByText("已审阅 1/2")).toBeTruthy();
  });

  it("重新进入审阅并快速切换时，首个文件仅发一次读取并独立完成核对", async () => {
    const initial = repo([file("first"), file("second")]);
    const view = render(ScopeModal, { props: props(initial) });
    await start();
    await expectPage("first");
    await mark();
    view.unmount();
    let resolve!: (value: DiffResponse) => void;
    loadDiff.mockClear().mockReturnValueOnce(new Promise<DiffResponse>((done) => { resolve = done; }));
    render(ScopeModal, { props: props(initial) });
    await start();
    expect(loadDiff).toHaveBeenCalledTimes(1);
    await click("下一个文件");
    await expectPage("second");
    resolve(page("first"));
    expect(await screen.findByText("已审阅 1/2")).toBeTruthy();
    expect(diffContent()).toContain("staged-only-second");
    expect(screen.getByRole("button", { name: "标记已审阅" }).hasAttribute("disabled")).toBe(false);
  });

  it("读取失败、代次错配、分页快照不一致都保留错误提示并允许重试", async () => {
    const opened = repo([file("one")]);
    loadDiff.mockRejectedValueOnce({ code: "failed", message: "无法读取索引" })
      .mockResolvedValueOnce(page("one", { generation: 99 }))
      .mockResolvedValueOnce(page("one", { totalLines: 2 }))
      .mockResolvedValueOnce(page("one", { offset: 1, snapshot: "other" }));
    render(ScopeModal, { props: props(opened) });
    await start();
    expect(await screen.findByText("无法读取索引")).toBeTruthy();
    await click("重新读取");
    expect(await screen.findByText(/暂存内容已变化/)).toBeTruthy();
    await click("重新读取");
    await expectPage("one");
    expect(screen.getByRole("button", { name: "标记已审阅" }).hasAttribute("disabled")).toBe(true);
    await click("继续加载");
    expect(await screen.findByText(/暂存差异分页内容已变化/)).toBeTruthy();
    await click("重新读取");
    await expectPage("one");
  });

  it("审阅目录复选框使用统一 .checkbox，目录正文使用 4.5:1 --accent-text，范围提醒带图标", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const initial = repo([file("src/a.ts", { unstaged: "modified" })]);
    render(ScopeModal, { props: props(initial) });
    await start();
    await expectPage("src/a.ts");
    if (!screen.queryByRole("checkbox", { name: "仅看未审阅" })) await click("目录");
    const unreadCheckbox = screen.getByRole("checkbox", { name: "仅看未审阅" });
    expect(unreadCheckbox.classList.contains("checkbox")).toBe(true);

    for (const fileName of ["StagedReview.svelte", "StagedReviewTree.svelte"]) {
      const source = readFileSync(path.resolve(__dirname, "../src/lib/components", fileName), "utf8");
      expect(source, fileName).not.toMatch(/color:\s*var\(--accent\)/);
    }
    expect(readFileSync(path.resolve(__dirname, "../src/lib/components/StagedReviewTree.svelte"), "utf8")).toMatch(/color:\s*var\(--accent-text\)/);
    // 「另有未暂存改动」是范围提醒：警告色加图标，不用强调色角标。
    expect(screen.getByText(/另有未暂存改动/).querySelector("svg")).not.toBeNull();
  });
});
