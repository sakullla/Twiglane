import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchRecord, DiffResponse, HistoryCommit, OpenedRepository } from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  historyPage: vi.fn(),
  fileHistory: vi.fn(),
  branchList: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  commitBranches: vi.fn(),
  compareFiles: vi.fn(),
  compareFilesPage: vi.fn(),
  compareFileDiff: vi.fn(),
  stashState: vi.fn(),
  tagState: vi.fn(),
  tagRange: vi.fn(),
  blameView: vi.fn(),
  taskReview: vi.fn(),
  loadTaskDiff: vi.fn(),
  loadDiff: vi.fn(),
  openDocumentUrl: vi.fn(),
  remoteHasCapability: vi.fn(),
  remoteHasFeature: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks,
  remoteHasCapability: mocks.remoteHasCapability,
  remoteHasFeature: mocks.remoteHasFeature,
}));

vi.mock("../src/lib/syntax/client", () => ({
  highlightLines: vi.fn(() => () => {}),
}));

import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { resetDiffPrefs } from "../src/lib/diff-prefs.svelte";
import { resetListViewPrefs } from "../src/lib/list-view-prefs.svelte";
import HistoryPanel from "../src/lib/components/HistoryPanel.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

function makeCommit(index: number, extra: Partial<HistoryCommit> = {}): HistoryCommit {
  const hex = index.toString(16).padStart(4, "0");
  const parentHex = (index + 1).toString(16).padStart(4, "0");
  return {
    oid: `${"a".repeat(36)}${hex}`,
    parents: [`${"a".repeat(36)}${parentHex}`],
    summary: `commit-${index}`,
    authorName: "Alice",
    authorEmail: "alice@example.com",
    authoredAt: 1_700_000_000 - index * 3600,
    labels: index === 0 ? [{ name: "main", kind: "branch", current: true }] : [],
    ...extra,
  };
}

function makeOpened(overrides: Partial<OpenedRepository> = {}): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 5,
    snapshot: {
      generation: 5,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: makeCommit(0).oid,
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        liveRemoteChecked: true,
        remoteCheckedAtMs: Date.now(),
        remoteCheckStale: false,
      },
      files: [],
    },
    draft: "",
    watchDegraded: false,
    ...overrides,
  };
}

function makeDiff(path: string, generation = 5): DiffResponse {
  return {
    generation,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "修改",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap",
    offset: 0,
    totalLines: 3,
    hunks: [{ index: 0, header: "@@ -1,1 +1,1 @@", complete: true, stageable: false, startLine: 0, lineCount: 3 }],
    lines: [
      { kind: "hunk", text: "@@ -1,1 +1,1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "del", text: "-const oldVal = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+const newVal = 2;", oldNo: null, newNo: 1, hunkIndex: 0 },
    ],
  };
}

let reqId = 0;
function historyProps(extra: Record<string, unknown> = {}) {
  return {
    opened: makeOpened(),
    active: true,
    filePath: null,
    disabled: false,
    nextId: () => ++reqId,
    onGeneration: vi.fn(),
    onFailure: vi.fn(),
    onFilePath: vi.fn(),
    onClearFile: vi.fn(),
    stashRecords: [],
    ...extra,
  };
}

beforeEach(() => {
  reqId = 0;
  localStorage.clear();
  resetCodePrefs();
  resetDiffPrefs();
  resetListViewPrefs();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.remoteHasCapability.mockReturnValue(true);
  mocks.remoteHasFeature.mockReturnValue(true);
  mocks.openDocumentUrl.mockResolvedValue(undefined);
  mocks.commitBranches.mockResolvedValue({ generation: 5, branches: ["main"] });
  mocks.stashState.mockResolvedValue({ generation: 5, records: [] });
  mocks.commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string | null, rel: string, gen: number) =>
    makeDiff(rel, gen),
  );
  mocks.compareFileDiff.mockImplementation(async (_repo: string, _base: string, _head: string, rel: string, gen: number) =>
    makeDiff(rel, gen),
  );
});

