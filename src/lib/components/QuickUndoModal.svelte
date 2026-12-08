<script lang="ts">
  import { onMount } from "svelte";
  import * as apiModule from "../api";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type { OpenedRepository, ReflogEntry, ReflogList, ReflogRestorePreview, ReflogRestoreResult } from "../types";
  import { BUSY_REASON } from "../ui";
  import CommitBriefList from "./CommitBriefList.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  const { api } = apiModule;

  /**
   * 快捷撤销上一步 HEAD 操作（R5）：
   * - 自动读取 HEAD reflog 并定位最近一条可回退的记录（首条 oid !== currentHead）；
   * - 自动拉取 reflogRestorePreview 展示刚执行的操作、将回退的提交、将找回的提交与边界说明；
   * - 严格沿用 reset --keep、工作区干净、非游离 HEAD、无进行中操作与 expectedHead 守卫，不推送。
   */
  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    onDone: (result: ReflogRestoreResult) => void;
    /** 跳转到完整「操作记录」弹窗以选择更早的记录。 */
    onOpenReflog?: () => void;
    onGeneration?: (generation: number) => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    disabled,
    nextId,
    onClose,
    onDone,
    onOpenReflog,
    onGeneration,
    returnFocus = null,
  }: Props = $props();

  const ACTIONS: Record<string, string> = {
    commit: "提交",
    amend: "修订提交",
    checkout: "切换",
    rebase: "变基",
    reset: "重置",
    merge: "合并",
    pull: "拉取",
    "cherry-pick": "拣选",
    revert: "还原",
    clone: "克隆",
    branch: "创建分支",
    other: "其他",
  };

  let list = $state<ReflogList | null>(null);
  let latestEntry = $state<ReflogEntry | null>(null);
  let targetEntry = $state<ReflogEntry | null>(null);
  let preview = $state<ReflogRestorePreview | null>(null);
  let loading = $state(false);
  let working = $state(false);
  let failure = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let localBlocker = $state<string | null>(null);

  let seenGeneration = 0;
  let loadSerial = 0;

  function supportsReflog(path: string): boolean {
    const check = (apiModule as { remoteHasCapability?: (key: string, capability: string) => boolean }).remoteHasCapability;
    if (typeof check !== "function") return true;
    return (
      check(path, "reflogList") &&
      check(path, "reflogRestorePreview") &&
      check(path, "reflogRestore")
    );
  }

  let canReflog = $derived(supportsReflog(opened.summary.path));

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  function actionLabel(action: string): string {
    return ACTIONS[action] ?? ACTIONS.other;
  }

  function detailOf(entry: ReflogEntry): string {
    const index = entry.message.indexOf(": ");
    return index >= 0 ? entry.message.slice(index + 2) : entry.message;
  }

  function when(seconds: number): string {
    if (!seconds) return "";
    const date = new Date(seconds * 1000);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function isRebaseFinish(entry: ReflogEntry | null): boolean {
    return Boolean(entry && /^rebase\s*\(finish\)/i.test(entry.message.trim()));
  }

  function isRebaseStart(entry: ReflogEntry): boolean {
    return /^rebase\s*\(start\)/i.test(entry.message.trim());
  }

  async function load(retried = false) {
    if (!canReflog) return;
    const path = opened.summary.path;
    const serial = ++loadSerial;
    loading = true;
    failure = null;
    localBlocker = null;
    preview = null;
    try {
      const reflog = await api.reflogList(path, currentGeneration(), nextId());
      if (serial !== loadSerial || opened.summary.path !== path) return;
      list = reflog;
      noteGeneration(reflog.generation);
      const latest = reflog.entries[0] ?? null;
      latestEntry = latest;
      if (reflog.detached) {
        targetEntry = null;
        localBlocker = "当前处于游离 HEAD 状态，无法快捷撤销上一步操作。请先切换到分支后再操作。";
        return;
      }
      if (!reflog.headOid || reflog.entries.length === 0) {
        targetEntry = null;
        localBlocker = "当前仓库没有可回退的 HEAD 操作记录。";
        return;
      }
      let candidate: ReflogEntry | null = null;
      if (isRebaseFinish(latest)) {
        const startIdx = reflog.entries.findIndex((entry, index) => index > 0 && isRebaseStart(entry));
        if (startIdx < 0 || startIdx + 1 >= reflog.entries.length) {
          targetEntry = null;
          localBlocker = "未能定位本次变基开始前的提交记录（可能超出已加载的操作记录范围），请打开「查看全部操作记录…」手动选择要恢复的位置。";
          return;
        }
        candidate = reflog.entries[startIdx + 1];
        if (candidate.oid === reflog.headOid) {
          targetEntry = null;
          localBlocker = "本次变基前后 HEAD 提交相同，没有需要回退的提交。";
          return;
        }
      } else {
        candidate = reflog.entries.find((entry) => entry.oid !== reflog.headOid) ?? null;
      }
      targetEntry = candidate;
      if (!candidate) {
        localBlocker = "没有找到与当前 HEAD 不同的可回退记录。";
        return;
      }
      const nextPreview = await api.reflogRestorePreview(path, candidate.oid, Math.max(reflog.generation, currentGeneration()), nextId());
      if (serial !== loadSerial || opened.summary.path !== path) return;
      preview = nextPreview;
      noteGeneration(nextPreview.generation);
    } catch (error) {
      if (serial !== loadSerial || opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if ((normalized.code === "stale" || normalized.code === "stale_state") && !retried) {
        loading = false;
        await load(true);
        return;
      }
      failure = normalized.message;
    } finally {
      if (serial === loadSerial) loading = false;
    }
  }

  let blocked = $derived(disabled || loading || working);
  let canConfirm = $derived(
    canReflog && !blocked && !localBlocker && Boolean(preview && preview.canRestore && preview.headOid),
  );

  async function confirmUndo() {
    const checked = preview;
    if (!canConfirm || !checked || !checked.headOid) return;
    const path = opened.summary.path;
    if (opened.generation > checked.generation) {
      notice = "仓库在预览后已发生变化，本次未执行撤销。已重新读取最近操作，请核对后再确认。";
      await load();
      return;
    }
    working = true;
    failure = null;
    notice = null;
    let shouldReload = false;
    try {
      const result = await api.reflogRestore(path, checked.target, checked.headOid, checked.generation, nextId());
      if (opened.summary.path !== path) return;
      noteGeneration(result.generation);
      onDone(result);
    } catch (error) {
      if (opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (
        normalized.code === "stale" ||
        normalized.code === "stale_state" ||
        normalized.code === "reflog_head_changed"
      ) {
        preview = null;
        shouldReload = true;
        notice = "仓库在预览后已发生变化，本次未执行撤销。已重新读取最近操作，请核对后再确认。";
      } else {
        failure = normalized.message;
      }
    } finally {
      working = false;
    }
    if (shouldReload) {
      await load();
    }
  }

  onMount(() => {
    void load();
  });
</script>

<Modal
  title="撤销上一步操作"
  titleId="quick-undo-title"
  icon="undo"
  size="md"
  task="quickUndo"
  description="自动定位最近一次可回退的 HEAD 操作并安全恢复当前分支，不会推送到远程。"
  locked={working}
  lockedAction="撤销"
  {returnFocus}
  {onClose}
>
  {#if !canReflog}
    <div class="callout warn" role="alert" data-quick-undo-unsupported>
      <Icon name="alert" size={15} />
      <span>当前 SSH 远端组件版本过旧，缺少操作记录恢复能力，请先升级远端组件。</span>
    </div>
  {:else if loading && !preview && !localBlocker}
    <p class="qu-loading" role="status"><span class="spinner"></span>正在读取最近一次 HEAD 操作…</p>
  {:else}
    <div class="qu-body" data-quick-undo-body>
      {#if latestEntry}
        <section class="qu-card" aria-label="刚执行的操作" data-quick-undo-last>
          <span class="qu-card-label">刚执行的操作</span>
          <div class="qu-last-row">
            <span class="qu-action-badge">{actionLabel(latestEntry.action)}</span>
            <span class="qu-detail truncate" title={latestEntry.message}>{detailOf(latestEntry) || latestEntry.summary}</span>
            {#if latestEntry.at}<time class="qu-time">{when(latestEntry.at)}</time>{/if}
          </div>
        </section>
      {/if}

      {#if localBlocker}
        <div class="callout warn" role="alert" data-quick-undo-blocker>
          <Icon name="alert" size={15} />
          <span>{localBlocker}</span>
        </div>
      {:else if preview && targetEntry}
        <dl class="qu-facts" aria-label="回退目标概览">
          <div>
            <dt>当前分支</dt>
            <dd class="truncate">{preview.branch ?? list?.branch ?? "（游离 HEAD）"}</dd>
          </div>
          {#if preview.headOid}
            <div>
              <dt>当前位置</dt>
              <dd><code>{shortOid(preview.headOid)}</code></dd>
            </div>
          {/if}
          <div>
            <dt>将恢复到</dt>
            <dd title={`${preview.target}\n${targetEntry.summary}`}>
              <code>{shortOid(preview.target)}</code>
              <span class="qu-target-summary truncate">{targetEntry.summary || detailOf(targetEntry)}</span>
            </dd>
          </div>
        </dl>

        {#if !preview.canRestore}
          <div class="callout warn" role="alert" data-quick-undo-blocker>
            <Icon name="alert" size={15} />
            <span>{preview.note}</span>
          </div>
          {#if preview.localPaths.length > 0}
            <ul class="qu-paths" aria-label="未提交的改动">
              {#each preview.localPaths as path (path)}
                <li class="truncate" title={path}><Icon name="file" size={12} /><span>{path}</span></li>
              {/each}
            </ul>
          {/if}
        {:else}
          <div class="qu-commits">
            <CommitBriefList
              label="将回退的提交"
              commits={preview.dropped}
              truncated={preview.droppedTruncated}
              tone="danger"
              empty="没有需要回退的提交。"
            />
            <CommitBriefList
              label="将找回的提交"
              commits={preview.recovered}
              truncated={preview.recoveredTruncated}
              tone="success"
              empty="没有需要找回的提交。"
            />
          </div>
        {/if}
      {/if}

      <p class="qu-boundary" data-quick-undo-boundary>
        <Icon name="info" size={13} />
        <span>恢复使用 <code>reset --keep</code>，仅移动当前分支且不会推送；已放弃的未提交工作区改动无法通过此入口找回。</span>
      </p>
    </div>
  {/if}

  {#if notice && !failure}
    <div class="callout info" role="status" data-quick-undo-notice>
      <Icon name="info" size={15} />
      <span>{notice}</span>
    </div>
  {/if}
  {#if failure}
    <div class="callout error" role="alert" data-quick-undo-error>
      <Icon name="alert-circle" size={15} />
      <span>{failure}</span>
    </div>
  {/if}

  {#snippet footer()}
    {#if onOpenReflog}
      <button type="button" class="btn btn-ghost" disabled={working} title={working ? BUSY_REASON : "打开完整操作记录列表"} onclick={onOpenReflog}>
        <Icon name="history" size={14} />查看全部操作记录…
      </button>
    {/if}
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" disabled={working} title={working ? BUSY_REASON : "取消且不恢复"} onclick={onClose}>取消</button>
    <button
      type="button"
      class="btn btn-danger"
      data-quick-undo-submit
      disabled={!canConfirm}
      title={disabled
        ? BUSY_REASON
        : !canReflog
          ? "请先升级 SSH 远端组件"
          : localBlocker ?? (preview && !preview.canRestore ? preview.note : "确认撤销上一步 HEAD 操作")}
      onclick={() => void confirmUndo()}
    >
      {#if working}<span class="spinner"></span>{:else}<Icon name="undo" size={14} />{/if}
      确认撤销上一步
    </button>
  {/snippet}
</Modal>

<style>
  .qu-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-8);
    padding: var(--space-24);
    margin: 0;
    color: var(--fg-subtle);
    font-size: var(--text-sm);
  }
  .qu-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    min-width: 0;
  }
  .qu-card {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .qu-card-label {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }
  .qu-last-row {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }
  .qu-action-badge {
    display: inline-flex;
    align-items: center;
    padding: 0 var(--space-6);
    border-radius: var(--radius-xs);
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    line-height: 20px;
    white-space: nowrap;
  }
  .qu-detail {
    flex: 1;
    min-width: 0;
    font-size: var(--text-sm);
    color: var(--fg);
  }
  .qu-time {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    white-space: nowrap;
  }
  .qu-facts {
    display: grid;
    gap: var(--space-4);
    margin: 0;
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
    font-size: var(--text-xs);
  }
  .qu-facts > div {
    display: grid;
    grid-template-columns: 5.5em minmax(0, 1fr);
    align-items: center;
    gap: var(--space-8);
  }
  .qu-facts dt {
    color: var(--fg-subtle);
  }
  .qu-facts dd {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
    margin: 0;
    color: var(--fg);
  }
  .qu-facts code,
  .qu-boundary code {
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .qu-target-summary {
    color: var(--fg-muted);
    min-width: 0;
  }
  .qu-commits {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }
  .qu-paths {
    margin: 0;
    padding: var(--space-6) var(--space-8);
    list-style: none;
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--border);
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    max-height: 140px;
    overflow: auto;
  }
  .qu-paths li {
    display: flex;
    align-items: center;
    gap: var(--space-6);
  }
  .qu-boundary {
    display: flex;
    align-items: flex-start;
    gap: var(--space-6);
    margin: 0;
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    line-height: var(--leading-normal);
  }
</style>
