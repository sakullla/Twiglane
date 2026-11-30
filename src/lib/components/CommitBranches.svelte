<script module lang="ts">
  import type { CommitBranches as CommitBranchesResult } from "../types";

  /**
   * 同一仓库、同一提交的结果直接复用。
   * 键里不能带 generation：工作区每次改动都会抬高它，慢的 for-each-ref 会被反复取消，转圈停不下来。
   */
  const cache = new Map<string, CommitBranchesResult>();
  const MAX_CACHED = 64;

  function remember(key: string, value: CommitBranchesResult) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  }
</script>

<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { api } from "../api";
  import { LatestReadQueue } from "../latest-read";
  import { normalizeError } from "../errors";
  import ContextMenu, { type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 「这次提交在哪些分支生效」：列出包含该提交的本地与远程分支，当前检出的分支排在最前并高亮；
   * 当前分支不包含它时明确说出来。只读，按需加载，不阻塞提交详情。
   */
  interface Props {
    active?: boolean;
    repo: string;
    oid: string;
    generation: number;
    /** 当前检出的分支。传入后用它标「当前 / 不在当前分支」，检出变化不必重查。 */
    currentBranch?: string | null;
    /** 提交头里已经作为引用显示的分支名：这里不再重复列出（只影响显示，「当前分支是否包含」仍按完整结果判断）。 */
    exclude?: readonly string[];
    nextId: () => number;
    onGeneration: (generation: number) => void;
  }

  let { active = true, repo, oid, generation, currentBranch, exclude = [], nextId, onGeneration }: Props = $props();
  const reads = new LatestReadQueue();
  onDestroy(() => { token++; reads.close(); });

  const COLLAPSED = 6;
  let result = $state.raw<CommitBranchesResult | null>(null);
  let loading = $state(false);
  let errorText = $state<string | null>(null);
  let expanded = $state(false);
  let retry = $state(0);
  let token = 0;
  let menu = $state<ContextMenuRequest | null>(null);
  let copied = $state<string | null>(null);

  /** 分支芯片右键：复制完整分支名（芯片里的名字可能被省略）。 */
  function chipMenu(event: MouseEvent, name: string) {
    event.preventDefault();
    menu = {
      x: event.clientX,
      y: event.clientY,
      label: `${name} 的操作`,
      entries: [
        {
          id: "copy",
          label: "复制分支名",
          icon: "copy",
          run: () => {
            void navigator.clipboard?.writeText(name).then(
              () => (copied = name),
              () => (copied = null),
            );
          },
        },
      ],
    };
  }

  $effect(() => {
    const mine = ++token;
    if (!active) {
      result = null;
      loading = false;
      return;
    }
    const key = `${repo}\u0000${oid}`;
    // generation 只在发起这次查询时读取。随后的工作区刷新不能取消或重开这次查询。
    const target = { repo, oid, generation: untrack(() => generation) };
    void retry;
    expanded = false;
    const hit = cache.get(key);
    if (hit) {
      remember(key, hit);
      result = hit;
      loading = false;
      errorText = null;
      return;
    }
    loading = true;
    errorText = null;
    // 切到下一个提交时先留着上一个的结果会误导：立刻清掉。不订阅 result，避免写回结果时重跑本效果。
    if (untrack(() => result?.oid) !== oid) result = null;
    const timer = setTimeout(() => void load(target, mine), 120);
    return () => { token++; clearTimeout(timer); };
  });

  async function load(target: { repo: string; oid: string; generation: number }, mine: number) {
    const ask = (at: number) => reads.run(() => {
      if (mine !== token) throw { code: "cancelled" };
      return api.commitBranches(target.repo, target.oid, at, nextId());
    });
    try {
      let next: CommitBranchesResult;
      try {
        next = await ask(target.generation);
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code !== "stale" || failure.generation === undefined) throw failure;
        if (mine !== token) return;
        onGeneration(failure.generation);
        next = await ask(failure.generation);
      }
      if (mine !== token) return;
      remember(`${target.repo}\u0000${target.oid}`, next);
      result = next;
    } catch (error) {
      if (mine !== token) return;
      errorText = normalizeError(error).message;
    } finally {
      if (mine === token) loading = false;
    }
  }

  let branches = $derived.by(() => {
    const list = result?.branches ?? [];
    if (currentBranch === undefined) return list;
    const marked = list.map((branch) => ({
      ...branch,
      current: !branch.remote && branch.name === currentBranch,
    }));
    marked.sort((left, right) =>
      Number(right.current) - Number(left.current)
      || Number(left.remote) - Number(right.remote)
      || left.name.localeCompare(right.name),
    );
    return marked;
  });
  let current = $derived(currentBranch !== undefined ? currentBranch : (result?.current ?? null));
  let onCurrent = $derived(branches.some((branch) => branch.current));
  let localCount = $derived(branches.filter((branch) => !branch.remote).length);
  let remoteCount = $derived(branches.length - localCount);
  let excluded = $derived(new Set(exclude));
  let listed = $derived(branches.filter((branch) => !excluded.has(branch.name)));
  let shown = $derived(expanded ? listed : listed.slice(0, COLLAPSED));
  let hidden = $derived((result?.total ?? branches.length) - (branches.length - listed.length) - shown.length);
  /** 去重后没有可多说的（所在分支都已作为引用显示，且当前分支包含它）：整段不画，不留空标签。 */
  let redundant = $derived(Boolean(result) && !errorText && !loading && listed.length === 0 && branches.length > 0 && (onCurrent || !current) && hidden <= 0);
  let summary = $derived(
    result
      ? `包含此提交的分支：本地 ${localCount} 个，远程 ${remoteCount} 个${result.total > branches.length ? `（只列出前 ${branches.length} 个）` : ""}`
      : "",
  );
