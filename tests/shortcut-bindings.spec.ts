import { afterEach, describe, expect, it } from "vitest";
import { commandById, paletteItems, type CommandState } from "../src/lib/commands";
import { isTextEntry, shortcutCommand } from "../src/lib/shortcuts";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  allEffectiveBindings,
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

  it("录制与派发对 Alt+Shift+<数字/标点> 及 Mod/Alt+Shift+/ 保持完全往返一致", () => {
    const cases: Array<{
      commandId: string;
      event: { key: string; code: string; ctrlKey?: boolean; altKey?: boolean; shiftKey: boolean };
      expected: string;
    }> = [
      {
        commandId: "task.bisect",
        event: { key: "!", code: "Digit1", altKey: true, shiftKey: true },
        expected: "Alt+Shift+1",
      },
      {
        commandId: "task.clean",
        event: { key: "{", code: "BracketLeft", altKey: true, shiftKey: true },
        expected: "Alt+Shift+[",
      },
      {
        commandId: "task.quickUndo",
        event: { key: "?", code: "Slash", ctrlKey: true, shiftKey: true },
        expected: "Mod+Shift+/",
      },
      {
        commandId: "task.shortcuts",
        event: { key: "?", code: "Slash", altKey: true, shiftKey: true },
        expected: "Alt+Shift+/",
      },
    ];

    for (const item of cases) {
      const recorded = keyEventToBinding(item.event);
      expect(recorded, item.expected).toEqual({ ok: true, binding: item.expected });
      expect(setShortcutBinding(item.commandId, item.expected).ok, item.expected).toBe(true);
      expect(matchShortcutCommand(item.event), item.expected).toBe(item.commandId);
      expect(shortcutCommand(item.event), item.expected).toBe(item.commandId);
    }

    // 单独按下 ?（无 Mod/Alt）仍被保留拦截；未绑定的 Alt+数字不会触发其他命令
    expect(keyEventToBinding({ key: "?", code: "Slash", shiftKey: true })).toMatchObject({
      ok: false,
      code: "reserved_help",
    });
    expect(matchShortcutCommand({ key: "µ", code: "Digit1", altKey: true })).toBeNull();
  });

  it("loadShortcutOverrides 迭代收敛任意顺序的冲突链，保证生效映射零重复且保留合法互换与清空重配", () => {
    const assertUniqueEffective = () => {
      const bindings = Object.values(allEffectiveBindings());
      expect(new Set(bindings).size).toBe(bindings.length);
    };

    // 冲突链正向键序：sync.pull 抢占 palette.open 被拒回退 Mod+Shift+L，task.bisect 随之被拒
    expect(loadShortcutOverrides({ "sync.pull": "Mod+K", "task.bisect": "Mod+Shift+L" })).toEqual({});
    expect(effectiveBinding("palette.open")).toBe("Mod+K");
    expect(effectiveBinding("sync.pull")).toBe("Mod+Shift+L");
    expect(effectiveBinding("task.bisect")).toBeNull();
    assertUniqueEffective();

    // 冲突链逆向键序：结果同样无重复
    expect(loadShortcutOverrides({ "task.bisect": "Mod+Shift+L", "sync.pull": "Mod+K" })).toEqual({});
    expect(effectiveBinding("palette.open")).toBe("Mod+K");
    expect(effectiveBinding("sync.pull")).toBe("Mod+Shift+L");
    expect(effectiveBinding("task.bisect")).toBeNull();
    assertUniqueEffective();

    // 三级冲突链：sync.pull -> Mod+K, sync.push -> Mod+Shift+L, task.bisect -> Mod+Shift+U
    expect(
      loadShortcutOverrides({
        "task.bisect": "Mod+Shift+U",
        "sync.push": "Mod+Shift+L",
        "sync.pull": "Mod+K",
      }),
    ).toEqual({});
    expect(effectiveBinding("sync.pull")).toBe("Mod+Shift+L");
    expect(effectiveBinding("sync.push")).toBe("Mod+Shift+U");
    expect(effectiveBinding("task.bisect")).toBeNull();
    assertUniqueEffective();

    // 合法互换：sync.pull 与 sync.push 互换默认键位应全部保留
    expect(loadShortcutOverrides({ "sync.pull": "Mod+Shift+U", "sync.push": "Mod+Shift+L" })).toEqual({
      "sync.pull": "Mod+Shift+U",
      "sync.push": "Mod+Shift+L",
    });
    expect(effectiveBinding("sync.pull")).toBe("Mod+Shift+U");
    expect(effectiveBinding("sync.push")).toBe("Mod+Shift+L");
    assertUniqueEffective();

    // 合法清空后连锁重配：palette.open 显式清空为 null，sync.pull 接手 Mod+K，task.bisect 接手 Mod+Shift+L
    expect(
      loadShortcutOverrides({
        "palette.open": null,
        "sync.pull": "Mod+K",
        "task.bisect": "Mod+Shift+L",
      }),
    ).toEqual({
      "palette.open": null,
      "sync.pull": "Mod+K",
      "task.bisect": "Mod+Shift+L",
    });
    expect(effectiveBinding("palette.open")).toBeNull();
    expect(effectiveBinding("sync.pull")).toBe("Mod+K");
    expect(effectiveBinding("task.bisect")).toBe("Mod+Shift+L");
    assertUniqueEffective();
  });
});

