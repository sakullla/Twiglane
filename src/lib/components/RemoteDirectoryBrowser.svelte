<script lang="ts" module>
  /** 面包屑：POSIX 从 `/` 起，Windows 从盘符（`C:/`）起；每一段都是可直接列出的绝对路径。 */
  export function remoteBreadcrumbs(path: string): { label: string; path: string }[] {
    const drive = /^([A-Za-z]:)\//.exec(path);
    const rootPath = drive ? drive[1] + "/" : "/";
    const crumbs = [{ label: drive ? drive[1] : "/", path: rootPath }];
    let current = rootPath;
    for (const part of path.slice(rootPath.length).split("/")) {
      if (!part) continue;
      current = current.endsWith("/") ? current + part : current + "/" + part;
      crumbs.push({ label: part, path: current });
    }
    return crumbs;
  }

  /** 目录下一级的绝对路径：只拼接，不解析 `..`。 */
  export function remoteChildPath(parent: string, name: string): string {
    return parent.endsWith("/") ? parent + name : parent + "/" + name;
  }

  /**
   * 新建仓库的路径还缺目录名时的提示：以 `/` 结尾（包括远端根目录 `/` 与 `C:/`）表示只选了父目录。
   * 返回空串表示可以新建。
   */
  export function remoteCreatePathReason(path: string): string {
    return path.trim().endsWith("/") ? "请在父目录后输入新仓库的目录名。" : "";
  }
</script>

