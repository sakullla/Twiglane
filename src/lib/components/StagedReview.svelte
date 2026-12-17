<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { api } from "../api";
  import { FULL_FILE_CONTEXT } from "../diff";
  import { normalizeError } from "../errors";
  import { changeLabel, stagedFiles } from "../labels";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import { shortcutCommand } from "../shortcuts";
  import { stagedMarks, stagedVersion } from "../staged-review";
  import type { DiffAlgorithm, DiffResponse, FileChange, OpenedRepository } from "../types";
  import { appendDiffPage, fileNavState, reviewQueue } from "../ui";
  import DiffView from "./DiffView.svelte";
  import Icon from "./Icon.svelte";

  let {
    opened, nextId, disconnected, context, diffAlgorithm, diffContextDisabledReason,
  }: {
    opened: OpenedRepository;
    nextId: () => number;
    disconnected: boolean;
    context?: number;
    diffAlgorithm?: DiffAlgorithm;
    diffContextDisabledReason?: string | null;
  } = $props();

  let panel: HTMLElement;
  let selected = $state<string | null>(null);
  let diff = $state.raw<DiffResponse | null>(null);
  let error = $state<string | null>(null);
  let loading = $state(false);
  let retry = $state(0);
  let checking = $state(false);
  const verified = new SvelteSet<string>();
  let source = $derived.by(() => {
    const { summary, snapshot, generation } = opened;
    const files = stagedFiles(snapshot.files);
    const unavailable = disconnected
      ? "SSH 连接已断开，重新连接后再核对暂存差异。"
      : snapshot.generation !== generation ? "正在等待最新的暂存文件清单，请刷新仓库后重试。" : null;
    const marks = unavailable ? null : stagedMarks(summary.path, snapshot.branch, files);
    const pending = new Map<string, Promise<DiffResponse>>();
    return { repository: summary.path, generation, files, marks, unavailable, context, diffAlgorithm, pending };
  });
  let index = $derived(Math.max(0, source.files.findIndex((file) => file.path === selected)));
  let file = $derived(source.files[index]);
  let fileNav = $derived(fileNavState(source.files, index, choose));
  let queue = $derived(reviewQueue(
    source.files.map(({ path }) => ({ path, side: "staged" as const })),
    verified, file ? { path: file.path, side: "staged" } : null, choose,
  ));
  let checked = $derived(file && verified.has(file.path));
  let incomplete = $derived(diff && (diff.truncated || !diff.complete));
  let more = $derived(diff && diff.offset + diff.lines.length < diff.totalLines);
  let versionWarning = $derived(diff && !hasPatchSnapshot(diff)
    ? "无法核对暂存版本，不能标记已审阅。若使用旧版 SSH 组件，请先升级。" : null);
  let blocked = $derived(
    !source.marks ? source.unavailable ?? "暂时无法核对 HEAD，不能标记已审阅。" :
    !diff || loading || error ? "请等差异读取完成。" :
    incomplete ? "差异超过预览上限，无法核对完整内容。" :
    versionWarning ?? (more && !checked ? "请继续加载剩余差异后再标记。" : null),
  );

  // 旧远端返回的会话代次可用于同一缓存内的分页校验，只有补丁 SHA-256 才能证明已阅版本。
  function hasPatchSnapshot(page: DiffResponse) {
    return isRemoteRepositoryKey(source.repository) ? /^[a-f0-9]{64}$/.test(page.snapshot) : Boolean(page.snapshot);
  }

  function choose(item: { path: string }) {
    selected = item.path;
  }

  async function read(input: typeof source, target: FileChange, offset = 0, limit = 400) {
    const page = await api.loadDiff(
      input.repository, target.path, true, input.generation, nextId(), target.originalPath,
      offset, limit, input.context, undefined, input.diffAlgorithm === "myers" ? undefined : input.diffAlgorithm,
    );
    if (!page.staged || page.generation !== input.generation || page.path !== target.path || page.offset !== offset) {
      throw new Error("暂存内容已变化，请重新读取。");
    }
    return page;
  }

  // 只合并同一次刷新中在途的首页请求。即使用户在核验结束前切走，原文件仍能完成核验。
  function firstPage(input: typeof source, target: FileChange) {
    const pending = input.pending.get(target.path);
    if (pending) return pending;
    const request = read(input, target).finally(() => input.pending.delete(target.path));
    input.pending.set(target.path, request);
    return request;
  }

  function verify(target: FileChange, page: DiffResponse | null) {
    const version = page && hasPatchSnapshot(page) && stagedVersion(target, page);
    if (version && source.marks?.get(target.path) === version) {
      verified.add(target.path);
    } else {
      verified.delete(target.path);
      source.marks?.delete(target.path);
    }
  }

  // 清单刷新后只重新检查标记过的文件。当前文件共用正文请求，其余依次读取快照，
  // 避免大范围审阅并发挤占普通差异读取。核验完成之前不计为已看。
  $effect(() => {
    const input = source;
    verified.clear();
    const marked = input.files.filter((target) => input.marks?.has(target.path));
    checking = marked.length > 0;
    let active = true;
    untrack(async () => {
      for (const target of marked) {
        if (verified.has(target.path) || !input.marks?.has(target.path)) continue;
        const request = target === file ? firstPage(input, target) : read(input, target, 0, 1);
        const page = await request.catch(() => null);
        if (!active || input !== source) return;
        if (!verified.has(target.path)) verify(target, page);
      }
      checking = false;
    });
    return () => { active = false; };
  });

  let serial = 0;
  async function load(previous: DiffResponse | null) {
    const request = ++serial;
    const input = source;
    const target = file;
    diff = previous;
    error = input.unavailable;
    loading = false;
    if (!target || input.unavailable) return;
    loading = true;
    const current = () => request === serial && source === input && target === file;
    try {
      const page = await (previous ? read(input, target, previous.lines.length) : firstPage(input, target));
      if (!current()) return;
      if (previous && (page.snapshot !== previous.snapshot || page.totalLines !== previous.totalLines ||
        (!previous.snapshot && !isRemoteRepositoryKey(input.repository)) || !page.lines.length)) {
        throw new Error("暂存差异分页内容已变化，请从头重新读取。");
      }
      diff = previous ? appendDiffPage(previous, page) : page;
      verify(target, page);
    } catch (failure) {
      if (!current()) return;
      verify(target, null);
      diff = null;
      error = normalizeError(failure).message;
    } finally {
      if (current()) loading = false;
    }
  }

  $effect(() => {
    void source;
    void file;
    void retry;
    untrack(() => void load(null));
    return () => { serial++; };
  });

  function toggle() {
    if (blocked || !file || !diff || !source.marks) return;
    const version = stagedVersion(file, diff);
    if (!version) return;
    if (checked) source.marks.delete(file.path);
    else source.marks.set(file.path, version);
    verify(file, diff);
  }

  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    const command = shortcutCommand(event);
    switch (command) {
      case "file.prev": fileNav.onPrev(); break;
      case "file.next": fileNav.onNext(); break;
      case "review.prev": queue.onPrev(); break;
      case "review.next": queue.onNext(); break;
      case "review.toggle": if (!event.repeat) toggle(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  onMount(() => {
    const dialog = panel.closest<HTMLElement>('[role="dialog"]');
    dialog?.addEventListener("keydown", onKey);
    panel.focus({ preventScroll: true });
    return () => dialog?.removeEventListener("keydown", onKey);
  });
</script>

<section class="staged-review" bind:this={panel} tabindex="-1" aria-label="已暂存差异审阅">
  {#if file}
    <div class="review-controls">
      <span class="status" role="status">
        {checking ? "核对中 · " : ""}已审阅 {queue.reviewed}/{queue.total}
      </span>
      <button
        type="button" class="btn btn-sm" class:btn-secondary={!checked} class:btn-ghost={checked}
        aria-pressed={checked} title={blocked ?? "只记录本次会话的阅读进度，不影响提交"}
        disabled={Boolean(blocked)} onclick={toggle}
      >
        <Icon name={checked ? "check-circle" : "eye"} size={14} />
        {checked ? "撤销已审阅" : "标记已审阅"}
      </button>
      <button
        type="button" class="btn btn-sm btn-ghost" disabled={Boolean(queue.nextReason)}
        title={queue.nextReason ?? "跳到下一个未审阅文件"} onclick={queue.onNext}
      >
        下一未审阅<Icon name="arrow-right" size={14} />
      </button>
      <span class="spacer"></span>
      <span class="kind">{changeLabel(file.staged)}</span>
      {#if file.originalPath}
        {@const rename = file.originalPath + " → " + file.path}
        <span class="rename" title={rename}>{rename}</span>
      {/if}
      {#if file.unstaged !== "none"}
        <span class="partial">另有未暂存改动，未包含在内</span>
      {/if}
    </div>
    {#if diff && !loading && blocked && (!source.marks || incomplete)}
      <p class="version-warning" role="status">{blocked}</p>
    {/if}
    {#if versionWarning}
      <p class="version-warning" role="status">{versionWarning}</p>
    {/if}
    <DiffView
      readingKey={JSON.stringify([source.repository, "staged-review", file.path])}
      selection={{ path: file.path, side: "staged" }}
      {fileNav}
      {diff}
      {error}
      {loading}
      disabled={Boolean(diff?.preview)}
      readOnly
      readOnlyLabel="已暂存"
      fullFile={context === FULL_FILE_CONTEXT}
      contextDisabledReason={diffContextDisabledReason}
      onStageHunk={() => {}}
      onLoadMore={() => { if (diff && more && !loading) void load(diff); }}
      onRetry={source.unavailable ? undefined : () => { retry++; }}
    />
  {/if}
</section>

<style>
  .staged-review {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
  }
  .review-controls {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex-wrap: wrap;
    padding: var(--space-6) var(--space-12);
    background: var(--surface-2);
    border-block: 1px solid var(--border);
    font-size: var(--text-xs);
  }
  .status { font-variant-numeric: tabular-nums; }
  .kind, .rename { color: var(--fg-muted); }
  .rename {
    max-width: 46%;
    font-family: var(--mono);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .partial { color: var(--accent); }
  .version-warning {
    margin: 0;
    padding: var(--space-6) var(--space-12);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
</style>
