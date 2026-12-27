<script module lang="ts">
  /* 旧入口的名字：外壳与测试仍从这里取事件名与判定函数，实现统一在 ../terminal.ts。 */
  import * as terminalModel from "../terminal";
  import { effectiveShortcutLabel, formatShortcutLabel } from "../shortcut-bindings.svelte";
  export const TERMINAL_OUTPUT_EVENT = terminalModel.TERMINAL_OUTPUT_EVENT;
  export const TERMINAL_EXIT_EVENT = terminalModel.TERMINAL_EXIT_EVENT;
  export const TERMINAL_CLOSE_REQUESTED_EVENT = terminalModel.TERMINAL_CLOSE_REQUESTED_EVENT;
  export const stripWindowsTerminalReplies = terminalModel.stripWindowsTerminalReplies;
  export const terminalEventApplies = terminalModel.terminalEventApplies;
  export const terminalStatusLabel = terminalModel.terminalStatusLabel;

  const IS_MAC_PANEL = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform ?? "");
  const MOD = IS_MAC_PANEL ? "⌘" : "Ctrl";
  /** 终端局部固定键的展示文案：按面板平台格式化，不手拼修饰键（R18）。 */
  function keys(binding: string): string {
    return formatShortcutLabel(binding, MOD) ?? binding;
  }
</script>

