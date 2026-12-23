import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AutolinkRule,
  BlameCommit,
  BlameView,
  BranchRecord,
  CommitBrief,
  CommitDetail,
  CommitFileChange,
  DiffResponse,
  HistoryCommit,
  OpenedRepository,
  TagRecord,
  TaskReview,
} from "../src/lib/types";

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
import { resetDiffPrefs, setContextLines } from "../src/lib/diff-prefs.svelte";
import { listViewPrefs, resetListViewPrefs } from "../src/lib/list-view-prefs.svelte";
import BlamePane from "../src/lib/components/BlamePane.svelte";
import CommitBriefList from "../src/lib/components/CommitBriefList.svelte";
import CompareModal from "../src/lib/components/CompareModal.svelte";
import HistoryPanel from "../src/lib/components/HistoryPanel.svelte";
import TagDetail from "../src/lib/components/TagDetail.svelte";
import ReviewWorkbench from "../src/lib/components/review/ReviewWorkbench.svelte";

const AUTOLINK_RULES: AutolinkRule[] = [
  {
    id: "rule-jira",
    pattern: "PROJ-",
    urlTemplate: "https://tracker.example.com/browse/PROJ-{num}",
    enabled: true,
  },
  {
    id: "rule-gh",
    pattern: "#",
    urlTemplate: "https://github.com/acme/repo/issues/{num}",
    enabled: true,
  },
];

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

