import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import {
  alignHunk,
  applyEol,
  composeConflictText,
  describeHunkResolution,
  detectEol,
  hasConflictMarkers,
  hunkHint,
  inlineRange,
  keepBothSides,
  normalizeEol,
  parseConflictText,
  resolvedLines,
  resolvedLinesWithOrigin,
  simpleResolution,
  splitRawLines,
  unresolvedCount,
} from "../src/lib/conflict";
import {
  computeMarks,
  exceedsMarkLimit,
  mapLine,
  markKindAt,
  MARK_LINE_LIMIT,
  runsInRange,
  splitMarkLines,
  type ThreeWayMarks,
} from "../src/lib/three-way-marks";
import type { ConflictView } from "../src/lib/types";
import ConflictResolver from "../src/lib/components/ConflictResolver.svelte";
import MergePanel from "../src/lib/components/MergePanel.svelte";
import ThreeWayMerge from "../src/lib/components/ThreeWayMerge.svelte";

/** 提示浮层（use:tooltip）经 aria-describedby 关联的说明文字。 */
function tipText(element: Element): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();
}

const TWO = [
  "head",
  "<<<<<<< HEAD",
  "ours one",
  "=======",
  "theirs one",
  ">>>>>>> feature",
  "middle",
  "<<<<<<< HEAD",
  "ours two a",
  "ours two b",
  "||||||| base",
  "base two",
  "=======",
  "theirs two",
  ">>>>>>> feature",
  "tail",
  "",
].join("\n");

function view(result: string, extra: Partial<ConflictView> = {}): ConflictView {
  return {
    generation: 4,
    path: "src/file.ts",
    kind: "text",
    editable: true,
    ours: { present: true, binary: false, truncated: false, text: "ours\n", summary: "本地" },
    theirs: { present: true, binary: false, truncated: false, text: "theirs\n", summary: "另一侧" },
    result: { present: true, binary: false, truncated: false, text: result, summary: "结果" },
    note: "可以编辑合并结果。",
    ...extra,
  };
}

describe("冲突标记解析", () => {
  it("切出公共段与每处冲突，识别标签与 diff3 共同祖先", () => {
    const parsed = parseConflictText(TWO);
    expect(parsed.malformed).toBe(false);
    expect(parsed.hunks).toHaveLength(2);
    const [first, second] = parsed.hunks;
    expect(first.ours).toEqual(["ours one\n"]);
    expect(first.theirs).toEqual(["theirs one\n"]);
    expect(first.base).toBeNull();
    expect(first.oursLabel).toBe("HEAD");
    expect(first.theirsLabel).toBe("feature");
    expect(second.ours).toEqual(["ours two a\n", "ours two b\n"]);
    expect(second.base).toEqual(["base two\n"]);
    expect(second.baseLabel).toBe("base");
    expect(second.startLine).toBe(7);
  });

  it("不做任何选择时组合结果与原文逐字节一致（LF、CRLF、混用、末行无换行）", () => {
    const samples = [
      TWO,
      TWO.replace(/\n/g, "\r\n"),
      "a\r\nb\n<<<<<<< HEAD\r\nx\n=======\r\ny\n>>>>>>> m\r\nc",
      "<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m",
    ];
    for (const text of samples) {
      const parsed = parseConflictText(text);
      expect(composeConflictText(parsed, {})).toBe(text);
    }
  });

  it("每种选择都只替换对应冲突块，未处理的块保留标记", () => {
    const parsed = parseConflictText(TWO);
    const take = (choice: "ours" | "theirs" | "ours-theirs" | "theirs-ours" | "base" | "none") =>
      composeConflictText(parsed, { 1: { choice } });
    expect(take("ours")).toContain("middle\nours two a\nours two b\ntail\n");
    expect(take("theirs")).toContain("middle\ntheirs two\ntail\n");
    expect(take("ours-theirs")).toContain("middle\nours two a\nours two b\ntheirs two\ntail\n");
    expect(take("theirs-ours")).toContain("middle\ntheirs two\nours two a\nours two b\ntail\n");
    expect(take("base")).toContain("middle\nbase two\ntail\n");
    expect(take("none")).toContain("middle\ntail\n");
    // 第一处没选：标记原样保留
    expect(take("ours")).toContain("<<<<<<< HEAD\nours one\n=======\ntheirs one\n>>>>>>> feature\n");
    expect(unresolvedCount(parsed, { 1: { choice: "ours" } })).toBe(1);
    const done = composeConflictText(parsed, { 0: { choice: "theirs" }, 1: { choice: "custom", lines: ["merged"] } });
    expect(done).toBe("head\ntheirs one\nmiddle\nmerged\ntail\n");
    expect(hasConflictMarkers(done)).toBe(false);
  });

  it("CRLF 文件的手动编辑结果沿用文件的行尾", () => {
    const parsed = parseConflictText(TWO.replace(/\n/g, "\r\n"));
    const text = composeConflictText(parsed, { 0: { choice: "custom", lines: ["a", "b"] }, 1: { choice: "ours" } });
    expect(text).toBe("head\r\na\r\nb\r\nmiddle\r\nours two a\r\nours two b\r\ntail\r\n");
  });

  it("文件末尾的冲突里一侧缺换行时，保留两者不会把两行粘在一起", () => {
    const parsed = parseConflictText("<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m");
    const hunk = parsed.hunks[0];
    hunk.ours = ["x"];
    expect(resolvedLines(hunk, { choice: "ours-theirs" })).toEqual(["x", "y"]);
  });

  it("标记残缺时不猜，交给整文件编辑；没有标记时没有冲突块", () => {
    expect(parseConflictText("a\n<<<<<<< HEAD\nx\n=======\ny\n").malformed).toBe(true);
    expect(parseConflictText("<<<<<<< HEAD\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m\n").malformed).toBe(true);
    const plain = parseConflictText("ok\n");
    expect(plain.malformed).toBe(false);
    expect(plain.hunks).toHaveLength(0);
    // 更长的箭头串不是本层标记
    expect(parseConflictText("<<<<<<<< not a marker\n").hunks).toHaveLength(0);
    expect(hasConflictMarkers("<<<<<<<< x\n")).toBe(false);
    expect(hasConflictMarkers("x\n>>>>>>> branch\n")).toBe(true);
  });

  it("简单冲突：两侧相同或一侧未改动可自动处理，仅空白不同只提示", () => {
    const [identical] = parseConflictText("<<<<<<< A\nx\n=======\nx\n>>>>>>> B\n").hunks;
    expect(hunkHint(identical)).toBe("identical");
    expect(simpleResolution(identical)).toEqual({ choice: "ours" });
    const [oursSame] = parseConflictText("<<<<<<< A\nold\n||||||| O\nold\n=======\nnew\n>>>>>>> B\n").hunks;
    expect(hunkHint(oursSame)).toBe("ours-unchanged");
    expect(simpleResolution(oursSame)).toEqual({ choice: "theirs" });
    const [space] = parseConflictText("<<<<<<< A\nreturn  x;\n=======\nreturn x;\n>>>>>>> B\n").hunks;
    expect(hunkHint(space)).toBe("whitespace");
    expect(simpleResolution(space)).toBeNull();
  });

  it("块内对齐：相同行并排，不同行成对；超大块按行号配对", () => {
    const rows = alignHunk(["a\n", "x\n", "c\n"], ["a\n", "y\n", "z\n", "c\n"]);
    expect(rows.filter((row) => row.same).map((row) => [row.ours, row.theirs])).toEqual([
      [0, 0],
      [2, 3],
    ]);
    expect(rows).toHaveLength(4);
    const big = Array.from({ length: 400 }, (_, index) => `l${index}\n`);
    const paired = alignHunk(big, big.slice(0, 300));
    expect(paired).toHaveLength(400);
    expect(inlineRange("const a = 1;", "const a = 22;")).toEqual({ a: [10, 11], b: [10, 12] });
    expect(inlineRange("same", "same")).toBeNull();
  });


});