<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { normalizeRemotePath } from "../remote-worktree";
  import type { RemoteDirectoryEntry, RemoteDirectoryListing } from "../types";
  import Icon from "./Icon.svelte";

  /**
   * 远端目录浏览面板（R10）：只读列目录，标出 Git 仓库与无权限目录。
   * - mode="open"：选中仓库（或当前目录）填入路径，也可直接打开；
   * - mode="parent"：克隆/新建时选择父目录。
   * 面板销毁即关闭浏览会话；连接未完成时销毁会取消建连并关闭迟到的会话。
   */
  let {
    hostId,
    hostRevision,
    mode = "open",
    initialPath = "",
    onSelect,
  }: {
    hostId: string;
    hostRevision: string;
    mode?: "open" | "parent";
    initialPath?: string;
    /** 选中一个绝对路径；open 为 true 时调用方随即打开它。 */
    onSelect: (path: string, open: boolean) => void;
    /** 外层路径行已有「收起浏览」，面板内不再重复放收起按钮；保留该参数以兼容调用方。 */
    onClose?: () => void;
  } = $props();

  let browseId = $state<string | null>(null);
  let connecting = $state(true);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let install = $state<{ version: string; size: number; confirmationId: string } | null>(null);
  let listing = $state.raw<RemoteDirectoryListing | null>(null);
  let selected = $state<string | null>(null);
  let showHidden = $state(false);
  let destroyed = false;
  const controller = new AbortController();

  const crumbs = $derived(listing ? remoteBreadcrumbs(listing.path) : []);
  const directories = $derived(listing ? listing.entries.filter((entry) => entry.isDir) : []);
  const fileCount = $derived(listing ? listing.entries.length - directories.length : 0);
  const selectedEntry = $derived(
    listing && selected ? directories.find((entry) => remoteChildPath(listing!.path, entry.name) === selected) ?? null : null,
  );
  /** 要填入的路径：选中的子目录优先，否则是当前目录。 */
  const chosenPath = $derived(selected ?? listing?.path ?? null);
  const chosenIsRepository = $derived(selectedEntry ? selectedEntry.isRepository : listing?.isRepository === true);

  async function connect(options: { allowInstall?: boolean; installConfirmation?: string } = {}) {
    connecting = true;
    error = null;
    try {
      const outcome = await api.openRemoteBrowse({ hostId, hostRevision }, { ...options, signal: controller.signal });
      if (destroyed) {
        if (outcome.kind === "browse") void api.closeRemoteBrowse(outcome.browseId);
        return;
      }
      if (outcome.kind === "install_required") {
        install = { version: outcome.version, size: outcome.size, confirmationId: outcome.confirmationId };
        return;
      }
      install = null;
      browseId = outcome.browseId;
      const start = normalizeRemotePath(initialPath);
      if (start) {
        // 预填路径不存在或不可读时退回主目录，并保留原因。
        if (!(await list(start, { quiet: true }))) {
          const reason = error;
          if (await list(null)) error = reason;
        }
      } else {
        await list(null);
      }
    } catch (failure) {
      if (!destroyed) error = normalizeError(failure).message;
    } finally {
      if (!destroyed) connecting = false;
    }
  }

  async function list(path: string | null, options: { quiet?: boolean } = {}): Promise<boolean> {
    const id = browseId;
    if (!id || loading || destroyed) return false;
    loading = true;
    try {
      const next = await api.listRemoteDirectory(id, path, showHidden);
      if (destroyed) return false;
      listing = next;
      selected = null;
      error = null;
      return true;
    } catch (failure) {
      if (destroyed) return false;
      const message = normalizeError(failure).message;
      error = options.quiet ? `无法打开 ${path ?? "主目录"}：${message}` : message;
      return false;
    } finally {
      if (!destroyed) loading = false;
    }
  }

  function enter(entry: RemoteDirectoryEntry) {
    if (!listing || !entry.readable) return;
    void list(remoteChildPath(listing.path, entry.name));
  }

  function choose(entry: RemoteDirectoryEntry) {
    if (!listing) return;
    const path = remoteChildPath(listing.path, entry.name);
    selected = selected === path ? null : path;
  }

  async function toggleHidden() {
    if (!listing || loading) return;
    const previous = showHidden;
    showHidden = !previous;
    if (!(await list(listing.path)) && !destroyed) showHidden = previous;
  }

  let listEl = $state<HTMLUListElement | null>(null);

  /**
   * 列表键盘操作：↑/↓ 在目录间移动焦点，→ 进入焦点所在目录，← 或 Backspace 回到上一级。
   * Enter/空格仍是按钮本身的「选中」。
   */
  function onListKeydown(event: KeyboardEvent) {
    if (!listing || loading) return;
    const buttons = [...(listEl?.querySelectorAll<HTMLButtonElement>(".remote-browser-name") ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? Math.min(buttons.length - 1, index + 1) : Math.max(0, index - 1);
      buttons[next]?.focus();
      return;
    }
    if (event.key === "ArrowRight" && index >= 0) {
      const entry = directories[index];
      if (entry?.readable) {
        event.preventDefault();
        enter(entry);
      }
      return;
    }
    if ((event.key === "ArrowLeft" || event.key === "Backspace") && listing.parent) {
      event.preventDefault();
      void list(listing.parent);
    }
  }

  function useChosen(open: boolean) {
    if (!chosenPath) return;
    onSelect(chosenPath, open);
  }

  onMount(() => {
    void connect();
  });

  onDestroy(() => {
    destroyed = true;
    controller.abort();
    const id = browseId;
    browseId = null;
    if (id) void api.closeRemoteBrowse(id);
  });
</script>

<section class="remote-browser" aria-label="浏览远端目录" data-remote-browser>
  <div class="remote-browser-bar">
    <button
      type="button"
      class="btn btn-ghost btn-sm"
      data-remote-browse-up
      title={listing?.parent ? "上一级：" + listing.parent + "（← 或 Backspace）" : "已经是最上层"}
      disabled={!listing?.parent || loading}
      onclick={() => listing?.parent && void list(listing.parent)}
    ><Icon name="arrow-up" size={13} />上一级</button>
    {#if listing?.home}
      <button
        type="button"
        class="icon-btn remote-browser-home"
        aria-label="主目录"
        title={loading ? "正在读取目录" : "回到主目录：" + listing.home}
        disabled={loading || listing.path === listing.home}
        onclick={() => listing?.home && void list(listing.home)}
      ><Icon name="folder" size={14} /></button>
    {/if}
    <nav class="remote-browser-crumbs" aria-label="远端路径">
      {#each crumbs as crumb, index (crumb.path)}
        {#if index > 1}<span class="remote-browser-sep" aria-hidden="true">/</span>{/if}
        <button
          type="button"
          class="remote-browser-crumb"
          aria-current={index === crumbs.length - 1 ? "location" : undefined}
          title={loading ? "正在读取目录" : crumb.path}
          disabled={loading}
          onclick={() => void list(crumb.path)}
        >{crumb.label}</button>
      {/each}
    </nav>
    <label class="remote-browser-hidden" title="显示以 . 开头的条目">
      <input
        type="checkbox"
        checked={showHidden}
        title={!listing ? "连接后才能切换" : loading ? "正在读取目录" : "显示以 . 开头的条目"}
        disabled={!listing || loading}
        onchange={toggleHidden}
      />
      <span>隐藏项</span>
    </label>
  </div>

  {#if connecting && !install}
    <p class="hint remote-browser-status" role="status"><span class="spinner"></span>正在连接主机并核对远端组件…</p>
  {:else if install}
    <div class="remote-browser-install" role="status">
      <p class="hint">
        浏览需要先在这台主机上安装 Twiglane 远端组件（{install.version}，{install.size} 字节）。传输需要你确认。
      </p>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        data-remote-browse-install
        title={connecting ? "正在传输并安装远端组件" : "确认后才会向这台主机传输并安装组件"}
        disabled={connecting}
        onclick={() => install && void connect({ allowInstall: true, installConfirmation: install.confirmationId })}
      >{connecting ? "正在安装…" : "确认安装并浏览"}</button>
    </div>
  {/if}

  {#if error}
    <p class="hint remote-browser-error" role="alert" data-remote-browse-error>{error}</p>
  {/if}

  {#if listing}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <ul class="remote-browser-list" class:loading aria-label="远端目录" aria-busy={loading} bind:this={listEl} onkeydown={onListKeydown}>
      {#each directories as entry (entry.name)}
        {@const path = remoteChildPath(listing.path, entry.name)}
        <li
          class="remote-browser-row"
          class:selected={selected === path}
          class:unreadable={!entry.readable}
          data-remote-entry={entry.name}
        >
          <button
            type="button"
            class="remote-browser-name"
            aria-pressed={selected === path}
            title={entry.readable ? "单击选中，双击或按 → 进入" : entry.reason ?? "无法读取"}
            disabled={loading}
            onclick={() => choose(entry)}
            ondblclick={() => enter(entry)}
          >
            <span class="remote-browser-icon" class:repo={entry.isRepository} aria-hidden="true">
              <Icon name={!entry.readable ? "alert" : entry.isRepository ? "branch" : "folder"} size={14} />
            </span>
            <span class="remote-browser-label">{entry.name}</span>
            {#if entry.isRepository}<span class="remote-browser-tag" data-remote-repo-tag>Git 仓库</span>{/if}
            {#if !entry.readable}<span class="remote-browser-reason" data-remote-unreadable>{entry.reason ?? "无法读取"}</span>{/if}
          </button>
          <button
            type="button"
            class="icon-btn remote-browser-enter"
            aria-label={"进入 " + entry.name}
            title={entry.readable ? "进入这个目录" : entry.reason ?? "无法读取"}
            disabled={!entry.readable || loading}
            onclick={() => enter(entry)}
          ><Icon name="chevron-right" size={14} /></button>
        </li>
      {:else}
        <li class="remote-browser-empty">这里没有子目录。</li>
      {/each}
    </ul>
    <p class="hint remote-browser-meta">
      {#if listing.truncated}结果已截断，最多显示 {listing.limit} 项。可直接输入更深的路径。{/if}
      {#if fileCount > 0}{fileCount} 个文件未列出。{/if}
      {#if listing.hiddenCount > 0 && !showHidden}{listing.hiddenCount} 个隐藏项。{/if}
    </p>
    <div class="remote-browser-actions">
      <span class="remote-browser-chosen" title={chosenPath ?? undefined}>
        <span class="remote-browser-chosen-label">{selected ? "已选" : "当前"}</span>
        {#if chosenIsRepository}<Icon name="branch" size={12} />{/if}
        <span class="truncate">{chosenPath}</span>
      </span>
      {#if mode === "parent"}
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-remote-browse-use
          title={loading ? "正在读取目录" : "把所选目录（未选时为当前目录）填为父目录"}
          disabled={!chosenPath || loading}
          onclick={() => useChosen(false)}
        >选为父目录</button>
      {:else}
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-remote-browse-use
          title={loading ? "正在读取目录" : "把所选目录（未选时为当前目录）填入路径"}
          disabled={!chosenPath || loading}
          onclick={() => useChosen(false)}
        >填入路径</button>
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-remote-browse-open
          title={loading ? "正在读取目录" : chosenIsRepository ? "打开这个仓库" : "所选目录不是 Git 仓库"}
          disabled={!chosenPath || !chosenIsRepository || loading}
          onclick={() => useChosen(true)}
        >打开此仓库</button>
      {/if}
    </div>
  {/if}
</section>
