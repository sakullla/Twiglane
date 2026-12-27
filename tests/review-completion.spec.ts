// @vitest-environment node
/**
 * 审查完成栏文案模型（R6）：主次动作、Git 结果与工作区分项、交接/返回状态、禁用原因。
 * 所有组合都不得出现「已发送给 Agent」「已执行」「修复完成」「批准」。
 */
import { expect, it } from "vitest";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";
import {
  COMPLETION_CONFIRM_NOTE,
  completionTexts,
  hiddenAlerts,
  primaryStatus,
  reviewCompletion,
  type ReviewCompletionInput,
  type ReviewGitResult,
  type ReviewHandoffState,
  type ReviewReturnState,
  type ReviewWorktreeState,
} from "../src/lib/review-completion";

const OID = "0123456789abcdef0123456789abcdef01234567";
const FORBIDDEN = ["已发送给 Agent", "已执行", "修复完成", "批准"];

function input(overrides: Partial<ReviewCompletionInput> = {}): ReviewCompletionInput {
  return {
    source: "local",
    commentCount: 0,
    draftCount: 0,
    staleCount: 0,
    handoff: { state: "idle" },
    gitResult: { kind: "none" },
    worktree: { state: "clean" },
    returnState: { state: "idle" },
    writeLocked: false,
    canFeedback: true,
    ...overrides,
  };
}

function labels(model: ReturnType<typeof reviewCompletion>): string[] {
  return model.statusItems.map((item) => item.label);
}

function expectNoForbidden(model: ReturnType<typeof reviewCompletion>) {
  const text = completionTexts(model).join("\n");
  for (const word of FORBIDDEN) expect(text).not.toContain(word);
}

const cases: [string, ReviewGitResult, ReviewWorktreeState, string, string][] = [
  ["无 Git 结果 / 工作区干净", { kind: "none" }, { state: "clean" }, "本次没有提交或合入", "工作区没有未提交的改动"],
  ["已提交 / 工作区仍有改动", { kind: "committed", oid: OID }, { state: "dirty", count: 4 }, "已提交 0123456（待复核）", "工作区还有 4 个未提交的改动"],
  ["已合入 / 工作区未知", { kind: "merged", oid: OID }, { state: "unknown" }, "已合入 0123456（待复核）", "没有读到工作区状态（按未知处理）"],
];

