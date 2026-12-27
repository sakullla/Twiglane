<script lang="ts" module>
  import type { RefPill } from "../history";

  /** 名称过长时中间省略（保留开头与结尾，例如 feature/…/login-v2），首个引用因此总能看清。 */
  export function middleEllipsis(text: string, max = 32): string {
    if (text.length <= max) return text;
    const keep = Math.max(2, max - 1);
    const head = Math.ceil(keep / 2);
    const tail = keep - head;
    return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
  }

  export interface RefFold {
    lead?: number;
    keepTags?: boolean;
    tagLead?: number;
    leadMax?: number;
  }

  /** 保持原有顺序：前 lead 个照常显示，keepTags 时再带上还没显示的标签，直到标签数达到 tagLead。 */
  export function foldRefs(pills: readonly RefPill[], { lead = 1, keepTags = false, tagLead = 2 }: RefFold = {}): {
    shown: readonly RefPill[];
    folded: RefPill[];
  } {
    if (!Number.isFinite(lead)) return { shown: pills, folded: [] };
    const limit = Math.max(0, lead);
    let tags = 0;
    const shown: RefPill[] = [];
    const folded: RefPill[] = [];
    pills.forEach((pill, index) => {
      const direct = index < limit || (pill.kind === "tag" && keepTags && tags < tagLead);
      if (direct && pill.kind === "tag") tags += 1;
      (direct ? shown : folded).push(pill);
    });
    return { shown, folded };
  }

  /** 按这组折叠规则，是否每个引用都完整写出了名称。 */
  export function refsComplete(pills: readonly RefPill[], fold: RefFold): boolean {
    return foldRefs(pills, fold).folded.length === 0 && (pills[0]?.name.length ?? 0) <= (fold.leadMax ?? 32);
  }

  /** 胶囊的图标：标签、远程、其余按分支。 */
  export function pillIcon(pill: Pick<RefPill, "kind">): "tag" | "cloud" | "branch" {
    return pill.kind === "tag" ? "tag" : pill.kind === "remote" ? "cloud" : "branch";
  }
</script>

<script lang="ts">
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 提交引用胶囊（R19）：前 lead 个完整显示（首个不被挤成「fe…」，过长时中间省略），
   * 其余折叠为「+N」按钮，点击 / 回车展开为菜单列出全部（键盘可达）。
   * keepTags 时标签不折叠：排在 lead 之后的标签也直接显示（最多 tagLead 个），方便在列表里一眼看出提交对应的版本。
   * 标签胶囊可交互：点击或右键打开 tagMenu 给出的标签操作（检出、基于标签新建分支等）。
   * 根元素 display: contents，不改变宿主行内布局。
   */
  interface Props {
    pills: readonly RefPill[];
    /** 直接显示几个；其余折叠为 +N。Infinity 表示全部显示。 */
    lead?: number;
    /** 标签不折叠进 +N：lead 之后的标签也直接显示。缺省关闭，只用于列表行。 */
    keepTags?: boolean;
    /** keepTags 时最多直接显示几个标签（含排在 lead 内的），其余仍进 +N，避免一行被标签占满。 */
    tagLead?: number;
    /** 标签胶囊的操作菜单；不传时标签胶囊不可点。 */
    tagMenu?: (pill: RefPill) => ContextMenuEntry[];
    /** 列表行里（行本身管键盘）时胶囊按钮不进 Tab 序列。 */
    tabbable?: boolean;
    /** 首个胶囊名称的最大字符数（中间省略）。 */
    leadMax?: number;
  }

  let { pills, lead = 1, keepTags = false, tagLead = 2, tagMenu, tabbable = true, leadMax = 32 }: Props = $props();

  let fold = $derived(foldRefs(pills, { lead, keepTags, tagLead }));
  let shown = $derived(fold.shown);
  let folded = $derived(fold.folded);
  let menu = $state<ContextMenuRequest | null>(null);
  let returnFocus = $state<HTMLElement | null>(null);

  function anchorPoint(anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    return { x: rect.left, y: rect.bottom + 4 };
  }

  function openTag(pill: RefPill, anchor: HTMLElement, point = anchorPoint(anchor)) {
    if (!tagMenu) return;
    returnFocus = anchor;
    menu = { ...point, entries: tagMenu(pill), label: `标签 ${pill.name} 的操作` };
  }

  async function copyName(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 剪贴板不可用时什么也不做：菜单只是列出引用。
    }
  }

  function openMore(anchor: HTMLElement) {
    const entries: ContextMenuEntry[] = [{ heading: `另外 ${folded.length} 个引用` }];
    for (const pill of folded) {
      if (pill.kind === "tag" && tagMenu) {
        entries.push({ id: `tag:${pill.name}`, label: pill.name, icon: "tag", title: pill.label, submenu: tagMenu(pill) });
      } else {
        entries.push({ id: `${pill.kind}:${pill.name}`, label: pill.name, icon: pillIcon(pill), title: `${pill.label}（点击复制名称）`, run: () => void copyName(pill.name) });
      }
    }
    returnFocus = anchor;
    menu = { ...anchorPoint(anchor), entries, label: "提交的全部引用" };
  }
