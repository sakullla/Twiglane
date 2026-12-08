<script lang="ts">
  import { shortOid } from "../history";
  import type { BisectState, BisectVerdict } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";

  /**
   * 可视化 Git Bisect 进度横幅（R3）：
   * - 展示在左栏顶部与历史视图顶部（侧栏隐藏时由状态栏接替）；
   * - 显示当前待测提交短 Hash 与摘要、好/坏/跳过计数、预计剩余步数，以及一键 Good/Bad/Skip/Reset；
   * - 收敛定位到首个坏提交时高亮展示并提供「查看提交详情」与「结束并重置回原分支」；
   * - 旧版 SSH 远端缺少写能力时保留只读展示并灰显操作按钮提示升级。
   */
  interface Props {
    state: BisectState;
    /** 紧凑模式（用于较窄的左栏顶部）。 */
    compact?: boolean;
    /** 写入被锁定（其他写操作在途或当前 bisect 操作在途）。 */
    disabled?: boolean;
    /** 当前正在执行的 bisect 动作。 */
    busyAction?: "good" | "bad" | "skip" | "reset" | null;
    /** 当前仓库是否支持 bisect 写操作（旧版 SSH 远端为 false）。 */
    canWrite?: boolean;
    /** reset 检测到脏工作区时，就地展示强制重置确认条。 */
    dirtyResetConfirm?: boolean;
    /** 最近一次标记或重置的错误提示。 */
    errorText?: string | null;
    onMark?: (verdict: BisectVerdict) => void;
    onReset?: (confirmDirty?: boolean) => void;
    onCancelDirtyReset?: () => void;
    onRevealCommit?: (oid: string) => void;
  }

  let {
    state: bisect,
    compact = false,
    disabled = false,
    busyAction = null,
    canWrite = true,
    dirtyResetConfirm = false,
    errorText = null,
    onMark,
    onReset,
    onCancelDirtyReset,
    onRevealCommit,
  }: Props = $props();

  let culpritOid = $derived(bisect.culpritOid ?? null);
  let converged = $derived(Boolean(culpritOid));
  let goodCount = $derived(bisect.goodOids.length);
  let badCount = $derived(bisect.badOid ? 1 : 0);
  let skipCount = $derived(bisect.skipOids.length);
  let writeDisabled = $derived(disabled || busyAction !== null || !canWrite);
  let writeDisabledTitle = $derived(
    !canWrite
      ? "当前 SSH 远端组件版本过旧，请升级远端组件后再执行二分排查操作"
      : disabled || busyAction !== null
        ? BUSY_REASON
        : undefined,
  );
  let remainingText = $derived.by(() => {
    if (converged) return "已定位首个有问题提交";
    if (bisect.remainingSteps !== null && bisect.remainingSteps !== undefined) {
      const commitsPart =
        bisect.remainingCommits !== null && bisect.remainingCommits !== undefined
          ? `（待测 ${bisect.remainingCommits} 个提交）`
          : "";
      return `约剩 ${bisect.remainingSteps} 步${commitsPart}`;
    }
    return bisect.statusNote || "二分排查进行中";
  });
  let compactRemainingText = $derived.by(() => {
    if (converged) return "已定位";
    if (bisect.remainingSteps !== null && bisect.remainingSteps !== undefined) {
      return `约剩 ${bisect.remainingSteps} 步`;
    }
    return bisect.statusNote || "进行中";
  });
  let statsTitle = $derived(
    `${bisect.originalRef ? `原位置 ${bisect.originalRef} · ` : ""}正常 ${goodCount} · 有问题 ${badCount} · 跳过 ${skipCount}`,
  );
</script>

