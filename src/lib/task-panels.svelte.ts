import type { TaskModal } from "./types";

/**
 * 只缓存组件定义，不保存弹窗实例、仓库、参数或操作回调。选择权属于外壳的当前任务，
 * 取消或切换之后，旧的 import 完成只会填充缓存，不能把窗口再打开。
 */
export function taskPanel<T>(title: string, read: () => Promise<{ default: T }>) {
  let component = $state.raw<T | null>(null);
  let pending: Promise<void> | null = null;
  return {
    title,
    get ready() { return component !== null; },
    get component() {
      if (!component) throw new Error(`${title}尚未加载`);
      return component;
    },
    load() {
      if (component) return Promise.resolve();
      pending ??= read()
        .then((module) => { component = module.default; })
        .finally(() => { pending = null; });
      return pending;
    },
  };
}

export interface PendingPanel {
  title: string;
  ready: boolean;
  load(): Promise<void>;
}

export const projectPanel = taskPanel("业务项目", () => import("./components/ProjectManager.svelte"));

export const taskPanels = {
  branch: taskPanel("分支与标签", () => import("./components/BranchDialog.svelte")),
  stash: taskPanel("储藏", () => import("./components/StashModal.svelte")),
  merge: taskPanel("合并与冲突", () => import("./components/MergeModal.svelte")),
  compare: taskPanel("比较差异", () => import("./components/CompareModal.svelte")),
  settings: taskPanel("设置", () => import("./components/SettingsModal.svelte")),
  scope: taskPanel("本次提交范围", () => import("./components/ScopeModal.svelte")),
  forcePush: taskPanel("安全强推", () => import("./components/ForcePushDialog.svelte")),
  reflog: taskPanel("操作记录", () => import("./components/ReflogModal.svelte")),
  interactiveRebase: taskPanel("交互式变基", () => import("./components/InteractiveRebaseModal.svelte")),
  changeRequest: taskPanel("创建 MR / PR", () => import("./components/ChangeRequestModal.svelte")),
  reset: taskPanel("重置分支", () => import("./components/ResetModal.svelte")),
  lineHistory: taskPanel("行历史", () => import("./components/LineHistoryModal.svelte")),
  patch: taskPanel("补丁", () => import("./components/PatchModal.svelte")),
  bisect: taskPanel("二分查找", () => import("./components/BisectModal.svelte")),
  clean: taskPanel("清理工作区", () => import("./components/CleanModal.svelte")),
  quickUndo: taskPanel("撤销提交", () => import("./components/QuickUndoModal.svelte")),
  quickCommitRewrite: taskPanel("改写提交", () => import("./components/QuickCommitRewriteModal.svelte")),
  commitWorktreeDiff: taskPanel("对比工作区", () => import("./components/CommitWorktreeDiffModal.svelte")),
} satisfies Partial<Record<TaskModal, PendingPanel>>;

const byTask: Partial<Record<TaskModal, PendingPanel>> = taskPanels;

export function pendingPanel(task: TaskModal | null): PendingPanel | null {
  const panel = task ? byTask[task] : null;
  return panel && !panel.ready ? panel : null;
}