describe("逐处处理冲突", () => {
  function renderResolver(result = TWO, extra: Record<string, unknown> = {}) {
    const onResolve = vi.fn();
    const onDraft = vi.fn();
    const utils = render(ConflictResolver, {
      props: {
        view: view(result),
        currentLabel: "main",
        incomingLabel: "feature",
        disabled: false,
        onResolve,
        onDraft,
        ...extra,
      },
    });
    return { ...utils, onResolve, onDraft };
  }

  function head(index: number): HTMLElement {
    const node = document.querySelector<HTMLElement>(`.cr-head[data-hunk="${index}"]`);
    if (!node) throw new Error(`没有渲染冲突 ${index + 1}`);
    return node;
  }

  it("每一处都要明确选择后才能标记，写回的是逐处组合后的完整文本", async () => {
    const { onResolve } = renderResolver();
    const mark = screen.getByRole("button", { name: "标记编辑结果" });
    expect(mark.hasAttribute("disabled")).toBe(true);
    expect(mark.textContent).toContain("还有 2 处未处理");

    await fireEvent.click(within(head(0)).getByRole("button", { name: "采用来源" }));
    expect(screen.getByRole("button", { name: "标记编辑结果" }).hasAttribute("disabled")).toBe(true);
    expect(within(head(0)).getByText("采用来源")).toBeTruthy();

    await fireEvent.click(within(head(1)).getByRole("button", { name: "当前 + 来源" }));
    const ready = screen.getByRole("button", { name: "标记编辑结果" });
    expect(ready.hasAttribute("disabled")).toBe(false);
    await fireEvent.click(ready);
    expect(onResolve).toHaveBeenCalledWith("text", "head\ntheirs one\nmiddle\nours two a\nours two b\ntheirs two\ntail\n");
  });

  it("撤销一处后回到未处理，标记再次不可用", async () => {
    renderResolver();
    await fireEvent.click(within(head(0)).getByRole("button", { name: "采用当前" }));
    await fireEvent.click(within(head(1)).getByRole("button", { name: "采用当前" }));
    expect(screen.getByRole("button", { name: "标记编辑结果" }).hasAttribute("disabled")).toBe(false);
    await fireEvent.click(within(head(1)).getByRole("button", { name: /撤销/ }));
    expect(screen.getByRole("button", { name: "标记编辑结果" }).hasAttribute("disabled")).toBe(true);
    expect(head(1).querySelector('[data-hunk-state="pending"]')).toBeTruthy();
  });

  it("键盘：数字键处理当前一处并前进到下一处未处理，U 撤销", async () => {
    renderResolver();
    const stream = screen.getByRole("region", { name: "逐处处理冲突" });
    await fireEvent.keyDown(stream, { key: "2" });
    expect(head(0).querySelector('[data-hunk-state="resolved"]')?.textContent).toBe("采用来源");
    expect(document.querySelector(".cr-nav-label")?.textContent).toContain("第 2 / 2 处");
    await fireEvent.keyDown(stream, { key: "1" });
    expect(head(1).querySelector('[data-hunk-state="resolved"]')?.textContent).toBe("采用当前");
    await fireEvent.keyDown(stream, { key: "u" });
    expect(head(1).querySelector('[data-hunk-state="pending"]')).toBeTruthy();
    await fireEvent.keyDown(stream, { key: "ArrowUp", altKey: true });
    await fireEvent.keyDown(stream, { key: "5" });
    // 第二处带共同祖先，按 5 采用祖先
    expect(head(1).querySelector('[data-hunk-state="resolved"]')?.textContent).toBe("采用共同祖先");
  });

  it("快捷键提示默认不占行，按需打开，Esc 只收起帮助并把焦点还给冲突流", async () => {
    renderResolver();
    expect(document.querySelector(".cr-keys")).toBeNull();
    const toggle = screen.getByRole("button", { name: "快捷键" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await fireEvent.click(toggle);
    const help = screen.getByRole("dialog", { name: "冲突处理快捷键" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    for (const label of ["上一处未处理", "下一处未处理", "采用当前", "采用来源", "当前 + 来源", "来源 + 当前", "采用共同祖先", "手动编辑", "撤销这一处"]) {
      expect(within(help).getByText(label)).toBeTruthy();
    }

    const bubbled = vi.fn();
    window.addEventListener("keydown", bubbled);
    await fireEvent.keyDown(window, { key: "Escape" });
    window.removeEventListener("keydown", bubbled);
    expect(screen.queryByRole("dialog", { name: "冲突处理快捷键" })).toBeNull();
    expect(bubbled, "Esc 不能继续冒泡去关闭合并窗口").not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "逐处处理冲突" }));

    await fireEvent.click(toggle);
    await fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog", { name: "冲突处理快捷键" })).toBeNull();
  });

  it("次要动作收敛后仍可一次点击，1–5 与按钮一一对应", async () => {
    renderResolver();
    const actions = within(head(1));
    expect(actions.getByRole("button", { name: "采用当前" }).classList.contains("quiet")).toBe(false);
    expect(actions.getByRole("button", { name: "采用来源" }).classList.contains("quiet")).toBe(false);
    for (const name of ["当前 + 来源", "来源 + 当前", "祖先", "编辑"]) {
      expect(actions.getByRole("button", { name }).classList.contains("quiet"), name).toBe(true);
    }
    expect(actions.getByRole("button", { name: "祖先" }).getAttribute("title")).toContain("（5）");
  });

  it("底部落到宿主指定的位置：操作照常，切换或卸载后不残留", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const { onResolve, unmount } = renderResolver(TWO, { footTarget: target });
    const mark = within(target).getByRole("button", { name: "标记编辑结果" });
    expect(document.querySelector("[data-conflict-resolver] .cr-foot")).toBeNull();
    expect(within(target).getByRole("group", { name: "冲突导航" })).toBeTruthy();
    expect(within(target).queryByRole("progressbar"), "还没有进度时不留空槽").toBeNull();

    await fireEvent.click(within(head(0)).getByRole("button", { name: "采用当前" }));
    // 剩余处数在标记按钮上，不再另画一条文件进度。
    expect(mark.textContent).toContain("还有 1 处未处理");
    expect(within(target).queryByRole("progressbar")).toBeNull();
    await fireEvent.click(within(head(1)).getByRole("button", { name: "采用当前" }));
    await fireEvent.click(mark);
    expect(onResolve).toHaveBeenCalledTimes(1);

    unmount();
    expect(target.childElementCount).toBe(0);
    target.remove();
  });

  it("手动编辑一处：在两侧内容基础上改写，完成后计入已处理", async () => {
    const { onResolve } = renderResolver();
    await fireEvent.click(within(head(0)).getByRole("button", { name: "编辑" }));
    const area = screen.getByRole("textbox", { name: "编辑冲突 1 的结果" }) as HTMLTextAreaElement;
    expect(area.value).toBe("ours one\ntheirs one");
    await fireEvent.input(area, { target: { value: "combined one" } });
    await fireEvent.click(screen.getByRole("button", { name: "完成编辑" }));
    expect(within(head(0)).getByText("手动编辑")).toBeTruthy();
    await fireEvent.click(within(head(1)).getByRole("button", { name: "采用来源" }));
    await fireEvent.click(screen.getByRole("button", { name: "标记编辑结果" }));
    expect(onResolve).toHaveBeenCalledWith("text", "head\ncombined one\nmiddle\ntheirs two\ntail\n");
  });

  it("简单冲突一键处理只处理结论确定的那几处", async () => {
    const text = "<<<<<<< A\nsame\n=======\nsame\n>>>>>>> B\nmid\n<<<<<<< A\nx\n=======\ny\n>>>>>>> B\n";
    renderResolver(text);
    await fireEvent.click(screen.getByRole("button", { name: /处理 1 处简单冲突/ }));
    expect(head(0).querySelector('[data-hunk-state="resolved"]')).toBeTruthy();
    expect(head(1).querySelector('[data-hunk-state="pending"]')).toBeTruthy();
  });

  it("切换文件后恢复草稿；工作区内容变了旧草稿作废", async () => {
    const first = renderResolver();
    await fireEvent.click(within(head(0)).getByRole("button", { name: "采用来源" }));
    const draft = first.onDraft.mock.calls.at(-1)?.[0];
    expect(first.onDraft.mock.calls.at(-1)?.[1]).toEqual({ total: 2, done: 1 });
    first.unmount();

    renderResolver(TWO, { draft });
    expect(head(0).querySelector('[data-hunk-state="resolved"]')?.textContent).toBe("采用来源");
    document.body.innerHTML = "";

    renderResolver(`${TWO}extra\n`, { draft });
    expect(head(0).querySelector('[data-hunk-state="pending"]')).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("之前的逐处选择已作废");
    expect(document.querySelector(".cr-draft-note")).toBeTruthy();
  });

  it("正在输入的单处跟随文件草稿恢复，组字、视图切换与批量处理都不会丢字或确认", async () => {
    const first = renderResolver();
    await fireEvent.click(within(head(1)).getByRole("button", { name: "编辑" }));
    const area = await screen.findByRole("textbox", { name: "编辑冲突 2 的结果" });
    await fireEvent.input(area, { target: { value: "刚写到这里" } });
    await fireEvent.keyDown(area, { key: "Enter", ctrlKey: true, isComposing: true });
    await fireEvent.click(screen.getByRole("button", { name: "整文件编辑" }));
    expect(area).toHaveProperty("value", "刚写到这里");
    expect(screen.getByRole("button", { name: "逐处处理" }).getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(screen.getByRole("button", { name: "更多冲突操作" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /其余 2 处都采用来源/ }));
    const [draft, progress] = first.onDraft.mock.calls.at(-1)!;
    expect(progress).toEqual({ total: 2, done: 0 });
    expect(draft.editing).toEqual({ index: 1, text: "刚写到这里" });
    first.unmount();
    const second = renderResolver(TWO, { draft });
    const restored = await screen.findByRole("textbox", { name: "编辑冲突 2 的结果" });
    expect(restored).toHaveProperty("value", "刚写到这里");
    expect(screen.getByRole("button", { name: "标记编辑结果" })).toHaveProperty("disabled", true);
    await fireEvent.keyDown(restored, { key: "Enter", ctrlKey: true });
    expect(second.onDraft.mock.calls.at(-1)?.[1]).toEqual({ total: 2, done: 1 });
    expect(second.onResolve).not.toHaveBeenCalled();
    expect(head(1).querySelector("[data-hunk-state=resolved]")?.textContent).toBe("手动编辑");
  });

  it("只查看三栏、回到逐处处理仍能撤销。预览、长按和按钮上的回车不改变选择", async () => {
    renderResolver();
    const stream = screen.getByRole("region", { name: "逐处处理冲突" });
    await fireEvent.keyDown(stream, { key: "2", repeat: true });
    await fireEvent.keyDown(within(head(0)).getByRole("button", { name: "采用来源" }), { key: "Enter" });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(head(0).querySelector("[data-hunk-state=pending]")).toBeTruthy();
    await fireEvent.click(within(head(0)).getByRole("button", { name: "采用当前" }));
    await fireEvent.click(screen.getByRole("button", { name: "整文件编辑" }));
    await fireEvent.click(screen.getByRole("button", { name: "结果预览" }));
    await fireEvent.keyDown(screen.getByRole("region", { name: "合并结果预览" }), { key: "1" });
    await fireEvent.click(screen.getByRole("button", { name: "逐处处理" }));
    expect(head(1).querySelector("[data-hunk-state=pending]")).toBeTruthy();
    await fireEvent.click(within(head(0)).getByRole("button", { name: "撤销" }));
    expect(head(0).querySelector("[data-hunk-state=pending]")).toBeTruthy();
  });

  it("已有处理结果时重置要确认，取消后焦点回到更多按钮", async () => {
    const { onResolve } = renderResolver();
    await fireEvent.click(within(head(0)).getByRole("button", { name: "采用当前" }));
    const more = screen.getByRole("button", { name: "更多冲突操作" });
    await fireEvent.click(more);
    await fireEvent.click(await screen.findByRole("menuitem", { name: /重置此文件/ }));
    const dialog = await screen.findByRole("dialog", { name: "重置这个文件的处理进度？" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(document.activeElement).toBe(more));
    expect(head(0).querySelector("[data-hunk-state=resolved]")).toBeTruthy();
    await fireEvent.click(more);
    await fireEvent.click(await screen.findByRole("menuitem", { name: /重置此文件/ }));
    await fireEvent.click(await screen.findByRole("button", { name: "重置此文件" }));
    expect(head(0).querySelector("[data-hunk-state=pending]")).toBeTruthy();
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("整文件编辑里仍有冲突标记时，经确认对话框（ConfirmDialog）再确认才写入", async () => {
    const { onResolve } = renderResolver();
    await fireEvent.click(screen.getByRole("button", { name: /整文件编辑/ }));
    const area = screen.getByRole("textbox", { name: "合并结果" }) as HTMLTextAreaElement;
    expect(area.value).toBe(TWO);
    expect(screen.getByText(/结果里仍有冲突标记/)).toBeTruthy();
    // 第一次点击不写入，也不再把按钮原地变成「确认」（二次点击模式已迁移到确认对话框）。
    await fireEvent.click(screen.getByRole("button", { name: "标记编辑结果" }));
    expect(onResolve).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "结果里仍有冲突标记" });
    expect(dialog.textContent).toContain("仍然标记为已解决");
    // 取消：留在整文件编辑，不写入。
    await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(document.querySelector("[data-conflict-markers-confirm]")).toBeNull());
    expect(onResolve).not.toHaveBeenCalled();
    // 再次标记并确认才写入。
    await fireEvent.click(screen.getByRole("button", { name: "标记编辑结果" }));
    const confirm = await waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>("[data-conflict-markers-confirm]");
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.click(confirm);
    expect(onResolve).toHaveBeenCalledWith("text", TWO);
    await waitFor(() => expect(document.querySelector("[data-conflict-markers-confirm]")).toBeNull());
  });

  it("外部合并工具按钮显示默认工具名，其余工具在「更多」菜单里，未配置时给设置入口", async () => {
    const empty = () => ({ presetId: null, executable: "", args: [] });
    const config = {
      editor: empty(), terminal: empty(), diffTool: empty(), mergeTool: empty(),
      tools: [
        { id: "kdiff3", kind: "mergeTool" as const, presetId: "kdiff3-merge", name: "KDiff3", executable: "C:/kdiff3.exe", args: [] },
        { id: "idea-merge", kind: "mergeTool" as const, presetId: "jetbrains-idea-merge", name: "IntelliJ IDEA", executable: "C:/idea64.exe", args: [], version: "2026.3" },
      ],
      defaults: { mergeTool: "kdiff3" },
      repoDefaults: { "C:/work/demo": { mergeTool: "idea-merge" } },
    };
    const onOpenExternalMerge = vi.fn();
    const onOpenSettings = vi.fn();
    const utils = renderResolver(TWO, { onOpenExternalMerge, externalTools: { config, repoKey: "C:/work/demo", onOpenSettings } });
    const button = document.querySelector<HTMLButtonElement>("[data-external-merge-tool]")!;
    // 仓库默认优先于全局默认。
    expect(button.textContent).toContain("用 IntelliJ IDEA 合并");
    // 窄窗口只留图标（.cr-ext-label 隐藏）：可访问名称与完整文案一致，悬停提示仍带工具名。
    expect(button.getAttribute("aria-label")).toBe("用 IntelliJ IDEA 合并");
    expect(button.querySelector(".cr-ext-label")?.textContent).toBe("用 IntelliJ IDEA 合并");
    expect(tipText(button)).toContain("IntelliJ IDEA");
    await fireEvent.click(button);
    expect(onOpenExternalMerge).toHaveBeenLastCalledWith(null);
    await fireEvent.click(screen.getByRole("button", { name: "更多冲突操作" }));
    const menu = await screen.findByRole("menu", { name: "更多冲突操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /用 KDiff3 合并/ }));
    expect(onOpenExternalMerge).toHaveBeenLastCalledWith("kdiff3");
    expect(document.querySelector("[data-external-tool-settings]")).toBeNull();

    utils.unmount();
    renderResolver(TWO, { onOpenExternalMerge, externalTools: { config: { ...config, tools: [], defaults: {}, repoDefaults: {} }, repoKey: "C:/work/demo", onOpenSettings } });
    const greyed = document.querySelector<HTMLButtonElement>("[data-external-merge-tool]")!;
    expect(greyed.getAttribute("aria-disabled")).toBe("true");
    expect(tipText(greyed)).toBe("未配置外部合并工具");
    // aria-disabled 仍可聚焦，但点击不应启动。
    await fireEvent.click(greyed);
    expect(onOpenExternalMerge).toHaveBeenCalledTimes(2);
    expect(greyed.getAttribute("aria-label")).toBe("外部 Merge 工具");
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-external-tool-settings]")!);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("单处编辑与快捷键帮助用 Kbd 渲染按键，不手写修饰键", async () => {
    renderResolver();
    await fireEvent.click(screen.getByRole("button", { name: "快捷键" }));
    const help = screen.getByRole("dialog", { name: "冲突处理快捷键" });
    expect(help.querySelectorAll(".kbd-combo").length).toBeGreaterThanOrEqual(11);
    expect(help.textContent).toContain("F7");
  });

  it("整文件编辑后回到逐处处理，以编辑后的文本为新起点", async () => {
    renderResolver();
    await fireEvent.click(screen.getByRole("button", { name: /整文件编辑/ }));
    const edited = TWO.replace("<<<<<<< HEAD\nours one\n=======\ntheirs one\n>>>>>>> feature\n", "fixed\n");
    await fireEvent.input(screen.getByRole("textbox", { name: "合并结果" }), { target: { value: edited } });
    await fireEvent.click(screen.getByRole("button", { name: /逐处处理/ }));
    expect(document.querySelectorAll(".cr-head")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "标记编辑结果" }).textContent).toContain("还有 1 处未处理");
  });

  it("未冲突的大段内容默认折叠，可以展开", async () => {
    const body = Array.from({ length: 500 }, (_, index) => `line ${index}`).join("\n");
    renderResolver(`${body}\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m\n${body}\n`);
    const folds = document.querySelectorAll(".cr-fold");
    expect(folds.length).toBe(2);
    expect(folds[0].textContent).toContain("497 行未冲突内容");
    expect(document.querySelectorAll(".cr-line").length).toBeLessThan(20);
    await fireEvent.click(within(folds[0] as HTMLElement).getByRole("button", { name: /行未冲突内容/ }));
    // 展开后上方 500 行都成了普通行，但仍只渲染视口附近的一屏（虚拟滚动）。
    expect(document.querySelector(".cr-line .code")?.textContent).toBe("line 0");
    const rendered = document.querySelectorAll(".cr-line").length;
    expect(rendered).toBeGreaterThan(30);
    expect(rendered).toBeLessThan(80);
  });

  it("超过 600 列的长行也进标尺，行钉在舞台里、只有代码按 --code-x 平移", async () => {
    const long = `${"中".repeat(900)}END`;
    renderResolver(`<<<<<<< HEAD\nx\n=======\n${long}\n>>>>>>> m\n`);
    expect(document.querySelector<HTMLElement>(".code-ruler.half span")?.dataset.text).toBe(long);
    const scroller = document.querySelector(".cr-scroll") as HTMLElement;
    scroller.scrollLeft = 120;
    await fireEvent.scroll(scroller);
    expect(scroller.style.getPropertyValue("--code-x")).toBe("120px");
    const pair = document.querySelector(".code-stage .cr-pair") as HTMLElement;
    expect(pair.style.left).toBe("");
    expect(pair.querySelectorAll(".cr-half .code-in")).toHaveLength(2);
    expect(pair.querySelector(".ln .code-in")).toBeNull();
  });

  it("结果预览按整行计算行程，长行不省略", async () => {
    const long = `${"a".repeat(800)}END`;
    renderResolver(`${long}\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m\n`);
    await fireEvent.click(screen.getByRole("button", { name: "结果预览" }));
    const ruler = document.querySelector(".code-ruler") as HTMLElement;
    expect(ruler.classList.contains("half")).toBe(false);
    expect(ruler.querySelector<HTMLElement>("span")?.dataset.text).toBe(long);
    expect(document.querySelector(".cr-line .code-in")?.textContent).toBe(long);
  });

  it("已解决冲突逐行标注来源，并支持不撤销直接展开对照两侧", async () => {
    const parsed = parseConflictText(TWO);
    expect(resolvedLinesWithOrigin(parsed.hunks[1], { choice: "ours-theirs" })).toEqual([
      { text: "ours two a", origin: "ours" },
      { text: "ours two b", origin: "ours" },
      { text: "theirs two", origin: "theirs" },
    ]);
    expect(describeHunkResolution(parsed.hunks[1], { choice: "ours-theirs" })).toBe("当前 2 行 + 来源 1 行");

    renderResolver();
    await fireEvent.click(within(head(1)).getByRole("button", { name: "当前 + 来源" }));
    expect(head(1).querySelector(".cr-res-summary")?.textContent).toBe("当前 2 行 + 来源 1 行");
    const origins = [...document.querySelectorAll(".cr-line.res .cr-origin")].map((node) => node.textContent);
    expect(origins).toEqual(["当前", "当前", "来源"]);
    // 默认收起原始两栏，只剩第一处未解决冲突的 1 行 cr-pair
    expect(document.querySelectorAll(".cr-pair")).toHaveLength(1);

    // 点击「对照两侧」在不撤销选择的前提下同时展开原始对比与合并结果
    const compareBtn = within(head(1)).getByRole("button", { name: "对照两侧" });
    await fireEvent.click(compareBtn);
    expect(compareBtn.getAttribute("aria-pressed")).toBe("true");
    expect(head(1).querySelector('[data-hunk-state="resolved"]')?.textContent).toBe("当前在前，保留两者");
    expect(document.querySelector(".cr-cols.reshead")?.textContent).toContain("合并结果");
    expect(document.querySelectorAll(".cr-pair").length).toBeGreaterThan(1);

    // 切到结果预览后，合并进来的行同样保留当前/来源标记
    await fireEvent.click(screen.getByRole("button", { name: "结果预览" }));
    const previewOrigins = [...document.querySelectorAll(".cr-line.res .cr-origin")].map((node) => node.textContent);
    expect(previewOrigins).toEqual(["当前", "当前", "来源"]);
  });
});

