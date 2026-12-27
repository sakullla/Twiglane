import { afterEach, describe, expect, it } from "vitest";
import { MODIFIER_LABEL } from "../src/lib/brand";
import {
  COMMANDS,
  OVERFLOW_COMMAND_ICONS,
  OVERFLOW_COMMAND_IDS,
  commandAvailable,
  commandById,
  commandReason,
  paletteItems,
  suggestedCommands,
  type CommandState,
} from "../src/lib/commands";
import { fileStageSide } from "../src/lib/labels";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  LATE_DEFAULT_COMMAND_IDS,
  normalizeShortcutBinding,
  resetAllShortcutBindings,
  setShortcutBinding,
} from "../src/lib/shortcut-bindings.svelte";
import { isTextEntry, shortcutCommand } from "../src/lib/shortcuts";
import type { FileChange } from "../src/lib/types";

function state(overrides: Partial<CommandState> = {}): CommandState {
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
    ...overrides,
  };
}

describe("前台工作台命令范围", () => {
  it("总览、已打开标签和恢复命令根据架构、前台及写锁决定可用性", () => {
    expect(paletteItems(state()).some((item) => item.id.startsWith("workbench."))).toBe(false);
    const workbench = { tabs: 3, closed: 1, canReturn: true };
    const items = paletteItems(state({ workbench, surface: "overview", hasRepo: false }));
    expect(items.find((item) => item.id === "workbench.overview")).toMatchObject({ enabled: true, title: "返回当前仓库" });
    for (const id of ["workbench.overview", "workbench.tabs", "workbench.reopen"]) {
      const command = commandById(id)!;
      expect(commandAvailable(command, state({ workbench }))).toBe(true);
      expect(commandReason(command, state({ workbench, switchingBlocked: true, writing: true }))).toContain("正在写入");
    }
    const empty = state({ workbench: { tabs: 1, closed: 0, canReturn: false }, surface: "overview", hasRepo: false });
    expect(paletteItems(empty).find((item) => item.id === "workbench.overview")?.title).toBe("返回起始页");
    expect(commandReason(commandById("workbench.reopen")!, empty)).toContain("没有最近关闭");
    expect(commandReason(commandById("workbench.tabs")!, empty)).toContain("多个仓库");
  });

  it("多仓标签快捷命令（关闭/切换/固定/清理干净标签）可用性、动态标题与默认快捷键无冲突", () => {
    const newIds = [
      "workbench.closeTab",
      "workbench.nextTab",
      "workbench.prevTab",
      "workbench.pinTab",
      "workbench.closeCleanTabs",
    ] as const;

    // 经典模式隐藏全部 workbench.* 命令
    for (const id of newIds) {
      expect(commandById(id), id).toBeTruthy();
      expect(commandById(id)?.group, id).toBe("仓库");
      expect(commandAvailable(commandById(id)!, state()), id).toBe(false);
      expect(commandReason(commandById(id)!, state()), id).toContain("多仓工作台");
    }

    const activeMulti = state({
      hasRepo: true,
      workbench: { tabs: 3, closed: 0, canReturn: true, activeTabPinned: false, cleanTabs: 2 },
    });
    for (const id of newIds) {
      expect(commandAvailable(commandById(id)!, activeMulti), id).toBe(true);
      expect(commandAvailable(commandById(id)!, { ...activeMulti, switchingBlocked: true, writing: true }), id).toBe(false);
      expect(commandReason(commandById(id)!, { ...activeMulti, switchingBlocked: true, writing: true }), id).toContain("正在写入");
    }

    // 总览前台与单标签 / 无干净标签边界
    const overviewState = state({
      hasRepo: false,
      surface: "overview",
      workbench: { tabs: 1, closed: 0, canReturn: true, cleanTabs: 0 },
    });
    expect(commandAvailable(commandById("workbench.closeTab")!, overviewState)).toBe(false);
    expect(commandAvailable(commandById("workbench.pinTab")!, overviewState)).toBe(false);
    expect(commandAvailable(commandById("workbench.nextTab")!, overviewState)).toBe(false);
    expect(commandAvailable(commandById("workbench.prevTab")!, overviewState)).toBe(false);
    expect(commandAvailable(commandById("workbench.closeCleanTabs")!, overviewState)).toBe(false);
    expect(commandReason(commandById("workbench.closeCleanTabs")!, overviewState)).toContain("干净标签");

    // 固定/取消固定动态标题
    expect(paletteItems(activeMulti).find((item) => item.id === "workbench.pinTab")?.title).toBe("固定当前标签");
    const pinnedState = state({
      hasRepo: true,
      workbench: { tabs: 2, closed: 0, canReturn: true, activeTabPinned: true, cleanTabs: 0 },
    });
    expect(paletteItems(pinnedState).find((item) => item.id === "workbench.pinTab")?.title).toBe("取消固定当前标签");

    // 默认快捷键与全局键表零冲突，且加入 LATE_DEFAULT_COMMAND_IDS
    const defaults = Object.values(DEFAULT_SHORTCUT_BINDINGS).map((binding) => normalizeShortcutBinding(binding));
    expect(new Set(defaults).size).toBe(defaults.length);
    for (const id of ["workbench.closeTab", "workbench.prevTab", "workbench.nextTab", "workbench.pinTab"] as const) {
      expect(LATE_DEFAULT_COMMAND_IDS.has(id), id).toBe(true);
    }
    expect(shortcutCommand({ key: "w", ctrlKey: true })).toBe("workbench.closeTab");
    expect(shortcutCommand({ key: "[", ctrlKey: true })).toBe("workbench.prevTab");
    expect(shortcutCommand({ key: "]", ctrlKey: true })).toBe("workbench.nextTab");
    expect(shortcutCommand({ key: "p", code: "KeyP", altKey: true })).toBe("workbench.pinTab");
  });

  it.each(["terminal", "activity"] as const)("最大化 %s 后查找只针对前台，后台文件和直接写入不可用", (surface) => {
    const panel = state({ surface, hasRepo: true, surfaceSearchable: true });
    for (const id of ["commit.local", "stage.all", "sync.push", "file.next", "view.focus"]) {
      const command = commandById(id)!;
      expect(commandAvailable(command, panel)).toBe(false);
      expect(commandReason(command, panel)).toContain("还原");
    }
    expect(commandAvailable(commandById("view.find")!, panel)).toBe(true);
    expect(commandAvailable(commandById("view.history")!, panel)).toBe(true);
  });

  it("只有支持阅读的活动视图能专注，提交区暂时隐藏时不能直接提交", () => {
    const toggle = commandById("view.focus")!;
    const active = state({ canFocusReading: true, focusedReading: true, stagedCount: 1, draft: "摘要" });
    expect(commandAvailable(toggle, active)).toBe(true);
    expect(commandAvailable(toggle, state())).toBe(false);
    expect(commandAvailable(toggle, { ...active, surface: "overview" })).toBe(false);
    expect(commandAvailable(toggle, { ...active, surface: "stash" })).toBe(false);
    expect(shortcutCommand({ key: "M", metaKey: true, shiftKey: true })).toBe("view.focus");
    for (const id of ["commit.local", "commit.push"]) {
      expect(commandAvailable(commandById(id)!, active)).toBe(false);
      expect(commandReason(commandById(id)!, active)).toContain("专注阅读");
      expect(commandAvailable(commandById(id)!, { ...active, focusedReading: false })).toBe(true);
    }
  });

  it("总览显示选项只在总览列表可用，关闭工作台时不进面板", () => {
    const command = commandById("workbench.display")!;
    const workbench = { tabs: 0, closed: 0, canReturn: false };
    const list = state({ hasRepo: false, workbench, surface: "overview", surfaceSearchable: true });
    expect(commandAvailable(command, list)).toBe(true);
    expect(commandReason(command, { ...list, surfaceSearchable: false })).toContain("返回总览列表");
    expect(commandReason(command, { ...list, surface: undefined })).toContain("先打开多仓总览");
    expect(paletteItems({ ...list, workbench: undefined }).some((item) => item.id === command.id)).toBe(false);
  });

  it("总览刷新只读本机数据，预览批量操作时禁用刷新和列表搜索", () => {
    const list = state({ hasRepo: false, surface: "overview", surfaceSearchable: true });
    expect(commandAvailable(commandById("view.refresh")!, list)).toBe(true);
    expect(commandAvailable(commandById("rail.toggle")!, list)).toBe(false);
    expect(commandAvailable(commandById("terminal.toggle")!, list)).toBe(false);
    expect(paletteItems(list).find((item) => item.id === "view.refresh")?.title).toBe("刷新本机仓库");
    const preview = { ...list, refreshBlocked: "返回列表后再刷新", surfaceSearchable: false };
    expect(commandAvailable(commandById("view.find")!, preview)).toBe(false);
    expect(commandReason(commandById("view.refresh")!, preview)).toBe("返回列表后再刷新");
  });

  it("储藏预览允许自身的导航，不能把隐藏的文件和草稿作为写入目标", () => {
    const active = state({
      surface: "stash", stagedCount: 2, draft: "草稿", stageTargets: ["src/a.ts"],
      fileNav: { prevReason: "第一项", nextReason: null },
      hunkNav: { prevReason: null, nextReason: null },
    });
    for (const id of ["stage.all", "unstage.all", "commit.local", "commit.push", "file.reveal", "file.back", "task.scope"]) {
      expect(commandAvailable(commandById(id)!, active), id).toBe(false);
    }
    for (const id of ["view.changes", "view.find", "file.next", "diff.hunk.next"]) {
      expect(commandAvailable(commandById(id)!, active), id).toBe(true);
    }
  });

  it("远端结果尚未核对时保留只读视图和切换仓库，暂停直接写入", () => {
    const active = state({ isRemoteRepo: true, stagedCount: 1, draft: "内容", remoteWriteBlocker: "请先核对" });
    for (const id of ["commit.local", "sync.pull", "stage.all", "branch.previous"]) {
      expect(commandReason(commandById(id)!, active)).toBe("请先核对");
    }
    expect(commandAvailable(commandById("view.history")!, active)).toBe(true);
  });
});

