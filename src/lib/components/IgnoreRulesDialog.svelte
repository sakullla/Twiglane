<script module lang="ts">
  import type { IgnoreFileKind } from "../types";

  export const IGNORE_RULE_OPS = ["ignoreFileRead", "ignoreFileWrite", "ignoredTrackedFiles", "untrackPaths"] as const;

  export const IGNORE_FILE_TABS: readonly { kind: IgnoreFileKind; label: string; hint: string }[] = [
    { kind: "gitignore", label: ".gitignore", hint: "仓库根目录的 .gitignore，会随提交共享给其他人" },
    { kind: "exclude", label: "info/exclude", hint: ".git/info/exclude，只对本机这个仓库生效，不会提交" },
  ];

  /**
   * 忽略规则入口的不可用原因：远端组件缺少相关能力时提示升级；可用时返回 null。
   * `hasCapability` 缺省视为全部支持（本地仓库）。
   */
  export function ignoreRulesUnavailableReason(path: string, hasCapability?: (key: string, capability: string) => boolean): string | null {
    if (!hasCapability) return null;
    return IGNORE_RULE_OPS.every((op) => hasCapability(path, op)) ? null : "远端组件版本过旧，升级远端组件后才能编辑忽略规则";
  }
</script>

<script lang="ts">
  import { onMount, untrack } from "svelte";
  import * as apiModule from "../api";
  import { normalizeError } from "../errors";
  import { GITIGNORE_TEMPLATES, gitignoreTemplate, insertTemplate } from "../gitignore-templates";
  import { toasts } from "../toasts.svelte";
  import type { IgnoreFileContent, IgnoredTrackedFiles, StatusSnapshot } from "../types";
  import { BUSY_REASON } from "../ui";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import EmptyState from "./EmptyState.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SelectMenu from "./SelectMenu.svelte";

  const { api } = apiModule;

  /**
   * 忽略规则编辑（R10）：`.gitignore` 与 `info/exclude` 两个页签；
   * 读取时记下内容哈希，保存时带上，文件在此期间被改过则拒绝覆盖并提示重新加载；
   * 模板插入跳过已有规则；保存后列出「被忽略但仍被跟踪」的文件，勾选后可取消跟踪（不删除工作区文件）。
   */
  interface Props {
    /** 仓库键（本地路径或 ssh://…）。 */
    path: string;
    generation: number;
    /** 写锁或其他任务进行中：保存与取消跟踪就地禁用。 */
    disabled?: boolean;
    nextId: () => number;
    initialKind?: IgnoreFileKind;
    onClose: () => void;
    onGeneration?: (generation: number) => void;
    /** 保存或取消跟踪后的最新工作区状态。 */
    onSnapshot?: (snapshot: StatusSnapshot) => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    path,
    generation,
    disabled = false,
    nextId,
    initialKind = "gitignore",
    onClose,
    onGeneration,
    onSnapshot,
    returnFocus = null,
  }: Props = $props();

  interface TabState {
    file: IgnoreFileContent | null;
    draft: string;
    loading: boolean;
    error: string | null;
    conflict: boolean;
  }

  function emptyTab(): TabState {
    return { file: null, draft: "", loading: false, error: null, conflict: false };
  }

  let tab = $state<IgnoreFileKind>(untrack(() => initialKind));
  let tabs = $state<Record<IgnoreFileKind, TabState>>({ gitignore: emptyTab(), exclude: emptyTab() });
  let saving = $state(false);
  let templateNote = $state<string | null>(null);
  let tracked = $state<IgnoredTrackedFiles | null>(null);
  let trackedLoading = $state(false);
  let trackedError = $state<string | null>(null);
  let selected = $state<Set<string>>(new Set());
  let untracking = $state(false);
  let closePrompt = $state(false);
  let seenGeneration = 0;
  const loadSerial: Record<IgnoreFileKind, number> = { gitignore: 0, exclude: 0 };

  let unavailable = $derived(
    ignoreRulesUnavailableReason(path, (apiModule as { remoteHasCapability?: (key: string, capability: string) => boolean }).remoteHasCapability),
  );
  let current = $derived(tabs[tab]);
  let dirtyKinds = $derived(
    (Object.keys(tabs) as IgnoreFileKind[]).filter((kind) => tabs[kind].file !== null && tabs[kind].draft !== tabs[kind].file!.content),
  );
  let busy = $derived(saving || untracking);

  function currentGeneration(): number {
    return Math.max(generation, seenGeneration);
  }

  function noteGeneration(next: number | undefined | null): void {
    if (typeof next !== "number" || next <= seenGeneration) return;
    seenGeneration = next;
    onGeneration?.(next);
  }

  function patchTab(kind: IgnoreFileKind, fields: Partial<TabState>): void {
    tabs = { ...tabs, [kind]: { ...tabs[kind], ...fields } };
  }

  async function loadFile(kind: IgnoreFileKind): Promise<void> {
    if (unavailable) return;
    const serial = ++loadSerial[kind];
    patchTab(kind, { loading: true, error: null });
    try {
      const file = await api.ignoreFileRead(path, kind, currentGeneration(), nextId());
      if (serial !== loadSerial[kind]) return;
      noteGeneration(file.generation);
      patchTab(kind, { file, draft: file.content, loading: false, conflict: false });
    } catch (error) {
      if (serial !== loadSerial[kind]) return;
      const failure = normalizeError(error);
      noteGeneration(failure.generation);
      patchTab(kind, { loading: false, error: failure.message });
    }
  }

  function selectTab(kind: IgnoreFileKind): void {
    tab = kind;
    templateNote = null;
    if (!tabs[kind].file && !tabs[kind].loading) void loadFile(kind);
  }

  function tabKeydown(event: KeyboardEvent): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const order = IGNORE_FILE_TABS.map((entry) => entry.kind);
    const at = order.indexOf(tab);
    const next =
      event.key === "Home" ? order[0] : event.key === "End" ? order[order.length - 1] : order[(at + (event.key === "ArrowRight" ? 1 : order.length - 1)) % order.length];
    selectTab(next);
    document.getElementById(`ignore-tab-${next}`)?.focus();
  }

  function applyTemplate(id: string): void {
    const template = gitignoreTemplate(id);
    if (!template || !current.file) return;
    const result = insertTemplate(current.draft, template);
    patchTab(tab, { draft: result.content });
    templateNote =
      result.added.length === 0
        ? `模板「${template.label}」里的规则都已存在，未改动。`
        : result.skipped.length > 0
          ? `已插入「${template.label}」${result.added.length} 条规则，跳过已有的 ${result.skipped.length} 条。`
          : `已插入「${template.label}」${result.added.length} 条规则。`;
  }

  let saveBlocked = $derived.by((): string | null => {
    if (unavailable) return unavailable;
    if (disabled || busy) return BUSY_REASON;
    if (current.loading) return "正在读取忽略规则";
    if (!current.file) return "忽略规则尚未读取";
    if (current.conflict) return "文件已在外部修改，请先重新加载";
    if (current.draft === current.file.content) return "没有修改";
    return null;
  });

  async function save(): Promise<void> {
    if (saveBlocked || !current.file) return;
    const kind = tab;
    const file = current.file;
    saving = true;
    patchTab(kind, { error: null });
    try {
      const result = await api.ignoreFileWrite(path, kind, tabs[kind].draft, file.exists ? file.hash : "", currentGeneration(), nextId());
      noteGeneration(result.generation);
      patchTab(kind, { file: result.file, draft: result.file.content, conflict: false });
      if (result.snapshot) onSnapshot?.(result.snapshot);
      toasts.push({ tone: "success", message: `已保存 ${IGNORE_FILE_TABS.find((entry) => entry.kind === kind)?.label ?? kind}。`, dedupeKey: "ignore-rules-saved" });
      void loadTracked();
    } catch (error) {
      const failure = normalizeError(error);
      noteGeneration(failure.generation);
      if (failure.code === "file_changed") patchTab(kind, { conflict: true, error: failure.message });
      else patchTab(kind, { error: failure.message });
    } finally {
      saving = false;
    }
  }

  async function copyDraft(): Promise<void> {
    try {
      await navigator.clipboard.writeText(current.draft);
      toasts.push({ tone: "info", message: "已复制你的修改，重新加载后可以再粘贴回来。", dedupeKey: "ignore-rules-copied" });
    } catch {
      toasts.push({ tone: "error", message: "复制失败，请手动选中文本复制。", dedupeKey: "ignore-rules-copied" });
    }
  }

  async function loadTracked(): Promise<void> {
    if (unavailable) return;
    trackedLoading = true;
    trackedError = null;
    try {
      const result = await api.ignoredTrackedFiles(path, currentGeneration(), nextId());
      noteGeneration(result.generation);
      tracked = result;
      // 只保留仍在列表里的勾选。
      const valid = new Set(result.paths);
      selected = new Set([...selected].filter((item) => valid.has(item)));
    } catch (error) {
      const failure = normalizeError(error);
      noteGeneration(failure.generation);
      trackedError = failure.message;
    } finally {
      trackedLoading = false;
    }
  }

  function toggle(item: string): void {
    const next = new Set(selected);
    if (next.has(item)) next.delete(item);
    else next.add(item);
    selected = next;
  }

  let allSelected = $derived(Boolean(tracked && tracked.paths.length > 0 && tracked.paths.every((item) => selected.has(item))));

  function toggleAll(): void {
    if (!tracked) return;
    selected = allSelected ? new Set() : new Set(tracked.paths);
  }

  let untrackBlocked = $derived.by((): string | null => {
    if (unavailable) return unavailable;
    if (disabled || busy) return BUSY_REASON;
    if (selected.size === 0) return "请先勾选要取消跟踪的文件";
    return null;
  });

  async function untrackSelected(): Promise<void> {
    if (untrackBlocked || !tracked) return;
    const paths = tracked.paths.filter((item) => selected.has(item));
    untracking = true;
    trackedError = null;
    try {
      const result = await api.untrackPaths(path, paths, currentGeneration(), nextId());
      noteGeneration(result.generation);
      if (result.snapshot) onSnapshot?.(result.snapshot);
      const removed = new Set(result.untracked);
      tracked = {
        ...tracked,
        paths: tracked.paths.filter((item) => !removed.has(item)),
        total: Math.max(0, tracked.total - removed.size),
      };
      selected = new Set([...selected].filter((item) => !removed.has(item)));
      toasts.push({
        tone: "success",
        message: `已取消跟踪 ${result.untracked.length} 个文件，工作区文件保留；提交后生效。`,
        dedupeKey: "ignore-rules-untracked",
      });
    } catch (error) {
      const failure = normalizeError(error);
      noteGeneration(failure.generation);
      trackedError = failure.message;
    } finally {
      untracking = false;
    }
  }

  function requestClose(): void {
    if (busy) return;
    if (dirtyKinds.length > 0) {
      closePrompt = true;
      return;
    }
    onClose();
  }

  onMount(() => {
    if (!unavailable) void loadFile(tab);
  });