describe("R1：HistoryPanel 嵌套目录树视图（单提交与多提交）", () => {
  const treeFiles: CommitFileChange[] = [
    { path: "src/lib/components/Alpha.svelte", originalPath: null, status: "modified", additions: 3, deletions: 1 },
    { path: "src/lib/components/Beta.svelte", originalPath: null, status: "added", additions: 5, deletions: 0 },
    { path: "src/lib/api.ts", originalPath: null, status: "modified", additions: 2, deletions: 0 },
    { path: "README.md", originalPath: null, status: "modified", additions: 1, deletions: 1 },
  ];

  it("单提交文件清单默认保持平铺，切到嵌套目录树后持久化偏好、压缩单链目录并支持全部折叠/展开与键盘树导航", async () => {
    const c0 = makeCommit(0, { summary: "tree test" });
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
    const detail: CommitDetail = {
      generation: 5,
      commit: c0,
      body: "",
      root: false,
      merge: false,
      selectedParent: c0.parents[0],
      files: treeFiles,
    };
    mocks.commitDetail.mockResolvedValue(detail);

    const { container } = render(HistoryPanel, { props: historyProps() });
    await screen.findByRole("heading", { name: "tree test" });

    // 默认平铺
    expect(listViewPrefs.historyMode).toBe("flat");
    expect(container.querySelectorAll("[data-tree-dir]").length).toBe(0);

    // 切换到目录树（平铺 / 目录二合一）
    const viewGroup = screen.getByRole("group", { name: "文件排列" });
    expect(within(viewGroup).getAllByRole("button")).toHaveLength(2);
    const treeBtn = within(viewGroup).getByRole("button", { name: "目录" });
    await fireEvent.click(treeBtn);
    expect(listViewPrefs.historyMode).toBe("tree");

    // 单链目录 src/lib 压缩展示，components 嵌套其下（depth 1）
    const srcLibDir = container.querySelector<HTMLElement>('[data-tree-dir="src/lib"]');
    const compDir = container.querySelector<HTMLElement>('[data-tree-dir="src/lib/components"]');
    expect(srcLibDir).toBeTruthy();
    expect(srcLibDir?.dataset.treeDepth).toBe("0");
    expect(compDir).toBeTruthy();
    expect(compDir?.dataset.treeDepth).toBe("1");
    expect(compDir?.style.paddingLeft).toContain("12px");

    // 全部折叠与全部展开
    await fireEvent.click(container.querySelector<HTMLElement>("[data-history-collapse-all]")!);
    expect(container.querySelector('[data-tree-dir="src/lib/components"]')).toBeNull();
    expect(container.querySelectorAll(".history-files .file-row").length).toBe(1); // 仅根目录 README.md 可见

    await fireEvent.click(container.querySelector<HTMLElement>("[data-history-expand-all]")!);
    expect(container.querySelector('[data-tree-dir="src/lib/components"]')).toBeTruthy();
    expect(container.querySelectorAll(".history-files .file-row").length).toBe(4);

    // 键盘导航：在文件列表内按 ArrowLeft 折叠目录，ArrowDown 跳过已折叠子树，ArrowRight 展开目录并进入首子项
    const fileList = container.querySelector<HTMLElement>(".history-files")!;
    await fireEvent.keyDown(fileList, { key: "Home" }); // 焦到 src/lib 目录
    expect(container.querySelector('[data-tree-dir="src/lib"]')?.classList.contains("focused")).toBe(true);
    await fireEvent.keyDown(fileList, { key: "ArrowLeft" }); // 折叠 src/lib
    expect(container.querySelector('[data-tree-dir="src/lib/components"]')).toBeNull();
    await fireEvent.keyDown(fileList, { key: "ArrowDown" }); // 跳过折叠子树，直接落到 README.md
    await waitFor(() =>
      expect(mocks.commitFileDiff.mock.calls.at(-1)?.[3]).toBe("README.md"),
    );
    await fireEvent.keyDown(fileList, { key: "ArrowUp" }); // 回到折叠的 src/lib
    await fireEvent.keyDown(fileList, { key: "ArrowRight" }); // 展开 src/lib
    expect(container.querySelector('[data-tree-dir="src/lib/components"]')).toBeTruthy();
    await fireEvent.keyDown(fileList, { key: "ArrowRight" }); // 进入首个子项 components
    expect(container.querySelector('[data-tree-dir="src/lib/components"]')?.classList.contains("focused")).toBe(true);
  });

  it("多提交净变更文件清单同样支持嵌套目录树与全部折叠/展开", async () => {
    const c0 = makeCommit(0, { summary: "newest" });
    const c1 = makeCommit(1, { summary: "older" });
    mocks.historyPage.mockResolvedValue({
      generation: 5,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c1],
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
      files: treeFiles,
    });
    mocks.compareFiles.mockResolvedValue({
      generation: 5,
      base: c1.parents[0],
      head: c0.oid,
      files: treeFiles,
    });

    const { container } = render(HistoryPanel, { props: historyProps() });
    await screen.findByText("newest");

    // Shift+点击多选两个提交
    const secondRow = screen.getByRole("option", { name: /older/ });
    await fireEvent.click(secondRow, { shiftKey: true });
    await waitFor(() => expect(mocks.compareFiles).toHaveBeenCalled());

    const unionViewGroup = screen.getByRole("group", { name: "最终变更文件排列" });
    expect(within(unionViewGroup).getAllByRole("button")).toHaveLength(2);
    const unionTreeBtn = within(unionViewGroup).getByRole("button", { name: "目录" });
    await fireEvent.click(unionTreeBtn);

    expect(container.querySelector('.history-union-files [data-tree-dir="src/lib"]')).toBeTruthy();
    expect(container.querySelector('.history-union-files [data-tree-dir="src/lib/components"]')).toBeTruthy();

    await fireEvent.click(container.querySelector<HTMLElement>("[data-history-union-collapse-all]")!);
    expect(container.querySelector('.history-union-files [data-tree-dir="src/lib/components"]')).toBeNull();
    await fireEvent.click(container.querySelector<HTMLElement>("[data-history-union-expand-all]")!);
    expect(container.querySelector('.history-union-files [data-tree-dir="src/lib/components"]')).toBeTruthy();
  });
});

describe("R6/R7：多分支叠加筛选（斜杠分组、上限 32、切仓重置与旧版远端降级）", () => {
  it("支持加载本地+远程分支、多选并传递 branches 参数、展示摘要与筛选 chip，以及一键清除", async () => {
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
  });

  it("选择超过 32 个分支时就地拦截并显示上限警示", async () => {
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
  });

  it("旧版远端组件缺少 history_multi_branches 特性时置灰多选分支并提示升级", async () => {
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
  });
});