<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { createDrawerSize } from "../drawer-size.svelte";
  import { isImeComposing } from "../shortcut-bindings.svelte";
  import { tabStrip } from "../actions/tabStrip";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import PaneResizer from "./PaneResizer.svelte";
  import { api, listenEvent } from "../api";
  import { normalizeError } from "../errors";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import { checkoutKey } from "../workspaces";
  import {
    MAX_PANES_PER_GROUP,
    MAX_TERMINALS_PER_REPO,
    TERMINAL_FONT_DEFAULT,
    TerminalRouter,
    addGroup,
    clampFontSize,
    cycleGroup,
    emptyLayout,
    focusSession,
    formatDroppedPaths,
    groupOf,
    groupTitles,
    layoutFromSessions,
    removeSession,
    renameGroup,
    replaceSession,
    selectGroup,
    sessionCount,
    shellLabel,
    splitGroup,
    terminalFindProblem,
    terminalFindSummary,
    terminalStateName,
    type TerminalFindOptions,
    type TerminalFindResult,
    type TerminalKeyAction,
    type TerminalLayout,
  } from "../terminal";
  import type { TerminalProfile, TerminalSnapshot } from "../types";
  import ContextMenu, { pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import TerminalPane, { preloadTerminal, type TerminalPaneApi, type TerminalPaneStatus } from "./TerminalPane.svelte";

  /**
   * 工作台底部终端：多标签页、标签页内并排拆分、按仓库保存。
   * 会话保存在后端；切换仓库时卸载画面，回来后按后端列表与快照重新附着，输出不丢。
   * 面板在视图切换时保持挂载，收起只隐藏 DOM，不重建 xterm 或后端会话。
   */
  interface Props {
    /** 当前仓库根目录；每个仓库有自己的一组终端。 */
    path: string;
    remoteConnectionId?: string;
    remoteConnected?: boolean;
    /** 状态栏与命令面板共同控制的展开状态。 */
    open: boolean;
    /** 暂时显示总览时，抽屉不可见但用户并没有主动关闭它。 */
    expanded?: boolean;
    maximized?: boolean;
    theme: "light" | "dark";
    /** 终端字号（设置里保存）；缩放快捷键通过 onFontSize 改它。 */
    fontSize?: number;
    /** 设置里的默认终端类型 id；null 表示平台默认（探测结果第一项）。 */
    defaultProfile?: string | null;
    onClose: () => void;
    onFontSize?: (size: number) => void;
    /** 打开设置的终端分区（「设置默认终端…」入口）。 */
    onOpenSettings?: () => void;
    /** 当前仓库的终端数量变化，用于状态栏的数量提示。 */
    onCountChange?: (count: number, repo: string) => void;
    /** 展开时的实测高度（px）；收起或卸载时回报 0，供外壳抬升 Toast 避让终端。 */
    onHeightChange?: (height: number) => void;
  }

  let {
    path,
    remoteConnectionId,
    remoteConnected = true,
    open,
    expanded,
    maximized = $bindable(false),
    theme,
    fontSize = TERMINAL_FONT_DEFAULT,
    defaultProfile = null,
    onClose,
    onFontSize = () => {},
    onOpenSettings,
    onCountChange,
    onHeightChange,
  }: Props = $props();

  interface SessionInfo {
    label: string;
    profile: string;
    status: TerminalPaneStatus;
  }

  const router = new TerminalRouter(listenEvent);
  let disposed = false;
  const paneApis = new Map<string, TerminalPaneApi>();
  const connections = new Map<string, string>();

  let layouts = $state<Record<string, TerminalLayout>>({});
  let infos = $state<Record<string, SessionInfo>>({});
  let booting = $state<Record<string, boolean>>({});
  let bootErrors = $state<Record<string, string | null>>({});
  let errors = $state<Record<string, string | null>>({});
  const actionError = $derived(errors[path] ?? null);
  let pendingCreate = $state<Record<string, boolean>>({});
  const creating = $derived(Boolean(pendingCreate[path]));
  let profileRequest = 0;
  let viewSequence = 0;
  const profiles = new Map<string, TerminalProfile[]>();
  let menu = $state<ContextMenuRequest | null>(null);
  const ending = new Set<string>();
  let closePrompt = $state.raw<{ repo: string; ids: string[]; titles: string[] } | null>(null);
  let endingGroup = $state(false);
  /** 插入路径时等待终端就绪的上限：覆盖首次加载 xterm 与启动 shell。 */
  const INSERT_WAIT_MS = 8000;
  let findOpen = $state(false);
  let findQuery = $state("");
  let findMiss = $state(false);
  /** 大小写、全词、正则三个开关在面板内共用，关掉查找条也保留，下次打开沿用。 */
  let findOptions = $state<TerminalFindOptions>({ caseSensitive: false, wholeWord: false, regex: false });
  let findResult = $state<TerminalFindResult | null>(null);
  let findProblem = $derived(terminalFindProblem(findQuery, findOptions));
  let findSummary = $derived(findProblem ?? terminalFindSummary(findQuery, findResult, findMiss));
  let renaming = $state<string | null>(null);
  let renameValue = $state("");
  let panel = $state<HTMLElement | null>(null);
  let findInput = $state<HTMLInputElement | null>(null);

  let layout = $derived(layouts[path] ?? emptyLayout());
  let count = $derived(sessionCount(layout));
  let bootError = $derived(bootErrors[path] ?? null);
  let isBooting = $derived(booting[path] === true);
  let activeGroup = $derived(layout.groups.find((group) => group.id === layout.activeGroup) ?? null);
  let titles = $derived(groupTitles(layout, (id) => infos[id]?.label ?? "终端"));
  let focusedInfo = $derived(layout.focused ? (infos[layout.focused] ?? null) : null);
  let atLimit = $derived(count >= MAX_TERMINALS_PER_REPO);
  let splitFull = $derived((activeGroup?.panes.length ?? 0) >= MAX_PANES_PER_GROUP);
  let limitReason = $derived(atLimit ? `每个仓库最多 ${MAX_TERMINALS_PER_REPO} 个终端，请先关闭不用的终端` : "");
  let splitReason = $derived(limitReason || (splitFull ? `一个标签页最多并排 ${MAX_PANES_PER_GROUP} 个终端` : ""));

  let statusInput = $derived({
    starting: isBooting || (focusedInfo?.status.starting ?? false),
    failed: bootError !== null || Boolean(focusedInfo?.status.error),
    sessionId: layout.focused,
    running: focusedInfo?.status.running ?? false,
    exitCode: focusedInfo?.status.exitCode ?? null,
    signal: focusedInfo?.status.signal ?? null,
  });
  let statusText = $derived(terminalStatusLabel(statusInput));
  let stateName = $derived(terminalStateName(statusInput));

  function saveLayout(repo: string, next: TerminalLayout) {
    const previous = layouts[repo];
    layouts[repo] = next;
    const total = sessionCount(next);
    if (!previous || sessionCount(previous) !== total) onCountChange?.(total, repo);
  }

  const size = createDrawerSize(
    "twiglane.terminal.height", () => panel, () => open, () => maximized, (value) => onHeightChange?.(value),
  );

  /**
   * 只有「用户把面板打开」这一刻才会为当前仓库新建终端。面板开着时切换仓库只恢复那个仓库
   * 已有的会话；没有就停在空状态，由用户决定要不要在这里开一个——切项目不该悄悄起一串 shell。
   */
  // 关闭抽屉或切换仓库时，使菜单与等待插入的路径失效。会话本身继续运行。
  $effect(() => {
    void path;
    void remoteConnectionId;
    void open;
    untrack(() => {
      viewSequence += 1;
      profileRequest += 1;
      menu = null;
      closePrompt = null;
      renaming = null;
      dropTarget = null;
      findOpen = false;
      findQuery = "";
      findResult = null;
      findMiss = false;
    });
  });

  let wasOpen = false;
  $effect(() => {
    const isOpen = open;
    const requested = expanded ?? isOpen;
    const repo = path;
    const connection = remoteConnectionId;
    const connected = remoteConnected;
    const justOpened = requested && !wasOpen;
    wasOpen = requested;
    if (!repo) return;
    untrack(() => {
      const previous = connections.get(repo);
      if (connection && previous && previous !== connection) {
        for (const group of layouts[repo]?.groups ?? []) group.panes.forEach(forget);
        saveLayout(repo, emptyLayout());
        booting[repo] = false;
        pendingCreate[repo] = false;
        profiles.delete(previous);
        errors[repo] = "SSH 连接已更换，旧终端已结束，可以新建终端。";
      }
      if (connection) connections.set(repo, connection);
      const current = layouts[repo];
      if (isOpen && connected && (!current || sessionCount(current) === 0) && !booting[repo] && !pendingCreate[repo]) void bootstrap(repo, justOpened);
    });
  });

  onMount(() => () => {
    disposed = true;
    router.dispose();
  });

  /* ------------------------------------------------------------ 会话 */

  function remember(snapshot: TerminalSnapshot) {
    infos[snapshot.sessionId] = {
      label: snapshot.label || shellLabel(snapshot.shell),
      profile: snapshot.profile ?? "",
      status: {
        starting: true,
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        signal: snapshot.signal,
        error: null,
      },
    };
  }

  function forget(sessionId: string) {
    delete infos[sessionId];
    paneApis.delete(sessionId);
  }

  function repoOf(sessionId: string): string | null {
    for (const [repo, value] of Object.entries(layouts)) {
      if (groupOf(value, sessionId)) return repo;
    }
    return null;
  }

  function ownsTerminalConnection(repo: string, connection: string | undefined): boolean {
    return !disposed && (!isRemoteRepositoryKey(repo) || (path === repo && remoteConnectionId === connection && remoteConnected));
  }

  /**
   * 恢复某个仓库的终端：先恢复后端已有会话；都没有时只有 `create` 为真（用户刚展开面板或
   * 明确要求新建）才新建一个。返回是否新建过。
   */
  async function bootstrap(repo: string, create = true, profile: string | null = null): Promise<boolean> {
    const connection = remoteConnectionId;
    if (booting[repo] || pendingCreate[repo] || !ownsTerminalConnection(repo, connection)) return false;
    preloadTerminal();
    void router.start().catch(() => {});
    booting[repo] = true;
    bootErrors[repo] = null;
    try {
      const existing = await api.terminalList(repo);
      if (!ownsTerminalConnection(repo, connection)) return false;
      if (existing.length > 0) {
        existing.forEach(remember);
        saveLayout(repo, layoutFromSessions(existing.map((snapshot) => snapshot.sessionId)));
        return false;
      }
      if (!create || !open || path !== repo) {
        saveLayout(repo, emptyLayout());
        return false;
      }
      const snapshot = await api.terminalCreate(repo, profile);
      // 组件卸载期间完成的新建没有归属，必须回收；已有后台会话仍按仓库保留。
      if (!ownsTerminalConnection(repo, connection)) {
        await api.terminalClose(snapshot.sessionId).catch(() => {});
        return false;
      }
      remember(snapshot);
      saveLayout(repo, addGroup(emptyLayout(), snapshot.sessionId));
      return true;
    } catch (error) {
      if (ownsTerminalConnection(repo, connection)) bootErrors[repo] = normalizeError(error).message;
      return false;
    } finally {
      if (!isRemoteRepositoryKey(repo) || connections.get(repo) === connection) booting[repo] = false;
    }
  }

  /** 新建终端：`split` 时并排进当前标签页，否则开新标签页。 */
  async function create(profile: string | null, split: boolean) {
    const repo = path;
    const connection = remoteConnectionId;
    if (!repo || creating || isBooting || !ownsTerminalConnection(repo, connection)) return;
    const group = layout.activeGroup;
    if (sessionCount(layouts[repo] ?? emptyLayout()) >= MAX_TERMINALS_PER_REPO) {
      errors[repo] = limitReason || `每个仓库最多 ${MAX_TERMINALS_PER_REPO} 个终端，请先关闭不用的终端`;
      return;
    }
    pendingCreate[repo] = true;
    preloadTerminal();
    errors[repo] = null;
    try {
      const snapshot = await api.terminalCreate(repo, profile);
      if (!ownsTerminalConnection(repo, connection)) {
        await api.terminalClose(snapshot.sessionId).catch(() => {});
        return;
      }
      remember(snapshot);
      const current = layouts[repo] ?? emptyLayout();
      const next = split ? splitGroup(current, group, snapshot.sessionId) : addGroup(current, snapshot.sessionId);
      // 启动期间用户已经选择其他终端时，不抢回焦点，也不拆分其他标签。
      saveLayout(repo, current.activeGroup && current.activeGroup !== group ? selectGroup(next, current.activeGroup) : next);
      bootErrors[repo] = null;
    } catch (error) {
      if (ownsTerminalConnection(repo, connection)) errors[repo] = normalizeError(error).message;
    } finally {
      if (!isRemoteRepositoryKey(repo) || connections.get(repo) === connection) pendingCreate[repo] = false;
    }
  }

  /** 外壳的「新建终端」命令：面板还没有终端时由首次展开负责新建，不重复开两个。 */
  export async function newTerminal(profile: string | null = null) {
    const repo = path;
    if (!repo || disposed) return;
    const current = layouts[repo];
    if (!current || sessionCount(current) === 0) {
      if (booting[repo]) return;
      const created = await bootstrap(repo, true, profile);
      if (disposed || path !== repo || !open || created || bootErrors[repo]) return;
    }
    await create(profile, false);
  }

  /**
   * 清理指定仓库在终端面板中的前端元数据（关闭标签并终止该仓库终端后调用）。
   * 仅删除该仓库关联的布局、会话信息、连接映射、错误与不再被其他仓库共享的终端类型缓存，不干扰其他打开中的仓库。
   */
  export function cleanupRepo(repoPath: string): void {
    const targetKey = checkoutKey(repoPath);
    const matches = (candidate: string) => candidate === repoPath || checkoutKey(candidate) === targetKey;

    const matchingRepos = new Set<string>([repoPath]);
    for (const key of Object.keys(layouts)) if (matches(key)) matchingRepos.add(key);
    for (const key of connections.keys()) if (matches(key)) matchingRepos.add(key);
    for (const key of Object.keys(booting)) if (matches(key)) matchingRepos.add(key);
    for (const key of Object.keys(bootErrors)) if (matches(key)) matchingRepos.add(key);
    for (const key of Object.keys(errors)) if (matches(key)) matchingRepos.add(key);
    for (const key of Object.keys(pendingCreate)) if (matches(key)) matchingRepos.add(key);

    const removedConnections = new Set<string>();
    let clearedActive = false;

    for (const repo of matchingRepos) {
      const existing = layouts[repo];
      if (existing) {
        const hadSessions = sessionCount(existing) > 0;
        for (const group of existing.groups) {
          for (const sessionId of group.panes) {
            ending.delete(sessionId);
            forget(sessionId);
          }
        }
        delete layouts[repo];
        if (hadSessions) onCountChange?.(0, repo);
      }

      const conn = connections.get(repo);
      if (conn) {
        removedConnections.add(conn);
        connections.delete(repo);
      }

      delete booting[repo];
      delete bootErrors[repo];
      delete errors[repo];
      delete pendingCreate[repo];
      profiles.delete(repo);

      if (closePrompt && matches(closePrompt.repo)) {
        closePrompt = null;
      }
      if (path && matches(path)) clearedActive = true;
    }

    for (const conn of removedConnections) {
      let stillReferenced = false;
      for (const activeConn of connections.values()) {
        if (activeConn === conn) {
          stillReferenced = true;
          break;
        }
      }
      if (!stillReferenced) profiles.delete(conn);
    }

    if (!isRemoteRepositoryKey(repoPath)) {
      const hasOtherLocal = Object.keys(layouts).some((repo) => !isRemoteRepositoryKey(repo));
      if (!hasOtherLocal) profiles.delete("local");
    }

    if (clearedActive) {
      viewSequence += 1;
      profileRequest += 1;
      menu = null;
      renaming = null;
      dropTarget = null;
      findOpen = false;
      findQuery = "";
      findResult = null;
      findMiss = false;
    }
  }

  async function closeSession(sessionId: string) {
    const repo = repoOf(sessionId);
    if (!repo || ending.has(sessionId)) return;
    const connection = remoteConnectionId;
    ending.add(sessionId);
    errors[repo] = null;
    try {
      await api.terminalClose(sessionId);
    } catch (error) {
      if (!isRemoteRepositoryKey(repo) || remoteConnected) {
        if (ownsTerminalConnection(repo, connection)) errors[repo] = normalizeError(error).message;
        return;
      }
    } finally {
      ending.delete(sessionId);
    }
    if (disposed || (isRemoteRepositoryKey(repo) && connections.get(repo) !== connection)) return;
    const next = removeSession(layouts[repo] ?? emptyLayout(), sessionId);
    saveLayout(repo, next);
    forget(sessionId);
    if (sessionCount(next) === 0 && repo === path) {
      // 最后一个终端关掉后收起面板；下次展开再新建。
      findOpen = false;
      collapse();
    }
  }

  function requestClose(groupId: string, others = false) {
    if (endingGroup || closePrompt || !layout.groups.some((item) => item.id === groupId)) return;
    const groups = layout.groups.filter((item) => others ? item.id !== groupId : item.id === groupId);
    const ids = groups.flatMap((group) => group.panes);
    if (ids.length <= 1) {
      if (ids.length) void closeSession(ids[0]);
      return;
    }
    // 只结束确认时列出的会话，不把新建或重启后的窗格纳入范围。
    closePrompt = { repo: path, ids, titles: groups.map((group) => titles.get(group.id) ?? "终端") };
  }

  async function closeConfirmed() {
    const prompt = closePrompt;
    if (!prompt || endingGroup || path !== prompt.repo) return;
    endingGroup = true;
    try {
      await Promise.all(prompt.ids.filter((id) => repoOf(id) === prompt.repo).map(closeSession));
    } finally {
      endingGroup = false;
      if (closePrompt === prompt) closePrompt = null;
    }
  }

  async function restartSession(sessionId: string) {
    const repo = repoOf(sessionId);
    const connection = remoteConnectionId;
    if (!repo || ending.has(sessionId) || !ownsTerminalConnection(repo, connection)) return;
    ending.add(sessionId);
    errors[repo] = null;
    try {
      const snapshot = await api.terminalRestart(sessionId);
      if (!ownsTerminalConnection(repo, connection)) {
        await api.terminalClose(snapshot.sessionId).catch(() => {});
        return;
      }
      remember(snapshot);
      saveLayout(repo, replaceSession(layouts[repo] ?? emptyLayout(), sessionId, snapshot.sessionId));
      forget(sessionId);
    } catch (error) {
      if (ownsTerminalConnection(repo, connection)) errors[repo] = normalizeError(error).message;
    } finally {
      ending.delete(sessionId);
    }
  }

  async function retryBoot() {
    if (isBooting) return;
    await bootstrap(path);
  }

  /* ------------------------------------------------------------ 布局与焦点 */

  function setLayout(next: TerminalLayout) {
    if (next !== layouts[path]) layouts[path] = next;
  }

  function onPaneFocus(sessionId: string) {
    const current = layouts[path];
    if (!current || (current.focused === sessionId && groupOf(current, sessionId)?.id === current.activeGroup)) return;
    setLayout(focusSession(current, sessionId));
  }

  function onPaneStatus(sessionId: string, status: TerminalPaneStatus) {
    const info = infos[sessionId];
    if (info) info.status = status;
  }

  function registerPane(sessionId: string, paneApi: TerminalPaneApi | null) {
    if (paneApi) paneApis.set(sessionId, paneApi);
    else paneApis.delete(sessionId);
  }

  function focusedApi(): TerminalPaneApi | null {
    return layout.focused ? (paneApis.get(layout.focused) ?? null) : null;
  }

  function selectTab(groupId: string) {
    setLayout(selectGroup(layout, groupId));
  }

  /** 收起面板；焦点在终端里时交还给工作台主区，键盘不会落到已隐藏的元素上。 */
  function collapse() {
    const inside = panel?.contains(document.activeElement);
    onClose();
    if (inside) void tick().then(() => document.querySelector<HTMLElement>("[data-app-main]")?.focus({ preventScroll: true }));
  }

  function toggleMaximize() {
    maximized = !maximized;
    void tick().then(() => focusedApi()?.focus());
  }

  function onPaneAction(sessionId: string, action: TerminalKeyAction) {
    switch (action) {
      case "toggle":
        collapse();
        return;
      case "new":
        void create(null, false);
        return;
      case "split":
        void create(infos[sessionId]?.profile || null, true);
        return;
      case "find":
        void openFind();
        return;
      case "zoom-in":
        onFontSize(clampFontSize(fontSize + 1));
        return;
      case "zoom-out":
        onFontSize(clampFontSize(fontSize - 1));
        return;
      case "zoom-reset":
        onFontSize(TERMINAL_FONT_DEFAULT);
        return;
      case "prev-tab":
        setLayout(cycleGroup(layout, -1));
        return;
      case "next-tab":
        setLayout(cycleGroup(layout, 1));
        return;
      default:
        return;
    }
  }

  /* ------------------------------------------------------------ 菜单 */

  function paneMenu(sessionId: string, event: MouseEvent) {
    const paneApi = paneApis.get(sessionId);
    const info = infos[sessionId];
    const exited = info ? !info.status.running && !info.status.starting && !info.status.error : false;
    const entries: ContextMenuEntry[] = [
      {
        id: "copy",
        label: "复制",
        icon: "copy",
        shortcut: keys(IS_MAC_PANEL ? "Mod+C" : "Mod+Shift+C"),
        disabledReason: paneApi?.hasSelection() ? undefined : "没有选中的文本",
        run: () => void paneApi?.copy(),
      },
      { id: "paste", label: "粘贴", icon: "clipboard", shortcut: keys("Mod+V"), run: () => void paneApi?.paste() },
      { id: "select-all", label: "全选", icon: "select-all", run: () => paneApi?.selectAll() },
      { separator: true },
      { id: "find", label: "查找…", icon: "search", shortcut: keys("Mod+F"), run: () => void openFind() },
      { id: "clear", label: "清屏", icon: "eraser", run: () => paneApi?.clear() },
      { separator: true },
      {
        id: "split",
        label: "拆分终端",
        icon: "split",
        shortcut: keys("Mod+Shift+5"),
        disabledReason: splitReason || undefined,
        run: () => void create(info?.profile || null, true),
      },
      {
        id: "new",
        label: "新建终端",
        icon: "plus",
        shortcut: effectiveShortcutLabel("terminal.new", MOD),
        disabledReason: limitReason || undefined,
        run: () => void create(null, false),
      },
      { separator: true },
    ];
    if (exited) entries.push({ id: "restart", label: "重新启动", icon: "refresh", run: () => void restartSession(sessionId) });
    entries.push({ id: "close", label: "关闭终端", icon: "x", danger: true, run: () => void closeSession(sessionId) });
    menu = { x: event.clientX, y: event.clientY, entries, label: "终端操作" };
  }

  function tabMenu(groupId: string, x: number, y: number) {
    const group = layout.groups.find((item) => item.id === groupId);
    if (!group) return;
    const anchor = group.panes[0];
    // 标签页里当前窗格：焦点所在的优先，其次是这个标签页最后聚焦的。
    // 键盘用户在标签上按 Shift+F10 / 菜单键就能只关一格，不必先把焦点送进终端再右键。
    const current =
      layout.focused && group.panes.includes(layout.focused)
        ? layout.focused
        : group.last && group.panes.includes(group.last)
          ? group.last
          : group.panes[group.panes.length - 1];
    menu = {
      x,
      y,
      label: "终端标签页操作",
      entries: [
        { id: "rename", label: "重命名", icon: "pencil", run: () => startRename(groupId) },
        {
          id: "split",
          label: "拆分终端",
          icon: "split",
          disabledReason:
            limitReason || (group.panes.length >= MAX_PANES_PER_GROUP ? `一个标签页最多并排 ${MAX_PANES_PER_GROUP} 个终端` : undefined),
          run: () => {
            setLayout(selectGroup(layout, groupId));
            void create(infos[anchor]?.profile || null, true);
          },
        },
        { separator: true },
        {
          id: "close-pane",
          label: "关闭当前窗格",
          icon: "x",
          danger: true,
          disabledReason: group.panes.length < 2 ? "只有一个窗格：关闭标签页即可" : undefined,
          run: () => void closeSession(current),
        },
        { id: "close", label: "关闭标签页", icon: "x", danger: true, run: () => requestClose(groupId) },
        {
          id: "close-others",
          label: "关闭其他标签页",
          icon: "x",
          disabledReason: layout.groups.length < 2 ? "没有其他标签页" : undefined,
          danger: true,
          run: () => requestClose(groupId, true),
        },
      ],
    };
  }

  async function loadProfiles(): Promise<TerminalProfile[]> {
    const repo = path;
    const connection = remoteConnectionId;
    const key = connection ?? "local";
    const cached = profiles.get(key);
    if (cached) return cached;
    try {
      const result = await (isRemoteRepositoryKey(repo) ? api.terminalProfiles(repo) : api.terminalProfiles());
      if (ownsTerminalConnection(repo, connection)) profiles.set(key, result);
      return result;
    } catch (error) {
      if (ownsTerminalConnection(repo, connection)) errors[repo] = normalizeError(error).message;
      return [];
    }
  }

  async function profileMenu(anchor: HTMLElement) {
    const repo = path;
    const connection = remoteConnectionId;
    const request = ++profileRequest;
    const list = await loadProfiles();
    if (disposed || !open || request !== profileRequest || !anchor.isConnected || path !== repo || remoteConnectionId !== connection) return;
    const defaultId = !connection && list.some((item) => item.id === defaultProfile) ? defaultProfile : (list[0]?.id ?? null);
    const point = pointFor(anchor);
    const entries: ContextMenuEntry[] = [{ heading: "新建终端" }];
    for (const profile of list) {
      entries.push({
        id: `profile:${profile.id}`,
        label: profile.id === defaultId ? `${profile.label}（默认）` : profile.label,
        icon: "terminal",
        disabledReason: limitReason || undefined,
        run: () => void create(profile.id, false),
      });
    }
    if (list.length === 0) entries.push({ id: "profile:none", label: "没有探测到可用的终端", disabledReason: "当前主机没有可用的终端类型", run: () => {} });
    entries.push(
      { separator: true },
      {
        id: "split",
        label: "拆分当前终端",
        icon: "split",
        shortcut: keys("Mod+Shift+5"),
        disabledReason: count === 0 ? "还没有终端" : splitReason || undefined,
        run: () => void create(layout.focused ? infos[layout.focused]?.profile || null : null, true),
      },
    );
    if (onOpenSettings) {
      entries.push({ separator: true }, { id: "settings", label: "设置默认终端与字号…", icon: "settings", run: onOpenSettings });
    }
    menu = { x: point.x, y: point.y, entries, label: "选择终端类型" };
  }

  /* ------------------------------------------------------------ 标签页 */

  function startRename(groupId: string) {
    const group = layout.groups.find((item) => item.id === groupId);
    if (!group) return;
    renaming = groupId;
    renameValue = titles.get(groupId) ?? "";
    void tick().then(() => {
      const input = panel?.querySelector<HTMLInputElement>("[data-terminal-rename]");
      input?.focus();
      input?.select();
    });
  }

  function commitRename() {
    if (!renaming) return;
    setLayout(renameGroup(layout, renaming, renameValue));
    renaming = null;
    void tick().then(() => focusedApi()?.focus());
  }

  function onTabKey(event: KeyboardEvent, groupId: string) {
    if (event.currentTarget !== event.target || event.defaultPrevented || isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    const index = layout.groups.findIndex((group) => group.id === groupId);
    if (index < 0) return;
    let target = -1;
    if (event.key === "ArrowRight") target = (index + 1) % layout.groups.length;
    else if (event.key === "ArrowLeft") target = (index - 1 + layout.groups.length) % layout.groups.length;
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = layout.groups.length - 1;
    else if (event.key === "Delete") {
      event.preventDefault();
      if (event.repeat) return;
      requestClose(groupId);
      return;
    } else if (event.key === "F2") {
      event.preventDefault();
      startRename(groupId);
      return;
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectTab(groupId);
      void tick().then(() => focusedApi()?.focus());
      return;
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const point = pointFor(event.currentTarget as HTMLElement);
      tabMenu(groupId, point.x, point.y);
      return;
    }
    if (target < 0) return;
    event.preventDefault();
    const next = layout.groups[target];
    selectTab(next.id);
    void tick().then(() => panel?.querySelectorAll<HTMLElement>("[data-terminal-tab]")[target]?.focus());
  }

  function groupState(groupId: string): "running" | "exited" | "failed" | "starting" {
    const group = layout.groups.find((item) => item.id === groupId);
    const states = (group?.panes ?? []).map((id) => infos[id]?.status);
    if (states.some((status) => status?.error)) return "failed";
    if (states.some((status) => status && !status.starting && !status.running)) return "exited";
    if (states.some((status) => !status || status.starting)) return "starting";
    return "running";
  }

  /* ------------------------------------------------------------ 查找 */

  $effect(() => {
    const id = layout.focused;
    const visible = open && findOpen;
    if (!visible || !id) return;
    let live = true;
    untrack(() => {
      findResult = null;
      findMiss = false;
      if (findQuery) void tick().then(() => {
        if (live) runFind("next", true);
      });
    });
    return () => {
      live = false;
      paneApis.get(id)?.clearFind();
    };
  });

  export async function openFind() {
    if (!open || !count) return;
    findOpen = true;
    findMiss = false;
    await tick();
    findInput?.focus();
    findInput?.select();
  }

  function runFind(direction: "next" | "prev", incremental = false) {
    const paneApi = focusedApi();
    if (!paneApi || !findQuery || findProblem) {
      findMiss = false;
      findResult = null;
      if (!findQuery || findProblem) paneApi?.clearFind();
      return;
    }
    findMiss = !paneApi.find(findQuery, direction, { ...findOptions, incremental });
  }

  /** 只接收当前聚焦终端的计数：并排的其他终端不会改写查找条上的数字。 */
  function onFindResults(sessionId: string, result: TerminalFindResult) {
    if (!findOpen || sessionId !== layout.focused) return;
    findResult = result;
    if (result.count > 0) findMiss = false;
  }

  function toggleFindOption(key: keyof TerminalFindOptions) {
    findOptions = { ...findOptions, [key]: !findOptions[key] };
    findResult = null;
    runFind("next", true);
    findInput?.focus();
  }

  function closeFind() {
    findOpen = false;
    findMiss = false;
    findResult = null;
    const paneApi = focusedApi();
    paneApi?.focus();
  }

  function onFindKey(event: KeyboardEvent) {
    if (isImeComposing(event)) return;
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const option = ({ c: "caseSensitive", w: "wholeWord", r: "regex" } as const)[event.key.toLowerCase()];
      if (option) {
        event.preventDefault();
        toggleFindOption(option);
        return;
      }
    }
    if (event.key === "Enter") {
      event.preventDefault();
      runFind(event.shiftKey ? "prev" : "next");
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
    }
  }

  /* ------------------------------------------------------------ 拖入文件 */

  let dropTarget = $state<string | null>(null);

  /** 视口坐标下方的终端格（只看展开且激活的标签页）。 */
  function paneAt(x: number, y: number): string | null {
    if (!open || !panel) return null;
    for (const element of panel.querySelectorAll<HTMLElement>(".terminal-group.active [data-terminal-pane]")) {
      const rect = element.getBoundingClientRect();
      if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) return element.dataset.terminalPane ?? null;
    }
    return null;
  }

  /** 拖动经过时由外壳调用：返回是否落在终端上，落在上面就高亮那一格。 */
  export function dragOver(x: number, y: number): boolean {
    const target = paneAt(x, y);
    dropTarget = isRemoteRepositoryKey(path) ? null : target;
    return target !== null;
  }

  export function dragEnd() {
    dropTarget = null;
  }

  /**
   * 放下文件或目录：落在终端上就按该终端的类型加引号后插入命令行（不回车），返回 true；
   * 不在终端上返回 false，由外壳按原来的「拖入仓库」处理。
   */
  export function dropPaths(paths: string[], x: number, y: number): boolean {
    if (isRemoteRepositoryKey(path)) return false;
    const target = paneAt(x, y);
    dropTarget = null;
    if (!target) return false;
    setLayout(focusSession(layout, target));
    const text = formatDroppedPaths(paths, infos[target]?.profile ?? "");
    if (text) paneApis.get(target)?.insert(text);
    return true;
  }

  /**
   * 从文件树等入口把路径插入当前终端（不回车）：面板由外壳展开，这里等终端就绪后插入。
   * 还没有终端时先按展开流程启动一个；启动失败或超时如实说明，返回 false。
   */
  export async function insertPaths(paths: string[]): Promise<boolean> {
    const repo = path;
    if (!repo || !open || paths.length === 0 || disposed || !remoteConnected) return false;
    const sequence = viewSequence;
    let target = layout.focused;
    if (!target && !isBooting && !creating) void bootstrap(repo);
    const deadline = Date.now() + INSERT_WAIT_MS;
    while (Date.now() < deadline) {
      if (disposed || sequence !== viewSequence || !open || path !== repo || !remoteConnected) return false;
      if (bootErrors[repo]) return false;
      const sessionId = layout.focused;
      target ??= sessionId;
      if (target && sessionId !== target) {
        errors[repo] = "终端已切换，路径没有插入。";
        return false;
      }
      const paneApi = sessionId ? paneApis.get(sessionId) : null;
      if (sessionId && paneApi?.isAttached()) {
        const text = formatDroppedPaths(paths, infos[sessionId]?.profile ?? "");
        // 插入失败（终端已退出）时由那一格就地说明并给出重新启动。
        return text ? paneApi.insert(text) : false;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (disposed || sequence !== viewSequence) return false;
    errors[repo] = "终端还没有准备好，路径没有插入；请稍后重试。";
    return false;
  }

</script>

<aside
  class="terminal-panel"
  class:maximized
  data-terminal-panel
  data-terminal-open={open ? "true" : undefined}
  aria-label="终端"
  hidden={!open}
  style:height={maximized ? undefined : `${size.height}px`}
  bind:this={panel}
>
  {#if open && !maximized}
    <PaneResizer
      class="drawer-resizer terminal-resizer" label="调整终端高度" orientation="horizontal"
      title="拖动调整高度，双击或按 Enter 最大化终端"
      value={size.height} min={size.min} max={size.max} fit={size.fit} reverse step={24}
      onResize={size.resize} onCommit={size.commit} onCancel={size.cancel} reset={toggleMaximize}
    />
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="terminal-head"
    ondblclick={(event) => {
      if (event.target === event.currentTarget) toggleMaximize();
    }}
  >
    <div class="terminal-tabs" use:tabStrip role="tablist" aria-label="终端标签页">
      {#each layout.groups as group (group.id)}
        {@const active = group.id === layout.activeGroup}
        {@const title = titles.get(group.id) ?? "终端"}
        {@const state = groupState(group.id)}
        <div
          class="terminal-tab"
          class:active
          role="tab"
          tabindex={active ? 0 : -1}
          aria-selected={active}
          data-terminal-tab={group.id}
          data-active={active}
          data-state={state}
          title={`${title}（双击重命名，中键关闭）`}
          onclick={() => {
            selectTab(group.id);
            void tick().then(() => focusedApi()?.focus());
          }}
          ondblclick={() => startRename(group.id)}
          onauxclick={(event) => {
            if (event.button === 1) {
              event.preventDefault();
              requestClose(group.id);
            }
          }}
          oncontextmenu={(event) => {
            event.preventDefault();
            tabMenu(group.id, event.clientX, event.clientY);
          }}
          onkeydown={(event) => onTabKey(event, group.id)}
        >
          {#if renaming === group.id}
            <input
              class="terminal-tab-input"
              data-terminal-rename
              aria-label="标签页名称"
              maxlength="40"
              bind:value={renameValue}
              onclick={(event) => event.stopPropagation()}
              ondblclick={(event) => event.stopPropagation()}
              onkeydown={(event) => {
                event.stopPropagation();
                if (isImeComposing(event)) return;
                if (event.key === "Enter") commitRename();
                else if (event.key === "Escape") {
                  renaming = null;
                  void tick().then(() => focusedApi()?.focus());
                }
              }}
              onblur={commitRename}
            />
          {:else}
            <span class="terminal-tab-label">{title}</span>
          {/if}
          {#if group.panes.length > 1}
            <span class="terminal-tab-count" aria-label={`并排 ${group.panes.length} 个终端`}><Icon name="split" size={11} />{group.panes.length}</span>
          {/if}
          <!-- 当前标签页的状态在右侧写全；其他标签页的失败与退出只能在这里看到。 -->
          {#if !active && (state === "failed" || state === "exited")}
            <span class="terminal-tab-state">{state === "failed" ? "失败" : "已退出"}</span>
          {/if}
          <button
            type="button"
            class="terminal-tab-close"
            tabindex="-1"
            aria-label={`关闭 ${title}`}
            title={group.panes.length > 1 ? `关闭标签页并结束 ${group.panes.length} 个终端…` : "关闭标签页并结束终端"}
            onclick={(event) => {
              event.stopPropagation();
              requestClose(group.id);
            }}
          >
            <Icon name="x" size={11} />
          </button>
        </div>
      {/each}
    </div>
    <div class="terminal-new" role="group" aria-label="新建终端">
      <button
        type="button"
        class="icon-btn sm"
        data-terminal-new
        aria-label="新建终端"
        title={limitReason || (effectiveShortcutLabel("terminal.new", MOD) ? `新建终端（${effectiveShortcutLabel("terminal.new", MOD)}）` : "新建终端")}
        disabled={atLimit || creating || isBooting}
        onclick={() => void create(null, false)}
      >
        <Icon name="plus" size={14} />
      </button>
      <button
        type="button"
        class="icon-btn sm terminal-new-more"
        data-terminal-profiles
        aria-label="选择终端类型"
        aria-haspopup="menu"
        title="选择终端类型新建，或设置默认终端"
        onclick={(event) => void profileMenu(event.currentTarget as HTMLElement)}
      >
        <Icon name="chevron-down" size={12} />
      </button>
    </div>
    <span class="terminal-spacer"></span>
    <span class="terminal-status" class:sr-only={stateName === "running"} data-terminal-state={stateName} role="status" aria-live="polite">{statusText}</span>
    <button
      type="button" class="icon-btn sm"
      data-terminal-find-toggle
      aria-label="查找终端输出"
      aria-expanded={findOpen}
      title={count ? `查找终端输出（${keys("Mod+F")}）` : "还没有终端"}
      disabled={!count}
      onclick={() => findOpen ? closeFind() : void openFind()}
    ><Icon name="search" size={14} /></button>
    <button
      type="button"
      class="icon-btn sm"
      data-terminal-split
      aria-label="拆分终端"
      title={count === 0 ? "还没有终端" : splitReason || `拆分终端（${keys("Mod+Shift+5")}）`}
      disabled={count === 0 || Boolean(splitReason) || creating}
      onclick={() => void create(layout.focused ? infos[layout.focused]?.profile || null : null, true)}
    >
      <Icon name="split" size={14} />
    </button>
    <button
      type="button"
      class="icon-btn sm"
      data-terminal-maximize
      aria-label={maximized ? "还原终端面板" : "最大化终端面板"}
      aria-pressed={maximized}
      title={maximized ? "还原面板高度" : "最大化面板，占满工作台"}
      onclick={toggleMaximize}
    >
      <Icon name={maximized ? "minimize" : "maximize"} size={13} />
    </button>
    <!-- ADR-4 #6：关闭单个终端走标签页 × 与终端右键「关闭终端」，收起走状态栏终端开关与快捷键；面板不再重复这两枚按钮。 -->
  </div>
  {#if bootError}
    <div class="terminal-notice error" role="alert" data-terminal-error>
      <Icon name="alert-circle" size={14} />
      <span>{bootError}</span>
      <button type="button" class="btn btn-secondary btn-sm" data-terminal-retry title="重新尝试启动这个仓库的终端" onclick={() => void retryBoot()}>
        重试启动
      </button>
    </div>
  {/if}
  {#if actionError}
    <div class="terminal-notice warn" role="alert" data-terminal-action-error>
      <Icon name="alert" size={14} />
      <span>{actionError}</span>
      <button type="button" class="icon-btn sm" aria-label="关闭提示" onclick={() => (errors[path] = null)}><Icon name="x" size={12} /></button>
    </div>
  {/if}
  <div class="terminal-body">
    {#each layout.groups as group (group.id)}
      {@const active = group.id === layout.activeGroup}
      <div class="terminal-group" data-terminal-group={group.id} class:active role="tabpanel" aria-label={titles.get(group.id)} hidden={!active}>
        {#each group.panes as sessionId (sessionId)}
          <TerminalPane
            {sessionId}
            {router}
            remote={Boolean(remoteConnectionId)}
            connectionLost={!remoteConnected}
            visible={open && active}
            focused={open && active && layout.focused === sessionId}
            {theme}
            {fontSize}
            label={infos[sessionId]?.label ?? "终端"}
            showLabel={group.panes.length > 1}
            dropActive={dropTarget === sessionId}
            onStatus={onPaneStatus}
            onFocus={onPaneFocus}
            onAction={onPaneAction}
            onContextMenu={paneMenu}
            onRestart={restartSession}
            onClosePane={(id) => void closeSession(id)}
            {onFindResults}
            register={registerPane}
          />
        {/each}
      </div>
    {/each}
    {#if count === 0 && !bootError}
      <div class="terminal-empty" role="status">
        {#if isBooting}
          <span class="spinner" aria-hidden="true"></span>正在启动终端…
        {:else}
          <span>这个仓库还没有终端</span>
          <button type="button" class="btn btn-secondary btn-sm" disabled={creating} title={creating ? "正在新建终端" : "在当前仓库根目录打开一个终端"} onclick={() => void create(null, false)}>
            <Icon name="plus" size={13} />在此仓库新建终端
          </button>
        {/if}
      </div>
    {/if}
    {#if findOpen}
      <div class="terminal-find" role="search" aria-label="在终端输出中查找">
        <Icon name="search" size={13} />
        <input
          class="terminal-find-input"
          data-terminal-find
          type="text"
          placeholder="在终端输出中查找"
          aria-label="在终端输出中查找"
          bind:value={findQuery}
          bind:this={findInput}
          oninput={() => runFind("next", true)}
          onkeydown={onFindKey}
        />
        <span
          class="terminal-find-count"
          class:miss={Boolean(findProblem) || findSummary === "无结果"}
          role="status"
          aria-live="polite"
          data-terminal-find-count
        >{findSummary}</span>
        <span class="terminal-find-options" role="group" aria-label="查找选项">
          <button type="button" class="terminal-find-option" aria-pressed={findOptions.caseSensitive} aria-label="区分大小写" title={`区分大小写（${keys("Alt+C")}）`} onclick={() => toggleFindOption("caseSensitive")}>Aa</button>
          <button type="button" class="terminal-find-option" aria-pressed={findOptions.wholeWord} aria-label="全词匹配" title={`全词匹配（${keys("Alt+W")}）`} onclick={() => toggleFindOption("wholeWord")}><span class="word">ab</span></button>
          <button type="button" class="terminal-find-option" aria-pressed={findOptions.regex} aria-label="正则表达式" title={`正则表达式（${keys("Alt+R")}）`} onclick={() => toggleFindOption("regex")}>.*</button>
        </span>
        <span class="terminal-find-sep" aria-hidden="true"></span>
        <button type="button" class="icon-btn sm" aria-label="上一个匹配" title="上一个（Shift+Enter）" disabled={!findQuery || Boolean(findProblem)} onclick={() => runFind("prev")}>
          <Icon name="chevron-up" size={13} />
        </button>
        <button type="button" class="icon-btn sm" aria-label="下一个匹配" title="下一个（Enter）" disabled={!findQuery || Boolean(findProblem)} onclick={() => runFind("next")}>
          <Icon name="chevron-down" size={13} />
        </button>
        <button type="button" class="icon-btn sm" aria-label="关闭查找" title="关闭查找（Esc）" onclick={closeFind}>
          <Icon name="x" size={12} />
        </button>
      </div>
    {/if}
  </div>
  {#if menu}
    <ContextMenu request={menu} onClose={() => (menu = null)} />
  {/if}
</aside>

{#if closePrompt}
  <ConfirmDialog
    title="关闭多个终端" titleId="terminal-group-close-title" icon="terminal"
    message={`将结束以下标签页中的 ${closePrompt.ids.length} 个终端。正在运行的进程可能中断，未保存的输出会丢失。`}
    targets={closePrompt.titles.map((name) => ({ name, icon: "terminal" }))} targetsLabel="要关闭的终端标签页"
    confirmLabel={`结束 ${closePrompt.ids.length} 个终端`}
    busy={endingGroup} onConfirm={() => void closeConfirmed()} onCancel={() => (closePrompt = null)}
  />
{/if}
