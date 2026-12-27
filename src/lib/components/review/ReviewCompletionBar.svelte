<script lang="ts">
  import { getContext } from "svelte";
  import { hiddenAlerts, primaryStatus, type ReviewCompletionAction, type ReviewCompletionModel, type ReviewCompletionStatusItem } from "../../review-completion";
  import Icon from "../Icon.svelte";
  import ReviewPopover from "./ReviewPopover.svelte";
  import { REVIEW_SCOPE_DETAILS, type ReviewScopeDetails } from "./scope-details";

  /**
   * 审查工作台底部的单行完成栏：[一句最关键的状态] [详情] [次按钮] [主按钮]。
   * 文案全部来自 review-completion 纯函数模型；常驻状态由 primaryStatus 按优先级挑一条，
   * 其余状态分项与说明都在「详情」浮层里，其中还有警告或失败时在旁边写明条数。主次按钮规则不变。
   * 工作台里只有这一个「详情」：任务范围与来源身份由 ReviewWorkbench 经 context 交进来，接在状态后面。
   * 防重入与迟到响应的守卫在 review-actions 里；这里只按模型禁用并说明原因。
   */
  interface Props {
    model: ReviewCompletionModel;
    onFeedback?: () => void;
    onReturn?: () => void;
    onCopyMarkdown?: () => void;
    onExportMarkdown?: () => void;
    onCloseLocal?: () => void;
  }

  let { model, onFeedback, onReturn, onCopyMarkdown, onExportMarkdown, onCloseLocal }: Props = $props();

  const scope = getContext<ReviewScopeDetails | undefined>(REVIEW_SCOPE_DETAILS);
  let status = $derived(primaryStatus(model));
  let alerts = $derived(hiddenAlerts(model));

  function run(action: ReviewCompletionAction): void {
    if (action.disabled) return;
    if (action.id === "feedback") onFeedback?.();
    else if (action.id === "copy-markdown") onCopyMarkdown?.();
    else if (action.id === "export-markdown") onExportMarkdown?.();
    else onReturn?.();
  }

  function actionIcon(id: ReviewCompletionAction["id"]): "sparkle" | "arrow-left" | "copy" | "download" {
    if (id === "feedback") return "sparkle";
    if (id === "export-markdown") return "download";
    if (id === "copy-markdown") return "copy";
    return "arrow-left";
  }

  const ICON: Record<ReviewCompletionStatusItem["tone"], "info" | "check-circle" | "alert" | "alert-circle"> = {
    neutral: "info",
    info: "info",
    success: "check-circle",
    warn: "alert",
    error: "alert-circle",
  };
</script>

<footer class="review-completion" data-tone={model.tone} aria-label="审查完成">
  <p class="review-completion-status" aria-label="审查状态" role="status">
    {#if status}
      <span class="review-completion-item" data-status={status.id} data-tone={status.tone} title={status.label}>
        <Icon name={ICON[status.tone]} size={12} /><span>{status.label}</span>
      </span>
    {/if}
    {#if alerts > 0}<span class="review-completion-alerts" title="在「详情」里查看">另有 {alerts} 项提醒</span>{/if}
  </p>
  <div class="review-completion-actions">
    <ReviewPopover id="review-completion-details" label={scope?.label() ?? "审查完成详情"} text="详情" buttonLabel="详情" buttonClass="review-completion-more review-details-btn" title={scope ? "全部状态、范围与来源" : "查看全部状态与说明"} up alignEnd>
      {#snippet children(close)}
        <ul class="review-completion-all" aria-label="全部审查状态">
          {#each model.statusItems as item (item.id)}
            <li class="review-completion-item" data-detail-status={item.id} data-tone={item.tone}>
              <Icon name={ICON[item.tone]} size={12} /><span>{item.label}</span>
            </li>
          {/each}
        </ul>
        {#if model.detailItems.length > 0}
          <ul class="review-completion-details">
            {#each model.detailItems as item, index (index)}
              <li>{item}</li>
            {/each}
          </ul>
        {/if}
        {#if scope}
          <div class="review-scope-details" id="review-head-details">{@render scope.content()(close)}</div>
        {/if}
      {/snippet}
    </ReviewPopover>
    {#if onCloseLocal}
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-completion-action="close-local"
        title="关闭当前本地独立审阅会话，不影响仓库状态或 Cliora 审查来源"
        onclick={onCloseLocal}
      >关闭本地审阅</button>
    {/if}
    {#if model.secondary}
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        data-completion-action={model.secondary.id}
        disabled={model.secondary.disabled}
        title={model.secondary.reason ?? model.secondary.label}
        onclick={() => model.secondary && run(model.secondary)}
      >{model.secondary.label}</button>
    {/if}
    {#if model.primary}
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-completion-action={model.primary.id}
        disabled={model.primary.disabled}
        title={model.primary.reason ?? model.primary.label}
        onclick={() => model.primary && run(model.primary)}
      >
        <Icon name={actionIcon(model.primary.id)} size={13} /><span>{model.primary.label}</span>
      </button>
    {/if}
  </div>
</footer>