describe("视图命令", () => {
  it("视图顺序、面板标题与数字快捷键一致", () => {
    const views = paletteItems(state()).filter((item) => item.group === "视图").slice(0, 5);
    expect(views.map(({ id, title }) => [id, title])).toEqual([
      ["view.changes", "改动"],
      ["view.history", "提交历史"],
      ["view.files", "文件"],
      ["view.review", "审查"],
      ["view.tags", "标签"],
    ]);
    views.forEach(({ id }, index) => {
      const key = String(index + 1);
      expect(commandById(id)?.shortcut).toBe(`${MODIFIER_LABEL} ${key}`);
      expect(shortcutCommand({ key, ctrlKey: true })).toBe(id);
      expect(shortcutCommand({ key, metaKey: true })).toBe(id);
    });
    expect(shortcutCommand({ key: "6", ctrlKey: true })).toBeNull();
    expect(shortcutCommand({ key: "3", ctrlKey: true, shiftKey: true })).toBeNull();
    expect(commandById("view.task")).toBeUndefined();
  });

  it("没有仓库时文件视图不可用，原因与其它视图同源", () => {
    const files = commandById("view.files")!;
    expect(commandAvailable(files, state({ hasRepo: false }))).toBe(false);
    expect(commandReason(files, state({ hasRepo: false }))).toBe("先打开一个仓库");
    expect(commandAvailable(files, state())).toBe(true);
  });

  it("设置里关闭文件视图后，文件视图的入口都不可用并说明原因；其它视图不受影响", () => {
    const off = state({ filesViewEnabled: false, currentFilePath: "src/a.ts" });
    for (const id of ["view.files", "files.quickOpen", "files.search", "file.reveal"]) {
      const command = commandById(id)!;
      expect(commandAvailable(command, off), id).toBe(false);
      expect(commandReason(command, off), id).toBe("文件视图已在设置里关闭");
    }
    expect(commandAvailable(commandById("view.changes")!, off)).toBe(true);
    expect(commandAvailable(commandById("view.history")!, off)).toBe(true);
    expect(commandAvailable(commandById("file.reveal")!, state({ currentFilePath: "src/a.ts" }))).toBe(true);
  });

  it("逐行追溯：有目标时可用，面板已打开时再执行就是关闭，没有目标时说明原因", () => {
    const blame = commandById("file.blame")!;
    expect(commandAvailable(blame, state({ blame: { open: false, reason: null } }))).toBe(true);
    expect(commandAvailable(blame, state({ blame: { open: true, reason: null } }))).toBe(true);
    const missing = state({ blame: { open: false, reason: "先在改动列表里选中一个文件" } });
    expect(commandAvailable(blame, missing)).toBe(false);
    expect(commandReason(blame, missing)).toBe("先在改动列表里选中一个文件");
    expect(commandAvailable(blame, state({ blame: null }))).toBe(false);
    expect(commandReason(blame, state({ hasRepo: false }))).toBe("先打开一个仓库");
  });

  it("标签视图默认开启（R7），设置里显式关闭后说明原因，有仓库时才可用", () => {
    const tags = commandById("view.tags")!;
    expect(commandAvailable(tags, state())).toBe(true);
    expect(commandAvailable(tags, state({ tagsViewEnabled: false }))).toBe(false);
    expect(commandReason(tags, state({ tagsViewEnabled: false }))).toBe("标签视图已在设置里关闭");
    expect(commandAvailable(tags, state({ tagsViewEnabled: true }))).toBe(true);
    expect(commandAvailable(tags, state({ hasRepo: false, tagsViewEnabled: true }))).toBe(false);
    expect(commandReason(tags, state({ hasRepo: false }))).toBe("先打开一个仓库");
  });

  it("审查视图与完成动作只在有审查目标时可用，并给出禁用原因", () => {
    const none = state();
    for (const id of ["view.review", "review.feedback", "review.return"]) {
      expect(commandAvailable(commandById(id)!, none), id).toBe(false);
      expect(commandReason(commandById(id)!, none), id).toContain("没有审查来源");
    }
    const ready = state({ reviewWorkbench: { available: true, feedbackReason: null, returnReason: null } });
    for (const id of ["view.review", "review.feedback", "review.return"]) {
      expect(commandAvailable(commandById(id)!, ready), id).toBe(true);
    }
    const busy = state({ reviewWorkbench: { available: true, feedbackReason: "先写一条意见，再送回原任务", returnReason: "正在准备意见交接，请稍候。" } });
    expect(commandAvailable(commandById("view.review")!, busy)).toBe(true);
    expect(commandReason(commandById("review.feedback")!, busy)).toBe("先写一条意见，再送回原任务");
    expect(commandReason(commandById("review.return")!, busy)).toBe("正在准备意见交接，请稍候。");
  });

  it("文件视图的上下文件切换读文件视图自己的导航状态", () => {
    const nav = { prevReason: null, nextReason: "已经是最后一个文件" };
    const prev = commandById("file.prev")!;
    const next = commandById("file.next")!;
    expect(commandAvailable(prev, state({ workspaceView: "files", fileNav: { prevReason: null, nextReason: "已经是最后一个文件" } }))).toBe(true);
    expect(commandAvailable(next, state({ workspaceView: "files", fileNav: nav }))).toBe(false);
    expect(commandReason(next, state({ workspaceView: "files", fileNav: nav }))).toBe("已经是最后一个文件");
    expect(commandAvailable(prev, state({ workspaceView: "files", fileNav: null }))).toBe(false);
  });
});
/** 同一路径同时在索引与工作区里有改动：两侧都真实存在。 */
function bothSides(): FileChange {
  return { path: "src/a.ts", originalPath: null, staged: "modified", unstaged: "modified", untracked: false, unmerged: false };
}

