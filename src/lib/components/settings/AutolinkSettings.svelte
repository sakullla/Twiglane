<script lang="ts">
  import { untrack } from "svelte";
  import { api } from "../../api";
  import {
    applyAutolinks,
    createAutolinkRuleFromPreset,
    MAX_AUTOLINK_RULES,
    suggestAutolinkPresets,
    validateAutolinkRule,
    type AutolinkPreset,
  } from "../../autolinks";
  import { normalizeError } from "../../errors";
  import type { AutolinkRule } from "../../types";
  import { BUSY_REASON } from "../../ui";
  import Icon from "../Icon.svelte";

  interface Props {
    /** 当前活跃仓库键（本地路径或 ssh://...）；未打开仓库时为 null。 */
    repoPath: string | null;
    /** 当前仓库已保存的自动链接规则列表。 */
    rules?: AutolinkRule[];
    /** 当前仓库远程 URL 列表，用于推导 GitHub / GitLab / Gitea 推荐规则。 */
    remoteUrls?: string[];
    /** 保存回调；未传时内部直接调用 api.setRepoAutolinks。 */
    onSave?: (rules: AutolinkRule[]) => void | Promise<void>;
    disabled?: boolean;
    /** 草稿是否有未保存修改。 */
    onDirtyChange?: (dirty: boolean) => void;
  }

  let {
    repoPath,
    rules = [],
    remoteUrls = [],
    onSave,
    disabled = false,
    onDirtyChange,
  }: Props = $props();

  const DEFAULT_SAMPLE = "fix: resolve issue #123 and PROJ-42";

  function cloneRules(list: readonly AutolinkRule[]): AutolinkRule[] {
    return list.map((rule) => ({
      id: rule.id,
      pattern: rule.pattern,
      urlTemplate: rule.urlTemplate,
      enabled: Boolean(rule.enabled),
    }));
  }

  let seq = 1;
  function nextRuleId(prefix = "autolink"): string {
    seq += 1;
    return `${prefix}-${Date.now().toString(36)}-${seq}`;
  }

  let savedRepoPath = untrack(() => repoPath);
  let savedSnapshot = $state<AutolinkRule[]>(cloneRules(untrack(() => rules)));
  let draftRules = $state<AutolinkRule[]>(cloneRules(untrack(() => rules)));
  let dirty = $state(false);
  let saving = $state(false);

  export function savingChanges() {
    return saving;
  }
  let message = $state<{ tone: "info" | "error"; text: string } | null>(null);
  let sampleText = $state(DEFAULT_SAMPLE);
  let sampleCustomized = $state(false);

  $effect(() => {
    const incomingRepo = repoPath;
    const incomingRules = rules;
    untrack(() => {
      if (incomingRepo !== savedRepoPath) {
        savedRepoPath = incomingRepo;
        savedSnapshot = cloneRules(incomingRules);
        draftRules = cloneRules(incomingRules);
        dirty = false;
        message = null;
        return;
      }
      if (!dirty) {
        savedSnapshot = cloneRules(incomingRules);
        draftRules = cloneRules(incomingRules);
      }
    });
  });

  $effect(() => {
    const value = dirty;
    untrack(() => onDirtyChange?.(value));
  });

  let busy = $derived(saving || disabled);
  let validations = $derived(draftRules.map((rule) => validateAutolinkRule(rule)));
  let hasErrors = $derived(validations.some((item) => !item.valid));
  let tooManyRules = $derived(draftRules.length > MAX_AUTOLINK_RULES);
  let atLimit = $derived(draftRules.length >= MAX_AUTOLINK_RULES);
  let presets = $derived<AutolinkPreset[]>(repoPath ? suggestAutolinkPresets(remoteUrls) : []);
  let previewSegments = $derived(applyAutolinks(sampleText, draftRules));
  let previewLinks = $derived(
    previewSegments.filter((seg): seg is Extract<(typeof previewSegments)[number], { kind: "link" }> => seg.kind === "link"),
  );

  function presetAlreadyAdded(preset: AutolinkPreset): boolean {
    return draftRules.some(
      (rule) =>
        rule.pattern.trim() === preset.pattern.trim() &&
        rule.urlTemplate.trim() === preset.urlTemplate.trim(),
    );
  }

  function touch(next: AutolinkRule[]): void {
    draftRules = next;
    dirty = true;
    message = null;
  }

  function addEmptyRule(): void {
    if (atLimit || busy) return;
    touch([
      ...draftRules,
      {
        id: nextRuleId(),
        pattern: "",
        urlTemplate: "",
        enabled: true,
      },
    ]);
  }

  function addPreset(preset: AutolinkPreset): void {
    if (atLimit || busy || presetAlreadyAdded(preset)) return;
    const created = createAutolinkRuleFromPreset(preset, nextRuleId(`preset-${preset.provider}`));
    touch([...draftRules, created]);
    if (!sampleCustomized && preset.sample) {
      sampleText = preset.sample;
    }
    message = { tone: "info", text: `已添加推荐规则「${preset.label}」，点击「保存规则」后生效。` };
  }

  function patchRule(id: string, patch: Partial<AutolinkRule>): void {
    touch(draftRules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)));
  }

  function removeRule(id: string): void {
    touch(draftRules.filter((rule) => rule.id !== id));
  }

  function revertRules(): void {
    draftRules = cloneRules(savedSnapshot);
    dirty = false;
    message = null;
  }

  async function saveRules(): Promise<void> {
    if (!repoPath || saving || disabled) return;
    if (tooManyRules) {
      message = { tone: "error", text: `每个仓库最多保存 ${MAX_AUTOLINK_RULES} 条自动链接规则。` };
      return;
    }
    if (hasErrors) {
      message = { tone: "error", text: "请先修正规则中的校验错误后再保存。" };
      return;
    }
    const cleaned: AutolinkRule[] = draftRules.map((rule) => ({
      id: rule.id.trim() || nextRuleId(),
      pattern: rule.pattern.trim(),
      urlTemplate: rule.urlTemplate.trim(),
      enabled: Boolean(rule.enabled),
    }));
    saving = true;
    message = null;
    try {
      if (onSave) {
        await onSave(cleaned);
      } else if (typeof api.setRepoAutolinks === "function") {
        await api.setRepoAutolinks(repoPath, cleaned);
      }
      savedSnapshot = cloneRules(cleaned);
      draftRules = cloneRules(cleaned);
      dirty = false;
      message = { tone: "info", text: "已保存当前仓库的自动链接规则。" };
    } catch (error) {
      // 保存失败时保留草稿与未保存标记，不丢失用户输入。
      message = { tone: "error", text: normalizeError(error).message };
    } finally {
      saving = false;
    }
  }
