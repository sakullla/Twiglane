import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InteractiveRebasePlan, InteractiveRebaseResult, OpenedRepository } from "../src/lib/types";

const interactiveRebasePlan = vi.hoisted(() => vi.fn());
const interactiveRebaseStart = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { interactiveRebasePlan, interactiveRebaseStart },
}));

import InteractiveRebaseModal, {
  planProblem,
  previewOf,
  rowsOf,
  stepsOf,
  type RebaseRow,
} from "../src/lib/components/InteractiveRebaseModal.svelte";

const BASE = "0".repeat(40);
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);
const C4 = "4".repeat(40);

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  snapshot: {
    generation: 4,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: C4,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      liveRemoteChecked: true,
      remoteCheckedAtMs: 1,
      remoteCheckStale: false,
    },
    files: [],
  },
  draft: "",
  watchDegraded: false,
};

function plan(extra: Partial<InteractiveRebasePlan> = {}): InteractiveRebasePlan {
  const commit = (oid: string, message: string) => ({
    oid, message, summary: message.split("\n")[0], authorName: "Ada", authoredAt: 1,
  });
  return {
    generation: 5,
    base: BASE,
    headOid: C4,
    branch: "main",
    commits: [commit(C1, "c1"), commit(C2, "c2"), commit(C3, "c3"), commit(C4, "c4\n\nbody four")],
    published: false,
    publishedRefs: [],
    note: "只改写当前分支上起点之后的提交；冲突时可以继续或中止回到变基前。不会推送。",
    ...extra,
  };
}

function result(extra: Partial<InteractiveRebaseResult> = {}): InteractiveRebaseResult {
  return {
    generation: 9,
    completed: true,
    previousHead: C4,
    headOid: "9".repeat(40),
    branch: "main",
    note: "已按计划改写 main：4 个提交整理为 2 个。",
    snapshot: { ...opened.snapshot, generation: 9 },
    ...extra,
  };
}

function props(extra: Record<string, unknown> = {}) {
  return {
    opened,
    base: BASE,
    disabled: false,
    nextId: () => 1,
    onClose: vi.fn(),
    onDone: vi.fn(),
    onGeneration: vi.fn(),
    ...extra,
  };
}

/** 调整顺序 + 压缩 + 丢弃 + 改说明：c3（改说明）→ c1+c4（压缩）；丢弃 c2。 */
function edited(): RebaseRow[] {
  const rows = rowsOf(plan());
  const [r1, r2, r3, r4] = rows;
  return [
    { ...r3, action: "reword" },
    { ...r1, action: "pick" },
    { ...r2, action: "drop" },
    { ...r4, action: "squash" },
  ];
}

beforeEach(() => {
  interactiveRebasePlan.mockReset();
  interactiveRebaseStart.mockReset();
});

afterEach(() => cleanup());

describe("交互式变基计划（纯函数）", () => {
  it("预览按组合成最终序列，步骤只在需要说明的组首写说明", () => {
    const rows = edited();
    const messages = { [C3]: "c3 renamed" };
    const preview = previewOf(rows, messages);
    expect(preview.map((commit) => commit.summary)).toEqual(["c3 renamed", "c1"]);
    expect(preview[1].members).toEqual([C1, C4]);
    // 未编辑的压缩说明：依次拼接第一步与 squash 的说明。
    expect(preview[1].message).toBe("c1\n\nc4\n\nbody four");
    expect(planProblem(rows, messages, [C1, C2, C3, C4])).toBeNull();
    expect(stepsOf(rows, { ...messages, [C1]: "c1 and c4" })).toEqual([
      { oid: C3, action: "reword", message: "c3 renamed" },
      { oid: C1, action: "pick", message: "c1 and c4" },
      { oid: C2, action: "drop" },
      { oid: C4, action: "squash" },
    ]);
    // fixup 丢弃自己的说明：组里只有 fixup 时沿用第一步原文，不写说明。
    const fixup = rowsOf(plan()).map((row, index) => (index === 1 ? { ...row, action: "fixup" as const } : row));
    expect(previewOf(fixup, {}).map((commit) => commit.summary)).toEqual(["c1", "c3", "c4"]);
    expect(stepsOf(fixup, {}).every((step) => step.message === undefined)).toBe(true);
  });

  it("以 # 开头的说明行按原样进入预览与步骤（后端按原文写入，不当作注释删掉）", () => {
    const rows = rowsOf(plan({
      commits: [
        { oid: C1, message: "c1\n\n# kept heading", summary: "c1", authorName: "Ada", authoredAt: 1 },
        { oid: C2, message: "c2", summary: "c2", authorName: "Ada", authoredAt: 1 },
        { oid: C3, message: "#7 c3", summary: "#7 c3", authorName: "Ada", authoredAt: 1 },
        { oid: C4, message: "c4", summary: "c4", authorName: "Ada", authoredAt: 1 },
      ],
    }));
    rows[1] = { ...rows[1], action: "reword" };
    rows[2] = { ...rows[2], action: "squash" };
    const messages = { [C2]: "c2 new\n\n# Heading in body\nline" };
    const result = previewOf(rows, messages);
    // c1 不改：原文（含 # 行）保留；c2 改说明并吸收 c3：说明是编辑后的全文。
    expect(result.map((item) => item.message)).toEqual(["c1\n\n# kept heading", "c2 new\n\n# Heading in body\nline", "c4"]);
    const steps = stepsOf(rows, messages);
    expect(steps[1]).toEqual({ oid: C2, action: "reword", message: "c2 new\n\n# Heading in body\nline" });
    // 没有编辑说明的压缩组：默认说明拼接原文，# 开头的行同样保留。
    const merged = previewOf(rows, {});
    expect(merged[1].message).toBe("c2\n\n#7 c3");
    expect(stepsOf(rows, {})[1].message).toBe("c2\n\n#7 c3");
  });

  it("拦下首个保留步骤被压缩、全部丢弃、空说明与没有改动的计划", () => {
    const original = [C1, C2, C3, C4];
    const rows = rowsOf(plan());
    expect(planProblem(rows, {}, original)).toMatch(/与当前历史相同/);
    expect(planProblem(rows.map((row, i) => (i === 0 ? { ...row, action: "squash" } : row)), {}, original)).toMatch(/第一个保留/);
    expect(planProblem(rows.map((row, i) => (i === 0 ? { ...row, action: "drop" } : i === 1 ? { ...row, action: "fixup" } : row)), {}, original)).toMatch(/第一个保留/);
    expect(planProblem(rows.map((row) => ({ ...row, action: "drop" })), {}, original)).toMatch(/至少要保留/);
    expect(planProblem(rows.map((row, i) => (i === 0 ? { ...row, action: "reword" } : row)), { [C1]: "  " }, original)).toMatch(/说明不能为空/);
    expect(planProblem([rows[1], rows[0], rows[2], rows[3]], {}, original)).toBeNull();
  });
});