afterEach(() => {
  cleanup();
  document.querySelectorAll(".blame-card").forEach((node) => node.remove());
  resetDiffPrefs();
  resetListViewPrefs();
});

describe("R6/R7：多分支叠加筛选（斜杠分组、上限 32、切仓重置与旧版远端降级）", () => {
  it("多分支筛选的参数、上限与旧版远端降级", async () => {
    await runSteps([
      ["支持加载本地+远程分支、多选并传递 branches 参数、展示摘要与筛选 chip，以及一键清除", async () => {
        const c0 = makeCommit(0, { summary: "multi branch commit" });
        mocks.historyPage.mockResolvedValue({
          generation: 5,
          query: "",
          offset: 0,
          pageSize: 100,
          hasMore: false,
          state: "ok",
          commits: [c0],
          scope: "current",
          branches: ["main", "feature/a"],
          head: "main",
        });
        mocks.commitDetail.mockResolvedValue({
          generation: 5,
          commit: c0,
          body: "",
          root: false,
          merge: false,
          selectedParent: c0.parents[0],
          files: [],
        });
        const branchRecords: BranchRecord[] = [
          { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
          { name: "feature/a", remote: false, current: false, upstream: null, worktree: null },
          { name: "origin/dev", remote: true, current: false, upstream: null, worktree: null },
          { name: "origin/HEAD", remote: true, current: false, upstream: null, worktree: null },
        ];
        mocks.branchList.mockResolvedValue({ generation: 5, branches: branchRecords });

        const { rerender } = render(HistoryPanel, { props: historyProps() });
        await screen.findByText("multi branch commit");

        // 多选分支收进历史范围下拉中，不再占据独立顶栏按钮
        expect(document.querySelector("[data-history-multi-branches]")).toBeNull();
        await fireEvent.click(screen.getByRole("button", { name: "历史范围" }));
        await fireEvent.click(await screen.findByRole("option", { name: /多选分支…/ }));
        await waitFor(() => expect(mocks.branchList).toHaveBeenCalled());

        // 应忽略 origin/HEAD，并展示分组 feature 与远程分组 origin
        expect(document.querySelector('[data-multi-branch-option="origin/HEAD"]')).toBeNull();
        expect(document.querySelector('[data-multi-branch-group="feature"]')).toBeTruthy();
        const originGroup = document.querySelector<HTMLElement>('[data-multi-branch-group="origin"]')!;
        expect(originGroup).toBeTruthy();
        await fireEvent.click(originGroup);

        mocks.historyPage.mockClear();
        await fireEvent.click(document.querySelector<HTMLElement>('[data-multi-branch-option="main"]')!);
        await fireEvent.click(document.querySelector<HTMLElement>('[data-multi-branch-option="origin/dev"]')!);

        await waitFor(() =>
          expect(mocks.historyPage).toHaveBeenLastCalledWith(
            "/repo",
            "",
            0,
            5,
            expect.any(Number),
            expect.objectContaining({ branches: ["main", "origin/dev"] }),
          ),
        );

        // 历史范围触发按钮显示已选数量，筛选 chip 出现并可一键清除
        expect(screen.getByRole("button", { name: "历史范围" }).textContent).toContain("2 个分支");
        const chip = document.querySelector<HTMLElement>('[data-history-chip="branches"]');
        expect(chip?.textContent).toContain("main + origin/dev");

        await fireEvent.click(document.querySelector<HTMLElement>("[data-multi-branch-done]")!);

        // 点击筛选 chip 上的 × 清除多分支筛选
        mocks.historyPage.mockClear();
        await fireEvent.click(chip!.querySelector("button")!);
        await waitFor(() => expect(mocks.historyPage).toHaveBeenCalled());
        expect(mocks.historyPage.mock.calls.at(-1)?.[5]?.branches).toBeUndefined();
        expect(document.querySelector('[data-history-chip="branches"]')).toBeNull();

        // 重新勾选后再测试切换仓库自动重置多选分支
        await fireEvent.click(screen.getByRole("button", { name: "历史范围" }));
        await fireEvent.click(await screen.findByRole("option", { name: /多选分支…/ }));
        await waitFor(() => expect(document.querySelector('[data-multi-branch-option="main"]')).toBeTruthy());
        await fireEvent.click(document.querySelector<HTMLElement>('[data-multi-branch-option="main"]')!);
        expect(document.querySelector('[data-history-chip="branches"]')).toBeTruthy();
        await fireEvent.click(document.querySelector<HTMLElement>("[data-multi-branch-done]")!);

        // 切换仓库时重置多选分支
        mocks.historyPage.mockClear();
        await rerender(
          historyProps({
            opened: makeOpened({ summary: { name: "other", path: "/repo-b" } }),
          }),
        );
        await waitFor(() => expect(mocks.historyPage).toHaveBeenCalled());
        const lastFilters = mocks.historyPage.mock.calls.at(-1)?.[5];
        expect(lastFilters?.branches).toBeUndefined();
        expect(document.querySelector('[data-history-chip="branches"]')).toBeNull();
      }],
      ["选择超过 32 个分支时就地拦截并显示上限警示", async () => {
        const c0 = makeCommit(0, { summary: "limit test" });
        mocks.historyPage.mockResolvedValue({
          generation: 5,
          query: "",
          offset: 0,
          pageSize: 100,
          hasMore: false,
          state: "ok",
          commits: [c0],
          scope: "current",
          branches: ["main"],
          head: "main",
        });
        mocks.commitDetail.mockResolvedValue({
          generation: 5,
          commit: c0,
          body: "",
          root: false,
          merge: false,
          selectedParent: c0.parents[0],
          files: [],
        });
        const manyBranches: BranchRecord[] = Array.from({ length: 34 }, (_, idx) => ({
          name: `b-${String(idx).padStart(2, "0")}`,
          remote: false,
          current: idx === 0,
          upstream: null,
          worktree: null,
        }));
        mocks.branchList.mockResolvedValue({ generation: 5, branches: manyBranches });

        render(HistoryPanel, { props: historyProps({ branchGroups: false }) });
        await screen.findByText("limit test");

        await fireEvent.click(screen.getByRole("button", { name: "历史范围" }));
        await fireEvent.click(await screen.findByRole("option", { name: /多选分支…/ }));
        await waitFor(() => expect(document.querySelector('[data-multi-branch-option="b-00"]')).toBeTruthy());

        for (let i = 0; i < 32; i += 1) {
          await fireEvent.click(document.querySelector<HTMLElement>(`[data-multi-branch-option="b-${String(i).padStart(2, "0")}"]`)!);
        }
        expect(document.querySelector("[data-multi-branch-count]")?.textContent).toContain("已选 32 / 32");
        expect(document.querySelector("[data-multi-branch-limit-warning]")).toBeNull();

        // 尝试勾选第 33 个分支：拦截并就地提示
        await fireEvent.click(document.querySelector<HTMLElement>('[data-multi-branch-option="b-32"]')!);
        const warning = document.querySelector<HTMLElement>("[data-multi-branch-limit-warning]");
        expect(warning?.textContent).toContain("最多同时选择 32 个分支");
        expect(document.querySelector("[data-multi-branch-count]")?.textContent).toContain("已选 32 / 32");
      }],
      ["旧版远端组件缺少 history_multi_branches 特性时置灰多选分支并提示升级", async () => {
        const remoteRepo = "ssh://host1/srv/app";
        mocks.remoteHasFeature.mockImplementation((_repo: string, feature: string) => feature !== "history_multi_branches");
        const c0 = makeCommit(0, { summary: "remote commit" });
        mocks.historyPage.mockResolvedValue({
          generation: 5,
          query: "",
          offset: 0,
          pageSize: 100,
          hasMore: false,
          state: "ok",
          commits: [c0],
          scope: "current",
          branches: ["main"],
          head: "main",
        });
        mocks.commitDetail.mockResolvedValue({
          generation: 5,
          commit: c0,
          body: "",
          root: false,
          merge: false,
          selectedParent: c0.parents[0],
          files: [],
        });

        render(HistoryPanel, {
          props: historyProps({
            opened: makeOpened({ summary: { name: "app", path: remoteRepo, host: "dev@host", remotePath: "/srv/app" } }),
          }),
        });
        await screen.findByText("remote commit");

        await fireEvent.click(screen.getByRole("button", { name: "历史范围" }));
        const multiOption = await screen.findByRole("option", { name: /多选分支…/ });
        expect(multiOption.getAttribute("aria-disabled")).toBe("true");
        expect(multiOption.getAttribute("title")).toContain("远端组件版本过旧，请升级后使用");
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
});

describe("R6：一键定位 HEAD（已加载定位、筛选隐藏横幅+清除并定位、空仓库置灰）", () => {
  it("HEAD 被筛选隐藏或折叠时能定位，空仓库不可用", async () => {
    await runSteps([
      ["HEAD 被搜索筛选隐藏时展示提示横幅并支持一键清除筛选并定位 HEAD", async () => {
        const c0 = makeCommit(0, { summary: "head commit" });
        const c1 = makeCommit(1, { summary: "needle match" });
        mocks.historyPage.mockImplementation(async (_repo: string, q: string) => ({
          generation: 5,
          query: q,
          offset: 0,
          pageSize: 100,
          hasMore: false,
          state: "ok",
          commits: q ? [c1] : [c0, c1],
          scope: "current",
          branches: ["main"],
          head: "main",
        }));
        mocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
          generation: 5,
          commit: oid === c0.oid ? c0 : c1,
          body: "",
          root: false,
          merge: false,
          selectedParent: null,
          files: [],
        }));

        mocks.branchList.mockResolvedValue({ generation: 5, branches: [
          { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
          { name: "release", remote: false, current: false, upstream: null, worktree: null },
        ] });
        let restore!: () => void;
        const before = vi.fn(() => { restore = view.component.bookmark(); });
        const view = render(HistoryPanel, { props: historyProps({ searchQuery: "needle", onBeforeJump: before }) });
        await screen.findByRole("heading", { name: "needle match" });
        await fireEvent.click(screen.getByRole("button", { name: "历史范围" }));
        await fireEvent.click(await screen.findByRole("option", { name: /多选分支…/ }));
        await waitFor(() => expect(document.querySelector('[data-multi-branch-option="release"]')).toBeTruthy());
        await fireEvent.click(document.querySelector('[data-multi-branch-option="release"]')!);
        await fireEvent.click(document.querySelector('[data-multi-branch-done]')!);

        await fireEvent.click(screen.getByRole("button", { name: "更多历史工具" }));
        await fireEvent.click(await screen.findByRole("menuitem", { name: /定位到 HEAD/ }));
        const banner = await screen.findByText("当前 HEAD 被筛选条件隐藏");
        expect(banner).toBeTruthy();

        await fireEvent.click(screen.getByRole("button", { name: "清除筛选并定位 HEAD" }));
        await screen.findByRole("heading", { name: "head commit" });
        expect(document.querySelector("[data-history-head-notice]")).toBeNull();
        expect(before).toHaveBeenCalledTimes(1);
        restore();
        await screen.findByRole("heading", { name: "needle match" });
        expect(mocks.historyPage).toHaveBeenLastCalledWith("/repo", "needle", 0, 5, expect.any(Number), { branches: ["release"] });
        expect(document.querySelector('[data-history-chip="branches"]')?.textContent).toContain("release");
      }],
      ["空仓库 / unborn HEAD 时定位到 HEAD 置灰并说明原因", async () => {
        const emptyOpened = makeOpened({
          snapshot: {
            generation: 5,
            branch: {
              name: "main",
              detached: false,
              unborn: true,
              headOid: null,
              upstream: null,
              ahead: null,
              behind: null,
              liveRemoteChecked: false,
              remoteCheckedAtMs: null,
              remoteCheckStale: false,
            },
            files: [],
          },
        });
        mocks.historyPage.mockResolvedValue({
          generation: 5,
          query: "",
          offset: 0,
          pageSize: 100,
          hasMore: false,
          state: "empty_repository",
          commits: [],
          scope: "current",
          branches: [],
          head: null,
        });

        render(HistoryPanel, { props: historyProps({ opened: emptyOpened }) });
        await fireEvent.click(screen.getByRole("button", { name: "更多历史工具" }));
        const item = await screen.findByRole("menuitem", { name: /定位到 HEAD/ });
        expect(item.getAttribute("aria-disabled")).toBe("true");
        expect(item.textContent).toContain("当前仓库还没有提交");
      }],
      ["HEAD 位于已折叠的合并支线内时，定位到 HEAD 自动展开该支线并选中 HEAD；手动切回范围自动清除外部引用聚焦", async () => {
        const cMerge = makeCommit(0, {
          summary: "merge feature into main",
          parents: [makeCommit(2).oid, makeCommit(1).oid],
          labels: [{ name: "main", kind: "branch", current: false }],
        });
        const cHeadOnSide = makeCommit(1, {
          summary: "head commit on feature branch",
          parents: [makeCommit(3).oid],
          labels: [{ name: "feature/head", kind: "branch", current: true }],
        });
        const cMain = makeCommit(2, {
          summary: "mainline commit",
          parents: [makeCommit(3).oid],
        });
        const cBase = makeCommit(3, {
          summary: "base commit",
          parents: [],
        });

        mocks.historyPage.mockResolvedValue({
          generation: 5,
          query: "",
          offset: 0,
          pageSize: 100,
          hasMore: false,
          state: "ok",
          commits: [cMerge, cHeadOnSide, cMain, cBase],
          scope: "all",
          branches: ["main", "feature/head"],
          head: "feature/head",
        });
        mocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => {
          const target = [cMerge, cHeadOnSide, cMain, cBase].find((item) => item.oid === oid) ?? cMerge;
          return {
            generation: 5,
            commit: target,
            body: target.summary,
            root: target.parents.length === 0,
            merge: target.parents.length > 1,
            selectedParent: target.parents[0] ?? null,
            files: [],
          };
        });

        const onClearExternalRefFilter = vi.fn();
        const openedWithSideHead = makeOpened({
          snapshot: {
            ...makeOpened().snapshot,
            branch: {
              ...makeOpened().snapshot.branch,
              name: "feature/head",
              headOid: cHeadOnSide.oid,
            },
          },
        });

        const { container, rerender } = render(HistoryPanel, {
          props: historyProps({
            opened: openedWithSideHead,
            wideCanvas: true,
            jumpHeadRequest: 0,
            externalRefFilter: { kind: "branch", name: "main", serial: 1 },
            onClearExternalRefFilter,
          }),
        });

        await screen.findByText("head commit on feature branch");
        // 折叠合并提交，此时 HEAD 所在的 cHeadOnSide 被收起
        await fireEvent.click(container.querySelector<HTMLButtonElement>(`[data-merge-collapse="${cMerge.oid}"]`)!);
        expect(container.querySelectorAll(".history-row.wide-row").length).toBe(3);

        // 触发定位到 HEAD：自动展开被折叠的合并支线并选中 HEAD
        await rerender(
          historyProps({
            opened: openedWithSideHead,
            wideCanvas: true,
            jumpHeadRequest: 1,
            externalRefFilter: { kind: "branch", name: "main", serial: 1 },
            onClearExternalRefFilter,
          }),
        );
        await screen.findByRole("heading", { name: "head commit on feature branch" });
        expect(container.querySelectorAll(".history-row.wide-row").length).toBe(4);

        // 手动在历史范围选择器切回当前分支时同步清除外部引用聚焦
        await fireEvent.click(screen.getByRole("button", { name: "历史范围" }));
        await fireEvent.click(await screen.findByRole("option", { name: /当前分支/ }));
        expect(onClearExternalRefFilter).toHaveBeenCalledTimes(1);
        expect(container.querySelector("[data-history-external-ref]")).toBeNull();
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
});
