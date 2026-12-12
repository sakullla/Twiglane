import { api } from "../../api";
import { normalizeError } from "../../errors";
import type { ChangelogFormat, ChangelogGrouping, ChangelogProgress } from "../../types";

/**
 * R6 变更日志后台导出任务。
 *
 * 导出调用由这里持有，不跟随导出对话框的生命周期：用户可以在生成期间关闭对话框继续浏览，
 * 进度与「取消」移到标签视图的非模态任务条里；结束后结果仍在任务条上，直到用户关掉。
 */
export type ChangelogJobOutcomeTone = "ok" | "warn" | "error";

export interface ChangelogJob {
  readonly jobId: string;
  /** 仓库路径：任务条只显示当前仓库的任务。 */
  readonly path: string;
  readonly tagName: string;
  readonly target: "file" | "clipboard";
  readonly filePath: string | null;
  done: number;
  total: number | null;
  phase: ChangelogProgress["phase"];
  cancelling: boolean;
  /** 结束后的结果；生成中为 null。 */
  outcome: { tone: ChangelogJobOutcomeTone; text: string } | null;
  /** 导出对话框正在显示这个任务（任务条不重复显示）。 */
  attached: boolean;
  /**
   * 剪贴板目标在后台完成：不自动写剪贴板（避免覆盖用户期间复制的内容，窗口失焦时也可能被拒），
   * 内容先保留，由任务条上的「复制」按钮写入。
   */
  copyPending: boolean;
}

export interface ChangelogJobRequest {
  jobId: string;
  path: string;
  generation: number;
  requestId: number;
  tagName: string;
  baseOid: string | null;
  headOid: string;
  total: number | null;
  options: { grouping: ChangelogGrouping; includeMerges: boolean; format: ChangelogFormat };
  target: "file" | "clipboard";
  filePath: string | null;
  writeClipboard: (text: string) => Promise<void>;
  onNotice?: (message: string) => void;
}

let jobs = $state<ChangelogJob[]>([]);
/** 后台完成、等待用户点「复制」的剪贴板内容（不放进响应式状态）。 */
const pendingCopies = new Map<string, { content: string; written: number; writeClipboard: (text: string) => Promise<void> }>();

function update(jobId: string, patch: Partial<ChangelogJob>) {
  const index = jobs.findIndex((job) => job.jobId === jobId);
  if (index !== -1) jobs[index] = { ...jobs[index], ...patch };
}

export const changelogJobs = {
  /** 全部任务（生成中与已结束未关闭的）。 */
  get list(): readonly ChangelogJob[] {
    return jobs;
  },
  get(jobId: string | null | undefined): ChangelogJob | null {
    return jobId ? (jobs.find((job) => job.jobId === jobId) ?? null) : null;
  },
  /** 对话框显示 / 不再显示这个任务。 */
  attach(jobId: string, attached: boolean) {
    update(jobId, { attached });
  },
  /** 关掉已结束的任务（生成中的任务不移除，只能取消）。 */
  dismiss(jobId: string) {
    const job = jobs.find((item) => item.jobId === jobId);
    if (job && job.outcome !== null) pendingCopies.delete(jobId);
    jobs = jobs.filter((job) => job.jobId !== jobId || job.outcome === null);
  },
  /** 把后台完成的剪贴板内容写入剪贴板（由用户在任务条上触发）。 */
  async copy(jobId: string) {
    const pending = pendingCopies.get(jobId);
    if (!pending) return;
    try {
      await pending.writeClipboard(pending.content);
      pendingCopies.delete(jobId);
      update(jobId, { copyPending: false, outcome: { tone: "ok", text: `已复制 ${pending.written} 个提交的变更日志。` } });
    } catch (error) {
      update(jobId, { outcome: { tone: "error", text: `没能写入剪贴板：${normalizeError(error).message}` } });
    }
  },
  /** 请求取消：后端在下一个检查点停止并删除临时文件，结果由导出调用自己落定。 */
  async cancel(jobId: string) {
    const job = jobs.find((item) => item.jobId === jobId);
    if (!job || job.outcome || job.cancelling) return;
    update(jobId, { cancelling: true });
    try {
      await api.cancelJob(jobId);
    } catch {
      // 任务可能刚好结束。
    }
  },
  /** 测试用：清空任务。 */
  reset() {
    jobs = [];
    pendingCopies.clear();
  },
};

/** 是否有生成中的任务（用于禁用重复导出等）。 */
export function runningChangelogJobs(path: string): ChangelogJob[] {
  return jobs.filter((job) => job.path === path && job.outcome === null);
}

/** 开始一个导出任务；返回结束后的结果（也写在任务上）。 */
export async function startChangelogJob(request: ChangelogJobRequest): Promise<ChangelogJob["outcome"]> {
  const { jobId } = request;
  jobs = [
    ...jobs,
    {
      jobId,
      path: request.path,
      tagName: request.tagName,
      target: request.target,
      filePath: request.filePath,
      done: 0,
      total: request.total,
      phase: "counting",
      cancelling: false,
      outcome: null,
      attached: true,
      copyPending: false,
    },
  ];
  let outcome: NonNullable<ChangelogJob["outcome"]>;
  try {
    const result = await api.tagChangelogExport(
      request.path,
      request.baseOid,
      request.headOid,
      request.options,
      request.target === "file" && request.filePath ? { kind: "file", path: request.filePath } : { kind: "clipboard" },
      jobId,
      (event: ChangelogProgress) => {
        const job = jobs.find((item) => item.jobId === jobId);
        if (!job || job.outcome || event.jobId !== jobId) return;
        update(jobId, { done: event.done, total: event.total ?? job.total, phase: event.phase });
      },
      request.generation,
      request.requestId,
    );
    if (request.target === "clipboard") {
      const attached = jobs.find((item) => item.jobId === jobId)?.attached ?? false;
      if (attached) {
        await request.writeClipboard(result.content ?? "");
        outcome = { tone: "ok", text: `已复制 ${result.written} 个提交的变更日志。` };
        request.onNotice?.(`已复制 ${request.tagName} 的完整变更日志（${result.written} 个提交）`);
      } else {
        pendingCopies.set(jobId, { content: result.content ?? "", written: result.written, writeClipboard: request.writeClipboard });
        update(jobId, { copyPending: true });
        outcome = { tone: "ok", text: `已生成 ${result.written} 个提交的变更日志，点「复制」写入剪贴板。` };
        request.onNotice?.(`${request.tagName} 的变更日志已生成，可在标签视图的任务条上复制`);
      }
    } else {
      const saved = result.path ?? request.filePath;
      outcome = { tone: "ok", text: `已保存 ${result.written} 个提交到 ${saved}` };
      request.onNotice?.(`已导出 ${request.tagName} 的变更日志：${saved}`);
    }
    update(jobId, { done: result.written, total: result.total });
  } catch (error) {
    const failure = normalizeError(error);
    if (failure.code === "cancelled") outcome = { tone: "warn", text: "已取消导出，没有留下不完整的文件。" };
    else if (failure.code === "clipboard_too_large") outcome = { tone: "warn", text: "内容超过剪贴板上限，请改为保存为文件。" };
    else if (failure.code === "remote_unsupported") outcome = { tone: "error", text: "当前远端组件不支持导出变更日志，请升级远端组件。" };
    else outcome = { tone: "error", text: failure.message };
  }
  update(jobId, { outcome, cancelling: false });
  return outcome;
}
