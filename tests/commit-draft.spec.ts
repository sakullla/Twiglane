import { fireEvent, render, screen } from "@testing-library/svelte";
import { openComposerMenu, useComposerItem } from "./helpers/composer";
import { diffTool, useDiffTool } from "./helpers/diff-tools";
import { createRawSnippet, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTextDiff } from "../src/lib/diff";
import { hasCommitSummary } from "../src/lib/ui";
import CommitDraft, {
  DEFAULT_COMMIT_OPTIONS,
  MESSAGE_HEIGHT_COMPACT,
  MESSAGE_HEIGHT_DEFAULT,
  MESSAGE_HEIGHT_MAX,
  MESSAGE_HEIGHT_MIN,
  appendCoAuthor,
  applyConventionalPrefix,
  applyFixupPrefix,
  clampMessageHeight,
  countActiveCommitOptions,
  extractConventionalPrefixes,
  isIdentityOrSigningError,
} from "../src/lib/components/CommitDraft.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";
import { resetAllShortcutBindings, setShortcutBinding } from "../src/lib/shortcut-bindings.svelte";

/** 提示浮层（use:tooltip）经 aria-describedby 关联的说明文字：不可用原因与可用时的说明都在这里。 */
function tipText(element: Element): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();
}

/** 提交区除说明框外的高度和面板高度：上限 = 面板 − 其余部分 − 文件列表保留的 300。 */
const LAYOUT_CHROME = 118;
const LAYOUT_PANEL = 772;
const LAYOUT_LIMIT = LAYOUT_PANEL - LAYOUT_CHROME - 300;

/**
 * happy-dom 没有布局，clientHeight 恒为 0 时上限计算直接跳过，问题看不出来。
 * 这里让尺寸跟着说明框已渲染的 style 走，与真实 DOM 一样：状态变了、DOM 没刷新时读到的还是旧值。
 */
function mockLayout(panel = LAYOUT_PANEL) {
  vi.restoreAllMocks();
  const textareaHeight = (element: HTMLElement) => {
    const area = element.querySelector<HTMLTextAreaElement>("textarea[data-commit-body]");
    return area ? Number.parseFloat(area.style.height || "0") : 0;
  };
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this instanceof HTMLTextAreaElement) return Number.parseFloat(this.style.height || "0");
    return this.matches(".composer") ? LAYOUT_CHROME + textareaHeight(this) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.querySelector(":scope > .composer") ? panel : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.querySelector(":scope > .composer") ? 340 : 0;
  });
}

function mockPanelHeight(panel: number) {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.querySelector(":scope > .composer") ? panel : 0;
  });
}

function renderDraft(extra: Record<string, unknown> = {}) {
  const onInput = vi.fn();
  const onCommit = vi.fn();
  const utils = render(CommitDraft, {
    props: {
      branch: "feature/ui",
      scope: "提交到 feature/ui · 2 个已暂存文件",
      paths: ["a.ts", "b.ts"],
      value: "",
      disabled: false,
      onInput,
      onBlur: () => {},
      onCommit,
      onScope: () => {},
      ...extra,
    },
  });
  return { ...utils, onInput, onCommit };
}

const message = () => screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLInputElement;
const body = () => document.querySelector<HTMLTextAreaElement>("[data-commit-body]");
const handle = () => screen.getByRole("separator", { name: "调整提交说明高度" });

afterEach(() => vi.restoreAllMocks());