it("审查完成栏状态表", async () => {
  await runSteps([
    ["有意见：主动作送回 N 条意见，次动作返回 Cliora", () => {
      const model = reviewCompletion(input({ commentCount: 3 }));
      expect(model.primary).toMatchObject({ id: "feedback", label: "送回 3 条意见", disabled: false });
      expect(model.secondary).toMatchObject({ id: "return", label: "返回 Cliora", disabled: false });
      expect(model.primary?.reason).toContain(COMPLETION_CONFIRM_NOTE);
      expect(labels(model)).toContain("3 条意见");
    }],
    ["全部意见已准备过：返回成为主动作，送回改为再次送回", () => {
      const model = reviewCompletion(input({ commentCount: 2, unsentCount: 0 }));
      expect(model.primary?.id).toBe("return");
      expect(model.secondary).toMatchObject({ id: "feedback", label: "再次送回 2 条意见" });
    }],
    ["范围不可送回时送回按钮禁用并说明原因", () => {
      const model = reviewCompletion(input({ commentCount: 1, canFeedback: false, feedbackBlockedReason: "先重新读取任务" }));
      expect(model.primary).toMatchObject({ id: "feedback", disabled: true, reason: "先重新读取任务" });
      expect(model.secondary).toMatchObject({ id: "return", disabled: false });
    }],
    ["准备中：两个动作都禁用，主动作显示正在准备", () => {
      const model = reviewCompletion(input({ commentCount: 2, handoff: { state: "preparing" } }));
      expect(model.primary).toMatchObject({ id: "feedback", label: "正在准备…", disabled: true });
      expect(model.secondary).toMatchObject({ id: "return", disabled: true });
      expect(model.tone).toBe("info");
      expect(labels(model)).toContain("正在准备意见交接…");
    }],
    ["准备失败：保留意见，主动作改为重试，色调为错误", () => {
      const model = reviewCompletion(input({ commentCount: 2, handoff: { state: "failed", message: "来源已失效" } }));
      expect(model.primary).toMatchObject({ id: "feedback", label: "重试送回 2 条意见", disabled: false });
      // 具体原因与下一步在常驻那一句里，详情不再重复。
      expect(primaryStatus(model)?.label).toBe("意见没有准备好：来源已失效。Cliora 没有被唤起，意见仍保留，可以重试送回");
      expect(model.detailItems.join("\n")).not.toContain("来源已失效");
      expect(model.tone).toBe("error");
    }],
    ["返回中：两个动作都禁用", () => {
      const model = reviewCompletion(input({ commentCount: 1, returnState: { state: "returning" } }));
      expect(model.primary?.disabled).toBe(true);
      expect(model.secondary).toMatchObject({ id: "return", label: "正在返回…", disabled: true });
      expect(model.tone).toBe("info");
    }],
    ["返回成功但工作区状态未知：常驻一句写明原因与下一步，不是单纯成功", () => {
      for (const [overrides, reason] of [
        [{ returnedWorktree: { state: "unknown" } }, "没有读到工作区状态"],
        [{ worktree: { state: "unknown" } }, "没有读到工作区状态"],
        [{ source: "remote", worktree: { state: "unknown" } }, "没有读到远端工作区状态"],
      ] as [Partial<ReviewCompletionInput>, string][]) {
        const model = reviewCompletion(input({ returnState: { state: "returned", revision: 1 }, ...overrides }));
        expect(model.tone).toBe("warn");
        expect(primaryStatus(model)).toMatchObject({ id: "return", tone: "warn" });
        expect(primaryStatus(model)?.label).toContain(reason);
        expect(primaryStatus(model)?.label).toContain("请在 Cliora 复核");
        expectNoForbidden(model);
      }
      // 返回时已读到状态，之后工作区未知：返回本身仍是成功，工作区另列提醒。
      const later = reviewCompletion(input({ returnState: { state: "returned", revision: 1 }, returnedWorktree: { state: "clean" }, worktree: { state: "unknown" } }));
      expect(primaryStatus(later)).toMatchObject({ id: "return", tone: "success" });
      expect(hiddenAlerts(later)).toBe(1);
    }],
    ["未知结果不被草稿或失效意见盖住，其余提醒给出条数", () => {
      const model = reviewCompletion(input({ draftCount: 1, staleCount: 2, returnState: { state: "returned", revision: 1 }, returnedWorktree: { state: "unknown" } }));
      expect(primaryStatus(model)?.id).toBe("return");
      expect(hiddenAlerts(model)).toBe(2);
      expect(hiddenAlerts(reviewCompletion(input()))).toBe(0);
    }],
    ["返回失败：主动作改为重试返回，保留意见与草稿", () => {
      const model = reviewCompletion(input({ returnState: { state: "failed", message: "Cliora 不可用" } }));
      expect(model.primary).toMatchObject({ id: "return", label: "重试返回 Cliora", disabled: false });
      expect(primaryStatus(model)?.label).toBe("没有返回 Cliora：Cliora 不可用。意见与草稿仍保留，可以重试返回");
      expect(model.tone).toBe("error");
    }],
    ...cases.map(([_name, gitResult, worktree, gitLabel, treeLabel]): Step => [
      `${_name} 分别显示 Git 结果与工作区状态`,
      () => {
        const model = reviewCompletion(input({ gitResult, worktree }));
        expect(model.statusItems).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: "git", label: gitLabel }),
          expect.objectContaining({ id: "worktree", label: treeLabel }),
        ]));
        if (gitResult.kind !== "none") expect(model.detailItems).toContain(`完整提交 ${OID}`);
      },
    ]),
    ["writeLocked：两个动作都禁用并给出原因", () => {
      const model = reviewCompletion(input({ commentCount: 1, writeLocked: true, writeLockedReason: "正在提交，稍后再试。" }));
      expect(model.primary).toMatchObject({ disabled: true, reason: "正在提交，稍后再试。" });
      expect(model.secondary).toMatchObject({ disabled: true, reason: "正在提交，稍后再试。" });
      const fallback = reviewCompletion(input({ writeLocked: true }));
      expect(fallback.primary?.disabled).toBe(true);
      expect(fallback.primary?.reason).toBeTruthy();
    }],
    ["任何状态组合都不出现已发送给 Agent / 已执行 / 修复完成 / 批准", () => {
      const handoffs: ReviewHandoffState[] = [
        { state: "idle" },
        { state: "preparing" },
        { state: "prepared", feedbackId: "abcdef0123456789", commentCount: 1 },
        { state: "failed", message: "x" },
      ];
      const returns: ReviewReturnState[] = [
        { state: "idle" },
        { state: "returning" },
        { state: "returned", revision: 1 },
        { state: "failed", message: "y" },
      ];
      const gits: ReviewGitResult[] = [{ kind: "none" }, { kind: "committed", oid: OID }, { kind: "merged", oid: OID }];
      const trees: ReviewWorktreeState[] = [{ state: "clean" }, { state: "dirty", count: 2 }, { state: "unknown" }];
      let checked = 0;
      for (const source of ["local", "remote", "standalone", "none"] as const)
        for (const commentCount of [0, 2])
          for (const handoff of handoffs)
            for (const returnState of returns)
              for (const gitResult of gits)
                for (const worktree of trees)
                  for (const writeLocked of [false, true]) {
                    expectNoForbidden(reviewCompletion(input({ source, commentCount, handoff, returnState, gitResult, worktree, writeLocked, draftCount: 1, staleCount: 1 })));
                    checked += 1;
                  }
      expect(checked).toBe(4 * 2 * 4 * 4 * 3 * 3 * 2);
    }],
  ]);
}, 14 * STEP_TIMEOUT);