describe("R6：一键定位 HEAD（已加载定位、筛选隐藏横幅+清除并定位、空仓库置灰）", () => {
  it("HEAD 已在列表中时点击按钮或收到 jumpHeadRequest 立即选中并更新详情", async () => {
    const c0 = makeCommit(0, { summary: "head commit" });
    const c1 = makeCommit(1, { summary: "older commit" });
    mocks.historyPage.mockResolvedValue({
      generation: 5,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c1],
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    mocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 5,
      commit: oid === c0.oid ? c0 : c1,
      body: "",
      root: false,
      merge: false,
      selectedParent: null,
      files: [],
    }));

    const { rerender } = render(HistoryPanel, { props: historyProps({ jumpHeadRequest: 0 }) });
    await screen.findByRole("heading", { name: "head commit" });

    // 先选中较旧提交
    await fireEvent.click(screen.getByRole("option", { name: /older commit/ }));
    await screen.findByRole("heading", { name: "older commit" });

    // 定位到 HEAD 收进「更多历史工具」菜单，不再占据搜索栏独立按钮
    expect(document.querySelector("[data-history-jump-head]")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "更多历史工具" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /定位到 HEAD/ }));
    await screen.findByRole("heading", { name: "head commit" });

    // 再次选旧提交，通过 jumpHeadRequest prop 触发定位
    await fireEvent.click(screen.getByRole("option", { name: /older commit/ }));
    await screen.findByRole("heading", { name: "older commit" });
    await rerender(historyProps({ jumpHeadRequest: 1 }));
    await screen.findByRole("heading", { name: "head commit" });

    // 切换仓库重置 jumpHeadRequest=0 后，再次从 1 开始递增仍应正常定位 HEAD
    await rerender(historyProps({ jumpHeadRequest: 0 }));
    await fireEvent.click(screen.getByText("older commit"));
    await screen.findByRole("heading", { name: "older commit" });
    await rerender(historyProps({ jumpHeadRequest: 1 }));
    await screen.findByRole("heading", { name: "head commit" });
  });

  it("HEAD 被搜索筛选隐藏时展示提示横幅并支持一键清除筛选并定位 HEAD", async () => {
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
  });

  it("空仓库 / unborn HEAD 时定位到 HEAD 置灰并说明原因", async () => {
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
  });
});

describe("R2/R7：HistoryPanel、CompareModal 与 ReviewWorkbench 透传 Diff 算法与上下文", () => {
  it("HistoryPanel 在 diffAlgorithm 或 contextLines 变化时重新读取提交差异，旧版远端缺少 diff_options 时回退默认", async () => {
    const c0 = makeCommit(0, { summary: "diff opts" });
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
      files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 1 }],
    });

    const { rerender } = render(HistoryPanel, { props: historyProps({ diffAlgorithm: "myers" }) });
    await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalled());
    expect(mocks.commitFileDiff.mock.calls.at(-1)?.length).toBe(8);

    mocks.commitFileDiff.mockClear();
    setContextLines(6);
    await rerender(historyProps({ diffAlgorithm: "histogram" }));
    await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalled());
    const lastCall = mocks.commitFileDiff.mock.calls.at(-1)!;
    expect(lastCall[8]).toBe(6);
    expect(lastCall[10]).toBe("histogram");

    // 模拟旧版远端不支持 diff_options：回退默认 8 参
    mocks.remoteHasFeature.mockImplementation((_repo: string, feature: string) => feature !== "diff_options");
    mocks.commitFileDiff.mockClear();
    await rerender(
      historyProps({
        opened: makeOpened({ summary: { name: "app", path: "ssh://host1/srv/app" } }),
        diffAlgorithm: "patience",
      }),
    );
    await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalled());
    expect(mocks.commitFileDiff.mock.calls.at(-1)?.length).toBe(8);
  });

  it("CompareModal 透传 diffAlgorithm 与 contextLines 并响应变化重读差异", async () => {
    const OID_A = "1".repeat(40);
    const OID_B = "2".repeat(40);
    mocks.branchList.mockResolvedValue({
      generation: 5,
      branches: [
        { name: "main", remote: false, current: true, upstream: null, worktree: null, targetOid: OID_A },
        { name: "feat", remote: false, current: false, upstream: null, worktree: null, targetOid: OID_B },
      ],
    });
    mocks.tagState.mockResolvedValue({ generation: 5, tags: [], snapshot: makeOpened().snapshot });
    mocks.compareFiles.mockResolvedValue({
      generation: 5,
      base: OID_A,
      head: OID_B,
      files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 1 }],
    });

    const baseProps = {
      opened: makeOpened(),
      initialBase: { kind: "local" as const, name: "main", oid: OID_A },
      initialHead: { kind: "local" as const, name: "feat", oid: OID_B },
      nextId: () => ++reqId,
      onGeneration: vi.fn(),
      onClose: vi.fn(),
    };
    const { rerender } = render(CompareModal, { props: { ...baseProps, diffAlgorithm: "myers" } });
    await waitFor(() => expect(mocks.compareFileDiff).toHaveBeenCalled());
    expect(mocks.compareFileDiff.mock.calls.at(-1)?.length).toBe(8);

    mocks.compareFileDiff.mockClear();
    setContextLines(15);
    await rerender({ ...baseProps, diffAlgorithm: "patience" });
    await waitFor(() => expect(mocks.compareFileDiff).toHaveBeenCalled());
    const call = mocks.compareFileDiff.mock.calls.at(-1)!;
    expect(call[8]).toBe(15);
    expect(call[10]).toBe("patience");
  });

  it("ReviewWorkbench 透传 diffAlgorithm 与 contextLines 到任务差异读取", async () => {
    const BASE = "1".repeat(40);
    const HEAD = "2".repeat(40);
    const review: TaskReview = {
      generation: 5,
      worktree: "/repo",
      baselineRef: BASE,
      baselineOid: BASE,
      headOid: HEAD,
      branch: makeOpened().snapshot.branch,
      commits: [],
      commitCount: 1,
      commitsTruncated: false,
      files: [{ path: "src/a.ts", originalPath: null, status: "modified", additions: 1, deletions: 1 }],
      filesTotal: 1,
      filesTruncated: false,
      additions: 1,
      deletions: 1,
      dirty: false,
      untrackedFiles: 0,
      conflicted: false,
      empty: false,
      rangeVersion: "rv-1",
      message: "ok",
    };
    mocks.taskReview.mockResolvedValue(review);
    mocks.loadTaskDiff.mockResolvedValue(makeDiff("src/a.ts", 5));

    setContextLines(6);
    render(ReviewWorkbench, {
      props: {
        opened: makeOpened(),
        request: { baseline: BASE, origin: "cliora", nonce: 1 },
        nextId: () => ++reqId,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
        diffAlgorithm: "histogram",
      },
    });

    await waitFor(() => expect(mocks.loadTaskDiff).toHaveBeenCalled());
    const call = mocks.loadTaskDiff.mock.calls.at(-1)!;
    expect(call[9]).toBe(6);
    expect(call[11]).toBe("histogram");
  });
});

