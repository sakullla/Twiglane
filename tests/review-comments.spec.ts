/**
 * 任务审阅意见（R5 的准备侧）：添加、编辑、删除、预览与范围失效。
 *
 * 这里只验前端运行期状态：什么算一条意见、上限、范围变化后旧意见不再对应新行号。
 * 真实交接文件、权限、digest 与深链由 Rust 侧（src-tauri/crates/twiglane-integrations/src/cliora_feedback.rs）覆盖。
 */
import { beforeEach, expect, it } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import {
  MAX_BODY_BYTES,
  MAX_COMMENTS,
  addComment,
  adoptCommentScope,
  commentsIn,
  deleteComment,
  editComment,
  forgetComments,
  resetReviewComments,
  staleBatches,
  type CommentScope,
  type ReviewCommentAnchor,
} from "../src/lib/review-comments.svelte";

const REVIEW = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";

function scope(overrides: Partial<CommentScope> = {}): CommentScope {
  return {
    reviewId: REVIEW,
    sessionId: "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0",
    worktree: "/work/team/demo",
    baselineOid: "a".repeat(40),
    headOid: "c".repeat(40),
    rangeVersion: "range-7",
    generation: 4,
    ...overrides,
  };
}

function anchor(overrides: Partial<ReviewCommentAnchor> = {}): ReviewCommentAnchor {
  return {
    path: "src/lib/api.ts",
    hunkIndex: 0,
    kind: "add",
    oldNo: null,
    newNo: 12,
    quote: "prepareReviewFeedback: (request) => invoke(...)",
    ...overrides,
  };
}

beforeEach(() => {
  resetReviewComments();
});

it("意见批次：只改当前批次、上限、非法路径、范围与代次变化", async () => {
  await runSteps([
    ["添加、编辑、删除都只改当前范围的这一批", () => {
      const current = scope();
      const first = addComment(current, anchor(), "这里要在失败时保留上一份结果。");
      const second = addComment(current, anchor({ kind: "del", oldNo: 4, newNo: null }), "删掉这行说明。");
      expect(first.id).not.toBe(second.id);
      expect(commentsIn(current).map((comment) => comment.body)).toEqual([
        "这里要在失败时保留上一份结果。",
        "删掉这行说明。",
      ]);

      const edited = editComment(current, first.id, "失败时保留上一份结果，不要显示零改动。");
      expect(edited?.body).toBe("失败时保留上一份结果，不要显示零改动。");
      expect(commentsIn(current).find((comment) => comment.id === first.id)?.updatedAt).toBeGreaterThanOrEqual(
        first.updatedAt,
      );

      expect(deleteComment(current, second.id)).toBe(true);
      expect(commentsIn(current)).toHaveLength(1);
      expect(deleteComment(current, second.id)).toBe(false);
      expect(editComment(current, "missing", "x")).toBeNull();
    }],
    ["正文 trim 后为空、超过 16 KiB、批次超过 64 条都明确失败", () => {
      const current = scope();
      expect(() => addComment(current, anchor(), "   ")).toThrow(/不能为空/);
      expect(() => addComment(current, anchor(), "x".repeat(MAX_BODY_BYTES + 1))).toThrow(/16 KiB/);
      for (let index = 0; index < MAX_COMMENTS; index += 1) {
        addComment(current, anchor({ newNo: 100 + index }), "第 " + (index + 1) + " 条");
      }
      expect(commentsIn(current)).toHaveLength(MAX_COMMENTS);
      expect(() => addComment(current, anchor({ newNo: 999 }), "第 65 条")).toThrow(/64 条/);
    }],
    ["路径与行类型不合规的意见不会被保存", () => {
      const current = scope();
      expect(() => addComment(current, anchor({ path: "/etc/passwd" }), "绝对路径")).toThrow(/仓库相对路径/);
      expect(() => addComment(current, { ...anchor(), kind: "meta" as unknown as "add" }, "坏类型")).toThrow(/行类型/);
      expect(() => addComment(current, anchor({ oldNo: null, newNo: null }), "没有行号")).toThrow(/行号/);
    }],
    ["任务范围变化后旧意见整批失效，不映射到新行号", () => {
      const before = scope();
      addComment(before, anchor(), "旧范围内的意见");
      adoptCommentScope(before);
      // 同一范围重复读取（文件监听、刷新）不会清空正在写的意见。
      adoptCommentScope(scope());
      expect(commentsIn(before)).toHaveLength(1);

      const after = scope({ rangeVersion: "range-8", headOid: "d".repeat(40) });
      adoptCommentScope(after);
      expect(commentsIn(after)).toEqual([]);
      const stale = staleBatches(REVIEW);
      expect(stale).toHaveLength(1);
      expect(stale[0].comments.map((comment) => comment.body)).toEqual(["旧范围内的意见"]);
      expect(stale[0].reason).toMatch(/不会自动对应到新行号/);
      // 旧范围自己也不再持有意见：它们只作为失效记录存在。
      expect(commentsIn(before)).toEqual([]);
    }],
    ["内容变化但范围形状不变：读取代次前进后旧意见同样整批失效", () => {
      const before = scope();
      addComment(before, anchor(), "内容变之前的意见");
      adoptCommentScope(before);
      // 同一个范围形状（起点、HEAD、rangeVersion 都没变）重复读取：意见还在。
      adoptCommentScope(scope());
      expect(commentsIn(scope())).toHaveLength(1);

      // 已修改文件只改了内容：状态形状不变，所以 rangeVersion 不变，只有代次前进。
      const reread = scope({ generation: 5 });
      adoptCommentScope(reread);
      expect(commentsIn(reread)).toEqual([]);
      const stale = staleBatches(REVIEW);
      expect(stale).toHaveLength(1);
      expect(stale[0].comments.map((comment) => comment.body)).toEqual(["内容变之前的意见"]);
      // 说明必须讲清是「内容被重新读过」，不能含糊成范围变化。
      expect(stale[0].reason).toContain("任务范围没变");
      expect(stale[0].reason).toContain("读取代次 4 → 5");
      expect(stale[0].reason).toContain("不会自动对应到新行号");
    }],
    ["关闭来源时丢掉它的意见与失效记录", () => {
      const current = scope();
      addComment(current, anchor(), "一条意见");
      adoptCommentScope(current);
      forgetComments(REVIEW);
      expect(commentsIn(current)).toEqual([]);
      expect(staleBatches(REVIEW)).toEqual([]);
      // 同 reviewId 重新进入时是干净的，不会复活旧意见。
      adoptCommentScope(current);
      expect(commentsIn(current)).toEqual([]);
    }],
  ]);
}, 6 * STEP_TIMEOUT);
