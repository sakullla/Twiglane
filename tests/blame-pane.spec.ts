import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const blameView = vi.hoisted(() => vi.fn());
const commitDetail = vi.hoisted(() => vi.fn());
const commitFileDiff = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api", () => ({ api: { blameView, commitDetail, commitFileDiff } }));
vi.mock("../src/lib/syntax/client", () => ({ highlightLines: vi.fn(() => () => {}) }));

import BlamePane from "../src/lib/components/BlamePane.svelte";
import type { BlameCommit, BlameView } from "../src/lib/types";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const PARENT = "c".repeat(40);

function commit(oid: string, author: string, time: number, extra: Partial<BlameCommit> = {}): BlameCommit {
  return { oid, author, authorMail: `${author.toLowerCase()}@example.com`, authorTime: time, summary: `${author} 的提交`, uncommitted: false, boundary: false, previousPath: null, previousOid: null, previousFile: null, ...extra };
}

function view(lines: number, ranges: [number, number, number][], commits: BlameCommit[], revision: string | null = null): BlameView {
  return {
    blame: { generation: 3, path: "src/a.ts", lines, commits, ranges: ranges.map(([start, count, index]) => ({ start, count, commit: index, origStart: start })) },
    text: Array.from({ length: lines }, (_, index) => `line ${index + 1}`),
    revision,
    ignoreRevsAvailable: false,
    options: { ignoreWhitespace: false, detectMoves: false, ignoreRevs: false },
  };
}

let id = 0;
function props(extra: Record<string, unknown> = {}) {
  return {
    repository: "/repo",
    path: "src/a.ts",
    revision: null,
    line: null,
    generation: 3,
    nextId: () => ++id,
    onGeneration: vi.fn(),
    onClose: vi.fn(),
    onOpenCommit: vi.fn(),
    onCopy: vi.fn(),
    ...extra,
  };
}

beforeEach(() => {
  localStorage.removeItem("twiglane.blame.options");
  blameView.mockReset();
  commitDetail.mockReset();
  commitFileDiff.mockReset();
  commitDetail.mockResolvedValue({ body: "Bob 的提交\n\n为什么要这样改：说明正文。" });
  commitFileDiff.mockResolvedValue({ binary: false, lines: [{ kind: "hunk", text: "@@", oldNo: null, newNo: null, hunkIndex: 0 }, { kind: "del", text: "-old 4", oldNo: 4, newNo: null, hunkIndex: 0 }, { kind: "add", text: "+line 4", oldNo: null, newNo: 4, hunkIndex: 0 }] });
});

afterEach(() => {
  document.querySelectorAll(".blame-card").forEach((node) => node.remove());
});

