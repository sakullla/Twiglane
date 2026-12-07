<script lang="ts">
  import { onMount, tick } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type { OpenedRepository, ReflogEntry, ReflogList, ReflogRestorePreview, ReflogRestoreResult } from "../types";
  import { BUSY_REASON } from "../ui";
  import CommitBriefList from "./CommitBriefList.svelte";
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

  /** 动作的语义色：新增提交、切换位置、改写历史、合入他处，其余中性。 */
  const TONES: Record<string, string> = {
    commit: "commit",
    amend: "commit",
    "cherry-pick": "commit",
    revert: "commit",
    checkout: "move",
    branch: "move",
    clone: "move",
    rebase: "rewrite",
    reset: "rewrite",
    merge: "merge",
    pull: "merge",
  };

  let listEl = $state<HTMLUListElement | null>(null);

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

  let confirmEl = $state<HTMLElement | null>(null);

  /** 第一步只进入确认；第二步才真正恢复。确认说明在两栏下方，窄窗口里滚到可见。 */
  async function askConfirm() {
    if (!preview?.canRestore || blocked) return;
    confirming = true;
    await tick();
    confirmEl?.scrollIntoView?.({ block: "nearest" });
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
    // 按键监听挂在 document：WebKit（macOS 的 Tauri）点击按钮不会让它获得焦点，
    // 打开时焦点也只落在卡片上，绑在列表上的 keydown 收不到 ↑/↓。
    document.addEventListener("keydown", onListKeydown);
    return () => document.removeEventListener("keydown", onListKeydown);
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

  function actionTone(action: string): string {
    return TONES[action] ?? "other";
  }

  /** 按键是否发生在可输入的控件里：那里的方向键留给控件自己。 */
  function isEditable(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
  }

  /**
   * ↑/↓ 在记录间移动并预览（焦点在操作记录弹窗内任意位置均可）；Home/End 只在焦点位于列表里时生效。
   * 当前位置优先取焦点所在的一条，没有时取已选中的一条。
   */
  function onListKeydown(event: KeyboardEvent) {
    if (!list || list.entries.length === 0 || working || confirming) return;
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!keys.includes(event.key) || !listEl) return;
    const active = document.activeElement;
    const inList = active instanceof Node && listEl.contains(active);
    if (!inList) {
      if (event.key === "Home" || event.key === "End") return;
      if (isEditable(event.target)) return;
      // 焦点在本弹窗之外（例如上层还有别的弹窗）时不接管。
      const card = listEl.closest(".modal-card");
      if (active instanceof Node && active !== document.body && card && !card.contains(active)) return;
    }
    event.preventDefault();
    const buttons = [...listEl.querySelectorAll<HTMLButtonElement>(".reflog-entry")];
    const focused = buttons.indexOf(active as HTMLButtonElement);
    const current = focused >= 0 ? focused : selected ? list.entries.findIndex((entry) => entry.index === selected?.index) : -1;
    const last = buttons.length - 1;
    const next =
      event.key === "Home" ? 0
      : event.key === "End" ? last
      : event.key === "ArrowDown" ? Math.min(last, current < 0 ? 0 : current + 1)
      : Math.max(0, current < 0 ? 0 : current - 1);
    if (next === current) {
      if (focused < 0) buttons[next]?.focus();
      return;
    }
    buttons[next]?.focus();
    buttons[next]?.scrollIntoView({ block: "nearest" });
    const entry = list.entries[next];
    if (entry) void choose(entry);
  }

  /** Git 记录的说明去掉动作前缀，只留后半句（例如 “moving from main to feature”）。 */
  function detailOf(entry: ReflogEntry): string {
    const index = entry.message.indexOf(": ");
    return index >= 0 ? entry.message.slice(index + 2) : entry.message;
  }
</script>


