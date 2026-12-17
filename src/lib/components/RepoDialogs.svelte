<script lang="ts">
  import { CloneTasks, type CloneTask } from "../clone-task.svelte";
  import CloneProgress from "./CloneProgress.svelte";
  import { BUSY_REASON } from "../ui";
  import { api, pickDirectory } from "../api";
  import { normalizeError } from "../errors";
  import type { AppFailure, HttpCredential, OpenedRepository, RemoteInfo, StatusSnapshot } from "../types";
  import BranchDialog from "./BranchDialog.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import HttpAuthForm from "./HttpAuthForm.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  interface Props {
    mode: "clone" | "remote" | "branch" | null;
    opened: OpenedRepository | null;
    disabled: boolean;
    onClose: () => void;
    onBusy: (name: string | null) => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    /** 克隆成功：外壳可以先问完（例如处理未保存的编辑草稿）再决定打开还是只通知，窗口等它结束才收起。 */
    cloneTasks?: CloneTasks;
    onOpened: (repo: OpenedRepository, background?: boolean) => void | Promise<void>;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onOpenHistory: (query: string) => void;
    /** 分支分组。缺省开启。 */
    branchGroups?: boolean;
    /** 从被占用的分支打开另一个工作区。 */
    onOpenWorktree?: (repo: OpenedRepository) => void;
    /** 打开其他工作区之前的外壳关卡，返回 false 时不切换。 */
    beforeOpenWorktree?: (path: string) => Promise<boolean>;
    nextId: () => number;
    /** 读到或改动了远程列表：外壳据此更新同步菜单里的「推送到其他远程」。 */
    onRemotes?: (path: string, names: string[]) => void;
    /** 把当前分支推送到指定远程（不改上游）；有多个远程时在列表里提供入口。 */
    onPushTo?: (remote: string) => void;
    /** 分支窗口里删除远程分支遇到 HTTP(S) 认证失败：交给外壳就地登录并重试。 */
    onAuthRequired?: (
      failure: AppFailure,
      action: string,
      retry: (credential: HttpCredential) => Promise<AppFailure | null>,
    ) => boolean;
  }

  let {
    mode,
    opened,
    disabled,
    onClose,
    onBusy,
    onSnapshot,
    onOpened,
    cloneTasks = new CloneTasks(),
    onFailure,
    onNotice,
    onOpenHistory,
    branchGroups = true,
    onOpenWorktree,
    beforeOpenWorktree,
    nextId,
    onRemotes,
    onPushTo,
    onAuthRequired,
  }: Props = $props();

  let cloneUrl = $state("");
  let cloneParent = $state("");
  let cloneName = $state("");
  /** 克隆时同时初始化并检出子模块（`--recurse-submodules`）。缺省不勾选，与普通 `git clone` 一致。 */
  let cloneSubmodules = $state(false);
  /** 克隆窗口里的「更多选项」默认折叠，保持主表单简洁。 */
  let cloneMoreOpen = $state(false);
  /**
   * HTTP(S) 克隆被要求登录：就地展开用户名和密码（或访问令牌），用这组凭据重试。
   * 只对出错时的那个地址生效；改了地址就回到普通克隆。密码只留在内存里，关窗或成功后清掉。
   */
  let authPrompt = $state<{ url: string; message: string; retried: boolean } | null>(null);
  let authUser = $state("");
  let authPassword = $state("");
  let authRemember = $state(true);
  let authActive = $derived(authPrompt !== null && authPrompt.url === cloneUrl.trim());
  let authMissing = $derived(authActive && (!authUser.trim() || !authPassword));
  /** 克隆失败留在窗口里的原因：目标已有内容、目录名无效、Git 不可用等都在这里说明。 */
  let cloneError = $state<{ code: string; message: string } | null>(null);

  $effect(() => {
    if (mode !== "clone") {
      authPassword = "";
      cloneError = null;
      cloneMoreOpen = false;
    }
  });

  function isHttpUrl(url: string): boolean {
    return /^https?:\/\//i.test(url);
  }
  let remotes = $state<RemoteInfo[]>([]);
  let remoteName = $state("origin");
  let remoteUrl = $state("");
  let remoteNameInput = $state<HTMLInputElement | null>(null);
  let localBusy = $state(false);
  let cloneTask = $state.raw<CloneTask | null>(null);
  function hideClone() {
    if (cloneTask && !cloneTask.outcome) cloneTask.background = true;
    onClose();
  }
  let cloning = $state(false);
  /** 保存远程在途：结果未定，远程窗口不能关闭。读取远程时仍可关闭。 */
  let remoteWriting = $state(false);
  /** 后台克隆期间的远程读取：不走 run，否则结束时 onBusy(null) 会把克隆占着的写锁清掉。 */
  let quietReading = $state(false);
  /**
   * 远程列表的读取结果：只有真正读完才写入，写锁期间跳过的那次不算。
   * ok 为假时不再自动重读（失败也会释放锁，否则会循环），由「重试」清空。
   * generation 过期不算失败：readRemotes 内部跟上后重读一次，只有重读也失败才记 ok 为假。
   */
  let loaded = $state<{ key: string; ok: boolean } | null>(null);

  let blocked = $derived(disabled || localBusy);
  let remotesFailed = $derived(loaded?.key === opened?.summary.path && loaded?.ok === false);
  let remotesReady = $derived(loaded?.key === opened?.summary.path && loaded?.ok === true);

  /**
   * 名称与地址只在「远程」窗口里才有意义：每次打开、或开着窗口换了项目，都回到初始状态。
   * 上一个项目（或上一次）留下的地址不能带过来，否则保存时会写进当前项目。
   * 只看窗口和项目，不读 busy 状态：读取或保存在途时不清掉用户正在填的内容。
   */
  let formKey: string | null = null;
  $effect(() => {
    const key = mode === "remote" && opened ? opened.summary.path : null;
    if (key === formKey) return;
    formKey = key;
    remoteName = "origin";
    remoteUrl = "";
  });

  $effect(() => {
    // 这个组件常驻挂载：每次打开都要重新读。
    if (mode !== "remote" || !opened) {
      loaded = null;
      return;
    }
    if (loaded?.key === opened.summary.path || quietReading || (blocked && !cloning)) return;
    void loadRemotes();
  });

  async function run<T>(name: string, action: () => Promise<T>): Promise<T | undefined> {
    if (blocked) return undefined;
    localBusy = true;
    onBusy(name);
    try {
      return await action();
    } catch (error) {
      onFailure(normalizeError(error));
      return undefined;
    } finally {
      localBusy = false;
      onBusy(null);
    }
  }

  async function runClone<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (blocked) return undefined;
    cloning = true;
    try {
      return await run("clone", action);
    } finally {
      cloning = false;
    }
  }

  async function runRemoteWrite<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (blocked) return undefined;
    remoteWriting = true;
    try {
      return await run("remote", action);
    } finally {
      remoteWriting = false;
    }
  }

  async function readWhileCloning<T>(action: () => Promise<T>): Promise<T | undefined> {
    quietReading = true;
    try {
      return await action();
    } catch (error) {
      onFailure(normalizeError(error));
      return undefined;
    } finally {
      quietReading = false;
    }
  }

  async function chooseParent() {
    const path = await pickDirectory("选择克隆的父目录");
    if (path) {
      cloneParent = path;
      cloneError = null;
    }
  }

  /** 克隆失败时的下一步：原因已经在错误里，这里只补用户现在能做什么。 */
  function cloneNextStep(code: string): string {
    switch (code) {
      case "cancelled":
        return "请检查目标目录，确认没有残留文件后再重试。";
      case "clone_open":
        return "仓库已克隆，可以从“打开本地仓库”选择这个目录。";
      case "clone_destination":
        return "下一步：换一个目录名，或选择其他父目录后重试；已有文件不会被覆盖。";
      case "clone_name":
        return "下一步：修改目录名，不能为空、不能包含 / 或 \\，也不能以 - 开头。";
      case "invalid_path":
      case "path_missing":
      case "not_directory":
      case "path_unreadable":
      case "permission":
        return "下一步：检查父目录是否仍然存在、是可读文件夹，必要时重新选择父目录。";
      case "git_missing":
        return "下一步：在「设置 → 运行环境」重新检测，或选择可用的 Git 后重试。";
      case "auth":
        return "下一步：检查 SSH agent 或凭据是否可用；需要登录的 HTTP(S) 地址重新打开克隆窗口后可输入用户名和密码。";
      default:
        return "下一步：核对远程地址、父目录和目录名后重试；失败不会覆盖已有文件。";
    }
  }

  async function startClone() {
    const url = cloneUrl.trim();
    if (!url || !cloneParent) {
      onNotice("请填写远程地址，并选择一个已存在的父目录。");
      return;
    }
    cloneError = null;
    const credential: HttpCredential | null = authActive
      ? { username: authUser.trim(), password: authPassword, remember: authRemember }
      : null;
    if (blocked) return;
    const requestId = nextId();
    const name = cloneName.trim();
    const task = cloneTasks.start(`local:${requestId}`, "本机", name ? `${cloneParent}/${name}` : cloneParent, api);
    cloneTask = task;
    const result = await runClone(async () => {
      try {
        // 只在勾选时多带一个参数：不勾选的调用与以前完全一致。
        return cloneSubmodules
          ? await api.cloneRepository(url, cloneParent, name, requestId, credential, true)
          : await api.cloneRepository(url, cloneParent, name, requestId, credential);
      } catch (error) {
        const failure = normalizeError(error);
        task.background ||= mode !== "clone";
        task.fail(failure.code, `${failure.message} ${cloneNextStep(failure.code)}`);
        if (!task.background) cloneTasks.remove(task);
        cloneTask = null;
        // 窗口还开着、是 HTTP(S) 地址：不弹通知，就地引导输入凭据；收起窗口后照常走失败通知。
        if (failure.code === "auth" && isHttpUrl(url) && mode === "clone") {
          authPrompt = {
            url,
            retried: credential !== null,
            message: credential
              ? failure.message
              : "这个地址需要登录。输入用户名和密码（或访问令牌）后重新克隆。",
          };
          authPassword = "";
          return undefined;
        }
        // 窗口还开着：原因和下一步就留在当前入口，不额外弹一条容易错过的通知。
        if (mode === "clone") {
          cloneError = { code: failure.code, message: failure.message };
          return undefined;
        }
        // 后台任务保留结果，同时在通知里给出下一步。
        throw { ...failure, message: `${failure.message} ${cloneNextStep(failure.code)}` };
      }
    });
    if (!result) return;
    cloneError = null;
    authPrompt = null;
    authPassword = "";
    // 打开还是只通知由外壳决定：看用户是否已经收起窗口。
    task.background ||= task.cancelRequested || mode !== "clone";
    task.finish("completed", task.cancelRequested ? "取消前已克隆完成，仓库未自动切换。" : "", result.opened.summary.path);
    if (!task.background) cloneTasks.remove(task);
    cloneTask = null;
    if (task.cancelRequested && mode === "clone") onClose();
    if (task.background) await onOpened(result.opened, true);
    else await onOpened(result.opened);
    if (result.credentialNote) onNotice(result.credentialNote);
    // 收起后再次打开的可能是别的对话框，只关自己。
    if (mode === "clone" && !task.background) onClose();
  }

  /** 过期时用后端给的 generation 重读一次；成功后由 onSnapshot 让外壳跟上，再过期就按失败处理。 */
  async function readRemotes(path: string, generation: number) {
    try {
      return await api.remoteState(path, generation, nextId());
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined) throw failure;
      return api.remoteState(path, failure.generation, nextId());
    }
  }

  async function loadRemotes() {
    const current = opened;
    if (!current) return;
    const key = current.summary.path;
    const settle = (ok: boolean) => {
      if (mode === "remote") loaded = { key, ok };
    };
    const read = async () => {
      try {
        const state = await readRemotes(key, current.generation);
        settle(true);
        return state;
      } catch (error) {
        settle(false);
        throw error;
      }
    };
    const result = await (cloning ? readWhileCloning(read) : run("remote", read));
    if (!result || opened?.summary.path !== key) return;
    remotes = result.remotes;
    onRemotes?.(key, result.remotes.map((remote) => remote.name));
    onSnapshot(result.snapshot);
    if (!remoteName && result.remotes[0]) remoteName = result.remotes[0].name;
  }

  /** 重试会把按钮换成加载态：先把焦点放到常驻输入框，否则焦点掉到 body，Esc 就到不了 Modal。 */
  function retryLoad() {
    remoteNameInput?.focus();
    loaded = null;
  }

  function editRemote(remote: RemoteInfo) {
    remoteName = remote.name;
    remoteUrl = remote.fetchUrl.includes("[redacted]") ? "" : remote.fetchUrl;
  }

  async function saveRemote() {
    const current = opened;
    const name = remoteName.trim();
    const url = remoteUrl.trim();
    if (!current || !name || !url) {
      onNotice("请填写远程名称和地址。不要把令牌写进地址。");
      return;
    }
    const exists = remotes.some((item) => item.name === name);
    const result = await runRemoteWrite(() =>
      exists
        ? api.setRemoteUrl(current.summary.path, name, url, current.generation, nextId())
        : api.addRemote(current.summary.path, name, url, current.generation, nextId()),
    );
    if (!result) return;
    remotes = result.remotes;
    onRemotes?.(current.summary.path, result.remotes.map((remote) => remote.name));
    onSnapshot(result.snapshot);
    onNotice(exists ? `已更新远程 ${name}` : `已添加远程 ${name}`);
  }

  /* ---- 远程管理（R6）：每行「⋯」菜单里的重命名、推送地址与删除 ---- */

  /** 展开「⋯」菜单的远程；通过 Modal 外层的固定定位 ContextMenu 渲染，避免被 .list-box / .modal-card 的滚动容器裁切。 */
  let rowMenu = $state<{ remote: string; request: ContextMenuRequest; returnFocus: HTMLElement | null } | null>(null);
  /** 指针按下已展开的同一「⋯」按钮时记录远程名，避免 capture 阶段关闭后紧接着的 click 再次打开。 */
  let dismissingRowMenu: string | null = null;
  /** 行内重命名。 */
  let renaming = $state<{ from: string; value: string } | null>(null);
  /** 行内编辑推送地址。 */
  let pushEditing = $state<{ name: string; value: string } | null>(null);
  /** 删除确认：先读预览（将失去上游的分支），确认时原样带回让后端核对。 */
  let removing = $state<{ name: string; branches: string[] | null; generation: number; error: string | null } | null>(null);

  $effect(() => {
    if (mode !== "remote") {
      rowMenu = null;
      renaming = null;
      pushEditing = null;
      removing = null;
    }
  });

  function applyRemoteState(path: string, result: { remotes: RemoteInfo[]; snapshot: StatusSnapshot }) {
    if (opened?.summary.path !== path) return;
    remotes = result.remotes;
    onRemotes?.(path, result.remotes.map((remote) => remote.name));
    onSnapshot(result.snapshot);
  }

  function remoteMenuEntries(remote: RemoteInfo): ContextMenuEntry[] {
    const busyReason = blocked ? BUSY_REASON : undefined;
    return [
      {
        id: "rename",
        label: "重命名",
        icon: "pencil",
        title: "以它为上游的分支随之更新",
        disabledReason: busyReason,
        run: () => startRename(remote),
      },
      {
        id: "push-url",
        label: remote.pushUrl ? "修改或清除推送地址" : "设置推送地址",
        icon: "upload",
        title: "推送使用与获取不同的地址",
        disabledReason: busyReason,
        run: () => startPushUrl(remote),
      },
      { separator: true },
      {
        id: "remove",
        label: "删除…",
        icon: "trash",
        title: "先列出将失去上游的分支再确认",
        danger: true,
        disabledReason: busyReason,
        run: () => void startRemove(remote),
      },
    ];
  }

  function openRowMenu(remote: RemoteInfo, point: { x: number; y: number }, returnFocus: HTMLElement | null) {
    rowMenu = {
      remote: remote.name,
      returnFocus,
      request: {
        x: point.x,
        y: point.y,
        entries: remoteMenuEntries(remote),
        label: `${remote.name} 的更多操作`,
      },
    };
  }

  function toggleRowMenu(remote: RemoteInfo, anchor: HTMLElement) {
    if (dismissingRowMenu === remote.name) {
      dismissingRowMenu = null;
      rowMenu = null;
      return;
    }
    dismissingRowMenu = null;
    if (rowMenu?.remote === remote.name) {
      rowMenu = null;
      return;
    }
    const rect = anchor.getBoundingClientRect();
    openRowMenu(remote, { x: rect.right - 220, y: rect.bottom + 6 }, anchor);
  }

  function startRename(remote: RemoteInfo) {
    rowMenu = null;
    pushEditing = null;
    removing = null;
    renaming = { from: remote.name, value: remote.name };
  }

  async function submitRename() {
    const current = opened;
    const edit = renaming;
    if (!current || !edit) return;
    const next = edit.value.trim();
    if (!next || next === edit.from) {
      renaming = null;
      return;
    }
    const result = await runRemoteWrite(() =>
      api.renameRemote(current.summary.path, edit.from, next, current.generation, nextId()),
    );
    if (!result) return;
    renaming = null;
    if (remoteName.trim() === edit.from) remoteName = next;
    applyRemoteState(current.summary.path, result);
    onNotice(`已将远程 ${edit.from} 重命名为 ${next}，以它为上游的分支已随之更新。`);
  }

  function startPushUrl(remote: RemoteInfo) {
    rowMenu = null;
    renaming = null;
    removing = null;
    const current = remote.pushUrl ?? "";
    pushEditing = { name: remote.name, value: current.includes("[redacted]") ? "" : current };
  }

  async function submitPushUrl(clear: boolean) {
    const current = opened;
    const edit = pushEditing;
    if (!current || !edit) return;
    const url = clear ? null : edit.value.trim();
    if (url === "") {
      onNotice("请填写推送地址；要恢复为与获取地址相同，请点“清除推送地址”。");
      return;
    }
    const result = await runRemoteWrite(() =>
      api.setRemotePushUrl(current.summary.path, edit.name, url, current.generation, nextId()),
    );
    if (!result) return;
    pushEditing = null;
    applyRemoteState(current.summary.path, result);
    onNotice(url ? `已设置 ${edit.name} 的推送地址` : `已清除 ${edit.name} 的推送地址，推送回到获取地址`);
  }

  async function startRemove(remote: RemoteInfo) {
    const current = opened;
    if (!current) return;
    rowMenu = null;
    renaming = null;
    pushEditing = null;
    removing = { name: remote.name, branches: null, generation: current.generation, error: null };
    const preview = await run("remote", () =>
      api.removeRemotePreview(current.summary.path, remote.name, current.generation, nextId()),
    );
    if (removing?.name !== remote.name) return;
    if (!preview) {
      removing = null;
      return;
    }
    removing = { name: remote.name, branches: preview.branches, generation: preview.generation, error: null };
  }

  /** 删除远程的写入进行中：确认框锁住取消，按钮转圈。 */
  let removeBusy = $state(false);

  async function confirmRemove() {
    const current = opened;
    const pending = removing;
    if (!current || !pending || pending.branches === null || removeBusy) return;
    removeBusy = true;
    let result: Awaited<ReturnType<typeof api.removeRemote>> | null | undefined;
    try {
      result = await runRemoteWrite(() =>
        api.removeRemote(current.summary.path, pending.name, pending.branches ?? [], current.generation, nextId()),
      );
    } finally {
      removeBusy = false;
    }
    if (!result) return;
    removing = null;
    if (remoteName.trim() === pending.name) remoteName = "";
    applyRemoteState(current.summary.path, result);
    onNotice(
      pending.branches.length > 0
        ? `已删除远程 ${pending.name}；${pending.branches.join("、")} 已没有上游。`
        : `已删除远程 ${pending.name}`,
    );
  }

  /** 获取全部远程：与同步菜单的「获取更新」同一条命令（fetch --all）。HTTP(S) 认证失败时交给外壳就地登录。 */
  async function fetchAll(credential: HttpCredential | null = null): Promise<AppFailure | null> {
    const current = opened;
    if (!current) return null;
    const path = current.summary.path;
    if (blocked) {
      return credential ? { code: "busy", message: "另一项操作正在进行，这次没有重试。请稍后再提交。" } : null;
    }
    localBusy = true;
    onBusy("fetch");
    try {
      const snapshot = await api.fetchRemote(path, current.generation, nextId(), credential);
      if (opened?.summary.path === path) onSnapshot(snapshot);
      onNotice(snapshot.credentialNote ?? "已获取全部远程，工作区文件没有改变。");
      return null;
    } catch (error) {
      const failure = normalizeError(error);
      if (credential && failure.code === "auth") return failure;
      if (failure.code === "auth" && failure.authTarget && onAuthRequired?.(failure, "获取全部远程", (next) => fetchAll(next))) {
        return null;
      }
      onFailure(failure);
      return null;
    } finally {
      localBusy = false;
      onBusy(null);
    }
  }
