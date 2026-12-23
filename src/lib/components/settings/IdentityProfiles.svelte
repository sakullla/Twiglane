<script lang="ts">
  import { untrack } from "svelte";
  import * as apiModule from "../../api";
  import { normalizeError } from "../../errors";
  import {
    identityConfigEntries,
    identityDisplay,
    identityRuleLabel,
    leftoverLocalSigning,
    newIdentityProfileId,
    signingKeyFailureWarning,
    validateIdentityDraft,
    type IdentityDraftErrors,
  } from "../../identity";
  import { isRemoteRepositoryKey } from "../../remote-worktree";
  import { toasts } from "../../toasts.svelte";
  import type { IdentityApplyFailure, IdentityApplyResult, IdentityProfile, IdentityProfilesState, IdentityRuleKind } from "../../types";
  import { BUSY_REASON } from "../../ui";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import EmptyState from "../EmptyState.svelte";
  import Icon from "../Icon.svelte";
  import SelectMenu from "../SelectMenu.svelte";

  const { api } = apiModule;

  /**
   * 身份档案（R9）：在应用内保存多套提交身份（名字、邮箱与可选的签名设置）及匹配规则，
   * 可一键写入当前仓库的 local 配置。只保存密钥 ID 或公钥路径，不保存私钥内容（后端再校验一次）。
   * 应用时逐项写入，部分失败不回滚，结果里分别列出已写入与失败项。
   * SSH 远端仓库写入的是远端主机上该仓库的 local 配置，按钮、提示与结果都会注明。
   */
  interface Props {
    repoPath?: string | null;
    repoGeneration?: number | null;
    onRepoGeneration?: (generation: number) => void;
    nextId?: () => number;
    disabled?: boolean;
    /** 应用档案后回传结果（含最新配置快照），外壳可据此刷新标题栏身份。 */
    onApplied?: (result: IdentityApplyResult) => void;
    /** 档案或「不再提示」列表保存后回传。 */
    onChange?: (next: IdentityProfilesState) => void;
  }

  let {
    repoPath = null,
    repoGeneration = null,
    onRepoGeneration,
    nextId,
    disabled = false,
    onApplied,
    onChange,
  }: Props = $props();

  let localRequestSeq = 1;
  function allocRequestId(): number {
    return nextId ? nextId() : localRequestSeq++;
  }

  const RULE_KIND_OPTIONS = [
    { value: "remoteHost", label: "远程主机", detail: "远程 URL 的主机名，例如 github.com" },
    { value: "pathPrefix", label: "路径前缀", detail: "仓库所在目录，例如 D:/work" },
  ];
  const SIGNING_FORMAT_OPTIONS = [
    { value: "", label: "不设置" },
    { value: "openpgp", label: "GPG（openpgp）" },
    { value: "ssh", label: "SSH 密钥（ssh）" },
    { value: "x509", label: "S/MIME（x509）" },
  ];
  const SIGN_COMMITS_OPTIONS = [
    { value: "", label: "不设置" },
    { value: "true", label: "开启（默认签名）" },
    { value: "false", label: "关闭（默认不签名）" },
  ];

  let supported = typeof api.identityProfilesGet === "function";
  let profilesState = $state<IdentityProfilesState | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let editing = $state<{ draft: IdentityProfile; isNew: boolean } | null>(null);
  let editErrors = $state<IdentityDraftErrors>({});
  let saving = $state(false);
  let saveError = $state<string | null>(null);
  let deleteTarget = $state<IdentityProfile | null>(null);
  let deleteError = $state<string | null>(null);
  let applyingId = $state<string | null>(null);
  let applyOutcome = $state<{
    label: string;
    remote: boolean;
    /** 应用（及可选清除）后仍留在 local 配置里、档案没声明的签名项。 */
    leftovers: [string, string][];
    /** 按用户选择已清除的签名项。 */
    cleared: string[];
    clearFailed: IdentityApplyFailure[];
    /** user.signingkey 写入失败时的提醒。 */
    signingWarning: string | null;
    result: IdentityApplyResult;
  } | null>(null);
  /** 应用前确认：仓库已有档案未声明的 local 签名设置。 */
  let applyConfirm = $state<{ profile: IdentityProfile; path: string; leftovers: [string, string][]; clear: boolean } | null>(null);

  let isRemote = $derived(isRemoteRepositoryKey(repoPath));
  /** 应用目标的称呼：本机仓库为「当前仓库」，SSH 远端仓库注明写在远端。 */
  function targetLabel(remote: boolean): string {
    return remote ? "SSH 远端仓库" : "当前仓库";
  }
  const REMOTE_APPLY_NOTE = "当前为 SSH 远端仓库：身份会写入远端主机上这个仓库的 local 配置（远端 .git/config），不写入本机。";
  let applyError = $state<string | null>(null);

  let profiles = $derived(profilesState?.profiles ?? []);
  let dismissedCount = $derived(profilesState?.promptDismissed.length ?? 0);

  async function load(): Promise<void> {
    if (!supported) return;
    loading = true;
    loadError = null;
    try {
      profilesState = await api.identityProfilesGet();
    } catch (error) {
      loadError = normalizeError(error).message;
    } finally {
      loading = false;
    }
  }

  untrack(() => void load());

  async function persist(next: IdentityProfilesState): Promise<IdentityProfilesState> {
    const saved = await api.identityProfilesSet(next);
    profilesState = saved;
    onChange?.(saved);
    return saved;
  }

  function startNew(): void {
    editing = {
      isNew: true,
      draft: { id: newIdentityProfileId(profiles), label: "", userName: "", userEmail: "", signingFormat: null, signingKey: null, signCommits: null, rules: [] },
    };
    editErrors = {};
    saveError = null;
  }

  function startEdit(profile: IdentityProfile): void {
    editing = { isNew: false, draft: { ...profile, rules: profile.rules.map((rule) => ({ ...rule })) } };
    editErrors = {};
    saveError = null;
  }

  function cancelEdit(): void {
    editing = null;
    editErrors = {};
    saveError = null;
  }

  function patch(fields: Partial<IdentityProfile>): void {
    if (!editing) return;
    editing = { ...editing, draft: { ...editing.draft, ...fields } };
  }

  function patchRule(index: number, fields: { kind?: IdentityRuleKind; pattern?: string }): void {
    if (!editing) return;
    const rules = editing.draft.rules.map((rule, at) => (at === index ? { ...rule, ...fields } : rule));
    patch({ rules });
  }

  function addRule(kind: IdentityRuleKind): void {
    if (!editing) return;
    patch({ rules: [...editing.draft.rules, { kind, pattern: "" }] });
  }

  function removeRule(index: number): void {
    if (!editing) return;
    patch({ rules: editing.draft.rules.filter((_, at) => at !== index) });
    editErrors = {};
  }

  function cleanDraft(draft: IdentityProfile): IdentityProfile {
    return {
      ...draft,
      label: draft.label.trim(),
      userName: draft.userName.trim(),
      userEmail: draft.userEmail.trim(),
      signingFormat: draft.signingFormat?.trim() || null,
      signingKey: draft.signingKey?.trim() || null,
      signCommits: draft.signCommits ?? null,
      rules: draft.rules.map((rule) => ({ kind: rule.kind, pattern: rule.pattern.trim() })),
    };
  }

  async function saveEdit(): Promise<void> {
    if (!editing || saving || !profilesState) return;
    const draft = cleanDraft(editing.draft);
    const errors = validateIdentityDraft(draft);
    editErrors = errors;
    if (Object.keys(errors).length > 0) return;
    saving = true;
    saveError = null;
    const exists = profilesState.profiles.some((profile) => profile.id === draft.id);
    const nextProfiles = exists ? profilesState.profiles.map((profile) => (profile.id === draft.id ? draft : profile)) : [...profilesState.profiles, draft];
    try {
      await persist({ ...profilesState, profiles: nextProfiles });
      toasts.push({ tone: "success", message: `已保存身份档案「${draft.label}」。`, dedupeKey: "identity-profile-saved" });
      editing = null;
    } catch (error) {
      saveError = normalizeError(error).message;
    } finally {
      saving = false;
    }
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteTarget;
    if (!target || !profilesState || saving) return;
    saving = true;
    deleteError = null;
    try {
      await persist({ ...profilesState, profiles: profilesState.profiles.filter((profile) => profile.id !== target.id) });
      if (editing?.draft.id === target.id) editing = null;
      if (applyOutcome?.result.profileId === target.id) applyOutcome = null;
      deleteTarget = null;
      toasts.push({ tone: "success", message: `已删除身份档案「${target.label}」。`, dedupeKey: "identity-profile-deleted" });
    } catch (error) {
      deleteError = normalizeError(error).message;
    } finally {
      saving = false;
    }
  }

  async function clearDismissed(): Promise<void> {
    if (!profilesState || saving) return;
    saving = true;
    try {
      await persist({ ...profilesState, promptDismissed: [] });
      toasts.push({ tone: "success", message: "已恢复所有仓库的身份提示。", dedupeKey: "identity-dismissed-cleared" });
    } catch (error) {
      loadError = normalizeError(error).message;
    } finally {
      saving = false;
    }
  }

  function applyBlockedReason(): string | null {
    if (!repoPath) return "先打开一个仓库才能应用身份";
    if (repoGeneration == null) return "仓库状态尚未就绪，稍后再试";
    if (disabled || saving || applyingId !== null) return BUSY_REASON;
    return null;
  }

  /**
   * 应用前预览：读取当前仓库配置，档案没声明、但仓库 local 配置里已有签名项（gpg.format、user.signingkey、
   * commit.gpgsign）时先确认——默认保留，可选「同时清除」（应用后逐项 unset local 值）。没有残留时直接应用。
   * 读取失败不阻塞应用：结果里仍会按写入后的配置提示残留项。
   */
  async function requestApply(profile: IdentityProfile): Promise<void> {
    if (applyBlockedReason() || !repoPath || repoGeneration == null) return;
    const path = repoPath;
    applyingId = profile.id;
    applyError = null;
    applyOutcome = null;
    let leftovers: [string, string][] = [];
    try {
      const snapshot = await api.gitConfigList(path, repoGeneration, allocRequestId());
      leftovers = leftoverLocalSigning(profile, snapshot);
    } catch {
      leftovers = [];
    } finally {
      applyingId = null;
    }
    if (repoPath !== path) return;
    if (leftovers.length > 0) {
      applyConfirm = { profile, path, leftovers, clear: false };
      return;
    }
    await apply(profile, []);
  }

  async function confirmApply(): Promise<void> {
    const pending = applyConfirm;
    if (!pending) return;
    applyConfirm = null;
    if (repoPath !== pending.path) return;
    await apply(pending.profile, pending.clear ? pending.leftovers.map(([key]) => key) : []);
  }

  async function apply(profile: IdentityProfile, clearKeys: readonly string[]): Promise<void> {
    if (applyBlockedReason() || !repoPath || repoGeneration == null) return;
    const path = repoPath;
    applyingId = profile.id;
    applyError = null;
    applyOutcome = null;
    const remote = isRemoteRepositoryKey(path);
    try {
      const result = await api.identityProfileApply(path, profile.id, repoGeneration, allocRequestId());
      let generation = result.generation;
      let config = result.config;
      const cleared: string[] = [];
      const clearFailed: IdentityApplyFailure[] = [];
      // 档案有无效项时后端整体不写入：这时也不清除签名设置，仓库保持原样。
      const rejected = result.written.length === 0 && result.failed.length > 0;
      for (const key of rejected ? [] : clearKeys) {
        try {
          const snapshot = await api.gitConfigUnset(path, "local", key, generation, allocRequestId());
          config = snapshot;
          if (typeof snapshot.generation === "number") generation = snapshot.generation;
          cleared.push(key);
        } catch (error) {
          const failure = normalizeError(error);
          if (typeof failure.generation === "number") generation = failure.generation;
          clearFailed.push({ key, code: failure.code, message: failure.message });
        }
      }
      const finalResult: IdentityApplyResult = { ...result, generation, config };
      const signingWarning = signingKeyFailureWarning(profile, result.failed.map((failure) => failure.key), config);
      applyOutcome = {
        label: profile.label,
        remote,
        leftovers: leftoverLocalSigning(profile, config),
        cleared,
        clearFailed,
        signingWarning,
        result: finalResult,
      };
      if (typeof generation === "number") onRepoGeneration?.(generation);
      onApplied?.(finalResult);
      if (result.failed.length === 0 && clearFailed.length === 0 && !signingWarning) {
        toasts.push({
          tone: "success",
          message: remote ? `已把身份「${profile.label}」写入 SSH 远端仓库的 local 配置。` : `已把身份「${profile.label}」写入当前仓库。`,
          dedupeKey: "identity-profile-applied",
        });
      }
    } catch (error) {
      const failure = normalizeError(error);
      if (typeof failure.generation === "number") onRepoGeneration?.(failure.generation);
      applyError = failure.message;
    } finally {
      applyingId = null;
    }
  }

  function formatConfigPairs(pairs: readonly [string, string][]): string {
    return pairs.map(([key, value]) => `${key}=${value === "" ? "（空值）" : value}`).join("、");
  }

  function signingSummary(profile: IdentityProfile): string | null {
    const parts: string[] = [];
    if (profile.signingFormat) parts.push(`签名格式 ${profile.signingFormat}`);
    if (profile.signingKey) parts.push("已设签名密钥");
    if (profile.signCommits != null) parts.push(profile.signCommits ? "默认签名提交" : "默认不签名");
    return parts.length > 0 ? parts.join(" · ") : null;
  }

  function applyPreview(profile: IdentityProfile): string {
    return identityConfigEntries(profile)
      .map(([key]) => key)
      .join("、");
  }
