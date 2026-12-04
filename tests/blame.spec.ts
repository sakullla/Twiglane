import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

const blameViewMock = vi.hoisted(() => vi.fn());
const commitDetailMock = vi.hoisted(() => vi.fn());
const commitFileDiffMock = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api", () => ({
  api: { blameView: blameViewMock, commitDetail: commitDetailMock, commitFileDiff: commitFileDiffMock },
}));
vi.mock("../src/lib/syntax/client", () => ({ highlightLines: vi.fn(() => () => {}) }));

import { ALT_LABEL } from "../src/lib/brand";
import { codeRowHeight, resetCodePrefs, setCodeFontSize } from "../src/lib/code-prefs.svelte";
import BlamePane from "../src/lib/components/BlamePane.svelte";
import {
  blameAuthors,
  blameGroups,
  changeExcerpt,
  commitHeat,
  displayColumns,
  lineOwners,
  linesFromCommit,
  originalLine,
  readBlameOptions,
  relativeTime,
  saveBlameOptions,
} from "../src/lib/blame";
import type { BlameCommit, DiffLine, DiffResponse, FileBlame } from "../src/lib/types";

function commit(oid: string, author: string, time: number, extra: Partial<BlameCommit> = {}): BlameCommit {
  return { oid: oid.repeat(40).slice(0, 40), author, authorTime: time, summary: `s-${oid}`, uncommitted: false, boundary: false, previousPath: null, ...extra };
}

const pending = commit("0", "尚未提交", 0, { uncommitted: true });

function blame(ranges: [number, number, number, number?][], commits: BlameCommit[]): FileBlame {
  return {
    generation: 1,
    path: "a.ts",
    lines: ranges.reduce((max, [start, count]) => Math.max(max, start + count - 1), 0),
    commits,
    ranges: ranges.map(([start, count, index, orig]) => ({ start, count, commit: index, origStart: orig ?? start })),
  };
}

describe("逐行追溯的分段与归属", () => {
  it("相邻区间提交相同就并成一段（原文件里不连续的两块，在当前文件里是一段）", () => {
    const data = blame([[1, 2, 0], [3, 1, 0, 10], [4, 2, 1], [6, 1, 0]], [commit("a", "A", 1), commit("b", "B", 2)]);
    expect(blameGroups(data)).toEqual([
      { start: 1, end: 3, commit: 0 },
      { start: 4, end: 5, commit: 1 },
      { start: 6, end: 6, commit: 0 },
    ]);
    const owner = lineOwners(blameGroups(data), 6);
    expect([...owner.slice(1, 7)]).toEqual([0, 0, 0, 1, 1, 2]);
    expect(blameGroups(null)).toEqual([]);
  });

  it("行在提交版本里的行号按区间的 origStart 推算，找不到时为 null", () => {
    const data = blame([[1, 2, 0, 5], [3, 3, 1, 40]], [commit("a", "A", 1), commit("b", "B", 2)]);
    expect(originalLine(data, 1)).toBe(5);
    expect(originalLine(data, 2)).toBe(6);
    expect(originalLine(data, 4)).toBe(41);
    expect(originalLine(data, 9)).toBeNull();
    expect(linesFromCommit(data, 1)).toBe(3);
  });

  it("新旧色阶按提交时间的名次：一次很早的初始化不会把近期提交挤成同一色；未提交最热", () => {
    const commits = [commit("a", "A", 1_000), commit("b", "B", 9_000_000), commit("c", "C", 9_000_100), pending];
    const heat = commitHeat(commits);
    expect(heat[0]).toBe(0);
    expect(heat[1]).toBeCloseTo(0.5);
    expect(heat[2]).toBe(1);
    expect(heat[3]).toBe(1);
    expect(commitHeat([commit("a", "A", 5)])).toEqual([1]);
  });

  it("作者按行数排序，同名不同邮箱算两个人，未提交的行不算作者", () => {
    const data = blame(
      [[1, 5, 0], [6, 2, 1], [8, 4, 2], [12, 3, 3]],
      [
        commit("a", "Ann", 1, { authorMail: "ann@a.com" }),
        commit("b", "Ann", 2, { authorMail: "ann@b.com" }),
        commit("c", "Bob", 3, { authorMail: "bob@b.com" }),
        pending,
      ],
    );
    expect(blameAuthors(data).map((item) => [item.name, item.lines])).toEqual([["Ann", 5], ["Bob", 4], ["Ann", 2]]);
  });
});

