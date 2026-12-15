<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import * as apiModule from "../api";
  import { FULL_FILE_CONTEXT } from "../diff";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "../diff-prefs.svelte";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import { LatestReadQueue } from "../latest-read";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import type { DiffAlgorithm, DiffHunk, DiffResponse, OpenedRepository, PreviewSources } from "../types";
  import DiffView from "./DiffView.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * R2：历史提交与当前工作区单文件只读对比弹窗。
   *
   * 约束：
   * - 仅调用只读 `api.commitWorktreeFileDiff`，绝不改写工作区、暂存区或 HEAD；
   * - 工作区或历史单侧缺失时如实呈现新增/删除差异；二进制文件复用 DiffView / BinaryPreview 展示；
   * - SSH 旧版远端组件不支持 `commitWorktreeFileDiff` 时显式提示升级，不静默为空。
   */
  interface Props {
    opened: OpenedRepository;
    commitOid: string;
    commitSummary?: string | null;
    relativePath: string;
    disabled?: boolean;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    onFailure?: (error: unknown) => void;
    onCopyText?: (text: string, what: string) => void;
    onFileHistory?: (path: string) => void;
    fullFile?: boolean;
    onFullFile?: (next: boolean) => void;
    diffAlgorithm?: DiffAlgorithm;
    onReadDocument?: (sources: PreviewSources, side: "old" | "new", trigger: HTMLElement | null) => void;
    returnFocus?: HTMLElement | null;
    onClose: () => void;
  }

  let {
    opened,
    commitOid,
    commitSummary = null,
    relativePath,
    disabled = false,
    nextId,
    onGeneration,
    onFailure,
    onCopyText,
    onFileHistory,
    fullFile = false,
    onFullFile,
    diffAlgorithm = "myers",
    onReadDocument,
    returnFocus = null,
    onClose,
  }: Props = $props();

  const { api } = apiModule;

  function hasCapability(repo: string, cap: string): boolean {
    try {
      return typeof apiModule.remoteHasCapability === "function"
        ? apiModule.remoteHasCapability(repo, cap)
        : true;
    } catch {
      return true;
    }
  }

  function hasFeature(repo: string, feature: string): boolean {
    try {
      return typeof apiModule.remoteHasFeature === "function"
        ? apiModule.remoteHasFeature(repo, feature)
        : true;
    } catch {
      return true;
    }
  }

  const diffReads = new LatestReadQueue();
  let mounted = true;
  let readToken = 0;
  onDestroy(() => {
    mounted = false;
    readToken += 1;
    diffReads.close();
  });

  let diff = $state.raw<DiffResponse | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let asText = $state(false);
  let retryTick = $state(0);

  let short = $derived(shortOid(commitOid));
  let repoPath = $derived(opened.summary.path);
  let remoteUnsupported = $derived(
    isRemoteRepositoryKey(repoPath) && !hasCapability(repoPath, "commitWorktreeFileDiff"),
  );
  let diffOptionsSupported = $derived(!isRemoteRepositoryKey(repoPath) || hasFeature(repoPath, "diff_options"));
  let diffContextDisabledReason = $derived(diffOptionsSupported ? null : "远端组件版本过旧，请升级后使用");
  let effectiveContext = $derived(
    fullFile
      ? FULL_FILE_CONTEXT
      : diffOptionsSupported && diffPrefs.contextLines !== DEFAULT_CONTEXT_LINES
        ? diffPrefs.contextLines
        : undefined,
  );
  let effectiveAlgorithm = $derived<DiffAlgorithm | undefined>(
    diffOptionsSupported && diffAlgorithm !== "myers" ? diffAlgorithm : undefined,
  );
  let titleText = $derived(`提交 ${short} ↔ 当前工作区`);
  let descriptionText = $derived(
    commitSummary ? `${relativePath} · ${commitSummary}（只读对比，不改动工作区或暂存区）` : `${relativePath}（只读对比，不改动工作区或暂存区）`,
  );
  let noDiff = $derived(
    !loading && !error && !remoteUnsupported && diff !== null && diff.lines.length === 0 && !diff.binary && !diff.submodule,
  );
  let emptySummary = $derived(diff?.summary?.trim() ?? "");
  let missingSide = $derived(noDiff && /(不存在|已删除|缺失)/.test(emptySummary));

  function mergeHunks(current: DiffHunk[], extra: DiffHunk[], base: number): DiffHunk[] {
    const merged = new Map(current.map((hunk) => [hunk.index, hunk]));
    for (const hunk of extra) {
      if (!merged.has(hunk.index)) merged.set(hunk.index, { ...hunk, startLine: hunk.startLine + base });
    }
    return [...merged.values()];
  }

  let targetKey = $derived(`${repoPath}\0${commitOid}\0${relativePath}`);
  let seenTarget = untrack(() => targetKey);
  $effect(() => {
    const nextKey = targetKey;
    if (nextKey === seenTarget) return;
    seenTarget = nextKey;
    asText = false;
  });

  $effect(() => {
    const repo = repoPath;
    const oid = commitOid;
    const path = relativePath;
    const gen = opened.generation;
    const context = effectiveContext;
    const algorithm = effectiveAlgorithm;
    const text = asText;
    void retryTick;

    if (remoteUnsupported) {
      diff = null;
      error = null;
      loading = false;
      return;
    }

    const token = ++readToken;
    loading = true;
    error = null;

    void diffReads
      .run(async () => {
        let currentGen = gen;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const result = await api.commitWorktreeFileDiff(
              repo,
              oid,
              path,
              currentGen,
              nextId(),
              0,
              400,
              context,
              text || undefined,
              algorithm,
            );
            if (!mounted || token !== readToken) return;
            diff = result;
            error = null;
            if (result.generation !== currentGen) onGeneration(result.generation);
            return;
          } catch (err) {
            const failure = normalizeError(err);
            if (
              attempt === 0 &&
              failure.code === "stale" &&
              failure.generation !== undefined &&
              failure.generation !== currentGen
            ) {
              onGeneration(failure.generation);
              currentGen = failure.generation;
              continue;
            }
            throw failure;
          }
        }
      })
      .catch((err) => {
        if (!mounted || token !== readToken) return;
        const failure = normalizeError(err);
        if (failure.code === "cancelled") return;
        diff = null;
        error = failure.message;
        onFailure?.(failure);
      })
      .finally(() => {
        if (mounted && token === readToken) loading = false;
      });
  });

  async function loadMore() {
    const current = diff;
    if (!current || loading || disabled || remoteUnsupported) return;
    if (current.offset + current.lines.length >= current.totalLines) return;
    const repo = repoPath;
    const oid = commitOid;
    const path = relativePath;
    const token = ++readToken;
    loading = true;
    try {
      const result = await diffReads.run(() =>
        api.commitWorktreeFileDiff(
          repo,
          oid,
          path,
          opened.generation,
          nextId(),
          current.offset + current.lines.length,
          400,
          effectiveContext,
          asText || undefined,
          effectiveAlgorithm,
        ),
      );
      if (!mounted || token !== readToken) return;
      const base = current.lines.length;
      diff = {
        ...result,
        offset: current.offset,
        lines: [...current.lines, ...result.lines],
        hunks: mergeHunks(current.hunks, result.hunks, base),
        totalLines: result.totalLines,
      };
      if (result.generation !== opened.generation) onGeneration(result.generation);
    } catch (err) {
      if (!mounted || token !== readToken) return;
      const failure = normalizeError(err);
      if (failure.code === "cancelled") return;
      if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== opened.generation) {
        onGeneration(failure.generation);
        retryTick += 1;
        return;
      }
      error = failure.message;
      onFailure?.(failure);
    } finally {
      if (mounted && token === readToken) loading = false;
    }
  }
