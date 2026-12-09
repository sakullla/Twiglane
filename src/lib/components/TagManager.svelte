<script lang="ts">
  import { BUSY_REASON } from "../ui";
  import { tick, untrack, type Snippet } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid } from "../history";
  import { nextIndex } from "../layout";
  import { joinMenuGroups } from "../menu-helpers";
  import type { AppFailure, CompareRef, HttpCredential, OpenedRepository, StatusSnapshot, TagRecord, TagState } from "../types";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";

  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    onBusy: (name: string | null) => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onOpenHistory: (query: string) => void;
    /** 将此标签与当前分支只读对比。 */
    onCompare?: (target: CompareRef) => void;
    /** R6 从提交历史右键「在此提交新建标签…」进入时预填并展开创建表单。 */
    initialTarget?: string | null;
    initialTargetSummary?: string | null;
    /** R6 HTTP(S) 认证失败时复用外壳就地登录弹窗重试。 */
    onAuthRequired?: (
      failure: AppFailure,
      action: string,
      retry: (credential: HttpCredential) => Promise<AppFailure | null>,
    ) => boolean;
    nextId: () => number;
    /** 写入在途：宿主据此不切分区、不关闭，结果未定时界面不能看起来已经放弃。 */
    writing?: boolean;
    /** 写锁来自后台克隆：它不碰当前仓库，读取照常，写入仍被拦住。 */
    backgroundClone?: boolean;
    /**
     * dialog：分支与标签弹窗里的单列列表；pane：主窗口「标签」视图，
     * 左栏列出全部标签、右侧显示选中标签的详情与操作（新建表单也在右侧）。
     */
    layout?: "dialog" | "pane";
    /** pane 布局的左栏头部（视图切换条），与其他视图共用。 */
    paneHead?: Snippet;
    /** pane 布局左栏与详情之间的拖动条。 */
    paneResizer?: Snippet;
    /** 预填的新建目标已经展开成表单：宿主据此清掉请求，下一次同一提交还能再触发。 */
    onInitialTargetConsumed?: () => void;
  }

  let {
    opened,
    disabled,
    onBusy,
    onSnapshot,
    onFailure,
    onNotice,
    onOpenHistory,
    onCompare,
    initialTarget = null,
    initialTargetSummary = null,
    onAuthRequired,
    nextId,
    writing = $bindable(false),
    backgroundClone = false,
    layout = "dialog",
    paneHead,
    paneResizer,
    onInitialTargetConsumed,
  }: Props = $props();

  let tags = $state<TagRecord[]>([]);
  /** 新建表单按需展开，展开时替换搜索和列表。 */
  let creating = $state(untrack(() => Boolean(initialTarget)));
  let nameInput = $state<HTMLInputElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let createToggle = $state<HTMLButtonElement | null>(null);
  let listBox = $state<HTMLDivElement | null>(null);
  /** 确认区打开前的焦点和列表滚动位置，收起时原样还回去。 */
  let promptOrigin: { focus: HTMLElement | null; scrollTop: number } | null = null;
  let query = $state("");
  let name = $state("");
  let target = $state(untrack(() => initialTarget || "HEAD"));
  let targetSummary = $state<string | null>(untrack(() => initialTargetSummary));
  let message = $state("");
  let signTag = $state(false);
  let localBusy = $state(false);
  let errorText = $state<string | null>(null);
  let confirmTag = $state<TagRecord | null>(null);
  let confirmRemoteDelete = $state<{ tag: TagRecord; remoteName: string; remoteOid: string } | null>(null);
  let alsoDeleteLocalTag = $state(false);
  let copied = $state<string | null>(null);
  let menu = $state<ContextMenuRequest | null>(null);
  let menuReturnFocus = $state<HTMLElement | null>(null);
  /** 标签读取的结果：只有真正读完才写入，写锁期间跳过的那次不算；失败不自动重读。 */
  let loaded = $state<{ key: string; ok: boolean } | null>(null);
  /** 多远程列表与用户手动选择的远程名称。 */
  let remoteNames = $state<string[]>([]);
  let selectedRemote = $state<string | null>(null);
  /** 远程上的标签（名称到解引用后的 oid）；null 表示还不知道或读不到。 */
  let remoteTags = $state<Map<string, string> | null>(null);
  let remoteChecking = $state(false);
  let remoteError = $state<string | null>(null);
  let remoteToken = 0;
  /** 同一仓库同时只有一个 ls-remote。前一次还在途时过一会儿再问，它最多跑 20 秒。 */
  const REMOTE_BUSY_RETRY_MS = 800;

  let blocked = $derived(disabled || localBusy);
  let readBlocked = $derived(localBusy || (disabled && !backgroundClone));
  let defaultRemote = $derived(opened.snapshot.branch.upstream?.split("/")[0] || remoteNames[0] || "origin");
  let remote = $derived(selectedRemote && remoteNames.includes(selectedRemote) ? selectedRemote : defaultRemote);
  let remoteKey = $derived(`${opened.summary.path}\u0000${remote}`);
  let visible = $derived(
    tags.filter((tag) => {
      const needle = query.trim().toLowerCase();
      return !needle || tag.name.toLowerCase().includes(needle) || tag.targetOid.toLowerCase().startsWith(needle) || tag.message.toLowerCase().includes(needle);
    }),
  );

  $effect(() => {
    const repo = opened.summary.path;
    if (typeof api.remoteState !== "function") {
      remoteNames = [];
      return;
    }
    let alive = true;
    void Promise.resolve(api.remoteState(repo, opened.generation, nextId()))
      .then((state) => {
        if (!alive || opened.summary.path !== repo || !state?.remotes) return;
        remoteNames = state.remotes.map((item) => item.name);
      })
      .catch(() => {
        if (!alive || opened.summary.path !== repo) return;
        remoteNames = [];
      });
    return () => {
      alive = false;
    };
  });

  $effect(() => {
    if (initialTarget) {
      creating = true;
      target = initialTarget;
      targetSummary = initialTargetSummary;
      void tick().then(() => nameInput?.focus());
      untrack(() => onInitialTargetConsumed?.());
    }
  });

  /** pane 布局：右侧详情跟随的标签名；不存在（被删、换仓库）时回落到列表第一项。 */
  let selectedName = $state<string | null>(null);
  let selectedTag = $derived(tags.find((tag) => tag.name === selectedName) ?? visible[0] ?? null);

  function selectTag(tag: TagRecord) {
    selectedName = tag.name;
    if (creating && !writing) void closeCreate(false);
  }

  /** 左栏标签列表的方向键：只移动选中并把焦点交给那一行，不触发任何写入。 */
  function moveSelection(event: KeyboardEvent) {
    const index = selectedTag ? visible.findIndex((tag) => tag.name === selectedTag.name) : -1;
    const next = nextIndex(index, event.key, visible.length);
    if (next === null) return;
    event.preventDefault();
    const tag = visible[next];
    selectTag(tag);
    void tick().then(() => {
      const row = Array.from(listBox?.querySelectorAll<HTMLElement>("[data-tag-row]") ?? []).find((el) => el.dataset.tagRow === tag.name);
      row?.focus();
      row?.scrollIntoView?.({ block: "nearest" });
    });
  }

  $effect(() => {
    if (loaded?.key === `${opened.summary.path}:${opened.generation}` || readBlocked) return;
    void loadTags();
  });

  // ls-remote 走网络，只跟仓库和远程走：打开时一次、推送后一次、手动刷新，不随 generation 重跑。
  $effect(() => {
    void remoteKey;
    untrack(() => {
      remoteTags = null;
      remoteError = null;
      void loadRemoteTags();
    });
    return () => {
      remoteToken += 1;
    };
  });

  async function loadRemoteTags() {
    const key = remoteKey;
    const token = ++remoteToken;
    remoteChecking = true;
    try {
      const listed = await api.tagRemoteState(opened.summary.path, remote);
      if (token !== remoteToken || key !== remoteKey) return;
      remoteTags = new Map(listed.map((tag) => [tag.name, tag.oid]));
      remoteError = null;
      remoteChecking = false;
    } catch (error) {
      if (token !== remoteToken || key !== remoteKey) return;
      const failure = normalizeError(error);
      if (failure.code === "duplicate") {
        // 在途的那次可能早于刚完成的推送，或已被切换分区丢弃：不算失败，保持检查中。
        setTimeout(() => {
          if (token === remoteToken) void loadRemoteTags();
        }, REMOTE_BUSY_RETRY_MS);
        return;
      }
      remoteTags = null;
      remoteError = failure.message;
      remoteChecking = false;
    }
  }

  function remoteStatus(tag: TagRecord): { label: string; tone: string; title: string; canPush: boolean } {
    if (!remoteTags) {
      return remoteChecking
        ? { label: "正在检查远程", tone: "skip", title: `正在读取 ${remote} 上的标签`, canPush: true }
        : { label: "远程状态未知", tone: "ignore", title: remoteError ?? `无法确认 ${remote} 上的标签`, canPush: true };
    }
    const oid = remoteTags.get(tag.name);
    if (oid === undefined) return { label: "未推送", tone: "tag", title: `${remote} 上没有这个标签`, canPush: true };
    if (oid === tag.targetOid) return { label: "已推送", tone: "ok", title: `已在 ${remote} 上`, canPush: false };
    return {
      label: "远程不同",
      tone: "danger",
      title: `${remote} 上的同名标签指向 ${shortOid(oid)}，本地指向 ${shortOid(tag.targetOid)}。这里不提供覆盖，请先核对。`,
      canPush: false,
    };
  }

  /** 列表读取只占本组件的读取状态；只有实际写入才占宿主写锁。 */
  async function run<T>(action: () => Promise<T>, reading = false): Promise<T | undefined> {
    if (reading ? readBlocked : blocked) return undefined;
    const quiet = reading;
    localBusy = true;
    errorText = null;
    if (!quiet) onBusy("tag");
    try {
      return await action();
    } catch (error) {
      const failure = normalizeError(error);
      errorText = failure.message;
      onFailure(failure);
      return undefined;
    } finally {
      localBusy = false;
      if (!quiet) onBusy(null);
    }
  }

  /** 被拦下的重复动作不能碰 writing：它属于正在途中的那次写入。 */
  async function write<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (blocked) return undefined;
    writing = true;
    try {
      return await run(action);
    } finally {
      writing = false;
    }
  }

  function apply(result: TagState) {
    tags = result.tags;
    onSnapshot(result.snapshot);
  }

  async function loadTags() {
    const path = opened.summary.path;
    const key = `${path}:${opened.generation}`;
    const result = await run(async () => {
      try {
        const state = await api.tagState(path, opened.generation, nextId());
        loaded = { key, ok: true };
        return state;
      } catch (error) {
        loaded = { key, ok: false };
        throw error;
      }
    }, true);
    if (result && opened.summary.path === path) apply(result);
  }

  async function create() {
    const current = opened;
    const tagName = name.trim();
    const tagTarget = target.trim() || "HEAD";
    const trimmedMessage = message.trim();
    const signed = signTag;
    const annotated = trimmedMessage.length > 0 || signed;
    if (!tagName || !target.trim()) return;
    // 提交按钮在途时会被禁用，先把焦点放回一直可用的名称框。
    nameInput?.focus();
    const result = await write(() =>
      signed
        ? api.createTag(current.summary.path, tagName, tagTarget, trimmedMessage || tagName, current.generation, nextId(), true)
        : api.createTag(current.summary.path, tagName, tagTarget, trimmedMessage, current.generation, nextId()),
    );
    if (opened.summary.path !== current.summary.path) return;
    // 失败时表单和焦点都留着，让用户直接修改后重试。
    if (!result) return;
    apply(result);
    selectedName = tagName;
    void closeCreate();
    onNotice(`已创建标签 ${tagName}${signed ? "（签名标签）" : annotated ? "（附注标签）" : ""}。`);
  }

  async function openCreate() {
    creating = true;
    await tick();
    nameInput?.focus();
  }

  /** 创建或取消后收起并清空；表单节点随之消失，焦点交还给「新建标签」按钮。 */
  async function closeCreate(refocus = true) {
    creating = false;
    name = "";
    target = "HEAD";
    targetSummary = null;
    message = "";
    signTag = false;
    if (!refocus) return;
    await tick();
    createToggle?.focus();
  }

  /** 重试会把按钮换成加载态：先把焦点放到常驻的搜索框，否则焦点掉到 body，Esc 就到不了 Modal。 */
  function retryLoad() {
    searchInput?.focus();
    loaded = null;
  }

  async function push(tag: TagRecord) {
    const current = opened;
    const targetRemote = remote;
    const result = await write(async () => {
      try {
        return await api.pushTag(current.summary.path, targetRemote, tag.name, current.generation, nextId());
      } catch (error) {
        const failure = normalizeError(error);
        if (
          failure.code === "auth" &&
          failure.authTarget &&
          onAuthRequired?.(failure, `推送标签 ${tag.name}`, (credential) => retryPushTag(current.summary.path, targetRemote, tag, credential))
        ) {
          throw { ...failure, message: `推送标签 ${tag.name} 到 ${targetRemote} 需要登录远程，登录后将自动重试。` };
        }
        throw error;
      }
    });
    if (!result || opened.summary.path !== current.summary.path) return;
    apply(result);
    onNotice(`标签 ${tag.name} 已推送到 ${targetRemote}，没有强制覆盖。`);
    if (remoteTags) remoteTags = new Map(remoteTags).set(tag.name, tag.targetOid);
    void loadRemoteTags();
  }

  async function retryPushTag(path: string, targetRemote: string, tag: TagRecord, credential: HttpCredential): Promise<AppFailure | null> {
    if (opened.summary.path !== path) return null;
    try {
      const state = await api.pushTag(path, targetRemote, tag.name, opened.generation, nextId(), credential);
      if (opened.summary.path !== path) return null;
      errorText = null;
      apply(state);
      onNotice(`标签 ${tag.name} 已推送到 ${targetRemote}，没有强制覆盖。`);
      if (remoteTags) remoteTags = new Map(remoteTags).set(tag.name, tag.targetOid);
      void loadRemoteTags();
      return null;
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "auth") return failure;
      onFailure(failure);
      return null;
    }
  }

  function askRemoveRemote(tag: TagRecord) {
    const remoteOid = remoteTags?.get(tag.name);
    if (!remoteOid || blocked) return;
    promptOrigin = {
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scrollTop: listBox?.scrollTop ?? 0,
    };
    alsoDeleteLocalTag = false;
    confirmRemoteDelete = { tag, remoteName: remote, remoteOid };
  }

  async function closeRemoteConfirm() {
    const origin = promptOrigin;
    promptOrigin = null;
    confirmRemoteDelete = null;
    alsoDeleteLocalTag = false;
    await tick();
    if (listBox && origin) listBox.scrollTop = origin.scrollTop;
    const focusTarget = origin?.focus;
    if (focusTarget?.isConnected && !focusTarget.matches(":disabled")) focusTarget.focus({ preventScroll: true });
    else searchInput?.focus();
  }

  async function removeRemote() {
    const pending = confirmRemoteDelete;
    if (!pending || blocked) return;
    const current = opened;
    const deleteLocal = alsoDeleteLocalTag;
    const result = await write(async () => {
      try {
        return await api.deleteRemoteTag(
          current.summary.path,
          pending.remoteName,
          pending.tag.name,
          deleteLocal,
          true,
          current.generation,
          nextId(),
        );
      } catch (error) {
        const failure = normalizeError(error);
        if (
          failure.code === "auth" &&
          failure.authTarget &&
          onAuthRequired?.(failure, `删除远程标签 ${pending.tag.name}`, (credential) =>
            retryDeleteRemoteTag(current.summary.path, pending.remoteName, pending.tag.name, deleteLocal, credential),
          )
        ) {
          throw { ...failure, message: `从 ${pending.remoteName} 删除远程标签 ${pending.tag.name} 需要登录远程，登录后将自动重试。` };
        }
        throw error;
      }
    });
    if (opened.summary.path !== current.summary.path) return;
    if (result) {
      apply(result);
      if (remoteTags) {
        const nextMap = new Map(remoteTags);
        nextMap.delete(pending.tag.name);
        remoteTags = nextMap;
      }
      void loadRemoteTags();
    }
    await closeRemoteConfirm();
    if (result) {
      onNotice(
        deleteLocal
          ? `已从远程 ${pending.remoteName} 删除标签 ${pending.tag.name}，并同步删除了本地同名标签。`
          : `已从远程 ${pending.remoteName} 删除标签 ${pending.tag.name}，本地同名标签已保留。`,
      );
    }
  }

  async function retryDeleteRemoteTag(
    path: string,
    remoteName: string,
    tagName: string,
    deleteLocal: boolean,
    credential: HttpCredential,
  ): Promise<AppFailure | null> {
    if (opened.summary.path !== path) return null;
    try {
      const state = await api.deleteRemoteTag(path, remoteName, tagName, deleteLocal, true, opened.generation, nextId(), credential);
      if (opened.summary.path !== path) return null;
      errorText = null;
      apply(state);
      if (remoteTags) {
        const nextMap = new Map(remoteTags);
        nextMap.delete(tagName);
        remoteTags = nextMap;
      }
      void loadRemoteTags();
      onNotice(
        deleteLocal
          ? `已从远程 ${remoteName} 删除标签 ${tagName}，并同步删除了本地同名标签。`
          : `已从远程 ${remoteName} 删除标签 ${tagName}，本地同名标签已保留。`,
      );
      return null;
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "auth") return failure;
      onFailure(failure);
      return null;
    }
  }

  /** 删除确认用对话框：列表留在原处，关闭后焦点回到触发按钮。 */
  async function askRemove(tag: TagRecord) {
    promptOrigin = {
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scrollTop: listBox?.scrollTop ?? 0,
    };
    // 确认框默认把焦点放在安全的「取消」上，破坏性操作必须多走一步。
    confirmTag = tag;
  }

  /** 列表显示回来后还原滚动，焦点回到触发按钮；它已不存在时落在搜索框。 */
  async function closeConfirm() {
    const origin = promptOrigin;
    promptOrigin = null;
    confirmTag = null;
    await tick();
    if (listBox && origin) listBox.scrollTop = origin.scrollTop;
    const target = origin?.focus;
    if (target?.isConnected && !target.matches(":disabled")) target.focus({ preventScroll: true });
    else searchInput?.focus();
  }

  async function remove() {
    const tag = confirmTag;
    if (!tag || blocked) return;
    const current = opened;
    const result = await write(() => api.deleteTag(current.summary.path, tag.name, true, current.generation, nextId()));
    if (opened.summary.path !== current.summary.path) return;
    if (result) apply(result);
    await closeConfirm();
    if (result) onNotice(`已删除本地标签 ${tag.name}，远程上的同名标签不受影响。`);
  }

  function compareReason(tag: TagRecord): string | undefined {
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) {
      return "当前仓库还没有提交（无 HEAD），暂时无法对比";
    }
    if (!tag.targetOid) {
      return "缺少该标签的目标提交号，无法对比";
    }
    return undefined;
  }

  async function copyOid(oid: string, notify = false) {
    try {
      await navigator.clipboard.writeText(oid);
      copied = oid;
      if (notify) onNotice(`已复制目标哈希 ${shortOid(oid)}`);
      setTimeout(() => {
        if (copied === oid) copied = null;
      }, 1500);
    } catch {
      copied = null;
      if (notify) onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制目标哈希。" });
    }
  }

  async function copyTagName(tagName: string) {
    try {
      await navigator.clipboard.writeText(tagName);
      onNotice(`已复制标签名 ${tagName}`);
    } catch {
      onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制标签名。" });
    }
  }

  /** 标签行菜单：整行右键、菜单键或行尾「⋯」共用这一份。 */
  function openTagMenu(
    tag: TagRecord,
    point: { x: number; y: number },
    returnFocusEl: HTMLElement | null = null,
  ) {
    const status = remoteStatus(tag);
    const busyReason = blocked ? BUSY_REASON : undefined;

    const inspectGroup: ContextMenuEntry[] = [
      {
        id: "view-commit",
        label: "查看提交",
        icon: "history",
        disabledReason: busyReason,
        run: () => onOpenHistory(tag.targetOid),
      },
    ];
    if (onCompare) {
      inspectGroup.push({
        id: "compare",
        label: "与当前分支对比…",
        icon: "git-compare",
        disabledReason: (writing ? BUSY_REASON : undefined) ?? compareReason(tag),
        run: () => {
          if (!tag.targetOid) return;
          onCompare({ kind: "tag", name: tag.name, oid: tag.targetOid });
        },
      });
    }

    const syncGroup: ContextMenuEntry[] = [];
    if (status.canPush) {
      syncGroup.push({
        id: "push",
        label: `推送到 ${remote}`,
        icon: "arrow-up",
        disabledReason: busyReason,
        run: () => void push(tag),
      });
    }

    const copyGroup: ContextMenuEntry[] = [
      { id: "copy-name", label: "复制标签名", icon: "copy", run: () => void copyTagName(tag.name) },
      { id: "copy-oid", label: "复制目标哈希", icon: "copy", run: () => void copyOid(tag.targetOid, true) },
    ];

    const dangerGroup: ContextMenuEntry[] = [
      {
        id: "delete-local",
        label: "删除本地标签…",
        icon: "trash",
        danger: true,
        disabledReason: busyReason,
        run: () => void askRemove(tag),
      },
    ];
    if (remoteTags?.has(tag.name)) {
      dangerGroup.push({
        id: "delete-remote",
        label: `从远程删除（${remote}）…`,
        icon: "cloud",
        danger: true,
        disabledReason: busyReason,
        run: () => askRemoveRemote(tag),
      });
    }

    const entries = joinMenuGroups(inspectGroup, syncGroup, copyGroup, dangerGroup);
    menuReturnFocus = returnFocusEl;
    menu = { x: point.x, y: point.y, entries, label: `标签 ${tag.name} 的操作` };
  }
