import type { Snippet } from "svelte";

/** 任务范围与来源身份：由 ReviewWorkbench 提供，完成栏把它接进唯一的「详情」浮层。 */
export interface ReviewScopeDetails {
  label: () => string;
  content: () => Snippet<[() => void]>;
}

export const REVIEW_SCOPE_DETAILS = Symbol("twiglane.reviewScopeDetails");
