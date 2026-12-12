<script lang="ts" module>
  import type { ComponentProps } from "svelte";
  import type Icon from "./Icon.svelte";

  export type EmptyStateKind = "empty" | "error" | "loading";
  export type EmptyStateIcon = ComponentProps<typeof Icon>["name"];

  export interface EmptyStateAction {
    label: string;
    run: () => void;
    icon?: EmptyStateIcon;
    /** 不可用原因：按钮保持可聚焦并 aria-disabled，原因以提示浮层说明，点击无效。 */
    disabledReason?: string | null;
  }
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import IconView from "./Icon.svelte";
  import { tooltip } from "../actions/tooltip";

  /**
   * 空 / 错 / 加载三态的统一外观（R20）：沿用 .empty 居中骨架，
   * 图标位按形态换成图标、错误图标或转圈；说明文字一段；可带一个主操作和一个次操作。
   * 错误以 role=alert 播报，加载以 role=status + aria-busy 播报，空状态不打断朗读。
   */
  interface Props {
    kind?: EmptyStateKind;
    title: string;
    description?: string | null;
    /** 缺省：空状态为 info，错误为 alert-circle；加载时固定为转圈。 */
    icon?: EmptyStateIcon;
    action?: EmptyStateAction | null;
    secondaryAction?: EmptyStateAction | null;
    /** 嵌在面板 / 列表里时用紧凑留白。 */
    compact?: boolean;
    /** 空状态由用户操作引起（搜索无结果、切到空文件）时以 role=status 礼貌播报；错误与加载本就播报。 */
    announce?: boolean;
    class?: string;
    /** 说明之后、操作之前的附加内容。 */
    children?: Snippet;
  }

  let {
    kind = "empty",
    title,
    description = null,
    icon,
    action = null,
    secondaryAction = null,
    compact = false,
    announce = false,
    class: extra = "",
    children,
  }: Props = $props();

  let iconName = $derived<EmptyStateIcon>(icon ?? (kind === "error" ? "alert-circle" : "info"));

  function activate(target: EmptyStateAction) {
    if (target.disabledReason) return;
    target.run();
  }
</script>

<div
  class="empty empty-state {extra}"
  class:compact
  data-empty-kind={kind}
  role={kind === "error" ? "alert" : kind === "loading" || announce ? "status" : undefined}
  aria-busy={kind === "loading" ? "true" : undefined}
>
  {#if kind === "loading"}
    <span class="spinner" aria-hidden="true"></span>
  {:else}
    <span class="empty-icon" class:err={kind === "error"}><IconView name={iconName} size={20} /></span>
  {/if}
  <strong>{title}</strong>
  {#if description}<p>{description}</p>{/if}
  {@render children?.()}
  {#if action || secondaryAction}
    <div class="empty-state-actions">
      {#each [action, secondaryAction] as entry, index (index)}
        {#if entry}
          <button
            type="button"
            class="btn btn-sm {index === 0 ? 'btn-primary' : 'btn-secondary'}"
            aria-disabled={entry.disabledReason ? "true" : undefined}
            use:tooltip={entry.disabledReason ?? null}
            onclick={() => activate(entry)}
          >
            {#if entry.icon}<IconView name={entry.icon} size={14} />{/if}
            {entry.label}
          </button>
        {/if}
      {/each}
    </div>
  {/if}
</div>

<style>
  .empty-state-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--space-8);
    margin-top: var(--space-8);
  }
  .empty-state-actions .btn[aria-disabled="true"] {
    cursor: not-allowed;
    opacity: var(--opacity-disabled);
  }
</style>