</script>

<div class="identity-profiles" data-identity-profiles>
  {#if !supported}
    <p class="settings-empty">当前环境不支持身份档案。</p>
  {:else if loadError && !profilesState}
    <EmptyState kind="error" compact title="读取身份档案失败" description={loadError} action={{ label: "重试", icon: "refresh", run: () => void load(), disabledReason: loading ? "正在读取" : null }} />
  {:else if !profilesState}
    <EmptyState kind="loading" compact title="正在读取身份档案" />
  {:else}
    {#if loadError}
      <p class="settings-inline-note error" role="alert"><Icon name="alert-circle" size={14} />{loadError}</p>
    {/if}

    {#if isRemote}
      <p class="settings-inline-note" data-identity-remote-note><Icon name="info" size={14} />{REMOTE_APPLY_NOTE}</p>
    {/if}

    {#if applyError}
      <p class="settings-inline-note error" role="alert" data-identity-apply-error>
        <Icon name="alert-circle" size={14} />应用身份失败：{applyError}
      </p>
    {/if}
    {#if applyOutcome}
      {@const outcome = applyOutcome}
      {@const partial = outcome.result.failed.length > 0 || outcome.clearFailed.length > 0 || Boolean(outcome.signingWarning)}
      <div
        class="id-result"
        class:partial
        role={partial ? "alert" : "status"}
        data-identity-apply-result={partial ? "partial" : "ok"}
      >
        <strong>
          {outcome.result.failed.length > 0 && outcome.result.written.length === 0
            ? `身份「${outcome.label}」没有写入：有配置项未通过校验`
            : outcome.result.failed.length > 0
              ? `身份「${outcome.label}」只写入了一部分`
              : `已把身份「${outcome.label}」写入${targetLabel(outcome.remote)}`}
        </strong>
        {#if outcome.remote}
          <span class="id-result-note" data-identity-result-remote>写入的是远端主机上这个仓库的 local 配置，本机配置未改动。</span>
        {/if}
        {#if outcome.result.written.length > 0}
          <span data-identity-written>已写入：{outcome.result.written.join("、")}</span>
        {/if}
        {#if outcome.cleared.length > 0}
          <span data-identity-cleared>已清除：{outcome.cleared.join("、")}</span>
        {/if}
        {#if outcome.signingWarning}
          <span class="id-signing-warning" data-identity-signing-warning><Icon name="alert" size={14} />{outcome.signingWarning}</span>
        {/if}
        {#if outcome.result.failed.length > 0 || outcome.clearFailed.length > 0}
          <ul class="id-failed" aria-label="写入或清除失败的配置项">
            {#each outcome.result.failed as failure (failure.key)}
              <li data-identity-failed={failure.key}><code>{failure.key}</code>：{failure.message}</li>
            {/each}
            {#each outcome.clearFailed as failure (failure.key)}
              <li data-identity-clear-failed={failure.key}>清除 <code>{failure.key}</code> 失败：{failure.message}</li>
            {/each}
          </ul>
          <span class="id-result-note">
            {outcome.result.written.length === 0 && outcome.result.failed.length > 0
              ? `档案有无效项时整体不写入，${targetLabel(outcome.remote)}配置保持原样；修正档案后再应用。`
              : `已写入的项不会回滚，${targetLabel(outcome.remote)}配置以上面为准。`}
          </span>
        {/if}
        {#if outcome.leftovers.length > 0}
          <span class="id-result-note id-leftover" data-identity-leftover-signing>
            {outcome.clearFailed.length > 0 ? "部分签名设置没能清除" : "已保留现有签名设置"}：档案没有声明，{targetLabel(outcome.remote)}的 local 配置仍有
            {#each outcome.leftovers as [key, value], index (key)}{index > 0 ? "、" : ""}<code>{key}</code>={value === "" ? "（空值）" : value}{/each}，
            提交时会与新身份一起生效；如不需要，可在 Git 配置中清除。
          </span>
        {/if}
      </div>
    {/if}

    <div class="settings-group">
      {#if profiles.length === 0 && !editing}
        <EmptyState
          compact
          title="还没有身份档案"
          description="为工作、开源等不同场景各保存一套提交身份，打开匹配的仓库时会提示应用。"
          action={{ label: "新建身份档案", icon: "plus", run: startNew, disabledReason: saving ? BUSY_REASON : null }}
        />
      {/if}
      {#each profiles as profile (profile.id)}
        {@const blocked = applyBlockedReason()}
        {@const signing = signingSummary(profile)}
        <div class="settings-row id-row" data-identity-profile={profile.id}>
          <span class="settings-label">
            <span>{profile.label}</span>
            <small>{identityDisplay(profile.userName, profile.userEmail)}{#if signing} · {signing}{/if}</small>
            {#if profile.rules.length > 0}
              <span class="chip-row">
                {#each profile.rules as rule, index (index)}
                  <span class="chip skip">{identityRuleLabel(rule)}</span>
                {/each}
              </span>
            {/if}
          </span>
          <span class="settings-actions">
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              data-identity-apply={profile.id}
              disabled={Boolean(blocked)}
              title={blocked ?? (isRemote
                ? `写入 SSH 远端仓库的 local 配置（远端主机上）：${applyPreview(profile)}`
                : `写入当前仓库的 local 配置：${applyPreview(profile)}`)}
              onclick={() => void requestApply(profile)}
            >{applyingId === profile.id ? "应用中…" : isRemote ? "应用到远端仓库" : "应用到当前仓库"}</button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              data-identity-edit={profile.id}
              disabled={saving}
              title={saving ? BUSY_REASON : `编辑身份档案「${profile.label}」`}
              onclick={() => startEdit(profile)}
            >编辑</button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              data-identity-delete={profile.id}
              disabled={saving}
              title={saving ? BUSY_REASON : `删除身份档案「${profile.label}」`}
              onclick={() => {
                deleteError = null;
                deleteTarget = profile;
              }}
            ><Icon name="trash" size={14} />删除</button>
          </span>
        </div>
      {/each}
      {#if profiles.length > 0 && !editing}
        <div class="settings-row">
          <span class="settings-label">
            新建档案
            <small>档案只保存在本机，不会写入任何仓库，应用时才写入当前仓库的 local 配置</small>
          </span>
          <button type="button" class="btn btn-secondary btn-sm" data-identity-new disabled={saving} title={saving ? BUSY_REASON : "新建身份档案"} onclick={startNew}>
            <Icon name="plus" size={14} />新建身份档案
          </button>
        </div>
      {/if}
    </div>

    {#if editing}
      {@const draft = editing.draft}
      <form
        class="settings-group settings-editor id-editor"
        data-identity-editor={editing.isNew ? "new" : draft.id}
        aria-label={editing.isNew ? "新建身份档案" : `编辑身份档案「${draft.label}」`}
        onsubmit={(event) => {
          event.preventDefault();
          void saveEdit();
        }}
      >
        <div class="settings-row stacked">
          <label class="settings-label" for="identity-label">档案名称<small>例如「工作」「开源」</small></label>
          <input id="identity-label" class="input" type="text" autocomplete="off" value={draft.label} aria-invalid={editErrors.label ? "true" : undefined} oninput={(event) => patch({ label: event.currentTarget.value })} />
          {#if editErrors.label}<p class="id-error" role="alert" data-identity-error="label">{editErrors.label}</p>{/if}
        </div>
        <div class="settings-row stacked">
          <label class="settings-label" for="identity-name">提交作者名<small>写入 user.name</small></label>
          <input id="identity-name" class="input" type="text" autocomplete="off" value={draft.userName} aria-invalid={editErrors.userName ? "true" : undefined} oninput={(event) => patch({ userName: event.currentTarget.value })} />
          {#if editErrors.userName}<p class="id-error" role="alert" data-identity-error="userName">{editErrors.userName}</p>{/if}
        </div>
        <div class="settings-row stacked">
          <label class="settings-label" for="identity-email">提交邮箱<small>写入 user.email</small></label>
          <input id="identity-email" class="input" type="text" autocomplete="off" spellcheck="false" value={draft.userEmail} aria-invalid={editErrors.userEmail ? "true" : undefined} oninput={(event) => patch({ userEmail: event.currentTarget.value })} />
          {#if editErrors.userEmail}<p class="id-error" role="alert" data-identity-error="userEmail">{editErrors.userEmail}</p>{/if}
        </div>
        <div class="settings-row">
          <span class="settings-label">签名格式<small>可选，写入 gpg.format</small></span>
          <SelectMenu label="签名格式" value={draft.signingFormat ?? ""} options={SIGNING_FORMAT_OPTIONS} onChange={(value) => patch({ signingFormat: value || null })} />
        </div>
        <div class="settings-row stacked">
          <label class="settings-label" for="identity-signing-key">签名密钥<small>可选，GPG 密钥指纹或 SSH 公钥路径；不要粘贴私钥内容</small></label>
          <input id="identity-signing-key" class="input" type="text" autocomplete="off" spellcheck="false" value={draft.signingKey ?? ""} oninput={(event) => patch({ signingKey: event.currentTarget.value })} />
        </div>
        <div class="settings-row">
          <span class="settings-label">默认签名提交<small>可选，写入 commit.gpgsign</small></span>
          <SelectMenu
            label="默认签名提交"
            value={draft.signCommits == null ? "" : draft.signCommits ? "true" : "false"}
            options={SIGN_COMMITS_OPTIONS}
            onChange={(value) => patch({ signCommits: value === "" ? null : value === "true" })}
          />
        </div>
        <div class="settings-row stacked">
          <span class="settings-label">匹配规则<small>打开的仓库未设置本地邮箱、且远程主机或路径命中任一规则时，提示应用这个身份</small></span>
          {#each draft.rules as rule, index (index)}
            {@const ruleError = editErrors[`rule-${index}`]}
            <div class="id-rule" data-identity-rule={index}>
              <SelectMenu label={`第 ${index + 1} 条规则类型`} value={rule.kind} options={RULE_KIND_OPTIONS} onChange={(value) => patchRule(index, { kind: value as IdentityRuleKind })} />
              <input
                class="input id-rule-input"
                type="text"
                autocomplete="off"
                spellcheck="false"
                aria-label={`第 ${index + 1} 条规则内容`}
                placeholder={rule.kind === "remoteHost" ? "例如 github.com 或 *.corp.example" : "例如 D:/work"}
                value={rule.pattern}
                aria-invalid={ruleError ? "true" : undefined}
                oninput={(event) => patchRule(index, { pattern: event.currentTarget.value })}
              />
              <button type="button" class="btn btn-ghost btn-sm" title={`删除第 ${index + 1} 条规则`} aria-label={`删除第 ${index + 1} 条规则`} onclick={() => removeRule(index)}>
                <Icon name="x" size={14} />
              </button>
              {#if ruleError}<p class="id-error" role="alert" data-identity-error={`rule-${index}`}>{ruleError}</p>{/if}
            </div>
          {/each}
          <span class="id-rule-add">
            <button type="button" class="btn btn-ghost btn-sm" data-identity-add-rule="remoteHost" onclick={() => addRule("remoteHost")}><Icon name="plus" size={14} />远程主机规则</button>
            <button type="button" class="btn btn-ghost btn-sm" data-identity-add-rule="pathPrefix" onclick={() => addRule("pathPrefix")}><Icon name="plus" size={14} />路径前缀规则</button>
          </span>
        </div>
        {#if saveError}
          <p class="settings-inline-note error" role="alert" data-identity-save-error><Icon name="alert-circle" size={14} />{saveError}</p>
        {/if}
        <div class="settings-row id-editor-actions">
          <span></span>
          <span class="settings-actions">
            <button type="button" class="btn btn-ghost btn-sm" disabled={saving} title={saving ? BUSY_REASON : "放弃编辑"} onclick={cancelEdit}>取消</button>
            <button type="submit" class="btn btn-primary btn-sm" data-identity-save disabled={saving} title={saving ? BUSY_REASON : "保存身份档案"}>{saving ? "保存中…" : "保存档案"}</button>
          </span>
        </div>
      </form>
    {/if}

    {#if dismissedCount > 0}
      <div class="settings-group">
        <div class="settings-row">
          <span class="settings-label">
            已关闭提示的仓库
            <small>{dismissedCount} 个仓库选择了「不再提示」身份匹配</small>
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-identity-clear-dismissed
            disabled={saving}
            title={saving ? BUSY_REASON : "让这些仓库重新出现身份匹配提示"}
            onclick={() => void clearDismissed()}
          >恢复提示</button>
        </div>
      </div>
    {/if}
  {/if}
</div>

{#if applyConfirm}
  {@const pending = applyConfirm}
  <ConfirmDialog
    title="应用身份档案"
    titleId="identity-apply-title"
    icon="alert"
    tone="warning"
    size="sm"
    message={`把「${pending.profile.label}」写入${targetLabel(isRemoteRepositoryKey(pending.path))}的 local 配置：${applyPreview(pending.profile)}。`}
    notes={[
      pending.clear
        ? { tone: "warn", text: `将清除现有签名设置：${formatConfigPairs(pending.leftovers)}（从 local 配置中移除）。` }
        : { tone: "warn", text: `将保留现有签名设置：${formatConfigPairs(pending.leftovers)}。档案没有声明这些项，提交时会与新身份一起生效。` },
    ]}
    confirmLabel={pending.clear ? "应用并清除签名设置" : "应用（保留签名设置）"}
    busy={applyingId !== null}
    confirmBlocked={applyBlockedReason()}
    onConfirm={() => void confirmApply()}
    onCancel={() => (applyConfirm = null)}
    confirmAttrs={{ "data-identity-apply-confirm": "" }}
  >
    <label class="id-clear-option">
      <input
        type="checkbox"
        class="checkbox"
        data-identity-clear-signing
        checked={pending.clear}
        onchange={(event) => {
          if (applyConfirm) applyConfirm = { ...applyConfirm, clear: event.currentTarget.checked };
        }}
      />
      <span>同时清除这些签名设置</span>
    </label>
  </ConfirmDialog>
{/if}

{#if deleteTarget}
  <ConfirmDialog
    title="删除身份档案"
    titleId="identity-delete-title"
    icon="trash"
    tone="danger"
    size="sm"
    message={`删除「${deleteTarget.label}」？`}
    targets={[{ icon: "user", name: deleteTarget.label, detail: identityDisplay(deleteTarget.userName, deleteTarget.userEmail) }]}
    notes={[{ tone: "ok", text: "只删除应用内保存的档案，已写入仓库的 Git 配置不受影响。" }]}
    confirmLabel="删除档案"
    confirmIcon="trash"
    busy={saving}
    error={deleteError}
    onConfirm={() => void confirmDelete()}
    onCancel={() => (deleteTarget = null)}
    confirmAttrs={{ "data-identity-delete-confirm": "" }}
  />
{/if}

<style>
  .identity-profiles {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .id-row .settings-label {
    gap: var(--space-4);
  }
  .id-result {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--success-soft);
    color: var(--success-text);
    font-size: var(--text-sm);
  }
  .id-result.partial {
    background: var(--warning-soft);
    color: var(--warning-text);
  }
  .id-failed {
    margin: 0;
    padding-left: var(--space-16);
  }
  .id-failed code {
    font-family: var(--mono);
  }
  .id-result-note {
    font-size: var(--text-xs);
  }
  .id-leftover code {
    font-family: var(--mono);
  }
  .id-signing-warning {
    display: flex;
    align-items: flex-start;
    gap: var(--space-4);
  }
  .id-clear-option {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    font-size: var(--text-sm);
    color: var(--fg);
    cursor: pointer;
  }
  .id-error {
    margin: 0;
    color: var(--danger-text);
    font-size: var(--text-xs);
  }
  .id-rule {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
  }
  .id-rule-input {
    flex: 1 1 200px;
    min-width: 0;
  }
  .id-rule .id-error {
    flex-basis: 100%;
  }
  .id-rule-add {
    display: flex;
    gap: var(--space-6);
  }
</style>
