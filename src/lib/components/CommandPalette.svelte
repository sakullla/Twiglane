<script module lang="ts">
  /** 最近从面板执行过的命令 id，新的在前。只存 id：标题、可用性每次都按当前注册表重新判断。 */
  const RECENT_KEY = "twiglane.paletteRecent";
  const RECENT_STORED = 20;
  /** 空关键词时置顶的条数：够覆盖常用的几条，又不把整张命令表往下推太多。 */
  export const RECENT_SHOWN = 5;
  export const RECENT_GROUP = "最近使用";
  /** 不进「最近使用」的条目：随关键词生成的搜索、打开面板本身。 */
  const RECENT_SKIP = new Set(["palette.searchText", "palette.open"]);

  export function readPaletteRecent(): string[] {
    try {
      const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(RECENT_KEY) ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return [...new Set(parsed.filter((id): id is string => typeof id === "string"))].slice(0, RECENT_STORED);
    } catch {
      return [];
    }
  }

  function rememberPaletteRecent(id: string): string[] {
    if (RECENT_SKIP.has(id)) return readPaletteRecent();
    const next = [id, ...readPaletteRecent().filter((item) => item !== id)].slice(0, RECENT_STORED);
    try {
      globalThis.localStorage?.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      // 存不进去只是下次不置顶，不影响这次执行。
    }
    return next;
  }
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { REPO_SWITCH_PREFIX } from "../commands";
  import { isolateDialog } from "../dialog-background";
  import { paletteHighlightParts, rankPalette } from "../palette-match";
  import {
    defaultBinding,
    effectiveShortcutLabel,
    isCustomizedBinding,
  } from "../shortcut-bindings.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 命令面板：动作由调用方的注册表提供（同一份数据也驱动标题栏、rail 与溢出菜单）。
   * 支持上下移动与回车执行；不可用动作就地显示原因；Esc 关闭并把焦点还给触发元素。
   * 键位挂在卡片上而非搜索框上：Tab 把焦点送进选项之后，Esc/方向键/回车仍然可用。
   */
  interface PaletteCommand {
    id: string;
    group: string;
    title: string;
    shortcut?: string;
    /** 只参与过滤、不显示：例如切换仓库时带上的仓库路径，让同名仓库也能按路径筛出。 */
    keywords?: string;
    /** 选项上的弱化补充，例如同名仓库的路径；只用于区分，不参与过滤以外的判断。 */
    detail?: string;
    /** 一行说明：标题只有两三个字时（「远程」「拉取」）靠它说清这条命令做什么，也参与匹配。 */
    hint?: string;
    enabled?: boolean;
    reason?: string;
    run: () => void;
  }

  interface Props {
    open: boolean;
    commands: PaletteCommand[];
    suggested?: string[];
    onClose: () => void;
    placeholder?: string;
    /**
     * 搜索文件内容：输入了关键词时，列表末尾多一条「在文件内容中搜索 …」；
     * 没有匹配的命令时它就是第一条，回车即搜。不传时（没有仓库）不出现。
     */
    onSearchText?: (text: string) => void;
  }

  let { open, commands, suggested = [], onClose, placeholder, onSearchText }: Props = $props();

  /** 搜索文件内容那一条：随关键词生成，不进命令注册表。 */
  let textSearch = $derived.by((): PaletteCommand | null => {
    const text = query.trim();
    if (scope || !text || !onSearchText) return null;
    const run = onSearchText;
    return {
      id: "palette.searchText",
      group: "搜索",
      title: `在文件内容中搜索“${text}”`,
      hint: "在工作区文本里查找，结果按文件分组",
      run: () => run(text),
    };
  });

  let query = $state("");
  let recentIds = $state<string[]>(readPaletteRecent());
  let selectedId = $state<string | null>(null);
  let composing = $state(false);
  let body = $state<HTMLDivElement | null>(null);
  let scope = $state("");
  let pointerSelection = false;
  const SWITCH_SCOPE = "切换仓库";

  function scopeOf(item: PaletteCommand): string {
    return item.id.startsWith(REPO_SWITCH_PREFIX) ? SWITCH_SCOPE : item.group;
  }

  // 按注册表动态生成分类。常规的仓库命令与可能有几百个的仓库入口分别筛选。
  const scopes = $derived.by(() => {
    if (commands.length < 16) return [];
    const names = new Set(commands.map(scopeOf));
    if (names.size < 2) return [];
    return ["", ...(names.delete(SWITCH_SCOPE) ? [SWITCH_SCOPE] : []), ...names];
  });
  const scoped = $derived(scope ? commands.filter((item) => scopeOf(item) === scope) : commands);
  const prompt = $derived(scope === SWITCH_SCOPE ? "用仓库名称或路径筛选"
    : scope ? `在「${scope}」中搜索命令`
    : placeholder ?? (onSearchText ? "搜索命令、仓库或文件内容" : "搜索命令或仓库"));
  let inputEl = $state<HTMLInputElement | null>(null);
  let card = $state<HTMLDivElement | null>(null);
  let previous: HTMLElement | null = null;
  let releaseBackground: (() => void) | null = null;

  function enableBackground() {
    releaseBackground?.();
    releaseBackground = null;
  }

  /** 分类和命令列表各自只保留一个 Tab 入口。 */
  const FOCUSABLE = 'input:not([disabled]), [tabindex="0"]:not([disabled])';

  /**
   * 匹配与排序在 palette-match.ts：标题、检索词（别名/路径）、分组与说明都参与，
   * 空格分隔的多个词须全部命中，中文关键词不计字序（「合并分支」能找到「分支合并」）。
   * 关键词只参与匹配、不进 DOM 文案：切换仓库的路径因此可搜，但选项上仍只显示仓库名。
   */
  let ranked = $derived.by(() => {
    if (query.trim() === "") {
      if (scope) return scoped;
      const recent = withRecent(commands);
      const byId = new Map(recent.map((item) => [item.id, item]));
      const relevant = [...new Set(suggested)].flatMap((id) => {
        const item = byId.get(id);
        return item && enabled(item) && item.group !== RECENT_GROUP ? [item] : [];
      }).slice(0, 4);
      if (!relevant.length) return recent;
      const picked = new Set(relevant);
      return [
        ...recent.filter((item) => item.group === RECENT_GROUP),
        ...relevant.map((item) => ({ ...item, group: "当前操作" })),
        ...recent.filter((item) => item.group !== RECENT_GROUP && !picked.has(item)),
      ];
    }
    const hits = rankPalette(scoped, query);
    // 搜索时把可用的排在前面（各自按匹配质量排序）：回车执行的第一条不会是一条点不动的命令。
    const ordered = [...hits.filter((item) => enabled(item)), ...hits.filter((item) => !enabled(item))];
    return textSearch ? [...ordered, textSearch] : ordered;
  });

  /**
   * 空关键词时把最近执行过、现在可用的几条置顶成「最近使用」组，并从原分组里拿掉，不重复出现。
   * 打开面板后游标落在第一条可用命令上，所以回车就是「再做一次上次的操作」。
   * 不可用的最近命令不置顶：顶上那条按回车必须能执行。
   */
  function withRecent(list: PaletteCommand[]): PaletteCommand[] {
    if (recentIds.length === 0) return list;
    const byId = new Map(list.map((item) => [item.id, item]));
    const recent: PaletteCommand[] = [];
    for (const id of recentIds) {
      const item = byId.get(id);
      if (item && enabled(item)) recent.push(item);
      if (recent.length === RECENT_SHOWN) break;
    }
    if (recent.length === 0) return list;
    const picked = new Set(recent.map((item) => item.id));
    return [...recent.map((item) => ({ ...item, group: RECENT_GROUP })), ...list.filter((item) => !picked.has(item.id))];
  }

  /** 分组按首次出现排序，组内保持排序后的先后。 */
  let groups = $derived.by(() => {
    const order: string[] = [];
    const bucket = new Map<string, PaletteCommand[]>();
    for (const item of ranked) {
      if (!bucket.has(item.group)) {
        bucket.set(item.group, []);
        order.push(item.group);
      }
      bucket.get(item.group)?.push(item);
    }
    return order.map((name) => ({ name, items: bucket.get(name) ?? [] }));
  });

  /**
   * 游标走的顺序 = 屏幕上的顺序。排序后同组的命令不一定相邻，而界面按组归拢显示：
   * 直接拿排序结果当游标顺序，方向键会在组之间来回跳，回车执行的也可能不是高亮的那一条。
   */
  let filtered = $derived(groups.flatMap((group) => group.items));

  // 列表重排（例如后台读取完成）时按 id 追随，避免原来的下标指向另一条命令。
  const positions = $derived(new Map(filtered.map((item, i) => [item.id, i])));
  const active = $derived(selectedId == null ? -1 : positions.get(selectedId) ?? -1);
  let seenQuery = "";
  let seenScope = "";
  let wasOpen = false;

  $effect.pre(() => {
    if (open === wasOpen) return;
    wasOpen = open;
    if (!open) return;
    previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    query = "";
    scope = "";
    composing = false;
    recentIds = readPaletteRecent();
    untrack(resetSelection);
  });

  $effect.pre(() => {
    if (!open) return;
    if (scope && !scopes.includes(scope)) {
      // 正在筛选的分类消失，不自动执行其他分类里的第一条命令。
      scope = seenScope = "";
      selectedId = null;
    } else if (query !== seenQuery || scope !== seenScope) {
      untrack(resetSelection);
    } else if (selectedId !== null && !positions.has(selectedId)) {
      selectedId = null;
    }
  });

  function resetSelection() {
    seenQuery = query;
    seenScope = scope;
    pointerSelection = false;
    selectedId = (filtered.find(enabled) ?? filtered[0])?.id ?? null;
    if (body) body.scrollTop = 0;
  }

  $effect(() => {
    if (inputEl) {
      inputEl.focus();
      if (card?.parentElement) {
        releaseBackground = isolateDialog(card.parentElement);
        return enableBackground;
      }
    } else if (previous && !open) {
      const target = previous;
      previous = null;
      // 命令可能已经把焦点放进同一轮挂载的查找框。只接住无人接管的焦点。
      if ((!document.activeElement || document.activeElement === document.body) &&
          target.isConnected && !target.closest("[inert]")) {
        target.focus({ preventScroll: true });
      }
    }
  });

  let paletteShortcut = $derived(effectiveShortcutLabel("palette.open"));

  function displayShortcut(item: PaletteCommand): string | undefined {
    if (isCustomizedBinding(item.id)) {
      return effectiveShortcutLabel(item.id);
    }
    if (item.shortcut !== undefined && defaultBinding(item.id) !== null) {
      return effectiveShortcutLabel(item.id);
    }
    return item.shortcut;
  }

  function enabled(item: PaletteCommand): boolean {
    return item.enabled !== false;
  }

  function runCommand(item: PaletteCommand) {
    if (!enabled(item) || composing) return;
    rememberPaletteRecent(item.id);
    // 新浮层可能装在标题栏等被隔离的区域内。先解除隔离，让它在挂载时就能聚焦。
    enableBackground();
    try {
      item.run();
    } finally {
      onClose();
    }
  }

  function optionAt(index: number): HTMLElement | null {
    return index < 0 ? null : card?.querySelector<HTMLElement>("#palette-option-" + index) ?? null;
  }

  function select(index: number) {
    const item = filtered[index];
    if (!item) return;
    pointerSelection = false;
    selectedId = item.id;
    if (document.activeElement?.classList.contains("palette-item")) {
      optionAt(index)?.focus({ preventScroll: true });
    }
  }

  function move(step: 1 | -1) {
    const count = filtered.length;
    if (!count) return;
    select(active < 0 ? (step === 1 ? 0 : count - 1) : (active + step + count) % count);
  }

  function hover(event: MouseEvent, item: PaletteCommand) {
    // 方向键滚动时，鼠标所在的行会改变；静止的鼠标不能把键盘游标抢走。
    if ((!event.movementX && !event.movementY) || document.activeElement?.classList.contains("palette-item")) return;
    pointerSelection = true;
    selectedId = item.id;
  }

  $effect(() => {
    if (!open) return;
    const option = optionAt(active);
    if (!pointerSelection) option?.scrollIntoView?.({ block: "nearest" });
    if (document.activeElement === document.body) inputEl?.focus();
  });

  function chooseScope(next: string) {
    scope = next;
    inputEl?.focus();
  }

  function onScopeKeydown(event: KeyboardEvent) {
    const button = event.target;
    if (!(button instanceof HTMLButtonElement)) return;
    if (!(event.currentTarget instanceof HTMLElement)) return;
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const index = buttons.indexOf(button);
    const next = event.key === "ArrowRight" ? (index + 1) % buttons.length
      : event.key === "ArrowLeft" ? (index - 1 + buttons.length) % buttons.length
      : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : -1;
    if (next >= 0) {
      event.preventDefault();
      scope = scopes[next];
      buttons[next]?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      inputEl?.focus();
    }
  }

  /** Tab / Shift+Tab 只在面板内首尾环绕，绝不回落到背后的主界面。 */
  function trapFocus(step: number) {
    if (!card) return;
    const items = [...card.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = index === -1 ? items[0] : items[(index + step + items.length) % items.length];
    next?.focus();
  }

  /**
   * 键位统一挂在卡片上，靠冒泡覆盖面板内所有焦点位置。
   * 搜索框与选项都是卡片的后代，所以焦点落在选项上时 Esc/方向键/回车同样生效；
   * 只挂在搜索框上会让「Tab 进选项」之后的这几个键全部失效。
   * Space 不在这里：搜索框里的空格是输入内容，空格执行只留在选项自己那一支。
   */
  function onCardKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      // 面板自己吃掉 Esc：既关掉自己，也不让文档级快捷键（T5 键盘层）再关一次别的层
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) onClose();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      trapFocus(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.target instanceof HTMLButtonElement) return;
    if (event.key === "ArrowDown" || (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "n")) {
      event.preventDefault();
      move(1);
      return;
    }
    if (event.key === "ArrowUp" || (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "p")) {
      event.preventDefault();
      move(-1);
      return;
    }
    if ((event.key === "Home" || event.key === "End") && !event.altKey && !event.shiftKey
        && (event.ctrlKey || event.metaKey || event.target !== inputEl)) {
      event.preventDefault();
      select(event.key === "Home" ? 0 : filtered.length - 1);
      return;
    }
    if ((event.key === "PageDown" || event.key === "PageUp") && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      const height = body?.clientHeight || 310;
      const row = optionAt(active)?.offsetHeight || 34;
      const page = Math.max(1, Math.floor((height - 32) / (row + 2)));
      select(event.key === "PageDown" ? Math.min(filtered.length - 1, active + page) : Math.max(0, active - page));
      return;
    }
    if (event.key === "Enter" || (event.key === " " && event.target !== inputEl)) {
      event.preventDefault();
      if (event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
      const item = filtered[active];
      if (item) runCommand(item);
    }
  }

  function onBackdrop(event: MouseEvent) {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    onClose();
  }
