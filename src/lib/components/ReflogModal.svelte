<script lang="ts">
  import { onMount } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type { CommitBrief, OpenedRepository, ReflogEntry, ReflogList, ReflogRestorePreview, ReflogRestoreResult } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * HEAD 操作记录：列出最近 100 条（动作、时间、提交），选中一条后只读预览恢复的影响
   * （当前分支将不再包含的提交、重新找回的提交），确认后才用 reset --keep 恢复。
   * 恢复只移动当前分支，不推送；未提交的内容不在操作记录里，无法找回。
   */
  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    onDone: (result: ReflogRestoreResult) => void;
    onGeneration?: (generation: number) => void;
    returnFocus?: HTMLElement | null;
  }

  let { opened, disabled, nextId, onClose, onDone, onGeneration, returnFocus = null }: Props = $props();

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
  let loading = $state(false);
  let selected = $state<ReflogEntry | null>(null);
  let preview = $state<ReflogRestorePreview | null>(null);
  let previewing = $state(false);
  let confirming = $state(false);
  let working = $state(false);
  let failure = $state<string | null>(null);
  let notice = $state<string | null>(null);

  let blocked = $derived(disabled || loading || previewing || working);

  let seenGeneration = 0;
  /** 预览请求序号：快速切换选中项时只认最后一次。 */
  let previewSerial = 0;

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  async function load(retried = false) {
    const path = opened.summary.path;
    loading = true;
    failure = null;
    try {
      const next = await api.reflogList(path, currentGeneration(), nextId());
      if (opened.summary.path !== path) return;
      list = next;
      noteGeneration(next.generation);
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" && !retried && opened.summary.path === path) {
        loading = false;
        await load(true);
        return;
      }
      failure = normalized.message;
    } finally {
      loading = false;
    }
  }

  async function choose(entry: ReflogEntry, retried = false) {
    if (working) return;
    const path = opened.summary.path;
    const serial = ++previewSerial;
    selected = entry;
    preview = null;
    confirming = false;
    failure = null;
    notice = null;
    previewing = true;
    try {
      const next = await api.reflogRestorePreview(path, entry.oid, currentGeneration(), nextId());
      if (serial !== previewSerial || opened.summary.path !== path) return;
      preview = next;
      noteGeneration(next.generation);
    } catch (error) {
      if (serial !== previewSerial) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" && !retried && opened.summary.path === path) {
        previewing = false;
        await choose(entry, true);
        return;
      }
      failure = normalized.message;
    } finally {
      if (serial === previewSerial) previewing = false;
    }
  }

  /** 第一步只进入确认；第二步才真正恢复。 */
  function askConfirm() {
    if (!preview?.canRestore || blocked) return;
    confirming = true;
  }

  async function restore() {
    const checked = preview;
    if (!checked || !checked.canRestore || !checked.headOid || blocked || !confirming) return;
    working = true;
    failure = null;
    notice = null;
    let reload = false;
    try {
      const result = await api.reflogRestore(opened.summary.path, checked.target, checked.headOid, checked.generation, nextId());
      onDone(result);
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      confirming = false;
      if (normalized.code === "stale" || normalized.code === "reflog_head_changed") {
        // 预览之后仓库有变化：这次没有恢复。旧预览作废，按最新状态重新读取。
        preview = null;
        reload = true;
        notice = "仓库在预览后有变化，没有恢复。已重新读取操作记录，请重新选择并核对。";
      } else {
        failure = normalized.message;
      }
    } finally {
      working = false;
    }
    if (reload) {
      selected = null;
      await load();
    }
  }

  onMount(() => {
    void load();
  });

  function when(seconds: number): string {
    if (!seconds) return "";
    const date = new Date(seconds * 1000);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function actionLabel(action: string): string {
    return ACTIONS[action] ?? ACTIONS.other;
  }

  /** Git 记录的说明去掉动作前缀，只留后半句（例如 “moving from main to feature”）。 */
  function detailOf(entry: ReflogEntry): string {
    const index = entry.message.indexOf(": ");
    return index >= 0 ? entry.message.slice(index + 2) : entry.message;
  }
</script>

{#snippet commitList(label: string, commits: CommitBrief[], truncated: boolean, tone: "danger" | "default")}
  <section class={`fp-section ${tone}`} aria-label={label}>
    <h3 class="fp-heading">{label}<span class="fp-count">{truncated ? `至少 ${commits.length}` : commits.length}</span></h3>
    {#if commits.length === 0}
      <p class="fp-empty">没有。</p>
    {:else}
      <ul class="fp-list">
        {#each commits as commit (commit.oid)}
          <li class="fp-row" title={`${commit.oid}\n${commit.summary}`}>
            <code class="fp-oid">{shortOid(commit.oid)}</code>
            <span class="fp-summary truncate">{commit.summary || "（无说明）"}</span>
            <span class="fp-meta">{commit.authorName}</span>
          </li>
        {/each}
        {#if truncated}<li class="fp-more">只列出前 {commits.length} 个。</li>{/if}
      </ul>
    {/if}
  </section>
{/snippet}

<Modal
  title="操作记录"
  titleId="reflog-title"
  icon="history"
  size="lg"
  task="reflog"
  description="HEAD 最近的提交、切换、变基与重置。选择一条可以把当前分支恢复到那一步；恢复不会推送。"
  locked={working}
  lockedAction="恢复"
  {returnFocus}
  {onClose}
>
  {#if loading && !list}
    <p class="fp-loading" role="status"><span class="spinner"></span>正在读取操作记录…</p>
  {:else if list}
    {#if list.entries.length === 0}
      <p class="fp-empty">还没有操作记录。</p>
    {:else}
      <ul class="fp-list reflog-list" aria-label="操作记录列表">
        {#each list.entries as entry (entry.index)}
          <li class="fp-row" class:active={selected?.index === entry.index}>
            <button
              type="button"
              class="reflog-entry"
              aria-pressed={selected?.index === entry.index}
              title={`${entry.oid}\n${entry.message}`}
              disabled={working}
              onclick={() => void choose(entry)}
            >
              <span class="fp-count">{actionLabel(entry.action)}</span>
              <code class="fp-oid">{shortOid(entry.oid)}</code>
              <span class="fp-summary truncate">{detailOf(entry) || entry.summary}</span>
              {#if entry.index === 0}<span class="fp-meta">当前</span>{/if}
              <span class="fp-meta">{when(entry.at)}</span>
            </button>
          </li>
        {/each}
        {#if list.truncated}<li class="fp-more">只列出最近 {list.entries.length} 条。</li>{/if}
      </ul>
    {/if}
  {/if}

  {#if previewing}
    <p class="fp-loading" role="status"><span class="spinner"></span>正在核对恢复的影响…</p>
  {:else if preview && selected}
    <section class="reflog-preview" aria-label="恢复预览">
      <ul class="scope-list fp-facts" style="max-height: none" aria-label="恢复对象">
        <li>当前分支 · {preview.branch ?? "（游离 HEAD）"}</li>
        {#if preview.headOid}<li title={preview.headOid}>当前提交 · {shortOid(preview.headOid)}</li>{/if}
        <li title={preview.target}>恢复到 · {shortOid(preview.target)}（{actionLabel(selected.action)}）</li>
      </ul>
      {#if preview.canRestore}
        {@render commitList("恢复后当前分支不再包含的提交", preview.dropped, preview.droppedTruncated, "danger")}
        {@render commitList("恢复后找回的提交", preview.recovered, preview.recoveredTruncated, "default")}
      {:else}
        <div class="callout warn" role="status">
          <Icon name="alert" size={15} />
          <span>{preview.note}</span>
        </div>
        {#if preview.localPaths.length > 0}
          <ul class="fp-list" aria-label="未提交的改动">
            {#each preview.localPaths as path (path)}
              <li class="fp-row"><span class="fp-summary truncate">{path}</span></li>
            {/each}
          </ul>
        {/if}
      {/if}
    </section>
  {/if}

  <div class="callout info">
    <Icon name="info" size={15} />
    <span>恢复使用 reset --keep，只移动当前分支，不会推送。未提交的内容无法找回：恢复前请先提交或临时保存。</span>
  </div>

  {#if confirming && preview}
    <div class="callout warn" role="alert">
      <Icon name="alert" size={15} />
      <span>
        确认把 {preview.branch} 恢复到 {shortOid(preview.target)}？
        {#if preview.dropped.length > 0}当前分支将不再包含 {preview.droppedTruncated ? "至少 " : ""}{preview.dropped.length} 个提交（仍可在操作记录里找回）。{/if}
      </span>
    </div>
  {/if}
  {#if notice && !failure}
    <div class="callout info" role="status">
      <Icon name="info" size={15} />
      <span>{notice}</span>
    </div>
  {/if}
  {#if failure}
    <div class="callout error" role="alert">
      <Icon name="alert-circle" size={15} />
      <span>{failure}</span>
    </div>
  {/if}

  {#snippet footer()}
    <button type="button" class="btn btn-ghost" title={disabled ? BUSY_REASON : undefined} disabled={blocked} onclick={() => void load()}>
      <Icon name="refresh" size={14} />重新读取
    </button>
    <span class="spacer"></span>
    {#if confirming}
      <button type="button" class="btn btn-secondary" title={working ? "恢复进行中，结束后才能返回" : undefined} disabled={working} onclick={() => (confirming = false)}>返回</button>
      <button type="button" class="btn btn-danger" title={disabled ? BUSY_REASON : undefined} disabled={blocked} onclick={() => void restore()}>
        {#if working}<span class="spinner"></span>{:else}<Icon name="undo" size={14} />{/if}
        确认恢复
      </button>
    {:else}
      <button type="button" class="btn btn-secondary" title={working ? "恢复进行中，结束后才能关闭" : undefined} disabled={working} onclick={onClose}>关闭</button>
      <button
        type="button"
        class="btn btn-primary"
        title={disabled ? BUSY_REASON : !preview ? "先选择一条操作记录" : preview.canRestore ? undefined : preview.note}
        disabled={blocked || !preview?.canRestore}
        onclick={askConfirm}
      >
        <Icon name="undo" size={14} />恢复到这一步…
      </button>
    {/if}
  {/snippet}
</Modal>

<style>
  .reflog-list {
    max-height: 260px;
  }
  .reflog-list .fp-row {
    padding: 0;
  }
  .reflog-list .fp-row.active {
    background: var(--surface-3);
  }
  .reflog-entry {
    display: flex;
    flex: 1;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
    min-height: 28px;
    padding: 0 var(--space-8);
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .reflog-entry:hover:not(:disabled) {
    background: var(--surface-2);
  }
  .reflog-entry:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .reflog-preview {
    margin-top: var(--space-12);
  }
</style>
