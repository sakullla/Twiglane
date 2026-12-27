<script module lang="ts">
  import type { ExternalToolKind } from "../../types";

  export interface ExternalToolKindMeta {
    kind: ExternalToolKind;
    label: string;
    hint: string;
    placeholders: readonly string[];
  }

  /** 四个类别的说明与可插入占位符（与后端占位符白名单一致）。 */
  export const EXTERNAL_TOOL_KIND_META: readonly ExternalToolKindMeta[] = Object.freeze([
    { kind: "editor", label: "外部编辑器", hint: "从文件树、文件内容或差异区打开文件并定位行列", placeholders: ["{repo}", "{file}", "{line}", "{col}", "{col0}", "{dir}"] },
    { kind: "terminal", label: "外部终端", hint: "在所选目录（文件取所在目录，缺省为仓库根）启动本机终端", placeholders: ["{dir}", "{repo}"] },
    { kind: "diffTool", label: "外部对比工具", hint: "在外部对比工具中查看改动前后或两个版本的差异", placeholders: ["{local}", "{remote}", "{repo}"] },
    { kind: "mergeTool", label: "外部合并工具", hint: "使用外部三方合并工具处理冲突并回写工作区", placeholders: ["{local}", "{remote}", "{base}", "{merged}", "{repo}"] },
  ]);

  /** 需要额外说明的占位符（插入按钮的提示）。 */
  export const PLACEHOLDER_NOTES: Readonly<Record<string, string>> = Object.freeze({
    "{col}": "列号，从 1 起算",
    "{col0}": "列号，从 0 起算，用于 JetBrains --column",
  });

  /** 每行一个参数：去掉首尾空白，丢弃空行。 */
  export function parseArgsLines(text: string): string[] {
    return text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  /** 可执行文件路径比较：Windows 路径不区分大小写与分隔符。 */
  export function sameExecutable(left: string, right: string): boolean {
    const norm = (value: string) => value.trim().replace(/\\/g, "/").toLowerCase();
    return norm(left) === norm(right);
  }
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { api, pickFile } from "../../api";
  import { normalizeError } from "../../errors";
  import {
    globalDefaultId,
    mergeRepoDefaults,
    newToolId,
    normalizeExternalTools,
    presetDefaultArgs,
    presetDisplayName,
    repoDefaultId,
    resolveTool,
    retiredPresetNote,
    toolDisplayName,
    toolLabelWithVersion,
    withGlobalDefault,
    withRepoDefault,
    EXTERNAL_TOOL_KIND_LABELS,
    EXTERNAL_TOOL_KINDS,
  } from "../../external-tools";
  import type { ConfiguredExternalTool, DetectedExternalTool, ExternalToolsConfig } from "../../types";
  import { BUSY_REASON } from "../../ui";
  import Icon from "../Icon.svelte";
  import { tooltip } from "../../actions/tooltip";

  /**
   * 外部工具分区（R11–R13）：按类别列出已配置的多个工具（名称、版本、路径、参数），
   * 可设为默认、删除、恢复预设参数；探测结果一键加入（JetBrains 多版本显示版本与推荐标记），
   * chip 显示友好名；仓库默认在这里查看与清除（设置入口在仓库菜单「打开方式」）。
   * 修改先进草稿，统一保存；旧单槽位配置读入时按多工具结构显示，保存即写新结构。
   */
  interface Props {
    config: ExternalToolsConfig | null;
    /** 保存成功后的配置（外壳据此更新菜单文案与默认工具）。 */
    onSaved?: (config: ExternalToolsConfig) => void;
    /** 当前仓库是 SSH 远端：外部本机工具入口在那里不可用，这里只做提示。 */
    remote?: boolean;
    /** 当前仓库键：显示「本仓库默认」标记。 */
    repoKey?: string | null;
    disabled?: boolean;
    /** 草稿是否有未保存修改（外壳据此在离开设置时提示）。 */
    onDirtyChange?: (dirty: boolean) => void;
  }

  let { config, onSaved, remote = false, repoKey = null, disabled = false, onDirtyChange }: Props = $props();

  const supported = typeof api.setExternalTools === "function";
  const detectSupported = typeof api.detectExternalTools === "function";

  let saved = $state<ExternalToolsConfig>(normalizeExternalTools(untrack(() => config)));
  let draft = $state<ExternalToolsConfig>(normalizeExternalTools(untrack(() => config)));
  let argsText = $state<Record<string, string>>(argsTextOf(untrack(() => draft)));
  let dirty = $state(false);
  let saving = $state(false);

  export function savingChanges() {
    return saving;
  }
  let detecting = $state(false);
  let detected = $state<DetectedExternalTool[]>([]);
  let message = $state<{ tone: "error" | "info"; text: string } | null>(null);

  function argsTextOf(value: ExternalToolsConfig): Record<string, string> {
    const out: Record<string, string> = {};
    for (const tool of value.tools ?? []) out[tool.id] = tool.args.join("\n");
    return out;
  }

  /* 外部配置更新（例如仓库菜单里改了本仓库默认）：没有未保存修改时跟随。 */
  $effect(() => {
    const incoming = config;
    untrack(() => {
      if (!incoming || dirty) return;
      reset(normalizeExternalTools(incoming));
    });
  });

  $effect(() => {
    const value = dirty;
    untrack(() => onDirtyChange?.(value));
  });

  function reset(next: ExternalToolsConfig): void {
    saved = normalizeExternalTools(next);
    draft = normalizeExternalTools(next);
    argsText = argsTextOf(draft);
    dirty = false;
  }

  let tools = $derived(draft.tools ?? []);
  let busy = $derived(saving || disabled);
  let busyReason = $derived(saving ? "正在保存外部工具配置" : disabled ? BUSY_REASON : null);
  let emptyExecutables = $derived(tools.filter((tool) => !tool.executable.trim()).map((tool) => tool.id));
  let repoDefaultEntries = $derived(Object.entries(draft.repoDefaults ?? {}));

  function touch(next: ExternalToolsConfig): void {
    draft = next;
    dirty = true;
    message = null;
  }

  function patchTool(id: string, patch: Partial<ConfiguredExternalTool>): void {
    touch({ ...draft, tools: tools.map((tool) => (tool.id === id ? { ...tool, ...patch } : tool)) });
  }

  function setArgsText(id: string, text: string): void {
    argsText = { ...argsText, [id]: text };
    patchTool(id, { args: parseArgsLines(text) });
  }

  function appendPlaceholder(id: string, placeholder: string): void {
    const current = argsText[id] ?? "";
    setArgsText(id, current.trim().length === 0 ? placeholder : `${current.replace(/\s+$/, "")}\n${placeholder}`);
  }

  function addTool(tool: Omit<ConfiguredExternalTool, "id">, base: string): ConfiguredExternalTool {
    const added: ConfiguredExternalTool = { ...tool, id: newToolId(tools, base) };
    let next: ExternalToolsConfig = { ...draft, tools: [...tools, added] };
    if (!globalDefaultId(next, added.kind)) next = withGlobalDefault(next, added.kind, added.id);
    argsText = { ...argsText, [added.id]: added.args.join("\n") };
    touch(next);
    return added;
  }

  function addManual(kind: ExternalToolKind): void {
    addTool({ kind, presetId: null, name: "", executable: "", args: [], version: null }, kind);
  }

  function isDetectedAdded(item: DetectedExternalTool): boolean {
    return tools.some((tool) => tool.kind === item.kind && sameExecutable(tool.executable, item.executable));
  }

  function addDetected(item: DetectedExternalTool): void {
    if (isDetectedAdded(item)) return;
    const added = addTool(
      {
        kind: item.kind,
        presetId: item.presetId,
        name: item.name,
        executable: item.executable,
        args: [...item.defaultArgs],
        version: item.version ?? null,
      },
      item.presetId,
    );
    message = { tone: "info", text: `已加入 ${toolLabelWithVersion(added)}，保存后生效。` };
  }

  function removeTool(id: string): void {
    const removed = tools.find((tool) => tool.id === id);
    if (!removed) return;
    let next: ExternalToolsConfig = { ...draft, tools: tools.filter((tool) => tool.id !== id) };
    if (globalDefaultId(draft, removed.kind) === id) next = withGlobalDefault(next, removed.kind, null);
    for (const [key, defaults] of Object.entries(next.repoDefaults ?? {})) {
      if (defaults[removed.kind] === id) next = withRepoDefault(next, key, removed.kind, null);
    }
    const { [id]: _dropped, ...rest } = argsText;
    argsText = rest;
    touch(next);
  }

  function setDefault(tool: ConfiguredExternalTool): void {
    touch(withGlobalDefault(draft, tool.kind, tool.id));
  }

  function clearRepoDefaults(key: string): void {
    let next = draft;
    for (const kind of EXTERNAL_TOOL_KINDS) next = withRepoDefault(next, key, kind, null);
    touch(next);
  }

  function restorePresetArgs(tool: ConfiguredExternalTool): void {
    const args = presetDefaultArgs(tool.presetId, detected);
    if (!args) return;
    setArgsText(tool.id, args.join("\n"));
  }

  async function pickExecutable(tool: ConfiguredExternalTool): Promise<void> {
    const picked = await pickFile(`选择${EXTERNAL_TOOL_KIND_LABELS[tool.kind]}可执行文件`);
    if (picked) patchTool(tool.id, { executable: picked });
  }

  function revert(): void {
    reset(saved);
    message = null;
  }

  async function detect(): Promise<void> {
    if (detecting || !detectSupported) return;
    detecting = true;
    message = null;
    try {
      const found = await api.detectExternalTools();
      detected = Array.isArray(found) ? found : [];
      message = {
        tone: "info",
        text: detected.length > 0
          ? `探测到 ${detected.length} 个本机外部工具，可在各类别下一键加入。`
          : "未探测到常见外部工具，可点「手动添加」并选择可执行文件。",
      };
    } catch (error) {
      message = { tone: "error", text: normalizeError(error).message };
    } finally {
      detecting = false;
    }
  }

  async function save(): Promise<void> {
    if (saving || !supported || !dirty || emptyExecutables.length > 0) return;
    saving = true;
    message = null;
    const ids = new Set(tools.map((tool) => tool.id));
    const payload: ExternalToolsConfig = {
      ...draft,
      repoDefaults: mergeRepoDefaults(saved.repoDefaults, draft.repoDefaults, normalizeExternalTools(config).repoDefaults, ids),
      tools: tools.map((tool) => ({
        ...tool,
        name: tool.name.trim() || toolDisplayName({ ...tool, name: "" }),
        executable: tool.executable.trim(),
        args: parseArgsLines(argsText[tool.id] ?? tool.args.join("\n")),
        version: tool.version?.trim() || null,
      })),
    };
    try {
      const result = await api.setExternalTools(payload);
      reset(result ?? payload);
      onSaved?.(normalizeExternalTools(result ?? payload));
      message = { tone: "info", text: "外部工具配置已保存（仅适用于本地仓库）。" };
    } catch (error) {
      message = { tone: "error", text: normalizeError(error).message };
    } finally {
      saving = false;
    }
  }

  function repoName(key: string): string {
    const parts = key.replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts[parts.length - 1] || key;
  }

  function toolName(id: string | null | undefined): string {
    if (!id) return "";
    const tool = tools.find((item) => item.id === id);
    return tool ? toolLabelWithVersion(tool) : "（已删除的工具）";
  }
</script>

<div class="ext-tools" data-external-tools-panel>
  <div class="settings-group">
    <div class="settings-row">
      <span class="settings-label">
        自动探测本机常用工具
        <small>只读查找已安装的编辑器、终端与对比 / 合并工具（含 JetBrains 全家桶），不会运行任何程序；也可在各类别手动添加。</small>
      </span>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        data-external-tools-detect
        title={!detectSupported ? "当前环境不支持探测本机外部工具" : detecting ? "正在探测本机已安装工具" : "自动查找本机已安装的常用外部工具"}
        disabled={detecting || !detectSupported}
        onclick={() => void detect()}
      ><Icon name="search" size={12} />{detecting ? "探测中…" : "自动探测本机工具"}</button>
    </div>
    {#if remote}
      <p class="settings-inline-note error" role="status" data-external-tools-remote-note>
        <Icon name="alert" size={13} />外部本机工具仅支持本地仓库；当前为 SSH 远端仓库，相关入口已禁用。
      </p>
    {/if}
  </div>

  {#if message}
    <p
      class={`settings-inline-note ${message.tone}`}
      role={message.tone === "error" ? "alert" : "status"}
      data-external-tools-message={message.tone}
    >
      <Icon name={message.tone === "error" ? "alert-circle" : "check-circle"} size={13} />{message.text}
    </p>
  {/if}

  {#each EXTERNAL_TOOL_KIND_META as meta (meta.kind)}
    {@const kindTools = tools.filter((tool) => tool.kind === meta.kind)}
    {@const kindDetected = detected.filter((item) => item.kind === meta.kind)}
    {@const effective = resolveTool(draft, meta.kind, null)}
    {@const repoDefault = repoDefaultId(draft, meta.kind, repoKey)}
    <section class="settings-group ext-kind" data-external-tool-kind={meta.kind} aria-label={meta.label}>
      <div class="settings-row">
        <span class="settings-label">
          <span>{meta.label}{#if kindTools.length > 0}<span class="ext-count">{kindTools.length}</span>{/if}</span>
          <small>{meta.hint}</small>
        </span>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-external-tool-add={meta.kind}
          title={busyReason ?? `手动添加一个${meta.label}`}
          disabled={busy}
          onclick={() => addManual(meta.kind)}
        ><Icon name="plus" size={12} />手动添加</button>
      </div>

      {#if kindTools.length === 0}
        <p class="ext-empty hint" data-external-tool-empty={meta.kind}>未配置{meta.label}：相关入口会置灰。可自动探测后加入，或手动添加。</p>
      {/if}

      {#each kindTools as tool (tool.id)}
        {@const friendly = presetDisplayName(tool.presetId)}
        {@const retired = retiredPresetNote(tool.presetId)}
        {@const presetArgs = presetDefaultArgs(tool.presetId, detected)}
        {@const isDefault = effective?.id === tool.id}
        {@const missingExe = emptyExecutables.includes(tool.id)}
        <div class="settings-row stacked ext-tool" data-external-tool-id={tool.id}>
          <div class="ext-tool-head">
            <input
              class="input ext-tool-name"
              type="text"
              autocomplete="off"
              spellcheck="false"
              aria-label={`${meta.label}名称`}
              placeholder={friendly ?? "显示名称（菜单里显示为「在 … 中打开」）"}
              title={busyReason ?? "菜单里显示的工具名称"}
              disabled={busy}
              value={tool.name}
              oninput={(event) => patchTool(tool.id, { name: (event.currentTarget as HTMLInputElement).value })}
            />
            <span class="ext-chips">
              {#if friendly && friendly !== tool.name.trim()}<span title={`预设：${tool.presetId}`}>{friendly}</span>{/if}
              {#if tool.version}<span data-external-tool-version>{tool.version}</span>{/if}
              {#if repoDefault === tool.id}<span class="ext-default" title={repoKey}>本仓库默认</span>{/if}
            </span>
            <span class="spacer"></span>
            {#if isDefault}
              <span class="ext-default" data-external-tool-default>默认</span>
            {:else}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-external-tool-set-default={tool.id}
                title={busyReason ?? `把 ${toolDisplayName(tool)} 设为${meta.label}的全局默认`}
                disabled={busy}
                onclick={() => setDefault(tool)}
              >设为默认</button>
            {/if}
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              data-external-tool-restore={tool.id}
              aria-disabled={busy || !presetArgs ? "true" : undefined}
              use:tooltip={busyReason ?? (!tool.presetId ? "手动添加的工具没有预设参数" : !presetArgs ? "先自动探测本机工具，以取得该预设在本平台的参数" : "把启动参数恢复为预设值")}
              onclick={() => {
                if (!busy && presetArgs) restorePresetArgs(tool);
              }}
            >恢复预设参数</button>
            <button
              type="button"
              class="icon-btn sm"
              data-external-tool-remove={tool.id}
              aria-label={`删除 ${toolDisplayName(tool)}`}
              title={busyReason ?? `删除 ${toolDisplayName(tool)}`}
              disabled={busy}
              onclick={() => removeTool(tool.id)}
            ><Icon name="trash" size={14} /></button>
          </div>

          {#if retired}
            <p class="settings-inline-note error" role="note" data-external-tool-retired={tool.presetId}><Icon name="alert" size={13} />{retired}</p>
          {/if}

          <div class="ext-tool-controls">
            <input
              class="input ext-tool-exe"
              class:invalid={missingExe}
              type="text"
              autocomplete="off"
              spellcheck="false"
              aria-label={`${meta.label}可执行文件路径`}
              aria-invalid={missingExe ? "true" : undefined}
              placeholder="程序完整路径（请直接选择可执行程序，不要选 .bat / .cmd 脚本）"
              title={busyReason ?? `${meta.label}可执行文件绝对路径`}
              disabled={busy}
              value={tool.executable}
              oninput={(event) => patchTool(tool.id, { executable: (event.currentTarget as HTMLInputElement).value })}
            />
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              title={busyReason ?? `选择${meta.label}可执行文件`}
              disabled={busy}
              onclick={() => void pickExecutable(tool)}
            >选择…</button>
          </div>
          {#if missingExe}<p class="ext-field-error" role="alert">请填写或选择可执行文件，否则无法保存。</p>{/if}

          <div class="ext-tool-args">
            <label class="ext-tool-args-label" for={`ext-tool-args-${tool.id}`}>启动参数（每行一个参数）</label>
            <textarea
              id={`ext-tool-args-${tool.id}`}
              class="textarea sm code ext-tool-textarea"
              rows="2"
              spellcheck="false"
              aria-label={`${toolDisplayName(tool)} 启动参数`}
              placeholder={meta.placeholders.join("\n")}
              title={busyReason ?? "每行填写一个独立参数，可使用下方占位符"}
              disabled={busy}
              value={argsText[tool.id] ?? tool.args.join("\n")}
              oninput={(event) => setArgsText(tool.id, (event.currentTarget as HTMLTextAreaElement).value)}
            ></textarea>
            <div class="ext-placeholders" role="group" aria-label={`${meta.label}可用占位符`}>
              <small>插入占位符：</small>
              {#each meta.placeholders as ph (ph)}
                <button
                  type="button"
                  class="btn btn-ghost btn-sm ext-ph-btn"
                  title={busyReason ?? (PLACEHOLDER_NOTES[ph] ? `插入变量 ${ph}（${PLACEHOLDER_NOTES[ph]}）` : `插入变量 ${ph}`)}
                  disabled={busy}
                  onclick={() => appendPlaceholder(tool.id, ph)}
                ><code>{ph}</code></button>
              {/each}
            </div>
          </div>
        </div>
      {/each}

      {#if kindDetected.length > 0}
        <div class="ext-detected" role="group" aria-label={`探测到的${meta.label}`} data-external-tool-detected={meta.kind}>
          <small class="ext-detected-title">已探测：</small>
          <ul>
            {#each kindDetected as item (`${item.presetId}:${item.executable}`)}
              {@const added = isDetectedAdded(item)}
              <li data-detected-tool={item.presetId}>
                <span class="ext-detected-name">
                  <strong>{item.name}</strong>
                  {#if item.version && !item.name.includes(item.version)}<span class="ext-count">{item.version}</span>{/if}
                  {#if item.recommended}<span class="ext-count" data-detected-recommended>推荐</span>{/if}
                </span>
                <span class="ext-detected-path truncate" title={item.executable}>{item.executable}</span>
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-apply-detected={`${item.kind}:${item.presetId}`}
                  aria-disabled={busy || added ? "true" : undefined}
                  use:tooltip={added ? "已在列表中" : busyReason ?? `加入 ${item.name}（${item.executable}）`}
                  onclick={() => {
                    if (!busy && !added) addDetected(item);
                  }}
                >{added ? "已加入" : "加入"}</button>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    </section>
  {/each}

  {#if repoDefaultEntries.length > 0}
    <section class="settings-group" aria-label="仓库默认" data-external-tools-repo-defaults>
      <div class="settings-row">
        <span class="settings-label">
          仓库默认
          <small>在仓库菜单「打开方式 → 设为本仓库默认」中设置，优先于全局默认。</small>
        </span>
      </div>
      {#each repoDefaultEntries as [key, defaults] (key)}
        <div class="settings-row ext-repo-default" data-repo-default={key}>
          <span class="settings-label">
            <span title={key}>{repoName(key)}{#if key === repoKey}<span class="ext-count">当前仓库</span>{/if}</span>
            <small>
              {EXTERNAL_TOOL_KINDS.filter((kind) => defaults[kind]).map((kind) => `${EXTERNAL_TOOL_KIND_LABELS[kind]}：${toolName(defaults[kind])}`).join("；")}
            </small>
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            title={busyReason ?? `清除 ${repoName(key)} 的仓库默认，改为跟随全局默认`}
            disabled={busy}
            onclick={() => clearRepoDefaults(key)}
          >清除</button>
        </div>
      {/each}
    </section>
  {/if}

  <div class="settings-actions end ext-foot">
    <button
      type="button"
      class="btn btn-ghost btn-sm"
      title={saving ? BUSY_REASON : !dirty ? "没有未保存的修改" : "还原为已保存的外部工具配置"}
      disabled={saving || !dirty}
      onclick={revert}
    >还原修改</button>
    <button
      type="button"
      class="btn btn-primary btn-sm"
      data-external-tools-save
      aria-disabled={saving || !dirty || !supported || emptyExecutables.length > 0 ? "true" : undefined}
      use:tooltip={!supported
        ? "当前环境不支持保存外部工具配置"
        : saving
          ? BUSY_REASON
          : !dirty
            ? "没有未保存的修改"
            : emptyExecutables.length > 0
              ? "有工具还没有填写可执行文件"
              : "保存外部工具配置"}
      onclick={() => void save()}
    >{saving ? "保存中…" : "保存外部工具配置"}</button>
  </div>
</div>

<style>
  .ext-tools { display: flex; flex-direction: column; gap: var(--space-24); }
  .ext-count { margin-left: var(--space-6); color: var(--fg-muted); font-size: var(--text-xs); font-weight: var(--weight-normal); font-variant-numeric: tabular-nums; }
  .ext-empty { margin: 0; font-size: var(--text-sm); color: var(--fg-muted); }
  .ext-tool-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-6); width: 100%; min-width: 0; }
  .ext-tool-name { flex: 0 1 220px; min-width: 120px; }
  .ext-chips { display: inline-flex; align-items: center; flex-wrap: wrap; gap: var(--space-8); min-width: 0; color: var(--fg-muted); font-size: var(--text-xs); }
  .ext-default { color: var(--accent-text); font-size: var(--text-xs); font-weight: var(--weight-medium); }
  .ext-tool-controls { display: flex; align-items: center; gap: var(--space-6); width: 100%; flex-wrap: wrap; }
  .ext-tool-exe { flex: 1 1 200px; min-width: 0; }
  .ext-tool-exe.invalid { border-color: var(--danger); }
  .ext-field-error { margin: 0; color: var(--danger-text); font-size: var(--text-xs); }
  .ext-tool-args { display: flex; flex-direction: column; gap: var(--space-4); width: 100%; }
  .ext-tool-args-label { font-size: var(--text-xs); color: var(--fg-muted); }
  .ext-tool-textarea { width: 100%; min-height: 60px; font-family: var(--mono); font-size: var(--text-xs); line-height: var(--leading-normal); resize: vertical; }
  .ext-placeholders { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-4); font-size: var(--text-xs); color: var(--fg-muted); }
  .ext-ph-btn { padding: 0 var(--space-6); }
  .ext-ph-btn code { font-family: var(--mono); font-size: var(--text-xs); }
  .ext-detected { display: flex; flex-direction: column; gap: var(--space-4); }
  .ext-detected-title { color: var(--fg-muted); font-size: var(--text-xs); }
  .ext-detected ul { display: flex; flex-direction: column; gap: var(--space-4); margin: 0; padding: 0; list-style: none; }
  .ext-detected li { display: flex; align-items: center; gap: var(--space-8); min-width: 0; }
  .ext-detected-name { display: inline-flex; align-items: center; gap: var(--space-4); flex: none; font-size: var(--text-sm); }
  .ext-detected-path { flex: 1; min-width: 0; color: var(--fg-muted); font-family: var(--mono); font-size: var(--text-xs); }
  .ext-foot { padding: var(--space-4) 0; }
  @container modal-body (max-width: 640px) {
    .ext-detected li { flex-wrap: wrap; }
    .ext-detected-path { flex-basis: 100%; order: 3; }
  }
</style>
