<script lang="ts">
  import { effectiveShortcutTokens } from "../shortcut-bindings.svelte";
  import type { WorkspaceView } from "../types";
  import Icon from "./Icon.svelte";

  /**
   * 左栏顶部的视图切换：改动、历史、文件与审查。各视图各自挂载左栏，这个组件由它们共用，
   * 所以切换时位置、宽度都不动，看上去始终是同一个侧栏。
   *
   * 顺序：改动 1、历史 2、文件 3、标签 5、审查 4。标签（设置里开启后才出现）紧跟文件（在左栏直接列出全部标签，不必再进弹窗），
   * 快捷键沿用 5 是为了不改动已有的数字键位。
   * 审查只在存在审查目标（本地已接受来源或远程审查来源）时出现，普通独立仓库不显示。
   */
  interface Props {
    view: WorkspaceView | null;
    workbench?: boolean;
    changeCount?: number;
    /** 设置里关闭文件视图时不显示这一项。 */
    showFiles?: boolean;
    /** 设置里开启标签视图时才显示这一项；默认关闭。 */
    showTags?: boolean;
    /** 有审查目标时显示「审查」项；null 表示没有审查目标。 */
    review?: {
      /** 当前来源的意见数：大于 0 时显示徽标。 */
      comments: number;
      /** 来源状态点：ok 正常，warn 需要注意（来源失效、读取失败等）。 */
      tone: "ok" | "warn";
      /** 区分本地独立审阅与 Cliora 审查提示。 */
      mode?: "local" | "cliora";
    } | null;
    /** 所在顶栏右侧是否还有动作按钮（如改动视图的储藏与更多按钮），用于决定窄栏收起文字的阈值。 */
    hasActions?: boolean;
    onView: (view: WorkspaceView) => void;
  }

  let { view, workbench = false, changeCount = 0, showFiles = true, showTags = false, review = null, hasActions = false, onView }: Props = $props();

  const items = [
    { id: "changes", text: "改动", label: "改动", commandId: "view.changes", icon: "file-diff" },
    { id: "history", text: "历史", label: "提交历史", commandId: "view.history", icon: "history" },
    { id: "files", text: "文件", label: "文件", commandId: "view.files", icon: "folder-open" },
    { id: "tags", text: "标签", label: "标签", commandId: "view.tags", icon: "tag" },
    { id: "review", text: "审查", label: "审查", commandId: "view.review", icon: "sparkle" },
  ] as const;
  let visible = $derived(items.filter((item) => (showFiles || item.id !== "files") && (showTags || item.id !== "tags") && (review !== null || item.id !== "review")));
</script>

<nav
  class="segmented view-switcher"
  class:toolbar-views={workbench}
  aria-label="视图"
  data-tags={showTags ? "" : undefined}
  data-count={visible.length}
  data-has-actions={hasActions ? "" : undefined}
>
  {#each visible as item (item.id)}
    {@const count = item.id === "changes" ? changeCount : item.id === "review" ? (review?.comments ?? 0) : 0}
    {@const reviewItem = item.id === "review"}
    {@const warn = reviewItem && review?.tone === "warn"}
    {@const notes = reviewItem ? [count > 0 ? `${count} 条意见` : null, warn ? "需要处理" : null].filter(Boolean) : []}
    {@const shortcutTokens = effectiveShortcutTokens(item.commandId)}
    {@const shortcutText = shortcutTokens.length > 0 ? `（${shortcutTokens.join("+")}）` : ""}
    {@const reviewTitle = review?.mode === "local" ? "本地审阅工作台" : "Cliora 审查工作台"}
    <button
      type="button"
      data-view={item.id}
      aria-current={view === item.id ? "page" : undefined}
      aria-label={reviewItem ? (notes.length > 0 ? `${item.label}（${notes.join("，")}）` : item.label) : count > 0 ? `${item.label} ${count}` : item.label}
      title={reviewItem ? `${item.label}${shortcutText}：${reviewTitle}${warn ? "，来源需要处理" : ""}` : `${item.label}${shortcutText}`}
      onclick={() => onView(item.id)}
    >
      <Icon name={item.icon} size={workbench ? 15 : 13} />
      <span>{item.text}</span>
      {#if count > 0}<span class="count">{count}</span>{/if}
      <!-- 正常状态不画点：「审查」项出现本身就说明有审查目标，只有来源需要处理时才提示。 -->
      {#if warn}<span class="view-review-dot" data-tone="warn" aria-hidden="true"><Icon name="alert" size={9} /></span>{/if}
    </button>
  {/each}
</nav>

<style>
  .view-switcher.toolbar-views {
    height: 100%;
    padding: 0;
    align-items: center;
    flex: none;
    gap: var(--space-4);
    background: transparent;
  }
  .toolbar-views button {
    height: var(--control-h-30);
    padding-inline: var(--space-10);
    gap: var(--space-6);
    font-size: var(--text-base);
  }
  .toolbar-views button:hover { background: var(--hover); }
  .toolbar-views button[aria-current="page"] {
    color: var(--accent-text);
    background: transparent;
    box-shadow: none;
    font-weight: var(--weight-semibold);
  }
  .toolbar-views button[aria-current="page"]::after {
    content: "";
    position: absolute;
    bottom: calc(-1 * var(--space-6) - 1px);
    inset-inline: var(--space-6);
    height: 2px;
    border-radius: var(--radius-hair);
    background: var(--accent);
  }
  .toolbar-views .count {
    font-weight: var(--weight-semibold);
    color: var(--fg-muted);
    background: var(--surface-3);
    font-variant-numeric: tabular-nums;
  }
  .toolbar-views button[aria-current="page"] .count {
    color: var(--accent-text);
    background: var(--accent-soft);
  }
  @media (max-width: 1120px) {
    .toolbar-views button { padding-inline: var(--space-6); gap: var(--space-4); }
    .view-switcher.toolbar-views { gap: var(--space-2); }
  }
  @media (max-width: 960px) {
    .toolbar-views button { font-size: var(--text-sm); }
    .toolbar-views button[aria-current="page"]::after { bottom: calc(-1 * var(--space-4) - 1px); }
    .toolbar-views[data-count="5"] button > :global(.icon) { display: none; }
  }
</style>
