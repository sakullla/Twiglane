<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { exitGuard, type ExitRequest } from "../exit-guard";
  import { fileEditor, isDirty, type EditContext, type EditSession } from "../file-editor.svelte";
  import { parseRemoteRepositoryKey, repositoryBaseName } from "../remote-worktree";
  import type { RepositoryEditSnapshot } from "../types";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  interface Props {
    request: ExitRequest;
    context: (session: EditSession) => EditContext;
    onSaved: (repository: string, snapshot: RepositoryEditSnapshot) => void;
    onDone: (id?: string) => void;
    onError: (error: unknown) => void;
  }

  let { request, context, onSaved, onDone, onError }: Props = $props();
  const requestId = untrack(() => request.requestId);
  let files = $state.raw(fileEditor.pendingExit());
  let sessions = $state.raw(untrack(() => request.sessions));
  let step = $state<"files" | "terminals" | "finish">("files");
  let busy = $state(false);
  let error = $state<string | null>(null);
  let copied = $state<number | null>(null);
  let waiting = $derived(files.some((file) => file.saving || file.reloading));
  let busyReason = $derived(busy ? "正在处理退出，请稍候" : undefined);
  let actionReason = $derived(busyReason ?? (waiting ? "请等待文件保存或重新加载完成" : undefined));
  // 放弃仅对这次选择时的文本生效。终端取消或终止失败时，编辑会话原样保留。
  const discarded = new Map<number, string>();

  function location(repository: string) {
    const remote = parseRemoteRepositoryKey(repository);
    return remote ? `SSH · ${remote.hostId} · ${remote.path}` : `本机 · ${repository}`;
  }

  function needsReview(): boolean {
    const pending = fileEditor.pendingExit();
    if (pending.every((file) => !file.saving && !file.reloading && discarded.get(file.id) === file.draft)) return false;
    files = pending;
    discarded.clear();
    step = "files";
    return true;
  }

  async function cancel() {
    if (busy) return;
    busy = true;
    try {
      await exitGuard("cancel", requestId);
    } catch (failure) {
      onError(failure);
    } finally {
      onDone(requestId);
    }
  }

  async function copyDraft(file: EditSession) {
    try {
      await navigator.clipboard.writeText(file.draft);
      copied = file.id;
    } catch {
      error = "无法访问剪贴板。请取消退出，回到编辑器复制草稿。";
    }
  }

  async function proceed(action: "save" | "discard" | "terminate" | "check") {
    if (busy || (step === "files" && waiting)) return;
    busy = true;
    error = null;
    try {
      if (action === "save") {
        for (const file of files) {
          if (!isDirty(file)) continue;
          if (fileEditor.session(file.repository, file.path)?.id !== file.id) break;
          const result = await fileEditor.save(file.repository, file.path, context(file));
          if (!result.ok) {
            error = `${location(file.repository)} · ${file.path} 未保存。${result.message} 可复制草稿，或取消退出后再处理。`;
            return;
          }
          onSaved(file.repository, result.snapshot);
        }
      }
      if (action === "discard") {
        for (const file of files) discarded.set(file.id, file.draft);
      }
      if (needsReview()) return;
      if (action === "terminate") {
        await api.terminateTerminals();
        sessions = [];
        if (needsReview()) return;
      }
      if (sessions.length > 0) {
        step = "terminals";
        return;
      }
      step = "finish";
      // 保存草稿期间新开的终端由原生端在真正退出前复核。
      sessions = await exitGuard("finish", requestId);
      if (sessions.length > 0) step = "terminals";
      else onDone(requestId);
    } catch (failure) {
      error = normalizeError(failure).message;
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    if (!files.length) void proceed("check");
  });
</script>

{#if step === "terminals"}
  <ConfirmDialog
    title="结束终端并关闭应用"
    titleId="terminal-close-title"
    icon="code"
    tone="danger"
    message="还有正在运行的终端命令。关闭窗口前会先结束这些终端及其子进程。"
    targets={sessions.map((session) => ({
      icon: "code" as const,
      name: repositoryBaseName(session.repoPath),
      detail: session.repoPath,
      tag: "运行中",
      tagTone: "info" as const,
    }))}
    targetsLabel="运行中的终端会话"
    notes={[
      { tone: "warn" as const, text: "确认后会结束这些 shell 及其子进程，终端里未完成的进度会丢失。" },
      { tone: "info" as const, text: discarded.size ? "取消会保留草稿，终端继续运行。" : "取消会保持应用与这些命令继续运行。" },
    ]}
    confirmLabel="结束终端并关闭"
    confirmIcon="x"
    {busy}
    {error}
    impact="terminal-close"
    onConfirm={() => void proceed("terminate")}
    onCancel={() => void cancel()}
  />
{:else if step === "files" && files.length > 0}
  <Modal
    title="有未保存的编辑"
    titleId="exit-files-title"
    icon="pencil"
    tone="warning"
    size="md"
    description="关闭应用前，请处理以下工作区的文件。保存不会暂存或提交。"
    locked={busy}
    onClose={() => void cancel()}
  >
    <div class="confirm-body" data-modal-impact="exit-files">
      <ul class="confirm-targets" aria-label="退出前处理的文件" style="--confirm-row: 48px">
        {#each files as file (file.id)}
          <li title={`${location(file.repository)} · ${file.path}`}>
            <span class="confirm-target-icon"><Icon name="file" size={14} /></span>
            <span class="confirm-target-main">
              <span class="confirm-target-name">{file.path}</span>
              <span class="confirm-target-detail">{location(file.repository)}</span>
            </span>
            {#if file.saving || file.reloading}
              <span class="confirm-target-tag">{file.saving ? "保存中" : "读取中"}</span>
            {:else if isDirty(file)}
              <button type="button" class="btn btn-ghost" disabled={busy} title={busyReason} onclick={() => void copyDraft(file)}>
                {copied === file.id ? "已复制" : "复制草稿"}
              </button>
            {:else}
              <span class="confirm-target-tag ok">已保存</span>
            {/if}
          </li>
        {/each}
      </ul>
      <p class="hint">放弃修改后，未保存的草稿会在应用退出时丢失。磁盘上的文件保持原样。</p>
      {#if error}
        <div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{error}</span></div>
      {/if}
    </div>
    {#snippet footer()}
      <span class="spacer"></span>
      <button type="button" class="btn btn-secondary" disabled={busy} title={busyReason} onclick={() => void cancel()}>取消退出</button>
      <button type="button" class="btn btn-secondary btn-danger-soft" disabled={busy || waiting} title={actionReason} onclick={() => void proceed("discard")}>放弃修改</button>
      <button type="button" class="btn btn-primary" disabled={busy || waiting} title={actionReason} aria-busy={busy} onclick={() => void proceed("save")}>
        {#if busy}<span class="spinner"></span>{/if}保存
      </button>
    {/snippet}
  </Modal>
{:else if error}
  <ConfirmDialog
    title="未能关闭应用"
    titleId="exit-error-title"
    icon="alert-circle"
    tone="warning"
    confirmLabel="重试"
    {busy}
    {error}
    onConfirm={() => void proceed("check")}
    onCancel={() => void cancel()}
  />
{/if}