</script>

<span class="ref-pills" data-ref-pills>
  {#each shown as pill, index (`${pill.kind}:${pill.name}`)}
    {@const text = index === 0 && Number.isFinite(lead) ? middleEllipsis(pill.name, leadMax) : pill.name}
    {#if pill.kind === "tag" && tagMenu}
      <button
        type="button"
        class={`ref-pill ${pill.kind} ref-pill-action`}
        class:lead={index === 0 && Number.isFinite(lead)}
        class:current={pill.current}
        data-ref-pill={pill.name}
        tabindex={tabbable ? 0 : -1}
        aria-haspopup="menu"
        aria-label={`${pill.label}，打开标签操作`}
        title={`${pill.label}\n点击查看标签操作`}
        onclick={(event) => {
          event.stopPropagation();
          openTag(pill, event.currentTarget);
        }}
        oncontextmenu={(event) => {
          // 右键标签胶囊打开标签操作，不冒泡成整行的提交菜单。
          event.preventDefault();
          event.stopPropagation();
          openTag(pill, event.currentTarget, { x: event.clientX, y: event.clientY });
        }}
        onkeydown={(event) => event.stopPropagation()}
      >
        <Icon name="tag" size={11} />
        <span>{text}</span>
      </button>
    {:else}
      <span class={`ref-pill ${pill.kind}`} class:lead={index === 0 && Number.isFinite(lead)} class:current={pill.current} data-ref-pill={pill.name} title={pill.label} aria-label={pill.label}>
        <Icon name={pillIcon(pill)} size={11} />
        <span>{text}</span>
        {#if pill.remote}<Icon name="cloud" size={10} />{/if}
      </span>
    {/if}
  {/each}
  {#if folded.length > 0}
    <button
      type="button"
      class="ref-more ref-more-btn"
      data-ref-more
      tabindex={tabbable ? 0 : -1}
      aria-haspopup="menu"
      aria-label={`另外 ${folded.length} 个引用：${folded.map((pill) => pill.name).join("、")}`}
      title={folded.map((pill) => pill.label).join("\n")}
      onclick={(event) => {
        event.stopPropagation();
        openMore(event.currentTarget);
      }}
      onkeydown={(event) => event.stopPropagation()}
    >+{folded.length}</button>
  {/if}
</span>

{#if menu}
  <ContextMenu
    request={menu}
    {returnFocus}
    onClose={() => {
      menu = null;
      returnFocus = null;
    }}
  />
{/if}

<style>
  .ref-pills {
    display: contents;
  }
  /* 首个引用不被挤压：完整显示（名称已按字符数中间省略）。 */
  .ref-pill.lead {
    flex: none;
    max-width: none;
  }
  .ref-pill-action {
    cursor: pointer;
    border: 0;
    font-family: inherit;
  }
  .ref-pill-action:hover {
    filter: brightness(0.97);
    box-shadow: inset 0 0 0 1px currentColor;
  }
  .ref-pill-action:focus-visible,
  .ref-more-btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .ref-more-btn {
    flex: none;
    border: 0;
    padding: 0 var(--space-4);
    border-radius: var(--radius-xs);
    background: transparent;
    cursor: pointer;
    font-family: inherit;
    font-size: var(--text-xs);
  }
  .ref-more-btn:hover {
    background: var(--hover);
    color: var(--fg);
  }
</style>
