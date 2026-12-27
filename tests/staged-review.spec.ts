import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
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

beforeEach(() => {
  loadDiff.mockReset().mockImplementation((_repo: string, path: string, staged: boolean, generation: number) =>
    Promise.resolve(page(path, { generation, staged })));
});

afterEach(cleanup);

it("暂存区审阅：快照分页、基线失效、断线与迟到响应", async () => {
  await runSteps([
    ["重进长文件按快照核验已读分页，切换补丁后不会沿用旧页", async () => {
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
    }],
    ["重新进入和工作区刷新核对 2/2，部分重新暂存只撤销对应文件，基线变化全部失效", async () => {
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
    }],
    ["远端直接读取原主机，断线时清除已核对计数，不采纳迟到的旧版本或其他主机进度", async () => {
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
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.getByText("已审阅 0/1")).toBeTruthy();
    }],
    ["未取得可信远端文件快照仍可阅读，不能沿用会话代次作为审阅证据", async () => {
      loadDiff.mockResolvedValueOnce(page("one", { snapshot: "43" }));
      render(ScopeModal, { props: props(repo([file("one")], "ssh://old/project")) });
      await start();
      await expectPage("one");
      expect(screen.getByText(/若使用旧版 SSH 组件，请先升级/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "标记已审阅" }).hasAttribute("disabled")).toBe(true);
    }],
    ["旧 SSH 的截断提示不受分页影响，会话代次变化时拒绝拼接两页", async () => {
      loadDiff.mockResolvedValueOnce(page("huge", { snapshot: "43", totalLines: 2, truncated: true, complete: false }))
        .mockResolvedValueOnce(page("huge", { snapshot: "44", offset: 1, totalLines: 2 }));
      render(ScopeModal, { props: props(repo([file("huge")], "ssh://old/huge")) });
      await start();
      await expectPage("huge");
      expect(screen.getByText(/差异超过预览上限/)).toBeTruthy();
      expect(screen.getByText(/若使用旧版 SSH 组件，请先升级/)).toBeTruthy();
      await click("继续加载");
      expect(await screen.findByText(/暂存差异分页内容已变化/)).toBeTruthy();
    }],
    ["审阅关闭期间清空暂存区再原样加入不能恢复已审阅标记", async () => {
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
    }],
    ["旧文件的迟到响应不能替换正在核对的新文件，完整分页后可标记", async () => {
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
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(diffContent()).not.toContain("staged-only-old");
      await click("继续加载");
      await mark();
      expect(screen.getByText("已审阅 1/2")).toBeTruthy();
    }],
    ["读取失败、代次错配、分页快照不一致都保留错误提示并允许重试", async () => {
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
    }],
  ]);
}, 8 * STEP_TIMEOUT);
