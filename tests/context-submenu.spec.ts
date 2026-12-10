import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "../src/lib/components/ContextMenu.svelte";
import {
  copyCommitFlatItems,
  copyCommitSubmenu,
  copyPathSubmenu,
  ignoreSubmenu,
  joinMenuGroups,
  openWithDefaultLabel,
  openWithSubmenu,
  revealInSystemLabel,
} from "../src/lib/menu-helpers";

function request(entries: ContextMenuEntry[], label = "测试菜单", point = { x: 40, y: 40 }): ContextMenuRequest {
  return { x: point.x, y: point.y, entries, label };
}

function entries(spy = vi.fn()): ContextMenuEntry[] {
  return [
    { id: "top", label: "顶层动作", run: () => spy("top") },
    {
      id: "more",
      label: "更多",
      submenu: [
        { id: "a", label: "子项甲", run: () => spy("a") },
        { id: "b", label: "子项乙", run: () => spy("b") },
      ],
    },
    { id: "off", label: "不可用", disabledReason: "没有目标", submenu: [{ id: "x", label: "藏起来的", run: () => spy("x") }] },
  ];
}

describe("右键菜单的二级菜单", () => {
  it("子菜单入口带 aria-haspopup/expanded，点击后在旁边展开，执行子项后整个菜单关闭", async () => {
    const spy = vi.fn();
    const onClose = vi.fn();
    render(ContextMenu, { props: { request: request(entries(spy)), onClose } });
    const trigger = screen.getByRole("menuitem", { name: "更多" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(trigger);
    const sub = await screen.findByRole("menu", { name: "更多" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(onClose).not.toHaveBeenCalled();
    await fireEvent.click(within(sub).getByRole("menuitem", { name: "子项乙" }));
    expect(spy).toHaveBeenCalledWith("b");
    expect(onClose).toHaveBeenCalled();
  });

  it("键盘：→ 展开并聚焦第一项，← 收回并把焦点还给入口，Esc 先收子菜单再关根菜单", async () => {
    const onClose = vi.fn();
    render(ContextMenu, { props: { request: request(entries()), onClose } });
    const root = screen.getByRole("menu", { name: "测试菜单" });
    // 键盘唤起时挂载即聚焦第一项，↓ 一次到子菜单入口。
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "顶层动作" })));
    await fireEvent.keyDown(root, { key: "ArrowDown" });
    const trigger = screen.getByRole("menuitem", { name: "更多" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    await fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const sub = await screen.findByRole("menu", { name: "更多" });
    await waitFor(() => expect(document.activeElement).toBe(within(sub).getByRole("menuitem", { name: "子项甲" })));

    await fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "更多" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    await fireEvent.keyDown(trigger, { key: "Enter" });
    const again = await screen.findByRole("menu", { name: "更多" });
    await fireEvent.keyDown(again, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "更多" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await fireEvent.keyDown(root, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("悬停片刻展开，移到同层普通条目后收起；斜向移入子菜单时保持展开且不留双高亮", async () => {
    vi.useFakeTimers();
    try {
      render(ContextMenu, { props: { request: request(entries()), onClose: vi.fn() } });
      const top = screen.getByRole("menuitem", { name: "顶层动作" });
      const more = screen.getByRole("menuitem", { name: "更多" });
      await fireEvent.mouseMove(more);
      expect(screen.queryByRole("menu", { name: "更多" })).toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      const sub = screen.getByRole("menu", { name: "更多" });
      expect(sub).toBeTruthy();

      // 斜向经过同层普通条目再进入子菜单：取消收起并让父层活动态回到子菜单入口。
      await fireEvent.mouseMove(top);
      await fireEvent.mouseEnter(sub);
      await vi.advanceTimersByTimeAsync(200);
      expect(screen.getByRole("menu", { name: "更多" })).toBeTruthy();
      expect(top.classList.contains("active")).toBe(false);
      expect(more.classList.contains("active")).toBe(true);

      // 停留在同层普通条目超过延迟后，子菜单收起。
      await fireEvent.mouseMove(top);
      await vi.advanceTimersByTimeAsync(200);
      expect(screen.queryByRole("menu", { name: "更多" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("不可用的条目保持单行无可见 small，原因保留在 title 与 sr-only aria-describedby 中且相邻同因去重", async () => {
    render(ContextMenu, {
      props: {
        request: request([
          { id: "cut", label: "剪切", disabledReason: "没有选中的文本", run: vi.fn() },
          { id: "copy", label: "复制", disabledReason: "没有选中的文本", run: vi.fn() },
          { id: "off", label: "不可用", disabledReason: "没有目标", submenu: [{ id: "x", label: "藏起来的", run: vi.fn() }] },
        ]),
        onClose: vi.fn(),
      },
    });
    const root = screen.getByRole("menu", { name: "测试菜单" });
    expect(root.querySelector("small")).toBeNull();

    const cut = screen.getByRole("menuitem", { name: "剪切" });
    const copy = screen.getByRole("menuitem", { name: "复制" });
    expect(cut.getAttribute("aria-disabled")).toBe("true");
    expect(copy.getAttribute("aria-disabled")).toBe("true");
    expect(cut.title).toBe("没有选中的文本");
    expect(copy.title).toBe("没有选中的文本");
    const sharedReasonId = copy.getAttribute("aria-describedby");
    expect(sharedReasonId).toBeTruthy();
    expect(cut.getAttribute("aria-describedby")).toBe(sharedReasonId);
    expect(within(root).getAllByText("没有选中的文本")).toHaveLength(1);
    const sharedReason = document.getElementById(sharedReasonId!)!;
    expect(sharedReason.classList.contains("sr-only")).toBe(true);

    const off = screen.getByRole("menuitem", { name: "不可用" });
    expect(off.getAttribute("aria-disabled")).toBe("true");
    expect(off.title).toBe("没有目标");
    const offReason = screen.getByText("没有目标");
    expect(offReason.classList.contains("sr-only")).toBe(true);
    expect(off.getAttribute("aria-describedby")).toBe(offReason.id);
    await fireEvent.click(off);
    expect(screen.queryByRole("menu", { name: "不可用" })).toBeNull();
  });

  it("菜单内滚轮滚动不关闭菜单（含二级子菜单），菜单外滚动立即关闭", async () => {
    const onClose = vi.fn();
    render(ContextMenu, { props: { request: request(entries()), onClose } });
    const root = screen.getByRole("menu", { name: "测试菜单" });
    const trigger = screen.getByRole("menuitem", { name: "更多" });

    // 根菜单面板与条目内滚轮均不关闭。
    await fireEvent.wheel(root, { deltaY: 80 });
    await fireEvent.wheel(trigger, { deltaY: 80 });
    expect(onClose).not.toHaveBeenCalled();

    // 展开二级子菜单后，在子菜单内滚轮也不关闭。
    await fireEvent.click(trigger);
    const sub = await screen.findByRole("menu", { name: "更多" });
    await fireEvent.wheel(sub, { deltaY: 60 });
    await fireEvent.wheel(within(sub).getByRole("menuitem", { name: "子项甲" }), { deltaY: 60 });
    expect(onClose).not.toHaveBeenCalled();

    // 菜单外部滚轮立即关闭。
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    try {
      await fireEvent.wheel(outside, { deltaY: 120 });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      outside.remove();
    }
  });

  it("900×600 视口边缘自动钳制，且右侧放不下时二级子菜单向左翻转", async () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 900 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.depth === "0") {
        const left = Number.parseFloat(this.style.left || "0");
        const top = Number.parseFloat(this.style.top || "0");
        return new DOMRect(left, top, 240, 300);
      }
      if (this.dataset.depth === "1") {
        const left = Number.parseFloat(this.style.left || "0");
        const top = Number.parseFloat(this.style.top || "0");
        return new DOMRect(left, top, 220, 140);
      }
      if (this.dataset.entry === "1") {
        return new DOMRect(658, 340, 228, 30);
      }
      return new DOMRect(0, 0, 0, 0);
    });

    try {
      render(ContextMenu, { props: { request: request(entries(), "边缘测试", { x: 840, y: 540 }), onClose: vi.fn() } });
      const root = screen.getByRole("menu", { name: "边缘测试" });
      await waitFor(() => {
        expect(Number.parseFloat(root.style.left)).toBe(652); // 900 - 240 - 8
        expect(Number.parseFloat(root.style.top)).toBe(292); // 600 - 300 - 8
      });

      await fireEvent.click(within(root).getByRole("menuitem", { name: "更多" }));
      const sub = await screen.findByRole("menu", { name: "更多" });
      await waitFor(() => {
        // 根菜单位于 652..892，右侧放不下 220px 子菜单，翻至左侧：652 - 220 - 2 = 430。
        expect(Number.parseFloat(sub.style.left)).toBe(430);
        expect(Number.parseFloat(sub.style.top)).toBe(333);
      });
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origHeight });
    }
  });

  it("900×600 下即使首帧 rect 受缩放影响，仍以真实布局尺寸 offsetWidth/offsetHeight 钳制不裁切底边", async () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 900 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });

    const origOffsetW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset.depth === "0") return 240;
        if (this.dataset.depth === "1") return 220;
        return 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset.depth === "0") return 554;
        if (this.dataset.depth === "1") return 140;
        return 0;
      },
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // 模拟 scale(0.98) 导致的缩水 rect：若错误读取 rect.height (542.92)，会导致 top=49 进而底边 49+554=603 超出 600。
      if (this.dataset.depth === "0") return new DOMRect(840, 540, 235.2, 542.92);
      if (this.dataset.depth === "1") return new DOMRect(0, 0, 215.6, 137.2);
      if (this.dataset.entry === "1") return new DOMRect(658, 340, 228, 30);
      return new DOMRect(0, 0, 0, 0);
    });

    try {
      render(ContextMenu, { props: { request: request(entries(), "长菜单边缘", { x: 840, y: 540 }), onClose: vi.fn() } });
      const root = screen.getByRole("menu", { name: "长菜单边缘" });
      await waitFor(() => {
        expect(Number.parseFloat(root.style.left)).toBe(652); // 652 + 240 = 892 (8px 右边距)
        expect(Number.parseFloat(root.style.top)).toBe(38); // 38 + 554 = 592 (8px 下边距)
      });

      await fireEvent.click(within(root).getByRole("menuitem", { name: "更多" }));
      const sub = await screen.findByRole("menu", { name: "更多" });
      await waitFor(() => {
        expect(Number.parseFloat(sub.style.left)).toBe(430); // 652 - 220 - 2
        expect(Number.parseFloat(sub.style.top)).toBe(333);
      });
    } finally {
      rectSpy.mockRestore();
      if (origOffsetW) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origOffsetW);
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetH);
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origHeight });
    }
  });

  it("禁用危险项保持灰显与无红底悬停，ContextMenu 使用无缩放淡入且 .modal-choice-card 悬停不覆盖选中态", async () => {
    const run = vi.fn();
    render(ContextMenu, {
      props: {
        request: request([
          { id: "drop", label: "丢弃此提交…", icon: "trash", danger: true, disabledReason: "当前写入进行中", run },
        ]),
        onClose: vi.fn(),
      },
    });
    const item = screen.getByRole("menuitem", { name: "丢弃此提交…" });
    expect(item.classList.contains("danger")).toBe(true);
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.title).toBe("当前写入进行中");
    const reason = screen.getByText("当前写入进行中");
    expect(reason.classList.contains("sr-only")).toBe(true);
    expect(item.getAttribute("aria-describedby")).toBe(reason.id);
    await fireEvent.click(item);
    expect(run).not.toHaveBeenCalled();

    const css = readFileSync(path.resolve(__dirname, "../src/styles/components.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // 1. 禁用危险项不会命中 --danger-text 或 --danger-soft。
    const dangerRules = [...css.matchAll(/([^{}]*(?:context-item|menu-item)\.danger[^{}]*)\{([^}]*)\}/g)];
    expect(dangerRules.length).toBeGreaterThan(0);
    for (const [, selector] of dangerRules) {
      for (const part of selector.split(",")) {
        if (part.includes(".danger")) {
          expect(part, `危险项规则必须排除 aria-disabled="true": ${part.trim()}`).toContain(':not([aria-disabled="true"])');
        }
      }
    }
    expect(css.indexOf('.context-item.danger:not([aria-disabled="true"])')).toBeLessThan(
      css.indexOf('.context-item[aria-disabled="true"] .context-label'),
    );
    // 2. .context-menu 覆盖 .menu 的 pop(scale) 为无缩放 fade。
    expect(css).toMatch(/\.context-menu\s*\{[^}]*animation:\s*fade\s+var\(--duration-fast\)/);
    // 3. .modal-choice-card 默认悬停规则排除已选中状态，防止覆盖选中强调边框与底色。
    expect(css).toMatch(
      /\.modal-choice-card:hover:not\(:disabled\):not\(\[aria-checked="true"\]\):not\(\[aria-pressed="true"\]\):not\(\.selected\)/,
    );
  });

  it("关闭时把焦点还给仍在 DOM 中的触发元素；触发元素已卸载时安全关闭不报错", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "触发";
    document.body.appendChild(trigger);
    try {
      const onClose = vi.fn();
      const view = render(ContextMenu, { props: { request: request(entries()), onClose, returnFocus: trigger } });
      await fireEvent.keyDown(screen.getByRole("menu", { name: "测试菜单" }), { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trigger);
      view.unmount();

      const detached = document.createElement("button");
      const onCloseDetached = vi.fn();
      render(ContextMenu, { props: { request: request(entries()), onClose: onCloseDetached, returnFocus: detached } });
      await fireEvent.keyDown(screen.getByRole("menu", { name: "测试菜单" }), { key: "Escape" });
      expect(onCloseDetached).toHaveBeenCalledTimes(1);
    } finally {
      trigger.remove();
    }
  });

  it("菜单开着时换了 request：子菜单收起，根层换成新条目", async () => {
    const view = render(ContextMenu, { props: { request: request(entries()), onClose: vi.fn() } });
    await fireEvent.click(screen.getByRole("menuitem", { name: "更多" }));
    expect(await screen.findByRole("menu", { name: "更多" })).toBeTruthy();
    await view.rerender({ request: request([{ id: "n", label: "新条目", run: () => {} }], "新菜单"), onClose: vi.fn() });
    expect(screen.queryByRole("menu", { name: "更多" })).toBeNull();
    expect(within(screen.getByRole("menu", { name: "新菜单" })).getByRole("menuitem", { name: "新条目" })).toBeTruthy();
  });
});

