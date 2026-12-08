<script module lang="ts">
  import type { GitActivityEntry } from "../types";

  const HEIGHT_KEY = "twiglane.activityLog.height";
  const MIN_HEIGHT = 140;
  const WORKBENCH_RESERVE = 200;

  function loadHeight(): number | null {
    try {
      const value = Number(localStorage.getItem(HEIGHT_KEY));
      return Number.isFinite(value) && value >= MIN_HEIGHT ? value : null;
    } catch {
      return null;
    }
  }

  export function formatActivityTime(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return "--:--:--";
    try {
      const date = new Date(ms);
      const hh = String(date.getHours()).padStart(2, "0");
      const mm = String(date.getMinutes()).padStart(2, "0");
      const ss = String(date.getSeconds()).padStart(2, "0");
      return `${hh}:${mm}:${ss}`;
    } catch {
      return "--:--:--";
    }
  }

  export function formatActivityDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return "0 ms";
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(2)} s`;
  }

  export function formatActivityStatus(entry: GitActivityEntry): string {
    if (entry.status === "ok") return "成功";
    if (entry.status === "cancelled") return "已取消";
    return entry.exitCode !== null ? `失败 (${entry.exitCode})` : "失败";
  }

  /** 将一条或多条脱敏后的 Git 活动日志整理为可复制的诊断文本。 */
  export function formatActivityDiagnostic(entries: readonly GitActivityEntry[], repoPath: string): string {
    const header = [
      `Twiglane Git 活动日志诊断（共 ${entries.length} 条）`,
      `仓库：${repoPath}`,
      `说明：命令参数与输出均经凭据脱敏并按上限截断，仅驻留当前会话内存。`,
      "",
    ];
    if (entries.length === 0) {
      return [...header, "（当前无匹配记录）"].join("\n");
    }
    const blocks = entries.map((entry, index) => {
      const ts = Number.isFinite(entry.timestampMs) && entry.timestampMs > 0 ? new Date(entry.timestampMs).toISOString() : "unknown";
      const source = entry.source === "remote" ? "远端 SSH" : "本地";
      const kind = entry.kind === "write" ? "写入" : "读取";
      const lines = [
        `[${index + 1}] ${ts} | ${source} | ${kind} | ${formatActivityStatus(entry)} | ${formatActivityDuration(entry.durationMs)}`,
        `args: ${JSON.stringify(["git", ...entry.args])}`,
      ];
      if (entry.stdoutExcerpt.trim()) {
        lines.push(`stdout:\n${entry.stdoutExcerpt.trimEnd()}`);
      }
      if (entry.stderrExcerpt.trim()) {
        lines.push(`stderr:\n${entry.stderrExcerpt.trimEnd()}`);
      }
      return lines.join("\n");
    });
    return [...header, blocks.join("\n\n---\n\n")].join("\n") + "\n";
  }
</script>

<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import Icon from "./Icon.svelte";

  type FilterMode = "all" | "write" | "error";

  /**
   * 底部 Git 命令活动日志抽屉（R12）：
   * - 按当前仓库时间倒序展示本会话内已执行的脱敏 Git 操作记录；
   * - 切换仓库立即清空并重新读取，防止跨仓泄露；
   * - 展开时不抢夺编辑区/终端输入焦点，并按与 TerminalPanel 相同的契约回报实测高度供 Toast 避让。
   */
  interface Props {
    path: string;
    open: boolean;
    /** 仓库代次变化时在展开状态下自动刷新活动日志。 */
    generation?: number;
    onClose: () => void;
    onCopyText?: (text: string, label: string) => void;
    /** 展开时的实测高度（px）；收起或卸载时回报 0，供外壳协调 Toast 避让。 */
    onHeightChange?: (height: number) => void;
    /** 当前仓库失败记录数变化回调（可供状态栏徽标使用）。 */
    onErrorCountChange?: (count: number) => void;
  }

  let {
    path,
    open,
    generation = 0,
    onClose,
    onCopyText,
    onHeightChange,
    onErrorCountChange,
  }: Props = $props();

  let panel = $state<HTMLElement | null>(null);
  let entries = $state<GitActivityEntry[]>([]);
  let loading = $state(false);
  let clearing = $state(false);
  let error = $state<string | null>(null);
  let filter = $state<FilterMode>("all");
  let keyword = $state("");
  let expandedIds = $state<Set<number>>(new Set());
  let maximized = $state(false);
  let height = $state<number | null>(loadHeight());
  let resizing = $state(false);

  let loadSerial = 0;
  let loadedRepo = "";

  let writeCount = $derived(entries.filter((entry) => entry.kind === "write").length);
  let errorCount = $derived(entries.filter((entry) => entry.status === "error").length);

  $effect(() => {
    const count = errorCount;
    untrack(() => onErrorCountChange?.(count));
  });

  let filteredEntries = $derived.by(() => {
    const q = keyword.trim().toLocaleLowerCase();
    return entries.filter((entry) => {
      if (filter === "write" && entry.kind !== "write") return false;
      if (filter === "error" && entry.status !== "error") return false;
      if (!q) return true;
      const haystack = [
        "git",
        ...entry.args,
        entry.source === "remote" ? "远端 ssh remote" : "本地 local",
        entry.kind === "write" ? "写入 write" : "读取 read",
        formatActivityStatus(entry),
        entry.exitCode !== null ? String(entry.exitCode) : "",
        entry.stdoutExcerpt,
        entry.stderrExcerpt,
      ]
        .join(" ")
        .toLocaleLowerCase();
      return haystack.includes(q);
    });
  });

  function clampHeight(value: number): number {
    const viewport = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 720;
    const maxHeight = Math.max(MIN_HEIGHT, viewport - WORKBENCH_RESERVE);
    return Math.max(MIN_HEIGHT, Math.min(Math.round(value), maxHeight));
  }

  function saveHeight(value: number): void {
    try {
      localStorage.setItem(HEIGHT_KEY, String(value));
    } catch {
      // 本机存储不可用时跳过持久化。
    }
  }

  let lastReportedHeight = -1;
  function reportHeight(next: number): void {
    if (next === lastReportedHeight) return;
    lastReportedHeight = next;
    onHeightChange?.(next);
  }

  function measuredPanelHeight(): number {
    if (!open || !panel) return 0;
    const rectHeight = Math.round(panel.getBoundingClientRect().height);
    let current = rectHeight;
    if (current <= 0) {
      const viewport = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 720;
      if (maximized) current = Math.max(MIN_HEIGHT, Math.round(viewport - 66));
      else if (height !== null) current = Math.round(height);
      else current = Math.round(Math.min(320, Math.max(180, viewport * 0.34)));
    }
    const viewport = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 720;
    const maxOffset = Math.max(0, viewport - 180);
    return Math.min(current, maxOffset);
  }

  function syncPanelHeight(): void {
    reportHeight(measuredPanelHeight());
  }

  $effect(() => {
    const isOpen = open;
    const target = panel;
    if (!isOpen || !target) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncPanelHeight);
    observer?.observe(target);
    window.addEventListener("resize", syncPanelHeight);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncPanelHeight);
    };
  });

  $effect(() => {
    const isOpen = open;
    const target = panel;
    void height;
    void maximized;
    if (!isOpen || !target) {
      untrack(() => reportHeight(0));
      return;
    }
    untrack(syncPanelHeight);
  });

  onMount(() => {
    const onWindowResize = () => {
      if (height !== null) height = clampHeight(height);
    };
    window.addEventListener("resize", onWindowResize);
    return () => window.removeEventListener("resize", onWindowResize);
  });

  onDestroy(() => {
    loadSerial += 1;
    reportHeight(0);
  });

  async function refreshLog(repoPath = path): Promise<void> {
    if (!repoPath || typeof api.gitActivityLog !== "function") return;
    const serial = ++loadSerial;
    loading = true;
    error = null;
    try {
      const list = await api.gitActivityLog(repoPath);
      if (serial !== loadSerial || repoPath !== path) return;
      entries = Array.isArray(list) ? list : [];
    } catch (err) {
      if (serial !== loadSerial || repoPath !== path) return;
      error = normalizeError(err).message;
    } finally {
      if (serial === loadSerial) loading = false;
    }
  }

  /** 切换仓库立即隔离旧记录；展开时或代次更新时自动刷新当前仓库的活动日志。 */
  $effect(() => {
    const currentPath = path;
    const isOpen = open;
    void generation;
    untrack(() => {
      if (currentPath !== loadedRepo) {
        loadedRepo = currentPath;
        loadSerial += 1;
        entries = [];
        expandedIds = new Set();
        error = null;
      }
      if (isOpen && currentPath) {
        void refreshLog(currentPath);
      }
    });
  });

  async function clearLog(): Promise<void> {
    if (!path || clearing || typeof api.clearGitActivityLog !== "function") return;
    const repoPath = path;
    // 作废所有尚未返回的刷新请求，避免清空后被旧刷新结果回填。
    loadSerial += 1;
    loading = false;
    clearing = true;
    error = null;
    try {
      await api.clearGitActivityLog(repoPath);
      if (repoPath !== path) return;
      entries = [];
      expandedIds = new Set();
    } catch (err) {
      if (repoPath !== path) return;
      error = normalizeError(err).message;
    } finally {
      clearing = false;
    }
  }

  function toggleExpand(id: number): void {
    const next = new Set(expandedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expandedIds = next;
  }

  function copyDiagnostic(items: readonly GitActivityEntry[], label: string): void {
    const text = formatActivityDiagnostic(items, path);
    if (onCopyText) {
      onCopyText(text, label);
      return;
    }
    void navigator.clipboard?.writeText(text).catch(() => {});
  }

  function collapse(): void {
    const inside = panel?.contains(document.activeElement);
    onClose();
    if (inside) {
      void tick().then(() => document.querySelector<HTMLElement>("[data-app-main]")?.focus({ preventScroll: true }));
    }
  }

  function startResize(event: PointerEvent): void {
    if (maximized || event.button !== 0 || !panel) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = Math.round(panel.getBoundingClientRect().height) || height || 240;
    resizing = true;
    const onMove = (moveEvent: PointerEvent) => {
      height = clampHeight(startHeight + (startY - moveEvent.clientY));
    };
    const onUp = () => {
      resizing = false;
      if (height !== null) saveHeight(height);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function onResizerKey(event: KeyboardEvent): void {
    if (maximized) return;
    const current = height ?? Math.round(panel?.getBoundingClientRect().height ?? 240);
    if (event.key === "ArrowUp") {
      event.preventDefault();
      height = clampHeight(current + 24);
      saveHeight(height);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      height = clampHeight(current - 24);
      saveHeight(height);
    }
  }

  let panelStyle = $derived(!maximized && height !== null ? `height:${height}px` : undefined);
</script>

<section
  class="activity-log-panel"
  class:maximized
  class:resizing
  hidden={!open}
  aria-label="Git 活动日志"
  data-activity-log-panel
  style={panelStyle}
  bind:this={panel}
>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    class="activity-resizer"
    role="separator"
    aria-orientation="horizontal"
    aria-label="调整 Git 活动日志面板高度"
    tabindex={open && !maximized ? 0 : -1}
    onpointerdown={startResize}
    onkeydown={onResizerKey}
  ></div>

  <header class="activity-head" data-activity-header>
    <div class="activity-title">
      <Icon name="activity-log" size={13} />
      <strong>活动日志</strong>
      <span class="activity-total" title={`当前仓库共 ${entries.length} 条记录`}>{entries.length}</span>
    </div>

    <div class="segmented activity-filters" role="group" aria-label="活动日志筛选">
      <button
        type="button"
        data-activity-filter="all"
        aria-pressed={filter === "all"}
        onclick={() => (filter = "all")}
      >全部 {entries.length}</button>
      <button
        type="button"
        data-activity-filter="write"
        aria-pressed={filter === "write"}
        onclick={() => (filter = "write")}
      >写入 {writeCount}</button>
      <button
        type="button"
        data-activity-filter="error"
        aria-pressed={filter === "error"}
        onclick={() => (filter = "error")}
      >失败 {errorCount}</button>
    </div>

    <label class="activity-search">
      <Icon name="search" size={12} />
      <input
        type="search"
        placeholder="过滤命令或输出…"
        aria-label="过滤 Git 活动日志"
        autocomplete="off"
        spellcheck="false"
        bind:value={keyword}
      />
      {#if keyword}
        <button
          type="button"
          class="icon-btn xs"
          aria-label="清空过滤关键字"
          onclick={() => (keyword = "")}
        ><Icon name="x" size={11} /></button>
      {/if}
    </label>

    <span class="spacer"></span>

    <div class="activity-actions">
      <button
        type="button"
        class="icon-btn sm"
        data-activity-refresh
        disabled={loading}
        aria-label="刷新活动日志"
        title={loading ? "正在读取活动日志…" : "刷新当前仓库的 Git 活动日志"}
        onclick={() => void refreshLog()}
      >{#if loading}<span class="spinner"></span>{:else}<Icon name="refresh" size={13} />{/if}</button>
      <button
        type="button"
        class="icon-btn sm"
        data-activity-copy-all
        disabled={filteredEntries.length === 0}
        aria-label="复制诊断详情"
        title={filteredEntries.length === 0 ? "当前没有可复制的活动记录" : `复制当前显示的 ${filteredEntries.length} 条诊断详情`}
        onclick={() => copyDiagnostic(filteredEntries, `${filteredEntries.length} 条 Git 活动诊断详情`)}
      ><Icon name="copy" size={13} /></button>
      <button
        type="button"
        class="icon-btn sm"
        data-activity-clear
        disabled={clearing || entries.length === 0}
        aria-label="清空活动日志"
        title={entries.length === 0 ? "当前仓库没有活动记录" : "清空当前仓库的活动日志"}
        onclick={() => void clearLog()}
      ><Icon name="trash" size={13} /></button>
      <span class="activity-actions-sep" aria-hidden="true"></span>
      <button
        type="button"
        class="icon-btn sm"
        aria-label={maximized ? "还原活动日志面板高度" : "最大化活动日志面板"}
        title={maximized ? "还原面板高度" : "最大化面板"}
        onclick={() => (maximized = !maximized)}
      ><Icon name={maximized ? "minimize" : "maximize"} size={13} /></button>
      <button
        type="button"
        class="icon-btn sm"
        aria-label="收起 Git 活动日志"
        title="收起 Git 活动日志"
        onclick={collapse}
      ><Icon name="x" size={13} /></button>
    </div>
  </header>

  <div class="activity-body">
    {#if error}
      <div class="activity-state error" role="alert" data-activity-error>
        <Icon name="alert-circle" size={14} />
        <span>{error}</span>
        <button type="button" class="btn btn-secondary btn-sm" onclick={() => void refreshLog()}>重试</button>
      </div>
    {:else if filteredEntries.length === 0}
      <div class="activity-state" role="status" data-activity-empty>
        {#if entries.length === 0}
          <span>当前仓库本会话尚无 Git 活动记录。执行获取、暂存、提交等操作后将按时间倒序显示在此（仅驻留内存，自动脱敏）。</span>
        {:else}
          <span>没有匹配当前筛选条件的活动记录。</span>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onclick={() => {
              filter = "all";
              keyword = "";
            }}
          >重置筛选</button>
        {/if}
      </div>
    {:else}
      <ul class="activity-list" aria-label="Git 活动日志列表">
        {#each filteredEntries as entry (entry.id)}
          {@const expanded = expandedIds.has(entry.id)}
          <li
            class="activity-row"
            class:expanded
            data-activity-id={entry.id}
            data-activity-status={entry.status}
            data-activity-kind={entry.kind}
            data-activity-source={entry.source}
          >
            <div class="activity-row-main">
              <button
                type="button"
                class="activity-row-toggle"
                aria-expanded={expanded}
                aria-label={`展开或收起命令 git ${entry.args.join(" ")} 的输出详情`}
                onclick={() => toggleExpand(entry.id)}
              >
                <Icon name={expanded ? "chevron-down" : "chevron-right"} size={12} />
                <span class="activity-time">{formatActivityTime(entry.timestampMs)}</span>
                <span class={`activity-tag source ${entry.source}`}>{entry.source === "remote" ? "远端 SSH" : "本地"}</span>
                <span class={`activity-tag kind ${entry.kind}`}>{entry.kind === "write" ? "写入" : "读取"}</span>
                <code class="activity-cmd" title={`git ${entry.args.join(" ")}`}>git {entry.args.join(" ")}</code>
                <span class="activity-duration">{formatActivityDuration(entry.durationMs)}</span>
                <span class={`activity-tag status ${entry.status}`}>{formatActivityStatus(entry)}</span>
              </button>
              <button
                type="button"
                class="icon-btn xs activity-copy-one"
                aria-label={`复制第 ${entry.id} 条诊断详情`}
                title="复制此条诊断详情"
                onclick={() => copyDiagnostic([entry], "Git 活动诊断详情")}
              ><Icon name="copy" size={12} /></button>
            </div>
            {#if expanded}
              <div class="activity-detail" data-activity-detail={entry.id}>
                <div class="activity-detail-section">
                  <span class="activity-detail-label" title="已脱敏的 Git 命令参数">命令参数</span>
                  <div class="activity-args-list" role="list" aria-label="命令参数">
                    <code class="activity-arg" role="listitem">git</code>
                    {#each entry.args as arg, index (index)}
                      <code class="activity-arg" role="listitem">{arg}</code>
                    {/each}
                  </div>
                </div>
                {#if entry.stdoutExcerpt.trim()}
                  <div class="activity-detail-section">
                    <span class="activity-detail-label">标准输出</span>
                    <pre class="activity-output">{entry.stdoutExcerpt}</pre>
                  </div>
                {/if}
                {#if entry.stderrExcerpt.trim()}
                  <div class="activity-detail-section">
                    <span class="activity-detail-label">标准错误</span>
                    <pre class="activity-output stderr">{entry.stderrExcerpt}</pre>
                  </div>
                {/if}
                {#if !entry.stdoutExcerpt.trim() && !entry.stderrExcerpt.trim()}
                  <p class="activity-detail-empty">无标准输出或标准错误内容。</p>
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</section>

<style>
  .activity-log-panel {
    display: flex;
    flex-direction: column;
    flex: none;
    height: clamp(180px, 32vh, 320px);
    min-height: 140px;
    max-height: calc(100% - var(--titlebar-height, 40px) - 160px);
    background: var(--surface);
    border-top: 1px solid var(--border);
    position: relative;
    z-index: 1;
  }
  .activity-log-panel[hidden] {
    display: none;
  }
  .activity-log-panel.maximized {
    position: absolute;
    top: var(--titlebar-height, 40px);
    bottom: var(--statusbar-height);
    left: 0;
    right: 0;
    height: auto;
    max-height: none;
    z-index: 5;
    border-top: 0;
  }
  .activity-log-panel.resizing {
    user-select: none;
    -webkit-user-select: none;
  }
  .activity-resizer {
    position: absolute;
    top: -3px;
    left: 0;
    right: 0;
    height: 6px;
    cursor: ns-resize;
    z-index: 2;
    outline: none;
  }
  .activity-resizer::after {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    top: 2px;
    height: 2px;
    background: transparent;
    transition: background var(--duration-fast) var(--ease);
  }
  .activity-resizer:hover::after,
  .activity-resizer:focus-visible::after,
  .activity-log-panel.resizing .activity-resizer::after {
    background: var(--accent);
  }
  .activity-log-panel.maximized .activity-resizer {
    display: none;
  }
  .activity-head {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    height: 36px;
    padding: 0 var(--space-8);
    flex: none;
    flex-wrap: nowrap;
    overflow: hidden;
    background: var(--surface-2);
    box-shadow: inset 0 -1px 0 var(--border);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .activity-title {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    flex: none;
    color: var(--fg);
    white-space: nowrap;
  }
  .activity-total {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 var(--space-6);
    border-radius: var(--radius-pill);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .activity-filters {
    flex: none;
  }
  .activity-search {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    height: var(--control-segmented);
    padding: 0 var(--space-6);
    background: var(--surface);
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
    color: var(--fg-subtle);
    min-width: 110px;
    max-width: 220px;
    flex: 1 1 150px;
  }
  .activity-search:focus-within {
    border-color: var(--focus);
    box-shadow: var(--focus-ring);
  }
  .activity-search input {
    border: 0;
    background: transparent;
    color: var(--fg);
    font: inherit;
    min-width: 0;
    flex: 1;
    outline: none;
  }
  .activity-actions {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    flex: none;
  }
  .activity-actions-sep {
    width: 1px;
    height: 14px;
    margin: 0 var(--space-2);
    background: var(--border);
    flex: none;
  }
  .activity-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    background: var(--surface);
  }
  .activity-state {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-8);
    padding: var(--space-24) var(--space-16);
    color: var(--fg-muted);
    font-size: var(--text-sm);
  }
  .activity-state.error {
    color: var(--danger-text);
  }
  .activity-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .activity-row {
    border-bottom: 1px solid var(--border);
  }
  .activity-row-main {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding-right: var(--space-6);
  }
  .activity-row-main:hover {
    background: var(--hover);
  }
  .activity-row-toggle {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex: 1;
    min-width: 0;
    padding: var(--space-6) var(--space-8);
    border: 0;
    background: transparent;
    color: var(--fg);
    font-size: var(--text-xs);
    text-align: left;
    cursor: pointer;
  }
  .activity-row-toggle:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .activity-time,
  .activity-duration {
    flex: none;
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    color: var(--fg-subtle);
  }
  .activity-cmd {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--mono);
    color: var(--fg);
  }
  .activity-tag {
    display: inline-flex;
    align-items: center;
    height: var(--control-pill-sm);
    padding: 0 var(--space-6);
    border-radius: var(--radius-pill);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    flex: none;
    white-space: nowrap;
    background: var(--surface-3);
    color: var(--fg-muted);
  }
  .activity-tag.source.remote {
    background: var(--info-soft);
    color: var(--info-text);
  }
  .activity-tag.kind.write {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .activity-tag.status.ok {
    background: var(--success-soft);
    color: var(--success-text);
  }
  .activity-tag.status.error {
    background: var(--danger-soft);
    color: var(--danger-text);
  }
  .activity-tag.status.cancelled {
    background: var(--warning-soft);
    color: var(--warning-text);
  }
  .activity-detail {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    padding: var(--space-8) var(--space-16) var(--space-12);
    background: var(--surface-2);
    border-top: 1px solid var(--border);
  }
  .activity-detail-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .activity-detail-label {
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--fg-subtle);
  }
  .activity-args-list {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-4);
  }
  .activity-arg {
    padding: var(--space-2) var(--space-6);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-xs);
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg);
  }
  .activity-output {
    margin: 0;
    padding: var(--space-8);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-family: var(--mono);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    color: var(--fg);
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 180px;
    overflow: auto;
  }
  .activity-output.stderr {
    border-color: var(--danger-soft);
    color: var(--danger-text);
  }
  .activity-detail-empty {
    margin: 0;
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }
</style>
