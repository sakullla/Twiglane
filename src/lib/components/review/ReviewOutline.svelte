<script lang="ts">
  import { untrack } from "svelte";
  import { effectiveShortcutLabel } from "../../shortcut-bindings.svelte";
  import { scrollIndexIntoView, visibleRange } from "../../layout";
  import type { FileRow } from "../../types";
  import { rowMark, splitPath } from "../../ui";
  import EmptyState from "../EmptyState.svelte";
  import { TERMS } from "../../glossary";
  import Icon from "../Icon.svelte";
  import LineCounts from "../LineCounts.svelte";

  /**
   * 审查目录：任务文件按阅读顺序排成一列，是右侧连续差异的目录。
   *
   * - 点一行：右侧滚到这个文件（再点一次当前文件也会回到它的块首）；
   * - 右侧滚动时，当前文件（视口最上面那一个）在这里高亮并滚进可见范围；
   * - 每行一个「已看」勾选：与文件头的勾选同源，勾上后右侧折叠并跳到下一个未看文件；
   * - 只有文件名搜索，没有筛选段与隐藏：已看文件仍在原位，只是打了勾。
   *
   * 键盘：搜索框里 ↓ 把焦点交给列表；焦点在列表上时 ↑/↓ 切换当前文件，空格切换已看，Enter 定位到块首，
   * 菜单键或 Shift+F10 打开当前行的操作菜单。
   */
  interface Props {
    /** 当前可见的目录行（搜索之后），已按阅读顺序排好。 */
    rows: FileRow[];
    /** 任务文件总数：搜索没有命中时用于说明。 */
    total: number;
    query: string;
    onQuery: (value: string) => void;
    /** 当前文件（右侧视口最上面的文件）。 */
    current: string | null;
    viewed: ReadonlySet<string>;
    /** 正在确认快照的文件：它的勾选暂时禁用。 */
    viewBusy?: string | null;
    /** 已看被撤销的原因（内容变化 / 路径消失 / 无法确认），只对仍未重新勾选的文件给出。 */
    notes?: ReadonlyMap<string, { label: string; reason: string }>;
    /** 每个文件上的意见数。 */
    commentCounts?: ReadonlyMap<string, number>;
    /** 目录项名称（Cliora 模式为「任务文件」，本地审阅模式可传「文件」）。 */
    itemLabel?: string;
    onSelect: (row: FileRow) => void;
    onToggleViewed?: (path: string) => void;
    onContextMenu?: (row: FileRow, point: { x: number; y: number }) => void;
  }

  let {
    rows,
    total,
    query,
    onQuery,
    current,
    viewed,
    viewBusy = null,
    notes,
    commentCounts,
    itemLabel = "任务文件",
    onSelect,
    onToggleViewed,
    onContextMenu,
  }: Props = $props();

  /** 「标记已看」命令当前生效的快捷键（随用户改绑更新）；未绑定时只提示空格。 */
  let toggleKeys = $derived.by(() => {
    const label = effectiveShortcutLabel("review.toggle");
    return label ? ` / ${label}` : "";
  });
  const listId = `review-outline-${Math.random().toString(36).slice(2, 9)}`;
  /** 固定行高（28px 行 + 2px 间隔）：大任务（上万文件）只挂载视口附近的行。 */
  const ROW_HEIGHT = 30;
  let list = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewport = $state(0);
  let range = $derived(
    visibleRange(rows.length, scrollTop, viewport > 0 ? viewport : scrollTop > 0 ? ROW_HEIGHT : 0, ROW_HEIGHT),
  );
  let visible = $derived(rows.slice(range.start, range.end));

  function rowId(index: number): string {
    return `${listId}-${index}`;
  }

  let currentIndex = $derived(current === null ? -1 : rows.findIndex((row) => row.path === current));
  /** 当前行是否在已挂载的窗口里：不在时 aria-activedescendant 不能指向一个不存在的 id。 */
  let currentMounted = $derived(currentIndex >= range.start && currentIndex < range.end);

  /**
   * 目录在收起 / 窄屏抽屉关闭时以 display:none 保活：此时高度为 0，写 scrollTop 不生效。
   * 自己量高度（而不是 bind:clientHeight 的全局观察器），以便隐藏 → 显示时能可靠地重新定位。
   */
  $effect(() => {
    const host = list;
    if (!host) return;
    const measure = () => {
      viewport = host.clientHeight;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  });

  let shown = $derived(viewport > 0);

  // 当前文件变化（点击或右侧滚动）或目录重新显示时，按固定行高把它滚进目录的可见范围；不抢焦点。
  // 以宿主真实的 scrollTop 为准：隐藏期间不定位（无效写入会让渲染窗口与真实滚动位置脱节），
  // 重新显示时先从宿主同步滚动位置，再定位当前文件。
  $effect(() => {
    const index = currentIndex;
    const host = list;
    if (!host || !shown) return;
    untrack(() => {
      const real = host.scrollTop;
      scrollTop = real;
      if (index < 0) return;
      const next = scrollIndexIntoView(index, real, viewport, ROW_HEIGHT);
      if (next === real) return;
      host.scrollTop = next;
      scrollTop = next;
    });
  });

  function onKey(event: KeyboardEvent): void {
    // 菜单键 / Shift+F10：打开当前行的操作菜单，与鼠标右键走同一条路径（其它列表都有这个入口）。
    if ((event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) && currentIndex >= 0 && onContextMenu) {
      event.preventDefault();
      const row = rows[currentIndex];
      const element = list?.querySelector<HTMLElement>(`[data-path="${CSS.escape(row.path)}"]`);
      const rect = element?.getBoundingClientRect();
      onContextMenu(row, rect ? { x: rect.left + 24, y: rect.bottom - 4 } : { x: 120, y: 120 });
      return;
    }
    if (event.altKey || event.metaKey || event.ctrlKey || rows.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const from = currentIndex < 0 ? (event.key === "ArrowDown" ? -1 : rows.length) : currentIndex;
      const next = rows[Math.max(0, Math.min(rows.length - 1, from + (event.key === "ArrowDown" ? 1 : -1)))];
      if (next) onSelect(next);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      onSelect(event.key === "Home" ? rows[0] : rows[rows.length - 1]);
    } else if (event.key === "Enter" && currentIndex >= 0) {
      event.preventDefault();
      onSelect(rows[currentIndex]);
    } else if (event.key === " " && currentIndex >= 0 && onToggleViewed) {
      event.preventDefault();
      onToggleViewed(rows[currentIndex].path);
    }
  }
</script>

<div class="review-outline">
  <div class="review-outline-search">
    <div class="field sm">
      <Icon name="search" size={13} />
      <input
        id="task-file-search"
        type="search"
        aria-label={`搜索${itemLabel}`}
        placeholder="搜索文件"
        autocomplete="off"
        spellcheck="false"
        value={query}
        oninput={(event) => onQuery((event.currentTarget as HTMLInputElement).value)}
        onkeydown={(event) => {
          // ↓：焦点交给目录列表并前进一行，之后用 ↑/↓/空格继续纯键盘阅读。
          if (event.key === "ArrowDown" && rows.length > 0) {
            list?.focus();
            onKey(event);
            return;
          }
          if (event.key === "Escape" && query) {
            event.preventDefault();
            event.stopPropagation();
            onQuery("");
          }
        }}
      />
      {#if query}
        <button
          type="button"
          class="field-clear"
          aria-label="清除搜索关键词"
          onclick={() => {
            onQuery("");
            document.getElementById("task-file-search")?.focus();
          }}
        >
          <Icon name="x" size={12} />
        </button>
      {/if}
    </div>
  </div>
  <div
    class="review-outline-list"
    role="listbox"
    aria-label={itemLabel}
    aria-activedescendant={currentIndex >= 0 && currentMounted ? rowId(currentIndex) : undefined}
    tabindex="0"
    bind:this={list}
    onscroll={(event) => {
      scrollTop = event.currentTarget.scrollTop;
      if (event.currentTarget.clientHeight !== viewport) viewport = event.currentTarget.clientHeight;
    }}
    onkeydown={onKey}
  >
    {#if rows.length === 0}
      <EmptyState
        class="review-outline-empty"
        compact
        announce
        icon="search"
        title={query.trim() ? `没有匹配“${query.trim()}”的${itemLabel}` : `没有${itemLabel}`}
        action={query.trim() && total > 0 ? { label: TERMS.clearSearch, run: () => onQuery("") } : null}
      />
    {:else}
      <div class="review-outline-space" style={`height:${rows.length * ROW_HEIGHT}px`}>
      {#each visible as row, offset (row.path)}
        {@const index = range.start + offset}
        {@const mark = rowMark(row)}
        {@const parts = splitPath(row.path)}
        {@const seen = viewed.has(row.path)}
        {@const note = notes?.get(row.path)}
        {@const count = commentCounts?.get(row.path) ?? 0}
        <div
          id={rowId(index)}
          class="review-outline-row"
          class:viewed={seen}
          style={`top:${index * ROW_HEIGHT}px`}
          role="option"
          aria-selected={row.path === current}
          tabindex="-1"
          title={row.originalPath ? `${row.originalPath} → ${row.path}` : row.path}
          data-path={row.path}
          onclick={() => onSelect(row)}
          onkeydown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onSelect(row);
            }
          }}
          oncontextmenu={(event) => {
            if (!onContextMenu) return;
            event.preventDefault();
            onContextMenu(row, { x: event.clientX, y: event.clientY });
          }}
        >
          {#if onToggleViewed}
            <input
              type="checkbox"
              class="viewed-box"
              tabindex="-1"
              checked={seen}
              disabled={viewBusy === row.path}
              aria-label={`已看 ${row.path}`}
              title={viewBusy === row.path ? "正在确认整份文件快照……" : seen ? `取消已看（空格${toggleKeys}）` : `标记已看：确认当前快照后折叠并跳到下一个未看文件（空格${toggleKeys}）`}
              onclick={(event) => event.stopPropagation()}
              onchange={(event) => {
                // 勾选状态以审阅记录为准：确认失败时不能停在「已勾」。
                (event.currentTarget as HTMLInputElement).checked = seen;
                onToggleViewed?.(row.path);
              }}
            />
          {/if}
          <span class={`st ${mark.tone}`} title={mark.label} aria-label={mark.label}>{mark.letter}</span>
          <span class="file-name">
            <span class="fn">{parts.name}</span>
            {#if row.originalPath}
              <span class="fd from">← {row.originalPath}</span>
            {:else if parts.dir}
              <span class="fd"><bdi>{parts.dir}</bdi></span>
            {/if}
          </span>
          {#if note}
            <span class="file-tag revoked" title={note.reason} aria-label={`${note.label}：${note.reason}`}><Icon name="undo" size={11} />{note.label}</span>
          {/if}
          {#if row.rebuilt}
            <span class="file-tag rebuilt" title="起点里有这个路径，工作区里现在是重建后的未跟踪文件；行数只统计重建后的内容，不是纯新增">工作区重建</span>
          {/if}
          {#if count > 0}
            <span class="review-outline-comments" title={`${count} 条意见`} aria-label={`${count} 条意见`}><Icon name="message-square" size={11} />{count}</span>
          {/if}
          <LineCounts stat={row.unstagedLines} hideBinary />
        </div>
      {/each}
      </div>
    {/if}
  </div>
</div>
