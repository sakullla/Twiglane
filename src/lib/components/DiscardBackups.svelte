<script lang="ts" module>
  import type { DiscardRestoreConflict } from "../types";

  /** 恢复冲突的原因说明（后端 `discard_backup.rs` 的 conflict_reason）。 */
  export const RESTORE_CONFLICT_REASON: Readonly<Record<string, string>> = Object.freeze({
    modified: "放弃后这个文件又被修改过",
    exists: "原位置已经有新文件",
    deleted: "放弃后这个文件已被删除",
    index_changed: "放弃后暂存区里的这个文件有变化",
    unknown: "无法确认放弃后的状态",
  });

  export function conflictReason(conflict: DiscardRestoreConflict): string {
    return RESTORE_CONFLICT_REASON[conflict.reason] ?? RESTORE_CONFLICT_REASON.unknown;
  }

  /** 备份容量与时限，与后端 `discard_backup.rs` 的 MAX_BACKUPS / BACKUP_TTL_SECS / MAX_BACKUP_BYTES 一致。 */
  export const DISCARD_BACKUP_TTL_DAYS = 7;
  export const DISCARD_BACKUP_MAX_COUNT = 50;
  export const DISCARD_BACKUP_MAX_MIB = 200;

  /** 可恢复的时间与容量边界：超过条数上限时更早的备份会在 7 天前被清理。 */
  export const DISCARD_BACKUP_RETENTION = `备份最多保留 ${DISCARD_BACKUP_TTL_DAYS} 天，且只保留最近 ${DISCARD_BACKUP_MAX_COUNT} 次放弃，更早的会提前清理`;
  export const DISCARD_BACKUP_SIZE_LIMIT = `单次放弃最多备份 ${DISCARD_BACKUP_MAX_MIB} MiB，超出的文件和不是普通文件的不会备份`;

  export type ConflictDecision = "overwrite" | "skip";

  /**
   * 冲突逐个确认后的重试参数：跳过的从请求路径中去掉，覆盖的与之前已确认覆盖的合并。
   * 还有未决定的冲突时返回 null。
   */
  export function resolveRestoreRetry(
    requested: readonly string[],
    previousOverwrite: readonly string[],
    conflicts: readonly DiscardRestoreConflict[],
    decisions: ReadonlyMap<string, ConflictDecision>,
  ): { paths: string[]; overwrite: string[]; skipped: string[] } | null {
    if (conflicts.some((conflict) => !decisions.has(conflict.path))) return null;
    const skipped = conflicts.filter((conflict) => decisions.get(conflict.path) === "skip").map((conflict) => conflict.path);
    const skip = new Set(skipped);
    const overwrite = new Set(previousOverwrite);
    for (const conflict of conflicts) {
      if (decisions.get(conflict.path) === "overwrite") overwrite.add(conflict.path);
    }
    const paths = requested.filter((path) => !skip.has(path));
    return { paths, overwrite: [...overwrite].filter((path) => paths.includes(path)), skipped };
  }
</script>

