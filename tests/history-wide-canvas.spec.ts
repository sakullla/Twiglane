import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildHistoryGraph,
  collapseMergeCommits,
  wideGraphMaxLanes,
  GRAPH_WIDE_MAX_LANES,
  type GraphCommit,
} from "../src/lib/history-graph";
import type { CommitDetail, DiffResponse, HistoryCommit, OpenedRepository } from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  historyPage: vi.fn(),
  fileHistory: vi.fn(),
  branchList: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  commitBranches: vi.fn(),
  compareFiles: vi.fn(),
  compareFileDiff: vi.fn(),
  stashState: vi.fn(),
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
import HistoryPanel, { type HistoryExternalRefFilter } from "../src/lib/components/HistoryPanel.svelte";

function makeOid(tag: string): string {
  const hex = Array.from(tag)
    .map((ch) => ch.charCodeAt(0).toString(16).padStart(2, "0"))
    .join("");
  return (hex + "0".repeat(40)).slice(0, 40);
}

function makeCommit(
  oid: string,
  parents: string[],
  summary: string,
  extra: Partial<HistoryCommit> = {},
): HistoryCommit {
  return {
    oid,
    parents,
    summary,
    authorName: "Alice",
    authorEmail: "alice@example.com",
    authoredAt: 1_700_000_000,
    labels: [],
    ...extra,
  };
}

