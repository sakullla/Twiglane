<script lang="ts">
  import { onDestroy } from "svelte";
  import { api } from "../api";
  import type { ProjectLocation } from "../batch-sync";
  import { normalizeError } from "../errors";
  import { changeLabel } from "../labels";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import type { FileChange, HistoryCommit, WorktreeItem } from "../types";
  import { relativeTime } from "../ui";
  import { trackingLabel } from "../overview";
  import { checkoutKey } from "../workspaces";
  import Icon from "./Icon.svelte";

  interface Props {
    row: ProjectLocation;
    status?: WorktreeItem;
    error?: string;
    blockedReason?: string | null;
    unverified?: boolean;
    onAcknowledge?: () => void;
    nextId: () => number;
    busy: boolean;
    current: boolean;
    /** 列表存在批量勾选时弱化详情里的主按钮，避免与底部批量操作按钮争抢视觉焦点。 */
    demotePrimary?: boolean;
    onClose: () => void;
    onOpen: () => void;
    onRefresh: () => void;
    onManage: () => void;
    onFetch: () => void;
    onFastForward: () => void;
    onReveal?: (row: ProjectLocation) => void;
    onOpenTerminal?: (row: ProjectLocation) => void;
    onCopyPath?: (row: ProjectLocation) => void;
    onOpenFile?: (row: ProjectLocation, filePath: string) => void;
  }

  let {
    row, status: inputStatus, error, nextId, busy, current,
    demotePrimary = false,
    blockedReason, unverified = false, onAcknowledge,
    onClose, onOpen, onRefresh, onManage, onFetch, onFastForward,
    onReveal, onOpenTerminal, onCopyPath, onOpenFile,
  }: Props = $props();

  const busyReason = $derived(busy ? "当前操作尚未完成，请稍候。" : undefined);
  const previewReason = $derived(busyReason || blockedReason || (unverified ? "请先在单仓核对上次写入结果" : undefined));
  const remote = $derived(Boolean(row.projectHostId) || isRemoteRepositoryKey(row.path));
  const unbound = $derived(!row.path || (isRemoteRepositoryKey(row.path) && !row.projectHostId));
  const status = $derived(row.path && inputStatus && checkoutKey(inputStatus.path) === checkoutKey(row.path)
    ? inputStatus : undefined);
  const missing = $derived(status?.missing || status?.status === "missing");
  const available = $derived(!unbound && !missing);
  const ready = $derived(available && !error && status?.status === "ready");
  const diverged = $derived(Boolean(status?.ahead && status.behind));
  const conflict = $derived(Boolean(status?.conflicted));
  const changes = $derived(Boolean(status?.dirty || conflict));
  const incoming = $derived(ready && status?.branch && status.upstream && status.ahead === 0
    && (status.behind ?? 0) > 0 && status.dirty === false && !conflict);
  const problem = $derived(error || status?.note || (unbound ? "尚未关联此主机或仓库位置。"
    : missing ? "原目录已移动或删除。"
    : remote ? "尚未核对 SSH 工作树。连接后将读取上方主机和路径的状态。"
    : "尚未读取工作区状态。"));

  let copied = $state("");
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let copyRequest = 0;

  async function copyPath() {
    if (onCopyPath) {
      onCopyPath(row);
      copied = "已复制路径";
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => copied = "", 2200);
      return;
    }
    const serial = ++copyRequest;
    const original = row;
    let message: string;
    try {
      await navigator.clipboard.writeText(original.displayPath);
      message = "已复制路径";
    } catch {
      message = "复制失败，可选中路径手动复制";
    }
    if (serial !== copyRequest || row.key !== original.key) return;
    copied = message;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copied = "", 2200);
  }
  onDestroy(() => {
    copyRequest++;
    clearTimeout(copyTimer);
  });

  const limit = 8;
  type Detail =
    | { kind: "loading" }
    | { kind: "files"; items: FileChange[]; total: number }
    | { kind: "commits"; items: HistoryCommit[]; total: number }
    | { kind: "warning"; message: string };
  let detail = $state.raw<Detail | null>(null);

  // 预览只读，提供未打开仓库的代次。详情不复用执行令牌，也不切换当前仓库。
  async function readLocal(path: string, item: WorktreeItem, cancelled: () => boolean): Promise<Detail | null> {
    const session = await api.projectBatchSession(path);
    const stale: Detail = { kind: "warning", message: "仓库状态已变化，请重新核对。" };
    try {
      if (cancelled()) return null;
      const plan = await session.preview(false, nextId());
      if (cancelled()) return null;
      if (item.dirty || item.conflicted) {
        const snapshot = await api.refreshStatus(path, plan.generation, nextId());
        if (snapshot.generation !== plan.generation || snapshot.branch.name !== item.branch ||
            !snapshot.files.length || (item.changed != null && item.changed !== snapshot.files.length)) return stale;
        const conflicts = snapshot.files.filter(file => file.unmerged);
        if (item.conflicted != null && item.conflicted !== conflicts.length) return stale;
        const first = conflicts.slice(0, limit);
        for (const file of snapshot.files) {
          if (first.length >= limit) break;
          if (!file.unmerged) first.push(file);
        }
        return { kind: "files", items: first, total: snapshot.files.length };
      }
      if (plan.branch !== item.branch || plan.upstream !== item.upstream) return stale;
      if (plan.blocker) return { kind: "warning", message: plan.blocker };
      if (plan.commits.length !== item.behind || !plan.targetOid || !plan.token) return stale;
      return { kind: "commits", items: plan.commits.slice(0, limit), total: plan.commits.length };
    } finally {
      await session.close();
    }
  }

  $effect(() => {
    const path = row.path;
    const item = status;
    detail = null;
    // 只对停止浏览后的本机行补读，避免用同路径本机目录代替 SSH 或过期位置。
    if (!path || remote || busy || !ready || !item || unverified || !(changes || incoming)) return;
    let cancelled = false;
    detail = { kind: "loading" };
    const timer = setTimeout(async () => {
      try {
        const result = await readLocal(path, item, () => cancelled);
        if (!cancelled) detail = result;
      } catch (failure) {
        if (!cancelled) detail = { kind: "warning", message: normalizeError(failure).message };
      }
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  function fileLabel(file: FileChange) {
    if (file.unmerged) return "冲突";
    if (file.untracked) return "未跟踪";
    return changeLabel(file.unstaged) ?? changeLabel(file.staged) ?? "变更";
  }
</script>

{#snippet pathText(path: string)}
  <bdi class="mono">{#each path.split("/") as part, index}{#if index}/<wbr />{/if}{part}{/each}</bdi>
{/snippet}

<aside class="inspector" aria-label={"仓库详情 " + row.name}>
  <header>
    <span class="mark">
      <Icon name={remote ? "cloud" : status?.linked ? "layers" : "folder-open"} size={18} />
    </span>
    <div class="identity">
      <h3>{row.name}</h3>
      <p>{row.host}{status?.linked ? " · 附属工作树" : ""}{current ? " · 当前" : ""}</p>
    </div>
    <button type="button" class="icon-btn sm" aria-label="关闭详情" title="关闭详情" onclick={onClose}>
      <Icon name="x" size={15} />
    </button>
  </header>
  {#key row.key}
    <div class="body">
      <div class="path">
        <p class="mono">{@render pathText(row.displayPath)}</p>
      </div>
      <div class="quick-actions" role="toolbar" aria-label="仓库快捷操作" data-inspector-quick-actions>
        <button type="button" class="btn btn-ghost btn-xs quick-btn" title="复制路径" aria-label="复制仓库路径" onclick={() => void copyPath()}>
          <Icon name={copied === "已复制路径" ? "check" : "copy"} size={12} />
          <span>{copied === "已复制路径" ? "已复制" : "复制路径"}</span>
        </button>
        {#if onReveal && available && !remote}
          <button type="button" class="btn btn-ghost btn-xs quick-btn" disabled={busy} title={busyReason ?? "在系统文件管理器中显示"} aria-label="在文件管理器中显示" onclick={() => onReveal?.(row)}>
            <Icon name="folder-open" size={12} />
            <span>目录</span>
          </button>
        {/if}
        {#if onOpenTerminal && available}
          <button type="button" class="btn btn-ghost btn-xs quick-btn" disabled={busy} title={busyReason ?? "在终端中打开"} aria-label="在终端中打开" onclick={() => onOpenTerminal?.(row)}>
            <Icon name="terminal" size={12} />
            <span>终端</span>
          </button>
        {/if}
        {#if available && (ready || error)}
          <button type="button" class="btn btn-ghost btn-xs quick-btn" disabled={busy} title={busyReason ?? (error ? "重试读取仓库状态" : "刷新仓库状态")} aria-label={error ? "重试读取" : "刷新仓库状态"} onclick={onRefresh}>
            <Icon name="refresh" size={12} />
            <span>{error ? "重试" : "刷新"}</span>
          </button>
        {/if}
      </div>
      {#if copied}<p class="copy-result" role="status">{copied}</p>{/if}
      {#if unverified}
        <p class="notice" role="status"><Icon name="alert" size={14} />上次写入结果不明，请打开仓库核对。确认后才能再次加入批量操作。</p>
        {#if onAcknowledge && available}
          <button type="button" class="btn btn-secondary btn-sm btn-block acknowledge" disabled={busy} title={busyReason} onclick={onAcknowledge}>
            <Icon name="check" size={14} />已在单仓核对，重新读取{remote ? " SSH" : ""}
          </button>
        {/if}
      {/if}
      {#if available && (!remote || ready || current || unverified)}
        <button type="button" class="btn {demotePrimary ? 'btn-secondary' : 'btn-primary'} btn-sm btn-block open-repo-cta" disabled={busy} title={busyReason} onclick={onOpen}>
          {current ? "返回当前仓库" : conflict ? "打开仓库处理冲突" : "打开仓库"}
          <Icon name="arrow-right" size={14} />
        </button>
      {/if}

      {#if !ready || !status}
        <p class="notice" role="status"><Icon name="alert-circle" size={14} />{problem}</p>
        {#if !available}
          <button type="button" class="btn btn-secondary btn-block" disabled={busy} title={busyReason} onclick={onManage}>
            <Icon name="folder" size={14} />{unbound ? "管理项目关联" : "重新定位目录"}
          </button>
        {:else}
          <button type="button" class="btn btn-secondary btn-block" disabled={busy} title={busyReason} onclick={onRefresh}>
            <Icon name="refresh" size={14} />{remote ? "连接并核对 SSH" : "重新读取"}
          </button>
        {/if}
      {:else}
        <section>
          <div class="pair">
            <h4>分支状态</h4>
            {#if conflict}
              <strong class="danger"><Icon name="alert" size={13} />{status.conflicted} 个冲突</strong>
            {:else if status.dirty === false}
              <strong><Icon name="check" size={13} />干净</strong>
            {:else}
              <strong class="warning">{status.dirty && status.changed != null ? status.changed + " 个改动" : "改动未知"}</strong>
            {/if}
          </div>
          <div class="tracking">
            <div class="line mono"><Icon name="branch" size={14} />{status.branch ?? status.detached ?? "未检出分支"}</div>
            <div class="pair">
              <span class="mono">{status.upstream ?? "无上游"}</span>
              {#if status.upstream}
                <strong class="sync" title="本地记录 · ↑ 待推送 · ↓ 待拉取">{trackingLabel(status)}</strong>
              {/if}
            </div>
          </div>
          <div class="pair">
            <p class:warning={status.remoteCheckStale} title={status.remoteCheckedAtMs ? new Date(status.remoteCheckedAtMs).toLocaleString() : ""}>
              {status.remoteCheckedAtMs ? "远程核对 · " + relativeTime(status.remoteCheckedAtMs / 1000) : "远程未核对"}{status.remoteCheckStale ? "（已过期）" : ""}
            </p>
            <button type="button" class="btn btn-ghost btn-sm" disabled={!!previewReason} title={previewReason} onclick={onFetch}>
              <Icon name="cloud-download" size={14} />预览获取
            </button>
          </div>
          {#if !status.upstream}
            <p>请在单仓中发布或关联上游分支。</p>
          {:else if diverged}
            <p class="warning">分支已分叉，请在单仓中选择整合方式。</p>
          {:else if incoming && detail?.kind !== "warning"}
            <button type="button" class="btn btn-secondary btn-block" disabled={!!previewReason || detail?.kind === "loading"} title={previewReason ?? (detail?.kind === "loading" ? "正在核对提交" : undefined)} onclick={onFastForward}>
              <Icon name="arrow-right" size={14} />预览快进 {status.behind} 条提交
            </button>
          {:else if changes && status.behind}
            <p>请先在单仓中处理本地改动。</p>
          {:else if status.ahead === 0 && status.behind === 0}
            <p>与本地记录的上游一致。</p>
          {:else if status.ahead == null || status.behind == null}
            <p>上游差异尚未核对，请先获取。</p>
          {/if}
        </section>
        {#if remote && changes}
          <section>
            <h4>工作区改动</h4>
            <p>已暂存 {status.staged ?? "?"} · 未暂存 {status.unstaged ?? "?"} · 未跟踪 {status.untracked ?? "?"}</p>
            <p>打开仓库查看 SSH 文件明细。</p>
          </section>
        {/if}
        {#if detail?.kind === "loading"}
          <p role="status">正在读取详情…</p>
        {:else if detail?.kind === "warning"}
          <p class="notice" role="status"><Icon name="alert-circle" size={14} />{detail.message}</p>
          <button type="button" class="btn btn-secondary btn-block" disabled={busy} title={busyReason} onclick={onRefresh}>
            <Icon name="refresh" size={14} />重新核对
          </button>
        {:else if detail}
          <section>
            <h4>{detail.kind === "files" ? "工作区改动" : "待拉取提交"} · {detail.total}</h4>
            {#if detail.kind === "files"}
              {#each detail.items as file}
                {#if onOpenFile}
                  <button
                    type="button"
                    class="line file-link"
                    data-inspector-file={file.path}
                    aria-label={`${fileLabel(file)} ${file.path}`}
                    disabled={busy}
                    title={busyReason ?? `打开 ${row.name} 并定位到 ${file.path}`}
                    onclick={() => onOpenFile?.(row, file.path)}
                  >
                    <strong class:danger={file.unmerged}>{fileLabel(file)}</strong>
                    <span class="file-link-path">{@render pathText(file.path)}</span>
                    <span class="file-link-arrow" aria-hidden="true"><Icon name="arrow-right" size={12} /></span>
                  </button>
                {:else}
                  <div class="line">
                    <strong class:danger={file.unmerged}>{fileLabel(file)}</strong>
                    {@render pathText(file.path)}
                  </div>
                {/if}
              {/each}
            {:else}
              {#each detail.items as commit}
                <div class="commit">
                  {commit.summary || "（无说明）"}
                  <p><code class="mono">{commit.oid.slice(0, 8)}</code> · {commit.authorName}</p>
                </div>
              {/each}
            {/if}
            {#if detail.total > limit}<p>仅显示前 {limit} 项，打开仓库查看全部。</p>{/if}
          </section>
        {/if}
      {/if}
    </div>
  {/key}
</aside>

<style>
  .inspector {
    height: 100%;
    min-width: 0;
    display: flex;
    flex-direction: column;
    background: var(--surface-list);
    color: var(--fg);
    overflow-wrap: anywhere;
    font-size: var(--text-sm);
  }
  header, .pair, .line, .notice, strong {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }
  header { padding: var(--space-16) var(--space-16) var(--space-8); max-height: 40%; overflow: auto; }
  .mark {
    display: grid;
    place-items: center;
    flex: none;
    width: var(--control-h-32);
    height: var(--control-h-32);
    border-radius: var(--radius);
    color: var(--accent-text);
    background: var(--accent-soft);
  }
  .identity { min-width: 0; flex: 1; }
  h3, h4, p { margin: 0; }
  h3 { font-size: var(--text-lg); line-height: var(--leading-tight); }
  h4 { font-size: var(--text-base); }
  p { color: var(--fg-subtle); }
  .body { overflow: auto; padding: 0 var(--space-16) var(--space-16); }
  .path { display: flex; align-items: flex-start; gap: var(--space-4); margin-bottom: var(--space-6); }
  .path p { flex: 1; min-width: 0; user-select: text; white-space: pre-wrap; padding-top: var(--space-2); font-size: var(--text-xs); }
  .quick-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-4);
    margin-bottom: var(--space-10);
  }
  .quick-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    height: var(--control-h-24);
    padding: 0 var(--space-6);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    border: 1px solid var(--field-border);
    background: var(--surface);
    border-radius: var(--radius-sm);
  }
  .quick-btn:hover:not(:disabled) {
    border-color: var(--control-border-hover);
    color: var(--fg);
    background: var(--hover);
  }
  .quick-btn:focus-visible { outline: 2px solid var(--focus); outline-offset: -1px; }
  .copy-result, .acknowledge { margin-bottom: var(--space-8); }
  .copy-result { color: var(--accent-text); font-size: var(--text-xs); }
  .body, header { overscroll-behavior: contain; }
  .line bdi { user-select: text; text-wrap: pretty; }
  .file-link {
    width: 100%;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    padding: var(--space-4) var(--space-6);
    margin-inline: calc(var(--space-6) * -1);
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .file-link:hover:not(:disabled) { background: var(--hover); }
  .file-link:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  .file-link:disabled { cursor: not-allowed; opacity: var(--opacity-disabled); }
  .file-link-path { flex: 1 1 auto; min-width: 0; }
  .file-link-arrow {
    display: inline-flex;
    align-items: center;
    flex: none;
    color: var(--accent-text);
    opacity: 0;
    transition: opacity var(--duration-fast) var(--ease);
  }
  .file-link:hover:not(:disabled) .file-link-arrow,
  .file-link:focus-visible .file-link-arrow { opacity: 1; }
  section {
    display: grid;
    gap: var(--space-10);
    border-top: 1px solid var(--border);
    margin-top: var(--space-16);
    padding-top: var(--space-16);
    font-variant-numeric: tabular-nums;
  }
  .pair { justify-content: space-between; flex-wrap: wrap; }
  strong { gap: var(--space-4); font-weight: var(--weight-semibold); white-space: nowrap; flex: none; }
  .tracking {
    display: grid;
    gap: var(--space-8);
    background: var(--surface);
    border: 1px solid var(--border);
    padding: var(--space-12);
    border-radius: var(--radius);
  }
  .tracking .pair { color: var(--fg-muted); }
  .line, .notice { align-items: baseline; }
  .notice { margin: var(--space-12) 0; }
  .sync { color: var(--accent-text); }
  .danger { color: var(--danger-text); }
  .warning, .notice { color: var(--warning-text); }
  .commit { position: relative; padding-left: var(--space-16); }
  .commit::before {
    content: "";
    position: absolute;
    top: var(--space-6);
    left: 0;
    width: var(--space-6);
    height: var(--space-6);
    border-radius: 50%;
    background: var(--accent);
  }
</style>