describe("提交区", () => {
  beforeEach(() => localStorage.clear());

  it("筛选外的已暂存文件提示与不能提交原因、错误、部分暂存、跳过钩子同时可见", async () => {
    const { rerender } = renderDraft();
    await rerender({
      hiddenStaged: 2,
      partialScope: true,
      error: "pre-commit 拒绝了提交",
      options: { ...DEFAULT_COMMIT_OPTIONS, noVerify: true },
    });
    const text = (selector: string) => document.querySelector(selector)?.textContent?.trim();
    expect(text("[data-commit-hidden-staged]")).toBe("另有 2 个已暂存文件在筛选外，也会提交");
    expect(text("[data-commit-blocker]")).toBe("填写提交说明后即可提交");
    expect(text("[data-commit-error]")).toBe("pre-commit 拒绝了提交");
    expect(text("[data-commit-partial-scope]")).toBe("含部分暂存");
    const described = tipText(screen.getByRole("button", { name: "提交到本地" }));
    for (const part of ["本次跳过提交钩子", "另有 2 个已暂存文件在筛选外", "填写提交说明后即可提交"]) expect(described).toContain(part);
  });

  it("结构化摘要与按需正文无损互转；第一行为空时不能提交", async () => {
    const { onInput } = renderDraft({ value: "修复登录\n\n原因：令牌过期" });
    expect(document.querySelectorAll(".composer [data-commit-summary], .composer [data-commit-body]")).toHaveLength(2);
    expect(message().value).toBe("修复登录");
    expect(body()?.value).toBe("原因：令牌过期");
    await fireEvent.input(message(), { target: { value: "修复登录跳转" } });
    expect(onInput).toHaveBeenLastCalledWith("修复登录跳转\n\n原因：令牌过期");
    expect(hasCommitSummary("修复登录\n\n正文")).toBe(true);
    expect(hasCommitSummary("\n\n只有正文")).toBe(false);
    document.body.innerHTML = "";
    renderDraft({ value: "\n\n只有正文" });
    expect(screen.getByRole("button", { name: "提交到本地" }).getAttribute("aria-disabled")).toBe("true");
    expect(tipText(screen.getByRole("button", { name: "提交到本地" }))).toBe("填写提交说明后即可提交");
    expect(document.querySelector("[data-commit-blocker]")?.textContent).toBe("填写提交说明后即可提交");
  });

  it("第一行超过建议长度时给出计数提示，超过 72 个字符转为警示", () => {
    renderDraft({ value: "x".repeat(60) });
    expect(document.querySelector(".composer-count")?.textContent).toBe("60/72");
    expect(document.querySelector(".composer-count")?.className).toContain("near");
    document.body.innerHTML = "";
    renderDraft({ value: `${"x".repeat(80)}\n\n正文不计入` });
    expect(document.querySelector(".composer-count")?.className).toContain("over");
  });

  it("正文静止且为空时默认收起仅保留单行摘要，展开后按记住的高度呈现，含正文时保持展开", async () => {
    localStorage.setItem("twiglane.commitMessageHeight", "240");
    const outside = document.createElement("button");
    document.body.append(outside);
    renderDraft();
    expect(body(), "静止空草稿时不挂载正文框，把高度留给文件列表").toBeNull();
    expect(MESSAGE_HEIGHT_COMPACT).toBeLessThan(MESSAGE_HEIGHT_MIN);

    await fireEvent.click(document.querySelector("[data-body-toggle]")!);
    expect(body()?.style.height, "展开正文后使用已保存高度").toBe("240px");
    await fireEvent.pointerDown(document.querySelector(".composer-more")!);
    expect(body()?.style.height, "点提交区内的按钮不改变布局，否则按钮会在按下时移位").toBe("240px");
    await fireEvent.pointerDown(outside);
    expect(body(), "点到提交区外才收起空正文").toBeNull();

    await fireEvent.click(document.querySelector("[data-body-toggle]")!);
    expect(body()?.style.height).toBe("240px");
    await fireEvent.focusIn(outside);
    expect(body(), "键盘把焦点移走也收起空正文").toBeNull();
    outside.remove();

    document.body.innerHTML = "";
    renderDraft({ value: "草稿\n\n正文内容" });
    expect(body()?.style.height, "有正文内容时不收起").toBe("240px");
  });

  it("空说明也能用键盘调高：分隔线聚焦时展开，否则调整看不见", async () => {
    renderDraft();
    await fireEvent.focus(handle());
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_DEFAULT}px`);
    await fireEvent.keyDown(handle(), { key: "ArrowUp" });
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_DEFAULT + 16}px`);
  });

  it("手动折叠非空正文不改动草稿，切换到另一份正文时会自动展开", async () => {
    const value = "fix: 导航\n\n第一段\n第二段";
    const { rerender, onInput } = renderDraft({ value });
    await fireEvent.keyDown(body()!, { key: "Escape", isComposing: true });
    expect(body()).not.toBeNull();
    await fireEvent.keyDown(body()!, { key: "Escape" });
    expect(body()).toBeNull();
    const toggle = screen.getByRole("button", { name: "展开已填写的详细说明" });
    expect(toggle.textContent).toContain("2 行");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(message());
    await fireEvent.keyDown(message(), { key: "Enter" });
    expect(body()?.value).toBe("第一段\n第二段");
    await fireEvent.click(toggle);
    expect(body()).toBeNull();
    expect(onInput).not.toHaveBeenCalled();
    await rerender({ value: "feat: 启动\n\n模板正文" });
    expect(body()?.value).toBe("模板正文");
  });

  it("冲突未解时可以写草稿，开启空提交也不能通过按钮或快捷键写入", async () => {
    const onCommitPush = vi.fn();
    const { onCommit, onInput, rerender } = renderDraft({
      value: "保留草稿",
      hasConflicts: true,
      options: { ...DEFAULT_COMMIT_OPTIONS, allowEmpty: true },
      onCommitPush,
    });
    await fireEvent.input(message(), { target: { value: "补充背景" } });
    expect(onInput).toHaveBeenCalledWith("补充背景");
    await fireEvent.keyDown(message(), { key: "Enter", metaKey: true });
    for (const name of ["提交到本地", "提交并推送"]) {
      const button = screen.getByRole("button", { name });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(tipText(button)).toContain("先解决文件冲突");
      await fireEvent.click(button);
    }
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCommitPush).not.toHaveBeenCalled();
    await rerender({ hasConflicts: false });
    await fireEvent.click(screen.getByRole("button", { name: "提交到本地" }));
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("取消拖动不写入说明高度，第二个指针不能终止拖动", async () => {
    renderDraft();
    await fireEvent.pointerDown(handle(), { button: 0, clientY: 460, pointerId: 1 });
    await fireEvent.pointerMove(handle(), { clientY: 320, pointerId: 1 });
    await fireEvent.pointerUp(handle(), { clientY: 300, pointerId: 2 });
    expect(body()?.style.height).toBe(MESSAGE_HEIGHT_COMPACT + 140 + "px");
    await fireEvent.pointerCancel(handle(), { pointerId: 1 });
    expect(body()).toBeNull();
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBeNull();
  });

  it("提交选项按 Esc 回到开关，勾选的风险提示仍然可见", async () => {
    const onOptionsChange = vi.fn();
    renderDraft({ options: { ...DEFAULT_COMMIT_OPTIONS, noVerify: true }, onOptionsChange });
    const button = await useComposerItem("data-commit-options-toggle");
    const signoff = document.querySelector("[data-commit-opt-signoff]")!;
    expect(document.activeElement).toBe(signoff);
    await fireEvent.keyDown(signoff, { key: "Escape" });
    expect(document.querySelector("[data-commit-options-panel]")).toBeNull();
    expect(document.activeElement).toBe(button);
    const warning = document.querySelector("[data-commit-noverify-warning]")!;
    expect(warning).toBeTruthy();
    expect(warning.closest(".composer-scroll")).toBeNull();
    expect(document.querySelector(".composer-commit")?.getAttribute("aria-describedby")?.split(" ")).toContain(warning.id);
    await fireEvent.click(screen.getByRole("button", { name: "恢复执行提交钩子" }));
    expect(onOptionsChange).toHaveBeenCalledWith(expect.objectContaining({ noVerify: false }));
  });

  it("提交并推送的文字任何宽度都完整显示，不再收成图标", () => {
    renderDraft();
    expect(document.querySelector(".composer-commit-label")?.textContent).toBe("提交到本地");
    expect(document.querySelector(".composer-push-label")?.textContent).toBe("提交并推送");
  });

  it("默认正文框够写几行，上沿分隔线可用键盘调高调低并记住", async () => {
    renderDraft({ value: "草稿\n\n正文" });
    expect(MESSAGE_HEIGHT_DEFAULT).toBeGreaterThanOrEqual(100);
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_DEFAULT}px`);
    expect(handle().getAttribute("aria-valuenow")).toBe(String(MESSAGE_HEIGHT_DEFAULT));
    await fireEvent.keyDown(handle(), { key: "ArrowUp" });
    await fireEvent.keyDown(handle(), { key: "ArrowUp" });
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_DEFAULT + 32}px`);
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe(String(MESSAGE_HEIGHT_DEFAULT + 32));
    await fireEvent.keyDown(handle(), { key: "Home" });
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_MIN}px`);
    await fireEvent.dblClick(handle());
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_DEFAULT}px`);

    localStorage.setItem("twiglane.commitMessageHeight", "240");
    document.body.innerHTML = "";
    renderDraft({ value: "草稿\n\n正文" });
    expect(body()?.style.height).toBe("240px");
  });

  it("收起态按下分隔线不跳变，拖动从显示高度起算，松手后结果保持可见并记住", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    renderDraft();
    await fireEvent.pointerDown(handle(), { button: 0, clientY: 500, pointerId: 1 });
    expect(body()?.style.height, "按下时分隔线不能和指针错开").toBe(`${MESSAGE_HEIGHT_COMPACT}px`);
    await fireEvent.pointerMove(handle(), { clientY: 380, pointerId: 1 });
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_COMPACT + 120}px`);
    await fireEvent.pointerUp(handle(), { clientY: 380, pointerId: 1 });
    expect(body()?.style.height, "松手不收回").toBe(`${MESSAGE_HEIGHT_COMPACT + 120}px`);
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe(String(MESSAGE_HEIGHT_COMPACT + 120));

    await fireEvent.pointerDown(document.querySelector(".composer-more")!);
    expect(body()?.style.height, "点提交区内部仍不收起").toBe(`${MESSAGE_HEIGHT_COMPACT + 120}px`);
    await fireEvent.pointerDown(outside);
    expect(body(), "离开提交区才收起空正文").toBeNull();
    await fireEvent.click(document.querySelector("[data-body-toggle]")!);
    expect(body()?.style.height, "再次展开回到拖出来的高度").toBe(`${MESSAGE_HEIGHT_COMPACT + 120}px`);
    outside.remove();
  });

  it("收起态只点一下或手抖不改变布局，也不改写记住的高度", async () => {
    localStorage.setItem("twiglane.commitMessageHeight", "240");
    renderDraft();
    await fireEvent.pointerDown(handle(), { button: 0, clientY: 500, pointerId: 1 });
    await fireEvent.pointerMove(handle(), { clientY: 498, pointerId: 1 });
    await fireEvent.pointerUp(handle(), { clientY: 498, pointerId: 1 });
    expect(body()).toBeNull();
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("240");
  });

  it("收起态向下拖没有效果，不改写记住的高度", async () => {
    localStorage.setItem("twiglane.commitMessageHeight", "240");
    renderDraft();
    await fireEvent.pointerDown(handle(), { button: 0, clientY: 500, pointerId: 1 });
    await fireEvent.pointerMove(handle(), { clientY: 560, pointerId: 1 });
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_COMPACT}px`);
    await fireEvent.pointerUp(handle(), { clientY: 560, pointerId: 1 });
    expect(body()).toBeNull();
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("240");
  });

  it("收起态上拖没到最小高度按点击处理：恢复收起，不改写记住的高度", async () => {
    localStorage.setItem("twiglane.commitMessageHeight", "240");
    renderDraft();
    for (const clientY of [496, 490, 481]) {
      await fireEvent.pointerDown(handle(), { button: 0, clientY: 500, pointerId: 1 });
      await fireEvent.pointerMove(handle(), { clientY, pointerId: 1 });
      expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_COMPACT + 500 - clientY}px`);
      await fireEvent.pointerUp(handle(), { clientY, pointerId: 1 });
      expect(body(), `上拖 ${500 - clientY}px`).toBeNull();
      expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("240");
    }
  });

  it("收起态刚好拖到最小高度时算一次调整", async () => {
    renderDraft();
    const clientY = 500 - (MESSAGE_HEIGHT_MIN - MESSAGE_HEIGHT_COMPACT);
    await fireEvent.pointerDown(handle(), { button: 0, clientY: 500, pointerId: 1 });
    await fireEvent.pointerMove(handle(), { clientY, pointerId: 1 });
    await fireEvent.pointerUp(handle(), { clientY, pointerId: 1 });
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_MIN}px`);
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe(String(MESSAGE_HEIGHT_MIN));
  });

  it("窗口收紧过的高度上拖动再拖回原位，不把收紧值写成偏好", async () => {
    mockLayout();
    localStorage.setItem("twiglane.commitMessageHeight", "500");
    renderDraft({ value: "草稿\n\n正文" });
    expect(body()?.style.height).toBe(`${LAYOUT_LIMIT}px`);
    await fireEvent.pointerDown(handle(), { button: 0, clientY: 500, pointerId: 1 });
    await fireEvent.pointerMove(handle(), { clientY: 540, pointerId: 1 });
    await fireEvent.pointerMove(handle(), { clientY: 500, pointerId: 1 });
    await fireEvent.pointerUp(handle(), { clientY: 500, pointerId: 1 });
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("500");
  });

  describe("可用空间变化时重算上限", () => {
    type Callback = () => void;
    let observers: { callback: Callback; targets: Element[] }[];

    beforeEach(() => {
      observers = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          entry: { callback: Callback; targets: Element[] };
          constructor(callback: Callback) {
            this.entry = { callback, targets: [] };
            observers.push(this.entry);
          }
          observe(target: Element) {
            this.entry.targets.push(target);
          }
          disconnect() {
            this.entry.targets = [];
          }
        },
      );
    });

    afterEach(() => vi.unstubAllGlobals());

    const fire = async () => {
      for (const observer of observers) observer.callback();
      await tick();
    };

    it("同时观察提交区和父面板", () => {
      renderDraft({ value: "草稿\n\n正文" });
      const section = document.querySelector(".composer")!;
      expect(observers).toHaveLength(1);
      expect(observers[0].targets).toEqual([section, section.parentElement]);
    });

    it("栏宽变窄、提交区变高时收紧说明框，不改写保存值", async () => {
      mockLayout();
      localStorage.setItem("twiglane.commitMessageHeight", "300");
      renderDraft({ value: "草稿\n\n正文" });
      expect(body()?.style.height).toBe("300px");
      // 没有窗口 resize：按钮堆叠让提交区其余部分从 118 变成 200。
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
        if (this instanceof HTMLTextAreaElement) return Number.parseFloat(this.style.height || "0");
        const area = this.querySelector<HTMLTextAreaElement>("textarea[data-commit-body]");
        return this.matches(".composer") ? 200 + (area ? Number.parseFloat(area.style.height || "0") : 0) : 0;
      });
      await fire();
      expect(body()?.style.height).toBe(`${LAYOUT_PANEL - 200 - 300}px`);
      expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("300");
    });

    it("隐藏的左栏不参与计算，显示回来后按当前空间恢复", async () => {
      mockLayout(420);
      localStorage.setItem("twiglane.commitMessageHeight", "90");
      renderDraft({ value: "草稿\n\n正文" });
      expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_MIN}px`);
      // 隐藏期间宽度为 0：量到的高度没有意义，不更新。
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(0);
      mockPanelHeight(LAYOUT_PANEL);
      await fire();
      expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_MIN}px`);
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
        return this.querySelector(":scope > .composer") ? 340 : 0;
      });
      await fire();
      expect(body()?.style.height).toBe("90px");
      expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("90");
    });

    it("矮窗口正文收起态也能正确钳制高度：展开不越界跳变，键盘 End 不持久化越界值", async () => {
      mockLayout(500);
      localStorage.setItem("twiglane.commitMessageHeight", "240");
      renderDraft();
      expect(body()).toBeNull();
      // 挂载时虽未渲染 textarea，fit() 已按真实 chrome 钳制到 82px 且不覆盖保存的 240
      expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("240");
      await fireEvent.click(document.querySelector("[data-body-toggle]")!);
      expect(body()?.style.height, "展开正文立即落在该窗口上限 82px，不越界跳变").toBe("82px");
      expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("240");

      // 收起后从收起态用键盘 End 调高，持久化值也必须钳制在 82px
      document.body.innerHTML = "";
      mockLayout(500);
      localStorage.setItem("twiglane.commitMessageHeight", "60");
      renderDraft();
      expect(body()).toBeNull();
      await fireEvent.keyDown(handle(), { key: "End" });
      expect(body()?.style.height).toBe("82px");
      expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("82");
    });
  });

  describe("真实布局尺寸下的上限", () => {
    /** 拖到目标高度再松手：松手值和保存值都必须等于松手前的显示值。 */
    async function dragTo(target: number, startHeight: number) {
      await fireEvent.pointerDown(handle(), { button: 0, clientY: 600, pointerId: 1 });
      await fireEvent.pointerMove(handle(), { clientY: 600 - (target - startHeight), pointerId: 1 });
      const before = body()!.style.height;
      await fireEvent.pointerUp(handle(), { clientY: 600 - (target - startHeight), pointerId: 1 });
      await tick();
      expect(body()!.style.height, `拖到 ${target}`).toBe(before);
      expect(`${localStorage.getItem("twiglane.commitMessageHeight")}px`).toBe(before);
      return before;
    }

    beforeEach(() => mockLayout());

    for (const target of [156, 236, 262, 304, 316, LAYOUT_LIMIT]) {
      it(`收起态拖到 ${target}，松手值和保存值都不变`, async () => {
        renderDraft();
        expect(await dragTo(target, MESSAGE_HEIGHT_COMPACT)).toBe(`${target}px`);
      });

      it(`有正文草稿时拖到 ${target}，松手值和保存值都不变`, async () => {
        renderDraft({ value: "草稿\n\n正文" });
        expect(await dragTo(target, MESSAGE_HEIGHT_DEFAULT)).toBe(`${target}px`);
      });
    }

    it("拖过上限时停在上限，松手不回退", async () => {
      renderDraft({ value: "草稿\n\n正文" });
      expect(await dragTo(LAYOUT_LIMIT + 200, MESSAGE_HEIGHT_DEFAULT)).toBe(`${LAYOUT_LIMIT}px`);
    });

    it("矮窗口上限更低时同样不回退", async () => {
      mockLayout(532);
      renderDraft();
      expect(await dragTo(114, MESSAGE_HEIGHT_COMPACT)).toBe("114px");
    });

    it("收起态双击按展开后的尺寸计算上限，不会超过上限", async () => {
      mockLayout(500);
      localStorage.setItem("twiglane.commitMessageHeight", "60");
      renderDraft();
      await fireEvent.dblClick(handle());
      expect(body()?.style.height).toBe("82px");
      expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe("82");
    });
  });

  it("收起态双击恢复默认高度，结果看得见", async () => {
    localStorage.setItem("twiglane.commitMessageHeight", "240");
    renderDraft();
    await fireEvent.dblClick(handle());
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_DEFAULT}px`);
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe(String(MESSAGE_HEIGHT_DEFAULT));
  });

  it("拖动上沿分隔线：向上拖拉高正文框，向下拖还给文件列表", async () => {
    renderDraft({ value: "草稿\n\n正文" });
    await fireEvent.pointerDown(handle(), { button: 0, clientY: 500, pointerId: 1 });
    await fireEvent.pointerMove(handle(), { clientY: 380, pointerId: 1 });
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_DEFAULT + 120}px`);
    await fireEvent.pointerMove(handle(), { clientY: 540, pointerId: 1 });
    expect(body()?.style.height).toBe(`${MESSAGE_HEIGHT_DEFAULT - 40}px`);
    await fireEvent.pointerUp(handle(), { clientY: 540, pointerId: 1 });
    expect(localStorage.getItem("twiglane.commitMessageHeight")).toBe(String(MESSAGE_HEIGHT_DEFAULT - 40));
  });

  it("高度有上下限", () => {
    expect(clampMessageHeight(10)).toBe(MESSAGE_HEIGHT_MIN);
    expect(clampMessageHeight(5000)).toBe(MESSAGE_HEIGHT_MAX);
    expect(clampMessageHeight(400, 300)).toBe(300);
    expect(clampMessageHeight(400, 20)).toBe(MESSAGE_HEIGHT_MIN);
  });

  it("ADR-4 #4：暂存区为空时只提示「先暂存要提交的文件」，不再内联「全部暂存」", () => {
    renderDraft({ paths: [], value: "说明" });
    expect(document.querySelector("[data-commit-blocker]")?.textContent?.trim()).toBe("先暂存要提交的文件");
    expect(screen.queryByRole("button", { name: /全部暂存/ }), "全部暂存只留在文件列表分组头").toBeNull();
    expect(document.querySelector(".composer-meta .composer-inline-action")).toBeNull();
  });

  it("暂存区为空时原因行取警告语义，只缺说明时是普通提示", () => {
    renderDraft({ paths: [], value: "" });
    expect(document.querySelector(".composer-meta")?.className).toContain("warn");
    document.body.innerHTML = "";
    // 有暂存文件、只是没写说明：说明原因，但不是警告。
    renderDraft({ value: "" });
    expect(document.querySelector(".composer-meta")?.className).not.toContain("warn");
    expect(document.querySelector("[data-commit-blocker]")?.textContent).toBe("填写提交说明后即可提交");
    // 可以提交后没有状态行；字数写在说明框内。
    document.body.innerHTML = "";
    renderDraft({ value: "修复登录跳转" });
    expect(document.querySelector(".composer-meta")).toBeNull();
    expect(document.querySelector(".composer-summary-wrap .composer-count")?.textContent).toBe("6/72");
  });

  it("字数提示和暂存提示同时成立时都在，互不顶掉", () => {
    renderDraft({ paths: [], value: "x".repeat(41) });
    expect(document.querySelector("[data-commit-blocker]")?.textContent?.trim()).toBe("先暂存要提交的文件");
    expect(document.querySelector(".composer-count")?.textContent).toBe("41/72");
    document.body.innerHTML = "";
    renderDraft({ value: "x".repeat(41) });
    expect(document.querySelector(".composer-inline-action")).toBeNull();
    expect(document.querySelector(".composer-count")?.textContent).toBe("41/72");
  });

  it("可提交时范围与提交按钮可用，目标分支由提交入口说明", async () => {
    const onScope = vi.fn();
    const { onCommit } = renderDraft({ value: "重做提交区", onScope });
    // 分支胶囊已移除：顶栏常驻当前分支，提交按钮的说明里同样点名目标分支。
    expect(document.querySelector(".composer-branch")).toBeNull();
    const commit = screen.getByRole("button", { name: "提交到本地" });
    expect(tipText(commit)).toContain("feature/ui");
    expect(document.querySelector("[data-commit-state]"), "全部默认时没有状态行").toBeNull();
    await useComposerItem("data-commit-scope");
    expect(onScope).toHaveBeenCalledTimes(1);
    await fireEvent.click(commit);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("本地提交已完成而推送失败时，提交区说明阶段并提供只重试推送的入口", async () => {
    const onRetryPush = vi.fn();
    const pushError = "推送失败：远程不可达。 本地提交 abcdef1 已完成，重试只推送，不会再次提交。";
    renderDraft({ value: "", paths: [], pushError, onRetryPush });
    const row = document.querySelector<HTMLElement>("[data-push-error]");
    expect(row, "推送失败要留在提交区，而不是只靠会消失的通知").toBeTruthy();
    expect(row?.textContent).toContain("推送失败");
    expect(row?.textContent).toContain("本地提交 abcdef1 已完成");
    expect(row?.textContent).toContain("不会再次提交");
    // 阶段说明同时进入状态语义；鼠标悬停给出完整文本。
    const status = row?.querySelector('[role="status"]');
    expect(status?.textContent).toContain("推送失败");
    expect(status?.getAttribute("title")).toBe(pushError);
    const retry = screen.getByRole("button", { name: "重试推送" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    expect(retry.title).toContain("只重试推送");
    await fireEvent.click(retry);
    expect(onRetryPush).toHaveBeenCalledTimes(1);
  });

  it("重试推送在途时按钮禁用并显示进度，不混成提交失败", () => {
    renderDraft({
      value: "",
      paths: [],
      pushError: "推送失败：远程不可达。 本地提交 abcdef1 已完成，重试只推送，不会再次提交。",
      busy: "push",
      onRetryPush: vi.fn(),
    });
    const retry = screen.getByRole("button", { name: "正在重试推送…" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(retry.title).toBe("正在读取或写入，稍后再试");
    expect(document.querySelector("[data-commit-error]"), "推送失败不改写成提交失败").toBeNull();
    expect(document.querySelector("[data-push-error]")).toBeTruthy();
  });

  it("长提交失败原因默认一行，可用键盘展开换行读全，草稿与暂存输入不动", async () => {
    const longError =
      "提交被 pre-commit 钩子拒绝：src/lib/components/CommitDraft.svelte 的格式检查失败，请运行格式化后重试。 草稿和已暂存内容都已保留，可以修改后重试。";
    renderDraft({ value: "重做提交区", error: longError });
    const error = document.querySelector<HTMLElement>("[data-commit-error]")!;
    expect(error.textContent).toBe(longError);
    expect(error.getAttribute("title"), "完整文本不只挂在 title 上").toBe(longError);
    expect(error.className, "默认不展开，仍是一行").not.toContain("expanded");
    // 失败不动草稿：说明框里的内容原样保留。
    expect(message().value).toBe("重做提交区");

    const toggle = screen.getByRole("button", { name: "展开完整提交失败原因" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.tagName, "展开入口是原生按钮，Enter/Space 就能操作").toBe("BUTTON");
    await fireEvent.click(toggle);
    const expanded = document.querySelector<HTMLElement>("[data-commit-error]")!;
    expect(expanded.className).toContain("expanded");
    expect(expanded.textContent).toBe(longError);
    expect(screen.getByRole("button", { name: "收起提交失败原因" }).getAttribute("aria-expanded")).toBe("true");

    await fireEvent.click(screen.getByRole("button", { name: "收起提交失败原因" }));
    expect(document.querySelector<HTMLElement>("[data-commit-error]")!.className).not.toContain("expanded");
  });

  it("签名失败在提交区就地说明并标出类别，草稿不动；其他失败不带签名标记", async () => {
    const signing =
      "本地提交失败：提交签名失败，没有创建提交。请检查 commit.gpgsign、gpg.format、gpg.program 与 user.signingkey 配置，或在 Git 配置里关闭提交签名。说明和已暂存内容都还保留。";
    const { rerender } = renderDraft({ value: "签名说明", error: signing });
    const error = document.querySelector<HTMLElement>("[data-commit-error]")!;
    expect(error.textContent).toBe(signing);
    const kind = document.querySelector<HTMLElement>("[data-commit-error-kind]")!;
    expect(kind.dataset.commitErrorKind).toBe("signing");
    expect(kind.textContent?.trim()).toBe("签名");
    expect(kind.title).toContain("commit.gpgsign");
    expect(message().value).toBe("签名说明");

    await rerender({ value: "签名说明", error: "本地提交失败：提交钩子拒绝了这次提交。" });
    expect(document.querySelector("[data-commit-error-kind]"), "钩子拒绝不冒充签名失败").toBeNull();
  });

  it("短原因不出现展开入口；新的失败原因到达时旧展开状态不再生效", async () => {
    renderDraft({ value: "说明", error: "index.lock 已存在" });
    expect(screen.queryByRole("button", { name: /展开完整提交失败原因/ })).toBeNull();
    document.body.innerHTML = "";

    const first = "提交被拒绝：pre-commit 钩子报告了 src/lib/components/CommitDraft.svelte 的格式检查失败，请先运行格式化再重试这次提交。";
    const { rerender } = renderDraft({ value: "说明", error: first });
    await fireEvent.click(screen.getByRole("button", { name: "展开完整提交失败原因" }));
    expect(document.querySelector<HTMLElement>("[data-commit-error]")!.className).toContain("expanded");

    const second = "提交失败：索引被另一个 Git 进程锁定，解锁后再重试。";
    await rerender({ error: second, paths: ["a.ts", "b.ts"], value: "说明" });
    const updated = document.querySelector<HTMLElement>("[data-commit-error]")!;
    expect(updated.textContent).toBe(second);
    expect(updated.className, "新原因不沿用上一条的展开状态").not.toContain("expanded");
  });

  it("长推送失败原因同样可展开，重试推送入口仍在且只推送", async () => {
    const onRetryPush = vi.fn();
    const pushError =
      "推送失败：无法连接到 origin（远程主机不可达）。 本地提交 abcdef1 已完成，重试只推送，不会再次提交；远程恢复后可以直接重试。";
    renderDraft({ value: "", paths: [], pushError, onRetryPush });
    const row = document.querySelector<HTMLElement>("[data-push-error]")!;
    const toggle = screen.getByRole("button", { name: "展开完整推送失败原因" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(toggle);
    expect(document.querySelector<HTMLElement>("[data-push-error] [role=status]")!.className).toContain("expanded");
    expect(row.textContent).toContain("不会再次提交");
    await fireEvent.click(screen.getByRole("button", { name: "重试推送" }));
    expect(onRetryPush).toHaveBeenCalledTimes(1);
  });

  it("在说明输入框内按 Ctrl/⌘+Enter 可直接提交，输入法选词或未就绪时不误触", async () => {
    const emptyDraft = renderDraft({ value: "" });
    const emptyBox = screen.getByRole("textbox", { name: "提交说明草稿" });
    await fireEvent.keyDown(emptyBox, { key: "Enter", ctrlKey: true });
    expect(emptyDraft.onCommit).not.toHaveBeenCalled();
    document.body.innerHTML = "";

    const { onCommit } = renderDraft({ value: "feat: 完善提交框快捷键" });
    const box = screen.getByRole("textbox", { name: "提交说明草稿" });
    await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(onCommit).not.toHaveBeenCalled();
    await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    expect(onCommit).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(onCommit).toHaveBeenCalledTimes(2);
  });

  it("说明框里的提交键跟随 commit.local 当前绑定：改绑后新键提交、旧键不再提交，清除后不再用键提交", async () => {
    try {
      const { onCommit } = renderDraft({ value: "feat: 跟随改绑" });
      const box = message();
      expect(setShortcutBinding("commit.local", "Mod+Shift+Enter", { replaceConflict: true }).ok).toBe(true);
      await tick();
      await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
      expect(onCommit).not.toHaveBeenCalled();
      await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, shiftKey: true });
      expect(onCommit).toHaveBeenCalledTimes(1);
      // 按钮上的键帽随绑定更新
      expect(screen.getByRole("button", { name: "提交到本地" }).textContent).toContain("⇧");

      setShortcutBinding("commit.local", null);
      await tick();
      await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
      await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, shiftKey: true });
      expect(onCommit).toHaveBeenCalledTimes(1);
    } finally {
      resetAllShortcutBindings();
    }
  });

  it("提交与提交并推送不可用时仍可聚焦：aria-disabled、原因可在聚焦时读到，点击不生效（R18）", async () => {
    const onCommitPush = vi.fn();
    const { onCommit } = renderDraft({ value: "", onCommitPush });
    const commit = screen.getByRole("button", { name: "提交到本地" }) as HTMLButtonElement;
    const push = screen.getByRole("button", { name: "提交并推送" }) as HTMLButtonElement;
    for (const button of [commit, push]) {
      expect(button.disabled).toBe(false);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      button.focus();
      expect(document.activeElement).toBe(button);
      expect(tipText(button)).toBe("填写提交说明后即可提交");
      await fireEvent.click(button);
    }
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCommitPush).not.toHaveBeenCalled();

    document.body.innerHTML = "";
    renderDraft({ value: "feat: 忙碌中", disabled: true, onCommitPush });
    const busyCommit = screen.getByRole("button", { name: "提交到本地" });
    expect(busyCommit.getAttribute("aria-disabled")).toBe("true");
    expect(tipText(busyCommit)).toContain("正在读取或写入");
    await fireEvent.click(busyCommit);
    await fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));
    expect(onCommitPush).not.toHaveBeenCalled();
  });

  it("更多提交操作菜单支持方向键、Home/End 跳过禁用项并在 Esc 后把焦点还给触发按钮", async () => {
    const overflow = createRawSnippet<[() => void]>(() => ({
      render: () => `
        <div>
          <button type="button" role="menuitem">撤销上一次提交</button>
          <button type="button" role="menuitem" disabled title="没有冲突">处理冲突</button>
          <button type="button" role="menuitem">放弃全部未暂存修改</button>
        </div>
      `,
    }));
    renderDraft({ value: "feat: 菜单键盘导航", overflow });
    const trigger = screen.getByRole("button", { name: "更多提交操作" });
    trigger.focus();
    await fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await tick();

    const first = screen.getByRole("menuitem", { name: "本次提交范围…" });
    const undo = screen.getByRole("menuitem", { name: "撤销上一次提交" });
    const third = screen.getByRole("menuitem", { name: "放弃全部未暂存修改" });
    expect(document.activeElement).toBe(first);

    undo.focus();
    await fireEvent.keyDown(undo, { key: "ArrowDown" });
    expect(document.activeElement, "跳过中间禁用的菜单项").toBe(third);
    await fireEvent.keyDown(third, { key: "Home" });
    expect(document.activeElement).toBe(first);
    await fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("role"), "可勾选项也能用方向键到达").toBe("menuitemcheckbox");
    await fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(third);

    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(screen.queryByRole("menu", { name: "更多提交操作" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("最近提交说明弹层支持按需加载，空草稿直接填入，非空草稿需确认替换或追加", async () => {
    const recent = [
      { oid: "1234567abcdef", summary: "feat: 支持分组折叠", message: "feat: 支持分组折叠\n\n保留真实计数与快捷操作" },
      { oid: "89abcdef01234", summary: "fix: 修复筛选状态" },
    ];
    const onLoadRecentMessages = vi.fn(async () => recent);
    const { onInput, rerender } = renderDraft({ value: "", onLoadRecentMessages });

    await useComposerItem("data-commit-history");
    expect(onLoadRecentMessages).toHaveBeenCalledTimes(1);
    const firstItem = await screen.findByRole("button", { name: /feat: 支持分组折叠/ });
    expect(firstItem.textContent).toContain("1234567");
    expect(firstItem.textContent).toContain("含正文");

    // 空草稿：直接填入完整提交说明并收起弹层
    await fireEvent.click(firstItem);
    expect(onInput).toHaveBeenLastCalledWith("feat: 支持分组折叠\n\n保留真实计数与快捷操作");
    expect(screen.queryByRole("dialog", { name: "最近提交说明" })).toBeNull();

    // 已有非空不同草稿：弹出统一的确认对话框（ConfirmDialog），取消零修改，支持替换或追加
    await rerender({ value: "已有草稿", paths: ["a.ts", "b.ts"], onLoadRecentMessages });
    onInput.mockClear();
    await useComposerItem("data-commit-history");
    await fireEvent.click(await screen.findByRole("button", { name: /fix: 修复筛选状态/ }));
    expect(onInput, "非空草稿不直接覆盖").not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "替换当前提交说明草稿？" })).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onInput).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "替换当前提交说明草稿？" })).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: /fix: 修复筛选状态/ }));
    await fireEvent.click(screen.getByRole("button", { name: "追加到末尾" }));
    expect(onInput).toHaveBeenLastCalledWith("已有草稿\n\nfix: 修复筛选状态");

    await useComposerItem("data-commit-history");
    await fireEvent.click(await screen.findByRole("button", { name: /feat: 支持分组折叠/ }));
    await fireEvent.click(screen.getByRole("button", { name: "替换当前草稿" }));
    expect(onInput).toHaveBeenLastCalledWith("feat: 支持分组折叠\n\n保留真实计数与快捷操作");
  });

  it("最近提交说明弹层打开后自动聚焦首项，支持方向键/Home/End/Enter 与 Esc 分层归还焦点", async () => {
    const recent = [
      { oid: "1111111abcdef", summary: "feat: 第一条提交" },
      { oid: "2222222abcdef", summary: "fix: 第二条提交" },
      { oid: "3333333abcdef", summary: "docs: 第三条提交" },
    ];
    const { onInput, rerender } = renderDraft({ value: "", recentMessages: recent });

    const historyBtn = await useComposerItem("data-commit-history");
    await tick();

    const items = [...document.querySelectorAll<HTMLButtonElement>(".composer-history-item")];
    expect(items).toHaveLength(3);
    expect(document.activeElement).toBe(items[0]);

    await fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    await fireEvent.keyDown(items[1], { key: "End" });
    expect(document.activeElement).toBe(items[2]);
    await fireEvent.keyDown(items[2], { key: "Home" });
    expect(document.activeElement).toBe(items[0]);

    // 回车填入选中项
    await fireEvent.keyDown(items[0], { key: "Enter" });
    await tick();
    expect(onInput).toHaveBeenLastCalledWith("feat: 第一条提交");
    expect(screen.queryByRole("dialog", { name: "最近提交说明" })).toBeNull();

    // 非空草稿时 Esc 先关闭覆盖确认，再按 Esc 关闭弹层并把焦点归还给「更多」按钮
    await rerender({ value: "当前已有草稿", paths: ["a.ts", "b.ts"], recentMessages: recent });
    await useComposerItem("data-commit-history");
    await tick();
    const reopenedItems = [...document.querySelectorAll<HTMLButtonElement>(".composer-history-item")];
    expect(document.activeElement).toBe(reopenedItems[0]);
    await fireEvent.keyDown(reopenedItems[0], { key: "Enter" });
    await tick();
    expect(screen.getByRole("dialog", { name: "替换当前提交说明草稿？" })).toBeTruthy();

    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await tick();
    expect(screen.queryByRole("dialog", { name: "替换当前提交说明草稿？" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "最近提交说明" })).toBeTruthy();

    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await tick();
    expect(screen.queryByRole("dialog", { name: "最近提交说明" })).toBeNull();
    expect(document.activeElement).toBe(historyBtn);
  });

  it("展开态提供可选规范前缀快捷插入，静止收起态不渲染不增高", async () => {
    const recentMessages = [
      { oid: "1", summary: "perf(ui): 优化虚拟列表" },
      { oid: "2", summary: "perf: 减少重绘" },
      { oid: "3", summary: "fix: 修复焦点" },
    ];
    expect(extractConventionalPrefixes(recentMessages)).toEqual(["perf:", "fix:", "feat:", "refactor:", "docs:"]);
    expect(applyConventionalPrefix("", "feat:")).toBe("feat: ");
    expect(applyConventionalPrefix("优化列表", "fix:")).toBe("fix: 优化列表");
    expect(applyConventionalPrefix("feat(ui): 优化列表\n\n详细说明", "refactor:")).toBe("refactor: 优化列表\n\n详细说明");

    const { onInput } = renderDraft({ value: "", recentMessages });
    // 静止且为空时不渲染前缀条，不增加提交区高度
    expect(screen.queryByRole("group", { name: "快捷规范前缀" })).toBeNull();

    // 聚焦不自动铺开；从「更多」打开后展示前缀条，高频前缀排在前列
    await fireEvent.focus(message());
    expect(screen.queryByRole("group", { name: "快捷规范前缀" })).toBeNull();
    await useComposerItem("data-prefix-toggle");
    const prefixBar = screen.getByRole("group", { name: "快捷规范前缀" });
    const chips = [...prefixBar.querySelectorAll("button")].map((btn) => btn.textContent);
    expect(chips).toEqual(["perf:", "fix:", "feat:", "refactor:", "docs:"]);

    await fireEvent.click(screen.getByRole("button", { name: "插入前缀 perf:" }));
    expect(onInput).toHaveBeenLastCalledWith("perf: ");
  });

  it("WebKit 点前缀时焦点落到外层容器也不收起说明框，前缀照常插入", async () => {
    const host = document.createElement("div");
    host.tabIndex = -1;
    document.body.appendChild(host);
    try {
      const onInput = vi.fn();
      render(CommitDraft, {
        target: host,
        props: { branch: "main", scope: "s", paths: ["a.ts"], value: "", disabled: false, onInput, onBlur: () => {}, onCommit: () => {}, onScope: () => {} },
      });
      await useComposerItem("data-prefix-toggle");
      const chip = screen.getByRole("button", { name: "插入前缀 fix:" });
      // 按下前缀时拦下默认行为，说明框保留焦点
      expect(await fireEvent.mouseDown(chip)).toBe(false);
      // 模拟 WebKit：不可聚焦按钮被点时焦点转到外层可聚焦祖先
      await fireEvent.pointerDown(chip);
      await fireEvent.focusIn(host);
      expect(screen.getByRole("group", { name: "快捷规范前缀" })).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "插入前缀 fix:" }));
      expect(onInput).toHaveBeenLastCalledWith("fix: ");
    } finally {
      host.remove();
    }
  });

  it("提交区顶栏不常驻低频的「修订最近提交」按钮（保留在更多菜单与命令面板中）", () => {
    renderDraft({ paths: ["a.ts"], value: "" });
    expect(screen.queryByRole("button", { name: "修订最近提交" })).toBeNull();
  });

  it("窄左栏下最近提交说明弹层向左钳位在视口安全区内，1280x840 与 900x600 均不向左溢出", async () => {
    const recentMessages = [{ oid: "1234567", summary: "feat: 测试定位" }];
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    try {
      for (const [w, h] of [
        [1280, 840],
        [900, 600],
      ]) {
        document.body.innerHTML = "";
        Object.defineProperty(window, "innerWidth", { configurable: true, value: w });
        Object.defineProperty(window, "innerHeight", { configurable: true, value: h });
        renderDraft({ value: "", recentMessages });
        const btn = screen.getByRole("button", { name: "更多提交操作" });
        vi.spyOn(btn, "getBoundingClientRect").mockReturnValue({
          left: 210,
          right: 240,
          top: h - 140,
          bottom: h - 114,
          width: 30,
          height: 26,
          x: 210,
          y: h - 140,
          toJSON: () => ({}),
        });
        await useComposerItem("data-commit-history");
        const dialog = screen.getByRole("dialog", { name: "最近提交说明" }) as HTMLElement;
        expect(dialog.style.left, `${w}x${h}`).toBe("8px");
        expect(dialog.style.right, `${w}x${h}`).toBe("auto");
      }
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origHeight });
    }
  });

  it("切换分支或加载器时清除旧缓存并忽略过期并发请求，防止跨仓残留", async () => {
    let resolveSlow!: (items: { oid: string; summary: string }[]) => void;
    const slowLoader = vi.fn(
      () =>
        new Promise<{ oid: string; summary: string }[]>((resolve) => {
          resolveSlow = resolve;
        }),
    );
    const fastLoader = vi.fn(async () => [{ oid: "bbbbbbb", summary: "fix: 新仓库提交" }]);

    const { rerender } = renderDraft({ branch: "repo-a", value: "", onLoadRecentMessages: slowLoader });
    await useComposerItem("data-commit-history");
    expect(slowLoader).toHaveBeenCalledTimes(1);

    // 在旧请求返回前切换分支与加载器
    await rerender({ branch: "repo-b", paths: ["a.ts"], value: "", onLoadRecentMessages: fastLoader });
    resolveSlow([{ oid: "aaaaaaa", summary: "feat: 旧仓库提交" }]);
    await tick();
    expect(screen.queryByText("feat: 旧仓库提交")).toBeNull();

    // 重新打开弹层应展示新仓库的提交
    await fireEvent.click(screen.getByRole("button", { name: "关闭最近提交说明" }));
    await useComposerItem("data-commit-history");
    expect(await screen.findByText("fix: 新仓库提交")).toBeTruthy();
    expect(screen.queryByText("feat: 旧仓库提交")).toBeNull();
  });
});