describe("整文件命令的侧别", () => {
  it("同一路径两侧都有改动时，命令侧别跟随用户选中的那一侧", () => {
    const file = bothSides();
    // 选中已暂存行：只提供取消暂存，不能因为工作区也有改动就反过来提供暂存。
    expect(fileStageSide(file, "staged")).toBe("staged");
    expect(fileStageSide(file, "unstaged")).toBe("unstaged");
    // 没有明确选择时退回默认方向：先工作区、再索引。
    expect(fileStageSide(file)).toBe("unstaged");
    expect(fileStageSide(file, null)).toBe("unstaged");
  });

  it("选中一侧已经没有改动时退回另一侧，两侧都没有就是 none", () => {
    const stageOnly: FileChange = { ...bothSides(), unstaged: "none" };
    expect(fileStageSide(stageOnly, "staged")).toBe("staged");
    expect(fileStageSide(stageOnly, "unstaged")).toBe("staged");
    expect(fileStageSide({ ...bothSides(), staged: "none" }, "staged")).toBe("unstaged");
    expect(fileStageSide({ ...bothSides(), staged: "none", unstaged: "none" })).toBe("none");
    // 冲突文件没有可写的单侧。
    expect(fileStageSide({ ...bothSides(), unmerged: true })).toBe("none");
  });

  it("命令可用性随选中侧别成对切换：选中已暂存就能取消暂存", () => {
    const staged = state({ fileStage: { path: "src/a.ts", side: "staged", reason: null } });
    const unstaged = state({ fileStage: { path: "src/a.ts", side: "unstaged", reason: null } });
    expect(commandAvailable(commandById("unstage.file")!, staged)).toBe(true);
    expect(commandAvailable(commandById("stage.file")!, staged)).toBe(false);
    expect(commandAvailable(commandById("stage.file")!, unstaged)).toBe(true);
    expect(commandAvailable(commandById("unstage.file")!, unstaged)).toBe(false);
    expect(commandReason(commandById("unstage.file")!, unstaged)).toBe("当前文件没有已暂存的改动");
  });

  it("同一路径双侧都有改动时，禁用原因指向选中的那一侧", () => {
    const stagedDouble = state({ fileStage: { path: "src/a.ts", side: "staged", reason: null, otherSide: true } });
    const unstagedDouble = state({ fileStage: { path: "src/a.ts", side: "unstaged", reason: null, otherSide: true } });
    expect(commandAvailable(commandById("stage.file")!, stagedDouble)).toBe(false);
    expect(commandReason(commandById("stage.file")!, stagedDouble)).toBe("选中的是已暂存侧，要暂存请先选未暂存侧");
    expect(commandAvailable(commandById("unstage.file")!, unstagedDouble)).toBe(false);
    expect(commandReason(commandById("unstage.file")!, unstagedDouble)).toBe("选中的是未暂存侧，要取消暂存请先选已暂存侧");
    // 另一侧没有改动时仍说「没有改动」，不会把用户指向一个空的另一侧。
    const stagedOnly = state({ fileStage: { path: "src/a.ts", side: "staged", reason: null, otherSide: false } });
    expect(commandReason(commandById("stage.file")!, stagedOnly)).toBe("当前文件没有可暂存的真实改动");
  });
});

