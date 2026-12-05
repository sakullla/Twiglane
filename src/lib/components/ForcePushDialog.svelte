<script lang="ts">
  import { onMount } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type { AppFailure, CommitBrief, ForcePushPreview, HttpCredential, OpenedRepository, StatusSnapshot } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * 安全强推确认：先只读预览两份清单（将被覆盖的远程提交、将推送的本地提交），
   * 用户确认后才执行，且只带预览时的期望值（--force-with-lease=<引用>:<期望提交>）。
   * 远程在预览后被别人更新时 Git 拒绝覆盖（lease_rejected），这里就地说明并允许重新预览。
   */
  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    onDone: (snapshot: StatusSnapshot) => void;
    onGeneration?: (generation: number) => void;
    /** 关闭后焦点去处（命令面板打开时由外壳传入）。 */
    returnFocus?: HTMLElement | null;
    /**
     * HTTP(S) 认证失败：外壳弹出就地登录，用同一期望值带凭据重试一次。
     * 返回 false 表示没有接手（例如没有可登录的目标），按普通失败说明。
     */
    onAuthRequired?: (
      failure: AppFailure,
      action: string,
      retry: (credential: HttpCredential) => Promise<AppFailure | null>,
    ) => boolean;
  }

  let { opened, disabled, nextId, onClose, onDone, onGeneration, returnFocus = null, onAuthRequired }: Props = $props();

  let preview = $state<ForcePushPreview | null>(null);
  let loading = $state(false);
  let working = $state(false);
  let failure = $state<{ code: string; message: string } | null>(null);
  let notice = $state<string | null>(null);

  let blocked = $derived(disabled || loading || working);
  let canConfirm = $derived(Boolean(preview) && !blocked);

  /** 本窗口见过的最新 generation：父组件经 onGeneration 更新 opened 之前也不会再用旧值。 */
  let seenGeneration = 0;

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  async function load(retried = false) {
    const path = opened.summary.path;
    loading = true;
    failure = null;
    try {
      const next = await api.forcePushPreview(path, currentGeneration(), nextId());
      if (opened.summary.path !== path) return;
      preview = next;
      noteGeneration(next.generation);
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      preview = null;
      // 预览只读：读取期间工作区变化（stale）时按最新 generation 重读一次。
      if (normalized.code === "stale" && !retried && opened.summary.path === path) {
        loading = false;
        await load(true);
        return;
      }
      failure = { code: normalized.code, message: normalized.message };
    } finally {
      loading = false;
    }
  }

  /**
   * 确认执行；`credential` 来自就地登录的重试。带凭据仍被拒绝时把那次失败交回登录窗（窗口保留），
   * 其他结果在这里照常说明并返回 null。
   */
  async function confirm(credential: HttpCredential | null = null): Promise<AppFailure | null> {
    const checked = preview;
    if (!checked || blocked) return null;
    working = true;
    failure = null;
    notice = null;
    let reload = false;
    try {
      // 登录后的重试：首次尝试本身是一次写入，失败也会推进 generation，沿用预览时的值必然被判为过期。
      // 改用见过的最新 generation；覆盖范围仍由预览时的期望提交（expectedOid）把关，远程变化时 Git 会拒绝；
      // 推送内容由预览时的本地 HEAD（headOid）把关，本地 HEAD 已变化时后端返回 stale_preview，不推送。
      const snapshot = credential
        ? await api.forcePushWithLease(opened.summary.path, checked.expectedOid, checked.headOid, currentGeneration(), nextId(), credential)
        : await api.forcePushWithLease(opened.summary.path, checked.expectedOid, checked.headOid, checked.generation, nextId());
      onDone(snapshot);
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "auth" && normalized.authTarget) {
        if (credential) return normalized;
        if (onAuthRequired?.(normalized, "强制推送", (next) => confirm(next))) {
          notice = "需要登录远程，登录后会用同一预览重试强制推送。";
          return null;
        }
      }
      if (normalized.code === "stale") {
        // 仓库在预览后有变化（例如工作区文件被修改，generation 已前进）：这次没有推送，
        // 旧预览带着旧 generation 不能再用于确认；自动按最新状态重新预览，用户核对后再确认。
        preview = null;
        reload = true;
      } else {
        // 期望值已失效（远程有新提交或跟踪记录已变）：旧预览作废，就地说明并允许手动重新预览。
        if (normalized.code === "lease_rejected" || normalized.code === "stale_preview") preview = null;
        failure = { code: normalized.code, message: normalized.message };
      }
    } finally {
      working = false;
    }
    if (reload) {
      await load();
      if (preview) notice = "仓库在预览后有变化，没有推送。已按最新状态重新预览，请核对后再确认。";
    }
    return null;
  }

  onMount(() => {
    void load();
  });

  function when(seconds: number): string {
    if (!seconds) return "";
    const date = new Date(seconds * 1000);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
</script>

{#snippet commitList(label: string, commits: CommitBrief[], truncated: boolean, tone: "danger" | "default")}
  <section class={`fp-section ${tone}`} aria-label={label}>
    <h3 class="fp-heading">{label}<span class="fp-count">{truncated ? `至少 ${commits.length}` : commits.length}</span></h3>
    {#if commits.length === 0}
      <p class="fp-empty">没有。</p>
    {:else}
      <ul class="fp-list">
        {#each commits as commit (commit.oid)}
          <li class="fp-row" title={`${commit.oid}\n${commit.summary}`}>
            <code class="fp-oid">{shortOid(commit.oid)}</code>
            <span class="fp-summary truncate">{commit.summary || "（无说明）"}</span>
            <span class="fp-meta">{commit.authorName}{#if commit.authoredAt} · {when(commit.authoredAt)}{/if}</span>
          </li>
        {/each}
        {#if truncated}<li class="fp-more">只列出前 {commits.length} 个。</li>{/if}
      </ul>
    {/if}
  </section>
{/snippet}

<Modal
  title="强制推送（安全）"
  titleId="force-push-title"
  icon="upload"
  tone="danger"
  size="lg"
  task="forcePush"
  description="只在远程仍是预览时的提交时覆盖；远程已有新提交时不会覆盖。"
  locked={working}
  lockedAction="强制推送"
  {returnFocus}
  {onClose}
>
  {#if loading}
    <p class="fp-loading" role="status"><span class="spinner"></span>正在读取将覆盖与将推送的提交…</p>
  {:else if preview}
    <ul class="scope-list fp-facts" style="max-height: none" aria-label="强制推送对象">
      <li title={preview.branch}>当前分支 · {preview.branch}</li>
      <li title={preview.upstream}>覆盖目标 · {preview.upstream}</li>
      <li title={preview.expectedOid}>期望远程仍是 · {shortOid(preview.expectedOid)}</li>
    </ul>
    {@render commitList("将从远程移除的提交", preview.overwritten, preview.overwrittenTruncated, "danger")}
    {@render commitList("将推送的本地提交", preview.pushing, preview.pushingTruncated, "default")}
    <div class="callout warn">
      <Icon name="alert" size={15} />
      <span>强制推送会改写 {preview.upstream} 的历史，其他人已基于这些提交的工作需要重新整合。清单以最近一次获取为准；如果远程在此之后有新提交，Git 会拒绝覆盖。</span>
    </div>
  {/if}
  {#if notice && preview && !failure}
    <div class="callout info" role="status">
      <Icon name="info" size={15} />
      <span>{notice}</span>
    </div>
  {/if}
  {#if failure}
    <div class="callout error" role="alert">
      <Icon name="alert-circle" size={15} />
      <span>{failure.message}</span>
    </div>
  {/if}
  {#snippet footer()}
    {#if !loading && !preview}
      <button type="button" class="btn btn-ghost" title={disabled ? BUSY_REASON : undefined} disabled={blocked} onclick={() => void load()}>
        <Icon name="refresh" size={14} />重新预览
      </button>
    {/if}
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" title={working ? "强制推送进行中，结束后才能关闭" : undefined} disabled={working} onclick={onClose}>取消</button>
    <button
      type="button"
      class="btn btn-danger"
      title={disabled ? BUSY_REASON : undefined}
      disabled={!canConfirm}
      onclick={() => void confirm()}
    >
      {#if working}<span class="spinner"></span>{:else}<Icon name="upload" size={14} />{/if}
      确认强制推送
    </button>
  {/snippet}
</Modal>
