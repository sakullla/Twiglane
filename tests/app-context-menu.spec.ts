import { waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyContextTarget, editActions, editableEntries, saveSelection } from "../src/lib/app-context-menu";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

function host(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.appendChild(root);
  return root;
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

describe("classifyContextTarget", () => {
  it("密码与只读框不泄露，剪贴板等待期间不写错位置", async () => {
    await runSteps([
      ["组件已处理、终端交给自己；输入框与选中文字给编辑菜单；其它只拦原生菜单", () => {
        const root = host(`
      <div id="plain">plain text</div>
      <input id="text" />
      <input id="check" type="checkbox" />
      <textarea id="area"></textarea>
      <div id="rich" contenteditable="true"><b id="bold">x</b></div>
      <div class="xterm"><span id="term">$</span></div>
    `);
        const at = (id: string) => ({ defaultPrevented: false, target: root.querySelector(`#${id}`) });
        expect(classifyContextTarget({ defaultPrevented: true, target: root.querySelector("#plain") }).kind).toBe("pass");
        expect(classifyContextTarget(at("term")).kind).toBe("pass");
        expect(classifyContextTarget(at("text")).kind).toBe("editable");
        expect(classifyContextTarget(at("area")).kind).toBe("editable");
        expect(classifyContextTarget(at("check")).kind).toBe("suppress");
        expect(classifyContextTarget(at("plain")).kind).toBe("suppress");

        const range = document.createRange();
        range.setStart(root.querySelector("#plain")!.firstChild!, 0);
        range.setEnd(root.querySelector("#plain")!.firstChild!, 5);
        window.getSelection()!.addRange(range);
        expect(classifyContextTarget(at("plain"))).toEqual({ kind: "selection", text: "plain" });
      }],
      ["只读输入框不能剪切粘贴，密码框不能复制", () => {
        const root = host(`<input id="ro" readonly value="abc" /><input id="pw" type="password" value="secret" />`);
        const actions = { cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), selectAll: vi.fn() };
        const ro = root.querySelector<HTMLInputElement>("#ro")!;
        ro.setSelectionRange(0, 2);
        const roEntries = editableEntries(ro, actions);
        const reason = (entries: typeof roEntries, id: string) => entries.find((entry) => "id" in entry && entry.id === id) as { disabledReason?: string };
        expect(reason(roEntries, "cut").disabledReason).toBeTruthy();
        expect(reason(roEntries, "paste").disabledReason).toBeTruthy();
        expect(reason(roEntries, "copy").disabledReason).toBeUndefined();
        const pw = root.querySelector<HTMLInputElement>("#pw")!;
        pw.setSelectionRange(0, 3);
        expect(reason(editableEntries(pw, actions), "copy").disabledReason).toBe("密码不能复制");
      }],
      ["剪贴板拒绝时保留原文并提示，授权后只删除已写入剪贴板的选区", async () => {
        const field = host('<textarea>正文说明</textarea>').querySelector("textarea")!;
        field.focus();
        field.setSelectionRange(0, 2);
        const failure = vi.fn();
        const writeText = vi.fn().mockRejectedValueOnce(new Error("禁止访问")).mockResolvedValueOnce(undefined);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        const actions = editActions(field, saveSelection(field), document, failure);
        actions.cut();
        await waitFor(() => expect(failure).toHaveBeenCalledWith(expect.stringContaining("保留原文")));
        expect(field.value).toBe("正文说明");
        expect(writeText).toHaveBeenCalledWith("正文");
        actions.cut();
        await waitFor(() => expect(field.value).toBe("说明"));
      }],
      ["剪切或粘贴等待授权期间切换焦点、移动选区、更新内容都不会写入错误位置", async () => {
        const root = host('<input value="abc"/><textarea>当前草稿</textarea>');
        const field = root.querySelector("input")!;
        const other = root.querySelector("textarea")!;
        const warn = vi.fn();
        const writeText = vi.fn(async () => {});
        const readText = vi.fn(async () => "外部片段");
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText, readText } });
        field.focus();
        field.setSelectionRange(0, 1);
        const actions = editActions(field, saveSelection(field), document, warn);
        actions.cut();
        field.setSelectionRange(1, 2);
        await waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
        expect(field.value).toBe("abc");
        actions.paste();
        other.focus();
        await waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
        expect(other.value).toBe("当前草稿");
        expect(document.activeElement).toBe(other);
        actions.paste();
        field.value = "new";
        field.setSelectionRange(0, 1);
        await waitFor(() => expect(warn).toHaveBeenCalledTimes(3));
        expect(field.value).toBe("new");
      }],
      ["密码框不会通过剪切或复制回退路径写入剪贴板", () => {
        const field = host('<input type="password" value="secret"/>').querySelector("input")!;
        field.select();
        const writeText = vi.fn();
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        const actions = editActions(field, saveSelection(field));
        actions.cut();
        actions.copy();
        expect(writeText).not.toHaveBeenCalled();
      }],
      ["粘贴写回打开菜单时记下的选区位置", async () => {
        const root = host(`<input id="field" value="hello world" />`);
        const field = root.querySelector<HTMLInputElement>("#field")!;
        field.focus();
        field.setSelectionRange(6, 11);
        const saved = saveSelection(field);
        field.setSelectionRange(0, 0);
        const readText = vi.fn(async () => "there");
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText, writeText: vi.fn(async () => {}) } });
        const onInput = vi.fn();
        field.addEventListener("input", onInput);
        editActions(field, saved).paste();
        await waitFor(() => expect(field.value).toBe("hello there"));
        expect(onInput).toHaveBeenCalled();
      }],
    ]);
  }, 6 * STEP_TIMEOUT);
});
