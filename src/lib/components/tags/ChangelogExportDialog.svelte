<script lang="ts" module>
  /** 每次导出一个唯一的任务 ID，用于进度对应与 cancelJob。 */
  export function changelogJobId(): string {
    const random = Math.random().toString(36).slice(2, 10);
    return `changelog-${Date.now().toString(36)}-${random}`;
  }

  /** 默认的保存路径选择：系统保存对话框。 */
  export async function pickChangelogPath(defaultPath: string, format: "markdown" | "text"): Promise<string | null> {
    const { save } = await import("@tauri-apps/plugin-dialog");
    return save({
      title: "导出变更日志",
      defaultPath,
      filters: format === "markdown" ? [{ name: "Markdown 文档", extensions: ["md", "markdown"] }] : [{ name: "文本文件", extensions: ["txt"] }],
    });
  }
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { normalizeError } from "../../errors";
  import { shortOid } from "../../history";
  import { changelogClipboardBlockedReason, changelogFileName, CHANGELOG_CLIPBOARD_MAX_COMMITS } from "../../tags";
  import type { ChangelogFormat, ChangelogGrouping } from "../../types";
  import { tooltip } from "../../actions/tooltip";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import { changelogJobs, startChangelogJob } from "./changelog-jobs.svelte";

  /**
   * R6 完整变更日志导出：先显示规模（区间提交总数），后台生成时显示进度并可取消，
   * 默认保存为文件；超过剪贴板上限时「复制」不可用并说明改为保存文件。
   * 端点以 oid 传给后端，生成期间仓库变化不影响结果。
   * 生成在后台任务里进行（changelog-jobs）：生成期间可以关闭对话框继续操作界面，
   * 进度与取消入口留在标签视图的任务条里。
   */
  interface Props {
    path: string;
    generation: number;
    nextId: () => number;
    tagName: string;
    baseName: string | null;
    headOid: string;
    baseOid: string | null;
    /** 区间提交总数（区间首页已统计）；未知时由导出进度回报。 */
    total: number | null;
    initialGrouping?: ChangelogGrouping;
    initialIncludeMerges?: boolean;
    onNotice?: (message: string) => void;
    onClose: () => void;
    /** 测试与宿主可替换：选择保存路径。 */
    pickPath?: (defaultPath: string, format: ChangelogFormat) => Promise<string | null>;
    /** 测试与宿主可替换：写入剪贴板。 */
    writeClipboard?: (text: string) => Promise<void>;
  }

  let {
    path,
    generation,
    nextId,
    tagName,
    baseName,
    headOid,
    baseOid,
    total,
    initialGrouping = "time",
    initialIncludeMerges = true,
    onNotice,
    onClose,
    pickPath = pickChangelogPath,
    writeClipboard = (text: string) => navigator.clipboard.writeText(text),
  }: Props = $props();

  let grouping = $state<ChangelogGrouping>(untrack(() => initialGrouping));
  let includeMerges = $state(untrack(() => initialIncludeMerges));
  let format = $state<ChangelogFormat>("markdown");
  /** 本对话框发起的任务；任务本身在 changelogJobs 里，关闭对话框不会中断它。 */
  let jobId = $state<string | null>(null);
  let localOutcome = $state<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  let picking = $state(false);

  let job = $derived(changelogJobs.get(jobId));
  let running = $derived(job && job.outcome === null ? job : null);
  let cancelling = $derived(running?.cancelling ?? false);
  let outcome = $derived(localOutcome ?? job?.outcome ?? null);
  let knownTotal = $derived(job?.total ?? total);
  let clipboardBlocked = $derived(changelogClipboardBlockedReason(knownTotal));
  let percent = $derived(running && running.total ? Math.min(100, Math.round((running.done / Math.max(1, running.total)) * 100)) : null);
  let busy = $derived(running !== null || picking);

  /** 关闭对话框：生成中的任务转到后台（任务条继续显示进度），已结束的任务在这里看过了就不再保留。 */
  function close() {
    if (picking) return;
    if (jobId) {
      if (running) {
        changelogJobs.attach(jobId, false);
        onNotice?.(`变更日志在后台继续生成，可在标签视图的任务条查看进度或取消。`);
      } else {
        changelogJobs.dismiss(jobId);
      }
    }
    onClose();
  }

  // 对话框被外部卸载（例如切换标签）时同样转到后台。
  $effect(() => () => {
    const id = untrack(() => jobId);
    if (!id) return;
    const current = changelogJobs.get(id);
    if (current && current.outcome === null) changelogJobs.attach(id, false);
    else if (current) changelogJobs.dismiss(id);
  });

  async function exportTo(target: "file" | "clipboard") {
    if (busy) return;
    if (target === "clipboard" && clipboardBlocked) return;
    if (jobId) changelogJobs.dismiss(jobId);
    jobId = null;
    localOutcome = null;
    let filePath: string | null = null;
    if (target === "file") {
      picking = true;
      try {
        filePath = await pickPath(changelogFileName(tagName, format), format);
      } catch (error) {
        localOutcome = { tone: "error", text: `没有打开保存对话框：${normalizeError(error).message}` };
        return;
      } finally {
        picking = false;
      }
      if (!filePath) return;
    }
    const id = changelogJobId();
    jobId = id;
    await startChangelogJob({
      jobId: id,
      path,
      generation,
      requestId: nextId(),
      tagName,
      baseOid,
      headOid,
      total,
      options: { grouping, includeMerges, format },
      target,
      filePath,
      writeClipboard,
      onNotice,
    });
  }

  function cancel() {
    if (!running || cancelling) return;
    void changelogJobs.cancel(running.jobId);
  }