</script>

<div class="autolink-settings" data-autolink-settings>
  {#if !repoPath}
    <div class="settings-empty" role="status" data-autolink-empty>
      <Icon name="link" size={16} />
      <span>先打开一个仓库后即可为该仓库配置提交说明自动链接</span>
    </div>
  {:else}
    {#if presets.length > 0}
      <div class="autolink-presets" data-autolink-presets>
        <div class="autolink-block-head">
          <strong>推荐规则</strong>
          <small>根据当前仓库远程地址识别，点击后添加到草稿并需手动保存生效</small>
        </div>
        <div class="autolink-preset-list">
          {#each presets as preset (`${preset.provider}:${preset.pattern}:${preset.urlTemplate}`)}
            {@const added = presetAlreadyAdded(preset)}
            <div class="autolink-preset-row" data-autolink-preset={preset.provider}>
              <div class="autolink-preset-info">
                <span class="autolink-preset-label">{preset.label}</span>
                <small class="autolink-preset-detail">
                  <code>{preset.pattern}</code> → <code>{preset.urlTemplate}</code>
                </small>
              </div>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-autolink-preset-add={preset.provider}
                disabled={busy || added || atLimit}
                title={added ? "该推荐规则已在列表中" : atLimit ? `最多支持 ${MAX_AUTOLINK_RULES} 条规则` : preset.description}
                onclick={() => addPreset(preset)}
              >
                <Icon name={added ? "check" : "plus"} size={12} />{added ? "已添加" : "添加推荐规则"}
              </button>
            </div>
          {/each}
        </div>
      </div>
    {/if}

    <div class="autolink-rules-card">
      <div class="autolink-block-head">
        <strong>规则列表</strong>
        <span class="autolink-count" data-autolink-count>{draftRules.length}/{MAX_AUTOLINK_RULES}</span>
        <span class="spacer"></span>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-autolink-add
          disabled={busy || atLimit}
          title={atLimit ? `每个仓库最多配置 ${MAX_AUTOLINK_RULES} 条规则` : "新增一条提交说明自动链接规则"}
          onclick={addEmptyRule}
        >
          <Icon name="plus" size={12} />添加规则
        </button>
      </div>

      {#if tooManyRules}
        <div class="callout error" role="alert" data-autolink-limit-error>
          <Icon name="alert-circle" size={14} />
          <span>规则数量不能超过 {MAX_AUTOLINK_RULES} 条，请删除多余规则后再保存。</span>
        </div>
      {/if}

      {#if draftRules.length === 0}
        <div class="autolink-empty-rules" data-autolink-empty-rules>
          <p>当前仓库还没有自动链接规则。支持前缀简写（如 <code>#</code>、<code>PROJ-</code>）或受限正则表达式（如 <code>{"PROJ-(\\d+)"}</code>）。</p>
        </div>
      {:else}
        <div class="autolink-rule-list">
          {#each draftRules as rule, index (rule.id)}
            {@const check = validations[index]}
            <div class="autolink-rule-item" class:invalid={!check.valid} data-autolink-rule={rule.id}>
              <div class="autolink-rule-head">
                <label class="autolink-rule-toggle">
                  <input
                    type="checkbox"
                    class="checkbox"
                    checked={rule.enabled}
                    disabled={busy}
                    title={saving ? "正在保存…" : disabled ? BUSY_REASON : rule.enabled ? "停用此规则" : "启用此规则"}
                    aria-label={`启用规则 ${index + 1}`}
                    onchange={(event) => patchRule(rule.id, { enabled: (event.currentTarget as HTMLInputElement).checked })}
                  />
                  <span>规则 {index + 1}</span>
                </label>
                {#if check.mode}
                  <span class="chip autolink-mode-chip">
                    {check.mode === "prefix" ? "前缀" : "正则"}
                  </span>
                {/if}
                <span class="spacer"></span>
                <button
                  type="button"
                  class="icon-btn sm danger"
                  aria-label={`删除规则 ${index + 1}`}
                  title="删除此规则"
                  disabled={busy}
                  onclick={() => removeRule(rule.id)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
              <div class="autolink-rule-fields">
                <label class="autolink-field">
                  <span>匹配模式</span>
                  <input
                    type="text"
                    class="input sm"
                    class:invalid={Boolean(check.patternError)}
                    aria-label={`匹配模式 ${index + 1}`}
                    placeholder="如 #、PROJ- 或 PROJ-(\\d+)"
                    autocomplete="off"
                    spellcheck="false"
                    disabled={busy}
                    title={saving ? "正在保存…" : disabled ? BUSY_REASON : "输入前缀（如 # 或 PROJ-）或受限正则表达式"}
                    value={rule.pattern}
                    oninput={(event) => patchRule(rule.id, { pattern: (event.currentTarget as HTMLInputElement).value })}
                  />
                  {#if check.patternError}
                    <small class="autolink-field-error" role="alert" data-autolink-pattern-error>{check.patternError}</small>
                  {/if}
                </label>
                <label class="autolink-field">
                  <span>目标 URL 模板</span>
                  <input
                    type="text"
                    class="input sm"
                    class:invalid={Boolean(check.urlTemplateError)}
                    aria-label={`目标 URL 模板 ${index + 1}`}
                    placeholder="https://tracker.example.com/browse/PROJ-{1}"
                    autocomplete="off"
                    spellcheck="false"
                    disabled={busy}
                    title={saving ? "正在保存…" : disabled ? BUSY_REASON : "输入 http:// 或 https:// URL 模板"}
                    value={rule.urlTemplate}
                    oninput={(event) => patchRule(rule.id, { urlTemplate: (event.currentTarget as HTMLInputElement).value })}
                  />
                  {#if check.urlTemplateError}
                    <small class="autolink-field-error" role="alert" data-autolink-url-error>{check.urlTemplateError}</small>
                  {/if}
                </label>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      <div class="autolink-preview" data-autolink-preview>
        <div class="autolink-block-head">
          <strong>实时示例预览</strong>
          <small>支持占位符 <code>{"{num}"}</code> / <code>{"{id}"}</code> / <code>{"{0}"}</code> / <code>{"{1}"}</code></small>
        </div>
        <input
          type="text"
          class="input sm"
          aria-label="示例提交说明"
          placeholder="输入示例提交说明以预览匹配结果"
          autocomplete="off"
          spellcheck="false"
          value={sampleText}
          oninput={(event) => {
            sampleText = (event.currentTarget as HTMLInputElement).value;
            sampleCustomized = true;
          }}
        />
        <div class="autolink-preview-output" data-autolink-preview-output>
          {#if !sampleText}
            <span class="autolink-preview-empty">输入示例文本查看匹配效果</span>
          {:else}
            {#each previewSegments as seg, segIdx (segIdx)}
              {#if seg.kind === "link"}
                <span class="autolink-preview-hit" data-autolink-preview-link title={seg.url}>{seg.text}</span>
              {:else}
                <span>{seg.text}</span>
              {/if}
            {/each}
          {/if}
        </div>
        {#if previewLinks.length > 0}
          <ul class="autolink-preview-urls" data-autolink-preview-urls>
            {#each previewLinks as link, idx (`${link.ruleId}:${idx}`)}
              <li>
                <code>{link.text}</code>
                <Icon name="arrow-right" size={11} />
                <span class="autolink-preview-url" title={link.url}>{link.url}</span>
              </li>
            {/each}
          </ul>
        {:else if sampleText}
          <p class="autolink-preview-empty">当前示例没有匹配到已启用的有效规则。</p>
        {/if}
      </div>

      {#if message}
        <div
          class={`callout ${message.tone === "error" ? "error" : "info"}`}
          role={message.tone === "error" ? "alert" : "status"}
          data-autolink-message
        >
          <Icon name={message.tone === "error" ? "alert-circle" : "check-circle"} size={14} />
          <span>{message.text}</span>
        </div>
      {/if}

      <div class="autolink-actions">
        <span class="autolink-storage-note">仅保存到本机应用状态，不改写仓库配置或工作区文件。</span>
        <span class="spacer"></span>
        {#if dirty}
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-autolink-revert
            disabled={saving}
            title={saving ? "正在保存…" : "放弃未保存的规则改动"}
            onclick={revertRules}
          >还原</button>
        {/if}
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-autolink-save
          disabled={busy || !dirty || hasErrors || tooManyRules}
          title={saving
            ? "正在保存…"
            : disabled
              ? BUSY_REASON
              : hasErrors || tooManyRules
                ? "请先修正规则中的错误"
                : !dirty
                  ? "没有未保存的修改"
                  : "保存当前仓库的自动链接规则"}
          onclick={() => void saveRules()}
        >
          <Icon name="check" size={12} />{saving ? "保存中…" : "保存规则"}
        </button>
      </div>
    </div>
  {/if}
</div>

<style>
  .autolink-settings {
    display: flex;
    flex-direction: column;
    gap: var(--space-10);
  }

  .autolink-presets,
  .autolink-rules-card {
    display: flex;
    flex-direction: column;
    gap: var(--space-10);
    padding: var(--space-12);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface-2);
  }

  .autolink-block-head {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex-wrap: wrap;
  }

  .autolink-block-head strong {
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
    color: var(--fg);
  }

  .autolink-block-head small {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }

  .autolink-count {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    font-variant-numeric: tabular-nums;
  }

  .autolink-preset-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }

  .autolink-preset-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-10);
    padding: var(--space-8) var(--space-10);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .autolink-preset-info {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }

  .autolink-preset-label {
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    color: var(--fg);
  }

  .autolink-preset-detail {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .autolink-empty-rules {
    padding: var(--space-10);
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
  }

  .autolink-empty-rules p {
    margin: 0;
    line-height: var(--leading-normal);
  }

  .autolink-rule-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }

  .autolink-rule-item {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    padding: var(--space-10);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .autolink-rule-item.invalid {
    border-color: var(--danger);
  }

  .autolink-rule-head {
    display: flex;
    align-items: center;
    gap: var(--space-8);
  }

  .autolink-rule-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--fg);
    cursor: pointer;
  }

  .autolink-mode-chip {
    font-size: var(--text-xs);
  }

  .autolink-rule-fields {
    display: grid;
    grid-template-columns: minmax(140px, 1fr) minmax(220px, 2fr);
    gap: var(--space-8);
  }

  .autolink-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-width: 0;
  }

  .autolink-field > span {
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }

  .autolink-field input {
    width: 100%;
    min-width: 0;
  }

  .autolink-field input.invalid {
    border-color: var(--danger);
  }

  .autolink-field-error {
    color: var(--danger-text);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }

  .autolink-preview {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    padding-top: var(--space-8);
    border-top: 1px solid var(--border);
  }

  .autolink-preview-output {
    padding: var(--space-8) var(--space-10);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    font-size: var(--text-sm);
    line-height: var(--leading-normal);
    word-break: break-word;
  }

  .autolink-preview-hit {
    color: var(--accent-text);
    text-decoration: underline;
    text-underline-offset: 2px;
    font-weight: var(--weight-medium);
  }

  .autolink-preview-urls {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }

  .autolink-preview-urls li {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
  }

  .autolink-preview-url {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--accent-text);
  }

  .autolink-preview-empty {
    margin: 0;
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }

  .autolink-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
    padding-top: var(--space-6);
    border-top: 1px solid var(--border);
  }

  .autolink-storage-note {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }

  @container modal-body (max-width: 720px) {
    .autolink-rule-fields {
      grid-template-columns: minmax(0, 1fr);
    }
    .autolink-preset-row {
      flex-wrap: wrap;
    }
  }
</style>