describe("提交区收起入口后，风险与状态仍直接可见", () => {
  const visible = () => document.querySelector(".composer")!;

  it("部分暂存、非默认选项、跳过钩子、提交受阻与提交失败同时成立时各自可见，互不顶掉", async () => {
    const onScope = vi.fn();
    renderDraft({
      value: "",
      partialScope: true,
      onScope,
      onOptionsChange: vi.fn(),
      options: { signoff: true, gpgSign: "no-sign", allowEmpty: true, noVerify: true },
      error: "提交钩子拒绝了这次提交",
      pushError: "推送失败：远程不可达",
      detached: true,
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(visible().querySelector("[data-commit-partial-scope]")?.textContent).toContain("含部分暂存");
    expect(visible().querySelector("[data-commit-active-options]")?.textContent).toContain("附加署名、本次不签名、允许空提交");
    expect(visible().querySelector("[data-commit-noverify-warning]")?.textContent).toContain("本次跳过提交钩子");
    expect(visible().querySelector("[data-commit-blocker]")?.textContent).toBe("填写提交说明后即可提交");
    expect(visible().querySelector("[data-commit-error]")?.textContent).toContain("提交钩子拒绝");
    expect(visible().querySelector("[data-push-error]")?.textContent).toContain("远程不可达");
    expect(visible().querySelector("[data-commit-detached]")).toBeTruthy();
    // 状态、原因与钩子警示固定在滚动区外，不会被长失败原因挤出视野。
    for (const name of ["data-commit-state", "data-commit-blocker", "data-commit-noverify-warning"]) {
      expect(visible().querySelector(`[${name}]`)?.closest(".composer-scroll"), name).toBeNull();
    }
    await fireEvent.click(visible().querySelector("[data-commit-partial-scope]")!);
    expect(onScope).toHaveBeenCalledTimes(1);
    await fireEvent.click(visible().querySelector("[data-commit-active-options]")!);
    expect(document.querySelector("[data-commit-options-panel]")).toBeTruthy();
  });

  it("连接断开时说明具体原因，部分暂存、选项和失败原因仍在；冲突时说明先解决冲突", async () => {
    const offline = "SSH 连接已断开，重新连接后再提交";
    const { rerender } = renderDraft({
      value: "feat: 离线草稿",
      disabled: true,
      disabledReason: offline,
      partialScope: true,
      onOptionsChange: vi.fn(),
      options: { ...DEFAULT_COMMIT_OPTIONS, signoff: true },
      error: "提交失败：连接中断",
    });
    expect(visible().querySelector("[data-commit-blocker]")?.textContent).toBe(offline);
    expect(tipText(screen.getByRole("button", { name: "提交到本地" }))).toBe(offline);
    expect(visible().querySelector("[data-commit-partial-scope]")).toBeTruthy();
    expect(visible().querySelector("[data-commit-active-options]")?.textContent).toContain("附加署名");
    expect(visible().querySelector("[data-commit-error]")?.textContent).toContain("连接中断");
    await rerender({ disabled: false, disabledReason: null, hasConflicts: true });
    expect(visible().querySelector("[data-commit-blocker]")?.textContent).toContain("先解决文件冲突");
  });
});

describe("并排差异", () => {
  it("一删两增时多出的新增行排在配对行之后，占位格不借用全局空状态样式", async () => {
    const diff = createTextDiff("a.ts", "a\nold\nb\n", "a\nnew\nmore\nb\n", 1);
    render(DiffView, {
      props: {
        selection: { path: "a.ts", side: "unstaged" },
        diff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore: () => {},
      },
    });
    await useDiffTool("并排视图");
    // .empty 是全局空状态（flex + 大内边距），占位格用了它就会被撑高、相邻行文字叠在一起。
    expect(document.querySelector(".side-cell.empty")).toBeNull();
    const rows = [...document.querySelectorAll(".side-row")].map((row) =>
      [...row.querySelectorAll(".side-cell")].map((cell) => cell.querySelector(".ln")?.textContent ?? ""),
    );
    const right = rows.map((cells) => cells[1]).filter(Boolean);
    expect(right).toEqual([...right].sort((x, y) => Number(x) - Number(y)));
    expect(document.querySelectorAll(".side-cell.blank")).toHaveLength(1);
  });

  it("窄到两列重叠时暂时使用统一视图，加宽后恢复并排", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      const diff = createTextDiff("a.ts", "a\nold\n", "a\nnew\n", 1);
      render(DiffView, {
        props: {
          selection: { path: "a.ts", side: "unstaged" },
          diff,
          error: null,
          loading: false,
          disabled: false,
          onStageHunk: () => {},
          onLoadMore: () => {},
        },
      });
      const pane = document.querySelector<HTMLElement>(".diff")!;
      let width = 0;
      Object.defineProperty(pane, "clientWidth", { configurable: true, get: () => width });
      await useDiffTool("并排视图");
      expect((await diffTool("并排视图"))?.on).toBe(true);
      expect(document.querySelector(".side-row")).not.toBeNull();
      width = 80;
      for (const callback of callbacks) callback([], callback as unknown as ResizeObserver);
      await tick();
      expect(document.querySelector(".side-row")).toBeNull();
      expect((await diffTool("并排视图"))?.on).toBe(true);
      expect(pane.getAttribute("title")).toContain("窗口太窄，暂时使用统一视图");
      width = 800;
      for (const callback of callbacks) callback([], callback as unknown as ResizeObserver);
      await tick();
      expect(document.querySelector(".side-row")).not.toBeNull();
      expect((await diffTool("并排视图"))?.on).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("R4 提交选项与写作辅助", () => {
  it("纯函数工具正确统计激活项、追加 Co-authored-by、应用 fixup!/squash! 并识别身份/签名错误", () => {
    expect(countActiveCommitOptions(DEFAULT_COMMIT_OPTIONS)).toBe(0);
    expect(
      countActiveCommitOptions({ signoff: true, gpgSign: "sign", allowEmpty: true, noVerify: true }),
    ).toBe(4);

    const first = appendCoAuthor("feat: init", "Alice", "alice@example.com");
    expect(first).toBe("feat: init\n\nCo-authored-by: Alice <alice@example.com>");
    // 去重不重复追加同一共同作者。
    expect(appendCoAuthor(first, "Alice", "alice@example.com")).toBe(first);
    const second = appendCoAuthor(first, "Bob", "bob@example.com");
    expect(second).toContain("Co-authored-by: Alice <alice@example.com>\nCo-authored-by: Bob <bob@example.com>");

    expect(applyFixupPrefix("", "fixup!", "feat: login")).toBe("fixup! feat: login");
    expect(applyFixupPrefix("old line\n\nbody text", "squash!", "fix: cache")).toBe(
      "squash! fix: cache\n\nbody text",
    );

    expect(isIdentityOrSigningError("请先配置 user.name 和 user.email")).toBe(true);
    expect(isIdentityOrSigningError("gpg failed to sign the data")).toBe(true);
    expect(isIdentityOrSigningError("普通钩子退出码 1")).toBe(false);
  });

  it("提交选项栏默认折叠且无额外 input；展开后支持 signoff、签名策略、--allow-empty 与 --no-verify 警示与提交后自动复位", async () => {
    let opts = { ...DEFAULT_COMMIT_OPTIONS };
    const onOptionsChange = vi.fn((next) => {
      opts = next;
    });
    const view = renderDraft({
      paths: [],
      value: "chore: empty trigger",
      options: opts,
      onOptionsChange,
    });

    // 默认折叠：不增加输入控件，暂存区为空时提交按钮禁用。
    expect(document.querySelector("[data-commit-options-panel]")).toBeNull();
    expect(screen.getByRole("button", { name: "提交到本地" }).getAttribute("aria-disabled")).toBe("true");

    // 展开选项栏，勾选 --allow-empty 与 --no-verify，调整签名策略。
    await useComposerItem("data-commit-options-toggle");
    expect(document.querySelector("[data-commit-options-panel]")).toBeTruthy();

    await fireEvent.click(document.querySelector("[data-commit-opt-allow-empty]")!);
    expect(onOptionsChange).toHaveBeenLastCalledWith(expect.objectContaining({ allowEmpty: true }));
    await view.rerender({
      branch: "feature/ui",
      scope: "提交到 feature/ui · 0 个已暂存文件",
      paths: [],
      value: "chore: empty trigger",
      disabled: false,
      options: opts,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onOptionsChange,
    });
    expect(screen.getByRole("button", { name: "提交到本地" }).hasAttribute("aria-disabled")).toBe(false);
    expect(document.querySelector("[data-commit-allow-empty-note]")).toBeTruthy();

    await fireEvent.click(document.querySelector("[data-commit-opt-noverify]")!);
    await view.rerender({
      branch: "feature/ui",
      scope: "提交到 feature/ui · 0 个已暂存文件",
      paths: [],
      value: "chore: empty trigger",
      disabled: false,
      options: opts,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onOptionsChange,
    });
    // 折叠选项栏后，--no-verify 风险横幅仍持续可见。
    await fireEvent.click(screen.getByRole("button", { name: "关闭提交选项" }));
    expect(document.querySelector("[data-commit-options-panel]")).toBeNull();
    expect(document.querySelector("[data-commit-noverify-warning]")).toBeTruthy();

    // 模拟一次提交开始到成功完成：--no-verify 自动复位为 false。
    await view.rerender({
      branch: "feature/ui",
      scope: "提交到 feature/ui · 0 个已暂存文件",
      paths: [],
      value: "chore: empty trigger",
      disabled: true,
      busy: "commit",
      options: opts,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onOptionsChange,
    });
    await view.rerender({
      branch: "feature/ui",
      scope: "提交到 feature/ui · 0 个已暂存文件",
      paths: [],
      value: "",
      disabled: false,
      busy: null,
      error: null,
      options: opts,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onOptionsChange,
    });
    expect(onOptionsChange).toHaveBeenLastCalledWith(expect.objectContaining({ noVerify: false }));
  });

  it("支持共同作者面板、关联修复辅助、三面板严格互斥、主标签去裸参数、未配置模板隐藏重载以及身份/签名失败时直达 Git 配置", async () => {
    // 未传 onReloadTemplate（未配置 commit.template）时彻底隐藏「载入模板」。
    renderDraft({ value: "feat: no template" });
    await openComposerMenu();
    expect(document.querySelector("[data-reload-template]")).toBeNull();
    document.body.innerHTML = "";

    const onReloadTemplate = vi.fn();
    const onOpenGitConfig = vi.fn();
    const onOptionsChange = vi.fn();
    const { onInput } = renderDraft({
      value: "feat: demo",
      options: { ...DEFAULT_COMMIT_OPTIONS },
      onOptionsChange,
      recentMessages: [{ oid: "1234567890", summary: "fix: auth token", authorName: "Alice", authorEmail: "alice@example.com" }],
      templateWarning: "commit.template 指向的文件不存在，已保留默认空草稿。",
      onReloadTemplate,
      error: "未配置 Git 提交者姓名（user.name）与邮箱（user.email）",
      onOpenGitConfig,
    });

    // 非阻断模板警告可见且可点击重新载入。
    expect(document.querySelector("[data-template-warning]")?.textContent).toContain("commit.template");
    await useComposerItem("data-reload-template");
    expect(onReloadTemplate).toHaveBeenCalledTimes(1);

    // 选项、共同作者、关联修复三面板严格互斥，且选项主标签不含裸 CLI flag。
    await useComposerItem("data-commit-options-toggle");
    const optionsPanel = document.querySelector("[data-commit-options-panel]")!;
    expect(optionsPanel).toBeTruthy();
    expect(optionsPanel.textContent).not.toMatch(/--signoff|--allow-empty|--no-verify|-S|--no-gpg-sign/);

    // 打开共同作者自动关闭提交选项。
    await useComposerItem("data-coauthor-toggle");
    expect(document.querySelector("[data-coauthor-panel]")).toBeTruthy();
    expect(document.querySelector("[data-commit-options-panel]")).toBeNull();
    expect(document.querySelector("[data-fixup-panel]")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Alice" }));
    expect(onInput).toHaveBeenLastCalledWith("feat: demo\n\nCo-authored-by: Alice <alice@example.com>");

    // 重新打开共同作者后再打开关联修复：共同作者自动关闭；再打开选项：关联修复自动关闭。
    await useComposerItem("data-coauthor-toggle");
    expect(document.querySelector("[data-coauthor-panel]")).toBeTruthy();
    await useComposerItem("data-fixup-toggle");
    expect(document.querySelector("[data-fixup-panel]")).toBeTruthy();
    expect(document.querySelector("[data-coauthor-panel]")).toBeNull();
    expect(document.querySelector("[data-commit-options-panel]")).toBeNull();

    await useComposerItem("data-commit-options-toggle");
    expect(document.querySelector("[data-commit-options-panel]")).toBeTruthy();
    expect(document.querySelector("[data-fixup-panel]")).toBeNull();

    // 关联修复子面板支持切换类型并写入首行。
    await useComposerItem("data-fixup-toggle");
    expect(document.querySelector("[data-fixup-panel]")).toBeTruthy();
    expect(document.querySelector("[data-commit-options-panel]")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "合并修正" }));
    await fireEvent.click(screen.getByRole("button", { name: /fix: auth token/ }));
    expect(onInput).toHaveBeenLastCalledWith("squash! fix: auth token");

    // 身份或签名错误就地提供「打开 Git 配置」入口。
    const gitCfgBtn = screen.getByRole("button", { name: "打开 Git 配置" });
    await fireEvent.click(gitCfgBtn);
    expect(onOpenGitConfig).toHaveBeenCalledTimes(1);
  });
});
