import { afterEach, describe, expect, it } from "vitest";
import { commandAvailable, commandById, commandReason, paletteItems, type CommandState } from "../src/lib/commands";
import { fileStageSide } from "../src/lib/labels";
import { resetAllShortcutBindings } from "../src/lib/shortcut-bindings.svelte";
import { shortcutCommand } from "../src/lib/shortcuts";
import type { FileChange } from "../src/lib/types";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";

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
  it("命令范围跟随前台视图，隐藏内容和待核对的远端不能写入", async () => {
    await runSteps([
      ["总览、已打开标签和恢复命令根据架构、前台及写锁决定可用性", () => {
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
      }],
      ...(["terminal", "activity"] as const).map((surface): Step => [`最大化 ${surface} 后查找只针对前台，后台文件和直接写入不可用`, () => {
        const panel = state({ surface, hasRepo: true, surfaceSearchable: true });
        for (const id of ["commit.local", "stage.all", "sync.push", "file.next", "view.focus"]) {
          const command = commandById(id)!;
          expect(commandAvailable(command, panel)).toBe(false);
          expect(commandReason(command, panel)).toContain("还原");
        }
        expect(commandAvailable(commandById("view.find")!, panel)).toBe(true);
        expect(commandAvailable(commandById("view.history")!, panel)).toBe(true);
      }]),
      ["只有支持阅读的活动视图能专注，提交区暂时隐藏时不能直接提交", () => {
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
      }],
      ["总览刷新只读本机数据，预览批量操作时禁用刷新和列表搜索", () => {
        const list = state({ hasRepo: false, surface: "overview", surfaceSearchable: true });
        expect(commandAvailable(commandById("view.refresh")!, list)).toBe(true);
        expect(commandAvailable(commandById("rail.toggle")!, list)).toBe(false);
        expect(commandAvailable(commandById("terminal.toggle")!, list)).toBe(false);
        expect(paletteItems(list).find((item) => item.id === "view.refresh")?.title).toBe("刷新本机仓库");
        const preview = { ...list, refreshBlocked: "返回列表后再刷新", surfaceSearchable: false };
        expect(commandAvailable(commandById("view.find")!, preview)).toBe(false);
        expect(commandReason(commandById("view.refresh")!, preview)).toBe("返回列表后再刷新");
      }],
      ["储藏预览允许自身的导航，不能把隐藏的文件和草稿作为写入目标", () => {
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
      }],
      ["远端结果尚未核对时保留只读视图和切换仓库，暂停直接写入", () => {
        const active = state({ isRemoteRepo: true, stagedCount: 1, draft: "内容", remoteWriteBlocker: "请先核对" });
        for (const id of ["commit.local", "sync.pull", "stage.all", "branch.previous"]) {
          expect(commandReason(commandById(id)!, active)).toBe("请先核对");
        }
        expect(commandAvailable(commandById("view.history")!, active)).toBe(true);
      }],
      ["审查视图与完成动作只在有审查目标时可用，并给出禁用原因", () => {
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
      }],
      ["未审阅队列的三个命令读同一份状态，原因与队尾语义一致，且只在审查视图可用", () => {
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
      }],
    ]);
  }, 9 * STEP_TIMEOUT);
});
/** 同一路径同时在索引与工作区里有改动：两侧都真实存在。 */
function bothSides(): FileChange {
  return { path: "src/a.ts", originalPath: null, staged: "modified", unstaged: "modified", untracked: false, unmerged: false };
}

describe("整文件命令的侧别", () => {
  it("整文件命令跟随选中的一侧，提交可用性区分冲突与空提交", async () => {
    await runSteps([
      ["同一路径两侧都有改动时，命令侧别跟随用户选中的那一侧", () => {
        const file = bothSides();
        // 选中已暂存行：只提供取消暂存，不能因为工作区也有改动就反过来提供暂存。
        expect(fileStageSide(file, "staged")).toBe("staged");
        expect(fileStageSide(file, "unstaged")).toBe("unstaged");
        // 没有明确选择时退回默认方向：先工作区、再索引。
        expect(fileStageSide(file)).toBe("unstaged");
        expect(fileStageSide(file, null)).toBe("unstaged");
      }],
      ["选中一侧已经没有改动时退回另一侧，两侧都没有就是 none", () => {
        const stageOnly: FileChange = { ...bothSides(), unstaged: "none" };
        expect(fileStageSide(stageOnly, "staged")).toBe("staged");
        expect(fileStageSide(stageOnly, "unstaged")).toBe("staged");
        expect(fileStageSide({ ...bothSides(), staged: "none" }, "staged")).toBe("unstaged");
        expect(fileStageSide({ ...bothSides(), staged: "none", unstaged: "none" })).toBe("none");
        // 冲突文件没有可写的单侧。
        expect(fileStageSide({ ...bothSides(), unmerged: true })).toBe("none");
      }],
      ["命令可用性随选中侧别成对切换：选中已暂存就能取消暂存", () => {
        const staged = state({ fileStage: { path: "src/a.ts", side: "staged", reason: null } });
        const unstaged = state({ fileStage: { path: "src/a.ts", side: "unstaged", reason: null } });
        expect(commandAvailable(commandById("unstage.file")!, staged)).toBe(true);
        expect(commandAvailable(commandById("stage.file")!, staged)).toBe(false);
        expect(commandAvailable(commandById("stage.file")!, unstaged)).toBe(true);
        expect(commandAvailable(commandById("unstage.file")!, unstaged)).toBe(false);
        expect(commandReason(commandById("unstage.file")!, unstaged)).toBe("当前文件没有已暂存的改动");
      }],
      ["同一路径双侧都有改动时，禁用原因指向选中的那一侧", () => {
        const stagedDouble = state({ fileStage: { path: "src/a.ts", side: "staged", reason: null, otherSide: true } });
        const unstagedDouble = state({ fileStage: { path: "src/a.ts", side: "unstaged", reason: null, otherSide: true } });
        expect(commandAvailable(commandById("stage.file")!, stagedDouble)).toBe(false);
        expect(commandReason(commandById("stage.file")!, stagedDouble)).toBe("选中的是已暂存侧，要暂存请先选未暂存侧");
        expect(commandAvailable(commandById("unstage.file")!, unstagedDouble)).toBe(false);
        expect(commandReason(commandById("unstage.file")!, unstagedDouble)).toBe("选中的是未暂存侧，要取消暂存请先选已暂存侧");
        // 另一侧没有改动时仍说「没有改动」，不会把用户指向一个空的另一侧。
        const stagedOnly = state({ fileStage: { path: "src/a.ts", side: "staged", reason: null, otherSide: false } });
        expect(commandReason(commandById("stage.file")!, stagedOnly)).toBe("当前文件没有可暂存的真实改动");
      }],
      ["未合并的索引阻止提交和提交并推送，即使草稿完整且允许空提交", () => {
        for (const id of ["commit.local", "commit.push"]) {
          const cmd = commandById(id)!;
          const unresolved = state({ hasConflicts: true, stagedCount: 2, draft: "fix: a", allowEmptyCommit: true });
          expect(commandAvailable(cmd, unresolved)).toBe(false);
          expect(commandReason(cmd, unresolved)).toContain("先解决文件冲突");
          expect(commandAvailable(cmd, { ...unresolved, hasConflicts: false })).toBe(true);
        }
      }],
      ["支持 --allow-empty 下的提交可用性判定与原因区分", () => {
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
      }],
    ]);
  }, 6 * STEP_TIMEOUT);
});

afterEach(() => {
  resetAllShortcutBindings();
});
