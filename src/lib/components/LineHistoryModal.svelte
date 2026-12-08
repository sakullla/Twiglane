<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid } from "../history";
  import { LatestReadQueue } from "../latest-read";
  import type { LineHistory, LineHistoryEntry, OpenedRepository } from "../types";
  import { relativeTime } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * 选中行历史弹窗（R5：`git log -L <start>,<end>:<file>`）：
   * - 严格只读，按时间倒序展示影响该代码区间的历史提交及对应片段差异；
   * - 支持修改起止行号后重新查询、加载更多提交，以及定位到完整提交详情；
   * - 明确区分参数/行号越界错误、远端版本不支持、读取失败/超时与无匹配结果。
   */
  interface Props {
    opened: OpenedRepository;
    filePath: string;
    startLine: number;
    endLine: number;
    rev?: string | null;
    nextId: () => number;
    onGeneration?: (generation: number) => void;
    onOpenCommit?: (oid: string) => void;
    onCopyText?: (text: string, what: string) => void;
    onClose: () => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    filePath,
    startLine,
    endLine,
    rev = null,
    nextId,
    onGeneration,
    onOpenCommit,
    onCopyText,
    onClose,
    returnFocus = null,
  }: Props = $props();

  const reads = new LatestReadQueue();
  let mounted = true;
  onDestroy(() => {
    mounted = false;
    reads.close();
  });

  let rangeStart = $state(untrack(() => Math.max(1, Math.min(startLine, endLine))));
  let rangeEnd = $state(untrack(() => Math.max(1, Math.max(startLine, endLine))));
  let startInput = $state(untrack(() => String(Math.max(1, Math.min(startLine, endLine)))));
  let endInput = $state(untrack(() => String(Math.max(1, Math.max(startLine, endLine)))));
  let limit = $state(20);
  let result = $state.raw<LineHistory | null>(null);
  let loading = $state(false);
  let errorInfo = $state<{ kind: "range" | "unsupported" | "failed"; message: string } | null>(null);
  let seenGeneration = 0;
  let loadSerial = 0;

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  function classifyError(code: string, message: string): { kind: "range" | "unsupported" | "failed"; message: string } {
    if (code === "invalid_range" || code === "invalid_path" || code === "bad_request") {
      return { kind: "range", message };
    }
    if (code === "remote_unsupported") {
      return { kind: "unsupported", message };
    }
    return { kind: "failed", message };
  }

  async function load(nextLimit = limit, retried = false) {
    const repo = opened.summary.path;
    const serial = ++loadSerial;
    loading = true;
    errorInfo = null;
    try {
      const data = await reads.run(() =>
        api.lineHistory(repo, filePath, rangeStart, rangeEnd, rev, nextLimit, currentGeneration(), nextId()),
      );
      if (!mounted || serial !== loadSerial || opened.summary.path !== repo) return;
      result = data;
      limit = nextLimit;
      noteGeneration(data.generation);
    } catch (error) {
      if (!mounted || serial !== loadSerial || opened.summary.path !== repo) return;
      const normalized = normalizeError(error);
      if (normalized.code === "cancelled") return;
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" && !retried) {
        await load(nextLimit, true);
        return;
      }
      result = null;
      errorInfo = classifyError(normalized.code, normalized.message);
    } finally {
      if (mounted && serial === loadSerial) loading = false;
    }
  }

  function applyRange(event: Event) {
    event.preventDefault();
    const s = Number.parseInt(String(startInput ?? "").trim(), 10);
    const e = Number.parseInt(String(endInput ?? "").trim(), 10);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 1 || e < 1) {
      errorInfo = { kind: "range", message: "起止行号必须是大于等于 1 的整数。" };
      return;
    }
    rangeStart = Math.min(s, e);
    rangeEnd = Math.max(s, e);
    startInput = String(rangeStart);
    endInput = String(rangeEnd);
    limit = 20;
    void load(20);
  }

  async function copyPatch(entry: LineHistoryEntry) {
    const text = entry.patch || entry.lines.map((line) => line.text).join("\n");
    if (onCopyText) {
      onCopyText(text, `提交 ${shortOid(entry.commit.oid)} 的片段差异`);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 忽略剪贴板不可用
    }
  }

  onMount(() => {
    void load(limit);
  });

  let rangeLabel = $derived(rangeStart === rangeEnd ? `第 ${rangeStart} 行` : `第 ${rangeStart}–${rangeEnd} 行`);