<Modal
  title="操作记录"
  titleId="reflog-title"
  icon="history"
  size="xl"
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
    <div class="reflog-layout">
      <div class="reflog-pane reflog-pane-list">
        <div class="reflog-pane-head">
          <span>最近 {list.entries.length} 条{list.truncated ? "（已截断）" : ""}</span>
          {#if list.entries.length > 1}<span class="reflog-keys" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> 切换</span>{/if}
        </div>
        {#if list.entries.length === 0}
          <p class="fp-empty">还没有操作记录。</p>
        {:else}
          <ul class="reflog-list" aria-label="操作记录列表" bind:this={listEl}>
            {#each list.entries as entry (entry.index)}
              <li class="reflog-item" class:active={selected?.index === entry.index}>
                <button
                  type="button"
                  class="reflog-entry"
                  aria-pressed={selected?.index === entry.index}
                  title={`${entry.oid}\n${entry.message}`}
                  disabled={working}
                  onclick={(event) => {
                    // WebKit 点击按钮不聚焦，这里显式聚焦，让后续 ↑/↓ 从这一条接着走。
                    event.currentTarget.focus();
                    void choose(entry);
                  }}
                >
                  <span class={`reflog-action tone-${actionTone(entry.action)}`}>{actionLabel(entry.action)}</span>
                  <span class="reflog-detail truncate">{detailOf(entry) || entry.summary}</span>
                  <span class="reflog-sub">
                    <code class="fp-oid">{shortOid(entry.oid)}</code>
                    <time class="fp-date">{when(entry.at)}</time>
                  </span>
                  {#if entry.index === 0}<span class="reflog-current">当前</span>{/if}
                </button>
              </li>
            {/each}
            {#if list.truncated}<li class="fp-more">只列出最近 {list.entries.length} 条。</li>{/if}
          </ul>
        {/if}
      </div>

      <div class="reflog-pane reflog-pane-preview">
        {#if previewing}
          <p class="fp-loading reflog-placeholder" role="status"><span class="spinner"></span>正在核对恢复的影响…</p>
        {:else if preview && selected}
          <section class="reflog-preview" aria-label="恢复预览">
            <dl class="reflog-facts" aria-label="恢复对象">
              <div><dt>当前分支</dt><dd class="truncate" title={preview.branch ?? undefined}>{preview.branch ?? "（游离 HEAD）"}</dd></div>
              {#if preview.headOid}<div><dt>当前提交</dt><dd title={preview.headOid}><code>{shortOid(preview.headOid)}</code></dd></div>{/if}
              <div>
                <dt>恢复到</dt>
                <dd title={preview.target}>
                  <code>{shortOid(preview.target)}</code>
                  <span class={`reflog-action tone-${actionTone(selected.action)}`}>{actionLabel(selected.action)}</span>
                </dd>
              </div>
            </dl>
            {#if preview.canRestore}
              <CommitBriefList
                label="恢复后当前分支不再包含的提交"
                commits={preview.dropped}
                truncated={preview.droppedTruncated}
                tone="danger"
                empty="没有：当前分支的提交都会保留。"
              />
              <CommitBriefList
                label="恢复后找回的提交"
                commits={preview.recovered}
                truncated={preview.recoveredTruncated}
                tone="success"
                empty="没有需要找回的提交。"
              />
            {:else}
              <div class="callout warn" role="status">
                <Icon name="alert" size={15} />
                <span>{preview.note}</span>
              </div>
              {#if preview.localPaths.length > 0}
                <ul class="fp-list" aria-label="未提交的改动">
                  {#each preview.localPaths as path (path)}
                    <li class="fp-row"><Icon name="file" size={12} /><span class="fp-summary truncate" title={path}>{path}</span></li>
                  {/each}
                </ul>
              {/if}
            {/if}
          </section>
        {:else}
          <div class="reflog-placeholder">
            <Icon name="undo" size={20} />
            <p>选择左侧一条记录，查看把当前分支恢复到那一步会移除和找回哪些提交。</p>
          </div>
        {/if}
        <p class="reflog-footnote">
          <Icon name="info" size={13} />
          <span>恢复使用 reset --keep，只移动当前分支，不会推送。未提交的内容无法找回：恢复前请先提交或临时保存。</span>
        </p>
      </div>
    </div>
  {/if}

  {#if confirming && preview}
    <div class="callout warn" role="alert" bind:this={confirmEl}>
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
        onclick={() => void askConfirm()}
      >
        <Icon name="undo" size={14} />恢复到这一步…
      </button>
    {/if}
  {/snippet}
</Modal>

<style>
  .reflog-layout {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
    gap: var(--space-12);
    height: min(56vh, 460px);
    min-height: 0;
  }
  .reflog-pane {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    min-width: 0;
    min-height: 0;
  }
  .reflog-pane-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
  }
  .reflog-keys {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }
  .reflog-keys kbd {
    padding: 0 4px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xs);
    font-family: var(--mono);
    font-size: var(--text-micro);
    line-height: 14px;
  }
  .reflog-list {
    flex: 1;
    min-height: 0;
    margin: 0;
    padding: 0;
    list-style: none;
    overflow: auto;
    border-radius: var(--radius);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .reflog-item + .reflog-item {
    border-top: 1px solid var(--border);
  }
  .reflog-item.active {
    background: var(--accent-soft);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  .reflog-entry {
    display: grid;
    grid-template-columns: 5.4em minmax(0, 1fr) auto;
    grid-template-rows: auto auto;
    align-items: center;
    column-gap: var(--space-8);
    row-gap: 1px;
    width: 100%;
    min-width: 0;
    padding: var(--space-6) var(--space-8) var(--space-6) var(--space-12);
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: var(--text-xs);
    text-align: left;
    cursor: pointer;
  }
  .reflog-entry:hover:not(:disabled) {
    background: var(--hover);
  }
  .reflog-entry:focus-visible {
    outline: 2px solid var(--focus, var(--accent));
    outline-offset: -2px;
  }
  .reflog-entry > .reflog-action {
    grid-row: 1 / span 2;
    justify-self: stretch;
  }
  .reflog-detail {
    color: var(--fg);
    font-size: var(--text-sm);
  }
  .reflog-sub {
    grid-column: 2;
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
    color: var(--fg-subtle);
  }
  .reflog-current {
    grid-column: 3;
    grid-row: 1 / span 2;
    padding: 0 var(--space-6);
    border-radius: var(--radius-pill);
    background: var(--accent);
    color: var(--accent-fg);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    line-height: 18px;
  }
  .reflog-action {
    display: inline-block;
    padding: 0 var(--space-4);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    line-height: 18px;
    text-align: center;
    white-space: nowrap;
  }
  .reflog-action.tone-commit {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .reflog-action.tone-move {
    background: var(--info-soft);
    color: var(--info-text);
  }
  .reflog-action.tone-rewrite {
    background: var(--warning-soft);
    color: var(--warning-text);
  }
  .reflog-action.tone-merge {
    background: var(--purple-soft);
    color: var(--purple);
  }
  .reflog-pane-preview {
    overflow: auto;
    padding: var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
  }
  .reflog-preview {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .reflog-facts {
    display: grid;
    gap: var(--space-4);
    margin: 0;
    font-size: var(--text-xs);
  }
  .reflog-facts > div {
    display: grid;
    grid-template-columns: 5em minmax(0, 1fr);
    align-items: center;
    gap: var(--space-8);
  }
  .reflog-facts dt {
    color: var(--fg-subtle);
  }
  .reflog-facts dd {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
    margin: 0;
    color: var(--fg);
    font-family: var(--mono);
  }
  .reflog-facts dd .reflog-action {
    font-family: var(--font);
  }
  .reflog-placeholder {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-8);
    padding: var(--space-16);
    color: var(--fg-subtle);
    font-size: var(--text-sm);
    text-align: center;
  }
  .reflog-placeholder p {
    max-width: 26em;
    margin: 0;
    line-height: var(--leading-normal);
  }
  .reflog-footnote {
    display: flex;
    align-items: flex-start;
    gap: var(--space-6);
    margin: auto 0 0;
    padding-top: var(--space-8);
    border-top: 1px solid var(--border);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }
  .reflog-footnote :global(.icon) {
    flex: none;
    margin-top: 2px;
  }
  @media (max-width: 860px) {
    .reflog-layout {
      grid-template-columns: minmax(0, 1fr);
      height: auto;
    }
    .reflog-list {
      max-height: 240px;
    }
  }
</style>
