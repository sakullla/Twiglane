<script lang="ts">
  import { tick, untrack } from "svelte";
  import { effectiveShortcutLabel, isImeComposing } from "../shortcut-bindings.svelte";
  import { fileTone, highlightParts, matchSnippet } from "../file-kind";
  import {
    SEARCH_ROW_HEIGHT,
    contentSearchRows,
    pathSearchRows,
    type FilesStore,
  } from "../files.svelte";
  import { scrollIndexIntoView, visibleRange } from "../layout";
  import { splitPath } from "../ui";
  import Icon from "./Icon.svelte";

  /**
   * 仓库搜索：路径快速打开与全文搜索是两个各自独立的输入，各自带范围与结果；
   * 目录树的过滤框仍在树上。三种操作不共用一个含义模糊的输入框。
   *
   * 结果按固定行高虚拟化；路径结果是扁平列表，全文结果按文件分组。
   * 方向键在可选行之间移动，Enter 打开目标（全文跳到行），Esc 先清空查询再收起面板。
   */
  interface Props {
    store: FilesStore;
    disabled: boolean;
    /** 当前展开的是哪一种搜索：由文件视图显式切换，不靠猜。 */
    mode: "path" | "content";
    onMode: (mode: "path" | "content") => void;
    onClose: () => void;
    /** 统一入口：打开一个路径，并（全文结果时）定位到行。 */
    onOpen: (path: string, line: number | null, column?: number) => void | Promise<boolean>;
  }

  let { store, disabled: _disabled, mode, onMode, onClose, onOpen }: Props = $props();

  let scrollTop = $state(0);
  let viewport = $state(0);
  let list = $state<HTMLDivElement | null>(null);
  let active = $state(-1);
  let input = $state<HTMLInputElement>();
  let opening = $state(-1);
  let openError = $state("");
  let request = 0;
  const resultsId = $props.id();
  const presentation = $derived(mode === "path" ? store.pathResult : store.contentResult);

  let pathRows = $derived(pathSearchRows(store.pathResult));
  let contentRows = $derived(contentSearchRows(store.contentResult));
  let rows = $derived(mode === "path" ? pathRows.length : contentRows.length);
  let query = $derived(mode === "path" ? store.pathQuery : store.contentQuery);

  /** 可选中的行：分组标题不是目标，方向键跳过它们。 */
  let selectable = $derived(
    mode === "path"
      ? pathRows.map((_row, index) => index)
      : contentRows.flatMap((row, index) => (row.kind === "match" ? [index] : [])),
  );

  const position = $derived(selectable.indexOf(active));
  let range = $derived(visibleRange(rows, scrollTop, viewport, SEARCH_ROW_HEIGHT));

  // 手动滚动到远处时仍保留 aria-activedescendant 指向的那一行。
  const rendered = $derived.by(() => {
    const indices = Array.from({ length: Math.max(0, range.end - range.start) }, (_, i) => range.start + i);
    if (active >= 0 && active < rows && (active < range.start || active >= range.end)) indices.push(active);
    return indices;
  });

  function reveal(index: number): void {
    const top = mode === "content" && contentRows[index - 1]?.kind === "group"
      && index * SEARCH_ROW_HEIGHT <= scrollTop + SEARCH_ROW_HEIGHT ? index - 1 : index;
    const next = scrollIndexIntoView(top, scrollTop, viewport || list?.clientHeight || 280, SEARCH_ROW_HEIGHT);
    scrollTop = next;
    if (list) list.scrollTop = next;
  }

  $effect(() => {
    const field = input;
    if (field) void tick().then(() => {
      if (field.isConnected && !field.closest("[inert]")) field.focus({ preventScroll: true });
    });
  });

  // 同样多的命中也可能来自另一个范围，使用实际结果对象判断是否切换。
  $effect(() => {
    const current = presentation;
    const first = selectable[0];
    const kind = mode;
    const text = query;
    untrack(() => {
      request += 1;
      openError = "";
      opening = -1;
      active = current && text.trim() ? first ?? -1 : -1;
      scrollTop = 0;
      if (list) list.scrollTop = 0;
      if (!current || !text.trim()) return;
      const remembered = last.get(kind);
      if (remembered?.result !== current || !selectable.includes(remembered.index)) return;
      active = remembered.index;
      void tick().then(() => {
        if (presentation === current && mode === kind && list) {
          scrollTop = remembered.top;
          list.scrollTop = scrollTop;
        }
      });
    });
  });

  const last = new Map<typeof mode, { index: number; top: number; result: typeof presentation }>();

  function switchMode(next: typeof mode) {
    if (next === mode) {
      input?.focus();
      return;
    }
    last.set(mode, { index: active, top: scrollTop, result: presentation });
    onMode(next);
  }

  async function open(index: number): Promise<void> {
    if (index < 0 || !presentation || statusBusy || opening === index) return;
    const row = mode === "path" ? pathRows[index] : contentRows[index];
    if (!row || row.kind === "group") return;
    const ticket = ++request;
    opening = active = index;
    openError = "";
    input?.focus({ preventScroll: true });
    reveal(active);
    const placed = row.kind === "match" ? await onOpen(row.path, row.line, row.column) : await onOpen(row.path, null);
    if (ticket !== request) return;
    opening = -1;
    if (placed === false) openError = "无法定位到 " + row.path + "，请重新搜索。";
  }

  function move(delta: number, preview = false): void {
    if (!selectable.length) return;
    const next = Math.max(0, Math.min(selectable.length - 1, position + delta));
    active = selectable[next];
    reveal(active);
    if (preview) void open(active);
  }

  function update(value: string) {
    if (query === value) return;
    if (mode === "path") store.setPathQuery(value);
    else store.setContentQuery(value);
  }

  function clear() {
    update("");
    input?.focus();
  }

  function onKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || isImeComposing(event) || event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.shiftKey || !["Home", "End"].includes(event.key)) return;
      move(event.key === "End" ? selectable.length : -selectable.length);
    } else if (mode === "content" && event.key === "F3") {
      move(event.shiftKey ? -1 : 1, true);
    } else if (event.shiftKey) return;
    else if (event.key === "Escape") {
      if (query) clear();
      else onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      const page = Math.max(1, Math.floor((viewport || 280) / SEARCH_ROW_HEIGHT) - 1);
      move(event.key === "PageDown" ? page : -page);
    } else if (event.key === "Enter") {
      void open(active);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function pathStatus(): string[] {
    if (store.pathError) return [store.pathError];
    if (store.pathBusy) return ["正在查找路径…"];
    const result = store.pathResult;
    if (!result) return [];
    if (result.entries.length === 0) {
      return [result.scanned === 0 ? "仓库里没有可以匹配的路径" : "没有匹配的路径"];
    }
    return [`${result.entries.length} 条路径${result.truncated ? "（已截断，请收窄查询）" : ""}`];
  }

  function contentStatus(): string[] {
    if (store.contentError) return [store.contentError];
    if (store.contentBusy) return ["正在搜索工作区文本…"];
    const result = store.contentResult;
    if (!result) return [];
    const parts: string[] = [];
    const files = new Set(result.matches.map((match) => match.path)).size;
    parts.push(
      result.matches.length === 0
        ? result.filesScanned === 0 ? "没有可读的文本文件" : "没有匹配"
        : `${result.matches.length} 处匹配 · ${files} 个文件`,
    );
    // 目录范围由结果自己带回：界面显示的路径和结果集必须说的是同一个目录。
    if (result.scope === "directory") parts.push(`范围 ${result.scopePath || "仓库根目录"}`);
    if (store.contentScopeStale) parts.push("选中目录已变化，正在按新目录重查");
    if (result.truncated) parts.push("已截断，请缩小范围");
    if (result.textTruncated) parts.push("片段被截短");
    if (result.skippedFiles > 0) parts.push(`跳过 ${result.skippedFiles} 个文件`);
    return parts;
  }

  let statusParts = $derived(openError ? [openError] : mode === "path" ? pathStatus() : contentStatus());
  let statusDanger = $derived(!!openError || Boolean(mode === "path" ? store.pathError : store.contentError));
  /* 正在飞的请求不该被第二个重试挤掉：按钮只在空闲时可点。 */
  let statusBusy = $derived(mode === "path" ? store.pathBusy : store.contentBusy);

  /**
   * 读取失败的恢复入口就地放在原因旁边：同一个查询重发一次。
   * 目录读取失败与输入的关键词无关，所以全文这边另给「重新读取目录」，
   * 它按当前代次重读已展开的目录并自动重跑搜索，不需要用户先关掉搜索去别处找。
   */
  async function retry(): Promise<void> {
    openError = "";
    if (mode === "path") store.retryPathSearch();
    else store.retryContentSearch();
    await restoreSearchFocus();
  }

  async function reloadDirectories(): Promise<void> {
    void store.revalidate(true);
    await restoreSearchFocus();
  }

  /**
   * 恢复入口点击后，失败块会随请求开始被撤下、失败返回后再重建；焦点不能掉到 body。
   * 否则键盘用户每次重试都要从页面开头重新 Tab。重试期间把焦点放回本次搜索的输入框，
   * 失败再次出现时 role="alert" 会播报原因，重试按钮也仍可 Tab 回去。
   */
  async function restoreSearchFocus(): Promise<void> {
    await tick();
    input?.focus({ preventScroll: true });
  }
</script>

{#snippet marked(text: string, needle: string)}
  {@const parts = highlightParts(text, needle)}
  {#if parts}{parts.before}<mark>{parts.match}</mark>{parts.after}{:else}{text}{/if}
{/snippet}

<section class="file-search" aria-label="仓库搜索">
  <div class="file-search-head">
    <div class="segmented file-search-tabs" role="group" aria-label="搜索方式">
      <button
        type="button"
        data-search-scope="path"
        aria-pressed={mode === "path"}
        aria-label="按路径打开"
        title={`按仓库相对路径查找文件${effectiveShortcutLabel("files.quickOpen") ? `（${effectiveShortcutLabel("files.quickOpen")}）` : ""}；只查路径，不读取文件内容`}
        onclick={() => switchMode("path")}
      ><Icon name="file" size={13} /><span>文件名</span></button>
      <button
        type="button"
        data-search-scope="content"
        aria-pressed={mode === "content"}
        aria-label="全仓库文本搜索"
        title="在工作区文本里查找固定字符串；结果是文件内容命中，不是目录树筛选"
        onclick={() => switchMode("content")}
      ><Icon name="search" size={13} /><span>全文</span></button>
    </div>
    <span class="spacer"></span>
    {#if mode === "content" && selectable.length > 0}
      <div class="search-hit-steps" role="group" aria-label="连续浏览匹配">
        <span class="search-hit-position" title={`第 ${position + 1} 处，共 ${selectable.length} 处匹配`}>{position + 1} / {selectable.length}</span>
        <button type="button" class="icon-btn sm" title="打开上一处匹配 · Shift + F3" aria-label="打开上一处匹配"
          disabled={position <= 0} onclick={() => move(-1, true)}><Icon name="chevron-up" size={14} /></button>
        <button type="button" class="icon-btn sm" title="打开下一处匹配 · F3" aria-label="打开下一处匹配"
          disabled={position + 1 >= selectable.length} onclick={() => move(1, true)}><Icon name="chevron-down" size={14} /></button>
      </div>
    {/if}
    <button type="button" class="icon-btn sm" aria-label="关闭搜索" title="回到文件树（Esc 清空后再次按下）" onclick={onClose}>
      <Icon name="x" size={14} />
    </button>
  </div>

  {#key mode}
    <div class="field sm">
      <Icon name="search" size={13} />
      <input
        bind:this={input}
        id={mode === "path" ? "file-quick-open" : "file-content-search"}
        data-search-scope={mode}
        aria-label={mode === "path" ? "按路径打开文件" : "全仓库文本搜索"}
        placeholder={mode === "path" ? "输入文件名或路径片段" : "查找文本"}
        title={mode === "path" ? "范围：仓库路径（文件名与目录），只查路径，不读取文件内容" : "范围：工作区文本，打开结果会定位到命中行"}
        autocomplete="off"
        spellcheck="false"
        value={query}
        aria-controls={rows ? resultsId : undefined}
        aria-activedescendant={active >= 0 && active < rows ? (mode === "path" ? "quick-path-" : "content-hit-") + active : undefined}
        oninput={(event) => { if (!(event instanceof InputEvent && event.isComposing)) update(event.currentTarget.value); }}
        oncompositionend={(event) => update(event.currentTarget.value)}
        onkeydown={onKey}
      />
      {#if statusBusy || opening >= 0}<span class="spinner" aria-hidden="true"></span>{/if}
      {#if query}
        <button type="button" class="field-clear" title="清除搜索词 · Esc" aria-label="清除搜索词" onclick={clear}><Icon name="x" size={12} /></button>
      {/if}
    </div>
  {/key}
  {#if mode === "content"}
    <div class="file-search-scopes">
      <div class="segmented" role="group" aria-label="搜索范围">
        <button
          type="button"
          aria-pressed={store.scopeKind === "repository"}
          onclick={() => store.setScopeKind("repository")}
        >全仓库</button>
        <button
          type="button"
          aria-pressed={store.scopeKind === "directory"}
          disabled={store.currentDirectory === null}
          title={
            store.currentDirectory === null
              ? "先在文件树里选中一个目录或文件"
              : store.scopeKind === "directory" && store.contentResult?.scope === "directory"
                ? `只在 ${store.contentScopePath || "仓库根目录"} 里搜索`
                : `只在 ${store.currentDirectory || "仓库根目录"} 里搜索`
          }
          onclick={() => store.setScopeKind("directory")}
        >当前目录</button>
        <button
          type="button"
          aria-pressed={store.scopeKind === "changed"}
          title="只搜索当前有未提交改动的文件（按当前仓库状态）"
          onclick={() => store.setScopeKind("changed")}
        >仅改动</button>
      </div>
      {@render ignoredToggle()}
    </div>
  {:else}
    <div class="file-search-scopes path-options">
      <span>文件与目录</span>
      {@render ignoredToggle()}
    </div>
  {/if}

  {#snippet ignoredToggle()}
      <label class="file-search-toggle" title="只影响本次搜索，不会改动忽略规则">
        <input
          type="checkbox"
          class="checkbox"
          checked={store.searchIgnored}
          onchange={(event) => store.setSearchIgnored((event.currentTarget as HTMLInputElement).checked)}
        />
        <span>包含忽略</span>
      </label>
  {/snippet}

  {#if statusParts.length > 0}
    <div class="file-search-note" class:danger={statusDanger} role={statusDanger ? "alert" : "status"}>
      <span class="file-search-note-text">
        <span class="file-search-note-main">{statusParts[0]}</span>
        {#if statusParts.length > 1}
          <span class="file-search-note-meta">
            {#each statusParts.slice(1) as part}<span>{part}</span>{/each}
          </span>
        {/if}
      </span>
      {#if statusDanger}
        <span class="file-search-note-actions">
          <button
            type="button"
            class="link-btn"
            data-search-retry={mode}
            title={mode === "path" ? "用同一个查询重新查找一次路径" : "用同一个查询、同一个范围重新搜索一次"}
            disabled={statusBusy}
            onclick={retry}
          >重试搜索</button>
          {#if mode === "content"}
            <button
              type="button"
              class="link-btn"
              data-search-reload="directory"
              title="按当前代次重读已展开的目录，读完后自动重跑这次搜索"
              onclick={reloadDirectories}
            >重新读取目录</button>
          {/if}
        </span>
      {/if}
    </div>
  {/if}

  {#if mode === "path" && pathRows.length > 0}
    <div
      id={resultsId}
      class="file-search-results"
      role="listbox"
      aria-label="路径搜索结果"
      tabindex="-1"
      bind:this={list}
      bind:clientHeight={viewport}
      onscroll={(event) => (scrollTop = event.currentTarget.scrollTop)}
    >
      <div class="virtual-space" style={`height:${pathRows.length * SEARCH_ROW_HEIGHT}px`}>
        {#each rendered as index (pathRows[index].path)}
          {@const row = pathRows[index]}
          {@const parts = splitPath(row.path)}
          <button
            type="button"
            id={`quick-path-${index}`}
            class="file-search-row path"
            class:ignored={row.ignored}
            role="option"
            aria-selected={active === index}
            aria-posinset={index+1}
            aria-setsize={pathRows.length}
            tabindex="-1"
            style={`top:${index * SEARCH_ROW_HEIGHT}px;height:${SEARCH_ROW_HEIGHT}px`}
            title={row.path}
            aria-label={row.path}
            onmousedown={(event) => event.preventDefault()}
            onclick={() => void open(index)}
          >
            <span class={`tree-icon ${row.kind === "directory" ? "ft-dir" : `ft-${fileTone(row.path)}`}`}>
              <Icon name={row.kind === "directory" ? "folder" : "file"} size={14} />
            </span>
            <span class="search-name">{@render marked(parts.name, store.pathQuery.trim())}</span>
            {#if parts.dir}<span class="search-dir">{@render marked(parts.dir, store.pathQuery.trim())}</span>{/if}
            {#if row.ignored}<span class="tree-tag" title="被 .gitignore 忽略">忽略</span>{/if}
          </button>
        {/each}
      </div>
    </div>
  {:else if mode === "content" && contentRows.length > 0}
    <div
      id={resultsId}
      class="file-search-results"
      role="listbox"
      aria-label="全文搜索结果"
      tabindex="-1"
      bind:this={list}
      bind:clientHeight={viewport}
      onscroll={(event) => (scrollTop = event.currentTarget.scrollTop)}
    >
      <div class="virtual-space" style={`height:${contentRows.length * SEARCH_ROW_HEIGHT}px`}>
        {#each rendered as index (index)}
          {@const row = contentRows[index]}
          {#if row.kind === "group"}
            {@const parts = splitPath(row.path)}
            <div class="file-search-group" style={`top:${index * SEARCH_ROW_HEIGHT}px;height:${SEARCH_ROW_HEIGHT}px`} title={row.path}>
              <span class={`tree-icon ft-${fileTone(row.path)}`}><Icon name="file" size={13} /></span>
              <span class="search-name">{parts.name}</span>
              {#if parts.dir}<span class="search-dir">{parts.dir}</span>{/if}
              <span class="search-count" aria-label={`${row.count} 处匹配`}>{row.count} 处</span>
            </div>
          {:else}
            {@const snippet = matchSnippet(row.text, store.contentQuery.trim(), row.column)}
            <button
              type="button"
              id={`content-hit-${index}`}
              class="file-search-row hit"
              role="option"
              aria-selected={active === index}
              tabindex="-1"
              style={`top:${index * SEARCH_ROW_HEIGHT}px;height:${SEARCH_ROW_HEIGHT}px`}
              title={`${row.path}:${row.line}:${row.column}`}
              aria-label={`${row.path} ${row.line}:${row.column} ${row.text.trim()}`}
              onmousedown={(event) => event.preventDefault()}
              onclick={() => void open(index)}
            >
              <span class="hit-pos"><span>{row.line}</span><span class="hit-column">:{row.column}</span></span>
              <span class="hit-text">{snippet.before}{#if snippet.match}<mark>{snippet.match}</mark>{/if}{snippet.after}</span>
            </button>
          {/if}
        {/each}
      </div>
    </div>
  {:else if !query.trim()}
    <div class="file-search-hint">
      <span class="empty-icon"><Icon name={mode === "path" ? "file" : "search"} size={20} /></span>
      {#if mode === "path"}
        <p>按文件名或路径片段快速打开文件，只查路径、不读内容。</p>
        <p class="file-search-keys"><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 打开 · <kbd>Esc</kbd> 返回</p>
      {:else}
        <p>在工作区文本里查找固定字符串，结果按文件分组，打开后直接跳到命中行。</p>
        <p class="file-search-keys"><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 跳转 · <kbd>Esc</kbd> 返回</p>
      {/if}
    </div>
  {/if}
</section>