</script>

{#if mode === "clone"}
  <Modal
    title="克隆仓库"
    titleId="repo-dialog-title"
    icon="download"
    description="克隆到新目录后会直接打开。目标里已有文件时不会覆盖。"
    onClose={hideClone}
  >
    {#if cloning && cloneTask}
      <CloneProgress task={cloneTask} />
      <p class="hint">留在这里，完成后自动打开仓库。转到后台后可从状态栏查看，完成时不会切换仓库。</p>
    {:else}
    <div class="form-grid">
      <div class="form-group">
        <label class="label" for="clone-url">远程地址</label>
        <input
          id="clone-url"
          class="input code"
          data-autofocus
          bind:value={cloneUrl}
          oninput={() => (cloneError = null)}
          placeholder="https://…、git@… 或本机绝对路径"
          autocomplete="off"
          spellcheck="false"
        />
      </div>
      <div class="form-group">
        <label class="label" for="clone-parent">父目录</label>
        <div class="row" style="flex-wrap: nowrap">
          <input id="clone-parent" class="input" readonly value={cloneParent} placeholder="选择一个已存在的目录" />
          <button type="button" class="btn btn-secondary" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={chooseParent}>
            <Icon name="folder-open" size={14} />选择目录
          </button>
        </div>
      </div>
      <div class="form-group">
        <label class="label" for="clone-name">目录名</label>
        <input id="clone-name" class="input" bind:value={cloneName} oninput={() => (cloneError = null)} placeholder="可留空，从地址推断" autocomplete="off" spellcheck="false" />
      </div>
      <details class="clone-more" data-clone-more bind:open={cloneMoreOpen}>
        <summary class="clone-more-summary">
          <Icon name={cloneMoreOpen ? "chevron-down" : "chevron-right"} size={13} />
          <span>更多选项</span>
          {#if cloneSubmodules && !cloneMoreOpen}
            <span class="clone-more-badge">初始化子模块</span>
          {/if}
        </summary>
        <div class="clone-more-body">
          <label class="confirm-option" data-clone-submodules>
            <input type="checkbox" class="checkbox" bind:checked={cloneSubmodules} title={blocked ? BUSY_REASON : undefined} disabled={blocked} />
            <span>同时初始化子模块<small>克隆后立即检出仓库记录的子模块（含嵌套子模块）；不勾选时可稍后在改动或文件列表里初始化。</small></span>
          </label>
        </div>
      </details>
      {#if authActive && authPrompt}
        <div class="clone-auth" data-clone-auth>
          <HttpAuthForm
            idPrefix="clone"
            message={authPrompt.message}
            rejected={authPrompt.retried}
            bind:username={authUser}
            bind:password={authPassword}
            bind:remember={authRemember}
            disabled={blocked}
            rememberLabel="克隆成功后保存到系统凭据助手"
            rememberHint="之后拉取、推送不再询问；没有配置凭据助手时不会保存，并会提示"
            hint="凭据只作为这次克隆的认证头发给该主机，不写进地址、Git 配置或 Twiglane 的数据。启用了双重验证的平台请使用访问令牌。"
            onSubmit={() => {
              if (!blocked && !authMissing && cloneParent) void startClone();
            }}
          />
        </div>
      {:else}
        <div class="callout info">
          <Icon name="info" size={15} />
          <span>HTTP(S) 地址需要登录时会在这里提示输入用户名和密码；SSH 地址使用 SSH agent。不要把令牌写进地址。</span>
        </div>
      {/if}
      {#if cloneError}
        <div class="callout error" role="alert" data-clone-error>
          <Icon name="alert-circle" size={15} />
          <div class="callout-body">
            <span>{cloneError.message}</span>
            <small data-clone-next>{cloneNextStep(cloneError.code)}</small>
          </div>
        </div>
      {/if}
    </div>
    {/if}
    {#snippet footer()}
      <span class="spacer"></span>
      <button type="button" class="btn btn-secondary" onclick={hideClone}>{cloning ? "在后台继续" : "取消"}</button>
      {#if !cloning}
        <button type="button" class="btn btn-primary" title={blocked ? BUSY_REASON : !cloneUrl.trim() ? "先填写远程地址" : !cloneParent ? "先选择父目录" : authMissing ? "先填写用户名和密码" : undefined} disabled={blocked || !cloneUrl.trim() || !cloneParent || authMissing} onclick={startClone}>
          <Icon name="download" size={14} />
          {authActive ? "登录并克隆" : "开始克隆"}
        </button>
      {/if}
    {/snippet}
  </Modal>
{:else if mode === "remote"}
  <Modal
    title="远程"
    titleId="repo-dialog-title"
    icon="globe"
    size="lg"
    task="remote"
    description="名称和地址来自 Git 配置。凭据不会保存，展示时也会隐藏。"
    locked={remoteWriting}
    {onClose}
  >
    <div class="list-box">
      {#if remotesFailed}
        <div class="list-empty">
          没有读到远程配置。
          <button type="button" class="btn btn-secondary btn-sm" title={blocked && !cloning ? BUSY_REASON : undefined} disabled={blocked && !cloning} onclick={retryLoad}>重试</button>
        </div>
      {:else if !remotesReady}
        <div class="list-empty" data-remote-loading><span class="spinner"></span> 正在读取远程</div>
      {:else if remotes.length === 0}
        <div class="list-empty">还没有远程。在下面添加一个。</div>
      {:else}
        {@const upstreamRemote = opened?.snapshot.branch.upstream?.split("/")[0] ?? null}
        {@const branchName = opened?.snapshot.branch.detached ? null : (opened?.snapshot.branch.name ?? null)}
        {#each remotes as remote (remote.name)}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="list-row remote-row"
            class:editing={remote.name === remoteName.trim()}
            oncontextmenu={(event) => {
              if (blocked) return;
              event.preventDefault();
              const moreBtn = event.currentTarget.querySelector<HTMLElement>("[data-remote-more]");
              openRowMenu(remote, { x: event.clientX, y: event.clientY }, moreBtn);
            }}
            onkeydown={(event) => {
              if (blocked || !isContextKey(event)) return;
              event.preventDefault();
              const moreBtn = event.currentTarget.querySelector<HTMLElement>("[data-remote-more]");
              openRowMenu(remote, pointFor(event.currentTarget), moreBtn);
            }}
          >
            <Icon name="cloud" />
            <div class="lr-main">
              <span class="lr-title">
                {#if renaming?.from === remote.name}
                  <input
                    class="input"
                    aria-label={`${remote.name} 的新名称`}
                    data-remote-rename-input
                    bind:value={renaming.value}
                    autocomplete="off"
                    spellcheck="false"
                    onkeydown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void submitRename();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        renaming = null;
                      }
                    }}
                  />
                  <button type="button" class="btn btn-primary btn-sm" data-remote-rename-save title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => void submitRename()}>重命名</button>
                  <button type="button" class="btn btn-ghost btn-sm" onclick={() => (renaming = null)}>取消</button>
                {:else}
                <span>{remote.name}</span>
                {#if remote.name === upstreamRemote}<span class="chip current" title={`当前分支跟踪 ${opened?.snapshot.branch.upstream}，「推送」默认推到这里`}>当前上游</span>{/if}
                {/if}
              </span>
              <span class="lr-sub mono" title={remote.fetchUrl}>{remote.fetchUrl}</span>
              {#if remote.pushUrl}
                <span class="lr-sub mono" title={remote.pushUrl} data-remote-push-url>推送地址 {remote.pushUrl}</span>
              {/if}
              {#if pushEditing?.name === remote.name}
                <span class="row remote-push-edit" style="flex-wrap: nowrap" data-remote-push-edit>
                  <input
                    class="input code"
                    aria-label={`${remote.name} 的推送地址`}
                    bind:value={pushEditing.value}
                    placeholder="推送使用的地址，不包含令牌"
                    autocomplete="off"
                    spellcheck="false"
                    onkeydown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void submitPushUrl(false);
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        pushEditing = null;
                      }
                    }}
                  />
                  <button type="button" class="btn btn-primary btn-sm" data-remote-push-save title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => void submitPushUrl(false)}>保存</button>
                  {#if remote.pushUrl}
                    <button type="button" class="btn btn-secondary btn-sm" data-remote-push-clear title={blocked ? BUSY_REASON : "推送回到获取地址"} disabled={blocked} onclick={() => void submitPushUrl(true)}>清除推送地址</button>
                  {/if}
                  <button type="button" class="btn btn-ghost btn-sm" onclick={() => (pushEditing = null)}>取消</button>
                </span>
              {/if}
            </div>
            {#if onPushTo && branchName && remotes.length > 1 && remote.name !== upstreamRemote}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                title={blocked ? BUSY_REASON : `把 ${branchName} 推送到 ${remote.name}/${branchName}，不改变上游，不强推`}
                disabled={blocked}
                onclick={() => onPushTo?.(remote.name)}
              ><Icon name="arrow-up" size={13} />推送到此远程</button>
            {/if}
            <button type="button" class="btn btn-ghost btn-sm" title={blocked ? BUSY_REASON : `修改 ${remote.name} 的地址`} disabled={blocked} onclick={() => editRemote(remote)}>
              <Icon name="pencil" size={13} />修改
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              aria-label={`${remote.name} 的更多操作`}
              aria-haspopup="menu"
              aria-expanded={rowMenu?.remote === remote.name}
              data-remote-more={remote.name}
              title={blocked ? BUSY_REASON : "重命名、推送地址、删除"}
              disabled={blocked}
              onpointerdown={() => {
                dismissingRowMenu = rowMenu?.remote === remote.name ? remote.name : null;
              }}
              onclick={(event) => toggleRowMenu(remote, event.currentTarget)}
            >
              <Icon name="more" size={14} />
            </button>
          </div>
        {/each}
        <!-- 删除确认放在行外：右键 / Shift+F10 / 悬停不再冒泡到远程行的菜单与高亮。 -->
        {#if removing && remotes.some((remote) => remote.name === removing?.name)}
          {@const pending = removing!}
          <ConfirmDialog
            title={`删除远程 ${pending.name}`}
            titleId="remote-remove-confirm-title"
            icon="trash"
            tone="danger"
            message={`删除远程 ${pending.name} 会同时删除它的远程跟踪分支（${pending.name}/…），远程服务器上的内容不受影响。`}
            confirmLabel="删除远程"
            confirmBlocked={pending.branches === null ? "正在核对以它为上游的分支" : blocked && !removeBusy ? BUSY_REASON : null}
            busy={removeBusy}
            error={pending.error}
            confirmAttrs={{ "data-remote-remove-confirm-button": "" }}
            cancelAttrs={{ "data-remote-remove-cancel": "" }}
            onConfirm={() => void confirmRemove()}
            onCancel={() => (removing = null)}
          >
            <div class="remote-remove-confirm" data-remote-remove-confirm>
              {#if pending.branches === null}
                <p class="confirm-message"><span class="spinner"></span> 正在核对以 {pending.name} 为上游的分支…</p>
              {:else if pending.branches.length > 0}
                <small>以下本地分支将失去上游：</small>
                <ul class="remote-remove-branches" data-remote-remove-branches>
                  {#each pending.branches as branch (branch)}<li class="mono">{branch}</li>{/each}
                </ul>
              {:else}
                <small>没有本地分支以它为上游。</small>
              {/if}
            </div>
          </ConfirmDialog>
        {/if}
      {/if}
    </div>
    <div class="row" style="flex-wrap: nowrap; align-items: flex-end">
      <div class="form-group" style="width: 160px; flex: none">
        <label class="label" for="remote-name">名称</label>
        <input id="remote-name" class="input" bind:this={remoteNameInput} bind:value={remoteName} autocomplete="off" spellcheck="false" />
      </div>
      <div class="form-group" style="flex: 1">
        <label class="label" for="remote-url">地址</label>
        <input id="remote-url" class="input code" bind:value={remoteUrl} placeholder="不包含令牌的 HTTPS、SSH 或本机路径" autocomplete="off" spellcheck="false" />
      </div>
    </div>
    <p class="hint">名称已存在时会更新地址，否则新增远程。</p>
    {#snippet footer()}
      <button
        type="button"
        class="btn btn-secondary"
        data-remote-fetch-all
        title={blocked ? BUSY_REASON : remotes.length === 0 ? "还没有远程" : "从全部远程获取分支与提交，不改本地文件"}
        disabled={blocked || remotes.length === 0}
        onclick={() => void fetchAll()}
      >
        <Icon name="download" size={14} />获取全部远程
      </button>
      <span class="spacer"></span>
      <button type="button" class="btn btn-secondary" title={remoteWriting ? BUSY_REASON : undefined} disabled={remoteWriting} onclick={onClose}>关闭</button>
      <button type="button" class="btn btn-primary" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={saveRemote}>
        <Icon name="check" size={14} />保存远程
      </button>
    {/snippet}
  </Modal>
  {#if rowMenu}
    <ContextMenu
      request={rowMenu.request}
      returnFocus={rowMenu.returnFocus}
      onClose={() => (rowMenu = null)}
    />
  {/if}
{:else if mode === "branch" && opened}
  <BranchDialog {opened} {disabled} {branchGroups} {onClose} {onBusy} {onSnapshot} {onFailure} {onNotice} {onOpenHistory} onOpened={onOpenWorktree} beforeOpen={beforeOpenWorktree} {nextId} {onAuthRequired} />
{/if}
