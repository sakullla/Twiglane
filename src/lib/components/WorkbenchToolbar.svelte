<script lang="ts">
  import type { ComponentProps, Snippet } from "svelte";
  import { effectiveShortcutLabel } from "../shortcut-bindings.svelte";
  import BranchPill from "./BranchPill.svelte";
  import Icon from "./Icon.svelte";
  import SyncControls from "./SyncControls.svelte";
  import ViewSwitcher from "./ViewSwitcher.svelte";

  /** 仓库级操作始终可见。切换视图、收起对象栏时，不移动分支入口或重挂同步菜单。 */
  interface Props {
    sidebarHidden: boolean;
    sidebarWidth: number;
    onToggleSidebar: () => void;
    branch: ComponentProps<typeof BranchPill>;
    views: ComponentProps<typeof ViewSwitcher>;
    sync: ComponentProps<typeof SyncControls>;
    notice: Snippet;
    tools: Snippet;
  }

  let { sidebarHidden, sidebarWidth, onToggleSidebar, branch, views, sync, notice, tools }: Props = $props();
  const sidebarLabel = $derived(sidebarHidden ? "显示 Git 侧栏" : "隐藏 Git 侧栏");
  const sidebarShortcut = $derived(effectiveShortcutLabel("rail.toggle"));
</script>

<div class="wb-toolbar" data-workbench-toolbar>
  <div class="wb-branch" style:--branch-width={sidebarWidth + "px"}>
    <button
      type="button"
      class="icon-btn wb-sidebar-toggle"
      aria-label={sidebarLabel}
      aria-expanded={!sidebarHidden}
      aria-controls="workbench-objects"
      title={sidebarLabel + (sidebarShortcut ? "（" + sidebarShortcut + "）" : "") + " · 分支、储藏、标签与工作树"}
      onclick={onToggleSidebar}
    >
      <Icon name="sidebar" size={16} />
    </button>
    <BranchPill {...branch} />
  </div>
  <ViewSwitcher {...views} workbench />
  <span class="spacer"></span>
  {@render notice()}
  <SyncControls {...sync} layout="toolbar" />
  <div class="workbench-pane-bar">
    {@render tools()}
  </div>
</div>

<style>
  .wb-toolbar {
    display: flex;
    align-items: center;
    flex: none;
    min-width: 0;
    height: var(--control-h-44);
    margin: 0 var(--wb-inset);
    padding-right: var(--space-8);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg) var(--radius-lg) 0 0;
    background: var(--surface);
    gap: var(--space-10);
    user-select: none;
    -webkit-user-select: none;
  }
  .wb-branch {
    display: flex;
    align-items: center;
    flex: 0 1 var(--branch-width);
    min-width: 156px;
    gap: var(--space-4);
    padding: 0 var(--space-8);
    border-right: 1px solid var(--border);
  }
  .wb-sidebar-toggle {
    flex: none;
    width: var(--control-h-28);
    height: var(--control-h-28);
  }
  .wb-sidebar-toggle[aria-expanded="true"] {
    color: var(--accent-text);
    background: var(--accent-softer);
  }
  .wb-branch :global(.branch-pill) {
    flex: 1;
    max-width: none;
    padding-inline: var(--space-6);
    background: transparent;
    font-size: var(--text-base);
    font-weight: var(--weight-semibold);
  }
  .wb-branch :global(.branch-pill:hover:not(:disabled)) {
    background: var(--hover);
    border-color: transparent;
    box-shadow: none;
  }
  .wb-branch :global(.branch-pill[aria-expanded="true"]) {
    background: var(--accent-softer);
    box-shadow: none;
    border-color: var(--accent);
  }
  .wb-branch :global(.branch-pill .truncate) {
    text-align: left;
    flex: 1;
  }
  .wb-branch :global(.branch-hint) {
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wb-toolbar :global(.merge-banner-row) {
    margin: 0 var(--space-4);
    flex: 0 1 auto;
    min-width: 108px;
  }
  .wb-toolbar :global(.merge-banner),
  .wb-toolbar :global(.merge-banner-abort) {
    gap: var(--space-4);
    min-height: var(--control-h-28);
    padding-inline: var(--space-8);
    border-radius: var(--radius-sm);
  }
  .wb-toolbar :global(.merge-banner:focus-visible),
  .wb-toolbar :global(.merge-banner-abort:focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .workbench-pane-bar {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding-left: var(--space-8);
    border-left: 1px solid var(--border);
    flex: none;
  }
  @media (max-width: 1120px) {
    .wb-toolbar { gap: var(--space-6); }
    .wb-branch { flex-basis: 220px; padding-inline: var(--space-6); }
    .workbench-pane-bar { padding-left: var(--space-4); }
    .wb-toolbar :global(.merge-banner-abort) {
      position: relative;
      width: var(--control-h-28);
      min-width: var(--control-h-28);
      padding-inline: 0;
      justify-content: center;
    }
    .wb-toolbar :global(.merge-banner-abort span) {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
      border: 0;
    }
    .wb-toolbar :global(.merge-banner > .icon:last-child) { display: none; }
  }
  @media (max-width: 960px) {
    .wb-toolbar { gap: var(--space-4); height: var(--control-h-40); padding-right: var(--space-4); }
    .wb-branch { flex-basis: 176px; min-width: 140px; gap: var(--space-2); }
    .wb-branch :global(.branch-pill) { font-size: var(--text-sm); padding-inline: var(--space-4); }
  }
</style>