describe("R5：跨视图提交说明自动链接（HistoryPanel / TagDetail / CompareModal / CommitBriefList / BlamePane）", () => {
  it("HistoryPanel 在列表行摘要（含搜索高亮）、详情标题、详情正文与多选摘要中渲染外链且点击不误触行切换", async () => {
    const c0 = makeCommit(0, { summary: "fix: resolve PROJ-42 timeout" });
    const c1 = makeCommit(1, { summary: "feat: close #99 issue" });
    mocks.historyPage.mockResolvedValue({
      generation: 5,
      query: "timeout",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c1],
      scope: "current",
      branches: ["main"],
      head: "main",
    });
    mocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 5,
      commit: oid === c0.oid ? c0 : c1,
      body: oid === c0.oid ? "fix: resolve PROJ-42 timeout\n\nSee also #77 for details." : "feat: close #99 issue",
      root: false,
      merge: false,
      selectedParent: null,
      files: [],
    }));
    mocks.compareFiles.mockResolvedValue({ generation: 5, base: c1.parents[0], head: c0.oid, files: [] });

    const { container } = render(HistoryPanel, {
      props: historyProps({ autolinkRules: AUTOLINK_RULES, searchQuery: "timeout" }),
    });
    await screen.findByRole("heading", { name: /PROJ-42/ });

    // 列表行摘要同时保留搜索高亮与自动链接
    const row0 = container.querySelector<HTMLElement>(`#history-commit-${c0.oid}`)!;
    expect(row0.querySelector("mark")?.textContent).toBe("timeout");
    expect(row0.querySelector('a.autolink[data-autolink-url="https://tracker.example.com/browse/PROJ-42"]')).toBeTruthy();

    // 点击第二条提交行的自动链接 #99：调用 openDocumentUrl，不切换当前选中的第一条提交
    const row1Link = container.querySelector<HTMLAnchorElement>(
      `#history-commit-${c1.oid} a.autolink[data-autolink-url="https://github.com/acme/repo/issues/99"]`,
    )!;
    expect(row1Link).toBeTruthy();
    await fireEvent.click(row1Link);
    expect(mocks.openDocumentUrl).toHaveBeenCalledWith("https://github.com/acme/repo/issues/99");
    expect(row0.getAttribute("aria-selected")).toBe("true");

    // 详情标题与正文均包含自动链接
    expect(container.querySelector('.commit-title a.autolink[data-autolink-url="https://tracker.example.com/browse/PROJ-42"]')).toBeTruthy();
    expect(container.querySelector('.commit-body a.autolink[data-autolink-url="https://github.com/acme/repo/issues/77"]')).toBeTruthy();

    // 多选提交摘要也渲染自动链接且点击不退出多选
    await fireEvent.click(container.querySelector<HTMLElement>(`#history-commit-${c1.oid}`)!, { shiftKey: true });
    await waitFor(() => expect(container.querySelector(".union-commits")).toBeTruthy());
    const unionLink = container.querySelector<HTMLAnchorElement>(
      '.union-commit-summary a.autolink[data-autolink-url="https://github.com/acme/repo/issues/99"]',
    )!;
    expect(unionLink).toBeTruthy();
    await fireEvent.click(unionLink);
    expect(mocks.openDocumentUrl).toHaveBeenLastCalledWith("https://github.com/acme/repo/issues/99");
    expect(container.querySelector(".union-commits")).toBeTruthy();
  });

  it("TagDetail 在目标提交摘要、附注与区间提交列表中渲染自动链接且点击不触发打开历史", async () => {
    const c0 = makeCommit(0, { summary: "fix: patch PROJ-101" });
    const tag: TagRecord = {
      name: "v1.2.0",
      targetOid: c0.oid,
      message: "Release for PROJ-100",
      body: "Includes #55 fix",
      createdAt: 1_700_000_000,
      annotated: true,
      commitSubject: "chore: release #55",
      commitAuthor: "Alice",
      committedAt: 1_700_000_000,
    };
    mocks.tagRange.mockResolvedValue({
      generation: 5,
      headOid: c0.oid,
      baseOid: null,
      total: 1,
      offset: 0,
      pageSize: 50,
      hasMore: false,
      commits: [c0],
      inCurrentBranch: true,
    });
    mocks.compareFilesPage.mockResolvedValue({
      generation: 5,
      base: null,
      head: c0.oid,
      files: [],
      total: 0,
      offset: 0,
      limit: 1000,
      hasMore: false,
      renameDetection: true,
    });
    const onOpenHistory = vi.fn();

    const { container } = render(TagDetail, {
      props: {
        opened: makeOpened(),
        tag,
        previous: null,
        remote: "origin",
        status: { label: "已同步", tone: "ok", title: "已同步", canPush: false },
        blocked: false,
        writing: false,
        readBlocked: false,
        copied: null,
        nextId: () => ++reqId,
        onOpenHistory,
        onPush: vi.fn(),
        onCopyName: vi.fn(),
        onCopyOid: vi.fn(),
        onMore: vi.fn(),
        autolinkRules: AUTOLINK_RULES,
      },
    });

    expect(container.querySelector('[data-tag-commit-subject] a.autolink[data-autolink-url="https://github.com/acme/repo/issues/55"]')).toBeTruthy();
    expect(container.querySelector('[data-tag-note] a.autolink[data-autolink-url="https://tracker.example.com/browse/PROJ-100"]')).toBeTruthy();

    const rowLink = await waitFor(() => {
      const node = container.querySelector<HTMLAnchorElement>('.tcr-summary a.autolink[data-autolink-url="https://tracker.example.com/browse/PROJ-101"]');
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.click(rowLink);
    expect(mocks.openDocumentUrl).toHaveBeenCalledWith("https://tracker.example.com/browse/PROJ-101");
    expect(onOpenHistory).not.toHaveBeenCalled();
  });

  it("CompareModal、CommitBriefList 与 BlamePane 均正确渲染可点击的自动链接", async () => {
    // 1. CommitBriefList
    const briefs: CommitBrief[] = [
      { oid: "1".repeat(40), summary: "fix: handle PROJ-77 edge case", authorName: "Bob", authoredAt: 1_700_000_000 },
    ];
    const briefView = render(CommitBriefList, {
      props: { label: "将推送", commits: briefs, truncated: false, autolinkRules: AUTOLINK_RULES },
    });
    const briefLink = briefView.container.querySelector<HTMLAnchorElement>(
      '.fp-summary a.autolink[data-autolink-url="https://tracker.example.com/browse/PROJ-77"]',
    )!;
    expect(briefLink).toBeTruthy();
    await fireEvent.click(briefLink);
    expect(mocks.openDocumentUrl).toHaveBeenCalledWith("https://tracker.example.com/browse/PROJ-77");
    briefView.unmount();

    // 2. CompareModal
    const OID_A = "1".repeat(40);
    const OID_B = "2".repeat(40);
    mocks.branchList.mockResolvedValue({ generation: 5, branches: [] });
    mocks.tagState.mockResolvedValue({ generation: 5, tags: [], snapshot: makeOpened().snapshot });
    mocks.compareFiles.mockResolvedValue({
      generation: 5,
      base: OID_A,
      head: OID_B,
      files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    });
    const compareView = render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "commit", name: "1111111 base PROJ-10", oid: OID_A },
        initialHead: { kind: "commit", name: "2222222 head #20", oid: OID_B },
        nextId: () => ++reqId,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
        autolinkRules: AUTOLINK_RULES,
      },
    });
    const scopeLink = await waitFor(() => {
      const node = compareView.container.querySelector<HTMLAnchorElement>(
        '.merge-detail-scope a.autolink[data-autolink-url="https://github.com/acme/repo/issues/20"]',
      );
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.click(scopeLink);
    expect(mocks.openDocumentUrl).toHaveBeenCalledWith("https://github.com/acme/repo/issues/20");
    compareView.unmount();

    // 3. BlamePane
    const blameCommit: BlameCommit = {
      oid: "b".repeat(40),
      author: "Bob",
      authorMail: "bob@example.com",
      authorTime: 1_700_000_000,
      summary: "fix: blame PROJ-88",
      uncommitted: false,
      boundary: false,
      previousPath: null,
      previousOid: null,
      previousFile: null,
    };
    const blameResult: BlameView = {
      blame: {
        generation: 5,
        path: "src/a.ts",
        lines: 2,
        commits: [blameCommit],
        ranges: [{ start: 1, count: 2, commit: 0, origStart: 1 }],
      },
      text: ["line 1", "line 2"],
      revision: null,
      ignoreRevsAvailable: false,
      options: { ignoreWhitespace: false, detectMoves: false, ignoreRevs: false },
    };
    mocks.blameView.mockResolvedValue(blameResult);
    mocks.commitDetail.mockResolvedValue({ body: "fix: blame PROJ-88\n\nRefs #303" });

    const blameRendered = render(BlamePane, {
      props: {
        repository: "/repo",
        path: "src/a.ts",
        revision: null,
        line: 1,
        generation: 5,
        nextId: () => ++reqId,
        onGeneration: vi.fn(),
        autolinkRules: AUTOLINK_RULES,
      },
    });
    await waitFor(() => expect(blameRendered.container.querySelector('.blame-line.cursor[data-line="1"]')).toBeTruthy());
    await fireEvent.keyDown(blameRendered.container.querySelector(".blame-scroll")!, { key: "Enter" });

    const card = await waitFor(() => {
      const node = document.querySelector<HTMLElement>(".blame-card");
      expect(node).toBeTruthy();
      return node!;
    });
    const cardSummaryLink = card.querySelector<HTMLAnchorElement>(
      '.blame-card-summary a.autolink[data-autolink-url="https://tracker.example.com/browse/PROJ-88"]',
    )!;
    expect(cardSummaryLink).toBeTruthy();
    const cardBodyLink = await waitFor(() => {
      const node = card.querySelector<HTMLAnchorElement>(
        '.blame-card-body a.autolink[data-autolink-url="https://github.com/acme/repo/issues/303"]',
      );
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.click(cardBodyLink);
    expect(mocks.openDocumentUrl).toHaveBeenCalledWith("https://github.com/acme/repo/issues/303");
  });
});

describe("R5/R6：宽画布模式下的定位到 HEAD 与外部引用筛选清除联动", () => {
  it("HEAD 位于已折叠的合并支线内时，定位到 HEAD 自动展开该支线并选中 HEAD；手动切回范围自动清除外部引用聚焦", async () => {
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
  });
});