</script>

<Modal
  title="选中行历史"
  titleId="line-history-title"
  icon="history"
  size="xl"
  width="min(1180px, calc(100vw - 32px))"
  fill
  task="lineHistory"
  description={`${filePath} · ${rangeLabel}${rev ? ` · 基线 ${shortOid(rev)}` : ""}`}
  {returnFocus}
  {onClose}
>
  <div class="lh-shell">
    <form class="lh-bar" onsubmit={applyRange} aria-label="行号区间">
      <span class="lh-file mono truncate" title={filePath}>
        <Icon name="file" size={13} />
        <span class="truncate">{filePath}</span>
      </span>
      {#if rev}
        <span class="chip" title={rev}>版本 {shortOid(rev)}</span>
      {/if}
      <span class="spacer"></span>
      <label class="lh-range-field">
        <span>起始行</span>
        <input
          type="number"
          min="1"
          class="input lh-num"
          aria-label="起始行号"
          title={loading ? "正在读取选中行历史…" : "输入起始行号（从 1 开始）"}
          bind:value={startInput}
          disabled={loading}
        />
      </label>
      <span class="lh-sep" aria-hidden="true">–</span>
      <label class="lh-range-field">
        <span>结束行</span>
        <input
          type="number"
          min="1"
          class="input lh-num"
          aria-label="结束行号"
          title={loading ? "正在读取选中行历史…" : "输入结束行号"}
          bind:value={endInput}
          disabled={loading}
        />
      </label>
      <button type="submit" class="btn btn-secondary btn-sm" title={loading ? "正在读取选中行历史…" : "按输入的起止行号重新查询"} disabled={loading}>
        <Icon name="search" size={13} />查询区间
      </button>
    </form>

    <div class="lh-body" aria-live="polite" aria-busy={loading}>
      {#if loading && !result}
        <div class="empty lh-state" role="status" data-line-history-state="loading">
          <span class="empty-icon"><span class="spinner"></span></span>
          <strong>正在追溯选中行历史</strong>
          <p>{filePath}（{rangeLabel}）</p>
        </div>
      {:else if errorInfo}
        <div class="lh-error-box" data-line-history-error={errorInfo.kind}>
          <div class={`callout ${errorInfo.kind === "range" ? "warn" : "error"}`} role="alert">
            <Icon name={errorInfo.kind === "range" ? "alert" : "alert-circle"} size={15} />
            <div class="callout-body">
              <strong>
                {errorInfo.kind === "range"
                  ? "参数或行号范围无效"
                  : errorInfo.kind === "unsupported"
                    ? "远端组件暂不支持选区行历史"
                    : "读取选区行历史失败"}
              </strong>
              <p>{errorInfo.message}</p>
            </div>
          </div>
          <div class="lh-error-actions">
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(limit)}>
              <Icon name="refresh" size={13} />重试
            </button>
          </div>
        </div>
      {:else if result && result.entries.length === 0}
        <div class="empty lh-state" data-line-history-state="empty">
          <span class="empty-icon"><Icon name="history" size={22} /></span>
          <strong>该行区间没有匹配的历史记录</strong>
          <p>请检查文件是否已提交，或调整上方的起止行号区间重试。</p>
        </div>
      {:else if result}
        <div class="lh-list" role="list" aria-label="选中行演进提交">
          {#each result.entries as entry (entry.commit.oid)}
            <article class="lh-entry" role="listitem" data-line-history-oid={entry.commit.oid}>
              <header class="lh-entry-head">
                <div class="lh-entry-main">
                  <strong class="lh-entry-summary truncate" title={entry.commit.summary}>{entry.commit.summary || "（无提交说明）"}</strong>
                  <span class="lh-entry-meta">
                    <code title={entry.commit.oid}>{shortOid(entry.commit.oid)}</code>
                    <span>·</span>
                    <span>{entry.commit.authorName}</span>
                    <span>·</span>
                    <time title={formatAuthoredAt(entry.commit.authoredAt)}>{relativeTime(entry.commit.authoredAt)}</time>
                    {#if entry.filePath && entry.filePath !== filePath}
                      <span class="chip" title={`当时路径：${entry.filePath}`}>路径 {entry.filePath}</span>
                    {/if}
                  </span>
                </div>
                <div class="lh-entry-actions">
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    title="复制此提交的片段差异"
                    onclick={() => void copyPatch(entry)}
                  >
                    <Icon name="copy" size={12} />复制片段
                  </button>
                  {#if onOpenCommit}
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      onclick={() => {
                        onOpenCommit?.(entry.commit.oid);
                        onClose();
                      }}
                    >
                      <Icon name="commit" size={12} />查看完整提交
                    </button>
                  {/if}
                </div>
              </header>
              {#if entry.lines.length > 0}
                <div class="lh-diff" role="region" aria-label={`${shortOid(entry.commit.oid)} 的片段差异`}>
                  {#each entry.lines as line, idx (idx)}
                    <div class={`lh-diff-line ${line.kind}`}>
                      <span class="lh-no">{line.oldNo ?? ""}</span>
                      <span class="lh-no">{line.newNo ?? ""}</span>
                      <span class="lh-text">{line.text}</span>
                    </div>
                  {/each}
                </div>
              {:else if entry.patch}
                <pre class="lh-patch">{entry.patch}</pre>
              {/if}
            </article>
          {/each}
          {#if result.hasMore}
            <div class="lh-more">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                title={loading ? "正在读取更多提交…" : "加载更早的选中行历史提交"}
                disabled={loading}
                onclick={() => void load(Math.min(100, limit + 20))}
              >
                {#if loading}<span class="spinner"></span>{:else}<Icon name="chevron-down" size={13} />{/if}
                加载更多提交
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </div>

  {#snippet footer()}
    <span class="hint" title="底层按行号区间追溯历史（git log -L）">
      <Icon name="info" size={13} />
      <span>只读行历史演进视图，不修改工作区、暂存区或当前分支。</span>
    </span>
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" onclick={onClose}>关闭</button>
  {/snippet}
</Modal>

<style>
  .lh-shell {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--surface);
  }
  .lh-bar {
    flex: none;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
    padding: var(--space-8) var(--space-12);
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
  }
  .lh-file {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
    max-width: 420px;
    color: var(--fg);
    font-size: var(--text-sm);
  }
  .lh-range-field {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }
  .lh-num {
    width: 76px;
    height: var(--control-height-sm);
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .lh-sep {
    color: var(--fg-subtle);
    font-size: var(--text-xs);
  }
  .lh-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: var(--space-12);
    display: flex;
    flex-direction: column;
  }
  .lh-state {
    flex: 1;
    border-radius: var(--radius);
    background: var(--surface-2);
  }
  .lh-error-box {
    max-width: 560px;
    margin: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .lh-error-actions {
    display: flex;
    gap: var(--space-8);
  }
  .lh-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .lh-entry {
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--border);
    overflow: hidden;
  }
  .lh-entry-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-8);
    padding: var(--space-8) var(--space-12);
    background: var(--surface-2);
    border-bottom: 1px solid var(--border);
  }
  .lh-entry-main {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
    flex: 1 1 280px;
  }
  .lh-entry-summary {
    font-size: var(--text-sm);
    color: var(--fg);
  }
  .lh-entry-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
  }
  .lh-entry-meta code {
    font-family: var(--mono);
    color: var(--accent-text);
  }
  .lh-entry-actions {
    display: flex;
    align-items: center;
    gap: var(--space-6);
  }
  .lh-diff {
    font-family: var(--mono);
    font-size: var(--code-font-size);
    line-height: var(--leading-normal);
    overflow-x: auto;
  }
  .lh-diff-line {
    display: grid;
    grid-template-columns: 44px 44px minmax(0, 1fr);
    gap: var(--space-6);
    padding: 0 var(--space-8);
    white-space: pre;
  }
  .lh-diff-line.add {
    background: var(--add-bg);
    color: var(--add-fg);
  }
  .lh-diff-line.del {
    background: var(--del-bg);
    color: var(--del-fg);
  }
  .lh-diff-line.hunk {
    background: var(--hunk-bg);
    color: var(--hunk-fg);
  }
  .lh-no {
    text-align: right;
    color: var(--fg-subtle);
    user-select: none;
    font-size: var(--code-gutter-font-size);
  }
  .lh-text {
    white-space: pre;
  }
  .lh-patch {
    margin: 0;
    padding: var(--space-8) var(--space-12);
    font-family: var(--mono);
    font-size: var(--code-font-size);
    overflow-x: auto;
    color: var(--fg);
  }
  .lh-more {
    display: flex;
    justify-content: center;
    padding: var(--space-4) 0;
  }
</style>
