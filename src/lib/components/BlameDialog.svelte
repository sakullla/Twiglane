<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import type { BlameCommit, BlameView } from "../types";
  import { splitPath } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * 逐行追溯窗口：在差异、审查或历史里右键「逐行追溯」时打开，不切走当前视图。
   *
   * 内容来自同一次 `git blame --porcelain`（行内容与归属天然对齐）：revision 为 null 时追溯工作区
   * 当前内容（含尚未提交的行），给出完整提交号时追溯那个提交里的版本。只读，不改 HEAD、索引或工作区。
   * 打开时把右键的那一行放到视口上部并高亮；点左侧归属看提交详情，可复制或去历史里看。
   */
  interface Props {
    repository: string;
    path: string;
    revision: string | null;
    /** 打开时定位并高亮的行（1 起算）；null 时从开头看。 */
    line?: number | null;
    /** 版本说明（例如「提交 1a2b3c4」「父提交 …」）；不传时按 revision 推断。 */
    versionLabel?: string | null;
    generation: number;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    returnFocus?: HTMLElement | null;
    onClose: () => void;
    onOpenCommit?: (oid: string) => void;
    onCopy?: (text: string, label: string) => void;
  }

  let {
    repository,
    path,
    revision,
    line = null,
    versionLabel = null,
    generation,
    nextId,
    onGeneration,
    returnFocus = null,
    onClose,
    onOpenCommit,
    onCopy,
  }: Props = $props();

  const titleId = $props.id();
  const ROW = 20;
  const OVERSCAN = 20;

  let view = $state.raw<BlameView | null>(null);
  let failure = $state<string | null>(null);
  let loading = $state(true);
  let serial = 0;
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
  });

  async function load(at: number) {
    const ticket = ++serial;
    loading = true;
    failure = null;
    try {
      const result = await api.blameView(repository, path, revision, at, nextId());
      if (destroyed || ticket !== serial) return;
      view = result;
      void tick().then(revealTarget);
    } catch (error) {
      if (destroyed || ticket !== serial) return;
      const normalized = normalizeError(error);
      if (normalized.code === "stale" && normalized.generation !== undefined && normalized.generation !== at) {
        onGeneration(normalized.generation);
        void load(normalized.generation);
        return;
      }
      failure = normalized.message;
    } finally {
      if (!destroyed && ticket === serial) loading = false;
    }
  }

  $effect(() => {
    void repository;
    void path;
    void revision;
    untrack(() => void load(generation));
  });

  let scroller = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewport = $state(0);
  let total = $derived(view?.text.length ?? 0);
  let first = $derived(Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN));
  let last = $derived(Math.min(total, Math.ceil((scrollTop + Math.max(viewport, 400)) / ROW) + OVERSCAN));
  let target = $state<number | null>(untrack(() => line));

  /** 每一行属于哪一段（ranges 的下标），-1 表示没有归属。 */
  let owner = $derived.by(() => {
    const blame = view?.blame;
    const out = new Int32Array(total + 2).fill(-1);
    blame?.ranges.forEach((range, index) => {
      for (let no = range.start; no < range.start + range.count && no <= total; no += 1) out[no] = index;
    });
    return out;
  });

  /** 新旧程度：最新的提交 1，最老的 0，左侧色条按它深浅。 */
  let heat = $derived.by(() => {
    const commits = view?.blame.commits ?? [];
    const times = commits.filter((commit) => !commit.uncommitted && commit.authorTime > 0).map((commit) => commit.authorTime);
    const min = Math.min(...times);
    const max = Math.max(...times);
    return commits.map((commit) => (commit.uncommitted ? 1 : max > min ? (commit.authorTime - min) / (max - min) : 1));
  });

  function commitOf(no: number): { commit: BlameCommit; index: number; first: boolean } | null {
    const blame = view?.blame;
    const at = owner[no] ?? -1;
    if (!blame || at < 0) return null;
    const range = blame.ranges[at];
    const before = range.start === no ? (owner[no - 1] ?? -1) : at;
    const isFirst = before < 0 || blame.ranges[before].commit !== range.commit;
    return { commit: blame.commits[range.commit], index: range.commit, first: isFirst };
  }

  let hovered = $state<number | null>(null);
  let picked = $state<number | null>(null);
  let pickedCommit = $derived(picked !== null ? (view?.blame.commits[picked] ?? null) : null);
  let pickedLines = $derived.by(() => {
    if (picked === null || !view) return 0;
    return view.blame.ranges.filter((range) => range.commit === picked).reduce((sum, range) => sum + range.count, 0);
  });

  /** 作者统计：按行数排，头部一眼看出这份文件主要是谁写的。 */
  let authors = $derived.by(() => {
    if (!view) return [] as { name: string; lines: number }[];
    const counts = new Map<string, number>();
    for (const range of view.blame.ranges) {
      const commit = view.blame.commits[range.commit];
      const name = commit?.author || "未知";
      counts.set(name, (counts.get(name) ?? 0) + range.count);
    }
    return [...counts.entries()].map(([name, lines]) => ({ name, lines })).sort((a, b) => b.lines - a.lines);
  });

  function revealTarget() {
    const host = scroller;
    const at = target;
    if (!host || at === null || at < 1) return;
    const top = (Math.min(at, total) - 1) * ROW;
    host.scrollTop = Math.max(0, top - Math.floor(host.clientHeight / 3));
    scrollTop = host.scrollTop;
    const owned = commitOf(at);
    if (owned && !owned.commit.uncommitted) picked = owned.index;
  }

  function relative(seconds: number): string {
    if (!seconds) return "";
    const diff = Date.now() / 1000 - seconds;
    const day = 86_400;
    if (diff < 3600) return `${Math.max(1, Math.floor(diff / 60))} 分钟前`;
    if (diff < day) return `${Math.floor(diff / 3600)} 小时前`;
    if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;
    if (diff < 365 * day) return `${Math.floor(diff / (30 * day))} 个月前`;
    const date = new Date(seconds * 1000);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function fullDate(seconds: number): string {
    return seconds ? new Date(seconds * 1000).toLocaleString() : "";
  }

  function hue(text: string): number {
    let value = 0;
    for (const char of text) value = (value * 31 + char.charCodeAt(0)) % 360;
    return value;
  }

  function initial(name: string): string {
    return [...(name.trim() || "?")][0]?.toUpperCase() ?? "?";
  }

  let parts = $derived(splitPath(path));
  let version = $derived(versionLabel ?? (revision ? `提交 ${revision.slice(0, 7)}` : "工作区当前内容"));

  function step(direction: 1 | -1) {
    // 在提交段之间跳：上一段 / 下一段不同提交的开头。
    const blame = view?.blame;
    const host = scroller;
    if (!blame || !host) return;
    const at = Math.floor(host.scrollTop / ROW) + 1 + Math.floor(host.clientHeight / 3 / ROW);
    const starts = blame.ranges.map((range) => range.start).filter((start) => {
      const commit = commitOf(start);
      return commit?.first;
    });
    const next = direction > 0 ? starts.find((start) => start > at) : [...starts].reverse().find((start) => start < at);
    if (next === undefined) return;
    target = next;
    revealTarget();
  }
</script>

<Modal title="逐行追溯" {titleId} icon="user" size="xl" fill task="blame" {returnFocus} {onClose}>
  {#snippet headExtra()}
    <span class="blame-dialog-file" title={`${path} · ${version}`}>
      <bdi>{#if parts.dir}<span class="dir">{parts.dir}/</span>{/if}<strong>{parts.name}</strong></bdi>
      <span class="chip">{version}</span>
    </span>
  {/snippet}
  <div class="blame-dialog">
    {#if loading && !view}
      <div class="empty" role="status" aria-busy="true">
        <span class="empty-icon"><span class="spinner"></span></span>
        <strong>正在逐行追溯</strong>
        <p>{path}</p>
      </div>
    {:else if failure}
      <div class="empty" role="alert">
        <span class="empty-icon err"><Icon name="alert-circle" size={24} /></span>
        <strong>没有完成逐行追溯</strong>
        <p>{failure}</p>
        <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(generation)}>重新读取</button>
      </div>
    {:else if view}
      <div class="blame-dialog-bar">
        <span class="blame-dialog-stat"><Icon name="rows" size={13} />{total} 行</span>
        <span class="blame-dialog-stat"><Icon name="history" size={13} />{view.blame.commits.filter((commit) => !commit.uncommitted).length} 个提交</span>
        <span class="blame-dialog-authors" title={authors.map((item) => `${item.name}：${item.lines} 行`).join("\n")}>
          {#each authors.slice(0, 4) as author (author.name)}
            <span class="blame-dialog-author"><span class="blame-avatar" style={`--hue:${hue(author.name)}`}>{initial(author.name)}</span>{author.name}<small>{Math.round((author.lines / Math.max(1, total)) * 100)}%</small></span>
          {/each}
          {#if authors.length > 4}<small>等 {authors.length} 人</small>{/if}
        </span>
        <span class="spacer"></span>
        <button type="button" class="icon-btn sm" aria-label="上一段提交" title="上一段不同提交" onclick={() => step(-1)}><Icon name="chevron-up" size={14} /></button>
        <button type="button" class="icon-btn sm" aria-label="下一段提交" title="下一段不同提交" onclick={() => step(1)}><Icon name="chevron-down" size={14} /></button>
      </div>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="blame-dialog-scroll"
        bind:this={scroller}
        bind:clientHeight={viewport}
        onscroll={(event) => (scrollTop = event.currentTarget.scrollTop)}
        tabindex="0"
        role="region"
        aria-label={`${path} 的逐行追溯`}
      >
        <div class="blame-dialog-space" style={`height:${total * ROW}px`}>
          {#each view.text.slice(first, last) as text, offset (first + offset)}
            {@const no = first + offset + 1}
            {@const owned = commitOf(no)}
            <div
              class="blame-row"
              class:target={target === no}
              class:same={owned !== null && (hovered === owned.index || picked === owned.index)}
              class:group={owned?.first}
              style={`top:${(no - 1) * ROW}px`}
            >
              <button
                type="button"
                class="blame-gutter"
                class:uncommitted={owned?.commit.uncommitted}
                style={`--heat:${Math.round((heat[owned?.index ?? -1] ?? 0) * 100)}%`}
                tabindex="-1"
                title={owned ? (owned.commit.uncommitted ? "尚未提交的修改" : `${owned.commit.oid.slice(0, 10)} · ${owned.commit.author} · ${fullDate(owned.commit.authorTime)}\n${owned.commit.summary}`) : undefined}
                onmouseenter={() => (hovered = owned?.index ?? null)}
                onmouseleave={() => (hovered = null)}
                onclick={() => (picked = owned && !owned.commit.uncommitted ? owned.index : null)}
              >
                {#if owned?.first}
                  <span class="blame-avatar" style={`--hue:${hue(owned.commit.author)}`}>{initial(owned.commit.author)}</span>
                  <span class="blame-who">{owned.commit.author}</span>
                  <span class="blame-what">{owned.commit.summary}</span>
                  <span class="blame-when">{owned.commit.uncommitted ? "未提交" : relative(owned.commit.authorTime)}</span>
                {/if}
              </button>
              <span class="blame-no">{no}</span>
              <span class="blame-code">{text}</span>
            </div>
          {/each}
        </div>
      </div>
      {#if pickedCommit}
        <div class="blame-dialog-detail" role="status">
          <span class="blame-avatar lg" style={`--hue:${hue(pickedCommit.author)}`}>{initial(pickedCommit.author)}</span>
          <div class="blame-dialog-detail-copy">
            <strong title={pickedCommit.summary}>{pickedCommit.summary || "（没有提交说明）"}</strong>
            <span>{pickedCommit.author} · {fullDate(pickedCommit.authorTime)} · <code>{pickedCommit.oid.slice(0, 10)}</code> · 本文件 {pickedLines} 行{#if pickedCommit.previousPath} · 当时路径 {pickedCommit.previousPath}{/if}{#if pickedCommit.boundary} · 边界提交{/if}</span>
          </div>
          {#if onCopy}
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => onCopy?.(pickedCommit.oid, "提交号")}><Icon name="copy" size={13} />复制提交号</button>
          {/if}
          {#if onOpenCommit}
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => onOpenCommit?.(pickedCommit.oid)}><Icon name="history" size={13} />在历史中查看</button>
          {/if}
          <button type="button" class="icon-btn sm" aria-label="收起提交详情" onclick={() => (picked = null)}><Icon name="x" size={13} /></button>
        </div>
      {/if}
    {/if}
  </div>
</Modal>
