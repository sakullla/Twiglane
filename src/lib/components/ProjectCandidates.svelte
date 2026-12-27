<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import type { MembershipReview } from "../project-members";
  import type { WorkspaceCandidate } from "../workspaces";
  import Icon from "./Icon.svelte";
  import SelectMenu from "./SelectMenu.svelte";

  interface Props {
    review: MembershipReview;
    busyReason?: string;
    staleReason?: string;
    /** 同屏已有清单预览的主按钮时，这里的确认降为次要样式。 */
    secondary?: boolean;
    missing: (path: string) => boolean;
    onApply: (paths: ReadonlySet<string>, oldPath: string | null) => void;
    onCancel: () => void;
  }

  let { review, busyReason, staleReason, secondary = false, missing, onApply, onCancel }: Props = $props();
  const pageSize = 100;
  let page = $state(0);
  let query = $state("");
  let search = $state<HTMLInputElement | null>(null);
  let list = $state<HTMLElement | null>(null);
  let oldPath = $state(untrack(() => review.replacedPaths.length === 1 ? review.replacedPaths[0] : ""));
  const candidates = $derived(review.candidates);
  const repair = $derived(!!review.repairId);
  const available = $derived(candidates.filter((item) => !item.error));
  // 每次发现创建独立的预览，复选范围独立于搜索和分页。
  const chosen = new SvelteSet(untrack(() => (repair ? available.slice(0, 1) : available).map((item) => item.path)));
  const filtered = $derived.by(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return tokens.length === 0 ? candidates : candidates.filter(({ path, name }) => {
      const text = (name + " " + path).toLowerCase();
      return tokens.every((token) => text.includes(token));
    });
  });
  const pageCount = $derived(Math.ceil(filtered.length / pageSize));
  const rows = $derived(filtered.slice(page * pageSize, (page + 1) * pageSize));
  const matching = $derived(filtered.filter((item) => !item.error));
  const checkedHere = $derived(matching.filter((item) => chosen.has(item.path)).length);
  const outside = $derived(chosen.size - checkedHere);
  const disabledReason = $derived(busyReason || staleReason || (!chosen.size ? "请先选择可用的仓库目录"
    : repair && outside ? "请选择当前可见的新目录"
    : repair && review.replacedPaths.length && !oldPath ? "请先选择需要替换的原位置" : undefined));

  onMount(() => search?.focus());

  function filter(text: string) {
    page = 0;
    query = text;
    if (list) list.scrollTop = 0;
    search?.focus();
  }

  function toggle(item: WorkspaceCandidate) {
    if (busyReason || item.error) return;
    if (repair) chosen.clear();
    if (chosen.has(item.path)) chosen.delete(item.path);
    else chosen.add(item.path);
  }

  function selectMatching(enabled: boolean) {
    for (const candidate of matching) {
      if (enabled) chosen.add(candidate.path);
      else chosen.delete(candidate.path);
    }
  }

  async function changePage(index: number, focus = false) {
    if (index < 0 || index >= pageCount) return;
    page = index;
    await tick();
    if (list) list.scrollTop = 0;
    if (focus) (list?.querySelector<HTMLInputElement>("input:not([disabled])") ?? search)?.focus();
  }

  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || busyReason) return;
      if (query) filter("");
      else onCancel();
      return;
    }
    const fromInput = event.target === search;
    if (!fromInput && !list?.contains(event.target as Node)) return;
    if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      void changePage(page + (event.key === "PageDown" ? 1 : -1), !fromInput);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = [...(list?.querySelectorAll<HTMLInputElement>("input:not([disabled])") ?? [])];
    const forward = event.key === "ArrowDown";
    if (fromInput) (forward ? items[0] : items.at(-1))?.focus();
    else (items[items.indexOf(event.target as HTMLInputElement) + (forward ? 1 : -1)] ?? search)?.focus();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="candidate-panel" aria-label="候选仓库" onkeydown={onKey}>
  <header>
    <strong>{repair ? `重新关联 · ${review.memberName}` : "选择要纳入的仓库"}</strong>
    <span class="spacer"></span>
    <span class="hint" role="status">匹配 {filtered.length} / {candidates.length} {outside && repair ? " · 已选目录在筛选外" : ""}</span>
  </header>
  {#if staleReason}
    <div class="callout warn" role="alert">{staleReason}</div>
  {:else if repair}
    <div class="original-path">
      {#if review.replacedPaths.length > 1}
        <span>要替换的{review.remoteKey ? "远端" : "本机"}位置</span>
        <SelectMenu
          label="选择原位置" value={oldPath} placeholder="选择原位置，其他工作树将保留"
          options={review.replacedPaths.map((path) => ({
            label: path, value: path, detail: !review.remoteKey && missing(path) ? "目录缺失" : undefined,
          }))}
          disabled={!!busyReason} disabledReason={busyReason}
          width={480} onChange={(value) => (oldPath = value)}
        />
      {:else if oldPath}
        <span>将替换</span>
        <bdi title={oldPath}>{oldPath}</bdi>
      {:else}
        <span>添加{review.remoteKey ? "远端" : "本机"}位置，其他主机的关联将保留。</span>
      {/if}
    </div>
  {/if}
  <div class="tools">
    <div class="field sm">
      <Icon name="search" size={13} />
      <input
        aria-label="搜索候选仓库" placeholder="搜索名称或完整路径" bind:this={search}
        value={query} oninput={(event) => filter(event.currentTarget.value)} spellcheck="false"
      />
      {#if query}
        <button type="button" class="field-clear" aria-label="清除候选搜索" onclick={() => filter("")}><Icon name="x" size={12} /></button>
      {/if}
    </div>
    {#if !repair}
      <button
        class="btn btn-ghost btn-sm" disabled={!!busyReason || checkedHere === matching.length}
        title={busyReason ?? (checkedHere === matching.length ? "没有更多可选位置" : "选择所有匹配页，保留筛选外的选择")}
        onclick={() => selectMatching(true)}
      >全选当前结果</button>
      <button
        class="btn btn-ghost btn-sm" disabled={!!busyReason || !checkedHere}
        title={busyReason ?? (checkedHere ? "仅取消所有匹配页的选择" : "当前筛选没有勾选项")}
        onclick={() => selectMatching(false)}
      >清除当前结果的选择</button>
    {/if}
  </div>
  {#if outside && !repair}
    <div class="selection-notice">
      <span>保存时还会纳入筛选外的 {outside} 个位置。</span>
      <button class="link-btn" disabled={!!busyReason} title={busyReason ?? "取消筛选外的勾选"}
        onclick={() => {
          const selected = matching.filter((item) => chosen.has(item.path));
          chosen.clear();
          for (const item of selected) chosen.add(item.path);
        }}>仅保留当前结果</button>
    </div>
  {/if}
  <div class="candidate-results" bind:this={list}>
    {#each rows as item (item.path)}
      <label class="candidate" class:disabled={!!item.error}>
        <input
          class="checkbox" type={repair ? "radio" : "checkbox"} name="candidate"
          checked={chosen.has(item.path)} disabled={!!busyReason || !!item.error}
          title={busyReason ?? item.error ?? undefined} onchange={() => toggle(item)}
        />
        <span>
          <strong title={item.name}>{item.name}</strong>
          <bdi title={item.path}>{item.path}</bdi>
          {#if item.error}<small>{item.error}</small>{/if}
        </span>
      </label>
    {:else}
      <p>没有匹配的候选，筛选外的选择仍然保留。</p>
    {/each}
  </div>
  <footer>
    {#if pageCount > 1}
      <nav aria-label="候选仓库分页">
        <button class="btn btn-ghost btn-sm" disabled={page === 0} title={page === 0 ? "已是第一页" : "查看上一页候选"} onclick={() => void changePage(page - 1)}>上一页</button>
        <span>{page + 1} / {pageCount}</span>
        <button class="btn btn-ghost btn-sm" disabled={page + 1 >= pageCount} title={page + 1 >= pageCount ? "已是最后一页" : "查看下一页候选"} onclick={() => void changePage(page + 1)}>下一页</button>
      </nav>
    {/if}
    <span class="spacer"></span>
    <button class="btn btn-ghost" disabled={!!busyReason} title={busyReason} onclick={onCancel}>取消</button>
    <button
      class="btn {secondary ? 'btn-secondary' : 'btn-primary'}" disabled={!!disabledReason} title={disabledReason}
      onclick={() => onApply(new Set(chosen), oldPath || null)}
    >确认{repair ? "重新关联" : `纳入 ${chosen.size} 个位置`}</button>
  </footer>
</section>

<style>
  .candidate-panel {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--space-8);
    min-height: 220px;
  }
  header, footer, nav, .tools, .selection-notice, .original-path {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex: none;
    min-width: 0;
  }
  header > strong, bdi, .candidate strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hint, .selection-notice, nav, .original-path {
    font-size: var(--text-sm);
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
  }
  .hint, .original-path > span { flex: none; }
  .original-path, .selection-notice {
    padding: var(--space-6) var(--space-10);
    background: var(--surface-2);
    border-radius: var(--radius);
  }
  .selection-notice { justify-content: space-between; }
  .tools .field { flex: 1; min-width: 0; }
  .candidate-results {
    flex: 1;
    min-height: 80px;
    overflow: auto;
    overscroll-behavior: contain;
  }
  .candidate-results p { color: var(--fg-muted); padding: var(--space-16); text-align: center; }
  .candidate {
    display: flex;
    align-items: center;
    gap: var(--space-10);
    padding: 7px var(--space-10);
    border-bottom: 1px solid var(--border);
    cursor: pointer;
  }
  .candidate:last-child { border-bottom: none; }
  .candidate:hover { background: var(--hover); }
  .candidate:focus-within { background: var(--accent-soft); }
  .candidate.disabled { color: var(--fg-muted); cursor: not-allowed; }
  .candidate > span { display: grid; flex: 1; min-width: 0; gap: var(--space-2); }
  bdi { font: var(--text-xs)/1.45 var(--mono); color: var(--fg-muted); }
  .candidate strong { font-weight: var(--weight-medium); }
  .candidate small { font-size: var(--text-xs); color: var(--warning-text); overflow-wrap: anywhere; }
</style>
