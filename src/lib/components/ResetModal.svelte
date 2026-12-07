<script lang="ts">
  import { onMount, tick } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid } from "../history";
  import type { OpenedRepository, ResetMode, ResetPreview, ResetResult } from "../types";
  import { BUSY_REASON } from "../ui";
  import CommitBriefList from "./CommitBriefList.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * 受保护任意提交重置（R1）：
   * - 支持 --soft / --mixed / --hard 切换与只读预览；
   * - 展示目标提交摘要、当前分支名、预计不再包含/带入的提交，以及暂存/工作区/未跟踪文件影响；
   * - 选择 --hard 且存在未提交的已跟踪改动时，强制要求二次强确认（显式勾选风险确认）；
   * - 只在当前仓库执行，不自动推送；若预览后分支/HEAD/脏态变化，拦截并提示重新预览。
   */
  interface Props {
    opened: OpenedRepository;
    target: string;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    onDone: (result: ResetResult) => void;
    onGeneration?: (generation: number) => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    target,
    disabled,
    nextId,
    onClose,
    onDone,
    onGeneration,
    returnFocus = null,
  }: Props = $props();

  const MODES: readonly {
    id: ResetMode;
    flag: string;
    label: string;
    summary: string;
    detail: string;
  }[] = [
    {
      id: "soft",
      flag: "--soft",
      label: "软重置",
      summary: "保留暂存区与工作区改动",
      detail: "仅移动分支指针，回退提交的差异与既有改动保留在暂存区与工作区。",
    },
    {
      id: "mixed",
      flag: "--mixed",
      label: "混合重置",
      summary: "保留工作区改动，清空暂存区",
      detail: "移动分支指针并重置暂存区，工作区文件保持不变，需重新暂存后提交。",
    },
    {
      id: "hard",
      flag: "--hard",
      label: "硬重置",
      summary: "重置暂存区与工作区至目标提交",
      detail: "将分支、暂存区与工作区全部重置为目标提交；未提交的已跟踪改动将被永久丢弃。",
    },
  ];

  let mode = $state<ResetMode>("mixed");
  let preview = $state<ResetPreview | null>(null);
  let loading = $state(false);
  let working = $state(false);
  let confirmingDirtyHard = $state(false);
  let dirtyHardAck = $state(false);
  let failure = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let confirmEl = $state<HTMLElement | null>(null);

  let seenGeneration = 0;
  let previewSerial = 0;

  let blocked = $derived(disabled || loading || working);
  let hasDirtyTracked = $derived(
    Boolean(preview && (preview.hasDirtyTracked || preview.stagedCount > 0 || preview.unstagedCount > 0)),
  );
  let needsDirtyHardConfirm = $derived(mode === "hard" && hasDirtyTracked);
  let totalTrackedDirty = $derived((preview?.stagedCount ?? 0) + (preview?.unstagedCount ?? 0));

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  function selectMode(next: ResetMode) {
    if (working) return;
    mode = next;
    confirmingDirtyHard = false;
    dirtyHardAck = false;
    failure = null;
  }

  async function loadPreview(retried = false) {
    const path = opened.summary.path;
    const rev = target;
    const serial = ++previewSerial;
    loading = true;
    failure = null;
    try {
      const next = await api.resetPreview(path, rev, currentGeneration(), nextId());
      if (serial !== previewSerial || opened.summary.path !== path) return;
      preview = next;
      noteGeneration(next.generation);
    } catch (error) {
      if (serial !== previewSerial || opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if ((normalized.code === "stale" || normalized.code === "stale_state") && !retried) {
        loading = false;
        await loadPreview(true);
        return;
      }
      preview = null;
      failure = normalized.message;
    } finally {
      if (serial === previewSerial) loading = false;
    }
  }

  async function requestExecute() {
    const checked = preview;
    if (!checked || !checked.canReset || !checked.branch || !checked.headOid || blocked) return;
    if (needsDirtyHardConfirm && !confirmingDirtyHard) {
      confirmingDirtyHard = true;
      dirtyHardAck = false;
      failure = null;
      await tick();
      confirmEl?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    if (confirmingDirtyHard && !dirtyHardAck) return;
    await executeReset(checked);
  }

  async function executeReset(checked: ResetPreview) {
    if (!checked.branch || !checked.headOid) return;
    working = true;
    failure = null;
    notice = null;
    let shouldReload = false;
    try {
      const result = await api.resetBranch(
        opened.summary.path,
        checked.target,
        mode,
        checked.branch,
        checked.headOid,
        mode === "hard" && confirmingDirtyHard && dirtyHardAck,
        checked.generation,
        nextId(),
      );
      noteGeneration(result.generation);
      onDone(result);
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "dirty_hard_confirmation_required") {
        // 写锁内检测到未提交改动：不能静默跳过二次强确认，重读预览并要求显式确认。
        confirmingDirtyHard = true;
        dirtyHardAck = false;
        shouldReload = true;
        notice = "检测到工作区或暂存区存在未提交改动，执行 --hard 前必须完成二次强确认。";
      } else if (
        normalized.code === "stale" ||
        normalized.code === "stale_state" ||
        normalized.code === "reset_head_changed" ||
        normalized.code === "reset_branch_changed"
      ) {
        confirmingDirtyHard = false;
        dirtyHardAck = false;
        shouldReload = true;
        notice = "仓库在预览后已发生变化，本次未执行重置。已重新读取预览，请核对后再确认。";
      } else {
        failure = normalized.message;
      }
    } finally {
      working = false;
    }
    if (shouldReload) {
      await loadPreview();
    }
  }

  function modeImpactText(currentMode: ResetMode, currentPreview: ResetPreview): string {
    const dirtySummary = `已暂存 ${currentPreview.stagedCount} 个、未暂存 ${currentPreview.unstagedCount} 个、未跟踪 ${currentPreview.untrackedCount} 个`;
    if (currentMode === "soft") {
      return `保留暂存区与工作区改动（当前：${dirtySummary}），被移动提交的改动将汇总到暂存区；未跟踪文件不受影响。`;
    }
    if (currentMode === "mixed") {
      return `清空暂存区并保留工作区文件内容（当前：${dirtySummary}），所有差异转为未暂存状态；未跟踪文件不受影响。`;
    }
    if (hasDirtyTracked) {
      return `暂存区与工作区的全部已跟踪改动（${totalTrackedDirty} 处）将被永久丢弃且无法从操作记录找回；未跟踪文件（${currentPreview.untrackedCount} 个）不会被删除。`;
    }
    return `当前没有未提交的已跟踪改动；暂存区与工作区将直接对齐到目标提交，未跟踪文件（${currentPreview.untrackedCount} 个）不受影响。`;
  }

  onMount(() => {
    void loadPreview();
  });

  $effect(() => {
    void opened.summary.path;
    void target;
    confirmingDirtyHard = false;
    dirtyHardAck = false;
  });

  let primaryLabel = $derived.by(() => {
    const short = preview ? shortOid(preview.target) : shortOid(target);
    if (mode === "hard") {
      return needsDirtyHardConfirm ? `硬重置到 ${short}…` : `确认硬重置到 ${short}`;
    }
    if (mode === "soft") return `软重置到 ${short}`;
    return `混合重置到 ${short}`;
  });
</script>

<Modal
  title="重置当前分支"
  titleId="reset-modal-title"
  icon="undo"
  size="lg"
  task="reset"
  description="将当前分支移动到指定提交，仅作用于当前仓库，不会自动推送。"
  locked={working}
  lockedAction="重置"
  {returnFocus}
  {onClose}
>
  {#if loading && !preview}
    <p class="reset-loading" role="status"><span class="spinner"></span>正在读取重置预览…</p>
  {:else if preview}
    <div class="reset-body" data-reset-preview>
      <dl class="reset-facts" aria-label="重置目标概览">
        <div>
          <dt>当前分支</dt>
          <dd class="truncate" title={preview.branch ?? undefined}>{preview.branch ?? "（游离 HEAD）"}</dd>
        </div>
        {#if preview.headOid}
          <div>
            <dt>当前提交</dt>
            <dd title={`${preview.headOid}\n${preview.headSummary ?? ""}`}>
              <code>{shortOid(preview.headOid)}</code>
              {#if preview.headSummary}<span class="reset-summary truncate">{preview.headSummary}</span>{/if}
            </dd>
          </div>
        {/if}
        <div>
          <dt>目标提交</dt>
          <dd title={`${preview.target}\n${preview.targetSummary}`}>
            <code>{shortOid(preview.target)}</code>
            <span class="reset-summary truncate">{preview.targetSummary || "（无提交说明）"}</span>
            <span class="reset-meta">{preview.targetAuthorName} · {formatAuthoredAt(preview.targetAuthoredAt)}</span>
          </dd>
        </div>
      </dl>

      {#if !preview.canReset}
        <div class="callout warn" role="alert" data-reset-blocker={preview.blocker ?? "blocked"}>
          <Icon name="alert" size={15} />
          <span>{preview.note}</span>
        </div>
      {:else}
        <section class="reset-section" aria-label="选择重置模式">
          <div class="reset-mode-grid" role="radiogroup" aria-label="重置模式">
            {#each MODES as item (item.id)}
              <button
                type="button"
                role="radio"
                class="reset-mode-card"
                class:danger={item.id === "hard"}
                aria-checked={mode === item.id}
                data-reset-mode={item.id}
                title={working ? BUSY_REASON : `${item.label}（${item.flag}）：${item.summary}`}
                disabled={working}
                onclick={() => selectMode(item.id)}
              >
                <div class="reset-mode-head">
                  <strong>{item.label}</strong>
                  <code>{item.flag}</code>
                </div>
                <span class="reset-mode-summary">{item.summary}</span>
                <span class="reset-mode-detail">{item.detail}</span>
              </button>
            {/each}
          </div>
        </section>

        <section class="reset-impact" aria-label="工作区与暂存区影响" data-reset-impact={mode}>
          <div class={`callout ${mode === "hard" && hasDirtyTracked ? "warn" : "info"}`} role="status">
            <Icon name={mode === "hard" && hasDirtyTracked ? "alert" : "info"} size={15} />
            <span>{modeImpactText(mode, preview)}</span>
          </div>
          {#if preview.stagedCount > 0 || preview.unstagedCount > 0 || preview.untrackedCount > 0}
            <div class="reset-file-buckets">
              {#if preview.stagedCount > 0}
                <div class="reset-bucket">
                  <span class="reset-bucket-head">已暂存（{preview.stagedCount}）</span>
                  <ul aria-label="已暂存文件">
                    {#each preview.stagedPaths.slice(0, 8) as path (path)}
                      <li class="truncate" title={path}>{path}</li>
                    {/each}
                    {#if preview.stagedCount > 8}<li class="more">还有 {preview.stagedCount - 8} 个文件…</li>{/if}
                  </ul>
                </div>
              {/if}
              {#if preview.unstagedCount > 0}
                <div class="reset-bucket">
                  <span class="reset-bucket-head">未暂存（{preview.unstagedCount}）</span>
                  <ul aria-label="未暂存文件">
                    {#each preview.unstagedPaths.slice(0, 8) as path (path)}
                      <li class="truncate" title={path}>{path}</li>
                    {/each}
                    {#if preview.unstagedCount > 8}<li class="more">还有 {preview.unstagedCount - 8} 个文件…</li>{/if}
                  </ul>
                </div>
              {/if}
              {#if preview.untrackedCount > 0}
                <div class="reset-bucket">
                  <span class="reset-bucket-head">未跟踪（{preview.untrackedCount}，保留）</span>
                  <ul aria-label="未跟踪文件">
                    {#each preview.untrackedPaths.slice(0, 6) as path (path)}
                      <li class="truncate" title={path}>{path}</li>
                    {/each}
                    {#if preview.untrackedCount > 6}<li class="more">还有 {preview.untrackedCount - 6} 个文件…</li>{/if}
                  </ul>
                </div>
              {/if}
            </div>
          {/if}
        </section>

        <section class="reset-commits" aria-label="受影响的提交">
          <CommitBriefList
            label="重置后当前分支不再包含的提交"
            commits={preview.dropped}
            truncated={preview.droppedTruncated}
            tone="danger"
            empty="没有：当前分支的提交都会保留。"
          />
          {#if preview.recovered.length > 0}
            <CommitBriefList
              label="重置后将带入的提交"
              commits={preview.recovered}
              truncated={preview.recoveredTruncated}
              tone="success"
              empty="没有新增带入的提交。"
            />
          {/if}
        </section>
      {/if}
    </div>
  {/if}

  {#if confirmingDirtyHard && preview && mode === "hard"}
    <div class="reset-hard-confirm" role="alert" data-reset-hard-confirm bind:this={confirmEl}>
      <div class="reset-hard-confirm-head">
        <Icon name="alert" size={16} />
        <strong>二次强确认：即将永久丢弃未提交的改动</strong>
      </div>
      <p>
        当前工作区或暂存区共有 <strong>{totalTrackedDirty}</strong> 处已跟踪未提交改动（已暂存 {preview.stagedCount}、未暂存 {preview.unstagedCount}）。
        执行 <code>git reset --hard {shortOid(preview.target)}</code> 后，这些未提交内容将被立即丢弃且<strong>无法从操作记录（Reflog）找回</strong>。
      </p>
      <label class="reset-hard-ack">
        <input
          type="checkbox"
          class="checkbox"
          bind:checked={dirtyHardAck}
          title={working ? BUSY_REASON : "勾选确认了解 --hard 将永久丢弃未提交改动"}
          disabled={working}
          data-reset-hard-ack
        />
        <span>我已了解未提交的已跟踪改动将被永久丢弃且无法找回</span>
      </label>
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
    <button
      type="button"
      class="btn btn-ghost"
      title={disabled ? BUSY_REASON : "按当前仓库状态重新预览"}
      disabled={blocked}
      onclick={() => void loadPreview()}
    >
      <Icon name="refresh" size={14} />重新预览
    </button>
    <span class="spacer"></span>
    {#if confirmingDirtyHard && mode === "hard"}
      <button
        type="button"
        class="btn btn-secondary"
        title={working ? BUSY_REASON : undefined}
        disabled={working}
        onclick={() => {
          confirmingDirtyHard = false;
          dirtyHardAck = false;
        }}
      >返回</button>
      <button
        type="button"
        class="btn btn-danger"
        data-reset-hard-submit
        title={disabled ? BUSY_REASON : !dirtyHardAck ? "请先勾选上方风险确认" : undefined}
        disabled={blocked || !preview?.canReset || !dirtyHardAck}
        onclick={() => void requestExecute()}
      >
        {#if working}<span class="spinner"></span>{:else}<Icon name="alert" size={14} />{/if}
        确认硬重置并丢弃改动
      </button>
    {:else}
      <button type="button" class="btn btn-secondary" title={working ? BUSY_REASON : undefined} disabled={working} onclick={onClose}>取消</button>
      <button
        type="button"
        class={`btn ${mode === "hard" ? "btn-danger" : "btn-primary"}`}
        data-reset-submit
        title={disabled ? BUSY_REASON : !preview?.canReset ? (preview?.note ?? "等待预览完成") : undefined}
        disabled={blocked || !preview?.canReset}
        onclick={() => void requestExecute()}
      >
        {#if working}<span class="spinner"></span>{:else}<Icon name="undo" size={14} />{/if}
        {primaryLabel}
      </button>
    {/if}
  {/snippet}
</Modal>

<style>
  .reset-loading {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-16);
    color: var(--fg-muted);
    font-size: var(--text-sm);
  }
  .reset-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    max-height: min(62vh, 520px);
    overflow: auto;
    padding-right: var(--space-2);
  }
  .reset-facts {
    display: grid;
    gap: var(--space-6);
    margin: 0;
    padding: var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    font-size: var(--text-xs);
  }
  .reset-facts > div {
    display: grid;
    grid-template-columns: 5.5em minmax(0, 1fr);
    align-items: center;
    gap: var(--space-8);
  }
  .reset-facts dt {
    color: var(--fg-subtle);
  }
  .reset-facts dd {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
    margin: 0;
    color: var(--fg);
  }
  .reset-facts code {
    flex: none;
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .reset-summary {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--fg);
  }
  .reset-meta {
    flex: none;
    color: var(--fg-subtle);
    font-size: var(--text-xs);
  }
  .reset-mode-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--space-8);
  }
  .reset-mode-card {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    padding: var(--space-12);
    border: 1px solid var(--control-border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--fg);
    text-align: left;
    cursor: pointer;
    transition: var(--transition-interactive);
  }
  .reset-mode-card:hover:not(:disabled) {
    border-color: var(--control-border-hover);
    background: var(--hover);
  }
  .reset-mode-card[aria-checked="true"] {
    border-color: var(--accent);
    background: var(--accent-softer);
    box-shadow: var(--focus-ring);
  }
  .reset-mode-card.danger[aria-checked="true"] {
    border-color: var(--danger);
    background: var(--danger-soft);
  }
  .reset-mode-card:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }
  .reset-mode-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-6);
  }
  .reset-mode-head strong {
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
  }
  .reset-mode-head code {
    padding: 0 var(--space-4);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .reset-mode-card.danger .reset-mode-head code {
    background: var(--danger-soft);
    color: var(--danger-text);
  }
  .reset-mode-summary {
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--fg);
  }
  .reset-mode-detail {
    font-size: var(--text-xs);
    color: var(--fg-muted);
    line-height: var(--leading-normal);
  }
  .reset-impact,
  .reset-commits {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }
  .reset-file-buckets {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: var(--space-8);
  }
  .reset-bucket {
    padding: var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .reset-bucket-head {
    display: block;
    margin-bottom: var(--space-4);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
  }
  .reset-bucket ul {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg);
  }
  .reset-bucket li.more {
    font-family: var(--font);
    color: var(--fg-subtle);
  }
  .reset-hard-confirm {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    margin-top: var(--space-12);
    padding: var(--space-12);
    border-radius: var(--radius);
    background: var(--danger-soft);
    border: 1px solid var(--danger);
    color: var(--danger-text);
    font-size: var(--text-sm);
  }
  .reset-hard-confirm-head {
    display: flex;
    align-items: center;
    gap: var(--space-6);
  }
  .reset-hard-confirm p {
    margin: 0;
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    color: var(--fg);
  }
  .reset-hard-ack {
    display: inline-flex;
    align-items: center;
    gap: var(--space-8);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--fg);
    cursor: pointer;
  }
  @media (max-width: 780px) {
    .reset-mode-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