describe("结果栏来源标记", () => {
  const kinds = (marks: ThreeWayMarks) => Array.from({ length: marks.lines }, (_, line) => markKindAt(marks, line));
  const OURS = "head\nours a\nours b\nmiddle\nshared\ntail\n";
  const THEIRS = "head\ntheirs a\nmiddle\nshared\ntail\n";

  it("填入当前后，只有当前侧的行标为来自当前，两侧都有的行不标", () => {
    const marks = computeMarks(OURS, OURS, THEIRS);
    expect(kinds(marks)).toEqual(["same", "ours", "ours", "same", "same", "same"]);
    expect(marks.runs).toEqual([{ kind: "ours", from: 1, to: 3 }]);
  });

  it("填入来源后，只有来源侧的行标为来自来源", () => {
    expect(kinds(computeMarks(THEIRS, OURS, THEIRS))).toEqual(["same", "theirs", "same", "same", "same"]);
  });

  it("手动修改的行标为手动编辑，其余行不受影响", () => {
    const edited = OURS.replace("ours b", "typed by hand");
    expect(kinds(computeMarks(edited, OURS, THEIRS))).toEqual(["same", "ours", "manual", "same", "same", "same"]);
  });

  it("保留双方时两段分别归到各自一侧", () => {
    const both = "ours a\ntheirs a\n";
    expect(kinds(computeMarks(both, "ours a\n", "theirs a\n"))).toEqual(["ours", "theirs"]);
  });

  it("被挪动的行仍算来源，不算手动编辑", () => {
    const moved = "tail\nhead\nours a\n";
    expect(kinds(computeMarks(moved, "head\nours a\ntail\n", "head\ntail\n"))).not.toContain("manual");
  });

  it("冲突标记行单独成类，不算手动编辑；来源里本来就有的同形文字不算标记", () => {
    const text = "<<<<<<< HEAD\nours a\n=======\ntheirs a\n>>>>>>> main\n";
    expect(kinds(computeMarks(text, "ours a\n", "theirs a\n"))).toEqual(["marker", "ours", "marker", "theirs", "marker"]);
    expect(kinds(computeMarks("=======\n", "=======\n", "x\n"))).toEqual(["ours"]);
  });

  it("比较忽略行尾，CRLF 文件读回 LF 不会整份变成手动编辑", () => {
    const crlf = "a\r\nb\r\n";
    expect(splitMarkLines(crlf)).toEqual(["a", "b"]);
    expect(kinds(computeMarks("a\nb\n", crlf, crlf))).toEqual(["same", "same"]);
  });

  it("空文本和末尾无换行都能处理", () => {
    expect(computeMarks("", "", "").lines).toBe(0);
    expect(splitMarkLines("a\n\n")).toEqual(["a", ""]);
    expect(kinds(computeMarks("a", "a\n", "b\n"))).toEqual(["ours"]);
  });

  it("只取视口附近的区段", () => {
    const runs = [
      { kind: "ours", from: 0, to: 2 },
      { kind: "manual", from: 10, to: 12 },
      { kind: "theirs", from: 20, to: 30 },
    ] as const;
    expect(runsInRange(runs, 11, 25).map((run) => run.kind)).toEqual(["manual", "theirs"]);
    expect(runsInRange(runs, 3, 9)).toEqual([]);
  });

  it("行数不同时按内容换算：插入之后的行仍对到同一内容", () => {
    const ours = Array.from({ length: 100 }, (_, index) => `line ${index}`);
    const longer = [...ours.slice(0, 50), ...Array.from({ length: 30 }, (_, index) => `new ${index}`), ...ours.slice(50)];
    const marks = computeMarks(`${longer.join("\n")}\n`, `${ours.join("\n")}\n`, `${ours.join("\n")}\n`);
    expect(mapLine(marks.ours.result, marks.ours.side, 10)).toBe(10);
    expect(mapLine(marks.ours.result, marks.ours.side, 90)).toBe(60);
    expect(mapLine(marks.ours.side, marks.ours.result, 60)).toBe(90);
    expect(mapLine(marks.ours.result, marks.ours.side, 130)).toBe(100);
    expect(mapLine([], [], 3)).toBe(0);
  });



  it("超过上限时关闭标记", () => {
    expect(exceedsMarkLimit("a\n", "b\n")).toBe(false);
    expect(exceedsMarkLimit("a\n".repeat(MARK_LINE_LIMIT + 1))).toBe(true);
    expect(exceedsMarkLimit("a\n".repeat(MARK_LINE_LIMIT))).toBe(false);
  });
});

