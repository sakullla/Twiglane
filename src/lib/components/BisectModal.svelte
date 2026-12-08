<script lang="ts">
  import { onMount, untrack } from "svelte";
  import * as apiModule from "../api";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid } from "../history";
  import { operationCaption } from "../resolve";
  import type { BisectActionResult, HistoryCommit, OpenedRepository } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  const { api } = apiModule;

  /**
   * 可视化 Git Bisect 启动向导（R3）：
   * - 选择已知的坏提交（Bad，默认当前 HEAD）与好提交（Good）；
   * - 支持从当前分支近期提交列表中一键挑选或手动输入任意提交标识（Hash / 分支 / 标签 / HEAD~N）；
   * - 启动前拦截脏工作区、进行中操作、无提交空仓、相同好坏提交与旧版 SSH 远端缺失能力。
   */
  interface Props {
    opened: OpenedRepository;
    /** 预填的坏提交（默认当前 HEAD）。 */
    initialBad?: string | null;
    /** 预填的好提交（如从历史右键「从这里开始二分排查…」传入）。 */
    initialGood?: string | null;
    /** 写入锁定。 */
    disabled: boolean;
    /** 仓库当前进行中的操作（none / merge / rebase / bisect 等）。 */
    operation?: string | null;
    nextId: () => number;
    onClose: () => void;
    onStarted: (result: BisectActionResult) => void;
    onGeneration?: (generation: number) => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    initialBad = null,
    initialGood = null,
    disabled,
    operation = "none",
    nextId,
    onClose,
    onStarted,
    onGeneration,
    returnFocus = null,
  }: Props = $props();

  let badRev = $state(untrack(() => (initialBad?.trim() || opened.snapshot.branch.headOid || "HEAD")));
  let goodRev = $state(untrack(() => initialGood?.trim() || ""));
  let filterText = $state("");
  let commits = $state<HistoryCommit[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let working = $state(false);
  let failure = $state<string | null>(null);
  let notice = $state<string | null>(null);

  let seenGeneration = 0;

  function supportsBisectStart(path: string): boolean {
    const check = (apiModule as { remoteHasCapability?: (key: string, capability: string) => boolean }).remoteHasCapability;
    return typeof check === "function" ? check(path, "bisectStart") : true;
  }

  let canBisectStart = $derived(supportsBisectStart(opened.summary.path));

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  let hasDirtyTracked = $derived(
    opened.snapshot.files.some(
      (file) => file.unmerged || (!file.untracked && (file.staged !== "none" || file.unstaged !== "none")),
    ),
  );
  let ongoingOperation = $derived(Boolean(operation && operation !== "none"));
  let unborn = $derived(opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid);

  let blocker = $derived.by((): string | null => {
    if (!canBisectStart) {
      return "当前 SSH 远端组件版本过旧，缺少启动二分排查能力，请先升级远端组件。";
    }
    if (unborn) {
      return "当前仓库还没有提交，无法开始二分排查。";
    }
    if (ongoingOperation) {
      return `当前仓库${operationCaption(operation ?? "")}，请先完成或中止后再开始二分排查。`;
    }
    if (hasDirtyTracked) {
      return "工作区或暂存区存在未提交改动，开始二分排查前请先提交或临时保存（不会自动丢弃或暂存改动）。";
    }
    return null;
  });

  let badTrimmed = $derived(badRev.trim());
  let goodTrimmed = $derived(goodRev.trim());

  let inputProblem = $derived.by((): string | null => {
    if (!badTrimmed) return "请指定有问题的提交。";
    if (!goodTrimmed) return "请指定正常的提交。";
    if (badTrimmed === goodTrimmed) return "正常提交与有问题提交不能相同，请选择更早的正常提交。";
    return null;
  });

  let filteredCommits = $derived.by(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return commits;
    return commits.filter(
      (commit) =>
        commit.oid.toLowerCase().includes(q) ||
        commit.summary.toLowerCase().includes(q) ||
        commit.authorName.toLowerCase().includes(q),
    );
  });

  let badCommit = $derived(commits.find((commit) => commit.oid === badTrimmed) ?? null);
  let goodCommit = $derived(commits.find((commit) => commit.oid === goodTrimmed) ?? null);
  let blocked = $derived(disabled || working);
  let canSubmit = $derived(!blocked && !blocker && !inputProblem);

  async function loadCommits(retried = false) {
    if (typeof api.historyPage !== "function") return;
    const path = opened.summary.path;
    loading = true;
    loadError = null;
    try {
      const page = await api.historyPage(path, "", 0, currentGeneration(), nextId(), { scope: "current" });
      if (opened.summary.path !== path) return;
      commits = page.commits ?? [];
      noteGeneration(page.generation);
    } catch (error) {
      if (opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if ((normalized.code === "stale" || normalized.code === "stale_state") && !retried) {
        loading = false;
        await loadCommits(true);
        return;
      }
      loadError = normalized.message;
    } finally {
      loading = false;
    }
  }

  async function start() {
    if (!canSubmit) return;
    const path = opened.summary.path;
    working = true;
    failure = null;
    notice = null;
    let shouldReload = false;
    try {
      const result = await api.bisectStart(path, badTrimmed, goodTrimmed, currentGeneration(), nextId());
      if (opened.summary.path !== path) return;
      noteGeneration(result.generation);
      onStarted(result);
    } catch (error) {
      if (opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" || normalized.code === "stale_state") {
        shouldReload = true;
        notice = "仓库状态已更新，本次未启动二分排查。已重新读取提交列表，请核对后再开始。";
      } else {
        failure = normalized.message;
      }
    } finally {
      working = false;
    }
    if (shouldReload) {
      await loadCommits();
    }
  }

  function swapRefs() {
    if (working) return;
    const prevBad = badRev;
    badRev = goodRev;
    goodRev = prevBad;
    failure = null;
  }

  onMount(() => {
    void loadCommits();
  });
</script>

<Modal
  title="开始二分排查"
  titleId="bisect-modal-title"
  icon="bisect"
  size="lg"
  task="bisect"
  description="指定已知有问题的提交与更早正常的提交，系统将通过二分检出候选提交定位首次引入回归的提交。"
  locked={working}
  lockedAction="启动二分排查"
  {returnFocus}
  {onClose}
>
  {#if blocker}
    <div class="callout warn" role="alert" data-bisect-blocker>
      <Icon name="alert" size={15} />
      <span>{blocker}</span>
    </div>
  {/if}

  <div class="bisect-form">
    <div class="modal-section-card bisect-pair-card">
      <div class="bisect-pair">
        <label class="bisect-field">
          <span class="bisect-field-head">
            <span class="bisect-tag bad" title="对应 git bisect bad">有问题提交</span>
            {#if opened.snapshot.branch.headOid && badTrimmed !== opened.snapshot.branch.headOid}
              <button
                type="button"
                class="btn btn-ghost btn-xs"
                disabled={working}
                title={working ? BUSY_REASON : "将有问题提交设为当前 HEAD"}
                onclick={() => { badRev = opened.snapshot.branch.headOid ?? "HEAD"; failure = null; }}
              >设为当前提交</button>
            {/if}
          </span>
          <input
            class="input"
            type="text"
            spellcheck="false"
            autocomplete="off"
            aria-label="有问题提交"
            placeholder="输入提交哈希、分支或 HEAD"
            data-bisect-bad-input
            disabled={working || Boolean(blocker)}
            title={working ? BUSY_REASON : blocker ?? "输入已知有问题的提交标识（git bisect bad）"}
            bind:value={badRev}
            oninput={() => { failure = null; }}
          />
          {#if badCommit}
            <span class="bisect-picked truncate" title={badCommit.summary}>
              <code>{shortOid(badCommit.oid)}</code> {badCommit.summary}
            </span>
          {/if}
        </label>

        <button
          type="button"
          class="icon-btn bisect-swap"
          aria-label="互换正常提交与有问题提交"
          title="互换正常提交与有问题提交"
          disabled={working || Boolean(blocker)}
          onclick={swapRefs}
        >
          <Icon name="swap" size={15} />
        </button>

        <label class="bisect-field">
          <span class="bisect-field-head">
            <span class="bisect-tag good" title="对应 git bisect good">正常提交</span>
          </span>
          <input
            class="input"
            type="text"
            spellcheck="false"
            autocomplete="off"
            aria-label="正常提交"
            placeholder="选择下方历史提交或输入提交哈希 / 标签"
            data-autofocus
            data-bisect-good-input
            disabled={working || Boolean(blocker)}
            title={working ? BUSY_REASON : blocker ?? "输入更早正常的提交标识（git bisect good）"}
            bind:value={goodRev}
            oninput={() => { failure = null; }}
          />
          {#if goodCommit}
            <span class="bisect-picked truncate" title={goodCommit.summary}>
              <code>{shortOid(goodCommit.oid)}</code> {goodCommit.summary}
            </span>
          {/if}
        </label>
      </div>
    </div>

    {#if inputProblem && !blocker && (badTrimmed || goodTrimmed)}
      <p class="bisect-validation" role="status" data-bisect-validation>
        <Icon name="info" size={13} />
        <span>{inputProblem}</span>
      </p>
    {/if}

    <section class="modal-section bisect-picker" aria-label="从当前分支提交中选择">
      <div class="modal-section-head bisect-picker-head">
        <span class="modal-section-title">从近期提交中快速选取</span>
        <input
          class="input bisect-filter"
          type="search"
          aria-label="筛选近期提交"
          placeholder="按提交说明、作者或哈希筛选…"
          disabled={working}
          title={working ? BUSY_REASON : "按提交说明、作者或哈希筛选"}
          bind:value={filterText}
        />
      </div>
      {#if loading && commits.length === 0}
        <p class="modal-loading-inline" role="status"><span class="spinner"></span>正在读取当前分支提交…</p>
      {:else if loadError}
        <div class="callout warn" role="status">
          <Icon name="alert" size={14} />
          <span>读取提交列表失败（仍可手动输入提交标识）：{loadError}</span>
        </div>
      {:else if filteredCommits.length === 0}
        <div class="modal-state"><p>没有匹配的提交。</p></div>
      {:else}
        <ul class="bisect-commit-list" aria-label="候选提交列表">
          {#each filteredCommits as commit (commit.oid)}
            {@const isBad = commit.oid === badTrimmed}
            {@const isGood = commit.oid === goodTrimmed}
            <li class="bisect-commit-row" class:is-bad={isBad} class:is-good={isGood} data-bisect-commit={commit.oid}>
              <div class="bisect-commit-info">
                <code class="bisect-oid">{shortOid(commit.oid)}</code>
                <span class="bisect-summary truncate" title={commit.summary}>{commit.summary || "（无提交说明）"}</span>
                <span class="bisect-meta">{commit.authorName} · {formatAuthoredAt(commit.authoredAt)}</span>
              </div>
              <div class="bisect-commit-actions">
                <button
                  type="button"
                  class={`btn btn-xs ${isBad ? "btn-danger" : "btn-ghost"}`}
                  aria-pressed={isBad}
                  disabled={working || Boolean(blocker)}
                  title={working ? BUSY_REASON : blocker ?? `将 ${shortOid(commit.oid)} 设为有问题提交`}
                  onclick={() => { badRev = commit.oid; failure = null; }}
                >有问题</button>
                <button
                  type="button"
                  class={`btn btn-xs ${isGood ? "btn-primary" : "btn-secondary"}`}
                  aria-pressed={isGood}
                  disabled={working || Boolean(blocker)}
                  title={working ? BUSY_REASON : blocker ?? `将 ${shortOid(commit.oid)} 设为正常提交`}
                  onclick={() => { goodRev = commit.oid; failure = null; }}
                >正常</button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>

  {#if notice && !failure}
    <div class="callout info" role="status">
      <Icon name="info" size={15} />
      <span>{notice}</span>
    </div>
  {/if}
  {#if failure}
    <div class="callout error" role="alert" data-bisect-error>
      <Icon name="alert-circle" size={15} />
      <span>{failure}</span>
    </div>
  {/if}

  {#snippet footer()}
    <button type="button" class="btn btn-secondary" disabled={working} title={working ? BUSY_REASON : "取消并关闭"} onclick={onClose}>取消</button>
    <button
      type="button"
      class="btn btn-primary"
      data-bisect-start-submit
      disabled={!canSubmit}
      title={disabled ? BUSY_REASON : blocker ?? inputProblem ?? "开始二分排查"}
      onclick={() => void start()}
    >
      {#if working}<span class="spinner"></span>{:else}<Icon name="bisect" size={14} />{/if}
      开始二分排查
    </button>
  {/snippet}
</Modal>

<style>
  .bisect-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    min-width: 0;
  }
  .bisect-pair {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    gap: var(--space-8);
    align-items: start;
  }
  .bisect-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-width: 0;
  }
  .bisect-field-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-6);
    min-height: 22px;
  }
  .bisect-tag {
    display: inline-flex;
    align-items: center;
    padding: 0 var(--space-6);
    border-radius: var(--radius-xs);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    line-height: 20px;
  }
  .bisect-tag.bad {
    background: var(--danger-soft);
    color: var(--danger-text);
  }
  .bisect-tag.good {
    background: var(--success-soft);
    color: var(--success-text);
  }
  .bisect-swap {
    margin-top: 26px;
  }
  .bisect-picked {
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .bisect-picked code,
  .bisect-oid {
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }
  .bisect-validation {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    margin: 0;
    font-size: var(--text-xs);
    color: var(--warning-text);
  }
  .bisect-picker {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    min-width: 0;
  }
  .bisect-picker-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }
  .bisect-filter {
    width: 240px;
    max-width: 60%;
    height: var(--control-height-sm);
    font-size: var(--text-xs);
  }
  .bisect-commit-list {
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 240px;
    overflow: auto;
    border-radius: var(--radius);
    box-shadow: inset 0 0 0 1px var(--border);
    background: var(--surface);
  }
  .bisect-commit-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-8);
    min-width: 0;
  }
  .bisect-commit-row + .bisect-commit-row {
    border-top: 1px solid var(--border);
  }
  .bisect-commit-row.is-bad {
    background: var(--danger-soft);
  }
  .bisect-commit-row.is-good {
    background: var(--success-softer);
  }
  .bisect-commit-info {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
    flex: 1;
  }
  .bisect-summary {
    font-size: var(--text-sm);
    color: var(--fg);
    min-width: 0;
    flex: 1;
  }
  .bisect-meta {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    white-space: nowrap;
  }
  .bisect-commit-actions {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    flex-shrink: 0;
  }
  @media (max-width: 640px) {
    .bisect-pair {
      grid-template-columns: minmax(0, 1fr);
    }
    .bisect-swap {
      margin-top: 0;
      justify-self: center;
    }
    .bisect-meta {
      display: none;
    }
  }
</style>