{#if bisect.active}
  <section
    class="bisect-banner"
    class:compact
    class:converged
    data-bisect-banner
    data-bisect-compact={compact ? "true" : "false"}
    data-bisect-converged={converged ? "true" : "false"}
    aria-label={converged ? "二分排查已定位首个有问题提交" : "二分排查进行中"}
  >
    {#if compact}
      <!-- 紧凑模式（左栏顶部）：清爽两行——第一行状态/待测提交/步数/定位，第二行操作按钮。 -->
      <div class="bisect-compact-row" data-bisect-compact-row="info">
        <span class="bisect-badge" class:converged title={statsTitle}>
          <Icon name="bisect" size={12} />
          <span>{converged ? "已定位" : "二分排查"}</span>
        </span>
        {#if converged && culpritOid}
          <span class="bisect-compact-commit" data-bisect-culprit={culpritOid} title={bisect.culpritSummary ?? culpritOid}>
            <code class="bisect-oid">{shortOid(culpritOid)}</code>
            <span class="bisect-summary truncate">{bisect.culpritSummary || "（无提交说明）"}</span>
          </span>
        {:else if bisect.currentOid}
          <span class="bisect-compact-commit" data-bisect-current={bisect.currentOid} title={bisect.currentSummary ?? bisect.currentOid}>
            <code class="bisect-oid">{shortOid(bisect.currentOid)}</code>
            <span class="bisect-summary truncate">{bisect.currentSummary || "（无提交说明）"}</span>
          </span>
        {/if}
        <span class="bisect-remaining truncate" data-bisect-remaining title={remainingText}>{compactRemainingText}</span>
        {#if !converged && bisect.currentOid && onRevealCommit}
          <button
            type="button"
            class="btn btn-ghost btn-xs bisect-locate-btn"
            data-bisect-reveal-current
            title="在提交历史中定位当前待测提交"
            onclick={() => onRevealCommit?.(bisect.currentOid!)}
          >定位</button>
        {/if}
      </div>
      <div class="sr-only" aria-label="二分排查进度统计" data-bisect-stats>
        <span data-bisect-count-good={goodCount}>正常 {goodCount}</span>
        <span data-bisect-count-bad={badCount}>有问题 {badCount}</span>
        <span data-bisect-count-skip={skipCount}>跳过 {skipCount}</span>
      </div>
    {:else}
      <div class="bisect-banner-top">
        <span class="bisect-badge" class:converged>
          <Icon name="bisect" size={13} />
          <span>{converged ? "已定位问题提交" : "二分排查中"}</span>
        </span>
        {#if bisect.originalRef}
          <span class="bisect-ref truncate" title={`开始前位置：${bisect.originalRef}`}>
            原位置 <code>{bisect.originalRef}</code>
          </span>
        {/if}
        <div class="bisect-stats" aria-label="二分排查进度统计" data-bisect-stats>
          <span class="bisect-stat good" data-bisect-count-good={goodCount}>正常 {goodCount}</span>
          <span class="bisect-stat bad" data-bisect-count-bad={badCount}>有问题 {badCount}</span>
          <span class="bisect-stat skip" data-bisect-count-skip={skipCount}>跳过 {skipCount}</span>
        </div>
        <span class="bisect-remaining truncate" data-bisect-remaining title={remainingText}>{remainingText}</span>
      </div>

      {#if converged && culpritOid}
        <div class="bisect-commit-box culprit" data-bisect-culprit={culpritOid}>
          <code class="bisect-oid">{shortOid(culpritOid)}</code>
          <span class="bisect-summary truncate" title={bisect.culpritSummary ?? culpritOid}>
            {bisect.culpritSummary || "（无提交说明）"}
          </span>
        </div>
      {:else if bisect.currentOid}
        <div class="bisect-commit-box" data-bisect-current={bisect.currentOid}>
          <span class="bisect-current-label">当前待测</span>
          <code class="bisect-oid">{shortOid(bisect.currentOid)}</code>
          <span class="bisect-summary truncate" title={bisect.currentSummary ?? bisect.currentOid}>
            {bisect.currentSummary || "（无提交说明）"}
          </span>
          {#if onRevealCommit}
            <button
              type="button"
              class="btn btn-ghost btn-xs bisect-locate-btn"
              data-bisect-reveal-current
              title="在提交历史中定位当前待测提交"
              onclick={() => onRevealCommit?.(bisect.currentOid!)}
            >定位</button>
          {/if}
        </div>
      {/if}
    {/if}

    {#if !canWrite}
      <p class="bisect-readonly-note" role="status" data-bisect-readonly>
        <Icon name="info" size={13} />
        <span>当前 SSH 远端组件版本过旧，仅支持只读查看二分排查状态，请升级远端组件后再操作。</span>
      </p>
    {/if}

    <div class="bisect-actions" data-bisect-compact-row={compact ? "actions" : undefined}>
      {#if converged && culpritOid}
        {#if onRevealCommit}
          <button
            type="button"
            class="btn btn-primary btn-xs"
            data-bisect-reveal
            onclick={() => onRevealCommit?.(culpritOid)}
          >
            <Icon name="eye" size={12} />{compact ? "查看提交" : "查看提交详情"}
          </button>
        {/if}
        <button
          type="button"
          class="btn btn-secondary btn-xs"
          data-bisect-action="reset"
          disabled={writeDisabled}
          title={writeDisabledTitle ?? (bisect.originalRef ? `结束二分排查并回到 ${bisect.originalRef}` : "结束排查并回到原分支")}
          onclick={() => onReset?.(false)}
        >
          {#if busyAction === "reset"}<span class="spinner"></span>{:else}<Icon name="rotate-ccw" size={12} />{/if}
          {compact ? "结束排查" : "结束排查并回原分支"}
        </button>
      {:else}
        <button
          type="button"
          class="btn btn-xs bisect-btn-good"
          data-bisect-action="good"
          disabled={writeDisabled}
          title={writeDisabledTitle ?? "标记当前提交为正常（git bisect good）"}
          onclick={() => {
            if (dirtyResetConfirm) onCancelDirtyReset?.();
            onMark?.("good");
          }}
        >
          {#if busyAction === "good"}<span class="spinner"></span>{:else}<Icon name="check" size={12} />{/if}
          正常
        </button>
        <button
          type="button"
          class="btn btn-xs bisect-btn-bad"
          data-bisect-action="bad"
          disabled={writeDisabled}
          title={writeDisabledTitle ?? "标记当前提交为有问题（git bisect bad）"}
          onclick={() => {
            if (dirtyResetConfirm) onCancelDirtyReset?.();
            onMark?.("bad");
          }}
        >
          {#if busyAction === "bad"}<span class="spinner"></span>{:else}<Icon name="alert-circle" size={12} />{/if}
          有问题
        </button>
        <button
          type="button"
          class="btn btn-secondary btn-xs"
          data-bisect-action="skip"
          disabled={writeDisabled}
          title={writeDisabledTitle ?? "跳过无法测试的当前提交（git bisect skip）"}
          onclick={() => {
            if (dirtyResetConfirm) onCancelDirtyReset?.();
            onMark?.("skip");
          }}
        >
          {#if busyAction === "skip"}<span class="spinner"></span>{:else}<Icon name="skip-forward" size={12} />{/if}
          跳过
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-xs bisect-btn-end"
          data-bisect-action="reset"
          disabled={writeDisabled}
          title={writeDisabledTitle ?? "结束二分排查并回到开始前的分支（git bisect reset）"}
          onclick={() => onReset?.(false)}
        >
          {#if busyAction === "reset"}<span class="spinner"></span>{:else}<Icon name="x" size={12} />{/if}
          结束排查
        </button>
      {/if}
    </div>

    {#if dirtyResetConfirm}
      <div class="bisect-dirty-confirm" role="alert" data-bisect-dirty-confirm>
        <p>
          <Icon name="alert" size={13} />
          <span>工作区存在未提交改动。继续重置将退出二分排查并尝试回到原分支，请确认是否继续？</span>
        </p>
        <div class="bisect-dirty-actions">
          <button
            type="button"
            class="btn btn-danger btn-xs"
            data-bisect-confirm-dirty-reset
            disabled={writeDisabled}
            title={writeDisabledTitle ?? "确认在工作区存在改动时强制结束并重置二分排查"}
            onclick={() => onReset?.(true)}
          >确认结束并重置</button>
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            disabled={busyAction === "reset"}
            title={busyAction === "reset" ? BUSY_REASON : "取消重置，继续当前二分排查"}
            onclick={() => onCancelDirtyReset?.()}
          >取消</button>
        </div>
      </div>
    {/if}

    {#if errorText}
      <p class="bisect-error" role="alert" data-bisect-error>
        <Icon name="alert-circle" size={13} />
        <span>{errorText}</span>
      </p>
    {/if}
  </section>
{/if}

<style>
  .bisect-banner {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--warning-soft);
    box-shadow: inset 0 0 0 1px var(--border);
    color: var(--fg);
    font-size: var(--text-xs);
    min-width: 0;
  }
  .bisect-banner.converged {
    background: var(--danger-soft);
  }
  .bisect-banner.compact {
    gap: var(--space-4);
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
  }
  .bisect-compact-row {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
  }
  .bisect-compact-commit {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    flex: 1 1 auto;
    min-width: 0;
  }
  .bisect-banner.compact .bisect-summary {
    font-size: var(--text-xs);
  }
  .bisect-banner.compact .bisect-remaining {
    margin-left: 0;
    flex-shrink: 1;
    max-width: 11em;
    font-size: var(--text-xs);
  }
  .bisect-banner .btn-xs {
    height: var(--control-height-xs);
    padding: 0 var(--space-6);
    gap: var(--space-4);
    font-size: var(--text-xs);
    border-radius: var(--radius-sm);
  }
  .bisect-banner.compact .bisect-actions {
    gap: var(--space-4);
    flex-wrap: wrap;
  }
  .bisect-banner.compact .bisect-btn-end {
    margin-left: auto;
  }
  .bisect-banner-top {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex-wrap: wrap;
    min-width: 0;
  }
  .bisect-badge {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    padding: 0 var(--space-6);
    border-radius: var(--radius-pill);
    background: var(--warning);
    color: var(--on-danger);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
    line-height: 20px;
    white-space: nowrap;
  }
  .bisect-badge.converged {
    background: var(--danger);
    color: var(--on-danger);
  }
  .bisect-ref {
    color: var(--fg-muted);
    min-width: 0;
  }
  .bisect-ref code,
  .bisect-oid {
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .bisect-remaining {
    margin-left: auto;
    color: var(--fg-muted);
    font-weight: var(--weight-medium);
  }
  .bisect-commit-box {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--border);
    min-width: 0;
  }
  .bisect-commit-box.culprit {
    box-shadow: inset 3px 0 0 var(--danger), inset 0 0 0 1px var(--border);
  }
  .bisect-current-label {
    color: var(--fg-subtle);
    white-space: nowrap;
  }
  .bisect-summary {
    flex: 1;
    min-width: 0;
    color: var(--fg);
    font-size: var(--text-sm);
  }
  .bisect-locate-btn {
    flex-shrink: 0;
  }
  .bisect-stats {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex-wrap: wrap;
  }
  .bisect-stat {
    display: inline-flex;
    align-items: center;
    padding: 0 var(--space-6);
    border-radius: var(--radius-xs);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    line-height: 18px;
  }
  .bisect-stat.good {
    background: var(--success-soft);
    color: var(--success-text);
  }
  .bisect-stat.bad {
    background: var(--danger-soft);
    color: var(--danger-text);
  }
  .bisect-stat.skip {
    background: var(--surface-3);
    color: var(--fg-muted);
  }
  .bisect-actions {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex-wrap: wrap;
  }
  .bisect-btn-good {
    background: var(--success-soft);
    color: var(--success-text);
    border: 1px solid var(--control-border);
  }
  .bisect-btn-good:hover:not(:disabled) {
    background: var(--success);
    color: var(--on-success);
    border-color: var(--success);
  }
  .bisect-btn-bad {
    background: var(--danger-soft);
    color: var(--danger-text);
    border: 1px solid var(--control-border);
  }
  .bisect-btn-bad:hover:not(:disabled) {
    background: var(--danger);
    color: var(--on-danger);
    border-color: var(--danger);
  }
  .bisect-readonly-note,
  .bisect-error {
    display: flex;
    align-items: flex-start;
    gap: var(--space-6);
    margin: 0;
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-sm);
    line-height: var(--leading-normal);
  }
  .bisect-readonly-note {
    background: var(--surface);
    color: var(--fg-muted);
  }
  .bisect-error {
    background: var(--surface);
    color: var(--danger-text);
  }
  .bisect-dirty-confirm {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    padding: var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .bisect-dirty-confirm p {
    display: flex;
    align-items: flex-start;
    gap: var(--space-6);
    margin: 0;
    color: var(--warning-text);
    line-height: var(--leading-normal);
  }
  .bisect-dirty-actions {
    display: flex;
    align-items: center;
    gap: var(--space-6);
  }
</style>