</script>

{#if !redundant}
<div class="commit-branches" class:expanded aria-busy={loading} aria-label="所在分支">
  <span class="commit-branches-label" title="包含这次提交（也就是这次改动已经生效）的分支">
    {listed.length < branches.length ? "也在" : "所在分支"}
  </span>
  {#if loading && !result}
    <span class="commit-branches-hint"><span class="spinner"></span>正在查找…</span>
  {:else if errorText}
    <span class="commit-branches-hint error" title={errorText}>无法读取</span>
    <button type="button" class="cb-more" onclick={() => (retry += 1)}>重试</button>
  {:else if result}
    <span class="commit-branches-list" title={summary}>
      {#if current && !onCurrent}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <span class="cb-chip warn" data-not-on-current title={`当前检出的 ${current} 不包含这次提交：改动还没有进入当前分支`} oncontextmenu={(event) => chipMenu(event, current)}>
          <Icon name="alert" size={11} /><span class="cb-name cb-warn-text">不在当前分支 {current}</span>
        </span>
      {/if}
      {#if branches.length === 0}
        <span class="commit-branches-hint">没有分支包含它（可能只在游离提交或已删除的分支上）</span>
      {/if}
      {#each shown as branch (`${branch.remote}:${branch.name}`)}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <span
          class="cb-chip"
          class:current={branch.current}
          class:remote={branch.remote}
          title={branch.current ? `当前检出的分支 ${branch.name} 已包含这次提交` : branch.remote ? `远程分支 ${branch.name}` : `本地分支 ${branch.name}`}
          oncontextmenu={(event) => chipMenu(event, branch.name)}
        >
          {#if branch.current}<Icon name="check" size={11} />{:else if branch.remote}<Icon name="cloud" size={11} />{/if}
          <span class="cb-name">{branch.name}</span>
          {#if branch.current}<span class="cb-tag">当前</span>{/if}
        </span>
      {/each}
      {#if hidden > 0 || expanded}
        <button
          type="button"
          class="cb-more"
          aria-expanded={expanded}
          title={expanded ? "收起" : `再显示 ${hidden} 个分支`}
          onclick={() => (expanded = !expanded)}
        >{expanded ? "收起" : `+${hidden}`}</button>
      {/if}
      {#if loading}<span class="spinner muted"></span>{/if}
    </span>
  {/if}
  {#if copied}<span class="sr-only" role="status">已复制分支名 {copied}</span>{/if}
</div>
{/if}
{#if menu}
  <ContextMenu request={menu} onClose={() => (menu = null)} />
{/if}
