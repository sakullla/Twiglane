import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { useDiffTool } from "./helpers/diff-tools";
import { afterEach, describe, expect, it } from "vitest";
import DiffView from "../src/lib/components/DiffView.svelte";
import { nearestAnchorPosition } from "../src/lib/diff-anchor";
import { diffRowHeight } from "../src/lib/code-prefs.svelte";
import type { DiffResponse } from "../src/lib/types";

function patch(start = 1): DiffResponse {
  const lines = Array.from({ length: 100 }, (_, i) => ({
    kind: "add" as const, text: "+match " + (start + i), oldNo: null, newNo: start + i, hunkIndex: 0,
  }));
  return {
    generation: start, path: "file", staged: false, snapshot: "patch:" + start, binary: false,
    text: null, summary: "新增 100 行", additions: 100, deletions: 0, complete: true, truncated: false,
    hunks: [{ index: 0, header: "@@ -0,0 +1,100 @@", complete: true, stageable: true, startLine: 0, lineCount: 100 }],
    lines, offset: 0, totalLines: 100,
  };
}

const props = {
  selection: { path: "file", side: "unstaged" as const },
  diff: patch(), error: null, loading: false, disabled: false, layout: "unified" as const,
  onStageHunk: () => {}, onLoadMore: () => {}, onStageLines: () => {},
};

describe("差异阅读锚点", () => {
  afterEach(cleanup);

  it("优先同侧上下文，原行不存在时可退到附近或末行", () => {
    const anchor = { oldNo: 42, newNo: null, text: "-gone" };
    const rows = [
      { oldNo: null, newNo: 42, text: "+other" },
      { oldNo: 41, newNo: null, text: "-line" },
      { oldNo: 44, newNo: null, text: "-gone" },
    ];
    expect(nearestAnchorPosition(anchor, 3, (i) => rows[i])).toBe(2);
    expect(nearestAnchorPosition(anchor, 2, (i) => rows[i])).toBe(1);
    expect(nearestAnchorPosition(anchor, 1, (i) => rows[i])).toBe(0);
    expect(nearestAnchorPosition(anchor, 0, (i) => rows[i])).toBeNull();
  });

  it("暂存前面的改动后，仍停在原文件行并保留行内偏移", async () => {
    const view = render(DiffView, { props });
    const node = screen.getByRole("textbox", { name: "差异文本" });
    node.scrollTop = 50 * diffRowHeight() + 3;
    await fireEvent.scroll(node);
    await view.rerender({ diff: patch(26) });
    expect(node.scrollTop).toBe(25 * diffRowHeight() + 3);
  });

  it("搜索当前行跟随补丁行号，布局和相同快照刷新保留选区，换补丁后移除", async () => {
    const view = render(DiffView, { props });
    await useDiffTool("选择行");
    await fireEvent.click(screen.getByRole("button", { name: "选择新增第 2 行" }));
    await view.rerender({ diff: { ...patch(), generation: 2 }, layout: "split" });
    expect(screen.getByRole("button", { name: "取消选择新增第 2 行" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "在差异中查找" }));
    await fireEvent.input(screen.getByLabelText("差异内查找关键词"), { target: { value: "match" } });
    await fireEvent.click(screen.getByRole("button", { name: "下一处匹配" }));
    expect(screen.getByText("2/100 行")).toBeTruthy();
    await view.rerender({ diff: patch(2), layout: "unified" });
    expect(screen.queryByRole("button", { name: "暂存选中行" })).toBeNull();
    expect(screen.getByText("1/100 行")).toBeTruthy();
  });
});