describe("逐处导航跨文件", () => {
  function renderNav(text = TWO, extra: Record<string, unknown> = {}) {
    const onExhausted = vi.fn(() => false);
    render(ConflictResolver, {
      props: {
        view: view(text),
        currentLabel: "main",
        incomingLabel: "feature",
        disabled: false,
        onResolve: () => {},
        onExhausted,
        ...extra,
      },
    });
    return { onExhausted };
  }
  const label = () => document.querySelector(".cr-nav-label")?.textContent?.replace(/\s+/g, " ").trim();
  const stream = () => screen.getByRole("region", { name: "逐处处理冲突" });
  const ONE = "<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m\n";

  it("文件内还有下一处时留在文件内，走完才交给宿主", async () => {
    const { onExhausted } = renderNav();
    await fireEvent.click(screen.getByRole("button", { name: "下一处冲突" }));
    expect(label()).toContain("第 2 / 2 处");
    expect(onExhausted).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "下一处未处理" }));
    expect(onExhausted).toHaveBeenCalledWith(1, true);
  });

  it("宿主没有别的文件时在本文件绕回；只有一处时留在原地", async () => {
    renderNav();
    await fireEvent.keyDown(stream(), { key: "F7", shiftKey: true });
    expect(label()).toContain("第 2 / 2 处");
    await fireEvent.keyDown(stream(), { key: "ArrowDown", altKey: true });
    expect(label()).toContain("第 1 / 2 处");
  });

  it("只有 1 处冲突时下一处未处理也交给宿主", async () => {
    const { onExhausted } = renderNav(ONE);
    await fireEvent.keyDown(stream(), { key: "F7" });
    expect(onExhausted).toHaveBeenCalledWith(1, true);
  });

  it("本文件全部选好后不再绕回，告诉宿主无处可留", async () => {
    const { onExhausted } = renderNav(ONE);
    await fireEvent.keyDown(stream(), { key: "1" });
    await fireEvent.keyDown(stream(), { key: "F7" });
    expect(onExhausted).toHaveBeenCalledWith(1, false);
    expect(label()).toContain("第 1 / 1 处");
    expect(screen.queryByRole("button", { name: "下一处未处理" }), "无处可去时不留空转按钮").toBeNull();
    expect(screen.getByText(/标记后可以完成合并/)).toBeTruthy();
  });

  it("其他文件还有未处理时，本文件选完也保留下一处未处理", async () => {
    renderNav(ONE, { pendingElsewhere: 2, fileIndex: 1, fileTotal: 3 });
    await fireEvent.keyDown(stream(), { key: "1" });
    expect(screen.getByRole("button", { name: "下一处未处理" })).toBeTruthy();
    expect(label()).toBe("文件 1 / 3· 第 1 / 1 处");
  });

  it("从上一文件跳来时定位末处未处理，并把焦点交给冲突流", async () => {
    renderNav(TWO, { entry: "last" });
    await tick();
    await tick();
    expect(label()).toContain("第 2 / 2 处");
    expect(document.activeElement).toBe(stream());
  });

  it("跳来时跳过已经选好的，定位首处未处理", async () => {
    const original = TWO;
    const draft = { original, base: original, resolutions: { 0: { choice: "ours" as const } }, whole: null };
    renderNav(TWO, { entry: "first", draft });
    expect(label()).toContain("第 2 / 2 处");
  });

  it("单处编辑没完成时不离开文件，编辑内容还在", async () => {
    const { onExhausted } = renderNav(ONE);
    await fireEvent.keyDown(stream(), { key: "e" });
    const area = await screen.findByRole("textbox", { name: "编辑冲突 1 的结果" });
    await fireEvent.input(area, { target: { value: "half done" } });
    await fireEvent.click(screen.getByRole("button", { name: "下一处未处理" }));
    expect(onExhausted).not.toHaveBeenCalled();
    expect(screen.getByText("先完成正在编辑的一处，再切换文件。")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "编辑冲突 1 的结果" }) as HTMLTextAreaElement).value).toBe("half done");
  });

  for (const [name, finish] of [
    ["取消", () => fireEvent.click(screen.getByRole("button", { name: "取消" }))],
    ["完成编辑", () => fireEvent.click(screen.getByRole("button", { name: /完成编辑/ }))],
    ["切换视图", () => fireEvent.click(screen.getByRole("button", { name: "结果预览" }))],
  ] as const) {
    it(`编辑以${name}结束时，“先完成编辑”的提示一起消失`, async () => {
      renderNav(ONE);
      await fireEvent.keyDown(stream(), { key: "e" });
      await screen.findByRole("textbox", { name: "编辑冲突 1 的结果" });
      await fireEvent.click(screen.getByRole("button", { name: "下一处未处理" }));
      expect(screen.getByText("先完成正在编辑的一处，再切换文件。")).toBeTruthy();
      await finish();
      await tick();
      expect(screen.queryByText("先完成正在编辑的一处，再切换文件。")).toBeNull();
    });
  }

  it("整文件编辑按文件为单位移动，结果栏里 F7 也生效，普通按键仍是输入", async () => {
    const { onExhausted } = renderNav(TWO, { fileIndex: 2, fileTotal: 3, pendingElsewhere: 1 });
    await fireEvent.click(screen.getByRole("button", { name: /整文件编辑/ }));
    expect(label()).toBe("文件 2 / 3");
    const area = screen.getByRole("textbox", { name: "合并结果" });
    await fireEvent.keyDown(area, { key: "F7" });
    expect(onExhausted).toHaveBeenCalledWith(1, false);
    await fireEvent.keyDown(area, { key: "ArrowUp", altKey: true });
    expect(onExhausted).toHaveBeenLastCalledWith(-1, false);
    onExhausted.mockClear();
    await fireEvent.keyDown(area, { key: "n" });
    expect(onExhausted).not.toHaveBeenCalled();
  });
});