</script>

<Modal
  title="导出变更日志"
  titleId="tag-changelog-title"
  icon="download"
  size="md"
  description={`${baseName ? `${baseName}..` : "自仓库起点到 "}${tagName}`}
  locked={picking}
  lockedAction="选择保存位置"
  onClose={close}
>
  <div class="changelog-export" data-changelog-export>
    <p class="changelog-scale" data-changelog-scale>
      <Icon name="history" size={13} />
      {#if knownTotal != null}
        <span>共 <strong>{knownTotal}</strong> 个提交</span>
      {:else}
        <span>正在统计提交数…</span>
      {/if}
      <span class="hint">端点 {baseOid ? `${shortOid(baseOid)}..` : ""}{shortOid(headOid)}，生成期间仓库变化不影响结果</span>
    </p>

    <fieldset class="changelog-options" disabled={busy}>
      <legend class="label">内容</legend>
      <div class="segmented" role="group" aria-label="分组方式">
        <button type="button" aria-pressed={grouping === "time"} data-changelog-grouping="time" onclick={() => (grouping = "time")}>时间序</button>
        <button type="button" aria-pressed={grouping === "conventional"} data-changelog-grouping="conventional" onclick={() => (grouping = "conventional")}>按类型分组</button>
      </div>
      <div class="segmented" role="group" aria-label="输出格式">
        <button type="button" aria-pressed={format === "markdown"} onclick={() => (format = "markdown")}>Markdown</button>
        <button type="button" aria-pressed={format === "text"} onclick={() => (format = "text")}>纯文本</button>
      </div>
      <label class="switch">
        <input type="checkbox" data-changelog-merges bind:checked={includeMerges} />
        <span>包含合并提交</span>
      </label>
    </fieldset>

    {#if running}
      <div class="changelog-progress" role="status" data-changelog-progress>
        <div class="changelog-progress-head">
          <span class="spinner"></span>
          <span>
            {running.phase === "counting" ? "正在统计规模…" : running.phase === "finishing" ? "正在写入收尾…" : "正在生成"}
            {running.total ? ` ${running.done} / ${running.total}` : running.done ? ` ${running.done}` : ""}
          </span>
        </div>
        <progress max={running.total ?? undefined} value={running.total ? running.done : undefined} aria-label="导出进度">{percent ?? ""}</progress>
      </div>
    {/if}
    {#if outcome}
      <div class={`callout ${outcome.tone}`} role={outcome.tone === "error" ? "alert" : "status"} data-changelog-outcome={outcome.tone}>
        <Icon name={outcome.tone === "ok" ? "check" : "alert-circle"} size={14} /><span>{outcome.text}</span>
      </div>
    {/if}
    {#if clipboardBlocked}
      <p class="hint" data-changelog-clipboard-blocked>{clipboardBlocked}。剪贴板最多 {CHANGELOG_CLIPBOARD_MAX_COMMITS} 个提交。</p>
    {/if}
  </div>
  {#snippet footer()}
    {#if running}
      <button type="button" class="btn btn-secondary" data-changelog-cancel aria-busy={cancelling ? "true" : undefined} disabled={cancelling} title={cancelling ? "正在取消…" : "停止生成，不留下不完整的文件"} onclick={cancel}>
        {cancelling ? "正在取消…" : "取消导出"}
      </button>
      <button type="button" class="btn btn-ghost" data-changelog-background title="关闭对话框，生成在后台继续；进度与取消在标签视图的任务条里" onclick={close}>在后台继续</button>
    {:else}
      <button type="button" class="btn btn-secondary" disabled={picking} title={picking ? "正在选择保存位置" : undefined} onclick={close}>关闭</button>
    {/if}
    <span class="spacer"></span>
    <button
      type="button"
      class="btn btn-secondary"
      data-changelog-copy
      aria-disabled={clipboardBlocked || busy ? "true" : undefined}
      use:tooltip={clipboardBlocked ?? (busy ? "正在导出" : "生成完整变更日志并复制到剪贴板")}
      onclick={() => void exportTo("clipboard")}
    ><Icon name="copy" size={14} />复制到剪贴板</button>
    <button type="button" class="btn btn-primary" data-changelog-save disabled={busy} title={busy ? "正在导出" : "选择保存位置并生成完整变更日志"} onclick={() => void exportTo("file")}>
      <Icon name="download" size={14} />保存为文件…
    </button>
  {/snippet}
</Modal>

<style>
  .changelog-export {
    display: flex;
    flex-direction: column;
    gap: var(--space-10);
  }
  .changelog-scale {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-6);
    margin: 0;
  }
  .changelog-options {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
    margin: 0;
    padding: 0;
    border: 0;
  }
  .changelog-options legend {
    width: 100%;
    padding: 0;
  }
  .changelog-progress {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }
  .changelog-progress-head {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    font-variant-numeric: tabular-nums;
  }
  .changelog-progress progress {
    width: 100%;
  }
  [data-changelog-copy][aria-disabled="true"] {
    cursor: not-allowed;
    opacity: var(--opacity-disabled);
  }
</style>
