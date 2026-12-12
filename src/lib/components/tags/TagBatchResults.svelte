<script lang="ts">
  import { summarizeBatch, TAG_BATCH_LABELS, type TagBatchAction, type TagBatchResult } from "../../tag-batch";
  import { BUSY_REASON } from "../../ui";
  import Icon from "../Icon.svelte";

  /**
   * R4 批量结果列表：一行汇总（成功 / 失败 / 未处理），下面逐条列出标签、结果与原因，
   * 失败项可单独重试。替代原来用分号拼接的一段文字。
   */
  interface Props {
    action: TagBatchAction;
    results: readonly TagBatchResult[];
    /** 远程名，仅用于说明。 */
    remote?: string | null;
    /** 正在重试的标签名。 */
    retrying?: string | null;
    /** 重试不可用的原因（写入在途等）。 */
    retryBlocked?: string | null;
    onRetry?: (name: string) => void;
    onClose: () => void;
  }

  let { action, results, remote = null, retrying = null, retryBlocked = null, onRetry, onClose }: Props = $props();

  let summary = $derived(summarizeBatch(results));
  let labels = $derived(TAG_BATCH_LABELS[action]);
  let skippedNames = $derived(results.filter((item) => item.status === "skipped").map((item) => item.name));
  let cancelledNames = $derived(results.filter((item) => item.status === "cancelled").map((item) => item.name));
  let tone = $derived(summary.failed || summary.skipped || summary.cancelled ? "warn" : "ok");
  /** 全部成功时只留汇总，不铺开长列表。 */
  let listed = $derived(results.filter((item) => item.status !== "ok" || item.reason));

  function statusText(item: TagBatchResult): string {
    if (item.status === "ok") return labels.done;
    if (item.status === "failed") return "失败";
    if (item.status === "skipped") return labels.skipped;
    return "已取消";
  }
</script>

<div class={`callout ${tone} tag-batch-report`} role="status" data-tag-batch-report data-tag-batch-action={action}>
  <div class="tbr-body">
    <p class="tbr-summary">
      <strong>{labels.verb}{remote && (action === "push" || action === "deleteRemote" || action === "fetch") ? `（${remote}）` : ""}</strong>
      <span>成功 {summary.ok}，失败 {summary.failed}{#if summary.skipped}；已取消登录，{labels.skipped} {summary.skipped} 个（{skippedNames.join("、")}）{/if}{#if summary.cancelled}；已取消，{labels.skipped} {summary.cancelled} 个（{cancelledNames.join("、")}）{/if}</span>
    </p>
    {#if listed.length > 0}
      <ul class="tbr-list" aria-label="逐条结果">
        {#each listed as item (item.name)}
          <li class="tbr-row" data-tag-batch-result={item.name} data-status={item.status}>
            <Icon name={item.status === "ok" ? "check" : item.status === "failed" ? "alert-circle" : "minus"} size={12} />
            <span class="tbr-text"><code>{item.name}</code><span class="tbr-reason">：{item.reason ?? statusText(item)}</span></span>
            {#if item.status === "failed" && onRetry}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-tag-batch-retry={item.name}
                aria-label={`重试 ${item.name}`}
                aria-busy={retrying === item.name ? "true" : undefined}
                title={retryBlocked ?? (retrying ? BUSY_REASON : `重新${labels.verb} ${item.name}`)}
                disabled={Boolean(retryBlocked) || retrying !== null}
                onclick={() => onRetry?.(item.name)}
              >{#if retrying === item.name}<span class="spinner"></span>{:else}<Icon name="refresh" size={12} />{/if}重试</button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
  <button type="button" class="icon-btn sm" aria-label="关闭批量结果" onclick={onClose}><Icon name="x" size={12} /></button>
</div>

<style>
  .tbr-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .tbr-summary {
    margin: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-6);
    overflow-wrap: anywhere;
  }
  .tbr-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    max-height: 160px;
    overflow: auto;
  }
  .tbr-row {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
  }
  .tbr-text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .tbr-row[data-status="ok"] {
    color: var(--fg-muted);
  }
</style>