describe("逐行追溯的显示辅助", () => {
  it("相对时间：分钟、小时、天、月，超过一年给日期", () => {
    const now = Date.UTC(2026, 10, 8) / 1000;
    expect(relativeTime(now - 30, now)).toBe("刚刚");
    expect(relativeTime(now - 5 * 60, now)).toBe("5 分钟前");
    expect(relativeTime(now - 3 * 3600, now)).toBe("3 小时前");
    expect(relativeTime(now - 4 * 86_400, now)).toBe("4 天前");
    expect(relativeTime(now - 65 * 86_400, now)).toBe("2 个月前");
    expect(relativeTime(now - 800 * 86_400, now)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(relativeTime(0, now)).toBe("");
  });

  it("代码列宽：制表符按 4 列对齐，中文算两列", () => {
    expect(displayColumns("abc")).toBe(3);
    expect(displayColumns("\tx")).toBe(5);
    expect(displayColumns("ab\tx")).toBe(5);
    expect(displayColumns("中文a")).toBe(5);
  });

  it("选项存在本地：缺省时跳过仓库的忽略清单，其它关闭；坏数据回到缺省", () => {
    localStorage.removeItem("twiglane.blame.options");
    expect(readBlameOptions()).toEqual({ ignoreWhitespace: false, detectMoves: false, ignoreRevs: true });
    saveBlameOptions({ ignoreWhitespace: true, detectMoves: false, ignoreRevs: false });
    expect(readBlameOptions()).toEqual({ ignoreWhitespace: true, detectMoves: false, ignoreRevs: false });
    localStorage.setItem("twiglane.blame.options", "{");
    expect(readBlameOptions()).toEqual({ ignoreWhitespace: false, detectMoves: false, ignoreRevs: true });
  });
});

describe("提交卡片里的「这次改动」", () => {
  function diff(lines: DiffLine[]): DiffResponse {
    return { generation: 1, path: "a.ts", staged: false, binary: false, text: null, summary: "", additions: 0, deletions: 0, complete: true, truncated: false, snapshot: "s", hunks: [], lines, offset: 0, totalLines: lines.length } as DiffResponse;
  }
  const line = (kind: DiffLine["kind"], oldNo: number | null, newNo: number | null, hunkIndex: number | null = 0): DiffLine => ({ kind, text: `${kind}-${oldNo ?? ""}-${newNo ?? ""}`, oldNo, newNo, hunkIndex });

  it("截出目标行所在的改动，带上紧挨着的删除行（改之前）与几行上下文，不越过 hunk", () => {
    const lines = [
      line("meta", null, null, null),
      line("hunk", null, null),
      line("context", 1, 1),
      line("context", 2, 2),
      line("del", 3, null),
      line("add", null, 3),
      line("add", null, 4),
      line("context", 4, 5),
      line("hunk", null, null, 1),
      line("context", 20, 21, 1),
    ];
    const excerpt = changeExcerpt(diff(lines), 4, 1)!;
    expect(excerpt.map((item) => item.kind)).toEqual(["context", "del", "add", "add", "context"]);
    expect(excerpt.some((item) => item.kind === "hunk" || item.kind === "meta")).toBe(false);
    expect(changeExcerpt(diff(lines), 99)).toBeNull();
    expect(changeExcerpt(null, 1)).toBeNull();
  });

  it("大段新增只留目标行附近", () => {
    const lines = [line("hunk", null, null), ...Array.from({ length: 200 }, (_, index) => line("add", null, index + 1))];
    const excerpt = changeExcerpt(diff(lines), 120, 4)!;
    expect(excerpt.length).toBeLessThanOrEqual(17);
    expect(excerpt.some((item) => item.newNo === 120)).toBe(true);
  });
});

describe("BlamePane 焦点闭环、动态字号行高与平台键帽", () => {
  afterEach(() => {
    cleanup();
    resetCodePrefs();
    document.querySelectorAll(".blame-card").forEach((node) => node.remove());
  });

  it("固定提交卡片打开后将焦点移入卡片，Esc 关闭归还焦点；响应 codePrefs 字号与 ALT_LABEL", async () => {
    const alice = commit("a", "Alice", 1_000_000_000);
    const bob = commit("b", "Bob", 2_000_000_000);
    blameViewMock.mockResolvedValue({
      blame: {
        generation: 3,
        path: "src/a.ts",
        lines: 4,
        commits: [alice, bob],
        ranges: [
          { start: 1, count: 2, commit: 0, origStart: 1 },
          { start: 3, count: 2, commit: 1, origStart: 3 },
        ],
      },
      text: ["line 1", "line 2", "line 3", "line 4"],
      revision: null,
      ignoreRevsAvailable: false,
      options: { ignoreWhitespace: false, detectMoves: false, ignoreRevs: false },
    });
    commitDetailMock.mockResolvedValue({ body: "Bob full body" });
    commitFileDiffMock.mockResolvedValue({ binary: false, lines: [] });

    const { container } = render(BlamePane, {
      props: {
        repository: "/repo",
        path: "src/a.ts",
        revision: null,
        line: 3,
        generation: 3,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });
    await waitFor(() => expect(container.querySelectorAll(".blame-line").length).toBe(4));

    // 1. 平台键帽使用 ALT_LABEL。
    expect(screen.getByRole("button", { name: "上一段提交" }).getAttribute("title")).toContain(ALT_LABEL);
    expect(screen.getByRole("button", { name: "下一段提交" }).getAttribute("title")).toContain(ALT_LABEL);

    // 2. 响应 codePrefs 字号变更，动态更新 --row 与行坐标。
    const scroller = container.querySelector<HTMLElement>(".blame-scroll")!;
    expect(scroller.style.getPropertyValue("--row").trim()).toBe(`${codeRowHeight(12)}px`);
    setCodeFontSize(16);
    await waitFor(() => expect(scroller.style.getPropertyValue("--row").trim()).toBe(`${codeRowHeight(16)}px`));
    const line2 = container.querySelector<HTMLElement>('.blame-line[data-line="2"]')!;
    expect(line2.style.top).toBe(`${codeRowHeight(16)}px`);

    // 3. 打开固定提交卡片后自动聚焦卡片，Esc 关闭后焦点安全归还到触发按钮。
    const footTrigger = container.querySelector<HTMLButtonElement>("button.blame-foot-copy")!;
    await fireEvent.click(footTrigger);
    const card = await waitFor(() => {
      const node = document.querySelector<HTMLElement>(".blame-card.pinned");
      expect(node).toBeTruthy();
      return node!;
    });
    await waitFor(() => expect(document.activeElement).toBe(card));

    await fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".blame-card")).toBeNull());
    expect(document.activeElement).toBe(footTrigger);
  });
});