describe("逐行追溯面板", () => {
  it("按提交分段，每段只有一个段标题；统计只算真正出现在文件里的提交", async () => {
    const bob = commit(NEW, "Bob", 2_000_000_000, { previousOid: PARENT, previousFile: "src/a.ts" });
    blameView.mockResolvedValue(view(6, [[1, 3, 0], [4, 2, 1], [6, 1, 0]], [commit(OLD, "Alice", 1_000_000_000), bob, commit("d".repeat(40), "Unused", 5)]));
    const { container } = render(BlamePane, { props: props() });
    await waitFor(() => expect(container.querySelectorAll(".blame-group").length).toBe(3));
    const labels = [...container.querySelectorAll<HTMLElement>(".blame-label")].map((node) => node.textContent ?? "");
    expect(labels[0]).toContain("Alice");
    expect(labels[1]).toContain("Bob");
    expect(container.querySelector(".blame-head-stats")?.textContent).toContain("2 个提交");
    expect(blameView).toHaveBeenCalledWith("/repo", "src/a.ts", null, 3, expect.any(Number), { ignoreWhitespace: false, detectMoves: false, ignoreRevs: true });
  });

  it("方向键逐行、] 跳到下一段；当前行的提交出现在状态栏，Enter 打开提交卡片看说明与这次改动", async () => {
    const bob = commit(NEW, "Bob", 2_000_000_000, { previousOid: PARENT, previousFile: "src/a.ts" });
    blameView.mockResolvedValue(view(6, [[1, 3, 0], [4, 3, 1]], [commit(OLD, "Alice", 1_000_000_000), bob]));
    const { container } = render(BlamePane, { props: props({ line: 2 }) });
    await waitFor(() => expect(container.querySelector(".blame-line.cursor")?.getAttribute("data-line")).toBe("2"));
    const scroller = container.querySelector<HTMLElement>(".blame-scroll")!;
    await fireEvent.keyDown(scroller, { key: "ArrowDown" });
    expect(container.querySelector(".blame-line.cursor")?.getAttribute("data-line")).toBe("3");
    await fireEvent.keyDown(scroller, { key: "]" });
    expect(container.querySelector(".blame-line.cursor")?.getAttribute("data-line")).toBe("4");
    expect(container.querySelector(".blame-foot")?.textContent).toContain("Bob 的提交");
    // 同一提交的行一起淡淡标出。
    expect(container.querySelectorAll(".blame-line.same").length).toBe(3);

    await fireEvent.keyDown(scroller, { key: "Enter" });
    const card = await waitFor(() => {
      const node = document.querySelector<HTMLElement>(".blame-card");
      expect(node).toBeTruthy();
      return node!;
    });
    await waitFor(() => expect(card.textContent).toContain("为什么要这样改"));
    await waitFor(() => expect(card.querySelector(".blame-card-diff-line.hit")?.textContent).toContain("line 4"));
    expect(card.querySelector(".blame-card-diff-line.del")?.textContent).toContain("old 4");
    expect(commitFileDiff).toHaveBeenCalledWith("/repo", NEW, null, "src/a.ts", 3, expect.any(Number), 0, 0, 3);
    // Esc 先收起卡片，再按一次才关闭面板。
    await fireEvent.keyDown(card, { key: "Escape" });
    expect(document.querySelector(".blame-card")).toBeNull();
  });

  it("追溯此前版本：在父提交上重新追溯，来路可以点回去并恢复原来的位置", async () => {
    const bob = commit(NEW, "Bob", 2_000_000_000, { previousOid: PARENT, previousFile: "src/old.ts" });
    blameView.mockImplementation(async (_repo: string, path: string, revision: string | null) =>
      revision === PARENT ? view(4, [[1, 4, 0]], [commit(OLD, "Alice", 1)], PARENT) : view(6, [[1, 3, 0], [4, 3, 1]], [commit(OLD, "Alice", 1), bob]),
    );
    const p = props({ line: 5 });
    const { container } = render(BlamePane, { props: p });
    await waitFor(() => expect(container.querySelector(".blame-line.cursor")?.getAttribute("data-line")).toBe("5"));
    await fireEvent.keyDown(container.querySelector(".blame-scroll")!, { key: "p" });
    await waitFor(() => expect(blameView).toHaveBeenLastCalledWith("/repo", "src/old.ts", PARENT, 3, expect.any(Number), expect.anything()));
    const trail = within(container.querySelector<HTMLElement>(".blame-trail")!);
    expect(trail.getByText("bbbbbbb 之前")).toBeTruthy();
    expect(container.querySelector(".blame-renamed")?.textContent).toContain("src/old.ts");
    // 父版本只有 4 行：目标行按提交版本里的行号钳在文件内。
    await waitFor(() => expect(container.querySelector(".blame-line.cursor")?.getAttribute("data-line")).toBe("4"));

    await fireEvent.click(trail.getByRole("button", { name: "工作区" }));
    await waitFor(() => expect(container.querySelector(".blame-line.cursor")?.getAttribute("data-line")).toBe("5"));
    expect(container.querySelector(".blame-trail")?.textContent).not.toContain("之前");
    expect(p.onClose).not.toHaveBeenCalled();
  });

  it("新建文件的提交、未提交的行不能再往前追溯，并说明原因", async () => {
    blameView.mockResolvedValue(view(3, [[1, 2, 0], [3, 1, 1]], [commit(OLD, "Alice", 1), commit("0".repeat(40), "尚未提交", 0, { uncommitted: true })]));
    const { container } = render(BlamePane, { props: props({ line: 1 }) });
    await waitFor(() => expect(container.querySelector(".blame-line.cursor")).toBeTruthy());
    const prior = screen.getByRole("button", { name: /追溯此前版本/ });
    expect(prior.hasAttribute("disabled")).toBe(true);
    expect(prior.getAttribute("title")).toContain("新建");
    await fireEvent.click(container.querySelector('.blame-line[data-line="3"]')!);
    expect(container.querySelector(".blame-foot")?.textContent).toContain("尚未提交");
    expect(screen.queryByRole("button", { name: /追溯此前版本/ })).toBeNull();
  });

  it("选项改动后按新参数重读并记住；Esc 关闭面板", async () => {
    blameView.mockResolvedValue(view(2, [[1, 2, 0]], [commit(OLD, "Alice", 1)]));
    const p = props();
    const { container } = render(BlamePane, { props: p });
    await waitFor(() => expect(container.querySelectorAll(".blame-line").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: /选项/ }));
    const menu = await screen.findByRole("menu");
    const revs = within(menu).getByRole("menuitemcheckbox", { name: /git-blame-ignore-revs/ });
    expect(revs.getAttribute("aria-disabled")).toBe("true");
    const menuLabels = within(menu).getAllByRole("menuitemcheckbox").map((item) => item.querySelector(".context-label")?.textContent ?? "");
    expect(menuLabels).toEqual(["忽略空白变化", "跟踪移动与复制的行", "跳过 .git-blame-ignore-revs 里的提交"]);
    expect(menuLabels.join(" ")).not.toMatch(/-w|-M -C/);
    await fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "忽略空白变化" }));
    await waitFor(() => expect(blameView).toHaveBeenLastCalledWith("/repo", "src/a.ts", null, 3, expect.any(Number), expect.objectContaining({ ignoreWhitespace: true })));
    expect(JSON.parse(localStorage.getItem("twiglane.blame.options") ?? "{}").ignoreWhitespace).toBe(true);
    const activeBtn = await screen.findByRole("button", { name: /忽略空白/ });
    expect(activeBtn.textContent).not.toContain("-w");
    expect(activeBtn.getAttribute("title")).toContain("-w");
    await fireEvent.keyDown(container.querySelector(".blame-scroll")!, { key: "Escape" });
    expect(p.onClose).toHaveBeenCalled();
  });

  it("行右键菜单触发查看行历史且主标签不裸露 git log -L", async () => {
    blameView.mockResolvedValue(view(3, [[1, 3, 0]], [commit(OLD, "Alice", 1)]));
    const onLineHistory = vi.fn();
    const { container } = render(BlamePane, { props: props({ onLineHistory }) });
    await waitFor(() => expect(container.querySelectorAll(".blame-line").length).toBe(3));
    await fireEvent.contextMenu(container.querySelector('.blame-line[data-line="2"]')!);
    const menu = await screen.findByRole("menu");
    const item = within(menu).getByRole("menuitem", { name: "查看第 2 行历史" });
    expect(item.textContent).not.toContain("git log -L");
    await fireEvent.click(item);
    expect(onLineHistory).toHaveBeenCalledWith("src/a.ts", 2, 2, null);
  });

  it("读取失败给出原因与重新读取；二进制文件不提供重读", async () => {
    blameView.mockRejectedValueOnce({ code: "blame_failed", message: "git 退出了" });
    const { container } = render(BlamePane, { props: props() });
    expect(await screen.findByText("git 退出了")).toBeTruthy();
    blameView.mockResolvedValueOnce(view(1, [[1, 1, 0]], [commit(OLD, "Alice", 1)]));
    await fireEvent.click(screen.getByRole("button", { name: /重新读取/ }));
    await waitFor(() => expect(container.querySelectorAll(".blame-line").length).toBe(1));

    blameView.mockRejectedValueOnce({ code: "blame_binary", message: "二进制文件不能逐行追溯。" });
    render(BlamePane, { props: props({ path: "logo.png" }) });
    expect(await screen.findByText("二进制文件不能逐行追溯", { selector: "strong" })).toBeTruthy();
  });
});
