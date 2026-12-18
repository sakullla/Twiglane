<script module lang="ts">
  import type { ConflictDraft } from "../conflict";

  /**
   * 逐处处理的草稿在模块级保存：关掉合并 modal、切换文件再回来都不会丢。
   * 键是「仓库路径 + 文件路径」，恢复时由 ConflictResolver 校验工作区内容未变，
   * 外部改过文件或已经写入后，旧草稿自动作废。只在内存里，不落盘。
   */
  const conflictDrafts = new Map<string, ConflictDraft>();
  const conflictProgress = new Map<string, { total: number; done: number }>();
  /** 为了合并到别的分支而切换过来时，记住原来所在的分支（按仓库），完成后提供「切回」。 */
  const switchedFromByRepo = new Map<string, string>();
  /** 冲突处理期间填写的合并说明（按仓库），关掉 modal 再回来不丢。 */
  const messageByRepo = new Map<string, string>();

  export function clearConflictDrafts(): void {
    conflictDrafts.clear();
    conflictProgress.clear();
  }

  /**
   * 沿方向在冲突文件环上找下一个有未处理内容的文件。按环走：跳过的文件转一圈还会回来，
   * 不会有未处理的文件被甩在身后；除当前文件外都不需要处理时返回 null。
   */
  export function adjacentPendingFile(
    paths: readonly string[],
    here: string,
    direction: 1 | -1,
    pending: (path: string) => boolean,
  ): string | null {
    const count = paths.length;
    const start = paths.indexOf(here);
    const origin = start === -1 && direction === -1 ? 0 : start;
    for (let step = 1; step <= count; step += 1) {
      const path = paths[(((origin + direction * step) % count) + count) % count];
      if (path !== here && pending(path)) return path;
    }
    return null;
  }

  export function defaultMergeMessage(source: string, target: string, remote: boolean): string {
    if (!source || !target) return "";
    return remote ? `Merge remote-tracking branch '${source}' into ${target}` : `Merge branch '${source}' into ${target}`;
  }
</script>