</script>

{#if open}
  <div class="modal-backdrop palette-backdrop" role="presentation" data-modal-backdrop="" onmousedown={onBackdrop}>
    <div
      class="modal-card palette-card"
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      tabindex="-1"
      bind:this={card}
      onkeydown={onCardKeydown}
    >
      <div class="palette-search">
        <label class="sr-only" for="palette-input">搜索命令</label>
        <div class="field">
          <Icon name="search" size={16} />
          <input
            id="palette-input"
            bind:this={inputEl}
            bind:value={query}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={active >= 0 ? "palette-option-" + active : undefined}
            aria-autocomplete="list"
            autocomplete="off"
            spellcheck="false"
            placeholder={prompt}
            oncompositionstart={() => (composing = true)}
            oncompositionend={() => (composing = false)}
            onblur={() => (composing = false)}
          />
          {#if query}
            <button type="button" class="field-clear" tabindex="-1" aria-label="清除搜索" onclick={() => { query = ""; inputEl?.focus(); }}>
              <Icon name="x" size={12} />
            </button>
          {/if}
          {#if paletteShortcut}<kbd>{paletteShortcut}</kbd>{/if}
        </div>
      </div>
      {#if scopes.length}
        <div class="palette-scopes" role="toolbar" tabindex="-1" aria-label="命令分类" onkeydown={onScopeKeydown}>
          {#each scopes as category (category)}
            <button
              type="button"
              aria-pressed={scope === category}
              tabindex={scope === category ? 0 : -1}
              onclick={() => chooseScope(category)}
            >{category || "全部"}</button>
          {/each}
        </div>
      {/if}
      <div class="modal-body palette-body" class:scoped={!!scope} id="palette-list" role="listbox" aria-label="命令" bind:this={body}>
        {#if filtered.length === 0}
          <!-- 结论和下一步放进同一个 status：读屏一次把两句都播报，不会只念前半句。 -->
          <div role="status">
            <p class="palette-empty">没有匹配的命令</p>
            <p class="palette-empty-hint">{scope
              ? `「${scope}」中没有符合条件的项目。选择「全部」可保留关键词继续查找。`
              : "换个说法试试。可以用中文、Git 英文命令或仓库路径搜索。"}</p>
          </div>
        {:else}
          {#each groups as group (group.name)}
            <div
              class="palette-group"
              role="group"
              aria-label={scope || group.name}
              data-palette-group-kind={group.name === RECENT_GROUP ? "recent" : group.name === "当前操作" ? "suggested" : "default"}
            >
              {#if !scope}
                <div class="palette-group-title">
                  <span>{group.name}</span>
                  <span class="palette-group-count" aria-hidden="true">{group.items.length}</span>
                </div>
              {/if}
              {#each group.items as item (item.id)}
                {@const shortcutLabel = displayShortcut(item)}
                {@const position = positions.get(item.id)!}
                {@const path = item.id.startsWith(REPO_SWITCH_PREFIX) ? item.id.slice(REPO_SWITCH_PREFIX.length) : ""}
                {@const detail = item.detail || (scope === SWITCH_SCOPE ? path : "")}
                <div
                  id={"palette-option-" + position}
                  class="menu-item palette-item"
                  class:active={selectedId === item.id}
                  role="option"
                  tabindex={selectedId === item.id ? 0 : -1}
                  aria-selected={selectedId === item.id}
                  aria-disabled={!enabled(item)}
                  aria-describedby={!detail && item.hint ? "palette-hint-" + position : undefined}
                  title={!enabled(item) ? (item.reason ?? "当前不可用") : path || item.detail || item.hint || item.title}
                  onmousemove={(event) => hover(event, item)}
                  onfocus={() => (selectedId = item.id)}
                  onclick={() => {
                    selectedId = item.id;
                    runCommand(item);
                  }}
                  onkeydown={(event) => { if (event.key === " ") onCardKeydown(event); }}
                >
                  <span>{#each paletteHighlightParts(item.title, query) as part}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</span>
                  {#if detail}
                    <small class="palette-detail"><bdi>{detail}</bdi></small>
                  {:else if item.hint}
                    <!-- 说明由 aria-describedby 交给读屏器（隐藏节点仍可被引用）：不进可访问名称，名称仍只是标题。 -->
                    <small id={"palette-hint-" + position} class="palette-detail palette-hint" aria-hidden="true">{item.hint}</small>
                  {/if}
                  <span class="spacer"></span>
                  {#if !enabled(item)}<small class="palette-reason">{item.reason ?? "当前不可用"}</small>{/if}
                  {#if shortcutLabel}<kbd>{shortcutLabel}</kbd>{/if}
                </div>
              {/each}
            </div>
          {/each}
        {/if}
      </div>
      <div class="palette-foot">
        {#if active < 0 && filtered.length}
          <span role="status">列表已更新，按方向键重新选择</span>
        {:else}
          <span aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          {#if filtered[active] && enabled(filtered[active])}<span aria-hidden="true"><kbd>↵</kbd> 执行</span>{/if}
        {/if}
        <span aria-hidden="true"><kbd>Esc</kbd> 关闭</span>
        <span class="spacer"></span>
        {#if filtered.length > 0}
          <span class="palette-foot-count">共 {filtered.length} 项</span>
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .palette-card {
    container-type: inline-size;
    container-name: palette;
  }
  .palette-body.scoped {
    padding-top: var(--space-6);
    scroll-padding-top: var(--space-6);
  }
  .palette-scopes {
    flex: none;
    display: flex;
    padding: 0 var(--space-12) var(--space-8);
    gap: var(--space-2);
    overflow-x: auto;
    border-bottom: 1px solid var(--border);
  }
  .palette-scopes button {
    flex: none;
    padding: 0 var(--space-10);
    height: 27px;
    font-size: var(--text-sm);
    border-radius: var(--radius-sm);
    font-weight: var(--weight-medium);
    color: var(--fg-muted);
  }
  .palette-scopes button:hover {
    color: var(--fg);
    background: var(--hover);
  }
  .palette-scopes button[aria-pressed="true"] {
    color: var(--accent-text);
    background: var(--accent-soft);
    font-weight: var(--weight-semibold);
  }
  .palette-scopes button:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .palette-group + .palette-group {
    margin-top: var(--space-8);
    padding-top: var(--space-6);
    border-top: 1px solid var(--border);
  }
  .palette-group-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-10) var(--space-4);
    margin-bottom: var(--space-2);
    box-shadow: none;
  }
  .palette-group[data-palette-group-kind="suggested"] .palette-group-title {
    color: var(--accent-text);
  }
  .palette-group-count {
    font-size: var(--text-xs);
    font-weight: var(--weight-normal);
    font-variant-numeric: tabular-nums;
    color: var(--fg-subtle);
  }
  .palette-item {
    min-height: var(--control-h-34);
    padding: var(--space-6) var(--space-10);
    gap: var(--space-8);
  }
  .palette-item .palette-detail {
    margin-right: var(--space-4);
  }
  .palette-item > kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    min-width: 22px;
    height: var(--control-h-20);
    padding: 0 var(--space-6);
    border-radius: var(--radius-xs);
    border: 1px solid var(--border-strong);
    background: var(--surface-2);
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    line-height: 1;
    white-space: nowrap;
  }
  .palette-item.active > kbd {
    border-color: color-mix(in srgb, var(--accent) 32%, var(--border-strong));
    background: var(--surface);
    color: var(--accent-text);
  }
  .palette-search .field > kbd,
  .palette-foot kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    white-space: nowrap;
  }
  .palette-foot {
    min-height: 32px;
    padding: var(--space-6) var(--space-12);
  }
  .palette-search .field-clear:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }
  @container palette (max-width: 480px) {
    .palette-detail {
      display: none;
    }
    .palette-foot {
      gap: var(--space-8);
    }
  }
</style>
