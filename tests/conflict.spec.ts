import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import {
  composeConflictText,
  hasConflictMarkers,
  keepBothSides,
  normalizeEol,
  parseConflictText,
  resolvedLines,
  unresolvedCount,
} from "../src/lib/conflict";
import type { ConflictView } from "../src/lib/types";
import ConflictResolver from "../src/lib/components/ConflictResolver.svelte";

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

it("冲突解析表：切分、逐字节还原、只替换对应块、换行与残缺标记", async () => {
  await runSteps([
    ["切出公共段与每处冲突，识别标签与 diff3 共同祖先", () => {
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
    }],
    ["不做任何选择时组合结果与原文逐字节一致（LF、CRLF、混用、末行无换行）", () => {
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
    }],
    ["每种选择都只替换对应冲突块，未处理的块保留标记", () => {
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
    }],
    ["CRLF 文件的手动编辑结果沿用文件的行尾", () => {
      const parsed = parseConflictText(TWO.replace(/\n/g, "\r\n"));
      const text = composeConflictText(parsed, { 0: { choice: "custom", lines: ["a", "b"] }, 1: { choice: "ours" } });
      expect(text).toBe("head\r\na\r\nb\r\nmiddle\r\nours two a\r\nours two b\r\ntail\r\n");
    }],
    ["文件末尾的冲突里一侧缺换行时，保留两者不会把两行粘在一起", () => {
      const parsed = parseConflictText("<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m");
      const hunk = parsed.hunks[0];
      hunk.ours = ["x"];
      expect(resolvedLines(hunk, { choice: "ours-theirs" })).toEqual(["x", "y"]);
    }],
    ["标记残缺时不猜，交给整文件编辑；没有标记时没有冲突块", () => {
      expect(parseConflictText("a\n<<<<<<< HEAD\nx\n=======\ny\n").malformed).toBe(true);
      expect(parseConflictText("<<<<<<< HEAD\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m\n").malformed).toBe(true);
      const plain = parseConflictText("ok\n");
      expect(plain.malformed).toBe(false);
      expect(plain.hunks).toHaveLength(0);
      // 更长的箭头串不是本层标记
      expect(parseConflictText("<<<<<<<< not a marker\n").hunks).toHaveLength(0);
      expect(hasConflictMarkers("<<<<<<<< x\n")).toBe(false);
      expect(hasConflictMarkers("x\n>>>>>>> branch\n")).toBe(true);
    }],
  ]);
}, 6 * STEP_TIMEOUT);

it("逐处处理冲突：全选后才能标记，撤销、重置与草稿恢复", async () => {
  await runSteps([
    ["每一处都要明确选择后才能标记，写回的是逐处组合后的完整文本", async () => {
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
    }],
    ["撤销一处后回到未处理，标记再次不可用", async () => {
      renderResolver();
      await fireEvent.click(within(head(0)).getByRole("button", { name: "采用当前" }));
      await fireEvent.click(within(head(1)).getByRole("button", { name: "采用当前" }));
      expect(screen.getByRole("button", { name: "标记编辑结果" }).hasAttribute("disabled")).toBe(false);
      await fireEvent.click(within(head(1)).getByRole("button", { name: /撤销/ }));
      expect(screen.getByRole("button", { name: "标记编辑结果" }).hasAttribute("disabled")).toBe(true);
      expect(head(1).querySelector('[data-hunk-state="pending"]')).toBeTruthy();
    }],
    ["切换文件后恢复草稿；工作区内容变了旧草稿作废", async () => {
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
    }],
    ["正在输入的单处跟随文件草稿恢复，组字、视图切换与批量处理都不会丢字或确认", async () => {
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
    }],
    ["已有处理结果时重置要确认，取消后焦点回到更多按钮", async () => {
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
    }],
    ["整文件编辑里仍有冲突标记时，经确认对话框（ConfirmDialog）再确认才写入", async () => {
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
    }],
  ]);
}, 6 * STEP_TIMEOUT);

it("整文件编辑保持行尾：CRLF、孤立 CR、LF 与混合", async () => {
  await runSteps([
    ["保留双方拼出来只有一种行尾，缺一侧也成立", () => {
      expect(keepBothSides("a\r\nb\r\n", "c\nd\n", "\r\n")).toBe("a\r\nb\r\nc\r\nd\r\n");
      expect(keepBothSides("a\r\n", "b\n", "\n")).toBe("a\nb\n");
      expect(keepBothSides("", "b\r\n", "\r\n")).toBe("b\r\n");
      expect(keepBothSides("", "", "\r\n")).toBe("");
    }],
    ["保留双方后不打字，写回的孤立 \\r 原样保留", async () => {
      const side = (text: string) => ({ present: true, binary: false, truncated: false, text, summary: "" });
      const onResolve = open(TWO, { ours: side("a\rb\n"), theirs: side("c\n") });
      await whole();
      await fireEvent.click(screen.getByRole("button", { name: /保留双方/ }));
      await mark();
      expect(onResolve).toHaveBeenLastCalledWith("text", "a\rb\nc\n");
    }],
    ["打一个字后 CRLF 文件逐字节保持 CRLF", async () => {
      const onResolve = open(CRLF_TWO);
      await whole();
      await type(`${TWO}x\n`);
      await mark();
      expect(onResolve).toHaveBeenCalledWith("text", `${CRLF_TWO}x\r\n`);
    }],
    ["LF 文件写回仍是 LF，不打字时混合行尾原样保留", async () => {
      const mixed = "a\r\nb\r\nc\n";
      const onResolve = open(mixed);
      await whole();
      await mark();
      expect(onResolve).toHaveBeenLastCalledWith("text", mixed);
    }],
    ["混合行尾文件编辑后按主导行尾写回", async () => {
      const onResolve = open("a\r\nb\r\nc\n");
      await whole();
      await type("a\nb\nc\nd\n");
      await mark();
      expect(onResolve).toHaveBeenLastCalledWith("text", "a\r\nb\r\nc\r\nd\r\n");
    }],
    ["删空重打也沿用打开时的行尾", async () => {
      const onResolve = open("a\r\nb\r\n");
      await whole();
      await type("");
      await type(FIXED);
      await mark();
      expect(onResolve).toHaveBeenLastCalledWith("text", crlf(FIXED));
    }],
    ["切回逐处后组合结果和手动编辑都是 CRLF", async () => {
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
    }],
  ]);
}, 7 * STEP_TIMEOUT);
