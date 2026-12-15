<script lang="ts">
  import { shortOid } from "../history";
  import type { AutolinkRule, CommitBrief } from "../types";
  import AutolinkText from "./AutolinkText.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 强推预览、操作记录恢复预览共用的一组提交清单：标题带数量，一行一条（短 Hash · 摘要 · 作者 · 日期）。
   * tone 决定这一组的语义色：danger 是将被移除/不再包含的提交，success 是将推送/找回的提交。
   */
  interface Props {
    label: string;
    commits: CommitBrief[];
    truncated: boolean;
    tone?: "danger" | "success" | "default";
    /** 清单为空时的说明。 */
    empty?: string;
    showDate?: boolean;
    /** R5：提交说明自动链接规则（按仓库配置，只读外链渲染）。 */
    autolinkRules?: readonly AutolinkRule[];
  }

  let { label, commits, truncated, tone = "default", empty = "没有。", showDate = false, autolinkRules = [] }: Props = $props();

  const marker = $derived(tone === "danger" ? "minus" : tone === "success" ? "plus" : null);

  function day(seconds: number): string {
    if (!seconds) return "";
    const date = new Date(seconds * 1000);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
</script>

<section class={`fp-section ${tone}`} aria-label={label}>
  <h3 class="fp-heading">
    {#if marker}<span class="fp-heading-mark" aria-hidden="true"><Icon name={marker} size={12} stroke={2.25} /></span>{/if}
    <span>{label}</span>
    <span class="fp-count">{truncated ? `至少 ${commits.length}` : commits.length}</span>
  </h3>
  {#if commits.length === 0}
    <p class="fp-empty">{empty}</p>
  {:else}
    <ul class="fp-list">
      {#each commits as commit (commit.oid)}
        <li class="fp-row" title={`${commit.oid}\n${commit.summary}`}>
          <code class="fp-oid">{shortOid(commit.oid)}</code>
          <span class="fp-summary truncate">{#if commit.summary}<AutolinkText text={commit.summary} rules={autolinkRules} />{:else}（无说明）{/if}</span>
          <span class="fp-meta">{commit.authorName}</span>
          {#if showDate && commit.authoredAt}<time class="fp-date">{day(commit.authoredAt)}</time>{/if}
        </li>
      {/each}
      {#if truncated}<li class="fp-more">只列出前 {commits.length} 个。</li>{/if}
    </ul>
  {/if}
</section>
