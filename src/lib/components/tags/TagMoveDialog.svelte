<script lang="ts" module>
  export interface TagMoveRequest {
    target: string;
    /** null 表示沿用原附注（附注标签）或保持轻量（轻量标签）。 */
    message: string | null;
    sign: boolean;
    /** 移动后以 lease 保护强制推送到远程。 */
    forcePush: boolean;
  }
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { shortOid } from "../../history";
  import { tagKind } from "../../tags";
  import type { TagRecord } from "../../types";
  import { BUSY_REASON } from "../../ui";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";

  /**
   * R2 移动 / 重打标签：显示原目标与新目标、远程上的状态；
   * 勾选「强制推送」时必须再确认一次（危险语气），确认后才交给调用方执行。
   * 目标不变只改附注即「编辑附注」。
   */
  interface Props {
    tag: TagRecord;
    remote: string;
    /** 远程上同名标签解引用后的提交；null 为远程没有，undefined 为远程状态未知。 */
    remoteOid: string | null | undefined;
    /** 远程状态说明（例如「正在读取」「无法读取」）。 */
    remoteNote?: string | null;
    initialTarget?: string;
    initialSummary?: string | null;
    busy?: boolean;
    /** 执行不可用的原因（写锁）。 */
    blockedReason?: string | null;
    error?: string | null;
    /** 解析新目标的提交摘要；不传时不显示预览。 */
    resolve?: (rev: string) => Promise<{ oid: string; summary: string }>;
    onConfirm: (request: TagMoveRequest) => void;
    onCancel: () => void;
  }

  let {
    tag,
    remote,
    remoteOid,
    remoteNote = null,
    initialTarget,
    initialSummary = null,
    busy = false,
    blockedReason = null,
    error = null,
    resolve,
    onConfirm,
    onCancel,
  }: Props = $props();

  let kind = $derived(tagKind(tag));
  let target = $state(untrack(() => initialTarget || tag.targetOid));
  let message = $state(untrack(() => (tagKind(tag) === "annotated" ? [tag.message, tag.body ?? ""].map((part) => part.trimEnd()).filter(Boolean).join("\n\n") : "")));
  let sign = $state(untrack(() => tag.signed === true));
  let forcePush = $state(false);
  let confirmForce = $state(false);
  let preview = $state<{ tone: "loading" | "ok" | "error"; text: string; oid?: string } | null>(
    untrack(() => (initialSummary ? { tone: "ok", text: initialSummary, oid: initialTarget } : null)),
  );

  let remoteHas = $derived(typeof remoteOid === "string");
  let trimmedTarget = $derived(target.trim());
  let sameTarget = $derived(trimmedTarget === tag.targetOid || (preview?.tone === "ok" && preview.oid === tag.targetOid));
  let disabledReason = $derived(
    blockedReason ?? (!trimmedTarget ? "先填写新的目标提交" : preview?.tone === "error" ? "找不到这个提交" : null),
  );

  // 新目标防抖解析，显示提交标题；与原目标相同时说明是「编辑附注」。
  $effect(() => {
    const rev = trimmedTarget;
    if (!resolve || !rev) return;
    if (initialSummary && rev === initialTarget) return;
    let alive = true;
    preview = { tone: "loading", text: "正在查找提交…" };
    const timer = setTimeout(() => {
      void untrack(async () => {
        try {
          const resolved = await resolve(rev);
          if (alive) preview = { tone: "ok", text: resolved.summary, oid: resolved.oid };
        } catch {
          if (alive) preview = { tone: "error", text: "找不到这个提交" };
        }
      });
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  });

  let remoteLine = $derived.by(() => {
    if (remoteOid === undefined) return remoteNote ?? `${remote} 上的状态未知`;
    if (remoteOid === null) return `${remote} 上没有这个标签：移动只改本地，之后可正常推送。`;
    if (remoteOid === tag.targetOid) return `${remote} 上的同名标签指向原目标 ${shortOid(remoteOid)}：移动后两边不再一致。`;
    return `${remote} 上的同名标签指向 ${shortOid(remoteOid)}，与本地原目标也不同。`;
  });

  function submit() {
    if (disabledReason || busy) return;
    if (forcePush && remoteHas) {
      confirmForce = true;
      return;
    }
    finish(false);
  }

  function finish(force: boolean) {
    const text = message.trim();
    onConfirm({ target: trimmedTarget, message: text ? text : null, sign, forcePush: force });
  }
</script>

<Modal
  title={sameTarget ? "编辑标签附注" : "移动标签"}
  titleId="tag-move-title"
  icon="tag"
  size="md"
  description={`标签 ${tag.name}`}
  locked={busy}
  onClose={() => {
    if (!busy) onCancel();
  }}
>
  <div class="tag-move" data-tag-move>
    <div class="tag-move-targets">
      <div class="tag-move-card" data-tag-move-old>
        <span class="label">原目标</span>
        <span class="tmc-line"><code>{shortOid(tag.targetOid)}</code><span class="tmc-text">{tag.commitSubject || "—"}</span></span>
      </div>
      <Icon name="arrow-right" size={14} />
      <div class="tag-move-card" data-tag-move-new>
        <label class="label" for="tag-move-target">新目标</label>
        <input
          id="tag-move-target"
          class="input code"
          data-autofocus
          bind:value={target}
          placeholder="HEAD 或提交哈希"
          autocomplete="off"
          spellcheck="false"
          readonly={busy}
        />
        {#if preview}
          <span class={`tmc-preview ${preview.tone}`} data-tag-move-preview={preview.tone}>
            {#if preview.tone === "loading"}<span class="spinner"></span>{:else if preview.tone === "error"}<Icon name="alert-circle" size={12} />{:else}<Icon name="commit" size={12} />{/if}
            {preview.oid ? `${shortOid(preview.oid)} · ` : ""}{preview.text}
          </span>
        {/if}
      </div>
    </div>

    <label class="label" for="tag-move-message">
      标签附注
      <span class="label-optional">{kind === "annotated" ? "留空则沿用原附注" : sign ? "签名标签必须填写附注" : "留空则保持轻量标签"}</span>
    </label>
    <textarea id="tag-move-message" class="input" rows={3} bind:value={message} readonly={busy} placeholder="版本说明（可选）"></textarea>

    <label class="switch">
      <input type="checkbox" data-tag-move-sign bind:checked={sign} title={busy ? BUSY_REASON : "使用已配置的 GPG / SSH 密钥重新签名"} disabled={busy} />
      <span>重新签名</span>
    </label>

    <p class="hint tag-move-remote" data-tag-move-remote>
      <Icon name="cloud" size={12} />
      <span>{remoteLine}</span>
    </p>
    {#if remoteHas}
      <label class="switch" title="以 --force-with-lease 保护：远程在此期间被别人改过时拒绝覆盖">
        <input type="checkbox" data-tag-move-force bind:checked={forcePush} title={busy ? BUSY_REASON : `移动后强制推送到 ${remote}`} disabled={busy} />
        <span>移动后强制推送到 {remote}（覆盖远程同名标签）</span>
      </label>
    {/if}
    <p class="hint">移动只改标签指向，不改动任何提交与分支。其他人已拉取的旧标签不会自动更新。</p>
    {#if error}<div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{error}</span></div>{/if}
  </div>
  {#snippet footer()}
    <button type="button" class="btn btn-secondary" title={busy ? "写入完成后才能取消" : undefined} disabled={busy} onclick={onCancel}>取消</button>
    <span class="spacer"></span>
    <button
      type="button"
      class={`btn ${forcePush && remoteHas ? "btn-danger" : "btn-primary"}`}
      data-tag-move-confirm
      title={disabledReason ?? undefined}
      disabled={Boolean(disabledReason) || busy}
      onclick={submit}
    >
      {#if busy}<span class="spinner"></span>{:else}<Icon name="tag" size={14} />{/if}
      {sameTarget ? "重打标签" : "移动标签"}{forcePush && remoteHas ? "并强制推送…" : ""}
    </button>
  {/snippet}
</Modal>

{#if confirmForce}
  <ConfirmDialog
    title="强制推送标签"
    titleId="tag-force-push-title"
    icon="arrow-up"
    tone="danger"
    message={`移动后用本地的 ${tag.name} 覆盖 ${remote} 上的同名标签？`}
    targets={[{ icon: "cloud", name: `${remote} / ${tag.name}`, detail: `远程现指向 ${remoteOid ? shortOid(remoteOid) : "—"}` }]}
    targetsLabel="将被覆盖的远程标签"
    notes={[
      { tone: "warn", text: "其他协作者已拉取的旧标签不会自动更新，可能造成版本混淆。" },
      { tone: "ok", text: "以 lease 保护：远程在此期间被别人改过时拒绝覆盖，什么也不会改。" },
    ]}
    confirmLabel="移动并强制推送"
    confirmIcon="arrow-up"
    {busy}
    onConfirm={() => {
      confirmForce = false;
      finish(true);
    }}
    onCancel={() => {
      if (!busy) confirmForce = false;
    }}
  />
{/if}

<style>
  .tag-move {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }
  .tag-move-targets {
    display: flex;
    align-items: flex-start;
    gap: var(--space-8);
  }
  .tag-move-targets > :global(.icon) {
    margin-top: var(--space-24);
    color: var(--fg-subtle);
    flex: none;
  }
  .tag-move-card {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .tmc-line {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    min-height: var(--control-height);
    min-width: 0;
  }
  .tmc-text,
  .tmc-preview {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }
  .tmc-preview {
    display: flex;
    align-items: center;
    gap: var(--space-4);
  }
  .tmc-preview.error {
    color: var(--danger-text);
  }
  .tag-move-remote {
    display: flex;
    align-items: center;
    gap: var(--space-6);
  }
</style>
