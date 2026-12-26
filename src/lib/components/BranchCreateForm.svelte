<script module lang="ts">
  import type { BranchInfo, BranchRecord, WorktreeCreateMode } from "../types";

  export interface BranchCreateSeed {
    repo: string;
    name: string;
    base: string;
    label: string;
    worktree: boolean;
  }

  export interface BranchCreateRequest {
    repo: string;
    name: string;
    start: string;
    shown: string;
    checkout: boolean;
    worktree: { mode: WorktreeCreateMode; parent: string; directory: string } | null;
  }

  const MODES: { id: WorktreeCreateMode; label: string; title: string }[] = [
    { id: "new-branch", label: "新建分支", title: "在新目录里新建分支并检出" },
    { id: "existing-branch", label: "检出已有分支", title: "在新目录里检出已有本地分支" },
    { id: "detach", label: "游离提交", title: "检出指定分支或提交，不创建新分支（--detach）" },
  ];
</script>

<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { pickDirectory } from "../api";
  import { branchNameIssue } from "../branches";
  import { normalizeError } from "../errors";
  import { parseRemoteRepositoryKey } from "../remote-worktree";
  import { BUSY_REASON } from "../ui";
  import {
    joinPath,
    rememberedWorktreeParent,
    repoParentOf,
    sameDirectory,
    splitWorktreeDir,
    worktreeDirIssue,
    worktreeFolderName,
  } from "../worktree-path";
  import BranchPicker, { type BranchPickerExtra } from "./BranchPicker.svelte";
  import Icon from "./Icon.svelte";

  interface Props {
    seed: BranchCreateSeed;
    current: BranchInfo;
    branches: BranchRecord[];
    defaultBranch: string | null;
    mainBranches: string[];
    branchGroups?: boolean;
    writing: boolean;
    blockedReason: string | null;
    onCancel: () => void;
    onCreate: (request: BranchCreateRequest) => void;
  }

  let { seed, current, branches, defaultBranch, mainBranches, branchGroups, writing, blockedReason, onCancel, onCreate }: Props = $props();
  let nameInput = $state<HTMLInputElement | null>(null);
  let worktreeDirInput = $state<HTMLInputElement | null>(null);
  let name = $state(untrack(() => seed.name));
  let checkout = $state(true);
  let inWorktree = $state(untrack(() => seed.worktree));
  let worktreeMode = $state<WorktreeCreateMode>("new-branch");
  let mode = $derived(inWorktree ? worktreeMode : "new-branch");
  // 每种模式各记自己的起点。关闭新工作区时，游离提交和已有分支都不能代替新分支的起点。
  let bases = $state<Partial<Record<WorktreeCreateMode, string>>>({ "new-branch": untrack(() => seed.base) });
  let base = $derived(bases[mode] ?? "");
  let existing = $derived(mode === "existing-branch");
  let detached = $derived(mode === "detach");
  let start = $derived(base || current.name || current.headOid || "HEAD");
  let fromTag = $derived(!existing && !!seed.label && seed.base === base);
  let extras = $derived<BranchPickerExtra[]>(existing ? [] : [
    { value: "", label: `当前${current.name ? "分支" : "提交"}（${current.name ?? "游离 HEAD"}）`, icon: "branch" },
    ...(seed.base && seed.label ? [{ value: seed.base, label: seed.label, icon: "tag" as const }] : []),
  ]);
  let candidates = $derived(branches.filter((item) => existing ? !item.remote : !item.current));
  let nameIssue = $derived(mode === "new-branch" && name.trim() ? branchNameIssue(name.trim(), branches) : null);
  let baseIssue = $derived.by(() => {
    if (existing) {
      if (!base) return "没有空闲的本地分支，可以新建分支或使用游离提交。";
      const item = candidates.find((candidate) => candidate.name === base);
      if (!item) return "找不到该本地分支，请重新选择。";
      if (item.current) return `分支 ${base} 正在当前工作区中检出，无法重复检出`;
      if (item.worktree) return `分支 ${base} 已被其他工作区占用：${item.worktree}`;
    }
    if (detached && /^-|[\s\u0000-\u001f\u007f-\u009f]/u.test(start)) return "请选择分支或输入有效的提交标识。";
    if (!base && current.unborn && !current.headOid) return "当前分支还没有提交，请先选择其他起点。";
    return null;
  });

  let remote = $derived(parseRemoteRepositoryKey(seed.repo));
  let repoLocation = $derived(remote?.path ?? seed.repo);
  let siblingParent = $derived(repoParentOf(repoLocation));
  let parent = $state(untrack(() => rememberedWorktreeParent(seed.repo) ?? siblingParent));
  let customDir = $state<string | null>(null);
  let folderSeed = $derived(mode === "new-branch" ? name : fromTag ? seed.label.replace(/^标签\s*/, "") : base || "detached");
  let defaultFolder = $derived(worktreeFolderName(repoLocation, folderSeed));
  let worktreeDir = $derived(customDir ?? joinPath(parent, defaultFolder));
  let target = $derived(splitWorktreeDir(worktreeDir));
  let dirIssue = $derived(inWorktree ? worktreeDirIssue(worktreeDir, repoLocation) : null);
  let customized = $derived(customDir !== null || !sameDirectory(parent, siblingParent));
  let picking = $state(false);
  let pickerError = $state("");
  let disposed = false;
  let composing = $state(false);
  onDestroy(() => { disposed = true; });

  let disabledReason = $derived(blockedReason ?? (picking ? "正在选择工作区目录" : null));
  let submitReason = $derived(disabledReason
    ?? (composing ? "请先完成输入" : null)
    ?? (mode === "new-branch" && !name.trim() ? "先填写分支名称" : nameIssue)
    ?? baseIssue
    ?? dirIssue);
  let label = $derived(inWorktree ? "创建并打开工作区" : checkout ? "创建并切换" : "创建分支");

  /** 弹窗底部固定的提交按钮与表单提交共用同一组条件。 */
  export function submitAction() {
    return { label, reason: submitReason };
  }

  export function focusName() {
    nameInput?.focus();
  }

  function chooseMode(next: WorktreeCreateMode) {
    if (disabledReason) return;
    if (bases[next] === undefined) {
      const source = bases["new-branch"] ?? "";
      if (next === "existing-branch") {
        const local = !(seed.label && seed.base === source) && branches.find((item) => !item.remote && item.name === source);
        const free = branches.find((item) => !item.remote && !item.current && !item.worktree);
        bases[next] = (local || free)?.name ?? "";
      } else {
        bases[next] = source;
      }
    }
    worktreeMode = next;
  }

  function modeKey(event: KeyboardEvent, index: number) {
    if (event.isComposing || event.keyCode === 229 || disabledReason) return;
    const next = event.key === "Home" ? 0
      : event.key === "End" ? MODES.length - 1
      : ["ArrowLeft", "ArrowUp"].includes(event.key) ? (index + MODES.length - 1) % MODES.length
      : ["ArrowRight", "ArrowDown"].includes(event.key) ? (index + 1) % MODES.length : null;
    if (next === null) return;
    event.preventDefault();
    const group = (event.currentTarget as HTMLElement).parentElement;
    chooseMode(MODES[next].id);
    group?.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
  }

  async function chooseParent() {
    if (picking || writing || remote) return;
    picking = true;
    pickerError = "";
    try {
      const picked = await pickDirectory("选择新工作区所在的目录", target?.parent ?? parent);
      if (disposed || !picked) return;
      if (customDir !== null) customDir = joinPath(picked, target?.directory || defaultFolder);
      else parent = picked;
      await tick();
      worktreeDirInput?.focus();
    } catch (error) {
      if (!disposed) pickerError = `没有打开文件夹选择器：${normalizeError(error).message}`;
    } finally {
      picking = false;
    }
  }

  function resetDirectory() {
    pickerError = "";
    parent = siblingParent;
    customDir = null;
    worktreeDirInput?.focus();
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (disposed || submitReason || (inWorktree && !target)) return;
    (nameInput ?? worktreeDirInput)?.focus();
    onCreate({
      repo: seed.repo,
      name: mode === "new-branch" ? name.trim() : "",
      start,
      shown: fromTag ? seed.label : start,
      checkout: !inWorktree && checkout,
      worktree: inWorktree && target ? { mode, ...target } : null,
    });
  }

  export function formKey(event: KeyboardEvent) {
    if (event.isComposing || composing || event.keyCode === 229 || event.defaultPrevented || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (!writing && !picking && !event.repeat) onCancel();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<form
  id="branch-create-form"
  class="branch-create"
  data-branch-create
  onsubmit={submit}
  onkeydown={formKey}
  oncompositionstart={() => (composing = true)}
  oncompositionend={() => (composing = false)}
>
  <div class="branch-destination">
    <label class="switch" title="在新目录里检出，当前工作区和未提交改动都不变">
      <input type="checkbox" bind:checked={inWorktree} title={disabledReason ?? undefined} disabled={!!disabledReason} />
      <span>放到新工作区</span>
    </label>
    {#if inWorktree}
      <div class="segmented" role="radiogroup" aria-label="工作区创建模式">
        {#each MODES as choice, index (choice.id)}
          <button
            type="button"
            role="radio"
            aria-checked={mode === choice.id}
            tabindex={mode === choice.id ? 0 : -1}
            data-worktree-mode={choice.id}
            title={disabledReason ?? choice.title}
            disabled={!!disabledReason}
            onclick={() => chooseMode(choice.id)}
            onkeydown={(event) => modeKey(event, index)}
          >{choice.label}</button>
        {/each}
      </div>
    {:else}
      <label class="switch">
        <input type="checkbox" bind:checked={checkout} title={disabledReason ?? undefined} disabled={!!disabledReason} />
        <span>创建后切换过去</span>
      </label>
    {/if}
  </div>

  <div class="branch-fields">
    {#if mode === "new-branch"}
      <div class="branch-name-field">
        <label class="label" for="branch-name">新建分支</label>
        <input
          id="branch-name"
          class="input"
          data-autofocus
          readonly={writing}
          bind:this={nameInput}
          bind:value={name}
          placeholder="例如 feature/login"
          autocomplete="off"
          spellcheck="false"
          aria-invalid={nameIssue && !composing ? "true" : undefined}
          aria-describedby={nameIssue && !composing ? "branch-name-error" : undefined}
        />
      </div>
    {/if}
    <div class="branch-base">
      <span class="label">{existing ? "已有分支" : detached ? "目标分支或提交" : "起点"}</span>
      <BranchPicker
        label={existing ? "要检出的已有本地分支" : detached ? "游离提交的目标" : "新分支的起点"}
        size="md"
        branches={candidates}
        value={base}
        current={null}
        {defaultBranch}
        {mainBranches}
        {extras}
        disabled={!!disabledReason}
        disabledReason={disabledReason ?? BUSY_REASON}
        allowCustom={detached}
        showWorktree={existing}
        searchPlaceholder={detached ? "搜索分支或输入提交哈希" : existing ? "搜索已有本地分支" : undefined}
        customNote={detached ? "解析为提交后以游离状态检出" : undefined}
        {branchGroups}
        onChange={(value) => (bases[mode] = value)}
      />
    </div>
  </div>
  {#if nameIssue && !composing}
    <p class="branch-error" id="branch-name-error" role="status"><Icon name="alert-circle" size={13} />{nameIssue}</p>
  {/if}
  {#if baseIssue}
    <div class="callout warn" role="alert" data-worktree-occupied>
      <Icon name="alert" size={14} /><span>{baseIssue}</span>
    </div>
  {/if}

  {#if inWorktree}
    <div class="branch-worktree-dir" data-worktree-dir>
      <div class="branch-worktree-head">
        <label class="label" for="branch-worktree-dir">工作区位置</label>
        {#if remote}<span class="hint">SSH · 填写远端主机上的完整路径</span>{/if}
        {#if customized}
          <button
            type="button"
            class="btn btn-ghost btn-sm branch-worktree-reset"
            title={`放回仓库所在目录 ${siblingParent}，根据分支或提交自动命名`}
            disabled={writing || picking}
            onclick={resetDirectory}
          ><Icon name="undo" size={12} />放回仓库旁边</button>
        {/if}
      </div>
      <div class="branch-worktree-input">
        <input
          id="branch-worktree-dir"
          class="input code"
          readonly={writing || picking}
          bind:this={worktreeDirInput}
          value={worktreeDir}
          title={worktreeDir}
          aria-invalid={dirIssue ? "true" : undefined}
          aria-describedby="branch-worktree-preview"
          oninput={(event) => {
            pickerError = "";
            customDir = event.currentTarget.value;
          }}
          placeholder={remote ? "新工作区在远端主机上的完整路径" : "新工作区的完整路径"}
          autocomplete="off"
          spellcheck="false"
        />
        <button
          type="button"
          class="btn btn-secondary"
          title={remote ? "SSH 远端仓库请直接填写远端主机上的完整路径" : writing ? BUSY_REASON : "选一个已有目录，新工作区会建在它里面"}
          disabled={writing || picking || !!remote}
          aria-busy={picking ? "true" : undefined}
          onclick={chooseParent}
        >
          {#if picking}<span class="spinner"></span>{:else}<Icon name="folder-open" size={14} />{/if}选择目录…
        </button>
      </div>
      <p id="branch-worktree-preview" class="branch-worktree-preview" class:invalid={!!dirIssue} aria-live="polite">
        {#if dirIssue || !target}
          <Icon name="alert-circle" size={12} />{dirIssue ?? "需要一个完整路径"}
        {:else}
          <Icon name="folder-plus" size={12} />
          在 <code title={target.parent}>{target.parent}</code> 里新建 <code title={target.directory}>{target.directory}</code>
        {/if}
      </p>
      {#if pickerError}<p class="branch-error" role="alert">{pickerError}</p>{/if}
    </div>
  {/if}

  <p class="hint effect" aria-live="polite">
    {#if inWorktree}
      {existing ? "检出已有分支，不创建分支。" : detached ? "以游离 HEAD 打开，不创建分支。" : "在新工作区检出新分支。"}
      请使用尚不存在的文件夹。当前工作区和未提交改动保持原样。
    {:else if checkout}
      创建后切换到新分支。如果切换会覆盖未提交改动，当前工作区将保持原样。
    {:else}
      只创建本地分支，当前分支和工作区保持原样。
    {/if}
  </p>
</form>

<style>
  .branch-create {
    display: grid;
    gap: var(--space-12);
    grid-template-columns: minmax(0, 1fr);
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: var(--space-16);
  }
  .branch-create .label { color: var(--fg); }
  .branch-destination, .branch-fields {
    display: flex;
    align-items: center;
    gap: var(--space-12);
    flex-wrap: wrap;
  }
  .branch-destination {
    min-height: calc(var(--control-segmented) + 4px + var(--space-12) + 1px);
    justify-content: space-between;
    padding-bottom: var(--space-12);
    border-bottom: 1px solid var(--border);
  }
  .branch-destination button[aria-checked="true"] {
    background: var(--segmented-active-bg);
    color: var(--accent-text);
    box-shadow: var(--segmented-active-shadow);
  }
  .branch-fields > div { min-width: 0; flex: 1 1 250px; }
  .branch-fields .input, .branch-base :global(.branch-picker) { width: 100%; }
  .branch-worktree-dir { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-6); }
  .branch-worktree-head, .branch-worktree-input {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }
  .branch-worktree-head { min-height: var(--control-h-26); }
  .branch-worktree-head .label { margin: 0; }
  .branch-worktree-reset { margin-left: auto; color: var(--fg-muted); }
  .branch-worktree-input .input { flex: 1; min-width: 0; }
  .branch-worktree-input .btn { flex: none; }
  .input[aria-invalid="true"] { border-color: var(--danger); }
  .branch-worktree-preview, .branch-error {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    margin: 0;
    overflow-wrap: anywhere;
  }
  .branch-worktree-preview code {
    font-family: var(--mono);
    color: var(--fg);
    max-width: 42%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .branch-worktree-preview code:last-child { max-width: 65%; flex-shrink: 0; }
  .callout span { overflow-wrap: anywhere; }
  .branch-error, .invalid { color: var(--danger-text); }
  .effect { font-size: var(--text-sm); margin: 0; }
</style>