<script lang="ts">
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import { untrack } from "svelte";
  import { api } from "../api";
  import { formatShortcutLabel } from "../shortcut-bindings.svelte";
  import type { ExternalToolContext } from "../external-tools";
  import { mainBranchNames } from "../branches";
  import { normalizeError } from "../errors";
  import { portal } from "../portal";
  import { visibleRange, scrollIndexIntoView } from "../layout";
  import { shortOid } from "../history";
  import { abortActionLabel, canCompleteMerge, conflictKindLabel, continueActionLabel, operationCaption, operationVerb, showMergeAbort } from "../resolve";
  import { conflictFileMenu, markerFreeText, mergeSteps, pushState } from "../merge-flow";
  import type {
    BranchRecord,
    ConflictView,
    MergePreview,
    MergeSession,
    OpenedRepository,
    StatusSnapshot,
  } from "../types";
  import { BUSY_REASON, splitPath } from "../ui";
  import ConflictResolver from "./ConflictResolver.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import MergeSetup, { type MergeMode } from "./MergeSetup.svelte";
  import MergeSteps from "./MergeSteps.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import ThreeWayMerge from "./ThreeWayMerge.svelte";
  import { detectEol, keepBothSides } from "../conflict";

  interface Props {
    opened: OpenedRepository;
    focusPath?: string | null;
    /** 预选的来源分支（从分支菜单「合并到当前分支」进入）。 */
    initialSource?: string | null;
    /** 预选的目标分支（从分支菜单「把当前分支合并到此分支」进入）。 */
    initialTarget?: string | null;
    /** 打开时的方式。分叉拉取用设置里的预选；分支菜单「变基」固定为 rebase。 */
    initialMode?: MergeMode | null;
    /** 从主界面「中止合并」进入：读到可中止的会话后直接弹出中止确认，不需要再找按钮。 */
    initialAbort?: boolean;
    disabled: boolean;
    nextId: () => number;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onGeneration: (generation: number) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onOpenStash: () => void;
    onOpenChanges?: () => void;
    onOpenHistory?: () => void;
    /** 完成页的「推送」：交给宿主走统一的同步流程（进度、取消、凭据与失败说明）。 */
    onPush?: () => void;
    /** 作为任务 modal 的内容时不再自带整页面板外框。 */
    embedded?: boolean;
    /** 路由与中止的落点：任务 modal 把它们并入标题行，不再多占一条工具行。 */
    headTarget?: HTMLElement | null;
    /** 提供时在底部操作条放一个「关闭」，与主操作同一行。 */
    onClose?: () => void;
    /** 关闭按钮的文字；缺省为「关闭」，完成后为「完成」。 */
    closeLabel?: string;
    /** 设置里的分支分组，传给合并方向的分支选择器。 */
    branchGroups?: boolean;
    /** 会话操作变化时上报给宿主的窗口标题：还原不能被标题写成“合并分支”。 */
    onOperation?: (operation: string, unresolved: number) => void;
    /** 压缩合并（Squash）干净完成后交给外壳：切回改动视图并在草稿为空时预填默认摘要。 */
    onSquashDone?: (summary: string | null) => void;
    /** R9 外部 Merge 工具（仅本地仓库）：在冲突解决工具条提供入口；toolId 为所选工具，缺省按默认解析。 */
    onOpenExternalMerge?: (path: string, toolId?: string | null) => void;
    externalMergeDisabledReason?: string | null;
    /** R11 外部工具配置上下文（工具名、其余工具、未配置时的设置入口）。 */
    externalTools?: ExternalToolContext | null;
  }

  let {
    opened,
    focusPath = null,
    initialSource = null,
    initialTarget = null,
    initialMode = null,
    initialAbort = false,
    disabled,
    nextId,
    onSnapshot,
    onGeneration,
    onFailure,
    onNotice,
    onOpenStash,
    onOpenChanges,
    onOpenHistory,
    onPush,
    embedded = false,
    headTarget = null,
    onClose,
    closeLabel,
    branchGroups = true,
    onOperation,
    onSquashDone,
    onOpenExternalMerge,
    externalMergeDisabledReason = null,
    externalTools = null,
  }: Props = $props();

  /* R19 矮窗口（高 ≤ 720px）：合并配置区折叠为一行摘要条，把高度让给提交 / 文件明细；可展开修改。 */
  const SHORT_WINDOW_QUERY = "(max-height: 720px)";
  let shortWindow = $state(false);
  let setupExpanded = $state(false);
  $effect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(SHORT_WINDOW_QUERY);
    const sync = () => (shortWindow = query.matches);
    sync();
    query.addEventListener?.("change", sync);
    return () => query.removeEventListener?.("change", sync);
  });
  let setupCollapsed = $derived(shortWindow && !setupExpanded);

  const MODE_SUMMARY: Record<MergeMode, string> = {
    merge: "创建合并提交",
    "ff-only": "仅快进",
    rebase: "变基",
    squash: "压缩合并",
  };

  /** 摘要条上的检查结论：与配置区里的结论同源，只取一句。 */
  function setupVerdict(): { tone: "ok" | "warn" | "info"; text: string } {
    if (!source || !target) return { tone: "info", text: "选择两个分支" };
    if (previewError) return { tone: "warn", text: previewError };
    if (!readyPreview) return { tone: "info", text: previewing ? "正在检查…" : "等待检查" };
    if (!readyPreview.canStart) return { tone: "warn", text: readyPreview.note };
    if (readyPreview.conflictCheck === "conflicts") return { tone: "warn", text: `预计有冲突 · 带入 ${readyPreview.incoming} 个提交` };
    return { tone: "ok", text: `可以开始 · 带入 ${readyPreview.incoming} 个提交` };
  }

  const navPrevHint = `上一个未处理文件（${formatShortcutLabel("Alt+ArrowUp")} / Shift+F7）`;
  const navNextHint = `下一个未处理文件（${formatShortcutLabel("Alt+ArrowDown")} / F7）`;

  interface Finished {
    source: string;
    target: string;
    fastForwarded: boolean;
    rebased: boolean;
    squashed?: boolean;
    squashMessage?: string | null;
    oid: string | null;
    commits: number;
    outgoing?: number;
    filesTotal?: number;
    resolvedPaths?: string[];
    switchedFrom: string | null;
    /** 这次完成的是还原提交，不是分支合并：完成页不能提供“再合并一次”。 */
    revert?: boolean;
  }

  let session = $state.raw<MergeSession | null>(null);
  let lastPreview = $state<MergePreview | null>(null);
  let branches = $state<BranchRecord[]>([]);
  /** 主干分支（本地默认分支及其远程对应分支），分支下拉框里用星标。 */
  let mainBranches = $state<string[]>([]);
  let source = $state(untrack(() => initialSource ?? ""));
  let target = $state(untrack(() => initialTarget ?? ""));
  let mode = $state<MergeMode>(untrack(() => initialMode ?? "merge"));
  let modeTouched = $state(untrack(() => initialMode !== null));
  let confirmingRebase = $state(false);
  let setupMessage = $state("");
  let messageTouched = $state(false);
  let preview = $state<MergePreview | null>(null);
  let previewing = $state(false);
  let previewError = $state<string | null>(null);
  let previewNonce = $state(0);
  /** 分支名到提交 oid。分支列表不带 oid，由历史首页的引用标注得出，不在首页的分支没有记录。 */
  let branchTips = $state<Record<string, string>>({});
  let finished = $state<Finished | null>(null);
  let view = $state<ConflictView | null>(null);
  let resultText = $state("");
  let message = $state(untrack(() => messageByRepo.get(opened.summary.path) ?? ""));
  let busy = $state(false);
  let errorText = $state<string | null>(null);
  /**
   * 写入前被 generation 校验拦下（仓库刚有变化）：这不是失败，什么都没写。
   * 用中性说明代替红色错误和错误提示，同时按最新状态重新检查。
   */
  let staleText = $state<string | null>(null);
  let aborting = $state(false);
  let abortNote = $state("");
  let abortPaths = $state<string[]>([]);
  /** 主界面的中止请求只兑现一次：取消确认后不会因为重新读取而再弹出。 */
  let abortRequested = untrack(() => !initialAbort);
  let resolvedPaths = $state<string[]>([]);
  let fileFilter = $state("");
  let progressTick = $state(0);
  let loadedKey = "";
  let loadedRepo = "";
  let sessionReloadNonce = $state(0);
  let loadFailed = $state(false);
  let openedFocus = "";
  let autoOpenedKey = "";
  let previewToken = 0;
  /** 上一次预检成功时的仓库状态；与当前状态相同说明结论仍然成立。 */
  let previewedState = "";
  /** session 与 branchTips 同时读到的 generation；不一致时为 0。 */
  let factsGeneration = 0;
  let footFile = $state<HTMLDivElement | null>(null);

  let blocked = $derived(disabled || busy);
  let current = $derived(opened.snapshot.branch.detached || opened.snapshot.branch.unborn ? null : opened.snapshot.branch.name);
  let active = $derived(
    session?.operation === "merge" ||
      session?.operation === "squash" ||
      session?.operation === "unmerged" ||
      session?.operation === "rebase" ||
      session?.operation === "cherry-pick" ||
      session?.operation === "revert",
  );
  function canAbortSession(op: string, canAbort: boolean): boolean {
    return showMergeAbort(op, canAbort) || (op === "squash" && canAbort);
  }
  /** 合并进行中：头部和底部都收成一条细条，把高度让给冲突内容。 */
  let strip = $derived(Boolean(session && active));
  let external = $derived(Boolean(session && session.operation !== "none" && !active));
  let conflictTotal = $derived((session?.unresolved ?? 0) + resolvedPaths.length);
  let resolvedPercent = $derived(conflictTotal > 0 ? Math.round((resolvedPaths.length / conflictTotal) * 100) : 0);
  let currentLabel = $derived(session?.target ?? opened.snapshot.branch.name ?? "当前分支");
  let incomingLabel = $derived(
    session?.source ??
      (session?.operation === "revert"
        ? "被还原的提交"
        : session?.operation === "unmerged"
          ? "另一侧"
          : "来源分支"),
  );
  let filterNeedle = $derived(fileFilter.trim().toLowerCase());
  let filteredConflicts = $derived(
    (session?.conflicts ?? []).filter((entry) => !filterNeedle || entry.path.toLowerCase().includes(filterNeedle)),
  );
  let filteredResolved = $derived(
    resolvedPaths.filter((path) => !filterNeedle || path.toLowerCase().includes(filterNeedle)),
  );
  const CONFLICT_ROW_HEIGHT = 60;
  let conflictList = $state<HTMLDivElement | null>(null);
  let conflictScroll = $state(0);
  let conflictViewport = $state(0);
  let conflictRows = $derived([
    ...filteredConflicts.map((entry) => ({ path: entry.path, entry })),
    ...filteredResolved.map((path) => ({ path, entry: null })),
  ]);
  let conflictRange = $derived(visibleRange(conflictRows.length, conflictScroll, conflictViewport || 480, CONFLICT_ROW_HEIGHT));
  let visibleConflicts = $derived(conflictRows.slice(conflictRange.start, conflictRange.end));
  // 剩余冲突数降到筛选输入框隐藏阈值（<=6）时自动清空筛选，避免残留过滤藏住剩余未解决冲突。
  $effect(() => {
    if ((session?.conflicts.length ?? 0) <= 6 && fileFilter !== "") {
      fileFilter = "";
    }
  });
  $effect(() => {
    void fileFilter;
    conflictScroll = 0;
    if (conflictList) conflictList.scrollTop = 0;
  });
  $effect(() => {
    const path = view?.path;
    if (!path || !conflictList) return;
    const index = conflictRows.findIndex((row) => row.path === path);
    untrack(() => {
      conflictScroll = scrollIndexIntoView(index, conflictScroll, conflictViewport || 480, CONFLICT_ROW_HEIGHT);
      if (conflictList) conflictList.scrollTop = conflictScroll;
    });
  });
  let operation = $derived(session?.operation ?? null);
  /** 完成页仍属于还原会话：此时 session 已回到 none，标题和标签必须继续显示还原。 */
  let displayOperation = $derived(finished?.revert ? "revert" : session?.operation ?? "none");
  let displayUnresolved = $derived(finished ? 0 : session?.unresolved ?? 0);
  /** 标题跟随当前会话：还原冲突显示“还原冲突”，还原无冲突显示“还原提交”。 */
  $effect(() => {
    if (!session && !finished) return;
    onOperation?.(displayOperation, displayUnresolved);
  });
  /** 预检依赖的实际仓库状态。generation 推进但它不变时不重新检查：预检不能触发自己。 */
  let repoState = $derived.by(() => {
    const snapshot = session?.snapshot;
    if (!snapshot) return "";
    const tracked = snapshot.files.filter((file) => !file.untracked).map((file) => `${file.path}:${file.staged}:${file.unstaged}`);
    return JSON.stringify([
      opened.summary.path,
      snapshot.branch.name,
      snapshot.branch.headOid,
      branchTips[source.trim()] ?? null,
      branchTips[target.trim()] ?? null,
      tracked,
    ]);
  });
  let sourceRemote = $derived(branches.find((branch) => branch.name === source)?.remote ?? false);
  let readyPreview = $derived(preview && preview.source === source && preview.target === target ? preview : null);
  let switchedFrom = $derived.by(() => {
    void progressTick;
    return switchedFromByRepo.get(opened.summary.path) ?? null;
  });

  /** 跨文件跳转打开的文件落在哪一处；用户直接点开时为 null。 */
  let entry = $state<"first" | "last" | null>(null);
  /** 跳到不能逐处处理的文件后，焦点交给编辑区，F7 和按钮都还能继续走。 */
  let landOnEditor = $state(false);
  let editorHost = $state<HTMLDivElement | null>(null);
  let conflictPaths = $derived((session?.conflicts ?? []).map((item) => item.path));
  let fileIndex = $derived(resolvedPaths.length + Math.max(0, conflictPaths.indexOf(view?.path ?? "")) + 1);
  let pendingElsewhere = $derived(conflictPaths.filter((path) => path !== view?.path && filePending(path)).length);

  function draftKey(path: string): string {
    return `${opened.summary.path}\u0000${path}`;
  }

  function fileProgress(path: string): { total: number; done: number } | null {
    void progressTick;
    return conflictProgress.get(draftKey(path)) ?? null;
  }

  /** 没打开过、没有逐处结构（二进制、整文件编辑）或还有未选的一处，都算未处理。 */
  function filePending(path: string): boolean {
    const progress = fileProgress(path);
    return !progress || progress.total === 0 || progress.done < progress.total;
  }

  $effect(() => {
    if (!landOnEditor || blocked || !view || view.editable) return;
    landOnEditor = false;
    editorHost?.focus({ preventScroll: true });
  });

  /** 当前文件这个方向走完了：切到下一个有未处理内容的文件；没有时说明还差什么，不空转。 */
  function leaveFile(direction: 1 | -1, stay = false): boolean {
    const state = session;
    const here = view;
    if (!state || !here) return false;
    if (blocked) return true;
    const target = adjacentPendingFile(conflictPaths, here.path, direction, filePending);
    if (target) {
      openConflict(target, direction === 1 ? "first" : "last");
      return true;
    }
    if (stay) return false;
    const left = state.unresolved;
    const finish = continueLabel(state.operation);
    onNotice(
      filePending(here.path)
        ? `没有其他未处理的文件。明确标记这个文件后可以${finish}。`
        : left > 1
          ? `全部冲突都已处理，把这 ${left} 个文件标记为已解决后可以${finish}。`
          : `全部冲突都已处理，标记这个文件后可以${finish}。`,
    );
    return false;
  }

  function onEditorKey(event: KeyboardEvent) {
    if (!view || view.editable) return;
    const down = (event.altKey && event.key === "ArrowDown") || (event.key === "F7" && !event.shiftKey);
    const up = (event.altKey && event.key === "ArrowUp") || (event.key === "F7" && event.shiftKey);
    if (!down && !up) return;
    if ((event.target as HTMLElement).closest("input")) return;
    event.preventDefault();
    leaveFile(down ? 1 : -1);
  }

  /** 当前已知的最新代次：不让落后的 session.generation 盖过宿主已经拿到的新 generation。 */
  function currentGeneration(): number {
    return Math.max(opened.generation, session?.generation ?? 0);
  }

  /** 只读读取遇到 stale 时吸收新代次重试一次，避免把写后的跟随读取误报成「这次没有执行任何操作」。 */
  async function readWithStaleRetry<T>(
    repo: string,
    initialGeneration: number,
    request: (generation: number) => Promise<T>,
  ): Promise<T> {
    try {
      return await request(initialGeneration);
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined) throw error;
      if (opened.summary.path !== repo) throw error;
      onGeneration(failure.generation);
      return await request(failure.generation);
    }
  }

  $effect(() => {
    const key = `${opened.summary.path}:${opened.generation}:${sessionReloadNonce}`;
    if (key === loadedKey) return;
    loadedKey = key;
    void loadSession(key);
  });

  /** 没有预选时的默认方向：用主干更新当前分支（最常见），否则选第一个其他本地分支。 */
  function defaultSource(listed: BranchRecord[], into: string | null): string {
    const local = listed.filter((branch) => !branch.remote && branch.name !== into);
    const base = ["main", "master", "develop", "dev", "trunk"].find((name) => local.some((branch) => branch.name === name));
    return base ?? local[0]?.name ?? listed.find((branch) => branch.name !== into && !branch.name.endsWith("/HEAD"))?.name ?? "";
  }

  async function loadSession(key: string, targetGeneration?: number, attempt = 0) {
    const repo = opened.summary.path;
    const generation = targetGeneration ?? opened.generation;
    errorText = null;
    loadFailed = false;
    if (loadedRepo !== opened.summary.path) {
      loadedRepo = opened.summary.path;
      resolvedPaths = [];
      session = null;
      view = null;
    }
    try {
      const [next, listed] = await Promise.all([
        api.mergeSession(repo, generation, nextId()),
        api.branchState(repo, generation, nextId()),
      ]);
      if (loadedKey !== key || opened.summary.path !== repo) return;
      if (!session || next.generation >= session.generation) session = next;
      branches = listed.branches;
      mainBranches = [...mainBranchNames(listed)];
      branchTips = Object.fromEntries(listed.branches.filter((branch) => branch.targetOid).map((branch) => [branch.name, branch.targetOid!]));
      factsGeneration = listed.generation === next.generation ? next.generation : 0;
      onGeneration(next.generation);
      const here = next.snapshot.branch.detached || next.snapshot.branch.unborn ? null : next.snapshot.branch.name;
      if (!target) target = here ?? listed.branches.find((branch) => !branch.remote)?.name ?? "";
      if (!source) {
        source = initialTarget && here && here !== target ? here : defaultSource(listed.branches, target);
      }
      if (!abortRequested) {
        abortRequested = true;
        if (canAbortSession(next.operation, next.canAbort)) {
          askAbort();
        } else {
          onNotice("当前没有可以中止的合并、变基、拣选或还原。");
        }
      }
      if (!message && next.operation === "merge") {
        message = next.source && next.target ? defaultMergeMessage(next.source, next.target, next.source.includes("/")) : "合并分支";
      }
    } catch (error) {
      if (loadedKey !== key || opened.summary.path !== repo) return;
      const failure = normalizeError(error);
      // 过期只说明这次读取落后了：新 generation 会再读一次，不算失败。
      if (failure.code === "stale" && failure.generation !== undefined) {
        const nextGen = failure.generation;
        onGeneration(nextGen);
        // 宿主已处在 >= nextGen 时 onGeneration 是空操作；直接按最新 generation 重试，避免会话停在旧代次。
        if (nextGen <= opened.generation && attempt < 2) {
          void loadSession(key, nextGen, attempt + 1);
        }
        return;
      }
      loadFailed = true;
      errorText = failure.message;
      onFailure(failure);
    }
  }

  async function run(action: () => Promise<void>) {
    if (blocked) return;
    busy = true;
    errorText = null;
    staleText = null;
    try {
      await action();
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "stale") {
        const nextGen = failure.generation;
        if (nextGen !== undefined) onGeneration(nextGen);
        previewNonce += 1;
        // 宿主已处在 >= nextGen（或错误未带代次）时主动重读会话，防止 session.generation 永久卡死。
        if (nextGen === undefined || opened.generation >= nextGen) {
          sessionReloadNonce += 1;
        }
        staleText = "仓库刚刚有变化，这次没有执行任何操作。已按最新状态重新检查，请确认结果后再继续。";
        return;
      }
      errorText = failure.message;
      onFailure(failure);
    } finally {
      busy = false;
    }
  }

  // 两端选定后自动做只读检查（防抖），不需要用户再点「检查」。
  // 只依赖分支、手动重新检查和 repoState，不读 generation：Git 为预检写入内部对象时，
  // generation 可能被推进，跟着重跑就成了循环。旧结果保留到新结果到达。
  $effect(() => {
    const from = source.trim();
    const into = target.trim();
    const state = repoState;
    void previewNonce;
    const token = ++previewToken;
    if (!state || operation !== "none" || finished || !from || !into) {
      previewing = false;
      return;
    }
    previewing = true;
    previewError = null;
    const timer = setTimeout(() => void runPreview(from, into, state, token), 180);
    return () => clearTimeout(timer);
  });

  async function runPreview(from: string, into: string, state: string, token: number) {
    const repo = opened.summary.path;
    const ask = (generation: number) => api.mergePreview(repo, from, into === current ? null : into, generation, nextId());
    try {
      let result: MergePreview;
      try {
        result = await ask(opened.generation);
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code !== "stale" || failure.generation === undefined) throw failure;
        if (token !== previewToken) return;
        // 同一轮检查换新 generation 重试一次，不重走防抖，界面不多闪一轮。
        onGeneration(failure.generation);
        result = await ask(failure.generation);
      }
      if (token !== previewToken) return;
      preview = result;
      previewedState = state;
      if (result.generation > opened.generation) onGeneration(result.generation);
      if (result.fastForward) {
        if (!modeTouched || mode === "rebase") mode = "ff-only";
      } else if (mode === "ff-only") {
        mode = "merge";
      }
    } catch (error) {
      if (token !== previewToken) return;
      const failure = normalizeError(error);
      if (failure.code === "stale") {
        // 重试后仍然过期：不再自动重来。有旧结果就留着，开始时由 generation 校验拦截。
        if (failure.generation !== undefined) onGeneration(failure.generation);
        if (!readyPreview) previewError = "仓库正在变化，这次没有完成检查。";
        return;
      }
      preview = null;
      previewError = failure.message;
    } finally {
      if (token === previewToken) previewing = false;
    }
  }

  /** 预检结论是否在较新的 generation 上仍然成立：依据没变，且两端分支的位置都确实读到了。 */
  function startGeneration(checked: MergePreview): number {
    const located = (name: string) => name === current || branchTips[name] !== undefined;
    const unchanged = previewedState === repoState && located(checked.source) && located(checked.target);
    return unchanged ? Math.max(checked.generation, factsGeneration) : checked.generation;
  }

  $effect(() => {
    if (messageTouched) return;
    setupMessage = defaultMergeMessage(source, target, sourceRemote);
  });

  function setSource(value: string) {
    source = value;
    modeTouched = false;
    staleText = null;
    preview = null;
  }

  function setTarget(value: string) {
    target = value;
    modeTouched = false;
    staleText = null;
    preview = null;
  }

  function swap() {
    if (sourceRemote) return;
    const from = source;
    source = target;
    target = from;
    modeTouched = false;
    preview = null;
  }

  function pick(from: string, into: string) {
    source = from;
    target = into;
    modeTouched = false;
    preview = null;
  }

  /**
   * 实际执行的方式：
   * - 可快进时允许在「快进（ff-only）」「强制合并提交（merge / --no-ff）」「压缩合并（squash）」之间选择；
   * - 分叉时允许在「创建合并提交（merge）」「变基（rebase）」「压缩合并（squash）」之间选择。
   */
  let effectiveMode = $derived<MergeMode>(
    readyPreview?.fastForward
      ? (mode === "merge" || mode === "squash" ? mode : "ff-only")
      : (mode === "ff-only" ? "merge" : mode),
  );

  function confirmStart() {
    if (!readyPreview?.canStart) return;
    if (effectiveMode === "rebase") {
      if (target !== current) return;
      confirmingRebase = true;
      return;
    }
    void beginIntegration();
  }

  function beginIntegration() {
    const checked = readyPreview;
    if (!checked?.canStart) return;
    const chosenMode: MergeMode = effectiveMode;
    if (chosenMode === "rebase" && target !== current) return;
    confirmingRebase = false;
    lastPreview = checked;
    const repo = opened.summary.path;
    const note = setupMessage.trim() || defaultMergeMessage(checked.source, checked.target, sourceRemote);
    void run(async () => {
      const started = await api
        .startMerge(
          repo,
          checked.source,
          chosenMode === "rebase" ? null : checked.needsSwitch ? checked.target : null,
          chosenMode,
          startGeneration(checked),
          nextId(),
        )
        .catch((error: unknown) => {
          // 写入前被 generation 校验拦下：结论已不可信，run() 按最新状态重新检查并给出中性说明。
          throw error;
        });
      if (opened.summary.path !== repo) return;
      if (started.switchedFrom) {
        switchedFromByRepo.set(repo, started.switchedFrom);
        progressTick += 1;
      }
      onSnapshot(started.snapshot);
      resolvedPaths = [];
      view = null;
      preview = null;
      if (started.squashed) {
        session = started;
        finished = {
          source: checked.source,
          target: checked.target,
          fastForwarded: false,
          rebased: false,
          squashed: true,
          squashMessage: started.squashMessage ?? null,
          oid: started.snapshot.branch.headOid,
          commits: checked.incoming,
          outgoing: checked.outgoing,
          filesTotal: checked.filesTotal,
          resolvedPaths: [],
          switchedFrom: started.switchedFrom ?? null,
        };
        onSquashDone?.(started.squashMessage ?? null);
        return;
      }
      if (started.rebased) {
        session = started;
        finished = {
          source: checked.source,
          target: checked.target,
          fastForwarded: false,
          rebased: true,
          oid: started.snapshot.branch.headOid,
          commits: checked.incoming,
          outgoing: checked.outgoing,
          filesTotal: checked.filesTotal,
          resolvedPaths: [],
          switchedFrom: null,
        };
        return;
      }
      if (started.fastForwarded) {
        session = started;
        finished = {
          source: checked.source,
          target: checked.target,
          fastForwarded: true,
          rebased: false,
          oid: started.snapshot.branch.headOid,
          commits: checked.incoming,
          outgoing: checked.outgoing,
          filesTotal: checked.filesTotal,
          resolvedPaths: [],
          switchedFrom: started.switchedFrom ?? null,
        };
        return;
      }
      if (started.operation === "merge" && started.unresolved === 0) {
        const done = await api.completeMerge(repo, note, Math.max(started.generation, opened.generation), nextId());
        if (opened.summary.path !== repo) return;
        onSnapshot(done.snapshot);
        try {
          const refreshed = await readWithStaleRetry(repo, Math.max(done.generation, opened.generation), (gen) =>
            api.mergeSession(repo, gen, nextId()),
          );
          if (opened.summary.path === repo) session = refreshed;
        } catch {
          sessionReloadNonce += 1;
        }
        finished = {
          source: checked.source,
          target: checked.target,
          fastForwarded: false,
          rebased: false,
          oid: done.oid,
          commits: checked.incoming,
          outgoing: checked.outgoing,
          filesTotal: checked.filesTotal || done.files.length,
          resolvedPaths: [],
          switchedFrom: started.switchedFrom ?? null,
        };
        // 完成页已经说明结果，不再额外弹提示。
        return;
      }
      message = note;
      messageByRepo.set(repo, note);
      session = started;
      onNotice(started.note);
    });
  }

  function switchBack() {
    const back = switchedFrom;
    if (!back) return;
    const repo = opened.summary.path;
    void run(async () => {
      const state = await api.switchBranch(repo, back, opened.generation, nextId());
      switchedFromByRepo.delete(repo);
      progressTick += 1;
      onSnapshot(state.snapshot);
      onNotice(`已切回 ${back}。`);
      if (finished) finished = { ...finished, switchedFrom: null };
    });
  }

  function startOver() {
    finished = null;
    preview = null;
    messageTouched = false;
    source = defaultSource(branches, current);
    target = current ?? target;
  }

  function openConflict(path: string, landing: "first" | "last" | null = null) {
    const state = session;
    if (!state) return;
    if (view?.path === path) return;
    const repo = opened.summary.path;
    void run(async () => {
      let next: ConflictView;
      try {
        next = await api.conflictView(repo, path, currentGeneration(), nextId());
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code !== "stale" || failure.generation === undefined || opened.summary.path !== repo) throw error;
        onGeneration(failure.generation);
        next = await api.conflictView(repo, path, failure.generation, nextId());
      }
      if (opened.summary.path !== repo) return;
      entry = landing;
      landOnEditor = landing !== null;
      view = next;
      resultText = next.result.text ?? "";
      onGeneration(next.generation);
    });
  }

  $effect(() => {
    const path = focusPath;
    const state = session;
    if (!path || !state) return;
    if (state.operation !== "merge" && state.operation !== "squash" && state.operation !== "unmerged" && state.operation !== "rebase" && state.operation !== "cherry-pick" && state.operation !== "revert") return;
    const key = `${state.generation}:${path}`;
    if (openedFocus === key) return;
    if (!state.conflicts.some((entry) => entry.path === path)) return;
    openedFocus = key;
    openConflict(path);
  });

  $effect(() => {
    const state = session;
    if (!state || view || busy) return;
    const first = state.conflicts[0];
    if (!first) return;
    const key = `${opened.summary.path}:${state.generation}:${first.path}`;
    if (autoOpenedKey === key) return;
    autoOpenedKey = key;
    openConflict(first.path);
  });

  function applyTextChoice(choice: "ours" | "theirs" | "both") {
    if (!view?.editable) return;
    const ours = view.ours.text ?? "";
    const theirs = view.theirs.text ?? "";
    if (choice === "ours") resultText = ours;
    else if (choice === "theirs") resultText = theirs;
    else resultText = keepBothSides(ours, theirs, detectEol(view.result.text, ours, theirs));
  }

  function storeDraft(path: string, draft: ConflictDraft, progress: { total: number; done: number }) {
    const key = draftKey(path);
    conflictDrafts.set(key, draft);
    const previous = conflictProgress.get(key);
    if (previous?.total !== progress.total || previous?.done !== progress.done) {
      conflictProgress.set(key, progress);
      progressTick += 1;
    }
  }

  function resolve(choice: string, content?: string) {
    const selected = view;
    if (!session || !selected) return;
    const text = choice === "text" ? (content ?? resultText) : null;
    void run(() => applyResolution(selected.path, choice, text));
  }

  /**
   * 写入一个文件的解决结果。可以是正在打开的文件，也可以是右键菜单里的另一个文件：
   * 后者写完保持当前打开的文件不动；前者解决后跳到下一个冲突文件。始终带当前已知的最新 generation 写入。
   */
  async function applyResolution(path: string, choice: string, text: string | null, generationOverride?: number) {
    const state = session;
    if (!state) return;
    const repo = opened.summary.path;
    const selected = view;
    const generation = generationOverride ?? currentGeneration();
    const next = await api.resolveConflict(repo, path, choice, text, generation, nextId());
    if (opened.summary.path !== repo) return;
    session = next;
    const stillConflicted = next.conflicts.some((entry) => entry.path === path);
    if (!stillConflicted) {
      resolvedPaths = [...new Set([...resolvedPaths, path])];
      conflictDrafts.delete(draftKey(path));
      conflictProgress.delete(draftKey(path));
      progressTick += 1;
    }
    onSnapshot(next.snapshot);
    if (selected && selected.path !== path) {
      if (!stillConflicted) onNotice(`${path} 已标记为已解决。`);
      return;
    }
    {
      if (stillConflicted) {
        view = selected;
      } else if (next.conflicts[0]) {
        const nextPath = next.conflicts[0].path;
        try {
          const nextView = await readWithStaleRetry(repo, Math.max(next.generation, opened.generation), (gen) =>
            api.conflictView(repo, nextPath, gen, nextId()),
          );
          if (opened.summary.path !== repo) return;
          entry = "first";
          landOnEditor = true;
          view = nextView;
          resultText = nextView.result.text ?? "";
          onGeneration(nextView.generation);
        } catch {
          // 解决写入本身已经成功；若读取下一个冲突文件时仓库刚好又变了，留给自动加载接管，绝不误报未执行。
          view = null;
        }
        onNotice(`${path} 已标记为已解决，已打开下一个冲突文件。`);
      } else {
        view = null;
        onNotice(`${path} 已标记为已解决，所有冲突文件均已处理。`);
      }
    }
  }

  /** 右键「整个文件采用一侧」：由后端取那一侧的完整版本写回，和解决器里的同名动作一致。 */
  function takeSide(path: string, choice: "ours" | "theirs") {
    if (!session) return;
    void run(() => applyResolution(path, choice, null));
  }

  /**
   * 右键「按工作区内容标记为已解决」：用户在外部编辑器里改好了文件时用。
   * 重新读取工作区内容，仍有冲突标记或不是文本时不写入，只说明原因。
   */
  function markAsIs(path: string) {
    const state = session;
    if (!state) return;
    const repo = opened.summary.path;
    void run(async () => {
      const current = await readWithStaleRetry(repo, currentGeneration(), (gen) =>
        api.conflictView(repo, path, gen, nextId()),
      );
      if (opened.summary.path !== repo) return;
      onGeneration(current.generation);
      if (!current.editable || !markerFreeText(current.result.text)) {
        onNotice(
          current.editable
            ? `${path} 里还有冲突标记，没有标记。先解决其中的冲突，或整个文件采用一侧。`
            : `${path} 不能按文本标记，请整个文件采用一侧。`,
        );
        return;
      }
      await applyResolution(path, "text", current.result.text, Math.max(current.generation, currentGeneration()));
    });
  }

  async function copyFilePath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      onNotice("已复制路径。");
    } catch {
      onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制路径。" });
    }
  }

  let copiedOid = $state(false);

  async function copyOid(oid: string) {
    if (!oid) return;
    try {
      await navigator.clipboard.writeText(oid);
      copiedOid = true;
      setTimeout(() => (copiedOid = false), 1600);
    } catch {
      onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制提交标识。" });
    }
  }

  let fileMenu = $state<ContextMenuRequest | null>(null);

  function openFileMenu(path: string, resolved: boolean, point: { x: number; y: number }) {
    const repo = opened.summary.path;
    const remote = isRemoteRepositoryKey(repo);
    const generation = opened.generation;
    fileMenu = {
      ...point,
      label: `${splitPath(path).name} 的操作`,
      entries: conflictFileMenu(
        { resolved, busyReason: blocked ? BUSY_REASON : null, currentLabel, incomingLabel,
          externalLabel: remote ? "用本机默认程序打开临时副本" : undefined,
          revealLabel: remote ? "在本机显示临时副本" : undefined },
        {
          open: () => openConflict(path),
          takeOurs: () => takeSide(path, "ours"),
          takeTheirs: () => takeSide(path, "theirs"),
          markResolved: () => markAsIs(path),
          openExternal: () => void (remote ? api.openRemoteFileCopy(repo, path, generation, false) : api.openPath(repo, path)).catch(onFailure),
          reveal: () => void (remote ? api.openRemoteFileCopy(repo, path, generation, true) : api.revealPath(repo, path)).catch(onFailure),
          copyPath: () => void copyFilePath(path),
        },
      ),
    };
  }

  /** 完成页的推送：宿主跑推送时会锁住写入（disabled），据此显示进行中；没有真正开始时自动复位。 */
  let pushPhase = $state<"idle" | "requested" | "running">("idle");
  $effect(() => {
    if (pushPhase === "requested" && disabled) pushPhase = "running";
    else if (pushPhase === "running" && !disabled) pushPhase = "idle";
  });

  function push() {
    if (!onPush || blocked) return;
    pushPhase = "requested";
    onPush();
    setTimeout(() => {
      if (pushPhase === "requested" && !disabled) pushPhase = "idle";
    }, 60);
  }

  let steps = $derived(
    mergeSteps({
      operation: finished ? "none" : (session?.operation ?? "none"),
      finished: Boolean(finished),
      hadConflicts: (finished?.resolvedPaths?.length ?? 0) > 0,
      expectConflicts: readyPreview?.canStart
        ? readyPreview.conflictCheck === "conflicts"
          ? true
          : readyPreview.conflictCheck === "clean"
            ? false
            : undefined
        : undefined,
    }),
  );
  let finishedPush = $derived(finished && finished.target ? pushState(opened.snapshot.branch, finished.target, finished.rebased) : null);

  function complete() {
    const state = session;
    if (!state || !canCompleteMerge(state.operation, state.unresolved, state.canContinue)) return;
    const kept = message;
    const repo = opened.summary.path;
    const from = state.source ?? incomingLabel;
    const into = state.target ?? currentLabel;
    const rebasing = state.operation === "rebase";
    const reverting = state.operation === "revert";
    const resolvedSnapshot = [...resolvedPaths];
    void run(async () => {
      try {
        const done = await api.completeMerge(repo, kept, currentGeneration(), nextId(), state.operation);
        if (opened.summary.path !== repo) return;
        message = "";
        messageByRepo.delete(repo);
        resolvedPaths = [];
        onSnapshot(done.snapshot);
        try {
          const refreshed = await readWithStaleRetry(repo, Math.max(done.generation, opened.generation), (gen) =>
            api.mergeSession(repo, gen, nextId()),
          );
          if (opened.summary.path === repo) session = refreshed;
        } catch {
          sessionReloadNonce += 1;
        }
        view = null;
        const matchedPreview = lastPreview && lastPreview.source === from && lastPreview.target === into ? lastPreview : null;
        const touched = new Set([...done.files, ...resolvedSnapshot]);
        finished = {
          source: from,
          target: into,
          fastForwarded: false,
          rebased: rebasing,
          oid: done.oid,
          commits: matchedPreview?.incoming ?? 0,
          outgoing: matchedPreview?.outgoing ?? 0,
          filesTotal: matchedPreview?.filesTotal || touched.size,
          resolvedPaths: resolvedSnapshot,
          switchedFrom: switchedFromByRepo.get(repo) ?? null,
          revert: reverting,
        };
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code === "sequencer_paused" || failure.code === "conflicts_open") {
          const generation = Math.max(failure.generation ?? 0, currentGeneration());
          if (failure.generation !== undefined) onGeneration(failure.generation);
          try {
            const refreshed = await readWithStaleRetry(repo, generation, (gen) => api.mergeSession(repo, gen, nextId()));
            if (opened.summary.path === repo) session = refreshed;
          } catch {
            sessionReloadNonce += 1;
          }
          view = null;
        }
        throw error;
      }
    });
  }

  function abortLabel(operation: string): string {
    if (operation === "squash") return "中止压缩合并";
    return abortActionLabel(operation);
  }

  function continueLabel(operation: string): string {
    if (operation === "squash") return "前往改动视图提交";
    return continueActionLabel(operation);
  }

  function askAbort() {
    const state = session;
    if (!state || !canAbortSession(state.operation, state.canAbort)) return;
    const repo = opened.summary.path;
    void run(async () => {
      let impact;
      try {
        impact = await api.abortMerge(repo, false, currentGeneration(), nextId());
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code !== "stale" || failure.generation === undefined || opened.summary.path !== repo) throw error;
        onGeneration(failure.generation);
        impact = await api.abortMerge(repo, false, failure.generation, nextId());
      }
      if (opened.summary.path !== repo) return;
      abortNote = impact.note;
      abortPaths = impact.paths;
      aborting = true;
      onGeneration(impact.generation);
      if (session) session = { ...session, generation: impact.generation };
    });
  }

  function confirmAbort() {
    const state = session;
    if (!state) return;
    const repo = opened.summary.path;
    void run(async () => {
      const impact = await api.abortMerge(repo, true, currentGeneration(), nextId());
      if (opened.summary.path !== repo) return;
      aborting = false;
      resolvedPaths = [];
      messageByRepo.delete(repo);
      message = "";
      for (const path of impact.paths) {
        conflictDrafts.delete(draftKey(path));
        conflictProgress.delete(draftKey(path));
      }
      onSnapshot(impact.snapshot);
      onNotice(impact.note);
      try {
        const refreshed = await readWithStaleRetry(repo, Math.max(impact.generation, opened.generation), (gen) =>
          api.mergeSession(repo, gen, nextId()),
        );
        if (opened.summary.path === repo) session = refreshed;
      } catch {
        sessionReloadNonce += 1;
      }
      view = null;
      preview = null;
    });
  }

  function primaryLabel(checked: MergePreview | null): string {
    if (effectiveMode === "rebase") return "变基并改写当前分支";
    if (effectiveMode === "squash") {
      if (!checked || !checked.canStart) return "压缩合并";
      return checked.conflictCheck === "conflicts" ? "开始压缩合并并解决冲突" : `压缩合并到 ${checked.target}`;
    }
    if (!checked) return "合并";
    if (!checked.canStart) return "合并";
    if (effectiveMode === "ff-only" && checked.fastForward) return `快进 ${checked.target}`;
    if (effectiveMode === "merge" && checked.fastForward) return "强制创建合并提交";
    if (checked.conflictCheck === "conflicts") return "开始合并并解决冲突";
    return `合并到 ${checked.target}`;
  }