describe("终端命令与键盘隔离", () => {
  it("终端是状态栏与命令面板共用的同一条命令，没有仓库时不可用并说明原因", () => {
    const terminal = commandById("terminal.toggle")!;
    expect(terminal).toBeTruthy();
    expect(terminal.group).toBe("界面");
    expect(commandAvailable(terminal, state())).toBe(true);
    expect(commandAvailable(terminal, state({ hasRepo: false }))).toBe(false);
    expect(commandReason(terminal, state({ hasRepo: false }))).toBe("先打开一个仓库");
    expect(paletteItems(state({ hasRepo: false })).find((item) => item.id === "terminal.toggle")).toMatchObject({
      enabled: false,
      reason: "先打开一个仓库",
    });
    expect(paletteItems(state()).find((item) => item.id === "terminal.toggle")?.enabled).toBe(true);
  });

  it("xterm 的输入区被当作文本输入：字符、方向键、Ctrl+C 与输入法不会翻成背景快捷键", () => {
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const helper = document.createElement("textarea");
    helper.className = "xterm-helper-textarea";
    terminal.appendChild(helper);
    document.body.appendChild(terminal);
    try {
      expect(isTextEntry(helper)).toBe(true);
      // IME 组合期间事件目标可能是终端容器本身。
      expect(isTextEntry(terminal)).toBe(true);
      expect(isTextEntry(document.body)).toBe(false);
    } finally {
      terminal.remove();
    }
  });
});

