// @vitest-environment node
/**
 * 审阅进度（R2）：会话内按 canonical worktree 与范围隔离的 path -> token 记录。
 *
 * 这里盯纯状态语义：部分暂存的路径只算一个文件、标记与撤销、只重验已标记路径、
 * 其他文件不受影响、其他 worktree 与范围互不覆盖；改动范围（旧版 `changes` 记录）已不存在，
 * 读取远程旧状态时被忽略。界面入口在 app-shell 与 task-review 的用例里验证。
 */
import { beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import {
  applyReviewReverificationIn,
  beginReviewProgress,
  forgetReviewScopeIn,
  hydrateStoredReviewProgress,
  isLocalReviewScope,
  isReviewedIn,
  localReviewScope,
  markReviewedIn,
  onStoredReviewProgressChanged,
  pruneReviewProgressIn,
  resetReviewProgress,
  reviewTokens,
  taskReviewScope,
  unmarkReviewedIn,
  type ReviewTarget,
} from "../src/lib/review-progress.svelte";

const BASE_A = "a".repeat(40);
const BASE_B = "b".repeat(40);

const task = (worktree: string, baseline: string): ReviewTarget => ({
  worktree,
  scope: taskReviewScope(baseline),
});

/** 大多数用例只需要一个任务范围：固定起点 A。 */
const changes = (worktree: string): ReviewTarget => task(worktree, BASE_A);

beforeEach(() => {
  resetReviewProgress();
});

it("审阅进度：变化后取消已看，按工作树与起点隔离", async () => {
  await runSteps([
    ["token 相同保留，变化或无法确认的取消，其他标记不受影响", () => {
      const target = changes("C:/work/demo");
      beginReviewProgress("C:/work/demo");
      markReviewedIn(target, "src/app.ts", "token-a");
      markReviewedIn(target, "README.md", "token-b");
      markReviewedIn(target, "docs/gone.md", "token-c");

      const invalidations = applyReviewReverificationIn(target, [
        { path: "src/app.ts", token: "token-a" },
        { path: "README.md", token: "token-b2", reason: "内容已变化" },
        { path: "docs/gone.md", token: null, reason: "文件已删除" },
      ]);

      expect(isReviewedIn(target, "src/app.ts")).toBe(true);
      expect(isReviewedIn(target, "README.md")).toBe(false);
      expect(isReviewedIn(target, "docs/gone.md")).toBe(false);
      expect(invalidations.map((item) => item.path)).toEqual(["README.md", "docs/gone.md"]);
      expect(invalidations[0].reason).toBe("内容已变化");
    }],
    ["只处理已标记路径：未标记路径的结果不会凭空创建标记", () => {
      const target = changes("C:/work/demo");
      beginReviewProgress("C:/work/demo");
      applyReviewReverificationIn(target, [{ path: "src/other.ts", token: "token-x" }]);
      expect(isReviewedIn(target, "src/other.ts")).toBe(false);
      expect(Object.keys(reviewTokens(target))).toEqual([]);
    }],
    ["改动集合里消失的路径被清理，返回被移除的路径", () => {
      const target = changes("C:/work/demo");
      beginReviewProgress("C:/work/demo");
      markReviewedIn(target, "src/app.ts", "token-a");
      markReviewedIn(target, "docs/gone.md", "token-c");
      expect(pruneReviewProgressIn(target, ["src/app.ts", "README.md"])).toEqual(["docs/gone.md"]);
      expect(isReviewedIn(target, "src/app.ts")).toBe(true);
    }],
    ["切换 worktree 保留其他 worktree 的记录，同一个 worktree 的重新打开也不清空", () => {
      beginReviewProgress("C:/work/demo");
      markReviewedIn(changes("C:/work/demo"), "src/app.ts", "token-a");

      expect(beginReviewProgress("C:/Work/Demo/")).toBe(false);
      expect(isReviewedIn(changes("C:/work/demo"), "src/app.ts")).toBe(true);

      expect(beginReviewProgress("C:/work/other")).toBe(true);
      // 别的 worktree 的进度还在：重新进入只显示对应范围，不销毁记录。
      expect(isReviewedIn(changes("C:/work/demo"), "src/app.ts")).toBe(true);
      expect(isReviewedIn(changes("C:/work/other"), "src/app.ts")).toBe(false);
    }],
    ["同一 worktree 的不同起点各自独立，不共享标记", () => {
      beginReviewProgress("C:/work/demo");
      markReviewedIn(task("C:/work/demo", BASE_A), "src/app.ts", "task-a-token");

      expect(isReviewedIn(task("C:/work/demo", BASE_A), "src/app.ts")).toBe(true);
      expect(isReviewedIn(task("C:/work/demo", BASE_B), "src/app.ts")).toBe(false);

      markReviewedIn(task("C:/work/demo", BASE_B), "src/app.ts", "task-b-token");
      unmarkReviewedIn(task("C:/work/demo", BASE_B), "src/app.ts");
      // 撤销一个起点的标记不会动另一个起点的记录。
      expect(isReviewedIn(task("C:/work/demo", BASE_A), "src/app.ts")).toBe(true);
    }],
    ["恢复 SSH 进度时不重复保存，复验后只保存对应工作树的新快照", () => {
      const remote = "ssh://host-a/srv/repo";
      const other = "ssh://host-b/srv/repo";
      const scope = taskReviewScope(BASE_A);
      const listener = vi.fn();
      const unsubscribe = onStoredReviewProgressChanged(listener);
      try {
        hydrateStoredReviewProgress(remote, { [scope]: { "src/app.ts": "old" } });
        hydrateStoredReviewProgress(other, { [scope]: { "src/app.ts": "other" } });
        expect(isReviewedIn(task(remote, BASE_A), "src/app.ts")).toBe(true);
        expect(listener).not.toHaveBeenCalled();

        applyReviewReverificationIn(task(remote, BASE_A), [{ path: "src/app.ts", token: "new" }]);
        expect(listener).toHaveBeenCalledExactlyOnceWith(remote, { [scope]: {} });
        expect(isReviewedIn(task(remote, BASE_A), "src/app.ts")).toBe(false);
        expect(isReviewedIn(task(other, BASE_A), "src/app.ts")).toBe(true);
      } finally {
        unsubscribe();
      }
    }],
    ["R11 local: 本地独立审阅进度仅驻留内存，绝不触发持久化监听、不被远端水合冲掉，且与 task: 范围隔离", () => {
      const repo = "ssh://host-a/srv/repo";
      const taskTarget = task(repo, BASE_A);
      const localTarget: ReviewTarget = { worktree: repo, scope: localReviewScope("local:worktree-1") };
      expect(isLocalReviewScope(localTarget.scope)).toBe(true);
      expect(isLocalReviewScope(taskTarget.scope)).toBe(false);

      const listener = vi.fn();
      const unsubscribe = onStoredReviewProgressChanged(listener);
      try {
        beginReviewProgress(repo);
        markReviewedIn(localTarget, "src/app.ts", "local-snap-1");
        expect(isReviewedIn(localTarget, "src/app.ts")).toBe(true);
        expect(isReviewedIn(taskTarget, "src/app.ts")).toBe(false);
        // local: 写入不触发持久化回调。
        expect(listener).not.toHaveBeenCalled();

        // 水合远端 Cliora 进度时忽略传入的 local: 假数据，同时保留内存中已有的 local: 进度。
        hydrateStoredReviewProgress(repo, {
          [taskTarget.scope]: { "README.md": "task-token" },
          "local:forged": { "hack.ts": "forged" },
        });
        expect(isReviewedIn(localTarget, "src/app.ts")).toBe(true);
        expect(isReviewedIn({ worktree: repo, scope: "local:forged" }, "hack.ts")).toBe(false);
        expect(isReviewedIn(taskTarget, "README.md")).toBe(true);

        // 持久化 task: 进度时不会把 local: 混入回传。
        markReviewedIn(taskTarget, "src/app.ts", "task-token-2");
        expect(listener).toHaveBeenCalledExactlyOnceWith(repo, {
          [taskTarget.scope]: { "README.md": "task-token", "src/app.ts": "task-token-2" },
        });

        // 关闭本地独立审阅清理 local: 范围时不影响 task: 进度，也不触发持久化写入。
        listener.mockClear();
        forgetReviewScopeIn(localTarget);
        expect(isReviewedIn(localTarget, "src/app.ts")).toBe(false);
        expect(isReviewedIn(taskTarget, "src/app.ts")).toBe(true);
        expect(listener).not.toHaveBeenCalled();
      } finally {
        unsubscribe();
      }
    }],
  ]);
}, 7 * STEP_TIMEOUT);