<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import type { DiscardBackup, DiscardBackupFile, DiscardRestoreResult, OpenedRepository, StatusSnapshot } from "../types";
  import { BUSY_REASON, formatBytes, relativeTime } from "../ui";
  import EmptyState from "./EmptyState.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * 最近放弃（R17）：列出放弃前留下的备份，可整次恢复或按文件恢复。
   * 恢复前后端会核对每个文件「放弃后」的状态：之后又有改动的文件作为冲突返回且整批不写入，
   * 这里逐个让用户选择覆盖或跳过，确认后再带着选择重试。恢复不会推送，也不会删除备份。
   */
  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onNotice?: (message: string) => void;
    onGeneration?: (generation: number) => void;
    /** 打开时展开并定位到这次放弃（例如放弃后提示里的「恢复」）。 */
    focusId?: string | null;
    /** 打开后立即恢复 focusId 的全部文件；有冲突时停在逐个确认。 */
    autoRestore?: boolean;
    unavailable?: string | null;
    dirtyPaths?: string[];
    onUndo?: (oid: string) => void;
    onReflog?: () => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    disabled,
    nextId,
    onClose,
    onSnapshot,
    onNotice,
    onGeneration,
    focusId = null,
    autoRestore = false,
    unavailable = null,
    dirtyPaths = [],
    onUndo,
    onReflog,
    returnFocus = null,
  }: Props = $props();

  let working = $state(false);
  let alive = true;
  onDestroy(() => { alive = false; });
  let branch = $derived(opened.snapshot.branch);
  let undoReason = $derived(disabled || working ? BUSY_REASON
    : !branch.headOid ? "还没有提交"
    : branch.detached ? "请先切换到分支"
    : opened.snapshot.files.some((file) => file.unmerged || file.staged !== "none") ? "请先处理冲突和已暂存的改动"
    : null);
  let recent = $state("正在读取操作记录…");
  async function readRecent() {
    try {
      const list = await api.reflogList(repository, currentGeneration(), nextId());
      if (!stillHere()) return;
      const entry = list.entries[0];
      recent = entry ? entry.oid.slice(0, 8) + " · " + entry.message : "没有可用记录";
    } catch (error) {
      if (stillHere()) recent = normalizeError(error).message;
    }
  }

  interface PendingRestore {
    generation: number;
    id: string;
    /** 请求恢复的路径（整次恢复时为清单内全部文件）。 */
    paths: string[];
    /** 之前已确认覆盖的路径。 */
    overwrite: string[];
    conflicts: DiscardRestoreConflict[];
    /** 之前轮次里已跳过的路径（汇总提示用）。 */
    skipped: string[];
  }

  let backups = $state<DiscardBackup[] | null>(null);
  let loading = $state(false);
  let failure = $state<{ code: string; message: string } | null>(null);
  let expanded = $state<Set<string>>(new Set());
  let workingKey = $state<string | null>(null);
  let pending = $state<PendingRestore | null>(null);
  let decisions = $state<Map<string, ConflictDecision>>(new Map());
  let restoreError = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let conflictsEl = $state<HTMLElement | null>(null);

  let blocked = $derived(disabled || working || loading);
  let blockedReason = $derived(disabled ? BUSY_REASON : working ? "正在恢复，完成后再试" : loading ? "正在读取最近放弃" : null);
  let undecided = $derived(pending ? pending.conflicts.filter((conflict) => !decisions.has(conflict.path)).length : 0);

  let seenGeneration = 0;
  /** 打开时所在仓库：仓库切换后结果不再应用。 */
  const repository = untrack(() => opened.summary.path);

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  function stillHere(): boolean {
    return alive && opened.summary.path === repository;
  }

  async function load(retried = false) {
    loading = true;
    failure = null;
    try {
      const next = await api.discardBackupsList(repository, currentGeneration(), nextId());
      if (!stillHere()) return;
      noteGeneration(next.generation);
      backups = next.backups;
      const known = new Set(next.backups.map((backup) => backup.id));
      const keep = new Set([...expanded].filter((id) => known.has(id)));
      if (keep.size === 0 && next.backups.length > 0) keep.add(focusId && known.has(focusId) ? focusId : next.backups[0].id);
      expanded = keep;
    } catch (error) {
      if (!stillHere()) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" && !retried) {
        loading = false;
        await load(true);
        return;
      }
      failure = { code: normalized.code, message: normalized.message };
    } finally {
      loading = false;
    }
  }

  function toggleExpanded(id: string) {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expanded = next;
  }

  /** 开始一次恢复：paths 为空表示整次恢复。 */
  async function restore(backup: DiscardBackup, paths: string[] | null) {
    if (blocked) return;
    pending = null;
    decisions = new Map();
    await run(backup.id, paths ?? backup.files.map((file) => file.path), paths === null, [], []);
  }

  /**
   * 发出恢复请求。whole 表示整次恢复：首轮不带 paths，后端同时报告清单里未备份的文件。
   * 有冲突时停下来等用户逐个决定；成功后刷新快照与列表。
   */
  async function run(id: string, paths: string[], whole: boolean, overwrite: string[], skippedBefore: string[], retried = false) {
    if (!stillHere() || unavailable || disabled) return;
    const dirty = paths.find((path) => dirtyPaths.includes(path));
    if (dirty) {
      restoreError = dirty + " 有未保存的编辑，请先保存或放弃草稿。";
      return;
    }
    working = true;
    workingKey = whole ? `${id}:*` : paths.length === 1 ? `${id}:${paths[0]}` : `${id}:+`;
    restoreError = null;
    notice = null;
    try {
      const result = await api.discardBackupRestore(repository, id, whole ? null : paths, overwrite, currentGeneration(), nextId());
      if (!stillHere()) return;
      noteGeneration(result.generation);
      if (result.conflicts.length > 0) {
        pending = { id, generation: result.generation, paths, overwrite, conflicts: result.conflicts, skipped: skippedBefore };
        decisions = new Map();
        // 先解除忙碌态，冲突区的按钮才可聚焦。
        working = false;
        workingKey = null;
        await tick();
        // 点击的恢复按钮已随列表一起卸下：把焦点交给冲突区的第一个操作，避免落到 body。
        conflictsEl?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
        return;
      }
      pending = null;
      decisions = new Map();
      onSnapshot(result.snapshot);
      const message = restoredMessage(result, skippedBefore);
      notice = message;
      onNotice?.(message);
      await load();
    } catch (error) {
      if (!stillHere()) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" && overwrite.length) {
        pending = null;
        decisions = new Map();
        restoreError = "仓库状态已改变，覆盖选择已清除，请重新核对后恢复。";
        return;
      }
      if (normalized.code === "stale" && !retried) {
        working = false;
        await run(id, paths, whole, overwrite, skippedBefore, true);
        return;
      }
      restoreError = normalized.message;
      if (normalized.code === "discard_backup_missing" || normalized.code === "discard_backup_expired") {
        pending = null;
        await load();
      }
    } finally {
      working = false;
      workingKey = null;
    }
  }

  function restoredMessage(result: DiscardRestoreResult, skippedBefore: string[]): string {
    const parts = [result.restored.length > 0 ? `已恢复 ${result.restored.length} 个文件` : "没有恢复任何文件"];
    if (skippedBefore.length > 0) parts.push(`跳过 ${skippedBefore.length} 个有新改动的文件`);
    if (result.skipped.length > 0) parts.push(`${result.skipped.length} 个文件当时没有备份，无法恢复`);
    return `${parts.join("，")}。`;
  }

  function decide(path: string, decision: ConflictDecision) {
    const next = new Map(decisions);
    next.set(path, decision);
    decisions = next;
  }

  function decideAll(decision: ConflictDecision) {
    if (!pending) return;
    decisions = new Map(pending.conflicts.map((conflict) => [conflict.path, decision]));
  }

  async function continueRestore() {
    const current = pending;
    if (!current || blocked) return;
    const retry = resolveRestoreRetry(current.paths, current.overwrite, current.conflicts, decisions);
    if (!retry) return;
    const skipped = [...current.skipped, ...retry.skipped];
    if (retry.paths.length === 0) {
      pending = null;
      decisions = new Map();
      notice = "冲突文件都已跳过，没有恢复任何文件。";
      return;
    }
    if (current.generation !== currentGeneration()) {
      pending = null;
      decisions = new Map();
      restoreError = "仓库状态已改变，覆盖选择已清除，请重新核对后恢复。";
      return;
    }
    await run(current.id, retry.paths, false, retry.overwrite, skipped);
  }

  function cancelConflicts() {
    if (working) return;
    pending = null;
    decisions = new Map();
    notice = "已取消恢复，没有写入任何文件。";
  }

  function when(seconds: number): string {
    if (!seconds) return "";
    const date = new Date(seconds * 1000);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function expiresText(seconds: number): string {
    const left = seconds - Date.now() / 1000;
    if (left <= 0) return "已过期";
    const days = Math.floor(left / 86400);
    if (days >= 1) return `${days} 天后过期`;
    const hours = Math.max(1, Math.floor(left / 3600));
    return `${hours} 小时后过期`;
  }

  function fileNote(file: DiscardBackupFile): string {
    if (file.untracked) return "未跟踪";
    if (!file.hasWorktree && file.hasIndex) return "仅暂存区";
    if (!file.hasWorktree) return "放弃前已删除";
    return file.hasIndex ? "工作区与暂存区" : "工作区";
  }

  onMount(() => {
    void (async () => {
      if (!unavailable) await load();
      if (!stillHere()) return;
      if (onReflog && !autoRestore) void readRecent();
      if (!autoRestore || !focusId || !backups) return;
      const target = backups.find((backup) => backup.id === focusId);
      if (target) await restore(target, null);
      else restoreError = "这次放弃的备份已过期或不存在，无法恢复。";
    })();
  });
</script>

<Modal
  title={onUndo ? "撤销与恢复" : "最近放弃"}
  titleId="discard-backups-title"
  icon="undo"
  size="lg"
  task="discard-backups"
  description={`放弃文件修改前留下的备份。${DISCARD_BACKUP_RETENTION}；${DISCARD_BACKUP_SIZE_LIMIT}。可以整次恢复，也可以只恢复其中的文件；恢复不会推送。`}
  locked={working}
  lockedAction="恢复"
  {returnFocus}
  {onClose}
>
  {#if onUndo && onReflog && !pending && !autoRestore}
    <section class="recovery-options" aria-label="提交与操作记录">
      <div>
        <strong>最近提交 · {branch.name ?? "HEAD"} {branch.headOid?.slice(0, 8) ?? ""}</strong>
        <span>{undoReason ?? "先核对远程。仅撤销未推送的普通提交，改动保留在暂存区。"}</span>
        <button type="button" class="btn btn-secondary btn-sm" disabled={!!undoReason}
          title={undoReason ?? "核对传播状态并预览，不立即撤销"}
          onclick={() => branch.headOid && onUndo?.(branch.headOid)}>核对并预览撤销</button>
      </div>
      <div>
        <strong title={recent}>操作记录 · {recent}</strong>
        <span>通过 reflog 选择历史位置，预览分支移动和文件影响后再恢复。</span>
        <button type="button" class="btn btn-secondary btn-sm" disabled={disabled || working}
          title={disabled || working ? BUSY_REASON : "查看操作记录并选择恢复目标"}
          onclick={() => onReflog?.()}>查看操作记录</button>
      </div>
    </section>
    <strong class="recovery-section-title">最近放弃 · 文件备份</strong>
  {/if}
  {#if unavailable}
    <p class="hint">{unavailable}</p>
  {:else if pending}
    <section class="restore-conflicts" aria-labelledby="restore-conflicts-title" data-restore-conflicts bind:this={conflictsEl}>
      <div class="callout warn" role="alert">
        <Icon name="alert" size={15} />
        <span id="restore-conflicts-title">
          {pending.conflicts.length} 个文件在放弃后又有变化，还没有恢复任何文件。逐个选择覆盖当前内容或跳过它。
        </span>
      </div>
      <div class="restore-conflicts-bar">
        <span>{undecided > 0 ? `还有 ${undecided} 个未选择` : "都已选择"}</span>
        <span class="spacer"></span>
        <button type="button" class="btn btn-ghost btn-sm" disabled={working} title={working ? "正在恢复，完成后再试" : "所有冲突文件都保留现在的内容，不恢复"} onclick={() => decideAll("skip")}>全部跳过</button>
        <button type="button" class="btn btn-ghost btn-sm" disabled={working} title={working ? "正在恢复，完成后再试" : "所有冲突文件都用备份覆盖现在的内容"} onclick={() => decideAll("overwrite")}>全部覆盖</button>
      </div>
      <ul class="list-box restore-conflict-list" aria-label="恢复冲突">
        {#each pending.conflicts as conflict (conflict.path)}
          {@const decision = decisions.get(conflict.path)}
          <li class="list-row restore-conflict" data-conflict-path={conflict.path}>
            <span class="lr-main">
              <span class="lr-title mono" title={conflict.path}>{conflict.path}</span>
              <span class="lr-sub">{conflictReason(conflict)}</span>
            </span>
            <span class="segmented restore-choice" role="group" aria-label={`${conflict.path} 的处理方式`}>
              <button
                type="button"
                aria-pressed={decision === "overwrite"}
                disabled={working}
                title={working ? "正在恢复，完成后再试" : "用备份覆盖这个文件现在的内容"}
                onclick={() => decide(conflict.path, "overwrite")}
              >覆盖</button>
              <button
                type="button"
                aria-pressed={decision === "skip"}
                disabled={working}
                title={working ? "正在恢复，完成后再试" : "保留这个文件现在的内容，不恢复它"}
                onclick={() => decide(conflict.path, "skip")}
              >跳过</button>
            </span>
          </li>
        {/each}
      </ul>
      <p class="hint">覆盖会用备份替换这个文件现在的内容（含暂存区），现在的改动不会再保留。</p>
    </section>
  {:else if loading && !backups}
    <EmptyState kind="loading" title="正在读取最近放弃…" compact />
  {:else if failure && !backups}
    <EmptyState
      kind="error"
      title={failure.code === "remote_upgrade_required" ? "远端组件需要升级" : "读取最近放弃失败"}
      description={failure.message}
      action={failure.code === "remote_upgrade_required" ? null : { label: "重新读取", icon: "refresh", run: () => void load() }}
      compact
    />
  {:else if backups && backups.length === 0}
    <EmptyState
      title="最近没有放弃的改动"
      description={`放弃文件修改前会自动备份。${DISCARD_BACKUP_RETENTION}；过期或被清理的备份不再列出。`}
      icon="check-circle"
      compact
    />
  {:else if backups}
    <ul class="discard-backups" aria-label="最近放弃的改动">
      {#each backups as backup (backup.id)}
        {@const open = expanded.has(backup.id)}
        <li class="discard-backup" class:focus={backup.id === focusId} data-backup-id={backup.id}>
          <div class="discard-backup-head">
            <button
              type="button"
              class="discard-backup-toggle"
              aria-expanded={open}
              aria-controls={`discard-backup-${backup.id}`}
              onclick={() => toggleExpanded(backup.id)}
            >
              <Icon name={open ? "chevron-down" : "chevron-right"} size={13} />
              <span class="discard-backup-when" title={when(backup.createdAt)}>{relativeTime(backup.createdAt)}放弃</span>
              <span class="discard-backup-count">{backup.files.length} 个文件</span>
              {#if (backup.skipped?.length ?? 0) > 0}
                <span class="discard-backup-skipped" title={`这些文件当时超出单次 ${DISCARD_BACKUP_MAX_MIB} MiB 上限或不是普通文件，没有备份`}>{backup.skipped?.length} 个未备份</span>
              {/if}
              <span class="discard-backup-expiry">{expiresText(backup.expiresAt)}</span>
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              disabled={blocked}
              title={blockedReason ?? `恢复这次放弃的全部 ${backup.files.length} 个文件`}
              data-restore-all
              onclick={() => void restore(backup, null)}
            >
              {#if workingKey === `${backup.id}:*`}<span class="spinner"></span>{:else}<Icon name="undo" size={13} />{/if}
              恢复全部
            </button>
          </div>
          {#if open}
            <ul class="discard-backup-files" id={`discard-backup-${backup.id}`} aria-label="这次放弃的文件">
              {#each backup.files as file (file.path)}
                <li class="discard-backup-file">
                  <span class="lr-main">
                    <span class="lr-title mono" title={file.path}>{file.path}</span>
                    <span class="lr-sub">{fileNote(file)}{#if file.hasWorktree && file.size > 0} · {formatBytes(file.size)}{/if}</span>
                  </span>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    disabled={blocked}
                    aria-label={`恢复 ${file.path}`}
                    title={blockedReason ?? "只恢复这个文件"}
                    onclick={() => void restore(backup, [file.path])}
                  >
                    {#if workingKey === `${backup.id}:${file.path}`}<span class="spinner"></span>{:else}<Icon name="undo" size={13} />{/if}
                    恢复
                  </button>
                </li>
              {/each}
              {#each backup.skipped ?? [] as path (path)}
                <li class="discard-backup-file skipped">
                  <span class="lr-main">
                    <span class="lr-title mono" title={path}>{path}</span>
                    <span class="lr-sub">过大或不是普通文件，当时没有备份，无法恢复</span>
                  </span>
                </li>
              {/each}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if notice && !restoreError}
    <div class="callout info" role="status">
      <Icon name="info" size={15} />
      <span>{notice}</span>
    </div>
  {/if}
  {#if restoreError}
    <div class="callout error" role="alert">
      <Icon name="alert-circle" size={15} />
      <span>{restoreError}</span>
    </div>
  {/if}

  {#snippet footer()}
    {#if pending}
      <button type="button" class="btn btn-secondary" disabled={working} title={working ? "正在恢复，完成后再试" : undefined} onclick={cancelConflicts}>取消恢复</button>
      <span class="spacer"></span>
      <button
        type="button"
        class="btn btn-primary"
        disabled={blocked || undecided > 0}
        title={blockedReason ?? (undecided > 0 ? `还有 ${undecided} 个冲突文件没有选择` : undefined)}
        data-restore-continue
        onclick={() => void continueRestore()}
      >
        {#if working}<span class="spinner"></span>{:else}<Icon name="undo" size={14} />{/if}
        继续恢复
      </button>
    {:else}
      <button type="button" class="btn btn-ghost" disabled={blocked} title={blockedReason ?? undefined} onclick={() => void load()}>
        <Icon name="refresh" size={14} />重新读取
      </button>
      <span class="spacer"></span>
      <button type="button" class="btn btn-secondary" disabled={working} title={working ? "正在恢复，完成后才能关闭" : undefined} onclick={onClose}>关闭</button>
    {/if}
  {/snippet}
</Modal>

<style>
  .recovery-options {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-12);
    margin-bottom: var(--space-12);
  }
  .recovery-options > div {
    display: grid;
    grid-template-rows: auto 1fr auto;
    gap: var(--space-6);
    min-width: 0;
    padding: var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    font-size: var(--text-sm);
  }
  .recovery-options strong {
    color: var(--fg);
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .recovery-options span {
    color: var(--fg-muted);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }
  .recovery-options button {
    justify-self: start;
  }
  .recovery-section-title {
    color: var(--fg);
    font-size: var(--text-section-title);
    font-weight: var(--weight-semibold);
  }
  @container modal-body (max-width: 600px) {
    .recovery-options { grid-template-columns: minmax(0, 1fr); }
  }

  .discard-backups,
  .discard-backup-files {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .discard-backups {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    max-height: min(56vh, 460px);
    overflow: auto;
  }
  .discard-backup {
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    overflow: hidden;
  }
  .discard-backup.focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent-soft);
  }
  .discard-backup-head {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-8);
  }
  .discard-backup-toggle {
    display: flex;
    flex: 1;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
    padding: var(--space-4) var(--space-6);
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .discard-backup-toggle:hover {
    background: var(--hover);
  }
  .discard-backup-toggle:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .discard-backup-when {
    font-weight: var(--weight-semibold);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .discard-backup-count,
  .discard-backup-expiry {
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .discard-backup-expiry {
    margin-left: auto;
  }
  .discard-backup-skipped {
    display: inline-flex;
    align-items: center;
    height: var(--control-h-18);
    padding: 0 var(--space-6);
    border-radius: var(--radius-pill);
    background: var(--warning-soft);
    color: var(--warning-text);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .discard-backup-files {
    border-top: 1px solid var(--border);
  }
  .discard-backup-file {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-12);
  }
  .discard-backup-file + .discard-backup-file {
    border-top: 1px solid var(--border);
  }
  .discard-backup-file.skipped .lr-sub {
    color: var(--warning-text);
  }
  .restore-conflicts {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }
  .restore-conflicts-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .restore-conflict-list {
    max-height: min(44vh, 360px);
    overflow: auto;
  }
  .restore-conflict {
    gap: var(--space-8);
  }
  .restore-choice {
    flex: none;
  }
</style>