</script>

<Modal
  title={titleText}
  titleId="commit-worktree-diff-title"
  icon="git-compare"
  size="xl"
  fill
  task="commitWorktreeDiff"
  description={descriptionText}
  {returnFocus}
  {onClose}
>
  <div class="cw-diff-shell" data-commit-worktree-diff>
    {#if remoteUnsupported}
      <div class="empty compact cw-diff-state" role="status" data-cw-remote-unsupported>
        <span class="empty-icon warn"><Icon name="alert" size={22} /></span>
        <strong>当前远端组件不支持与工作区对比</strong>
        <p>该 SSH 远端主机的远端组件版本较旧，暂不支持历史提交与工作区直接对比。请在设置中升级远端组件后重试。</p>
      </div>
    {:else if noDiff}
      <div
        class="empty compact cw-diff-state"
        role="status"
        data-cw-identical={missingSide ? undefined : ""}
        data-cw-missing={missingSide ? "" : undefined}
      >
        <span class="empty-icon" class:warn={missingSide}>
          <Icon name={missingSide ? "alert" : "check-circle"} size={22} />
        </span>
        <strong>{missingSide ? "目标文件在单侧或双侧不存在" : "没有差异"}</strong>
        {#if emptySummary}
          <p data-cw-summary>{emptySummary}</p>
        {:else}
          <p>文件 <code>{relativePath}</code> 在提交 <code>{short}</code> 与当前工作区中的内容一致。</p>
        {/if}
        <button type="button" class="btn btn-secondary btn-sm" onclick={() => (retryTick += 1)}>重新对比</button>
      </div>
    {:else}
      <div class="cw-diff-body">
        <DiffView
          readingKey={`${repoPath}:commit-worktree:${commitOid}:${relativePath}`}
          selection={{ path: relativePath, side: "unstaged" }}
          {diff}
          {error}
          {loading}
          {disabled}
          readOnly={true}
          readOnlyLabel={titleText}
          onStageHunk={() => {}}
          onLoadMore={() => void loadMore()}
          onRetry={() => (retryTick += 1)}
          {onFileHistory}
          {fullFile}
          {onFullFile}
          contextDisabledReason={diffContextDisabledReason}
          {asText}
          onViewAsText={(next) => (asText = next)}
          {onReadDocument}
          {onCopyText}
          {onGeneration}
        />
      </div>
    {/if}
  </div>

  {#snippet footer()}
    <span class="hint">
      只读对比：旧侧为提交 <code>{short}</code>，新侧为当前工作区；不会改动磁盘或暂存区。
    </span>
    <span class="spacer"></span>
    <button
      type="button"
      class="btn btn-secondary"
      title={loading ? "正在重新读取差异" : "按当前工作区最新内容重新对比"}
      disabled={loading || remoteUnsupported}
      onclick={() => (retryTick += 1)}
    >
      <Icon name="refresh" size={13} />重新对比
    </button>
    <button type="button" class="btn btn-primary" onclick={onClose}>关闭</button>
  {/snippet}
</Modal>

<style>
  .cw-diff-shell {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
  .cw-diff-body {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
  }
  .cw-diff-state {
    flex: 1 1 auto;
    margin: var(--space-16);
    border-radius: var(--radius);
    background: var(--surface-2);
  }
</style>