describe("默认快捷键补齐（T13 / R18）", () => {
  it("工作台新增默认键优先保留已有设置，Option 加数字产生的符号按物理键生效", () => {
    const custom = { "view.refresh": "Mod+0", "view.history": "Mod+Shift+T", "view.tags": "Mod+Shift+M" };
    expect(loadShortcutOverrides(custom)).toEqual({
      ...custom, "workbench.overview": null, "workbench.reopen": null, "view.focus": null,
    });
    const event = { key: "™", code: "Digit2", altKey: true };
    expect(keyEventToBinding(event)).toEqual({ ok: true, binding: "Alt+2" });
    expect(setShortcutBinding("workbench.tabs", "Alt+2").ok).toBe(true);
    expect(matchShortcutCommand(event)).toBe("workbench.tabs");
    expect(matchShortcutCommand({ ...event, isComposing: true })).toBeNull();
    expect(matchShortcutCommand({ ...event, target: document.createElement("input") })).toBeNull();
  });

  afterEach(() => {
    resetAllShortcutBindings();
  });

  it("新增的高频动作默认键位都对应已注册命令，与全部出厂键位无冲突，并按平台格式化标签", () => {
    const added: Record<string, string> = {
      "sync.fetch": "Alt+F",
      "task.stash": "Alt+S",
      "stage.all": "Alt+A",
      "branch.create": "Alt+N",
      "external.openEditor": "Mod+Shift+E",
    };
    const normalizedDefaults = Object.values(DEFAULT_SHORTCUT_BINDINGS).map((binding) => normalizeShortcutBinding(binding));
    expect(new Set(normalizedDefaults).size, "出厂键位两两不同").toBe(normalizedDefaults.length);
    for (const [id, binding] of Object.entries(added)) {
      expect(commandById(id), id).toBeTruthy();
      expect(DEFAULT_SHORTCUT_BINDINGS[id], id).toBe(binding);
      expect(validateShortcutBinding(binding).ok, id).toBe(true);
      expect(findShortcutConflict(binding, id), id).toBeNull();
      expect(effectiveShortcutLabel(id), id).toBe(formatShortcutLabel(binding));
    }
    // 不占用 Mod+Shift+A：列表里的 Ctrl/⌘+A 全选不区分 Shift。
    expect(Object.values(DEFAULT_SHORTCUT_BINDINGS)).not.toContain("Mod+Shift+A");
  });

  it("升级前已保存的用户绑定与新增默认键冲突时用户绑定胜出，新默认键让位为已清除", () => {
    const assertUniqueEffective = () => {
      const bindings = Object.values(allEffectiveBindings());
      expect(new Set(bindings).size).toBe(bindings.length);
    };

    // 老用户把 view.refresh 设成了升级前空闲的 Alt+F
    expect(loadShortcutOverrides({ "view.refresh": "Alt+F" })).toEqual({
      "view.refresh": "Alt+F",
      "sync.fetch": null,
    });
    expect(effectiveBinding("view.refresh")).toBe("Alt+F");
    expect(effectiveBinding("sync.fetch")).toBeNull();
    expect(matchShortcutCommand({ key: "f", code: "KeyF", altKey: true })).toBe("view.refresh");
    assertUniqueEffective();

    // 默认无快捷键的命令占用新默认键（含 Mod+Shift+E）同样保留，多条同时让位
    expect(
      loadShortcutOverrides({
        "task.bisect": "Alt+S",
        "view.refresh": "Alt+N",
        "rail.toggle": "Mod+Shift+E",
        "palette.open": "Alt+A",
      }),
    ).toEqual({
      "task.bisect": "Alt+S",
      "view.refresh": "Alt+N",
      "rail.toggle": "Mod+Shift+E",
      "palette.open": "Alt+A",
      "task.stash": null,
      "branch.create": null,
      "external.openEditor": null,
      "stage.all": null,
    });
    expect(effectiveBinding("task.bisect")).toBe("Alt+S");
    expect(effectiveBinding("external.openEditor")).toBeNull();
    expect(effectiveBinding("sync.fetch")).toBe("Alt+F");
    assertUniqueEffective();

    // 用户自定义了新默认命令本身，或显式清除了它，都按用户设置；没有冲突时新默认键照常生效
    expect(loadShortcutOverrides({ "sync.fetch": "Mod+Shift+G", "view.refresh": "Alt+F" })).toEqual({
      "sync.fetch": "Mod+Shift+G",
      "view.refresh": "Alt+F",
    });
    expect(loadShortcutOverrides({ "stage.all": null })).toEqual({ "stage.all": null });
    expect(loadShortcutOverrides({ "view.refresh": "Mod+Shift+G" })).toEqual({ "view.refresh": "Mod+Shift+G" });
    expect(effectiveBinding("sync.fetch")).toBe("Alt+F");

    // 用户绑定本身因与原有默认键冲突被丢弃时，新默认键不受影响
    expect(loadShortcutOverrides({ "view.refresh": "Mod+K" })).toEqual({});
    expect(effectiveBinding("palette.open")).toBe("Mod+K");
    assertUniqueEffective();

    // 让位后可在设置中恢复默认：恢复时清除占用者，回到出厂键位
    loadShortcutOverrides({ "view.refresh": "Alt+F" });
    expect(resetShortcutBinding("sync.fetch")).toEqual({ "view.refresh": null });
    expect(effectiveBinding("sync.fetch")).toBe("Alt+F");
    assertUniqueEffective();
  });
});