</script>

<section class={`merge-panel ${embedded ? "embedded" : "span-main"}`} aria-label={displayOperation === "revert" ? "还原提交" : "分支合并"} data-panel="merge">
  <!-- 搬走的必须是这个常驻节点：Svelte 销毁 {#if} 分支时沿分支首节点的 nextSibling 走，
       分支首尾节点被搬走后遍历中断，后面的节点会残留。 -->
  <div class="mp-head-host" use:portal={headTarget}>
    <div class="mp-head">
      {#if session && (session.operation === "none" || active || finished) && displayOperation !== "unmerged"}
        <MergeSteps {steps} />
      {/if}
      {#if session && active && session.operation === "rebase"}
        <span class="mp-note truncate" title="变基冲突中，当前一侧是基底，来源一侧是正在改写的提交。">当前一侧是基底，来源一侧是正在改写的提交</span>
      {:else if session && active && (session.operation === "unmerged" || session.operation === "revert")}
        <span class="mp-note truncate" title={session.note}>{session.note}</span>
      {/if}
      <span class="spacer"></span>
      {#if session && active && canAbortSession(session.operation, session.canAbort)}
        <button type="button" class="btn btn-ghost btn-sm mp-abort" title={blocked ? BUSY_REASON : "撤销这次操作，回到开始之前（会先确认）"} disabled={blocked} onclick={askAbort}><Icon name="x" size={14} />{abortLabel(session.operation)}</button>
      {/if}
    </div>
  </div>

  {#if session && active}
    <!-- 只监听 F7、Alt+↑↓ 冒泡：二进制这类文件没有冲突流，导航键在这里接住。 -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="mp-body" onkeydown={onEditorKey}>
      <aside class="conflict-sidebar" aria-label="冲突文件列表">
        <!-- 侧栏顶部回答两个问题：在合并什么、还剩多少。进度条一开始就在，不等第一个文件解决才出现。 -->
        <div class="mp-side-summary">
          {#if session.operation === "revert"}
            <span class="merge-route" title="还原提交：按由新到旧创建逆向提交">
              <span class="merge-route-branch source"><Icon name="undo" size={12} /><span class="truncate">还原提交</span></span>
            </span>
          {:else}
            <span class="merge-route" title={`把 ${incomingLabel} 合并到 ${currentLabel}`}>
              <span class="merge-route-branch source"><Icon name="branch" size={12} /><span class="truncate">{incomingLabel}</span></span>
              <span class="merge-route-arrow"><Icon name="arrow-right" size={13} /></span>
              <span class="merge-route-branch target"><Icon name="branch" size={12} /><span class="truncate">{currentLabel}</span></span>
            </span>
          {/if}
          <div class="mp-side-progress">
            <span class="mp-side-count">
              {#if session.unresolved === 0}
                <Icon name="check-circle" size={13} />全部文件已解决
              {:else}
                已解决 <strong>{resolvedPaths.length}</strong> / {conflictTotal} 个文件
              {/if}
            </span>
          </div>
          <div
            class="merge-progress"
            role="progressbar"
            aria-label="冲突处理进度"
            aria-valuemin={0}
            aria-valuemax={conflictTotal}
            aria-valuenow={resolvedPaths.length}
          >
            <span style={`width:${session.unresolved === 0 ? 100 : resolvedPercent}%`}></span>
          </div>
        </div>
        <div class="conflict-sidebar-head">
          <span>冲突文件</span>
          {#if session.unresolved > 0}<span class="count danger" title="未解决冲突">{session.unresolved}</span>{/if}
          <span class="spacer"></span>
          <span class="mp-side-tip" title="右键文件可整份采用一侧、按工作区内容标记、打开或复制路径">右键更多操作</span>
        </div>
        {#if session.conflicts.length > 6}
          <div class="conflict-filter">
            <div class="field sm">
              <Icon name="search" size={13} />
              <input
                aria-label="筛选冲突文件"
                placeholder="筛选文件"
                autocomplete="off"
                spellcheck="false"
                bind:value={fileFilter}
                onkeydown={(event) => {
                  if (event.key === "Escape" && fileFilter) {
                    event.preventDefault();
                    event.stopPropagation();
                    fileFilter = "";
                  }
                }}
              />
              {#if fileFilter}
                <button type="button" class="field-clear" aria-label="清除冲突文件筛选" onclick={() => (fileFilter = "")}>
                  <Icon name="x" size={12} />
                </button>
              {/if}
            </div>
          </div>
        {/if}
        <div class="conflict-files" bind:this={conflictList} bind:clientHeight={conflictViewport} onscroll={() => (conflictScroll = conflictList?.scrollTop ?? 0)}>
          <div style={`height:${conflictRows.length * CONFLICT_ROW_HEIGHT}px;position:relative`}>
          {#each visibleConflicts as row, offset (row.path)}
            <div style={`position:absolute;top:${(conflictRange.start + offset) * CONFLICT_ROW_HEIGHT}px;left:0;right:0;height:56px`}>
            {#if row.entry}
            {@const entry = row.entry}
            {@const parts = splitPath(entry.path)}
            {@const progress = fileProgress(entry.path)}
            <button
              type="button"
              class="conflict-file"
              style="height:56px"
              aria-label={`${conflictKindLabel(entry.kind)} ${entry.path}`}
              aria-pressed={view?.path === entry.path}
              aria-haspopup="menu"
              aria-disabled={blocked}
              title={entry.path}
              onclick={() => openConflict(entry.path)}
              oncontextmenu={(event) => {
                event.preventDefault();
                openFileMenu(entry.path, false, { x: event.clientX, y: event.clientY });
              }}
              onkeydown={(event) => {
                if (!isContextKey(event)) return;
                event.preventDefault();
                openFileMenu(entry.path, false, pointFor(event.currentTarget));
              }}
            >
              <span class="conflict-file-icon"><Icon name="alert" size={13} /></span>
              <span class="conflict-file-copy">
                <strong>{parts.name}</strong>
                <small>{parts.dir || conflictKindLabel(entry.kind)}</small>
              </span>
              {#if progress && progress.total > 0}
                <span class="conflict-file-progress" class:ok={progress.done === progress.total} title={`已处理 ${progress.done} / ${progress.total} 处`}>
                  {progress.done}/{progress.total}
                </span>
              {/if}
            </button>
            {:else}
              {@const parts = splitPath(row.path)}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
              <div
                class="conflict-file resolved"
                style="height:56px"
                title={row.path}
                role="group"
                aria-label={`已解决 ${row.path}`}
                tabindex="0"
                oncontextmenu={(event) => {
                  event.preventDefault();
                  openFileMenu(row.path, true, { x: event.clientX, y: event.clientY });
                }}
                onkeydown={(event) => {
                  if (!isContextKey(event)) return;
                  event.preventDefault();
                  openFileMenu(row.path, true, pointFor(event.currentTarget));
                }}
              >
                <span class="conflict-file-icon"><Icon name="check-circle" size={13} /></span>
                <span class="conflict-file-copy"><strong>{parts.name}</strong><small>{parts.dir || "已标记"}</small></span>
                <span class="chip current">已标记</span>
              </div>
            {/if}
            </div>
          {/each}
          </div>
          {#if filterNeedle && filteredConflicts.length === 0 && filteredResolved.length === 0 && (session.conflicts.length > 0 || resolvedPaths.length > 0)}
            <p class="hint conflict-empty-note">没有匹配的冲突文件。</p>
          {:else if filterNeedle && filteredConflicts.length === 0 && session.conflicts.length > 0 && filteredResolved.length > 0}
            <p class="hint conflict-empty-note">没有匹配的未解决冲突（当前仅显示已匹配的已解决文件）。</p>
          {/if}
        </div>
        {#if session.conflicts.length === 0 && resolvedPaths.length === 0}<p class="hint conflict-empty-note">没有待处理的冲突文件。</p>{/if}
      </aside>

      <div class="conflict-editor" tabindex="-1" bind:this={editorHost}>
        {#if view}
          {#if view.editable}
            {#key `${view.path}:${view.generation}`}
              <ConflictResolver
                {view}
                {currentLabel}
                {incomingLabel}
                operation={session.operation}
                draft={conflictDrafts.get(draftKey(view.path)) ?? null}
                disabled={blocked}
                onDraft={(draft, progress) => view && storeDraft(view.path, draft, progress)}
                onResolve={resolve}
                footTarget={footFile}
                {entry}
                {fileIndex}
                fileTotal={conflictTotal}
                {pendingElsewhere}
                onExhausted={leaveFile}
                onOpenExternalMerge={onOpenExternalMerge && view ? (toolId) => view && onOpenExternalMerge(view.path, toolId ?? null) : undefined}
                {externalMergeDisabledReason}
                {externalTools}
              >
                {#snippet lead()}
                  {#if view}
                    <div class="cr-file">
                      <h2 class="truncate mono" title={`${view.path}\n${view.note}`}>{splitPath(view.path).name}</h2>
                      <span class="chip">{conflictKindLabel(view.kind)}</span>
                    </div>
                  {/if}
                {/snippet}
              </ConflictResolver>
            {/key}
          {:else}
            <div class="conflict-editor-head">
              <span class="conflict-editor-icon"><Icon name="file-diff" size={15} /></span>
              <div class="conflict-editor-titles">
                <h2 class="truncate mono" title={view.path}>{view.path}</h2>
                <p class="conflict-editor-note truncate" title={view.note}>{view.note}</p>
              </div>
              <span class="chip">{conflictKindLabel(view.kind)}</span>
            </div>
            <div class="conflict-sides">
              <ThreeWayMerge
                {view}
                {resultText}
                {currentLabel}
                {incomingLabel}
                disabled={blocked}
                onResult={(value) => (resultText = value)}
                onChoice={applyTextChoice}
                onResolve={resolve}
                onReset={() => (resultText = view?.result.text ?? "")}
              />
            </div>
          {/if}
        {:else}
          <div class="empty conflict-picker-empty">
            <span class={`empty-icon ${session.unresolved === 0 ? "ok" : ""}`}><Icon name={session.unresolved === 0 ? "check-circle" : "file-diff"} size={23} /></span>
            <strong>{session.unresolved === 0 ? "冲突已全部解决" : "选择一个冲突文件"}</strong>
            <p>
              {#if session.unresolved === 0}
                {#if session.operation === "rebase"}
                  {#if !session.canContinue}
                    变基序列停在后续目标，无法继续应用。可以在上方中止回到变基前；不能跳过。
                  {:else}
                    检查无误后，在下方继续变基。继续只改写当前分支，不会推送，也不能跳过。
                  {/if}
                {:else if session.operation === "cherry-pick"}
                  {#if !session.canContinue}
                    拣选序列停在后续目标，无法继续应用。可以在上方中止回到拣选前；不能跳过。
                  {:else}
                    检查无误后，在下方继续拣选。不会推送，也不能跳过。
                  {/if}
                {:else if session.operation === "revert"}
                  {#if session.canContinue}
                    检查无误后，在下方继续还原。不会推送，也不能跳过。
                  {:else}
                    还原序列停在后续目标，无法继续应用。可以在上方中止回到本次还原开始前；已经创建的还原提交会一并撤销。
                  {/if}
                {:else if session.operation === "squash"}
                  压缩合并的冲突已全部解决，改动已汇总到暂存区，HEAD 尚未前移。请前往改动视图审核并显式提交。
                {:else}
                  确认右下角的合并说明，点「完成合并」。只在本地提交，不会推送。
                {/if}
              {:else}
                从左侧选择文件，逐处选择保留哪一边；右键文件可以整份采用一侧。
                {#if session.operation === "rebase"}变基冲突中，当前一侧是基底，来源一侧是正在改写的提交。{/if}
              {/if}
            </p>
          </div>
        {/if}
      </div>
    </div>
  {:else if finished}
    {@const kind = finished.revert ? "还原提交" : finished.squashed ? "当前基线（未前移）" : finished.rebased ? "当前位置" : finished.fastForwarded ? "新位置" : "合并提交"}
    {@const resolvedCount = finished.resolvedPaths?.length ?? 0}
    <!-- 完成页只回答：结果是什么、带进来多少、推没推，以及下一步。代码明细去提交历史里看。 -->
    <div class="panel-scroll mp-scroll">
      <div class="merge-done" role="status" data-merge-finished={finished.squashed ? "squash" : "done"}>
        <span class="merge-done-icon"><Icon name="check" size={28} stroke={2.4} /></span>
        <div class="merge-done-copy">
          <h2>{finished.revert ? "已继续还原" : finished.squashed ? `已将 ${finished.source} 压缩合并到暂存区` : finished.rebased ? `已把 ${finished.target} 接到 ${finished.source} 顶端` : finished.fastForwarded ? `已把 ${finished.target} 快进到 ${finished.source}` : `已把 ${finished.source} 合并到 ${finished.target}`}</h2>
          <p>
            {#if finished.revert}
              后续目标已处理，还原提交已创建。
            {:else if finished.squashed}
              来源分支的净改动已汇总到暂存区，HEAD 未前移且未记录合并父指针，请前往改动视图审核并显式提交。
            {:else if finished.rebased}
              当前分支的提交已接到 {finished.source} 之后，历史已改写。
            {:else if finished.fastForwarded}
              没有产生合并记录，{finished.target} 直接前移到了 {finished.source}。
            {:else}
              两边的历史都保留，多了一条合并记录。
            {/if}
          </p>
        </div>

        <dl class="merge-done-facts" aria-label="本次合并概览">
          {#if finished.oid}
            <div>
              <dt>{kind}</dt>
              <dd>
                <code title={finished.oid}>{shortOid(finished.oid)}</code>
                <button type="button" class="icon-btn sm" aria-label="复制完整提交标识" title={copiedOid ? "已复制" : "复制完整提交标识"} onclick={() => void copyOid(finished?.oid ?? "")}>
                  <Icon name={copiedOid ? "check" : "copy"} size={12} />
                </button>
              </dd>
            </div>
          {/if}
          {#if !finished.revert && (finished.commits > 0 || (finished.filesTotal ?? 0) > 0)}
            <div>
              <dt>带入</dt>
              <dd>
                {#if finished.commits > 0}{finished.commits} 个提交{/if}{#if finished.commits > 0 && (finished.filesTotal ?? 0) > 0}<i class="merge-done-dot">·</i>{/if}{#if (finished.filesTotal ?? 0) > 0}{finished.filesTotal} 个文件{/if}
              </dd>
            </div>
          {/if}
          {#if resolvedCount > 0}
            <div><dt>解决冲突</dt><dd>{resolvedCount} 个文件</dd></div>
          {/if}
          {#if finishedPush}
            <div>
              <dt>推送</dt>
              <dd class={`merge-done-push ${finishedPush.kind}`}>
                <span class="merge-done-push-dot" aria-hidden="true"></span>
                {#if pushPhase !== "idle"}正在推送…{:else}{finishedPush.text}{/if}
              </dd>
            </div>
          {/if}
        </dl>

        <div class="merge-done-actions">
          {#if finished.squashed && (onOpenChanges || onClose)}
            <button
              type="button"
              class="btn btn-primary"
              onclick={() => {
                onOpenChanges?.();
                onClose?.();
              }}
            >
              <Icon name="commit" size={14} />前往改动视图提交
            </button>
          {:else if onPush && finishedPush?.canPush}
            <button type="button" class="btn btn-primary" title={blocked ? BUSY_REASON : `推送到 ${opened.snapshot.branch.upstream}`} disabled={blocked} onclick={push}>
              {#if pushPhase !== "idle"}<span class="spinner"></span>{:else}<Icon name="upload" size={14} />{/if}推送
            </button>
          {/if}
          {#if onOpenHistory}<button type="button" class="btn btn-secondary" onclick={onOpenHistory}><Icon name="history" size={14} />查看提交历史</button>{/if}
          {#if finished.switchedFrom && !finished.revert}
            <button type="button" class="btn btn-secondary" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={switchBack}><Icon name="arrow-left" size={14} />切回 {finished.switchedFrom}</button>
          {/if}
        </div>
        {#if !finished.revert}
          <button type="button" class="link-btn merge-done-again" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={startOver}>再合并一次</button>
        {/if}
      </div>
    </div>
  {:else if external && session}
    <div class="panel-scroll mp-scroll">
      <div class="merge-external">
        <div class="callout warn merge-operation-note"><Icon name="alert" size={15} /><span><strong>{operationCaption(session.operation)}</strong>　{session.note}</span></div>
      </div>
    </div>
  {:else}
    <div class="panel-scroll mp-scroll">
      {#if session?.operation === "none"}
        {#if switchedFrom && switchedFrom !== current}
          <div class="merge-back-hint">
            <Icon name="info" size={14} />
            <span>上次为了合并从 <strong>{switchedFrom}</strong> 切换到了 <strong>{current}</strong>。</span>
            <button type="button" class="btn btn-ghost btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={switchBack}>切回 {switchedFrom}</button>
          </div>
        {/if}
        {#if shortWindow}
          {@const verdict = setupVerdict()}
          <div class="mp-setup-summary" data-merge-setup-summary>
            <span class="mp-setup-route truncate" title={`${source || "未选择"} → ${target || "未选择"}`}>
              <Icon name="merge" size={13} /><strong>{source || "未选择"}</strong><span aria-hidden="true">→</span><strong>{target || "未选择"}</strong>
            </span>
            <span class="chip">{MODE_SUMMARY[mode]}</span>
            <span class={`mp-setup-verdict truncate ${verdict.tone}`} title={verdict.text}>{verdict.text}</span>
            <span class="spacer"></span>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              aria-expanded={setupExpanded}
              aria-controls="merge-setup-host"
              onclick={() => (setupExpanded = !setupExpanded)}
            ><Icon name={setupExpanded ? "chevron-up" : "chevron-down"} size={13} />{setupExpanded ? "收起配置" : "修改配置"}</button>
          </div>
        {/if}
        <div class="mp-setup-host" id="merge-setup-host" class:collapsed={setupCollapsed} data-setup-collapsed={setupCollapsed ? "" : undefined}>
        <MergeSetup
          {opened}
          {nextId}
          {onGeneration}
          {onFailure}
          {branches}
          {mainBranches}
          {current}
          {source}
          {target}
          {mode}
          message={setupMessage}
          {preview}
          {previewing}
          {previewError}
          {blocked}
          onSource={setSource}
          onTarget={setTarget}
          onSwap={swap}
          onPick={pick}
          onMode={(next) => {
            modeTouched = true;
            mode = next;
          }}
          onMessage={(value) => {
            setupMessage = value;
            messageTouched = true;
          }}
          onRecheck={() => (previewNonce += 1)}
          {onOpenStash}
          {onOpenChanges}
          {branchGroups}
        />
        </div>
      {:else if loadFailed}
        <div class="empty" role="alert">
          <span class="empty-icon"><Icon name="alert-circle" size={22} /></span>
          <strong>无法读取合并状态</strong>
          <button type="button" class="btn btn-secondary btn-sm" onclick={() => (sessionReloadNonce += 1)}>重试</button>
        </div>
      {:else}
        <div class="empty" role="status"><span class="empty-icon"><span class="spinner"></span></span><strong>正在读取合并状态</strong></div>
      {/if}
    </div>
  {/if}

  {#if errorText}
    <div class="callout error mp-error" role="alert"><Icon name="alert-circle" size={15} /><span>{errorText}</span></div>
  {:else if staleText}
    <div class="callout info mp-error" role="status"><Icon name="info" size={15} /><span>{staleText}</span></div>
  {/if}

  <div class="mp-foot" class:strip>
    <div class="mp-foot-file" bind:this={footFile}></div>
    {#if session && active && view && !view.editable && conflictTotal > 1}
      <!-- 二进制这类文件按文件停留：没有 ConflictResolver，导航在这里提供，语义相同。 -->
      <div class="cr-nav" role="group" aria-label="冲突导航">
        <button type="button" class="icon-btn sm" aria-label="上一处冲突" title={navPrevHint} disabled={blocked} onclick={() => leaveFile(-1)}>
          <Icon name="arrow-up" size={14} />
        </button>
        <span class="cr-nav-label" aria-live="polite">文件 <strong>{fileIndex}</strong> / {conflictTotal}</span>
        <button type="button" class="icon-btn sm" aria-label="下一处冲突" title={navNextHint} disabled={blocked} onclick={() => leaveFile(1)}>
          <Icon name="arrow-down" size={14} />
        </button>
      </div>
      {#if pendingElsewhere > 0}
        <button type="button" class="btn btn-secondary btn-sm cr-next" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => leaveFile(1)}>
          <Icon name="arrow-down" size={13} />下一处未处理
        </button>
      {/if}
    {/if}
    <!-- 底部只留主操作：还有冲突时一句话说清进度和原因，全部解决后才需要合并说明。 -->
    {#if session?.operation === "merge"}
      {#if session.unresolved > 0}
        {@const reason = `${conflictTotal > 0 ? `已解决 ${resolvedPaths.length} / ${conflictTotal} 个文件，` : ""}还有 ${session.unresolved} 个未解决冲突，不能完成合并。`}
        <span class="mp-status warn" title={reason}><Icon name="alert" size={13} /><span class="truncate">{reason}</span></span>
      {:else}
        {@const reason = "冲突已全部处理，完成只会提交，不会推送。"}
        <label class="sr-only" for="merge-message">合并说明</label>
        <input
          id="merge-message"
          class="input mp-message"
          aria-label="合并说明"
          placeholder="合并说明"
          bind:value={message}
          oninput={() => messageByRepo.set(opened.summary.path, message)}
          title={blocked ? BUSY_REASON : undefined}
          disabled={blocked}
        />
        <span class="mp-status ok" title={reason}><Icon name="check-circle" size={13} /><span class="truncate">{reason}</span></span>
      {/if}
    {:else if session?.operation === "rebase" || session?.operation === "cherry-pick"}
      {#if !session.canContinue && session.unresolved === 0}
        {@const reason = `${operationVerb(session.operation)}序列停在后续目标，无法继续应用。可以中止回到操作开始前。`}
        <span class="mp-status warn" title={reason}><Icon name="alert" size={13} /><span class="truncate">{reason}</span></span>
      {:else if session.unresolved > 0}
        {@const reason = `还有 ${session.unresolved} 个未解决冲突，不能算完成。不能跳过。`}
        <span class="mp-status warn" title={reason}><Icon name="alert" size={13} /><span class="truncate">{reason}</span></span>
      {:else}
        {@const reason = session.operation === "rebase" ? "冲突已全部处理。继续变基不会推送，也不能跳过。" : "冲突已全部处理。继续拣选不会推送，也不能跳过。"}
        <span class="mp-status ok" title={reason}><Icon name="check-circle" size={13} /><span class="truncate">{reason}</span></span>
      {/if}
    {:else if session?.operation === "revert"}
      {#if !session.canContinue && session.unresolved === 0}
        {@const reason = "还原序列停在后续目标，无法继续应用。可以中止回到本次还原开始前。"}
        <span class="mp-status warn" title={reason}><Icon name="alert" size={13} /><span class="truncate">{reason}</span></span>
      {:else if session.unresolved > 0}
        {@const reason = `还有 ${session.unresolved} 个未解决冲突，不能继续还原。不能跳过。`}
        <span class="mp-status warn" title={reason}><Icon name="alert" size={13} /><span class="truncate">{reason}</span></span>
      {:else}
        {@const reason = "冲突已全部处理。继续还原不会推送，也不能跳过。"}
        <span class="mp-status ok" title={reason}><Icon name="check-circle" size={13} /><span class="truncate">{reason}</span></span>
      {/if}
    {:else if session?.operation === "squash"}
      {#if session.unresolved > 0}
        {@const reason = `压缩合并还有 ${session.unresolved} 个未解决冲突，全部解决后请前往改动视图显式提交，或中止压缩合并。`}
        <span class="mp-status warn" title={reason}><Icon name="alert" size={13} /><span class="truncate">{reason}</span></span>
      {:else}
        {@const reason = "压缩合并冲突已全部解决，改动已在暂存区，请前往改动视图审核并显式提交。"}
        <span class="mp-status ok" title={reason}><Icon name="check-circle" size={13} /><span class="truncate">{reason}</span></span>
      {/if}
    {:else if session?.operation === "unmerged"}
      {@const reason = "标记后的文件可以在改动区提交，临时保存记录不会被删除。"}
      <span class="mp-status" title={reason}><Icon name="info" size={13} /><span class="truncate">{reason}</span></span>
      <button type="button" class="btn btn-ghost btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={onOpenStash}>查看临时保存</button>
    {/if}
    <span class="spacer"></span>
    {#if onClose}<button type="button" class={`btn ${finished && !(onPush && finishedPush?.canPush) ? "btn-primary" : "btn-secondary"} ${strip ? "btn-sm" : ""}`} onclick={() => onClose?.()}>{#if closeLabel && !finished}<Icon name="arrow-left" size={14} />{closeLabel}{:else}{finished ? "完成" : "关闭"}{/if}</button>{/if}
    {#if session?.operation === "squash"}
      <button
        type="button"
        class="btn btn-primary btn-sm"
        disabled={blocked || session.unresolved > 0}
        title={blocked ? BUSY_REASON : session.unresolved > 0 ? `还有 ${session.unresolved} 个未解决冲突` : "前往改动视图审核暂存改动并创建提交"}
        onclick={() => {
          onSquashDone?.(session?.squashMessage ?? null);
          onOpenChanges?.();
          onClose?.();
        }}
      >
        <Icon name="commit" size={14} />前往改动视图提交
      </button>
    {:else if session?.operation === "merge" || session?.operation === "rebase" || session?.operation === "cherry-pick" || session?.operation === "revert"}
      <button
        type="button"
        class="btn btn-primary btn-sm"
        title={blocked
          ? BUSY_REASON
          : !canCompleteMerge(session.operation, session.unresolved, session.canContinue)
            ? session.unresolved > 0
              ? session.operation === "merge"
                ? `还有 ${session.unresolved} 个未解决冲突，不能完成合并。`
                : session.operation === "revert"
                  ? `还有 ${session.unresolved} 个未解决冲突，不能继续还原。不能跳过。`
                  : "还有未解决冲突，不能算完成。不能跳过。"
              : `${operationVerb(session.operation)}序列停在后续目标，不能继续，只能中止。`
            : session.operation === "merge" && message.trim() === ""
              ? "填写合并说明后才能完成"
              : undefined}
        disabled={blocked || !canCompleteMerge(session.operation, session.unresolved, session.canContinue) || (session.operation === "merge" && message.trim() === "")}
        onclick={complete}
      >
        <Icon name="check" size={14} />{continueLabel(session.operation)}
      </button>
    {:else if session?.operation === "none" && !finished}
      <button
        type="button"
        class="btn btn-primary"
        title={blocked
          ? BUSY_REASON
          : !readyPreview?.canStart
            ? "先完成上方的合并检查"
            : effectiveMode === "rebase" && target !== current
              ? "变基只会改写当前分支"
              : effectiveMode === "merge" && setupMessage.trim() === ""
                ? "填写合并说明后才能开始"
                : effectiveMode === "merge" && readyPreview.fastForward
                  ? "强制创建保留双父节点的合并提交（git merge --no-ff）"
                  : undefined}
        disabled={blocked || !readyPreview?.canStart || (effectiveMode === "rebase" && target !== current) || (effectiveMode === "merge" && setupMessage.trim() === "")}
        onclick={confirmStart}
      >
        {#if busy}<span class="spinner"></span>{:else}<Icon name="merge" size={14} />{/if}{primaryLabel(readyPreview)}
      </button>
    {/if}
  </div>

  {#if aborting}
    <ConfirmDialog
      title={abortLabel(session?.operation ?? "merge")}
      titleId="abort-merge-title"
      icon="alert"
      size="md"
      message={abortNote}
      targets={abortPaths.map((path) => ({ icon: "file", name: path }))}
      targetsLabel="受影响的路径"
      notes={[
        session?.operation === "revert"
          ? abortPaths.length > 0
            ? { tone: "warn", text: `这 ${abortPaths.length} 个路径里的还原结果（包括这里尚未写入的逐处选择）会被撤销；本次还原已创建的提交也会一并撤销，不能由这里找回。` }
            : { tone: "warn", text: "本次还原已创建的提交和冲突编辑都会被撤销，不能由这里找回。" }
          : abortPaths.length > 0
            ? { tone: "warn", text: `这 ${abortPaths.length} 个文件里的解决结果（包括这里尚未写入的逐处选择）会被撤销，不能由这里找回。` }
            : { tone: "ok", text: "没有需要撤销的合并编辑。" },
        { tone: "info", text: session?.operation === "revert" ? "仓库回到本次还原开始前的状态；取消保持当前进度。" : "仓库回到开始之前的状态；取消则保持当前进度，可以继续处理。" },
      ]}
      confirmLabel={abortLabel(session?.operation ?? "merge")}
      confirmIcon="x"
      busy={busy}
      confirmBlocked={blocked && !busy ? BUSY_REASON : null}
      onConfirm={confirmAbort}
      onCancel={() => (aborting = false)}
    />
  {/if}

  {#if fileMenu}
    <ContextMenu request={fileMenu} onClose={() => (fileMenu = null)} />
  {/if}

  {#if confirmingRebase}
    <ConfirmDialog
      title="确认变基"
      titleId="confirm-rebase-title"
      icon="alert"
      tone="warning"
      message={`把当前分支上尚未进入 ${source} 的提交接到 ${source} 顶端？`}
      notes={[
        { tone: "warn", text: "将改写当前分支的提交历史（提交标识会变化）。" },
        { tone: "info", text: "远程不会改变，也不会推送；取消则当前分支保持不动。" },
      ]}
      confirmLabel="确认变基"
      busy={busy}
      confirmBlocked={blocked && !busy ? BUSY_REASON : null}
      onConfirm={beginIntegration}
      onCancel={() => (confirmingRebase = false)}
    />
  {/if}
</section>

<style>
  /* R19 矮窗口：配置区折叠为摘要条，只隐藏方向 / 检查 / 方式三块，提交与文件明细继续占满剩余高度。 */
  .mp-scroll:has(> .mp-setup-host) { display: flex; flex-direction: column; }
  .mp-setup-host { display: flex; flex-direction: column; flex: 1; min-height: 0; }
  .mp-setup-host > :global(.merge-setup) { flex: 1; height: auto; min-height: 0; }
  .mp-setup-host.collapsed :global(.ms-top) { display: none; }
  .mp-setup-summary { display: flex; align-items: center; gap: var(--space-8); min-width: 0; margin: var(--space-8) var(--space-16) 0; padding: var(--space-4) var(--space-8) var(--space-4) var(--space-12); border-radius: var(--radius); background: var(--surface-2); box-shadow: inset 0 0 0 1px var(--border); font-size: var(--text-sm); flex: none; }
  .mp-setup-route { display: inline-flex; align-items: center; gap: var(--space-4); min-width: 0; color: var(--fg); }
  .mp-setup-route :global(.icon) { color: var(--fg-muted); flex: none; }
  .mp-setup-verdict { min-width: 0; color: var(--fg-muted); }
  .mp-setup-verdict.ok { color: var(--success-text); }
  .mp-setup-verdict.warn { color: var(--warning-text); }

  /* 标题行：步骤条在标题之后，中止靠右，弱化成幽灵按钮（中止有确认，不需要抢眼）。 */
  .mp-head { gap: var(--space-16); }
  .mp-abort { color: var(--danger-text); }
  .mp-abort:hover:not(:disabled) { background: var(--danger-soft); }

  /* 冲突侧栏顶部：在合并什么、还剩多少。 */
  .mp-side-summary { display: flex; flex-direction: column; gap: var(--space-8); padding: var(--space-12) var(--space-12) var(--space-4); flex: none; min-width: 0; }
  .mp-side-summary .merge-route { min-width: 0; flex-wrap: wrap; row-gap: var(--space-4); }
  .mp-side-summary .merge-route-branch { max-width: 100%; }
  .mp-side-progress { display: flex; align-items: center; gap: var(--space-6); min-width: 0; }
  .mp-side-count { display: inline-flex; align-items: center; gap: var(--space-4); color: var(--fg-muted); font-size: var(--text-sm); }
  .mp-side-count strong { color: var(--fg); font-variant-numeric: tabular-nums; }
  .mp-side-count :global(.icon) { color: var(--success-text); }
  .mp-side-summary .merge-progress { height: 4px; margin: 0; }
  .mp-side-tip { color: var(--fg-subtle); font-size: var(--text-xs); font-weight: var(--weight-normal); }
  .conflict-sidebar { border-right: 1px solid var(--border); }
  /* 右键时 WebKit 会先选中光标下的词：文件行不可选文字，菜单出来时不会带着一段高亮。 */
  .conflict-file { user-select: none; -webkit-user-select: none; }
  .conflict-file[aria-disabled="true"] { cursor: not-allowed; }
  .conflict-file.resolved:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }

  /* 完成页：一列居中，一句结论 + 几条事实 + 下一步。 */
  .merge-done { max-width: 520px; gap: var(--space-16); padding-bottom: 72px; }
  .merge-done-copy { display: flex; flex-direction: column; align-items: center; gap: var(--space-6); }
  .merge-done-copy h2 { overflow-wrap: anywhere; }
  .merge-done-facts { display: flex; flex-direction: column; width: 100%; margin: 0; padding: var(--space-4) var(--space-16); border-radius: var(--radius-lg); background: var(--surface-2); box-shadow: inset 0 0 0 1px var(--border); text-align: left; }
  .merge-done-facts > div { display: flex; align-items: center; gap: var(--space-12); min-height: 40px; }
  .merge-done-facts > div + div { border-top: 1px solid var(--border); }
  .merge-done-facts dt { flex: none; width: 72px; color: var(--fg-muted); font-size: var(--text-sm); }
  .merge-done-facts dd { flex: 1; min-width: 0; display: flex; align-items: center; gap: var(--space-4); margin: 0; color: var(--fg); font-size: var(--text-sm); }
  .merge-done-facts code { margin: 0; }
  .merge-done-dot { margin: 0 var(--space-6); color: var(--fg-subtle); font-style: normal; }
  .merge-done-push-dot { flex: none; width: 8px; height: 8px; margin-right: var(--space-4); border-radius: 50%; background: var(--fg-subtle); }
  .merge-done-push.ahead .merge-done-push-dot { background: var(--warning); }
  .merge-done-push.pushed .merge-done-push-dot { background: var(--success); }
  .merge-done-push.rewritten .merge-done-push-dot { background: var(--danger); }
  .merge-done-actions { margin-top: 0; }
  .merge-done-again { font-size: var(--text-sm); }
  .merge-done-again:disabled { opacity: var(--opacity-disabled); cursor: not-allowed; }
</style>