describe("三栏联动与来源标记", () => {
  /** happy-dom 不排版：给每个滚动容器一份真实几何，scrollTop 按上限截断。 */
  function layout(node: HTMLElement, lines: number, height = 400, width = 300, contentWidth = 2000) {
    let top = 0;
    let left = 0;
    const maxTop = 16 + lines * 20 - height;
    Object.defineProperties(node, {
      scrollHeight: { configurable: true, get: () => 16 + lines * 20 },
      clientHeight: { configurable: true, get: () => height },
      scrollTop: { configurable: true, get: () => top, set: (value: number) => (top = Math.max(0, Math.min(maxTop, value))) },
      clientWidth: { configurable: true, get: () => width },
      scrollWidth: { configurable: true, get: () => contentWidth },
      scrollLeft: { configurable: true, get: () => left, set: (value: number) => (left = Math.max(0, Math.min(contentWidth - width, value))) },
    });
    return node;
  }

  const body = (count: number, from = 0) => Array.from({ length: count }, (_, index) => `line ${from + index}`);
  const joined = (lines: string[]) => `${lines.join("\n")}\n`;

  function renderThree(oursLines: string[], theirsLines: string[], resultLines: string[]) {
    render(ThreeWayMerge, {
      props: {
        view: view(joined(resultLines), {
          ours: { present: true, binary: false, truncated: false, text: joined(oursLines), summary: "" },
          theirs: { present: true, binary: false, truncated: false, text: joined(theirsLines), summary: "" },
        }),
        resultText: joined(resultLines),
        disabled: false,
        onResult: () => {},
        onChoice: () => {},
        onResolve: () => {},
        onReset: () => {},
      },
    });
    return {
      ours: layout(screen.getByRole("region", { name: "当前分支版本" }), oursLines.length),
      theirs: layout(screen.getByRole("region", { name: "来源分支版本" }), theirsLines.length),
      result: layout(screen.getByRole("textbox", { name: "合并结果" }), resultLines.length),
    };
  }

  const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  it("滚动任意一栏，另外两栏纵向、横向都跟随", async () => {
    const lines = body(300);
    const panes = renderThree(lines, lines, lines);
    for (const [from, others] of [
      ["ours", ["result", "theirs"]],
      ["result", ["ours", "theirs"]],
      ["theirs", ["ours", "result"]],
    ] as const) {
      await frames();
      panes[from].scrollTop = from === "ours" ? 800 : from === "result" ? 1600 : 2400;
      panes[from].scrollLeft = from === "ours" ? 120 : from === "result" ? 240 : 360;
      await fireEvent.scroll(panes[from]);
      for (const other of others) {
        expect(panes[other].scrollTop, `${from} → ${other}`).toBeCloseTo(panes[from].scrollTop, 0);
        expect(panes[other].scrollLeft, `${from} → ${other}`).toBe(panes[from].scrollLeft);
      }
    }
  });

  it("写入引起的回声不反向带动，防止回环", async () => {
    const lines = body(300);
    const panes = renderThree(lines, lines, lines);
    panes.ours.scrollTop = 800;
    await fireEvent.scroll(panes.ours);
    // 回声到达时用户已经继续滚动：回声不能把主动栏拉回去。
    panes.theirs.scrollTop = 100;
    await fireEvent.scroll(panes.theirs);
    expect(panes.ours.scrollTop).toBe(800);
    await frames();
    await fireEvent.scroll(panes.theirs);
    expect(panes.ours.scrollTop, "放开后这一栏可以成为新的主动栏").not.toBe(800);
  });

  it("行数不同时按内容对齐，同时到顶、同时到底", async () => {
    const ours = body(300);
    const extra = Array.from({ length: 100 }, (_, index) => `added ${index}`);
    const result = [...ours.slice(0, 100), ...extra, ...ours.slice(100)];
    const panes = renderThree(ours, ours, result);
    panes.ours.scrollTop = 3000;
    await fireEvent.scroll(panes.ours);
    const progress = 3000 / (16 + 300 * 20 - 400);
    const focusLine = (3000 + 392 * progress - 8) / 20;
    expect(focusLine).toBeGreaterThan(100);
    const expected = (focusLine + 100) * 20 + 8 - 392 * progress;
    expect(panes.result.scrollTop, "第 100 行之后差出插入的 100 行").toBeCloseTo(expected, 0);

    await frames();
    panes.ours.scrollTop = 1e6;
    await fireEvent.scroll(panes.ours);
    expect(panes.result.scrollTop, "到底时结果栏也到底").toBeCloseTo(16 + 400 * 20 - 400, 0);
    await frames();
    panes.ours.scrollTop = 0;
    await fireEvent.scroll(panes.ours);
    expect(panes.result.scrollTop).toBe(0);
  });

  it("结果栏有图例，标记层按行定位，文本一字不改", async () => {
    const ours = ["same", "only ours", "tail"];
    const theirs = ["same", "only theirs", "tail"];
    const result = ["same", "only ours", "typed", "only theirs", "tail"];
    const { result: area } = renderThree(ours, theirs, result);
    expect((area as HTMLTextAreaElement).value).toBe(joined(result));
    const legend = document.querySelector(".three-way-legend");
    for (const text of ["当前", "来源", "手动编辑", "两侧相同"]) expect(legend?.textContent).toContain(text);
    await vi.waitFor(() => expect(document.querySelectorAll(".three-way-mark")).toHaveLength(3));
    const mark = (kind: string) => document.querySelector<HTMLElement>(`.three-way-mark.${kind}`)?.getAttribute("style");
    expect(mark("ours")).toContain("top: 28px");
    expect(mark("manual")).toContain("top: 48px");
    expect(mark("theirs")).toContain("top: 68px");
    expect(document.querySelector(".three-way-gutter-row.manual")?.textContent).toBe("3手");
    expect((area as HTMLTextAreaElement).value, "标记后文本不变").toBe(joined(result));
  });

  it("编辑后标记随内容更新", async () => {
    const ours = ["a", "b"];
    const theirs = ["a", "c"];
    const props = {
      view: view("a\nb\n", {
        ours: { present: true, binary: false, truncated: false, text: joined(ours), summary: "" },
        theirs: { present: true, binary: false, truncated: false, text: joined(theirs), summary: "" },
      }),
      resultText: "a\nb\n",
      disabled: false,
      onResult: () => {},
      onChoice: () => {},
      onResolve: () => {},
      onReset: () => {},
    };
    const { rerender } = render(ThreeWayMerge, { props });
    await vi.waitFor(() => expect(document.querySelector(".three-way-mark.ours")).toBeTruthy());
    await rerender({ ...props, resultText: "a\nhand\n" });
    await vi.waitFor(() => expect(document.querySelector(".three-way-mark.manual")).toBeTruthy());
    expect(document.querySelector(".three-way-mark.ours")).toBeNull();
  });

  it("超大文件关闭标记并说明，滚动退回按比例", async () => {
    const big = "x\n".repeat(MARK_LINE_LIMIT + 1);
    render(ThreeWayMerge, {
      props: {
        view: view(big, {
          ours: { present: true, binary: false, truncated: false, text: big, summary: "" },
          theirs: { present: true, binary: false, truncated: false, text: "y\n", summary: "" },
        }),
        resultText: big,
        disabled: false,
        onResult: () => {},
        onChoice: () => {},
        onResolve: () => {},
        onReset: () => {},
      },
    });
    expect(document.querySelector(".three-way-legend")?.textContent).toContain("已关闭来源标记");
    expect(document.querySelector(".three-way-mark")).toBeNull();
    const ours = layout(screen.getByRole("region", { name: "当前分支版本" }), 1000);
    const area = layout(screen.getByRole("textbox", { name: "合并结果" }), 2000);
    ours.scrollTop = (16 + 1000 * 20 - 400) / 2;
    await fireEvent.scroll(ours);
    expect(area.scrollTop).toBeCloseTo((16 + 2000 * 20 - 400) / 2, 0);
  });

  function renderReadonly(extra: Partial<ConflictView>) {
    render(ThreeWayMerge, {
      props: {
        view: view("r\n", { editable: false, kind: "modify_delete", ...extra }),
        resultText: "",
        disabled: false,
        onResult: () => {},
        onChoice: () => {},
        onResolve: () => {},
        onReset: () => {},
      },
    });
  }
  const deleted = { present: false, binary: false, truncated: false, text: null, summary: "另一侧删除了文件" };

  it("修改/删除带文本时，结果栏的 pre 才是滚动元素，两个方向都联动", async () => {
    renderReadonly({ theirs: deleted });
    expect(document.querySelector(".three-way-legend")).toBeNull();
    expect(document.querySelector(".three-way-merge")?.classList.contains("has-text")).toBe(true);
    const ours = layout(screen.getByRole("region", { name: "当前分支版本" }), 200);
    const pre = layout(document.querySelector<HTMLElement>(".three-way-pane.result > pre") as HTMLElement, 200);
    ours.scrollTop = 500;
    await fireEvent.scroll(ours);
    expect(pre.scrollTop).toBeCloseTo(500, 0);
    await frames();
    pre.scrollTop = 1200;
    pre.scrollLeft = 80;
    await fireEvent.scroll(pre);
    expect(ours.scrollTop).toBeCloseTo(1200, 0);
    expect(ours.scrollLeft).toBe(80);
  });

  it("只有说明文字的只读冲突没有 has-text，仍收成自然高度", () => {
    const summary = (text: string) => ({ present: true, binary: true, truncated: false, text: null, summary: text });
    renderReadonly({ kind: "binary", ours: summary("本地"), theirs: summary("另一侧"), result: summary("结果") });
    expect(document.querySelector(".three-way-merge")?.classList.contains("has-text")).toBe(false);
    expect(document.querySelector(".three-way-pane.result > pre")).toBeNull();
  });

  it("到底时跟随栏取真实上限，小数像素的 scrollTop 也算到底", async () => {
    const ours = body(300);
    const extra = Array.from({ length: 37 }, (_, index) => `added ${index}`);
    const panes = renderThree(ours, ours, [...ours.slice(0, 280), ...extra, ...ours.slice(280)]);
    panes.ours.scrollTop = 16 + 300 * 20 - 400 - 0.5;
    await fireEvent.scroll(panes.ours);
    expect(panes.result.scrollTop).toBe(16 + 337 * 20 - 400);
    expect(panes.theirs.scrollTop).toBe(16 + 300 * 20 - 400);
  });

  it("穿过对面没有的大段插入时，跟随栏不反向漂移", async () => {
    const ours = body(300);
    const extra = Array.from({ length: 200 }, (_, index) => `added ${index}`);
    const panes = renderThree(ours, ours, [...ours.slice(0, 50), ...extra, ...ours.slice(50)]);
    const walk = async (from: number, to: number, step: number) => {
      const seen: number[] = [];
      for (let top = from; step > 0 ? top <= to : top >= to; top += step) {
        panes.result.scrollTop = top;
        await fireEvent.scroll(panes.result);
        seen.push(panes.ours.scrollTop);
      }
      return seen;
    };
    const down = await walk(0, 9600, 400);
    expect(down.every((top, index) => index === 0 || top >= down[index - 1]), `向下：${down.join(",")}`).toBe(true);
    const up = await walk(9600, 0, -400);
    expect(up.every((top, index) => index === 0 || top <= up[index - 1]), `向上：${up.join(",")}`).toBe(true);
    expect(up.at(-1), "回到顶也真正到顶").toBe(0);
  });

  it("纯横向滚动不改变任何一栏的纵向位置", async () => {
    const ours = body(300);
    const extra = Array.from({ length: 100 }, (_, index) => `added ${index}`);
    const panes = renderThree(ours, ours, [...ours.slice(0, 100), ...extra, ...ours.slice(100)]);
    panes.ours.scrollTop = 3000;
    await fireEvent.scroll(panes.ours);
    await frames();
    const top = panes.result.scrollTop;
    for (const offset of [7, -7]) {
      panes.result.scrollTop = top + offset;
      await frames();
      panes.ours.scrollLeft = 200 + offset;
      await fireEvent.scroll(panes.ours);
      expect(panes.result.scrollTop).toBe(top + offset);
      await frames();
    }
    expect(panes.result.scrollLeft).toBe(193);
  });
});