function makeOpened(headOid: string, overrides: Partial<OpenedRepository> = {}): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 7,
    snapshot: {
      generation: 7,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid,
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

function makeDiff(rel: string, generation = 7): DiffResponse {
  return {
    generation,
    path: rel,
    staged: false,
    binary: false,
    text: null,
    summary: "修改",
    additions: 1,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    offset: 0,
    totalLines: 2,
    hunks: [{ index: 0, header: "@@ -1,0 +1,1 @@", complete: true, stageable: false, startLine: 0, lineCount: 2 }],
    lines: [
      { kind: "hunk", text: "@@ -1,0 +1,1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+hello", oldNo: null, newNo: 1, hunkIndex: 0 },
    ],
  };
}

let reqId = 0;
function panelProps(headOid: string, extra: Record<string, unknown> = {}) {
  return {
    opened: makeOpened(headOid),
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

function expectGraphContinuous(commits: GraphCommit[], graph: ReturnType<typeof buildHistoryGraph>) {
  expect(graph.rows).toHaveLength(commits.length);
  graph.rows.forEach((row, index) => {
    expect(row.oid).toBe(commits[index].oid);
    for (const seg of row.segments) {
      expect(seg.from).toBeGreaterThanOrEqual(0);
      expect(seg.to).toBeGreaterThanOrEqual(0);
      expect(seg.from).toBeLessThan(row.lanes);
      expect(seg.to).toBeLessThan(row.lanes);
      if (seg.kind === "pass") expect(seg.from).toBe(seg.to);
      if (seg.kind === "merge") expect(seg.to).toBe(row.lane);
      if (seg.kind === "branch" || seg.kind === "outside") expect(seg.from).toBe(row.lane);
    }
  });
}

describe("R5：history-graph 合并提交支线折叠与宽画布动态泳道上限", () => {
  it("准确折叠合并提交的独占支线并保持折叠后泳道连续无断头", () => {
    const commits: GraphCommit[] = [
      { oid: "merge", parents: ["main1", "side1"] },
      { oid: "side1", parents: ["side2"] },
      { oid: "side2", parents: ["base"] },
      { oid: "main1", parents: ["base"] },
      { oid: "base", parents: ["root"] },
      { oid: "root", parents: [] },
    ];

    const uncollapsed = collapseMergeCommits(commits, []);
    expect(uncollapsed.commits.map((c) => c.oid)).toEqual(["merge", "side1", "side2", "main1", "base", "root"]);
    expect(uncollapsed.collapsibleCounts.get("merge")).toBe(2);
    expect(uncollapsed.collapsed.size).toBe(0);

    const folded = collapseMergeCommits(commits, ["merge"]);
    expect(folded.commits.map((c) => c.oid)).toEqual(["merge", "main1", "base", "root"]);
    expect([...folded.hiddenOids]).toEqual(["side1", "side2"]);
    expect(folded.collapsed.get("merge")).toEqual({
      oid: "merge",
      hiddenCount: 2,
      hiddenOids: ["side1", "side2"],
    });
    // 修正后父指针收拢回主线第一父提交，不留下断头 outside 短尾或多余空泳道
    expect(folded.graphCommits[0]).toEqual({ oid: "merge", parents: ["main1"] });

    const graph = buildHistoryGraph(folded.graphCommits);
    expectGraphContinuous(folded.graphCommits, graph);
    expect(graph.lanes).toBe(1);
    expect(graph.rows.every((row) => row.lane === 0)).toBe(true);
    expect(graph.rows.every((row) => row.segments.every((seg) => seg.kind !== "outside"))).toBe(true);
  });

  it("反例保护：外部其他分支引用支线提交时不隐藏共享节点，且修正连线不断头", () => {
    // otherTip 分叉自 side2，因此只有 side1 独占于 merge，side2 必须保留
    const partialShared: GraphCommit[] = [
      { oid: "otherTip", parents: ["side2"] },
      { oid: "merge", parents: ["main1", "side1"] },
      { oid: "side1", parents: ["side2"] },
      { oid: "side2", parents: ["base"] },
      { oid: "main1", parents: ["base"] },
      { oid: "base", parents: [] },
    ];

    const folded = collapseMergeCommits(partialShared, ["merge"]);
    expect(folded.collapsibleCounts.get("merge")).toBe(1);
    expect(folded.commits.map((c) => c.oid)).toEqual(["otherTip", "merge", "side2", "main1", "base"]);
    expect([...folded.hiddenOids]).toEqual(["side1"]);
    expect(folded.graphCommits.find((c) => c.oid === "merge")?.parents).toEqual(["main1", "side2"]);

    const graph = buildHistoryGraph(folded.graphCommits);
    expectGraphContinuous(folded.graphCommits, graph);
    expect(graph.rows.every((row) => row.segments.every((seg) => seg.kind !== "outside"))).toBe(true);

    // 若整条支线顶端 side1 也被外部引用，则无独占提交可折叠
    const fullyShared: GraphCommit[] = [
      { oid: "otherTip", parents: ["side1"] },
      { oid: "merge", parents: ["main1", "side1"] },
      { oid: "side1", parents: ["base"] },
      { oid: "main1", parents: ["base"] },
      { oid: "base", parents: [] },
    ];
    const notCollapsible = collapseMergeCommits(fullyShared, ["merge"]);
    expect(notCollapsible.collapsibleCounts.has("merge")).toBe(false);
    expect(notCollapsible.commits).toHaveLength(5);
  });

  it("支持嵌套合并、章鱼合并及支线延展至页尾时的安全折叠", () => {
    const nested: GraphCommit[] = [
      { oid: "outer", parents: ["m1", "inner"] },
      { oid: "inner", parents: ["s1", "t1"] },
      { oid: "t1", parents: ["s1"] },
      { oid: "s1", parents: ["base"] },
      { oid: "m1", parents: ["base"] },
      { oid: "base", parents: [] },
    ];

    const foldInner = collapseMergeCommits(nested, ["inner"]);
    expect(foldInner.commits.map((c) => c.oid)).toEqual(["outer", "inner", "s1", "m1", "base"]);
    const gInner = buildHistoryGraph(foldInner.graphCommits);
    expectGraphContinuous(foldInner.graphCommits, gInner);
    expect(gInner.rows.every((row) => row.segments.every((seg) => seg.kind !== "outside"))).toBe(true);

    const foldOuter = collapseMergeCommits(nested, ["outer"]);
    expect(foldOuter.commits.map((c) => c.oid)).toEqual(["outer", "m1", "base"]);
    expect(foldOuter.collapsed.get("outer")?.hiddenCount).toBe(3);
    const gOuter = buildHistoryGraph(foldOuter.graphCommits);
    expectGraphContinuous(foldOuter.graphCommits, gOuter);
    expect(gOuter.lanes).toBe(1);

    // 支线延展至页尾（offpage 父提交不在结果内）：折叠后不残留虚线断头
    const offpageSide: GraphCommit[] = [
      { oid: "m", parents: ["main1", "side1"] },
      { oid: "side1", parents: ["offpage"] },
      { oid: "main1", parents: [] },
    ];
    const foldOffpage = collapseMergeCommits(offpageSide, ["m"]);
    expect(foldOffpage.commits.map((c) => c.oid)).toEqual(["m", "main1"]);
    const gOff = buildHistoryGraph(foldOffpage.graphCommits);
    expectGraphContinuous(foldOffpage.graphCommits, gOff);
    expect(gOff.lanes).toBe(1);
    expect(gOff.rows.every((row) => row.segments.every((seg) => seg.kind !== "outside"))).toBe(true);

    // 章鱼合并（3 父提交）：同时收起两条独占支线
    const octopus: GraphCommit[] = [
      { oid: "oct", parents: ["m1", "a1", "b1"] },
      { oid: "b1", parents: ["base"] },
      { oid: "a1", parents: ["base"] },
      { oid: "m1", parents: ["base"] },
      { oid: "base", parents: [] },
    ];
    const foldOct = collapseMergeCommits(octopus, ["oct"]);
    expect(foldOct.commits.map((c) => c.oid)).toEqual(["oct", "m1", "base"]);
    expect(foldOct.collapsed.get("oct")?.hiddenCount).toBe(2);
    expect(buildHistoryGraph(foldOct.graphCommits).lanes).toBe(1);
  });

  it("wideGraphMaxLanes 按容器宽度动态调节泳道上限并支持 10 泳道宽画布", () => {
    expect(wideGraphMaxLanes(0)).toBe(GRAPH_WIDE_MAX_LANES);
    expect(wideGraphMaxLanes(960)).toBe(10);
    expect(wideGraphMaxLanes(480)).toBe(8);
    expect(wideGraphMaxLanes(340)).toBe(6);
    expect(wideGraphMaxLanes(180)).toBe(4);

    // 8 条并行分支在 10 泳道宽画布下不溢出，超过 10 条时才标记溢出
    const parents8 = Array.from({ length: 8 }, (_, idx) => `p${idx}`);
    const commits8: GraphCommit[] = [
      { oid: "tip", parents: parents8 },
      ...parents8.map((oid) => ({ oid, parents: [] })),
    ];
    const wideGraph = buildHistoryGraph(commits8, { maxLanes: GRAPH_WIDE_MAX_LANES });
    expect(wideGraph.lanes).toBe(8);
    expect(wideGraph.overflow).toBe(false);

    const parents12 = Array.from({ length: 12 }, (_, idx) => `p${idx}`);
    const commits12: GraphCommit[] = [
      { oid: "tip", parents: parents12 },
      ...parents12.map((oid) => ({ oid, parents: [] })),
    ];
    const capped = buildHistoryGraph(commits12, { maxLanes: GRAPH_WIDE_MAX_LANES });
    expect(capped.overflow).toBe(true);
    expect(capped.rows[0].hiddenLanes).toBe(2);
  });
});

describe("R5/R10：HistoryPanel 宽画布表格模式、分栏切换与外部引用聚焦", () => {
  const oidMerge = makeOid("merge0");
  const oidSide1 = makeOid("side01");
  const oidSide2 = makeOid("side02");
  const oidMain1 = makeOid("main01");
  const oidBase = makeOid("base00");

  const mergeDiamondCommits: HistoryCommit[] = [
    makeCommit(oidMerge, [oidMain1, oidSide1], "Merge branch 'feature/ui' into main", {
      authorName: "Alice",
      labels: [
        { name: "main", kind: "branch", current: true },
        { name: "origin/main", kind: "remote", current: false },
        { name: "v2.0.0", kind: "tag", current: false },
      ],
    }),
    makeCommit(oidSide1, [oidSide2], "feat: wide canvas table layout", {
      authorName: "Bob",
      labels: [{ name: "feature/ui", kind: "branch", current: false }],
    }),
    makeCommit(oidSide2, [oidBase], "feat: collapse merge side branch", {
      authorName: "Bob",
    }),
    makeCommit(oidMain1, [oidBase], "chore: mainline housekeeping", {
      authorName: "Carol",
    }),
    makeCommit(oidBase, [], "initial commit", {
      authorName: "Alice",
      labels: [{ name: "v1.0.0", kind: "tag", current: false }],
    }),
  ];

  function setupDefaultMocks(list: HistoryCommit[] = mergeDiamondCommits) {
    mocks.historyPage.mockResolvedValue({
      generation: 7,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: list,
      scope: "current",
      branches: ["main", "feature/ui"],
      head: "main",
    });
    mocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => {
      const commit = list.find((c) => c.oid === oid) ?? list[0];
      const detail: CommitDetail = {
        generation: 7,
        commit,
        body: commit.summary,
        root: commit.parents.length === 0,
        merge: commit.parents.length > 1,
        selectedParent: commit.parents[0] ?? null,
        files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
      };
      return detail;
    });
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
    mocks.commitBranches.mockResolvedValue({ generation: 7, branches: ["main"] });
    mocks.stashState.mockResolvedValue({ generation: 7, records: [] });
    mocks.commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string | null, rel: string, gen: number) =>
      makeDiff(rel, gen),
    );
    mocks.compareFileDiff.mockImplementation(async (_repo: string, _base: string, _head: string, rel: string, gen: number) =>
      makeDiff(rel, gen),
    );
  });

  afterEach(() => {
    cleanup();
    resetDiffPrefs();
    resetListViewPrefs();
  });

  it("wideCanvas=true 渲染单行表格式图谱、Ref 胶囊、作者/时间/短哈希，且与侧栏隐藏解耦", async () => {
    setupDefaultMocks();
    const { container } = render(HistoryPanel, {
      props: panelProps(oidMerge, { wideCanvas: true }),
    });

    await screen.findByText("Merge branch 'feature/ui' into main");

    const section = container.querySelector<HTMLElement>(".history-view");
    expect(section?.dataset.wideCanvas).toBe("true");
    expect(section?.dataset.historySplitMode).toBe("top-bottom");
    // 宽画布使用独立容器，不受旧架构 .history-layout / .pane 侧栏隐藏影响
    expect(container.querySelector(".history-wide-layout.split-top-bottom")).toBeTruthy();
    expect(container.querySelector(".history-layout")).toBeNull();
    expect(container.querySelector("aside.pane")).toBeNull();

    // 表头列齐全（遵循术语规范使用「哈希」）
    const head = container.querySelector<HTMLElement>(".history-table-head");
    expect(head?.textContent).toContain("图谱");
    expect(head?.textContent).toContain("提交与引用");
    expect(head?.textContent).toContain("作者");
    expect(head?.textContent).toContain("时间");
    expect(head?.textContent).toContain("哈希");

    // 单行高密度行（34px 槽高 -> 32px 行高）与图谱节点对齐
    const rows = container.querySelectorAll<HTMLElement>(".history-row.wide-row");
    expect(rows.length).toBe(5);
    expect(rows[0].style.height).toBe("32px");
    expect(rows[0].querySelector(".hr-col-author")?.textContent).toContain("Alice");
    expect(rows[0].querySelector(".hr-col-time")?.textContent?.trim().length).toBeGreaterThan(0);
    expect(rows[0].querySelector(".hr-col-hash .hr-hash")?.textContent).toBe(oidMerge.slice(0, 7));
    expect(rows[0].querySelector('[data-ref-pill="main"]')).toBeTruthy();
    expect(rows[0].querySelector('[data-ref-pill="v2.0.0"]')).toBeTruthy();

    const graphRow = container.querySelector<HTMLElement>(`.hr-graph[data-graph-oid="${oidMerge}"]`);
    expect(graphRow?.style.height).toBe("34px");
  });

  it("支持折叠/展开合并提交独占支线、自动迁移被隐藏选中项，以及跳转目标位于折叠支线时自动展开", async () => {
    setupDefaultMocks();
    const { container, rerender } = render(HistoryPanel, {
      props: panelProps(oidMerge, { wideCanvas: true }),
    });

    await screen.findByText("feat: wide canvas table layout");

    // 只有存在独占支线的合并提交才渲染折叠按钮
    const collapseBtn = container.querySelector<HTMLButtonElement>(`[data-merge-collapse="${oidMerge}"]`)!;
    expect(collapseBtn).toBeTruthy();
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(`[data-merge-collapse="${oidSide1}"]`)).toBeNull();

    // 先选中支线提交 side1，再折叠合并提交 merge
    await fireEvent.click(screen.getByRole("option", { name: /feat: wide canvas table layout/ }));
    await screen.findByRole("heading", { name: "feat: wide canvas table layout" });

    await fireEvent.click(collapseBtn);

    // side1 / side2 被收起，计数显示 +2，底栏提示已折叠 2 条，选中安全回落到合并提交
    expect(container.querySelectorAll(".history-row.wide-row").length).toBe(3);
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("false");
    expect(collapseBtn.textContent).toContain("+2");
    expect(container.querySelector(".pager-range")?.textContent).toContain("已折叠 2 条");
    await screen.findByRole("heading", { name: "Merge branch 'feature/ui' into main" });
    expect(screen.queryByText("feat: wide canvas table layout")).toBeNull();
    expect(screen.queryByText("feat: collapse merge side branch")).toBeNull();

    // 收到定位被折叠提交（side1）的 revealRequest 时自动展开对应合并提交并选中目标
    await rerender(
      panelProps(oidMerge, {
        wideCanvas: true,
        revealRequest: { oid: oidSide1, serial: 1 },
      }),
    );
    await screen.findByText("feat: wide canvas table layout");
    expect(container.querySelectorAll(".history-row.wide-row").length).toBe(5);
    await screen.findByRole("heading", { name: "feat: wide canvas table layout" });

    // 键盘在合并行上按 ArrowLeft 折叠，再点击底栏「展开已折叠合并」恢复
    await fireEvent.click(screen.getByRole("option", { name: /Merge branch 'feature\/ui' into main/ }));
    const listbox = container.querySelector<HTMLElement>(".history-list")!;
    await fireEvent.keyDown(listbox, { key: "ArrowLeft" });
    expect(container.querySelectorAll(".history-row.wide-row").length).toBe(3);

    const expandAllBtn = container.querySelector<HTMLButtonElement>("[data-history-expand-merges]")!;
    expect(expandAllBtn).toBeTruthy();
    await fireEvent.click(expandAllBtn);
    expect(container.querySelectorAll(".history-row.wide-row").length).toBe(5);
  });

  it("支持上下分栏与左右分栏一键切换、分隔条键盘调尺，并将偏好持久化至 localStorage", async () => {
    setupDefaultMocks();
    const first = render(HistoryPanel, {
      props: panelProps(oidMerge, { wideCanvas: true }),
    });
    await screen.findByText("Merge branch 'feature/ui' into main");

    const topBottomBtn = first.container.querySelector<HTMLButtonElement>('[data-history-split="top-bottom"]')!;
    const leftRightBtn = first.container.querySelector<HTMLButtonElement>('[data-history-split="left-right"]')!;
    expect(topBottomBtn.getAttribute("aria-pressed")).toBe("true");
    expect(leftRightBtn.getAttribute("aria-pressed")).toBe("false");

    const sepHorizontal = first.container.querySelector<HTMLElement>(".history-wide-resizer")!;
    expect(sepHorizontal.getAttribute("aria-orientation")).toBe("horizontal");
    await fireEvent.keyDown(sepHorizontal, { key: "ArrowDown" });
    expect(Number(localStorage.getItem("twiglane.historySplitHeight"))).toBeGreaterThan(0);

    // 切换至左右分栏并持久化
    await fireEvent.click(leftRightBtn);
    expect(leftRightBtn.getAttribute("aria-pressed")).toBe("true");
    expect(first.container.querySelector(".history-wide-layout.split-left-right")).toBeTruthy();
    expect(localStorage.getItem("twiglane.historySplit")).toBe("left-right");

    const sepVertical = first.container.querySelector<HTMLElement>(".history-wide-resizer")!;
    expect(sepVertical.getAttribute("aria-orientation")).toBe("vertical");
    await fireEvent.keyDown(sepVertical, { key: "ArrowRight" });
    expect(Number(localStorage.getItem("twiglane.historySplitWidth"))).toBeGreaterThan(0);

    // 重新挂载时记住上次分栏选择
    first.unmount();
    const second = render(HistoryPanel, {
      props: panelProps(oidMerge, { wideCanvas: true }),
    });
    await screen.findByText("Merge branch 'feature/ui' into main");
    expect(second.container.querySelector(".history-wide-layout.split-left-right")).toBeTruthy();
    expect(
      second.container.querySelector<HTMLButtonElement>('[data-history-split="left-right"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("支持从外部统一侧栏按本地分支、远程分支与标签聚焦筛选并一键清除", async () => {
    setupDefaultMocks();
    const onClearExternalRefFilter = vi.fn();
    const branchRef: HistoryExternalRefFilter = { kind: "branch", name: "feature/ui", serial: 1 };

    const { container, rerender } = render(HistoryPanel, {
      props: panelProps(oidMerge, {
        wideCanvas: true,
        externalRefFilter: branchRef,
        onClearExternalRefFilter,
      }),
    });

    await waitFor(() =>
      expect(mocks.historyPage).toHaveBeenLastCalledWith(
        "/repo",
        "",
        0,
        7,
        expect.any(Number),
        expect.objectContaining({ scope: "feature/ui" }),
      ),
    );
    const chip = container.querySelector<HTMLElement>('[data-history-external-ref="feature/ui"]');
    expect(chip?.dataset.historyExternalRefKind).toBe("branch");
    expect(chip?.textContent).toContain("分支：feature/ui");

    // 一键清除回到当前分支并通知宿主
    mocks.historyPage.mockClear();
    await fireEvent.click(container.querySelector<HTMLButtonElement>("[data-history-clear-external-ref]")!);
    expect(onClearExternalRefFilter).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-history-external-ref]")).toBeNull();
    await waitFor(() => expect(mocks.historyPage).toHaveBeenCalled());
    expect(mocks.historyPage.mock.calls.at(-1)?.[5]).toBeUndefined();

    // 远程分支聚焦：使用 branches 数组参数，且不重复渲染冗余多分支 chip
    mocks.historyPage.mockClear();
    await rerender(
      panelProps(oidMerge, {
        wideCanvas: true,
        externalRefFilter: { kind: "remote", name: "origin/main", serial: 2 },
        onClearExternalRefFilter,
      }),
    );
    await waitFor(() =>
      expect(mocks.historyPage).toHaveBeenLastCalledWith(
        "/repo",
        "",
        0,
        7,
        expect.any(Number),
        expect.objectContaining({ branches: ["origin/main"] }),
      ),
    );
    expect(container.querySelector('[data-history-external-ref="origin/main"]')?.textContent).toContain("远程：origin/main");
    expect(container.querySelector('[data-history-chip="branches"]')).toBeNull();

    // 标签聚焦（不传 oid 时按 labels 匹配并高亮定位到对应标签提交）
    mocks.historyPage.mockClear();
    await rerender(
      panelProps(oidMerge, {
        wideCanvas: true,
        externalRefFilter: { kind: "tag", name: "v1.0.0", serial: 3 },
        onClearExternalRefFilter,
      }),
    );
    await waitFor(() =>
      expect(mocks.historyPage).toHaveBeenLastCalledWith(
        "/repo",
        "",
        0,
        7,
        expect.any(Number),
        expect.objectContaining({ scope: "all" }),
      ),
    );
    expect(container.querySelector('[data-history-external-ref="v1.0.0"]')?.textContent).toContain("标签：v1.0.0");
    await screen.findByRole("heading", { name: "initial commit" });
  });

  it("wideCanvas=false 保持旧架构布局、52px 双行列表与零回归", async () => {
    setupDefaultMocks();
    const { container } = render(HistoryPanel, {
      props: panelProps(oidMerge, { wideCanvas: false }),
    });
    await screen.findByText("Merge branch 'feature/ui' into main");

    expect(container.querySelector(".history-layout")).toBeTruthy();
    expect(container.querySelector("aside.pane.history-pane")).toBeTruthy();
    expect(container.querySelector(".history-wide-layout")).toBeNull();
    expect(container.querySelector(".history-table-head")).toBeNull();
    expect(container.querySelector("[data-history-split]")).toBeNull();
    expect(container.querySelector("[data-merge-collapse]")).toBeNull();

    const row = container.querySelector<HTMLElement>(".history-row");
    expect(row?.style.height).toBe("50px");
  });

  it("900×600 窄屏与左右分栏容器查询契约：渐进收紧时间与作者列，保留图谱、Ref、摘要与短哈希", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../src/lib/components/HistoryPanel.svelte"),
      "utf8",
    );
    expect(source).toMatch(/container-name:\s*history-canvas/);
    expect(source).toMatch(/@container history-canvas \(max-width:\s*680px\)/);
    expect(source).toMatch(/@container history-canvas \(max-width:\s*520px\)[\s\S]*?\.hr-col-time\s*\{[\s\S]*?display:\s*none/);
    expect(source).toMatch(/@container history-canvas \(max-width:\s*400px\)[\s\S]*?\.hr-col-author\s*\{[\s\S]*?display:\s*none/);
  });
});