</script>

<Modal
  title="忽略规则"
  titleId="ignore-rules-title"
  icon="eye"
  size="lg"
  task="ignore-rules"
  description="编辑仓库的 .gitignore 与本机专用的 info/exclude；保存后可把已被忽略却仍被跟踪的文件移出版本控制。"
  locked={busy}
  lockedAction={untracking ? "取消跟踪" : "保存忽略规则"}
  {returnFocus}
  onClose={requestClose}
>
  {#if unavailable}
    <EmptyState kind="error" title="无法编辑忽略规则" description={unavailable} />
  {:else}
    <div class="ignore-body" data-ignore-rules>
      <div class="ignore-toolbar">
        <div class="segmented" role="tablist" aria-label="忽略规则文件">
          {#each IGNORE_FILE_TABS as entry (entry.kind)}
            <button
              type="button"
              role="tab"
              id={`ignore-tab-${entry.kind}`}
              aria-selected={tab === entry.kind}
              aria-controls="ignore-tab-panel"
              tabindex={tab === entry.kind ? 0 : -1}
              data-ignore-tab={entry.kind}
              title={entry.hint}
              onclick={() => selectTab(entry.kind)}
              onkeydown={tabKeydown}
            >
              {entry.label}{#if dirtyKinds.includes(entry.kind)}<span class="ignore-dot" aria-label="未保存">•</span>{/if}
            </button>
          {/each}
        </div>
        <SelectMenu
          label="插入模板"
          value=""
          placeholder="插入模板…"
          options={GITIGNORE_TEMPLATES.map((template) => ({ value: template.id, label: template.label, detail: template.detail }))}
          disabled={!current.file || current.loading || busy}
          disabledReason={!current.file || current.loading ? "忽略规则读取完成后才能插入模板" : BUSY_REASON}
          onChange={applyTemplate}
        />
      </div>

      <div id="ignore-tab-panel" role="tabpanel" aria-labelledby={`ignore-tab-${tab}`} class="ignore-panel">
        <p class="ignore-hint">
          {IGNORE_FILE_TABS.find((entry) => entry.kind === tab)?.hint}
          {#if current.file}· <code>{current.file.path}</code>{#if !current.file.exists}（尚不存在，保存时创建）{/if}{/if}
        </p>
        {#if current.error}
          <div class={`settings-inline-note error ignore-error`} role="alert" data-ignore-error={current.conflict ? "file_changed" : "error"}>
            <Icon name="alert-circle" size={14} />
            <span>{current.error}</span>
            {#if current.conflict}
              <span class="ignore-error-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-ignore-reload disabled={busy} title={busy ? BUSY_REASON : "丢弃你的修改，读取文件当前内容"} onclick={() => void loadFile(tab)}>重新加载</button>
                <button type="button" class="btn btn-ghost btn-sm" data-ignore-copy-draft onclick={() => void copyDraft()}>复制我的修改</button>
              </span>
            {:else if !current.file}
              <button type="button" class="btn btn-secondary btn-sm" disabled={current.loading} title={current.loading ? "正在读取" : "重新读取"} onclick={() => void loadFile(tab)}>重试</button>
            {/if}
          </div>
        {/if}
        {#if current.loading && !current.file}
          <EmptyState kind="loading" compact title="正在读取忽略规则" />
        {:else if current.file}
          <textarea
            class="input ignore-editor"
            aria-label={`${IGNORE_FILE_TABS.find((entry) => entry.kind === tab)?.label} 内容`}
            spellcheck="false"
            autocomplete="off"
            wrap="off"
            data-ignore-editor={tab}
            readonly={busy}
            value={current.draft}
            oninput={(event) => patchTab(tab, { draft: event.currentTarget.value })}
            onkeydown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                event.stopPropagation();
                void save();
              }
            }}
          ></textarea>
          {#if templateNote}<p class="ignore-hint" role="status" data-ignore-template-note>{templateNote}</p>{/if}
        {/if}
      </div>

      {#if tracked || trackedLoading || trackedError}
        <section class="ignore-tracked" aria-labelledby="ignore-tracked-title" data-ignore-tracked>
          <header class="ignore-tracked-head">
            <h3 id="ignore-tracked-title">被忽略但仍被跟踪的文件</h3>
            {#if tracked && tracked.paths.length > 0}
              <button type="button" class="btn btn-ghost btn-sm" disabled={busy} title={busy ? BUSY_REASON : allSelected ? "取消全选" : "全选"} onclick={toggleAll}>{allSelected ? "取消全选" : "全选"}</button>
            {/if}
          </header>
          {#if trackedError}
            <p class="settings-inline-note error" role="alert" data-ignore-tracked-error><Icon name="alert-circle" size={14} />{trackedError}</p>
          {/if}
          {#if trackedLoading && !tracked}
            <EmptyState kind="loading" compact title="正在检查已跟踪的忽略文件" />
          {:else if tracked && tracked.paths.length === 0}
            <p class="ignore-hint" data-ignore-tracked-empty>没有被忽略却仍被跟踪的文件。</p>
          {:else if tracked}
            <p class="ignore-hint">
              这些文件已提交过，忽略规则对它们不生效。取消跟踪会把它们从索引中移除（工作区文件保留），提交后其他人拉取时会被删除。
              {#if tracked.truncated}<strong data-ignore-tracked-truncated>仅显示前 {tracked.paths.length} 个，共 {tracked.total} 个。</strong>{/if}
            </p>
            <ul class="ignore-tracked-list" aria-label="被忽略但仍被跟踪的文件">
              {#each tracked.paths as item (item)}
                <li>
                  <label class="ignore-tracked-row">
                    <input type="checkbox" checked={selected.has(item)} disabled={busy} title={busy ? BUSY_REASON : `勾选以取消跟踪 ${item}`} onchange={() => toggle(item)} data-ignore-tracked-path={item} />
                    <code>{item}</code>
                  </label>
                </li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}
    </div>
  {/if}

  {#snippet footer()}
    {#if !unavailable}
      <button
        type="button"
        class="btn btn-ghost"
        data-ignore-check-tracked
        disabled={busy || trackedLoading}
        title={busy ? BUSY_REASON : trackedLoading ? "正在检查" : "列出被当前忽略规则命中、但仍被跟踪的文件"}
        onclick={() => void loadTracked()}
      >检查已跟踪的忽略文件</button>
      {#if tracked && tracked.paths.length > 0}
        <button
          type="button"
          class="btn btn-secondary"
          data-ignore-untrack
          disabled={Boolean(untrackBlocked)}
          title={untrackBlocked ?? "从索引移除所选文件，保留工作区文件"}
          onclick={() => void untrackSelected()}
        >{untracking ? "处理中…" : `取消跟踪所选（${selected.size}）`}</button>
      {/if}
    {/if}
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" disabled={busy} title={busy ? BUSY_REASON : "关闭忽略规则"} onclick={requestClose}>关闭</button>
    {#if !unavailable}
      <button type="button" class="btn btn-primary" data-ignore-save disabled={Boolean(saveBlocked)} title={saveBlocked ?? "保存当前页签的忽略规则"} onclick={() => void save()}>
        {saving ? "保存中…" : "保存"}
      </button>
    {/if}
  {/snippet}
</Modal>

{#if closePrompt}
  <ConfirmDialog
    title="放弃未保存的忽略规则修改？"
    titleId="ignore-rules-discard-title"
    icon="alert"
    tone="warning"
    size="sm"
    message={`${dirtyKinds.map((kind) => IGNORE_FILE_TABS.find((entry) => entry.kind === kind)?.label ?? kind).join("、")} 有未保存的修改，关闭后会丢失。`}
    confirmLabel="放弃修改并关闭"
    cancelLabel="继续编辑"
    onConfirm={() => {
      closePrompt = false;
      onClose();
    }}
    onCancel={() => (closePrompt = false)}
    confirmAttrs={{ "data-ignore-discard-confirm": "" }}
  />
{/if}

<style>
  .ignore-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    min-height: 0;
  }
  .ignore-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-12);
    flex-wrap: wrap;
  }
  .ignore-dot {
    margin-left: var(--space-4);
    color: var(--accent-text);
  }
  .ignore-panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }
  .ignore-hint {
    margin: 0;
    color: var(--fg-muted);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    overflow-wrap: anywhere;
  }
  .ignore-hint code,
  .ignore-tracked-row code {
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .ignore-editor {
    width: 100%;
    min-height: 240px;
    height: 40vh;
    padding: var(--space-8) var(--space-12);
    resize: vertical;
    font-family: var(--mono);
    font-size: var(--text-sm);
    line-height: var(--leading-normal);
    white-space: pre;
  }
  .ignore-error {
    flex-wrap: wrap;
  }
  .ignore-error-actions {
    display: inline-flex;
    gap: var(--space-6);
    margin-left: auto;
  }
  .ignore-tracked {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }
  .ignore-tracked-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
  }
  .ignore-tracked-head h3 {
    margin: 0;
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
  }
  .ignore-tracked-list {
    max-height: 200px;
    margin: 0;
    padding: var(--space-4) 0;
    overflow: auto;
    list-style: none;
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .ignore-tracked-row {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-4) var(--space-12);
    cursor: pointer;
  }
</style>