describe("整文件编辑的行尾", () => {
  const crlf = (text: string) => text.replace(/\n/g, "\r\n");
  const CRLF_TWO = crlf(TWO);

  /** 真实 textarea 读回的 value 永远是 LF：happy-dom 不做这一步，这里按浏览器的结果写入。 */
  async function type(value: string) {
    await fireEvent.input(screen.getByRole("textbox", { name: "合并结果" }), { target: { value: normalizeEol(value) } });
  }

  function open(text: string, extra: Partial<ConflictView> = {}, props: Record<string, unknown> = {}) {
    const onResolve = vi.fn();
    render(ConflictResolver, {
      props: { view: view(text, extra), currentLabel: "main", incomingLabel: "feature", disabled: false, onResolve, ...props },
    });
    return onResolve;
  }

  const whole = () => fireEvent.click(screen.getByRole("button", { name: /整文件编辑/ }));
  const mark = async () => {
    await fireEvent.click(screen.getByRole("button", { name: "标记编辑结果" }));
    const confirm = document.querySelector<HTMLButtonElement>("[data-conflict-markers-confirm]");
    if (confirm) await fireEvent.click(confirm);
  };
  const FIXED = "one\ntwo\nthree\n";

  it("行尾工具：规范化幂等，主导行尾按多数派，平手算 LF", () => {
    expect(normalizeEol("a\r\nb\rc\n")).toBe("a\nb\nc\n");
    expect(applyEol("a\nb\n", "\r\n")).toBe("a\r\nb\r\n");
    expect(applyEol("a\r\nb\r\n", "\r\n"), "已是 CRLF 不会叠成 \\r\\r\\n").toBe("a\r\nb\r\n");
    expect(applyEol("a\r\nb\n", "\n")).toBe("a\nb\n");
    expect(detectEol("a\r\nb\r\nc\n")).toBe("\r\n");
    expect(detectEol("a\r\nb\n")).toBe("\n");
    expect(detectEol("没有换行", null, "x\r\n"), "结果没有换行时看两侧").toBe("\r\n");
    expect(detectEol("", null)).toBe("\n");
  });

  it("保留双方拼出来只有一种行尾，缺一侧也成立", () => {
    expect(keepBothSides("a\r\nb\r\n", "c\nd\n", "\r\n")).toBe("a\r\nb\r\nc\r\nd\r\n");
    expect(keepBothSides("a\r\n", "b\n", "\n")).toBe("a\nb\n");
    expect(keepBothSides("", "b\r\n", "\r\n")).toBe("b\r\n");
    expect(keepBothSides("", "", "\r\n")).toBe("");
  });

  it("保留双方不把孤立的 \\r 拆成换行", () => {
    expect(keepBothSides("a\rb\n", "c\n", "\n")).toBe("a\rb\nc\n");
    expect(keepBothSides("a\rb\r\n", "c\r\n", "\r\n")).toBe("a\rb\r\nc\r\n");
  });

  it("保留双方后不打字，写回的孤立 \\r 原样保留", async () => {
    const side = (text: string) => ({ present: true, binary: false, truncated: false, text, summary: "" });
    const onResolve = open(TWO, { ours: side("a\rb\n"), theirs: side("c\n") });
    await whole();
    await fireEvent.click(screen.getByRole("button", { name: /保留双方/ }));
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", "a\rb\nc\n");
  });

  it("填入另一侧后再打字，整份按打开时的主导行尾写回", async () => {
    const side = (text: string) => ({ present: true, binary: false, truncated: false, text, summary: "" });
    const onResolve = open(CRLF_TWO, { ours: side("o1\no2\n") });
    await whole();
    await fireEvent.click(screen.getByRole("button", { name: /填入当前/ }));
    await mark();
    expect(onResolve, "不打字是那一侧的原样字节").toHaveBeenLastCalledWith("text", "o1\no2\n");
    await type("o1\no2\nx\n");
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", "o1\r\no2\r\nx\r\n");
  });

  it("打一个字后 CRLF 文件逐字节保持 CRLF", async () => {
    const onResolve = open(CRLF_TWO);
    await whole();
    await type(`${TWO}x\n`);
    await mark();
    expect(onResolve).toHaveBeenCalledWith("text", `${CRLF_TWO}x\r\n`);
  });

  it("LF 文件写回仍是 LF，不打字时混合行尾原样保留", async () => {
    const mixed = "a\r\nb\r\nc\n";
    const onResolve = open(mixed);
    await whole();
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", mixed);
  });

  it("混合行尾文件编辑后按主导行尾写回", async () => {
    const onResolve = open("a\r\nb\r\nc\n");
    await whole();
    await type("a\nb\nc\nd\n");
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", "a\r\nb\r\nc\r\nd\r\n");
  });

  it("删空重打也沿用打开时的行尾", async () => {
    const onResolve = open("a\r\nb\r\n");
    await whole();
    await type("");
    await type(FIXED);
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", crlf(FIXED));
  });

  it("整文件的保留双方同一行尾，之后再打字也不变", async () => {
    const side = (text: string) => ({ present: true, binary: false, truncated: false, text, summary: "" });
    const onResolve = open(CRLF_TWO, { ours: side("o1\r\no2\r\n"), theirs: side("t1\r\nt2\r\n") });
    await whole();
    await fireEvent.click(screen.getByRole("button", { name: /保留双方/ }));
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", "o1\r\no2\r\nt1\r\nt2\r\n");
    await type("o1\no2\nt1\nt2\nx\n");
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", "o1\r\no2\r\nt1\r\nt2\r\nx\r\n");
  });

  it("切回逐处后组合结果和手动编辑都是 CRLF", async () => {
    const onResolve = open(CRLF_TWO);
    await whole();
    await type(TWO.replace("head\n", "edited\n"));
    await fireEvent.click(screen.getByRole("button", { name: /逐处处理/ }));
    expect(document.querySelectorAll(".cr-head")).toHaveLength(2);
    const stream = screen.getByRole("region", { name: "逐处处理冲突" });
    await fireEvent.keyDown(stream, { key: "1" });
    await fireEvent.keyDown(stream, { key: "e" });
    await fireEvent.input(await screen.findByRole("textbox", { name: "编辑冲突 2 的结果" }), { target: { value: "hand a\nhand b" } });
    await fireEvent.click(screen.getByRole("button", { name: /完成编辑/ }));
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", "edited\r\nours one\r\nmiddle\r\nhand a\r\nhand b\r\ntail\r\n");
  });

  it("草稿恢复后继续打字仍是 CRLF", async () => {
    const onResolve = open(CRLF_TWO, {}, { draft: { original: CRLF_TWO, base: CRLF_TWO, resolutions: {}, whole: crlf("saved\n") } });
    expect((screen.getByRole("textbox", { name: "合并结果" }) as HTMLTextAreaElement).value).toBe("saved\n");
    await type("saved\nmore\n");
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", crlf("saved\nmore\n"));
  });

  it("MergePanel 直接用的三栏：oninput 已还原行尾", async () => {
    const onResult = vi.fn();
    render(ThreeWayMerge, {
      props: { view: view("a\r\nb\r\n"), resultText: "a\r\nb\r\n", disabled: false, onResult, onChoice: () => {}, onResolve: () => {}, onReset: () => {} },
    });
    await type("a\nb\nc\n");
    expect(onResult).toHaveBeenCalledWith("a\r\nb\r\nc\r\n");
  });

  it("CRLF 内容回传时不写回 textarea，光标不跳", async () => {
    const onResolve = open(CRLF_TWO);
    await whole();
    const area = screen.getByRole("textbox", { name: "合并结果" }) as HTMLTextAreaElement;
    expect(area.value, "展示给 textarea 的是规范化文本").toBe(TWO);
    const native = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), "value") as PropertyDescriptor;
    const writes: string[] = [];
    Object.defineProperty(area, "value", {
      configurable: true,
      get: () => native.get?.call(area),
      set: (value: string) => {
        writes.push(value);
        native.set?.call(area, value);
      },
    });
    native.set?.call(area, `${TWO}x`);
    area.setSelectionRange(3, 3);
    await fireEvent.input(area);
    await tick();
    expect(writes, "Svelte 没有把文本写回").toEqual([]);
    expect(area.selectionStart).toBe(3);
    await mark();
    expect(onResolve).toHaveBeenLastCalledWith("text", `${CRLF_TWO}x`);
  });
});

