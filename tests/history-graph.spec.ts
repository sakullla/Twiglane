// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildHistoryGraph, collapseMergeCommits, graphRowLabel, type GraphCommit, type GraphSegment } from "../src/lib/history-graph";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

/** 每个用例都检查：竖线两端一致，汇入只指向本行节点，分叉只从本行节点出发，lane 坐标落在行宽内。 */
function expectConsistent(commits: GraphCommit[], graph: ReturnType<typeof buildHistoryGraph>) {
  expect(graph.rows).toHaveLength(commits.length);
  graph.rows.forEach((row, index) => {
    expect(row.oid).toBe(commits[index].oid);
    expect(row.lane).toBeGreaterThanOrEqual(0);
    expect(row.lanes).toBeGreaterThan(row.lane);
    for (const segment of row.segments) {
      expect(segment.from).toBeGreaterThanOrEqual(0);
      expect(segment.to).toBeGreaterThanOrEqual(0);
      expect(segment.from).toBeLessThan(row.lanes);
      expect(segment.to).toBeLessThan(row.lanes);
      if (segment.kind === "pass") expect(segment.from).toBe(segment.to);
      if (segment.kind === "merge") expect(segment.to).toBe(row.lane);
      if (segment.kind === "branch" || segment.kind === "outside") expect(segment.from).toBe(row.lane);
    }
    for (const parent of row.parents) {
      expect(parent.lane).toBeGreaterThanOrEqual(0);
      expect(parent.lane).toBeLessThan(row.lanes);
    }
  });
}

function segmentsOf(kind: GraphSegment["kind"], list: GraphSegment[]): GraphSegment[] {
  return list.filter((segment) => segment.kind === kind);
}