</script>

{#snippet createForm()}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <form
    id="tag-create-form"
    class="tag-create"
    data-tag-create
    onsubmit={(event) => {
      event.preventDefault();
      void create();
    }}
    onkeydown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!writing) void closeCreate();
    }}
  >
    <div class="tag-create-grid">
      <div class="form-group">
        <label class="label" for="tag-name">标签名称</label>
        <!-- 不随 blocked 禁用：禁用会把刚给的焦点弄丢；提交本身由 run 拦住。 -->
        <input id="tag-name" class="input" readonly={writing} bind:this={nameInput} bind:value={name} placeholder="例如 v1.0.0" autocomplete="off" spellcheck="false" />
      </div>
      <div class="form-group">
        <label class="label" for="tag-target">目标提交</label>
        <input id="tag-target" class="input code" bind:value={target} placeholder="HEAD 或提交 Hash" title={blocked ? BUSY_REASON : undefined} disabled={blocked} autocomplete="off" spellcheck="false" />
      </div>
    </div>
    {#if targetSummary}
      <p class="hint" data-tag-target-summary>目标提交摘要：<strong>{targetSummary}</strong>（<code>{shortOid(target)}</code>）</p>
    {/if}
    <input class="input" aria-label="标签附注" bind:value={message} placeholder={signTag ? "签名标签附注（留空默认使用标签名）" : "可选附注；填写后创建附注标签"} title={blocked ? BUSY_REASON : undefined} disabled={blocked} />
    <label class="switch">
      <input type="checkbox" data-tag-sign bind:checked={signTag} title={blocked ? BUSY_REASON : "使用已配置的 GPG / SSH 密钥对标签签名（对应 git tag -s）"} disabled={blocked} />
      <span>对标签进行签名</span>
    </label>
    <p class="hint">{signTag ? "使用已配置的 GPG 或 SSH 密钥创建签名标签；若无可用签名密钥将如实报告失败原因。" : "标记当前提交，或输入另一个提交 Hash。"}</p>
    <div class="create-form-actions">
      <button type="button" class="btn btn-secondary" title={writing ? BUSY_REASON : undefined} disabled={writing} onclick={() => closeCreate()}>取消</button>
      <button type="submit" class="btn btn-primary" title={blocked ? BUSY_REASON : !name.trim() || !target.trim() ? "先填写标签名称和目标提交" : undefined} disabled={blocked || !name.trim() || !target.trim()}><Icon name="plus" size={14} />创建标签</button>
    </div>
  </form>
{/snippet}

{#snippet searchField()}
  <div class="field">
    <Icon name="search" size={14} />
    <input
      id={layout === "pane" ? "tags-search" : undefined}
      aria-label="搜索标签"
      bind:this={searchInput}
      bind:value={query}
      placeholder="搜索标签、Hash 或附注"
      autocomplete="off"
      spellcheck="false"
      onkeydown={(event) => {
        if (event.key === "Escape" && query) {
          event.preventDefault();
          event.stopPropagation();
          query = "";
        }
      }}
    />
    {#if query}
      <button type="button" class="field-clear" aria-label="清空标签搜索" onclick={() => { query = ""; searchInput?.focus(); }}><Icon name="x" size={12} /></button>
    {/if}
  </div>
  {#if loaded?.ok}<span class="count">{tags.length}</span>{/if}
{/snippet}

{#snippet remoteSelect()}
  {#if remoteNames.length > 1}
    <select
      class="input tag-remote-select"
      aria-label="目标远程"
      data-tag-remote-select
      value={remote}
      title={writing ? BUSY_REASON : "选择推送或删除远程标签的目标远程"}
      disabled={writing}
      onchange={(event) => (selectedRemote = (event.currentTarget as HTMLSelectElement).value)}
    >
      {#each remoteNames as remoteItem (remoteItem)}
        <option value={remoteItem}>{remoteItem}</option>
      {/each}
    </select>
  {/if}
{/snippet}

<div class="tag-manager" data-layout={layout}>
  {#if layout === "pane"}
    <section class="tags-view" aria-label="标签">
      <div class="tags-layout">
        <aside class="pane tags-pane" aria-label="标签列表">
          {@render paneHead?.()}
          <div class="tag-pane-tools">
            {@render searchField()}
            <!-- 检查中不禁用：禁用会把焦点弄丢。 -->
            <button type="button" class="icon-btn sm" aria-label="刷新远程状态" aria-busy={remoteChecking} title={`重新读取 ${remote} 上的标签`} onclick={() => { if (!remoteChecking) void loadRemoteTags(); }}>
              {#if remoteChecking}<span class="spinner"></span>{:else}<Icon name="refresh" size={14} />{/if}
            </button>
            <button
              type="button"
              class="icon-btn sm"
              data-tag-new
              aria-label="新建标签"
              aria-expanded={creating}
              aria-controls="tag-create-form"
              title="新建标签"
              bind:this={createToggle}
              onclick={openCreate}
            ><Icon name="plus" size={15} /></button>
          </div>
          <!-- svelte-ignore a11y_interactive_supports_focus -->
          <div class="tag-pane-list" role="listbox" aria-label="标签" tabindex={-1} bind:this={listBox} onkeydown={moveSelection}>
            {#if !loaded?.ok}
              <div class="empty compact" data-tag-loading>
                {#if loaded}
                  <span class="empty-icon"><Icon name="alert-circle" size={20} /></span>
                  <strong>没有读到标签</strong>
                  <button type="button" class="btn btn-secondary btn-sm" title={readBlocked ? BUSY_REASON : undefined} disabled={readBlocked} onclick={retryLoad}>重试</button>
                {:else}
                  <span class="empty-icon"><span class="spinner"></span></span>
                  <strong>正在读取标签</strong>
                {/if}
              </div>
            {:else if visible.length === 0}
              <div class="empty compact"><span class="empty-icon"><Icon name="tag" size={20} /></span><strong>{tags.length === 0 ? "还没有标签" : "没有匹配的标签"}</strong><p>{tags.length === 0 ? "点右上角“+”创建第一个版本标记。" : "试试标签名、目标 Hash 或附注内容。"}</p></div>
            {:else}
              {#each visible as tag (tag.name)}
                {@const status = remoteStatus(tag)}
                {@const isSelected = !creating && selectedTag?.name === tag.name}
                <button
                  type="button"
                  role="option"
                  class="tag-pane-row"
                  data-tag-row={tag.name}
                  aria-selected={isSelected}
                  tabindex={selectedTag?.name === tag.name ? 0 : -1}
                  title={tag.message ? `${tag.name}\n${tag.message}` : tag.name}
                  onclick={() => selectTag(tag)}
                  oncontextmenu={(event) => {
                    event.preventDefault();
                    selectTag(tag);
                    openTagMenu(tag, { x: event.clientX, y: event.clientY }, event.currentTarget);
                  }}
                  onkeydown={(event) => {
                    if (!isContextKey(event)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    openTagMenu(tag, pointFor(event.currentTarget), event.currentTarget);
                  }}
                >
                  <span class="tag-row-icon"><Icon name="tag" size={14} /></span>
                  <span class="tpr-main">
                    <span class="tpr-name">{tag.name}</span>
                    <span class="tpr-sub"><code>{shortOid(tag.targetOid)}</code><span>·</span><span>{formatAuthoredAt(tag.createdAt)}</span></span>
                  </span>
                  <span class={`chip ${status.tone}`} data-remote-status title={status.title}>{status.label}</span>
                </button>
              {/each}
            {/if}
          </div>
        </aside>
        {@render paneResizer?.()}
        <div class="tag-detail" data-tag-detail>
          {#if creating}
            <div class="tag-detail-body">
              <h2 class="tag-detail-title"><Icon name="plus" size={16} />新建标签</h2>
              {@render createForm()}
            </div>
          {:else if selectedTag}
            {@const tag = selectedTag}
            {@const status = remoteStatus(tag)}
            <div class="tag-detail-body">
              <h2 class="tag-detail-title">
                <span class="tag-row-icon"><Icon name="tag" size={18} /></span>
                <span class="tag-detail-name" title={tag.name}>{tag.name}</span>
                <span class="chip tag">{tag.message ? "附注标签" : "轻量标签"}</span>
                <span class={`chip ${status.tone}`} data-remote-status title={status.title}>{status.label}</span>
              </h2>
              <dl class="tag-facts">
                <dt>目标提交</dt>
                <dd class="tag-target">
                  <code title={tag.targetOid}>{tag.targetOid}</code>
                  <button type="button" aria-label={`复制标签 ${tag.name} 的目标 Hash`} title="复制完整目标 Hash" onclick={() => copyOid(tag.targetOid)}><Icon name={copied === tag.targetOid ? "check" : "copy"} size={11} class={copied === tag.targetOid ? "tag-copied" : ""} /></button>
                </dd>
                <dt>时间</dt>
                <dd>{formatAuthoredAt(tag.createdAt)}</dd>
                <dt>远程</dt>
                <dd class="tag-remote-fact">
                  {#if remoteNames.length > 1}{@render remoteSelect()}{:else}<span>{remote}</span>{/if}
                  <span class="tag-remote-note">{status.title}</span>
                </dd>
                {#if tag.message}
                  <dt>附注</dt>
                  <dd class="tag-message">{tag.message}</dd>
                {/if}
              </dl>
              <div class="tag-detail-actions">
                <button type="button" class="btn btn-secondary btn-sm" title={blocked ? BUSY_REASON : "在提交历史中定位目标提交"} disabled={blocked} onclick={() => onOpenHistory(tag.targetOid)}><Icon name="history" size={13} />查看提交</button>
                {#if status.canPush}
                  <button type="button" class="btn btn-secondary btn-sm" title={blocked ? BUSY_REASON : `推送到 ${remote}，不强制覆盖`} disabled={blocked} onclick={() => push(tag)}><Icon name="arrow-up" size={13} />推送到 {remote}</button>
                {/if}
                {#if onCompare}
                  {@const reason = (writing ? BUSY_REASON : undefined) ?? compareReason(tag)}
                  <button type="button" class="btn btn-secondary btn-sm" title={reason ?? "与当前分支只读对比"} disabled={reason !== undefined} onclick={() => onCompare({ kind: "tag", name: tag.name, oid: tag.targetOid })}><Icon name="git-compare" size={13} />与当前分支对比</button>
                {/if}
                <button type="button" class="btn btn-ghost btn-sm" onclick={() => copyTagName(tag.name)}><Icon name="copy" size={13} />复制标签名</button>
                <span class="spacer"></span>
                {#if remoteTags?.has(tag.name)}
                  <button type="button" class="btn btn-danger-soft btn-sm" title={blocked ? BUSY_REASON : `从 ${remote} 删除这个标签`} disabled={blocked} onclick={() => askRemoveRemote(tag)}><Icon name="cloud" size={13} />从远程删除…</button>
                {/if}
                <button type="button" class="btn btn-danger-soft btn-sm" title={blocked ? BUSY_REASON : "删除本地标签"} disabled={blocked} onclick={() => askRemove(tag)}><Icon name="trash" size={13} />删除本地标签…</button>
              </div>
            </div>
          {:else}
            <div class="empty">
              <span class="empty-icon"><Icon name="tag" size={22} /></span>
              <strong>{loaded?.ok ? (tags.length === 0 ? "还没有标签" : "没有匹配的标签") : "正在读取标签"}</strong>
              {#if loaded?.ok && tags.length === 0}
                <button type="button" class="btn btn-secondary btn-sm" onclick={openCreate}><Icon name="plus" size={13} />新建标签</button>
              {/if}
            </div>
          {/if}
          {#if errorText}<div class="callout error tag-detail-error" role="alert"><Icon name="alert-circle" size={15} /><span>{errorText}</span></div>{/if}
        </div>
      </div>
    </section>
  {:else if creating}
    {@render createForm()}
  {:else}
    <div class="tag-list-tools">
      {@render searchField()}
      {@render remoteSelect()}
      <!-- 检查中不禁用：禁用会把焦点弄丢，Esc 就到不了 Modal。 -->
      <button type="button" class="icon-btn" aria-label="刷新远程状态" aria-busy={remoteChecking} title={`重新读取 ${remote} 上的标签`} onclick={() => { if (!remoteChecking) void loadRemoteTags(); }}>
        {#if remoteChecking}<span class="spinner"></span>{:else}<Icon name="refresh" size={14} />{/if}
      </button>
      <button type="button" class="btn btn-secondary" aria-expanded="false" aria-controls="tag-create-form" bind:this={createToggle} onclick={openCreate}><Icon name="plus" size={14} />新建标签</button>
    </div>

    <div class="list-box tag-list" bind:this={listBox}>
      {#if !loaded?.ok}
        <div class="empty compact" data-tag-loading>
          {#if loaded}
            <span class="empty-icon"><Icon name="alert-circle" size={20} /></span>
            <strong>没有读到标签</strong>
            <button type="button" class="btn btn-secondary btn-sm" title={readBlocked ? BUSY_REASON : undefined} disabled={readBlocked} onclick={retryLoad}>重试</button>
          {:else}
            <span class="empty-icon"><span class="spinner"></span></span>
            <strong>正在读取标签</strong>
          {/if}
        </div>
      {:else if visible.length === 0}
        <div class="empty compact"><span class="empty-icon"><Icon name="tag" size={20} /></span><strong>{tags.length === 0 ? "还没有标签" : "没有匹配的标签"}</strong><p>{tags.length === 0 ? "点“新建标签”创建第一个版本标记。" : "试试标签名、目标 Hash 或附注内容。"}</p></div>
      {:else}
        {#each visible as tag (tag.name)}
          {@const status = remoteStatus(tag)}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="list-row tag-row"
            oncontextmenu={(event) => {
              event.preventDefault();
              const moreBtn = event.currentTarget.querySelector<HTMLElement>("[data-tag-more]");
              openTagMenu(tag, { x: event.clientX, y: event.clientY }, moreBtn);
            }}
            onkeydown={(event) => {
              if (isContextKey(event)) {
                event.preventDefault();
                const moreBtn = event.currentTarget.querySelector<HTMLElement>("[data-tag-more]");
                openTagMenu(tag, pointFor(event.currentTarget), moreBtn);
              }
            }}
          >
            <span class="tag-row-icon"><Icon name="tag" size={15} /></span>
            <div class="lr-main">
              <span class="lr-title"><span title={tag.name}>{tag.name}</span>{#if tag.message}<span class="chip tag">附注</span>{/if}<span class={`chip ${status.tone}`} data-remote-status title={status.title}>{status.label}</span></span>
              <span class="lr-sub tag-target">
                <code>{shortOid(tag.targetOid)}</code>
                <button type="button" aria-label={`复制标签 ${tag.name} 的目标 Hash`} title="复制完整目标 Hash" onclick={() => copyOid(tag.targetOid)}><Icon name={copied === tag.targetOid ? "check" : "copy"} size={11} class={copied === tag.targetOid ? "tag-copied" : ""} /></button>
                <span>·</span><span title={formatAuthoredAt(tag.createdAt)}>{formatAuthoredAt(tag.createdAt)}</span>
              </span>
              {#if tag.message}<span class="lr-desc">{tag.message}</span>{/if}
            </div>
            <span class="lr-actions">
              {#if status.canPush}
                <button type="button" class="btn btn-secondary btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => push(tag)}><Icon name="arrow-up" size={12} />推送</button>
              {:else}
                <button type="button" class="btn btn-ghost btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => onOpenHistory(tag.targetOid)}><Icon name="history" size={12} />查看提交</button>
              {/if}
              <button
                type="button"
                class="icon-btn sm"
                data-tag-more={tag.name}
                aria-label={`标签 ${tag.name} 的更多操作`}
                aria-haspopup="menu"
                title="更多操作：查看提交、对比、复制、删除"
                onclick={(event) => {
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  openTagMenu(tag, { x: rect.right - 220, y: rect.bottom + 4 }, event.currentTarget);
                }}
              ><Icon name="more" size={14} /></button>
            </span>
          </div>
        {/each}
      {/if}
    </div>
  {/if}

  {#if confirmTag}
    <ConfirmDialog
      title="删除本地标签"
      titleId="tag-delete-title"
      message={`删除本地标签 ${confirmTag.name}？`}
      targets={[{ icon: "tag", name: confirmTag.name, detail: `指向 ${shortOid(confirmTag.targetOid)}${confirmTag.message ? ` · ${confirmTag.message}` : ""}` }]}
      targetsLabel="要删除的标签"
      notes={[
        { tone: "ok", text: "目标提交不会删除，之后可以重新打同名标签。" },
        { tone: "info", text: "远程上的同名标签不会删除。" },
      ]}
      confirmLabel="删除标签"
      confirmIcon="trash"
      busy={writing}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void remove()}
      onCancel={() => {
        if (!writing) void closeConfirm();
      }}
    />
  {/if}
  {#if confirmRemoteDelete}
    {@const pending = confirmRemoteDelete}
    <ConfirmDialog
      title="删除远程标签"
      titleId="tag-delete-remote-title"
      message={`从远程 ${pending.remoteName} 删除标签 ${pending.tag.name}？`}
      targets={[
        {
          icon: "cloud",
          name: `${pending.remoteName} / ${pending.tag.name}`,
          detail: `目标提交 ${shortOid(pending.remoteOid)}${pending.tag.message ? ` · ${pending.tag.message}` : ""}`,
        },
      ]}
      targetsLabel="要删除的远程标签"
      notes={[
        { tone: "warn", text: `将从远程 ${pending.remoteName} 移除标签 ${pending.tag.name}，其他协作者也将不再看到该远程标签。` },
        { tone: "info", text: alsoDeleteLocalTag ? "已勾选同时删除本地同名标签。" : "默认仅删除远程标签，保留本地同名标签。" },
      ]}
      confirmLabel={alsoDeleteLocalTag ? "删除远程与本地标签" : "删除远程标签"}
      confirmIcon="trash"
      busy={writing}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void removeRemote()}
      onCancel={() => {
        if (!writing) void closeRemoteConfirm();
      }}
    >
      <label class="confirm-option">
        <input type="checkbox" class="checkbox" data-delete-remote-tag-local bind:checked={alsoDeleteLocalTag} title={writing ? BUSY_REASON : "勾选后同时删除本地同名标签"} disabled={writing} />
        <span>同时删除本地同名标签 <code>{pending.tag.name}</code><small>不勾选时本地标签不受影响</small></span>
      </label>
    </ConfirmDialog>
  {/if}
  {#if menu}
    <ContextMenu
      request={menu}
      returnFocus={menuReturnFocus}
      onClose={() => {
        menu = null;
        menuReturnFocus = null;
      }}
    />
  {/if}
  {#if errorText && layout !== "pane"}<div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{errorText}</span></div>{/if}
</div>

<style>
  .tag-remote-select {
    width: auto;
    min-width: 96px;
    max-width: 160px;
    height: var(--control-height);
    font-size: var(--text-sm);
  }
</style>
