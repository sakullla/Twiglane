<script module lang="ts">
  import type { AmendOutcome, InteractiveRebaseResult, ReflogRestoreResult } from "../types";

  export type QuickRewriteMode = "reword" | "drop";

  export interface QuickRewriteCommit {
    oid: string;
    summary: string;
    parents: string[];
    authorName?: string;
    authoredAt?: number;
  }

  export type QuickRewriteOutcome =
    | { kind: "rebase"; result: InteractiveRebaseResult }
    | { kind: "amend"; result: AmendOutcome }
    | { kind: "dropHead"; result: ReflogRestoreResult };
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import * as apiModule from "../api";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid } from "../history";
  import { operationCaption } from "../resolve";
  import type { CommitDetail, InteractiveRebasePlan, OpenedRepository, RebaseStep } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  const { api } = apiModule;

  /**
   * 单提交快捷 Reword / Drop（R5）：
   * - 仅允许作用于当前分支尚未推送的普通本地提交；
   * - 强阻断已推送提交（永不放行 allowPublished，提示改用完整交互式变基）、合并提交、游离 HEAD、进行中操作、脏工作区及根提交 Drop；
   * - 非根提交通过 interactiveRebasePlan 校验并经 interactiveRebaseStart（allowPublished = false）执行；
   * - 丢弃最新未推送 HEAD（base..HEAD 仅 1 条提交）时安全复用 reflogRestore（reset --keep 到父提交）；
   * - 未推送根提交 HEAD 的 Reword 复用 amendCommit（includeStaged = false）。
   */
  interface Props {
    opened: OpenedRepository;
    commit: QuickRewriteCommit;
    mode: QuickRewriteMode;
    disabled: boolean;
    /** 仓库当前进行中的操作（none / merge / rebase / bisect 等）。 */
    operation?: string | null;
    nextId: () => number;
    onClose: () => void;
    onDone: (outcome: QuickRewriteOutcome) => void;
    /** 已推送提交被阻断时，可跳转到完整「交互式变基」弹窗。 */
    onOpenInteractiveRebase?: (base: string) => void;
    onGeneration?: (generation: number) => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    commit,
    mode,
    disabled,
    operation = "none",
    nextId,
    onClose,
    onDone,
    onOpenInteractiveRebase,
    onGeneration,
    returnFocus = null,
  }: Props = $props();

  let plan = $state<InteractiveRebasePlan | null>(null);
  let amendPreview = $state<AmendOutcome | null>(null);
  let detail = $state<CommitDetail | null>(null);
  let originalMessage = $state("");
  let messageDraft = $state("");
  let loading = $state(false);
  let working = $state(false);
  let failure = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let loadBlocker = $state<{ kind: string; text: string } | null>(null);

  let seenGeneration = 0;
  let loadSerial = 0;

  let isReword = $derived(mode === "reword");
  let isRoot = $derived(commit.parents.length === 0);
  let isMerge = $derived(commit.parents.length > 1);
  let baseOid = $derived(commit.parents[0] ?? null);
  let useRootAmend = $derived(isRoot && isReword && commit.oid === opened.snapshot.branch.headOid);

  function hasRemoteCapability(path: string, cap: string): boolean {
    const check = (apiModule as { remoteHasCapability?: (key: string, capability: string) => boolean }).remoteHasCapability;
    return typeof check === "function" ? check(path, cap) : true;
  }

  let hasDirtyTracked = $derived(
    opened.snapshot.files.some(
      (file) => file.unmerged || (!file.untracked && (file.staged !== "none" || file.unstaged !== "none")),
    ),
  );
  let ongoingOperation = $derived(Boolean(operation && operation !== "none"));
  let isDetached = $derived(opened.snapshot.branch.detached || !opened.snapshot.branch.name);
  let rootPublished = $derived(
    useRootAmend && Boolean(opened.snapshot.branch.upstream) && (opened.snapshot.branch.ahead ?? 0) === 0,
  );

  let staticBlocker = $derived.by((): { kind: string; text: string } | null => {
    const path = opened.summary.path;
    if (isDetached) {
      return { kind: "detached", text: "当前处于游离 HEAD 状态，不能快捷改写提交。请先切换到分支后再操作。" };
    }
    if (ongoingOperation) {
      return {
        kind: "operation",
        text: `当前仓库${operationCaption(operation ?? "")}，请先完成或中止后再${isReword ? "修改提交说明" : "丢弃提交"}。`,
      };
    }
    if (isMerge) {
      return {
        kind: "merge",
        text: `合并提交不能通过快捷方式${isReword ? "修改说明" : "丢弃"}，以免破坏合并历史结构。`,
      };
    }
    if (hasDirtyTracked) {
      return {
        kind: "dirty",
        text: "工作区或暂存区存在未提交的已跟踪改动，请先提交、临时保存或放弃后再操作。",
      };
    }
    if (isRoot && !isReword) {
      return {
        kind: "root_drop",
        text: "不能丢弃仓库的首个提交（根提交），丢弃将导致当前分支历史为空。",
      };
    }
    if (isRoot && !useRootAmend) {
      return {
        kind: "root_non_head",
        text: "快捷修改根提交说明仅支持当前 HEAD，请改用完整历史操作。",
      };
    }
    if (rootPublished) {
      return {
        kind: "published",
        text: "当前根提交已推送至远程，快捷改说明不支持改写已推送历史。",
      };
    }
    if (useRootAmend) {
      if (!hasRemoteCapability(path, "amendCommit")) {
        return { kind: "remote_unsupported", text: "当前 SSH 远端组件版本过旧，缺少修订提交能力，请先升级远端组件。" };
      }
    } else {
      if (!hasRemoteCapability(path, "interactiveRebasePlan") || !hasRemoteCapability(path, "interactiveRebaseStart")) {
        return { kind: "remote_unsupported", text: "当前 SSH 远端组件版本过旧，缺少交互式变基能力，请先升级远端组件。" };
      }
    }
    return null;
  });

  let effectiveBlocker = $derived(staticBlocker ?? loadBlocker);
  let subsequentCommits = $derived.by(() => {
    if (!plan) return [];
    const index = plan.commits.findIndex((item) => item.oid === commit.oid);
    return index >= 0 ? plan.commits.slice(index + 1) : [];
  });
  let dropHeadDirectly = $derived(
    !isReword && Boolean(plan && plan.commits.length === 1 && plan.commits[0].oid === commit.oid),
  );
  let trimmedDraft = $derived(messageDraft.trim());
  let messageUnchanged = $derived(isReword && trimmedDraft === originalMessage.trim());
  let messageEmpty = $derived(isReword && trimmedDraft.length === 0);

  let ready = $derived(useRootAmend ? Boolean(amendPreview?.eligible) : Boolean(plan));
  let blocked = $derived(disabled || loading || working);
  let submitDisabledReason = $derived.by((): string | null => {
    if (effectiveBlocker) return effectiveBlocker.text;
    if (disabled || working) return BUSY_REASON;
    if (loading || !ready) return "正在校验提交状态";
    if (dropHeadDirectly && !hasRemoteCapability(opened.summary.path, "reflogRestore")) {
      return "当前 SSH 远端组件版本过旧，缺少回退能力，请先升级远端组件。";
    }
    if (messageEmpty) return "提交说明不能为空";
    if (messageUnchanged) return "提交说明尚未修改";
    return null;
  });

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  async function load(retried = false) {
    if (staticBlocker) return;
    const path = opened.summary.path;
    const serial = ++loadSerial;
    loading = true;
    failure = null;
    loadBlocker = null;
    plan = null;
    amendPreview = null;
    detail = null;
    try {
      if (useRootAmend) {
        const headOid = opened.snapshot.branch.headOid ?? commit.oid;
        const outcome = await api.amendCommit(path, headOid, null, false, null, false, currentGeneration(), nextId());
        if (serial !== loadSerial || opened.summary.path !== path) return;
        noteGeneration(outcome.generation);
        amendPreview = outcome;
        if (!outcome.eligible) {
          loadBlocker = { kind: outcome.code || "blocked", text: outcome.note || "当前提交不满足快捷修改说明的条件。" };
          return;
        }
        const initial = outcome.message || commit.summary;
        originalMessage = initial;
        messageDraft = initial;
        return;
      }

      if (!baseOid) {
        loadBlocker = { kind: "no_base", text: "缺少父提交信息，无法构建改写计划。" };
        return;
      }

      const nextPlan = await api.interactiveRebasePlan(path, baseOid, currentGeneration(), nextId());
      if (serial !== loadSerial || opened.summary.path !== path) return;
      noteGeneration(nextPlan.generation);

      // 同步按需读取 commitDetail 以获取影响文件清单与完整说明兜底（失败不阻断主流程）。
      if (typeof api.commitDetail === "function") {
        void api
          .commitDetail(path, commit.oid, baseOid, Math.max(nextPlan.generation, currentGeneration()), nextId())
          .then((loadedDetail) => {
            if (serial !== loadSerial || opened.summary.path !== path) return;
            detail = loadedDetail;
            noteGeneration(loadedDetail.generation);
          })
          .catch(() => {
            // 仅少了文件清单预览，不阻断改写校验。
          });
      }

      if (nextPlan.published) {
        const refs = nextPlan.publishedRefs.length > 0 ? `（${nextPlan.publishedRefs.join("、")}）` : "";
        loadBlocker = {
          kind: "published",
          text: `该提交已推送至远程${refs}，快捷${isReword ? "改说明" : "丢弃"}不支持改写已推送历史。若确需改写，请显式使用「从这里交互式变基…」。`,
        };
        return;
      }

      const target = nextPlan.commits.find((item) => item.oid === commit.oid);
      if (!target) {
        loadBlocker = {
          kind: "not_in_range",
          text: "该提交不在当前分支 HEAD 的可改写祖先链中，无法快捷改写。",
        };
        return;
      }

      plan = nextPlan;
      const initial = target.message || commit.summary;
      originalMessage = initial;
      messageDraft = initial;
    } catch (error) {
      if (serial !== loadSerial || opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if ((normalized.code === "stale" || normalized.code === "stale_state") && !retried) {
        loading = false;
        await load(true);
        return;
      }
      loadBlocker = { kind: normalized.code || "blocked", text: normalized.message };
    } finally {
      if (serial === loadSerial) loading = false;
    }
  }

  async function submit() {
    if (submitDisabledReason || blocked) return;
    const path = opened.summary.path;
    const previewGen = useRootAmend ? (amendPreview?.generation ?? 0) : (plan?.generation ?? 0);
    if (opened.generation > previewGen) {
      notice = "仓库在预览后已发生变化，本次未改写提交。已重新读取最新状态，请核对后再确认。";
      await load();
      return;
    }
    working = true;
    failure = null;
    notice = null;
    let shouldReload = false;
    try {
      if (useRootAmend && amendPreview) {
        const result = await api.amendCommit(
          path,
          amendPreview.headOid ?? commit.oid,
          trimmedDraft,
          false,
          amendPreview.stagedToken,
          true,
          amendPreview.generation,
          nextId(),
        );
        if (opened.summary.path !== path) return;
        noteGeneration(result.generation);
        onDone({ kind: "amend", result });
        return;
      }

      const checked = plan;
      if (!checked) return;

      if (dropHeadDirectly) {
        const result = await api.reflogRestore(path, checked.base, checked.headOid, checked.generation, nextId());
        if (opened.summary.path !== path) return;
        noteGeneration(result.generation);
        onDone({ kind: "dropHead", result });
        return;
      }

      const steps: RebaseStep[] = checked.commits.map((item) => {
        if (item.oid !== commit.oid) return { oid: item.oid, action: "pick" };
        return isReword
          ? { oid: item.oid, action: "reword", message: trimmedDraft }
          : { oid: item.oid, action: "drop" };
      });

      // 强约束：快捷 Reword / Drop 永不传 allowPublished = true。
      const result = await api.interactiveRebaseStart(
        path,
        checked.base,
        checked.headOid,
        steps,
        false,
        checked.generation,
        nextId(),
      );
      if (opened.summary.path !== path) return;
      noteGeneration(result.generation);
      onDone({ kind: "rebase", result });
    } catch (error) {
      if (opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (
        normalized.code === "stale" ||
        normalized.code === "stale_state" ||
        normalized.code === "rebase_head_changed" ||
        normalized.code === "rebase_plan_invalid" ||
        normalized.code === "reflog_head_changed" ||
        normalized.code === "amend_head_changed"
      ) {
        shouldReload = true;
        notice = "仓库在预览后已发生变化，本次未改写提交。已重新读取最新状态，请核对后再确认。";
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
  title={isReword ? "修改此提交说明" : "丢弃此提交"}
  titleId="quick-commit-rewrite-title"
  icon={isReword ? "pencil" : "trash"}
  tone={isReword ? "default" : "danger"}
  size="md"
  task="quickCommitRewrite"
  description={isReword
    ? "仅改写当前分支上尚未推送的本地提交说明，后续提交将按顺序保留，不会自动推送。"
    : "从当前分支移除尚未推送的本地提交，不会自动推送；若后续提交冲突将转入冲突解决。"}
  locked={working}
  lockedAction={isReword ? "修改说明" : "丢弃提交"}
  {returnFocus}
  {onClose}
>
  <div class="qcr-body">
    <dl class="qcr-facts" aria-label="目标提交信息">
      <div>
        <dt>当前分支</dt>
        <dd class="truncate">{plan?.branch ?? opened.snapshot.branch.name ?? "（游离 HEAD）"}</dd>
      </div>
      <div>
        <dt>目标提交</dt>
        <dd title={`${commit.oid}\n${commit.summary}`}>
          <code>{shortOid(commit.oid)}</code>
          <span class="qcr-summary truncate">{commit.summary || "（无提交说明）"}</span>
        </dd>
      </div>
      {#if commit.authorName || commit.authoredAt}
        <div>
          <dt>作者时间</dt>
          <dd class="qcr-meta">
            {commit.authorName ?? ""}{#if commit.authorName && commit.authoredAt} · {/if}{#if commit.authoredAt}{formatAuthoredAt(commit.authoredAt)}{/if}
          </dd>
        </div>
      {/if}
    </dl>

    {#if loading && !effectiveBlocker && !ready}
      <p class="qcr-loading" role="status"><span class="spinner"></span>正在校验提交是否可安全改写…</p>
    {:else if effectiveBlocker}
      <div class="callout warn" role="alert" data-quick-rewrite-blocker={effectiveBlocker.kind}>
        <Icon name="alert" size={15} />
        <div class="qcr-blocker-body">
          <span>{effectiveBlocker.text}</span>
          {#if effectiveBlocker.kind === "published" && baseOid && onOpenInteractiveRebase}
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-quick-rewrite-fallback-rebase
              onclick={() => onOpenInteractiveRebase?.(baseOid)}
            >
              <Icon name="list" size={12} />打开交互式变基…
            </button>
          {/if}
        </div>
      </div>
    {:else if isReword}
      <label class="qcr-editor">
        <span class="qcr-editor-label">完整提交说明</span>
        <textarea
          class="textarea qcr-textarea"
          rows="6"
          aria-label="提交说明"
          data-autofocus
          data-quick-reword-input
          disabled={working}
          title={working ? BUSY_REASON : "编辑完整的提交说明"}
          bind:value={messageDraft}
          oninput={() => { failure = null; }}
        ></textarea>
      </label>
      {#if subsequentCommits.length > 0}
        <p class="qcr-hint">
          <Icon name="info" size={13} />
          <span>修改说明后，其后的 {subsequentCommits.length} 个本地提交将按原顺序重新应用。</span>
        </p>
      {/if}
    {:else}
      <div class="callout warn" role="alert" data-quick-drop-warning>
        <Icon name="alert" size={15} />
        <span>
          确认丢弃提交 <code>{shortOid(commit.oid)}</code>？该提交将从当前分支历史移除（未提交的工作区改动不受影响；被丢弃的提交仍可在操作记录中找回）。
        </span>
      </div>
      {#if detail && detail.files.length > 0}
        <section class="qcr-impact" aria-label="该提交修改的文件">
          <span class="qcr-impact-head">该提交修改了 {detail.files.length} 个文件</span>
          <ul class="qcr-file-list">
            {#each detail.files.slice(0, 8) as file (file.path)}
              <li class="truncate" title={file.path}>
                <Icon name="file" size={12} />
                <code>{file.path}</code>
              </li>
            {/each}
            {#if detail.files.length > 8}
              <li class="more">还有 {detail.files.length - 8} 个文件…</li>
            {/if}
          </ul>
        </section>
      {/if}
      {#if subsequentCommits.length > 0}
        <section class="qcr-impact" aria-label="后续将重新应用的提交">
          <span class="qcr-impact-head">后续将按顺序重新应用 {subsequentCommits.length} 个提交（若产生冲突将转入冲突解决）</span>
          <ul class="qcr-commit-list">
            {#each subsequentCommits.slice(0, 5) as nextCommit (nextCommit.oid)}
              <li class="truncate">
                <code>{shortOid(nextCommit.oid)}</code>
                <span>{nextCommit.summary}</span>
              </li>
            {/each}
            {#if subsequentCommits.length > 5}
              <li class="more">还有 {subsequentCommits.length - 5} 个提交…</li>
            {/if}
          </ul>
        </section>
      {/if}
    {/if}
  </div>

  {#if notice && !failure}
    <div class="callout info" role="status" data-quick-rewrite-notice>
      <Icon name="info" size={15} />
      <span>{notice}</span>
    </div>
  {/if}
  {#if failure}
    <div class="callout error" role="alert" data-quick-rewrite-error>
      <Icon name="alert-circle" size={15} />
      <span>{failure}</span>
    </div>
  {/if}

  {#snippet footer()}
    <button type="button" class="btn btn-secondary" disabled={working} title={working ? BUSY_REASON : "取消且不改写历史"} onclick={onClose}>取消</button>
    <button
      type="button"
      class={`btn ${isReword ? "btn-primary" : "btn-danger"}`}
      data-quick-rewrite-submit
      disabled={Boolean(submitDisabledReason)}
      title={submitDisabledReason ?? (isReword ? "保存新的提交说明" : "确认丢弃此提交")}
      onclick={() => void submit()}
    >
      {#if working}<span class="spinner"></span>{:else}<Icon name={isReword ? "check" : "trash"} size={14} />{/if}
      {isReword ? "保存提交说明" : "确认丢弃此提交"}
    </button>
  {/snippet}
</Modal>

<style>
  .qcr-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    min-width: 0;
  }
  .qcr-facts {
    display: grid;
    gap: var(--space-4);
    margin: 0;
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
    font-size: var(--text-xs);
  }
  .qcr-facts > div {
    display: grid;
    grid-template-columns: 5.5em minmax(0, 1fr);
    align-items: center;
    gap: var(--space-8);
  }
  .qcr-facts dt {
    color: var(--fg-subtle);
  }
  .qcr-facts dd {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
    margin: 0;
    color: var(--fg);
  }
  .qcr-facts code,
  .qcr-file-list code,
  .qcr-commit-list code {
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .qcr-summary {
    color: var(--fg);
    min-width: 0;
  }
  .qcr-meta {
    color: var(--fg-muted);
  }
  .qcr-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-8);
    margin: 0;
    padding: var(--space-24);
    color: var(--fg-subtle);
    font-size: var(--text-sm);
  }
  .qcr-blocker-body {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-8);
    min-width: 0;
  }
  .qcr-editor {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }
  .qcr-editor-label {
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--fg-muted);
  }
  .qcr-textarea {
    width: 100%;
    min-height: 120px;
    font-family: var(--mono);
    font-size: var(--text-sm);
    line-height: var(--leading-normal);
    resize: vertical;
  }
  .qcr-hint {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    margin: 0;
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }
  .qcr-impact {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }
  .qcr-impact-head {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }
  .qcr-file-list,
  .qcr-commit-list {
    margin: 0;
    padding: var(--space-6) var(--space-8);
    list-style: none;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    max-height: 150px;
    overflow: auto;
  }
  .qcr-file-list li,
  .qcr-commit-list li {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
  }
  .qcr-file-list .more,
  .qcr-commit-list .more {
    color: var(--fg-subtle);
  }
</style>