describe("历史拓扑", () => {
  it("拓扑按真实父提交连接，分页、筛选和折叠支线后不断头", async () => {
    await runSteps([
      ["线性历史只用一条 lane，父提交逐行精确配对", () => {
        const commits: GraphCommit[] = [
          { oid: "aaa", parents: ["bbb"] },
          { oid: "bbb", parents: ["ccc"] },
          { oid: "ccc", parents: [] },
        ];
        const graph = buildHistoryGraph(commits);
        expectConsistent(commits, graph);
        expect(graph.lanes).toBe(1);
        expect(graph.overflow).toBe(false);
        expect(graph.rows.map((row) => row.lane)).toEqual([0, 0, 0]);
        expect(graph.rows.map((row) => row.color)).toEqual([0, 0, 0]);
        expect(graph.rows.every((row) => row.overflow === false)).toBe(true);
        expect(graph.rows.every((row) => segmentsOf("merge", row.segments).length === 0)).toBe(true);
        expect(graph.rows.every((row) => segmentsOf("branch", row.segments).length === 0)).toBe(true);
        expect(graph.rows[0].parents).toEqual([{ oid: "bbb", lane: 0, state: "visible" }]);
        // 最后一行不再向下等待：竖线只画到节点。
        expect(graph.rows[2].segments).toEqual([
          { from: 0, to: 0, color: 0, kind: "pass", span: "top" },
        ]);
        expect(graph.rows[2].parents).toEqual([]);
        expect(graphRowLabel(graph.rows[2])).toBe("根提交：没有父提交。");
      }],
      ["合并提交的多父提交各占一条 lane，父提交按真实 Hash 配对", () => {
        const commits: GraphCommit[] = [
          { oid: "merge", parents: ["main1", "side1"] },
          { oid: "side1", parents: [] },
          { oid: "main1", parents: [] },
        ];
        const graph = buildHistoryGraph(commits);
        expectConsistent(commits, graph);
        expect(graph.rows[0].parents).toEqual([
          { oid: "main1", lane: 0, state: "visible" },
          { oid: "side1", lane: 1, state: "visible" },
        ]);
        expect(segmentsOf("branch", graph.rows[0].segments)).toEqual([
          { from: 0, to: 1, color: 1, kind: "branch", span: "bottom" },
        ]);
        // 未匹配到的那条 lane 继续竖着穿过中间那行，而不是连到它的提交节点上。
        expect(graph.rows[1].lane).toBe(1);
        expect(segmentsOf("pass", graph.rows[1].segments)).toContainEqual(
          { from: 0, to: 0, color: 0, kind: "pass", span: "full" },
        );
        expect(graphRowLabel(graph.rows[0])).toBe("合并提交：父提交 main1；父提交 side1。");
      }],
      ["父提交不在当前结果里时明确标成结果外，不连到后面的无关行", () => {
        const commits: GraphCommit[] = [
          { oid: "tip", parents: ["gone"] },
          { oid: "other", parents: [] },
        ];
        const graph = buildHistoryGraph(commits);
        expectConsistent(commits, graph);
        expect(graph.rows[0].parents).toEqual([{ oid: "gone", lane: 0, state: "outside" }]);
        // 结果外的第一父提交沿本行 lane 竖直伸出短尾，不斜拐到旁边一条 lane。
        expect(graph.rows[0].segments).toEqual([{ from: 0, to: 0, color: 0, kind: "outside", span: "bottom" }]);
        expect(graph.rows[0].lanes).toBe(1);
        // 终止标记只在本行：下一行从 lane 0 重新开始，和结果外父提交没有任何连线。
        expect(graph.rows[1].lane).toBe(0);
        expect(graph.rows[1].lanes).toBe(1);
        expect(graph.rows[1].segments.some((segment) => segment.from === 1 || segment.to === 1)).toBe(false);
        // 第二行是新起的根提交，没有任何连线（既不回指第一行，也不画出虚假终点）。
        expect(graph.rows[1].segments).toEqual([]);
        const label = graphRowLabel(graph.rows[0]);
        expect(label).toContain("gone");
        expect(label).toContain("不在当前结果中");
        expect(label).not.toContain("根提交");
      }],
      ["父提交已出现在更早的行时同样不连：不做环形或回指连接", () => {
        const commits: GraphCommit[] = [
          { oid: "older", parents: [] },
          { oid: "later", parents: ["older"] },
        ];
        const graph = buildHistoryGraph(commits);
        expectConsistent(commits, graph);
        expect(graph.rows[1].parents).toEqual([{ oid: "older", lane: 0, state: "outside" }]);
        expect(graph.rows[1].segments.every((segment) => segment.kind !== "merge")).toBe(true);
      }],
      ["搜索或筛选后的结果集重建拓扑：被过滤掉的父提交变成结果外", () => {
        const all: GraphCommit[] = [
          { oid: "a", parents: ["b"] },
          { oid: "b", parents: ["c"] },
          { oid: "c", parents: [] },
        ];
        const filtered: GraphCommit[] = [all[0], all[2]];
        const graph = buildHistoryGraph(filtered);
        expectConsistent(filtered, graph);
        expect(graph.rows[0].parents).toEqual([{ oid: "b", lane: 0, state: "outside" }]);
        expect(graph.rows[1].lane).toBe(0);
        expect(graph.rows[1].segments.some((segment) => segment.from === 1 || segment.to === 1)).toBe(false);
      }],
      ["追加页后页边界的父提交重新配对，先前的行与 lane 不变", () => {
        const firstPage: GraphCommit[] = [
          { oid: "a", parents: ["b"] },
          { oid: "b", parents: ["c"] },
        ];
        const before = buildHistoryGraph(firstPage);
        expect(before.rows[1].parents[0].state).toBe("outside");
        const appended = [...firstPage, { oid: "c", parents: [] }];
        const after = buildHistoryGraph(appended);
        expectConsistent(appended, after);
        expect(after.rows[1].parents[0]).toEqual({ oid: "c", lane: 0, state: "visible" });
        expect(after.rows[0].lane).toBe(before.rows[0].lane);
        expect(after.rows[1].lane).toBe(before.rows[1].lane);
        expect(after.rows[0].segments).toEqual(before.rows[0].segments);
        // 页边界两侧仍是同一条 lane，连线连续而不是新起一条。
        expect(after.rows[2].lane).toBe(0);
        expect(segmentsOf("pass", after.rows[2].segments)[0].span).toBe("top");
        expect(after.rows[2].segments.some((segment) => segment.kind === "branch")).toBe(false);
      }],
      ["准确折叠合并提交的独占支线并保持折叠后泳道连续无断头", () => {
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
        expectConsistent(folded.graphCommits, graph);
        expect(graph.lanes).toBe(1);
        expect(graph.rows.every((row) => row.lane === 0)).toBe(true);
        expect(graph.rows.every((row) => row.segments.every((seg) => seg.kind !== "outside"))).toBe(true);
      }],
      ["反例保护：外部其他分支引用支线提交时不隐藏共享节点，且修正连线不断头", () => {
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
        expectConsistent(folded.graphCommits, graph);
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
      }],
      ["支持嵌套合并、章鱼合并及支线延展至页尾时的安全折叠", () => {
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
        expectConsistent(foldInner.graphCommits, gInner);
        expect(gInner.rows.every((row) => row.segments.every((seg) => seg.kind !== "outside"))).toBe(true);

        const foldOuter = collapseMergeCommits(nested, ["outer"]);
        expect(foldOuter.commits.map((c) => c.oid)).toEqual(["outer", "m1", "base"]);
        expect(foldOuter.collapsed.get("outer")?.hiddenCount).toBe(3);
        const gOuter = buildHistoryGraph(foldOuter.graphCommits);
        expectConsistent(foldOuter.graphCommits, gOuter);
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
        expectConsistent(foldOffpage.graphCommits, gOff);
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
      }],
    ]);
  }, 9 * STEP_TIMEOUT);
});
