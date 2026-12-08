import { afterEach, describe, expect, it } from "vitest";
import { commandById, paletteItems, type CommandState } from "../src/lib/commands";
import { isTextEntry, shortcutCommand } from "../src/lib/shortcuts";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  effectiveBinding,
  effectiveShortcutLabel,
  effectiveShortcutTokens,
  findShortcutConflict,
  formatShortcutLabel,
  formatShortcutTokens,
  getShortcutOverrides,
  hasAnyCustomBindings,
  isCustomizedBinding,
  isImeComposing,
  keyEventToBinding,
  loadShortcutOverrides,
  matchShortcutCommand,
  normalizeShortcutBinding,
  resetAllShortcutBindings,
  resetShortcutBinding,
  setShortcutBinding,
  validateShortcutBinding,
} from "../src/lib/shortcut-bindings.svelte";

function makeState(): CommandState {
  return {
    hasRepo: true,
    workspaceView: "changes",
    taskModal: null,
    sidebarHidden: false,
    writeLocked: false,
    writing: false,
    reading: false,
    switchingBlocked: false,
    upstreamMissing: false,
    stagedCount: 0,
    stageTargets: [],
    unstageTargets: [],
    draft: "",
    theme: "dark",
    recentRepos: [],
  };
}

describe("shortcut-bindings 单一事实源（R7）", () => {
  afterEach(() => {
    resetAllShortcutBindings();
  });

  it("规范化解析并按平台格式化快捷键标签与键帽", () => {
    expect(normalizeShortcutBinding("ctrl+shift+l")).toBe("Mod+Shift+L");
    expect(normalizeShortcutBinding("⌘+k")).toBe("Mod+K");
    expect(normalizeShortcutBinding("Option + ←")).toBe("Alt+ArrowLeft");
    expect(normalizeShortcutBinding("mod+/")).toBe("Mod+/");
    expect(normalizeShortcutBinding("mod+`")).toBe("Mod+`");
    expect(normalizeShortcutBinding("mod+enter")).toBe("Mod+Enter");
    expect(normalizeShortcutBinding("?")).toBe("?");
    expect(normalizeShortcutBinding("")).toBeNull();
    expect(normalizeShortcutBinding("Mod+\u0007K")).toBeNull();

    expect(formatShortcutTokens("Mod+Shift+L", "⌘")).toEqual(["⌘", "⇧", "L"]);
    expect(formatShortcutTokens("Mod+Shift+L", "Ctrl")).toEqual(["Ctrl", "⇧", "L"]);
    expect(formatShortcutTokens("Alt+ArrowLeft", "⌘")).toEqual(["⌥", "←"]);
    expect(formatShortcutTokens("Alt+ArrowLeft", "Ctrl")).toEqual(["Alt", "←"]);
    expect(formatShortcutLabel("Mod+Enter", "Ctrl")).toBe("Ctrl ↵");
    expect(formatShortcutLabel("Mod+/", "⌘")).toBe("⌘ /");
    expect(formatShortcutLabel(null)).toBeUndefined();
  });

  it("合法性校验：禁止无修饰键单键、仅修饰键、Mod+Alt 以及保留键 ?/Esc/Space/Tab", () => {
    // 禁止单键与仅 Shift+键
    for (const bad of ["a", "K", "1", "Enter", "ArrowLeft", "F2", "Shift+A", "Shift+ArrowLeft"]) {
      const result = validateShortcutBinding(bad);
      expect(result.ok, bad).toBe(false);
      if (!result.ok) expect(result.code, bad).toBe("missing_modifier");
    }

    // 禁止仅修饰键
    for (const modOnly of ["Control", "Shift", "Alt", "Meta", "Mod+Shift"]) {
      const result = validateShortcutBinding(modOnly);
      expect(result.ok, modOnly).toBe(false);
      if (!result.ok) expect(result.code, modOnly).toBe("modifier_only");
    }

    // 保留 ? 给内置快捷键一览帮助
    const helpRes = validateShortcutBinding("?");
    expect(helpRes.ok).toBe(false);
    if (!helpRes.ok) expect(helpRes.code).toBe("reserved_help");

    // 保留 Esc / Tab / Space（即使带修饰键也拒绝）
    for (const reserved of ["Escape", "Mod+Escape", "Tab", "Alt+Tab", "Space", "Mod+Space"]) {
      const result = validateShortcutBinding(reserved);
      expect(result.ok, reserved).toBe(false);
      if (!result.ok) expect(result.code, reserved).toBe("reserved_key");
    }

    // 拒绝 Mod+Alt（避免与 AltGr / 输入法冲突）
    const both = validateShortcutBinding("Mod+Alt+K");
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.code).toBe("invalid_modifiers");

    // 合法组合通过并规范化
    expect(validateShortcutBinding("ctrl+shift+j")).toEqual({ ok: true, binding: "Mod+Shift+J" });
    expect(validateShortcutBinding("alt+f2")).toEqual({ ok: true, binding: "Alt+F2" });
    expect(validateShortcutBinding("Mod+Shift+1")).toEqual({ ok: true, binding: "Mod+Shift+1" });
  });

  it("keyEventToBinding 录制支持 macOS ⌥+字母、Shift+` 与 Shift+数字兜底，且拦截 IME 组合态", () => {
    expect(keyEventToBinding({ key: "µ", code: "KeyM", altKey: true })).toEqual({
      ok: true,
      binding: "Alt+M",
    });
    expect(keyEventToBinding({ key: "~", code: "Backquote", ctrlKey: true, shiftKey: true })).toEqual({
      ok: true,
      binding: "Mod+Shift+`",
    });
    expect(keyEventToBinding({ key: "!", code: "Digit1", ctrlKey: true, shiftKey: true })).toEqual({
      ok: true,
      binding: "Mod+Shift+1",
    });

    // IME 组合输入期间拒绝录制
    const composing = keyEventToBinding({ key: "k", ctrlKey: true, isComposing: true });
    expect(composing.ok).toBe(false);
    if (!composing.ok) expect(composing.code).toBe("ime_composing");

    const keyCode229 = keyEventToBinding({ key: "Process", keyCode: 229, ctrlKey: true });
    expect(keyCode229.ok).toBe(false);
    if (!keyCode229.ok) expect(keyCode229.code).toBe("ime_composing");
  });

  it("支持冲突检测、冲突替换、单条清除/恢复默认与全部恢复默认", () => {
    expect(findShortcutConflict("Mod+K")).toBe("palette.open");
    expect(findShortcutConflict("Mod+K", "palette.open")).toBeNull();

    // 尝试把 sync.pull 改为已被 palette.open 占用的 Mod+K：默认拒绝并指出冲突命令
    const conflict = setShortcutBinding("sync.pull", "Mod+K");
    expect(conflict).toMatchObject({
      ok: false,
      code: "shortcut_conflict",
      conflictId: "palette.open",
    });
    expect(effectiveBinding("sync.pull")).toBe("Mod+Shift+L");
    expect(effectiveBinding("palette.open")).toBe("Mod+K");

    // 确认替换后：原命令 palette.open 被显式清空，sync.pull 获得 Mod+K
    const replaced = setShortcutBinding("sync.pull", "Mod+K", { replaceConflict: true });
    expect(replaced).toMatchObject({ ok: true, clearedConflictId: "palette.open" });
    expect(effectiveBinding("sync.pull")).toBe("Mod+K");
    expect(effectiveBinding("palette.open")).toBeNull();
    expect(isCustomizedBinding("sync.pull")).toBe(true);
    expect(isCustomizedBinding("palette.open")).toBe(true);
    expect(hasAnyCustomBindings()).toBe(true);
    expect(getShortcutOverrides()).toEqual({
      "palette.open": null,
      "sync.pull": "Mod+K",
    });

    // 实时生效于 matchShortcutCommand、COMMANDS 与 paletteItems
    expect(shortcutCommand({ key: "k", ctrlKey: true })).toBe("sync.pull");
    expect(shortcutCommand({ key: "L", ctrlKey: true, shiftKey: true })).toBeNull();
    expect(commandById("sync.pull")!.shortcut).toBe(effectiveShortcutLabel("sync.pull"));
    expect(commandById("palette.open")!.shortcut).toBeUndefined();
    expect(paletteItems(makeState()).find((item) => item.id === "sync.pull")?.shortcut).toBe(
      effectiveShortcutLabel("sync.pull"),
    );

    // 恢复 palette.open 默认时自动解除 sync.pull 对 Mod+K 的冲突占用，避免重复映射
    resetShortcutBinding("palette.open");
    expect(effectiveBinding("palette.open")).toBe("Mod+K");
    expect(effectiveBinding("sync.pull")).toBeNull();
    expect(shortcutCommand({ key: "k", ctrlKey: true })).toBe("palette.open");

    // 给原本无默认快捷键的命令绑定自定义键位，再清除后应从覆盖表自动精简移除
    const bound = setShortcutBinding("task.bisect", "Mod+Shift+I");
    expect(bound.ok).toBe(true);
    expect(effectiveBinding("task.bisect")).toBe("Mod+Shift+I");
    expect(shortcutCommand({ key: "I", ctrlKey: true, shiftKey: true })).toBe("task.bisect");
    setShortcutBinding("task.bisect", null);
    expect(effectiveBinding("task.bisect")).toBeNull();
    expect(getShortcutOverrides()).not.toHaveProperty("task.bisect");

    // 全部恢复默认
    resetAllShortcutBindings();
    expect(hasAnyCustomBindings()).toBe(false);
    expect(effectiveBinding("sync.pull")).toBe(DEFAULT_SHORTCUT_BINDINGS["sync.pull"]);
    expect(effectiveShortcutTokens("sync.pull", "⌘")).toEqual(["⌘", "⇧", "L"]);
  });

  it("loadShortcutOverrides 忽略未知命令 ID、非法键位与冲突重复项，并回退默认", () => {
    const loaded = loadShortcutOverrides({
      "unknown.command.xyz": "Mod+Shift+9",
      "sync.pull": "Escape", // 非法保留键
      "sync.push": "Z", // 非法单键
      "task.clean": "Mod+Shift+C", // 合法自定义
      "task.bisect": "Mod+Shift+C", // 与上一条冲突：应被忽略
      "view.refresh": "Mod+R", // 与默认值相同：应自动精简
      "rail.toggle": null, // 合法显式清除
    });

    expect(loaded).toEqual({
      "task.clean": "Mod+Shift+C",
      "rail.toggle": null,
    });
    expect(effectiveBinding("sync.pull")).toBe("Mod+Shift+L");
    expect(effectiveBinding("sync.push")).toBe("Mod+Shift+U");
    expect(effectiveBinding("task.clean")).toBe("Mod+Shift+C");
    expect(effectiveBinding("task.bisect")).toBeNull();
    expect(effectiveBinding("rail.toggle")).toBeNull();
    expect(effectiveBinding("view.refresh")).toBe("Mod+R");
    expect(isCustomizedBinding("view.refresh")).toBe(false);
  });

  it("matchShortcutCommand 强制隔离 IME 组合输入与文本输入区，并正确处理出厂 ? 特例", () => {
    // IME 组合输入隔离（isComposing / keyCode 229 / Process）
    expect(isImeComposing({ key: "k", ctrlKey: true, isComposing: true })).toBe(true);
    expect(isImeComposing({ key: "k", ctrlKey: true, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ key: "Process", ctrlKey: true })).toBe(true);
    expect(isImeComposing({ key: "k", ctrlKey: true })).toBe(false);

    expect(matchShortcutCommand({ key: "k", ctrlKey: true, isComposing: true })).toBeNull();
    expect(matchShortcutCommand({ key: "k", ctrlKey: true, keyCode: 229 })).toBeNull();
    expect(matchShortcutCommand({ key: "Process", ctrlKey: true })).toBeNull();
    expect(shortcutCommand({ key: "?", shiftKey: true, isComposing: true })).toBeNull();

    // 文本输入控件与 xterm 隔离
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    // happy-dom 中 isContentEditable 需挂在文档或显式定义，验证真实元素与对象目标
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const xtermChild = document.createElement("span");
    xterm.appendChild(xtermChild);
    document.body.append(input, textarea, xterm);
    try {
      expect(isTextEntry(input)).toBe(true);
      expect(isTextEntry(textarea)).toBe(true);
      expect(isTextEntry(xtermChild)).toBe(true);
      expect(matchShortcutCommand({ key: "k", ctrlKey: true, target: input })).toBeNull();
      expect(matchShortcutCommand({ key: "?", shiftKey: true, target: textarea })).toBeNull();
      expect(matchShortcutCommand({ key: "k", ctrlKey: true, target: xtermChild })).toBeNull();
      expect(matchShortcutCommand({ key: "k", ctrlKey: true, target: document.body })).toBe("palette.open");
    } finally {
      input.remove();
      textarea.remove();
      xterm.remove();
    }

    // 出厂 ? 帮助特例：默认生效；当 dialog.shortcuts 被清除或改绑后不再幽灵触发
    expect(matchShortcutCommand({ key: "?", shiftKey: true })).toBe("dialog.shortcuts");
    setShortcutBinding("dialog.shortcuts", null);
    expect(matchShortcutCommand({ key: "?", shiftKey: true })).toBeNull();
    resetShortcutBinding("dialog.shortcuts");
    expect(matchShortcutCommand({ key: "?", shiftKey: true })).toBe("dialog.shortcuts");

    // 绑定 Mod+Shift+1 后，真实键盘产生的 Shift+1（key: "!", code: "Digit1"）也能准确命中
    expect(setShortcutBinding("task.quickUndo", "Mod+Shift+1").ok).toBe(true);
    expect(matchShortcutCommand({ key: "!", code: "Digit1", ctrlKey: true, shiftKey: true })).toBe("task.quickUndo");
  });
});