describe("交互式变基窗口", () => {
  it("编辑顺序、动作与说明后按预览开始，交回结果", async () => {
    interactiveRebasePlan.mockResolvedValueOnce(plan());
    interactiveRebaseStart.mockResolvedValueOnce(result());
    const p = props();
    render(InteractiveRebaseModal, p);
    const list = await screen.findByRole("list", { name: "变基步骤" });
    expect(interactiveRebasePlan).toHaveBeenCalledWith("/repo", BASE, 4, 1);
    expect(p.onGeneration).toHaveBeenCalledWith(5);
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    const start = screen.getByRole("button", { name: "开始变基" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);

    // c3 上移两次到最前并改说明；c2 丢弃；c4 压缩到 c1。
    await fireEvent.click(screen.getByRole("button", { name: "上移 3333333" }));
    await fireEvent.click(screen.getByRole("button", { name: "上移 3333333" }));
    await fireEvent.change(screen.getByRole("combobox", { name: "3333333 的动作" }), { target: { value: "reword" } });
    const reword = screen.getByRole("textbox", { name: "3333333 的说明" }) as HTMLTextAreaElement;
    expect(reword.value).toBe("c3");
    await fireEvent.input(reword, { target: { value: "c3 renamed" } });
    await fireEvent.change(screen.getByRole("combobox", { name: "2222222 的动作" }), { target: { value: "drop" } });
    await fireEvent.change(screen.getByRole("combobox", { name: "4444444 的动作" }), { target: { value: "squash" } });
    const squash = screen.getByRole("textbox", { name: "1111111 的说明" }) as HTMLTextAreaElement;
    expect(squash.value).toBe("c1\n\nc4\n\nbody four");
    await fireEvent.input(squash, { target: { value: "c1 and c4" } });

    const preview = screen.getByRole("list", { name: "变基后的提交" });
    const items = within(preview).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("c3 renamed"),
      expect.stringContaining("c1 and c4"),
    ]);
    expect(items[1].textContent).toContain("合并 2 个");
    expect(screen.getByText("丢弃 1 个")).toBeTruthy();

    expect(start.disabled).toBe(false);
    await fireEvent.click(start);
    await waitFor(() => expect(p.onDone).toHaveBeenCalledWith(result()));
    expect(interactiveRebaseStart).toHaveBeenCalledWith(
      "/repo",
      BASE,
      C4,
      [
        { oid: C3, action: "reword", message: "c3 renamed" },
        { oid: C1, action: "pick", message: "c1 and c4" },
        { oid: C2, action: "drop" },
        { oid: C4, action: "squash" },
      ],
      false,
      5,
      1,
    );
  });

  it("已推送时追加确认并提示之后需要安全强推，确认后才允许改写", async () => {
    interactiveRebasePlan.mockResolvedValueOnce(plan({
      published: true,
      publishedRefs: ["origin/main"],
      note: "这些提交已经推送到远程（origin/main）。改写后本地与远程会分叉，之后需要用安全强推（--force-with-lease）更新远程。变基本身不会推送。",
    }));
    interactiveRebaseStart.mockResolvedValueOnce(result());
    const p = props();
    render(InteractiveRebaseModal, p);
    await screen.findByText(/之后需要用安全强推/);
    await fireEvent.change(screen.getByRole("combobox", { name: "2222222 的动作" }), { target: { value: "drop" } });
    await fireEvent.click(screen.getByRole("button", { name: "开始变基…" }));
    expect(interactiveRebaseStart).not.toHaveBeenCalled();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("确认改写已推送的 4 个提交");
    expect(alert.textContent).toContain("强制推送（安全）");

    // 返回不执行。
    await fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(screen.queryByRole("button", { name: /确认改写并开始/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "开始变基…" }));
    await fireEvent.click(screen.getByRole("button", { name: /确认改写并开始/ }));
    await waitFor(() => expect(p.onDone).toHaveBeenCalled());
    expect(interactiveRebaseStart.mock.calls[0][4]).toBe(true);
  });

  it("停在冲突上的结果同样交回外壳，由合并界面继续或中止", async () => {
    interactiveRebasePlan.mockResolvedValueOnce(plan());
    const paused = result({ completed: false, note: "交互式变基停在冲突上（1 个文件）。" });
    interactiveRebaseStart.mockResolvedValueOnce(paused);
    const p = props();
    render(InteractiveRebaseModal, p);
    await screen.findByRole("list", { name: "变基步骤" });
    await fireEvent.click(screen.getByRole("button", { name: "下移 1111111" }));
    await fireEvent.click(screen.getByRole("button", { name: "开始变基" }));
    await waitFor(() => expect(p.onDone).toHaveBeenCalledWith(paused));
  });

  it("打开后仓库有变化时不改写，重新读取计划并清掉编辑", async () => {
    interactiveRebasePlan.mockResolvedValueOnce(plan());
    interactiveRebasePlan.mockResolvedValueOnce(plan({ generation: 8 }));
    interactiveRebaseStart.mockRejectedValueOnce({ code: "rebase_head_changed", message: "当前提交在预览后已经变化，未开始变基。", generation: 7 });
    const p = props();
    render(InteractiveRebaseModal, p);
    await screen.findByRole("list", { name: "变基步骤" });
    await fireEvent.change(screen.getByRole("combobox", { name: "1111111 的动作" }), { target: { value: "drop" } });
    await fireEvent.click(screen.getByRole("button", { name: "开始变基" }));
    await waitFor(() => expect(interactiveRebasePlan).toHaveBeenCalledTimes(2));
    expect(p.onDone).not.toHaveBeenCalled();
    expect(p.onGeneration).toHaveBeenCalledWith(7);
    expect(await screen.findByText(/没有改写提交/)).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "1111111 的动作" }) as HTMLSelectElement).value).toBe("pick");
  });

  it("行内快捷键：P/R/S/F/D 改动作，Alt+↑/↓ 移动一步且焦点留在同一行；说明输入框里不拦截", async () => {
    interactiveRebasePlan.mockResolvedValueOnce(plan());
    render(InteractiveRebaseModal, props());
    const list = await screen.findByRole("list", { name: "变基步骤" });
    const action = (short: string) => screen.getByRole("combobox", { name: `${short} 的动作` }) as HTMLSelectElement;

    await fireEvent.keyDown(action("2222222"), { key: "d" });
    expect(action("2222222").value).toBe("drop");
    await fireEvent.keyDown(action("4444444"), { key: "S" });
    expect(action("4444444").value).toBe("squash");
    await fireEvent.keyDown(action("3333333"), { key: "r" });
    expect(action("3333333").value).toBe("reword");

    // 在说明输入框里打字不改动作。
    const message = screen.getByRole("textbox", { name: "3333333 的说明" });
    await fireEvent.keyDown(message, { key: "d" });
    expect(action("3333333").value).toBe("reword");

    // Alt+↑ 把 c3 移到 c2 之前，焦点回到 c3 的动作下拉。
    action("3333333").focus();
    await fireEvent.keyDown(action("3333333"), { key: "ArrowUp", altKey: true });
    await waitFor(() => {
      const order = within(list).getAllByRole("listitem").map((item) => item.getAttribute("data-irb-oid"));
      expect(order).toEqual([C1, C3, C2, C4]);
    });
    await waitFor(() => expect(document.activeElement).toBe(action("3333333")));
    // 带 Ctrl 的组合键不当作动作快捷键。
    await fireEvent.keyDown(action("1111111"), { key: "d", ctrlKey: true });
    expect(action("1111111").value).toBe("pick");
  });

  it("计划被拒绝时显示原因，不提供开始", async () => {
    interactiveRebasePlan.mockRejectedValueOnce({ code: "rebase_merge_commits", message: "范围内有合并提交。交互式变基不会重放合并提交，未开始变基。" });
    render(InteractiveRebaseModal, props());
    expect((await screen.findByRole("alert")).textContent).toContain("合并提交");
    expect((screen.getByRole("button", { name: "开始变基" }) as HTMLButtonElement).disabled).toBe(true);
    expect(interactiveRebaseStart).not.toHaveBeenCalled();
  });
});