describe("冲突菜单键盘闭环与合并冲突筛选自清理（T2）", () => {
  afterEach(() => vi.restoreAllMocks());

  it("ConflictResolver 更多冲突操作菜单支持打开聚焦、方向键/Home/End、Tab 收起与 Esc 归还焦点", async () => {
    render(ConflictResolver, {
      props: {
        view: view(TWO),
        currentLabel: "main",
        incomingLabel: "feature",
        disabled: false,
        onResolve: vi.fn(),
        onDraft: vi.fn(),
      },
    });

    const trigger = screen.getByRole("button", { name: "更多冲突操作" });
    trigger.focus();
    await fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await tick();

    const items = [...document.querySelectorAll<HTMLButtonElement>('.cr-menu [role="menuitem"]:not(:disabled)')];
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(document.activeElement).toBe(items[0]);

    await fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    await fireEvent.keyDown(items[1], { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    await fireEvent.keyDown(items[items.length - 1], { key: "Home" });
    expect(document.activeElement).toBe(items[0]);

    // Esc 收起并将焦点归还给触发按钮
    await fireEvent.keyDown(items[0], { key: "Escape" });
    await tick();
    expect(screen.queryByRole("menu", { name: "更多冲突操作" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // ArrowUp 打开末项，Tab 收起菜单
    await fireEvent.keyDown(trigger, { key: "ArrowUp" });
    await tick();
    const reopened = [...document.querySelectorAll<HTMLButtonElement>('.cr-menu [role="menuitem"]:not(:disabled)')];
    expect(document.activeElement).toBe(reopened[reopened.length - 1]);
    await fireEvent.keyDown(reopened[reopened.length - 1], { key: "Tab" });
    await tick();
    expect(screen.queryByRole("menu", { name: "更多冲突操作" })).toBeNull();
  });

  it("MergePanel 剩余冲突数降到 <=6 时自动清空筛选，且筛选期间已解决分区与空态保持一致", async () => {
    const sevenPaths = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts", "src/g.ts"];
    const makeSession = (paths: string[], generation: number) => ({
      generation,
      operation: "merge" as const,
      canContinue: true,
      canAbort: true,
      source: "feature",
      target: "main",
      headOid: "a".repeat(40),
      note: "",
      conflicts: paths.map((p) => ({ path: p, kind: "text" as const })),
      unresolved: paths.length,
      snapshot: {
        generation,
        branch: {
          name: "main",
          detached: false,
          unborn: false,
          headOid: "a".repeat(40),
          upstream: null,
          ahead: 0,
          behind: 0,
          liveRemoteChecked: false,
          remoteCheckedAtMs: null,
          remoteCheckStale: false,
        },
        files: paths.map((p) => ({
          path: p,
          originalPath: null,
          staged: "none" as const,
          unstaged: "none" as const,
          untracked: false,
          unmerged: true,
        })),
      },
    });

    const seven = makeSession(sevenPaths, 4);
    const six = makeSession(sevenPaths.slice(1), 5);
    vi.spyOn(api, "mergeSession").mockResolvedValue(seven as never);
    vi.spyOn(api, "branchState").mockResolvedValue({ generation: 4, defaultBranch: "main", branches: [] } as never);
    vi.spyOn(api, "conflictView").mockImplementation(async (_repo, filePath, generation) => view(TWO, { path: filePath, generation }));
    const apply = vi.spyOn(api, "resolveConflict").mockResolvedValue(six as never);

    render(MergePanel, {
      props: {
        opened: {
          summary: { name: "twiglane", path: "/repo/conflict-filter" },
          generation: 4,
          snapshot: seven.snapshot,
          draft: "",
          watchDegraded: false,
        },
        disabled: false,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenStash: vi.fn(),
      },
    });

    const filterInput = await screen.findByLabelText("筛选冲突文件");
    // 筛选到只剩 src/a.ts，解决它后总冲突从 7 降到 6，筛选框隐藏同时 fileFilter 自动清空
    await fireEvent.input(filterInput, { target: { value: "src/a.ts" } });
    expect(document.querySelectorAll(".conflict-file")).toHaveLength(1);

    // 打开 src/a.ts 并使用整文件采用当前版本解决冲突
    await fireEvent.click(document.querySelector<HTMLButtonElement>(".conflict-file")!);
    await waitFor(() => expect(screen.getByRole("button", { name: "更多冲突操作" })).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "更多冲突操作" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /整个文件使用当前版本/ }));
    expect(apply).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole("button", { name: "采用当前并标记" }));

    // 冲突数降到 6：筛选框自动隐藏，且 fileFilter 自动清空，其余 6 个未解决冲突 + 1 个已解决文件全部可见
    await waitFor(() => expect(screen.queryByLabelText("筛选冲突文件")).toBeNull());
    await waitFor(() => expect(document.querySelectorAll(".conflict-file").length).toBe(7));
    expect(screen.queryByText("没有匹配的冲突文件。")).toBeNull();
  });
});