describe("共享菜单工厂 menu-helpers", () => {
  it("revealInSystemLabel 与 openWithDefaultLabel 统一平台与远端文案", () => {
    expect(revealInSystemLabel(false, false, "MacIntel")).toBe("在访达中显示");
    expect(revealInSystemLabel(false, false, "Win32")).toBe("在资源管理器中显示");
    expect(revealInSystemLabel(false, false, "Linux x86_64")).toBe("在资源管理器中显示");
    expect(revealInSystemLabel(true, false, "MacIntel")).toBe("在本机显示临时副本");
    expect(revealInSystemLabel(true, true, "Win32")).toBe("在文件树中显示所在目录");
    expect(openWithDefaultLabel(false)).toBe("用默认程序打开");
    expect(openWithDefaultLabel(true)).toBe("用本机默认程序打开临时副本");
  });

  it("copyPathSubmenu / openWithSubmenu / ignoreSubmenu / copyCommitSubmenu 构造规范子菜单", () => {
    const spy = vi.fn();
    const copyMenu = copyPathSubmenu({
      onCopyRelative: () => spy("rel"),
      onCopyAbsolute: () => spy("abs"),
      onCopyName: () => spy("name"),
    });
    expect(copyMenu.label).toBe("复制");
    expect(copyMenu.submenu?.map((entry) => ("id" in entry ? entry.label : null))).toEqual([
      "复制相对路径",
      "复制完整路径",
      "复制文件名",
    ]);

    const openMenu = openWithSubmenu({
      remote: false,
      deleted: true,
      platform: "Win32",
      externalEditor: { run: () => spy("editor") },
      defaultApp: { run: () => spy("default") },
      reveal: { run: () => spy("reveal") },
    });
    expect(openMenu?.label).toBe("打开方式");
    const defaultItem = openMenu?.submenu?.find((entry) => "id" in entry && entry.id === "open-default");
    expect(defaultItem && "disabledReason" in defaultItem ? defaultItem.disabledReason : undefined).toBe("文件已删除，工作区里没有它");
    const revealItem = openMenu?.submenu?.find((entry) => "id" in entry && entry.id === "reveal");
    expect(revealItem && "label" in revealItem ? revealItem.label : undefined).toBe("在资源管理器中显示");
    expect(openWithSubmenu({})).toBeNull();

    const ignoreMenu = ignoreSubmenu({
      disabledReason: "写入中",
      onIgnoreGitignore: () => spy("gitignore"),
      onIgnoreLocal: () => spy("local"),
    });
    expect(ignoreMenu.label).toBe("忽略");
    expect(ignoreMenu.disabledReason).toBe("写入中");
    expect(ignoreMenu.submenu?.map((entry) => ("id" in entry ? entry.label : null))).toEqual([
      "加入 .gitignore",
      "仅本机忽略",
    ]);

    const commitCopy = copyCommitSubmenu({
      onCopyHash: () => spy("hash"),
      onCopyShortSummary: () => spy("short"),
      onCopySummary: () => spy("summary"),
      onCopyFullMessage: () => spy("full"),
    });
    expect(commitCopy.label).toBe("复制");
    expect(commitCopy.submenu?.map((entry) => ("id" in entry ? entry.label : null))).toEqual([
      "提交哈希",
      "短哈希与摘要",
      "提交说明",
      "完整提交说明",
    ]);

    const flatCopy = copyCommitFlatItems({
      onCopyHash: () => spy("flat-hash"),
      onCopyShortSummary: () => spy("flat-short"),
      onCopySummary: () => spy("flat-summary"),
      onCopyFullMessage: () => spy("flat-full"),
    });
    expect(flatCopy.map((entry) => ("id" in entry ? entry.label : null))).toEqual([
      "复制提交哈希",
      "复制短哈希与摘要",
      "复制提交说明",
      "复制完整提交说明",
    ]);
    for (const entry of flatCopy) {
      if ("id" in entry) entry.run?.();
    }
    expect(spy).toHaveBeenCalledWith("flat-hash");
    expect(spy).toHaveBeenCalledWith("flat-short");
    expect(spy).toHaveBeenCalledWith("flat-summary");
    expect(spy).toHaveBeenCalledWith("flat-full");
    expect(copyCommitFlatItems({})).toEqual([]);
  });

  it("joinMenuGroups 自动跳过空分组并避免首尾或重复分隔线", () => {
    const joined = joinMenuGroups(
      [],
      [{ id: "a", label: "甲" }, null, undefined],
      null,
      [{ id: "b", label: "乙" }],
      [{ separator: true }],
    );
    expect(joined).toEqual([
      { id: "a", label: "甲" },
      { separator: true },
      { id: "b", label: "乙" },
    ]);
  });
});