describe("文件导航命令", () => {
  it("路径打开、全文搜索、在文件树中显示与新快捷键都登记在注册表里", () => {
    const ids = COMMANDS.filter((command) => command.group === "视图").map((command) => command.id);
    expect(ids).toEqual([
      "view.changes",
      "view.history",
      "view.files",
      "view.review",
      "view.tags",
      "review.feedback",
      "review.return",
      "file.prev",
      "file.next",
      "review.prev",
      "review.next",
      "review.toggle",
      "diff.hunk.prev",
      "diff.hunk.next",
      "diff.layout.unified",
      "diff.layout.split",
      "diff.wrap",
      "diff.pickLines",
      "diff.edit",
      "diff.readDocument",
      "view.find",
      "files.quickOpen",
      "files.search",
      "file.reveal",
      "file.blame",
      "file.back",
      "file.forward",
      "history.jumpHead",
    ]);
    expect(commandById("files.quickOpen")!.shortcut).toBe(`${MODIFIER_LABEL} P`);
    expect(shortcutCommand({ key: "b", code: "KeyB", altKey: true })).toBe("file.blame");
    expect(shortcutCommand({ key: "∫", code: "KeyB", altKey: true }), "macOS ⌥B 产生组合字符时按物理键识别").toBe("file.blame");
    expect(commandById("file.back")!.shortcut).toBe(`${MODIFIER_LABEL} ⇧ ←`);
    expect(commandById("file.forward")!.shortcut).toBe(`${MODIFIER_LABEL} ⇧ →`);
    expect(shortcutCommand({ key: "h", code: "KeyH", altKey: true })).toBe("history.jumpHead");
  });

  it("差异更多菜单的操作按当前差异上报的状态给出可用性与原因", () => {
    const tools = { unified: { reason: null, on: true }, split: { reason: null, on: false }, wrap: { reason: null }, pick: { reason: "二进制文件不能按行暂存" } };
    const current = state({ diffTools: tools });
    const check = (id: string, value = current) => {
      const command = commandById(id)!;
      return commandAvailable(command, value) ? "" : commandReason(command, value);
    };
    expect(check("diff.layout.unified")).toBe("已经是统一视图");
    expect(check("diff.layout.split")).toBe("");
    expect(check("diff.wrap")).toBe("");
    expect(check("diff.pickLines")).toBe("二进制文件不能按行暂存");
    expect(check("diff.edit")).toBe("当前差异没有可编辑的工作区文件");
    expect(check("diff.readDocument")).toBe("当前差异不是可阅读的文档");
    expect(check("diff.wrap", state({ diffTools: null }))).toBe("当前没有可换行的文本差异");
    expect(check("diff.wrap", state({ hasRepo: false, diffTools: tools }))).toBe("先打开一个仓库");
  });

  it("history.jumpHead 在有提交时可用，无仓库与空仓库（unborn HEAD）置灰并说明原因", () => {
    const jumpHead = commandById("history.jumpHead")!;
    expect(jumpHead.title).toBe("定位到 HEAD");
    expect(commandAvailable(jumpHead, state())).toBe(true);
    expect(commandAvailable(jumpHead, state({ unbornHead: false }))).toBe(true);
    expect(commandAvailable(jumpHead, state({ unbornHead: true }))).toBe(false);
    expect(commandReason(jumpHead, state({ unbornHead: true }))).toBe("当前仓库还没有提交");
    expect(commandAvailable(jumpHead, state({ hasRepo: false }))).toBe(false);
    expect(commandReason(jumpHead, state({ hasRepo: false }))).toBe("先打开一个仓库");
  });

  it("没有选中文件时「在文件树中显示」给出原因，有选中时可执行", () => {
    const reveal = commandById("file.reveal")!;
    expect(commandAvailable(reveal, state({ currentFilePath: null }))).toBe(false);
    expect(commandReason(reveal, state({ currentFilePath: null }))).toBe("先在改动里选择一个文件");
    expect(commandReason(reveal, state({ hasRepo: false }))).toBe("先打开一个仓库");
    expect(commandAvailable(reveal, state({ currentFilePath: "src/App.svelte" }))).toBe(true);
  });

  it("推荐项只指向注册命令，按仓库、冲突和视图切换，沿用禁用规则", () => {
    expect(suggestedCommands(state({ hasRepo: false }))[0]).toBe("repo.add");
    expect(suggestedCommands(state({ hasConflicts: true, stagedCount: 4 }))[0]).toBe("task.merge");
    expect(suggestedCommands(state({ workspaceView: "history" }))[0]).toBe("history.jumpHead");
    expect(suggestedCommands(state({ workspaceView: "files" }))[0]).toBe("files.quickOpen");
    const locked = state({ writing: true, writeLocked: true, currentFilePath: "x", filesViewEnabled: false });
    const actions = suggestedCommands(locked);
    expect(actions.every((id) => commandById(id))).toBe(true);
    expect(commandAvailable(commandById("file.reveal")!, locked)).toBe(false);
    expect(commandAvailable(commandById("sync.push")!, locked)).toBe(false);
  });

  it("后退/前进跨视图共用浏览历史，到头时原因来自同一份状态", () => {
    const back = commandById("file.back")!;
    const forward = commandById("file.forward")!;
    expect(commandAvailable(back, state())).toBe(false);
    expect(commandReason(back, state())).toBe("当前视图没有浏览记录");

    const atStart = state({ workspaceView: "files", fileHistory: { backReason: "已经是本次会话的第一个文件", forwardReason: null } });
    expect(commandAvailable(back, atStart)).toBe(false);
    expect(commandReason(back, atStart)).toBe("已经是本次会话的第一个文件");
    expect(commandAvailable(forward, atStart)).toBe(true);

    const atEnd = state({ workspaceView: "files", fileHistory: { backReason: null, forwardReason: "已经是最新打开的文件" } });
    expect(commandAvailable(forward, atEnd)).toBe(false);
    expect(commandReason(forward, atEnd)).toBe("已经是最新打开的文件");
  });

  it("拉取、推送与切换分支有 ⌘⇧ 组合键，提示与键位一致且不占用既有组合", () => {
    // Shift 按下后字母键的 key 会变成大写：映射必须大小写不敏感。
    expect(shortcutCommand({ key: "L", ctrlKey: true, shiftKey: true })).toBe("sync.pull");
    expect(shortcutCommand({ key: "u", metaKey: true, shiftKey: true })).toBe("sync.push");
    expect(shortcutCommand({ key: "B", code: "KeyB", ctrlKey: true, shiftKey: true })).toBe("branch.switch");
    // 不带 Shift 仍是原来的命令：⌘B 开关左栏，Alt+B 逐行追溯。
    expect(shortcutCommand({ key: "b", ctrlKey: true })).toBe("rail.toggle");
    expect(shortcutCommand({ key: "b", code: "KeyB", altKey: true })).toBe("file.blame");
    // Alt+Shift 与 ⌘/Ctrl+Alt 仍然不匹配这三个命令。
    expect(shortcutCommand({ key: "b", altKey: true, shiftKey: true })).toBeNull();
    expect(shortcutCommand({ key: "l", ctrlKey: true, altKey: true, shiftKey: true })).toBeNull();
    // 未登记的 ⌘⇧ 组合仍然不匹配（⌘⇧K 不是 ⌘K）。
    expect(shortcutCommand({ key: "k", metaKey: true, shiftKey: true })).toBeNull();

    expect(commandById("sync.pull")!.shortcut).toBe(`${MODIFIER_LABEL} ⇧ L`);
    expect(commandById("sync.push")!.shortcut).toBe(`${MODIFIER_LABEL} ⇧ U`);
    expect(commandById("branch.switch")!.shortcut).toBe(`${MODIFIER_LABEL} ⇧ B`);
  });

  it("新快捷键不覆盖原有的文件、改动块与聚焦搜索组合", () => {
    expect(shortcutCommand({ key: "p", ctrlKey: true })).toBe("files.quickOpen");
    expect(shortcutCommand({ key: "ArrowLeft", ctrlKey: true, shiftKey: true })).toBe("file.back");
    expect(shortcutCommand({ key: "ArrowRight", metaKey: true, shiftKey: true })).toBe("file.forward");
    // 原有组合原样保留。
    expect(shortcutCommand({ key: "ArrowLeft", altKey: true })).toBe("file.prev");
    expect(shortcutCommand({ key: "ArrowUp", altKey: true })).toBe("diff.hunk.prev");
    expect(shortcutCommand({ key: "f", ctrlKey: true })).toBe("view.find");
    // 未登记的 ⌘⇧ 组合仍不匹配。
    expect(shortcutCommand({ key: "k", metaKey: true, shiftKey: true })).toBeNull();
    // 未审阅队列占用 Alt+Shift+←/→ 与 Alt+M；⌘/Ctrl+Alt 组合仍然不匹配。
    expect(shortcutCommand({ key: "ArrowLeft", altKey: true, shiftKey: true })).toBe("review.prev");
    expect(shortcutCommand({ key: "ArrowRight", altKey: true, shiftKey: true })).toBe("review.next");
    expect(shortcutCommand({ key: "m", altKey: true })).toBe("review.toggle");
    expect(shortcutCommand({ key: "ArrowRight", altKey: true, ctrlKey: true })).toBeNull();
    // macOS 的 ⌥ 是字符修饰键：⌥+M 的 key 是「µ」，物理键 code 仍是 KeyM。
    // 只按 key 匹配会让标记快捷键在 Mac 上静默失效，所以 code 是兜底。
    expect(shortcutCommand({ key: "µ", code: "KeyM", altKey: true })).toBe("review.toggle");
    expect(shortcutCommand({ key: "m", code: "KeyM", altKey: true })).toBe("review.toggle");
    // 兜底只认字母键：数字与方向键仍按原来的键名走，不凭空造出命令。
    expect(shortcutCommand({ key: "µ", code: "Digit1", altKey: true })).toBeNull();
    expect(shortcutCommand({ key: "µ", code: "KeyM", altKey: true, ctrlKey: true })).toBeNull();
    expect(shortcutCommand({ key: "ArrowLeft", code: "ArrowLeft", altKey: true })).toBe("file.prev");
  });

  it("未审阅队列的三个命令读同一份状态，原因与队尾语义一致，且只在审查视图可用", () => {
    const queue = {
      prevReason: "已经是第一个未看文件",
      nextReason: "没有更多未看文件",
      toggleReason: null,
      reviewed: false,
      remaining: 2,
      total: 4,
    };
    const at = state({ workspaceView: "task", review: queue });
    expect(commandAvailable(commandById("review.prev")!, at)).toBe(false);
    expect(commandReason(commandById("review.prev")!, at)).toBe("已经是第一个未看文件");
    expect(commandAvailable(commandById("review.next")!, at)).toBe(false);
    expect(commandReason(commandById("review.next")!, at)).toBe("没有更多未看文件");
    expect(commandAvailable(commandById("review.toggle")!, at)).toBe(true);
    expect(commandById("review.hide")).toBeUndefined();
    // 改动视图没有审阅队列：即使状态里残留队列，三个命令也不可用。
    const inChanges = state({ workspaceView: "changes", review: queue });
    for (const id of ["review.prev", "review.next", "review.toggle"]) {
      expect(commandAvailable(commandById(id)!, inChanges)).toBe(false);
      expect(commandReason(commandById(id)!, inChanges)).toBe("只在审查视图里可用");
    }
    // 没有选中文件时标记就地说明原因。
    const noFile = state({ workspaceView: "task", review: { ...queue, toggleReason: "先选择一个文件" } });
    expect(commandAvailable(commandById("review.toggle")!, noFile)).toBe(false);
    expect(commandReason(commandById("review.toggle")!, noFile)).toBe("先选择一个文件");
    // 没有审阅范围（例如没有打开仓库）时四个命令都不可用。
    expect(commandAvailable(commandById("review.next")!, state({ review: null }))).toBe(false);
    expect(commandReason(commandById("review.next")!, state({ review: null }))).toBe("只在审查视图里可用");
    expect(commandReason(commandById("review.next")!, state({ review: null, hasRepo: false }))).toBe("先打开一个仓库");

    // 整文件暂存只在真实状态有可写一侧时可用。
    expect(commandAvailable(commandById("stage.file")!, state({ fileStage: { path: "a.ts", side: "unstaged", reason: null } }))).toBe(true);
    expect(commandAvailable(commandById("stage.file")!, state({ fileStage: { path: "a.ts", side: "staged", reason: null } }))).toBe(false);
    expect(commandReason(commandById("stage.file")!, state({ fileStage: { path: "a.ts", side: "staged", reason: null } }))).toBe(
      "当前文件没有可暂存的真实改动",
    );
    expect(commandReason(commandById("unstage.file")!, state({ fileStage: { path: null, side: "none", reason: null } }))).toBe(
      "先选择一个文件",
    );
  });

  it("branch.previous 与 dialog.shortcuts 在注册表与快捷键层同源生效", () => {
    const prev = commandById("branch.previous")!;
    expect(prev.group).toBe("任务");
    expect(commandAvailable(prev, state({ hasRepo: false }))).toBe(false);
    expect(commandReason(prev, state({ hasRepo: false }))).toBe("先打开一个仓库");
    expect(commandAvailable(prev, state({ previousBranch: null }))).toBe(false);
    expect(commandReason(prev, state({ previousBranch: null }))).toBe("还没有可切回的上一分支");
    expect(commandAvailable(prev, state({ previousBranch: "feat/a", writeLocked: true, writing: true }))).toBe(false);
    expect(commandReason(prev, state({ previousBranch: "feat/a", writeLocked: true, writing: true }))).toBe("正在写入，稍后再试");
    expect(commandAvailable(prev, state({ previousBranch: "feat/a" }))).toBe(true);

    const help = commandById("dialog.shortcuts")!;
    expect(help.group).toBe("界面");
    expect(help.shortcut).toBe(`${MODIFIER_LABEL} /`);
    expect(commandAvailable(help, state({ hasRepo: false }))).toBe(true);

    expect(shortcutCommand({ key: "/", ctrlKey: true })).toBe("dialog.shortcuts");
    expect(shortcutCommand({ key: "/", metaKey: true })).toBe("dialog.shortcuts");
    expect(shortcutCommand({ key: "?", shiftKey: true })).toBe("dialog.shortcuts");
    expect(shortcutCommand({ key: "?", ctrlKey: true, shiftKey: true })).toBeNull();
  });

  it("task.compare 已注册到任务组，有仓库时可用并在命令面板可检索", () => {
    const compare = commandById("task.compare")!;
    expect(compare).toBeTruthy();
    expect(compare.group).toBe("任务");
    expect(compare.title).toBe("对比分支或标签…");
    expect(commandAvailable(compare, state({ hasRepo: true }))).toBe(true);
    expect(commandAvailable(compare, state({ hasRepo: false }))).toBe(false);
    expect(commandReason(compare, state({ hasRepo: false }))).toBe("先打开一个仓库");

    const item = paletteItems(state()).find((entry) => entry.id === "task.compare");
    expect(item).toMatchObject({
      group: "任务",
      title: "对比分支或标签…",
      enabled: true,
    });
    expect(item?.keywords).toContain("compare");
    expect(item?.keywords).toContain("对比");
  });

  it("task.reflog 操作记录已注册到任务组，命令面板可用 reflog/撤销/恢复检索", () => {
    const reflog = commandById("task.reflog")!;
    expect(reflog).toBeTruthy();
    expect(reflog.group).toBe("任务");
    expect(reflog.title).toBe("操作记录…");
    expect(reflog.hint).toContain("不会推送");
    expect(commandAvailable(reflog, state())).toBe(true);
    expect(commandAvailable(reflog, state({ hasRepo: false }))).toBe(false);
    expect(commandReason(reflog, state({ hasRepo: false }))).toBe("先打开一个仓库");
    const item = paletteItems(state()).find((entry) => entry.id === "task.reflog");
    expect(item).toMatchObject({ group: "任务", title: "操作记录…", enabled: true });
    expect(item?.keywords).toContain("reflog");
    expect(item?.keywords).toContain("恢复");
  });

  it("未合并的索引阻止提交和提交并推送，即使草稿完整且允许空提交", () => {
    for (const id of ["commit.local", "commit.push"]) {
      const cmd = commandById(id)!;
      const unresolved = state({ hasConflicts: true, stagedCount: 2, draft: "fix: a", allowEmptyCommit: true });
      expect(commandAvailable(cmd, unresolved)).toBe(false);
      expect(commandReason(cmd, unresolved)).toContain("先解决文件冲突");
      expect(commandAvailable(cmd, { ...unresolved, hasConflicts: false })).toBe(true);
    }
  });

  it("支持 --allow-empty 下的提交可用性判定与原因区分", () => {
    const local = commandById("commit.local")!;
    const push = commandById("commit.push")!;
    // 默认关闭 --allow-empty：暂存区为空时禁止提交。
    const emptyStaged = state({ stagedCount: 0, draft: "chore: trigger CI" });
    expect(commandAvailable(local, emptyStaged)).toBe(false);
    expect(commandAvailable(push, emptyStaged)).toBe(false);
    expect(commandReason(local, emptyStaged)).toBe("先暂存要提交的文件");

    // 开启 --allow-empty 且有提交说明：允许提交。
    const allowEmpty = state({ stagedCount: 0, draft: "chore: trigger CI", allowEmptyCommit: true });
    expect(commandAvailable(local, allowEmpty)).toBe(true);
    expect(commandAvailable(push, allowEmpty)).toBe(true);

    // 开启 --allow-empty 但草稿为空：提示填写说明而不是提示暂存。
    const emptyDraft = state({ stagedCount: 0, draft: "   ", allowEmptyCommit: true });
    expect(commandAvailable(local, emptyDraft)).toBe(false);
    expect(commandReason(local, emptyDraft)).toBe("填写提交说明后即可提交");
  });

  it("注册重置、补丁、Git 配置、外部工具、本地审阅与活动日志命令并保持分组连续", () => {
    // 分组连续性约束：同一 group 只能在 COMMANDS 中连续出现一次。
    const seenGroups = new Set<string>();
    let prevGroup = "";
    for (const command of COMMANDS) {
      if (command.group !== prevGroup) {
        expect(seenGroups.has(command.group), `分组 ${command.group} 交错出现`).toBe(false);
        seenGroups.add(command.group);
        prevGroup = command.group;
      }
    }

    // 任务组新增命令。
    expect(commandAvailable(commandById("task.reset")!, state())).toBe(true);
    expect(commandAvailable(commandById("task.reset")!, state({ writeLocked: true, writing: true }))).toBe(false);
    expect(commandAvailable(commandById("task.patch")!, state())).toBe(true);
    expect(commandAvailable(commandById("task.patch")!, state({ hasRepo: false }))).toBe(false);
    expect(commandAvailable(commandById("task.localReview")!, state())).toBe(true);
    expect(commandAvailable(commandById("task.localReview")!, state({ hasRepo: false }))).toBe(false);
    // Git 配置与外部工具配置在未打开仓库时仍可访问（全局配置 / 本机工具探测）。
    expect(commandAvailable(commandById("task.gitConfig")!, state({ hasRepo: false }))).toBe(true);
    expect(commandAvailable(commandById("task.externalTools")!, state({ hasRepo: false }))).toBe(true);

    // 外部工具启动命令对 SSH 远端仓库禁用并说明仅支持本地仓库。
    for (const id of ["external.openEditor", "external.openTerminal"]) {
      const cmd = commandById(id)!;
      expect(commandAvailable(cmd, state({ hasRepo: true, isRemoteRepo: false })), id).toBe(true);
      expect(commandAvailable(cmd, state({ hasRepo: true, isRemoteRepo: true })), id).toBe(false);
      expect(commandReason(cmd, state({ hasRepo: true, isRemoteRepo: true })), id).toContain("本地仓库");
      expect(commandAvailable(cmd, state({ hasRepo: false })), id).toBe(false);
      expect(commandReason(cmd, state({ hasRepo: false })), id).toBe("先打开一个仓库");
    }

    // 活动日志命令。
    const log = commandById("activityLog.toggle")!;
    expect(log.group).toBe("界面");
    expect(commandAvailable(log, state())).toBe(true);
    expect(commandAvailable(log, state({ hasRepo: false }))).toBe(false);
    const items = paletteItems(state());
    expect(items.find((entry) => entry.id === "task.reset")?.keywords).toContain("reset");
    expect(items.find((entry) => entry.id === "task.patch")?.keywords).toContain("patch");
    expect(items.find((entry) => entry.id === "task.gitConfig")?.keywords).toContain("config");
    expect(items.find((entry) => entry.id === "task.externalTools")?.keywords).toContain("external");
    expect(items.find((entry) => entry.id === "task.localReview")?.keywords).toContain("本地审阅");
    expect(items.find((entry) => entry.id === "activityLog.toggle")?.keywords).toContain("活动日志");
  });

  it("注册 R3/R4/R5/R7 新任务命令（二分排查、清理未跟踪、撤销上一步、快捷键设置）并同步自定义快捷键", () => {
    try {
      // 溢出菜单精简为工作区维护项（移除与顶栏/主界面重复的同步与提交范围项）
      expect(OVERFLOW_COMMAND_IDS).toEqual(["task.discardBackups", "task.ignoreRules", "task.clean", "task.publish", "dialog.dependencies"]);
      expect(OVERFLOW_COMMAND_ICONS["task.discardBackups"]).toBe("rotate-ccw");
      expect(OVERFLOW_COMMAND_ICONS["task.ignoreRules"]).toBe("eye");
      expect(OVERFLOW_COMMAND_ICONS["task.clean"]).toBe("eraser");
      expect(commandById("task.bisect")!.title).toBe("二分排查…");

      // 任务组新命令可用性与禁用原因
      for (const id of ["task.bisect", "task.clean", "task.quickUndo"]) {
        const cmd = commandById(id)!;
        expect(cmd, id).toBeTruthy();
        expect(cmd.group, id).toBe("任务");
        expect(commandAvailable(cmd, state()), id).toBe(true);
        expect(commandAvailable(cmd, state({ hasRepo: false })), id).toBe(false);
        expect(commandReason(cmd, state({ hasRepo: false })), id).toBe("先打开一个仓库");
        expect(commandAvailable(cmd, state({ writeLocked: true, writing: true })), id).toBe(false);
        expect(commandReason(cmd, state({ writeLocked: true, writing: true })), id).toBe("正在写入，稍后再试");
      }

      const shortcutsCmd = commandById("task.shortcuts")!;
      expect(shortcutsCmd.group).toBe("任务");
      expect(commandAvailable(shortcutsCmd, state({ hasRepo: false }))).toBe(true);

      // 命令面板检索别名完备
      const items = paletteItems(state());
      expect(items.find((entry) => entry.id === "task.bisect")?.keywords).toContain("bisect");
      expect(items.find((entry) => entry.id === "task.clean")?.keywords).toContain("clean");
      expect(items.find((entry) => entry.id === "task.quickUndo")?.keywords).toContain("undo");
      expect(items.find((entry) => entry.id === "task.shortcuts")?.keywords).toContain("shortcuts");

      // commands.ts 与 shortcuts.ts 共享同一生效快捷键映射
      expect(setShortcutBinding("task.clean", "Mod+Shift+X").ok).toBe(true);
      expect(commandById("task.clean")!.shortcut).toBe(`${MODIFIER_LABEL} ⇧ X`);
      expect(paletteItems(state()).find((entry) => entry.id === "task.clean")?.shortcut).toBe(`${MODIFIER_LABEL} ⇧ X`);
      expect(shortcutCommand({ key: "X", ctrlKey: true, shiftKey: true })).toBe("task.clean");
    } finally {
      resetAllShortcutBindings();
    }
  });
});

afterEach(() => {
  resetAllShortcutBindings();
});
