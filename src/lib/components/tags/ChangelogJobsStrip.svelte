<script lang="ts">
  import Icon from "../Icon.svelte";
  import { changelogJobs } from "./changelog-jobs.svelte";

  /**
   * R6 后台变更日志任务条（非模态）：导出对话框关闭后，生成中的任务在这里显示进度并可取消，
   * 结束后显示结果直到用户关掉。只列当前仓库、且不在导出对话框里显示的任务。
   */
  interface Props {
    path: string;
  }

  let { path }: Props = $props();

  let shown = $derived(changelogJobs.list.filter((job) => job.path === path && !job.attached));

  function progressText(job: (typeof shown)[number]): string {
    const phase = job.phase === "counting" ? "正在统计规模" : job.phase === "finishing" ? "正在写入收尾" : "正在生成";
    const count = job.total ? ` ${job.done} / ${job.total}` : job.done ? ` ${job.done}` : "";
    return `${phase}${count}`;
  }
</script>

{#if shown.length > 0}
  <ul class="changelog-jobs" aria-label="后台变更日志导出" data-changelog-jobs>
    {#each shown as job (job.jobId)}
      <li class="changelog-job" data-changelog-job={job.jobId} data-state={job.outcome ? job.outcome.tone : "running"}>
        {#if job.outcome}
          <Icon name={job.outcome.tone === "ok" ? "check" : "alert-circle"} size={13} />
          <span class="cj-text" role={job.outcome.tone === "error" ? "alert" : "status"}>
            <strong>{job.tagName} 变更日志</strong>：{job.outcome.text}
          </span>
          {#if job.copyPending}
            <button type="button" class="btn btn-secondary btn-sm" data-changelog-job-copy onclick={() => void changelogJobs.copy(job.jobId)}>
              <Icon name="copy" size={12} />复制
            </button>
          {/if}
          <button type="button" class="btn btn-ghost btn-sm" data-changelog-job-dismiss aria-label={`关闭 ${job.tagName} 变更日志导出结果`} onclick={() => changelogJobs.dismiss(job.jobId)}>
            <Icon name="x" size={12} />
          </button>
        {:else}
          <span class="spinner" aria-hidden="true"></span>
          <span class="cj-text" role="status">
            <strong>{job.tagName} 变更日志</strong>{job.target === "file" ? "（保存为文件）" : "（复制到剪贴板）"}：{progressText(job)}
          </span>
          <progress max={job.total ?? undefined} value={job.total ? job.done : undefined} aria-label={`${job.tagName} 变更日志导出进度`}></progress>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-changelog-job-cancel
            aria-busy={job.cancelling ? "true" : undefined}
            disabled={job.cancelling}
            title={job.cancelling ? "正在取消…" : "停止生成，不留下不完整的文件"}
            onclick={() => void changelogJobs.cancel(job.jobId)}
          >{job.cancelling ? "正在取消…" : "取消导出"}</button>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .changelog-jobs {
    flex: none;
    position: sticky;
    bottom: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    margin: 0;
    padding: var(--space-6) var(--space-12);
    list-style: none;
    border-top: 1px solid var(--border);
    background: var(--surface-2);
  }
  .changelog-job {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .cj-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .changelog-job progress {
    flex: none;
    width: calc(var(--space-32) * 4);
  }
  .changelog-job[data-state="error"] {
    color: var(--danger-text);
  }
</style>
