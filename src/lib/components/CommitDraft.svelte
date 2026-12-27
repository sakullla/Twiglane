<script module lang="ts">
  import type { CommitGpgSign, CommitOptions } from "../types";
  import {
    DEFAULT_CONVENTIONAL_PREFIXES,
    SUMMARY_HARD_LIMIT,
    SUMMARY_SOFT_LIMIT,
    appendCoAuthor,
    applyConventionalPrefix,
    applyFixupPrefix,
    applyPastedToSummary,
    combineCommitMessage,
    extractConventionalPrefixes,
    hasCommitBody,
    mergeRecentCommitMessage,
    splitCommitMessage,
    summaryMetrics,
    type CommitMessageParts,
    type SummaryMetrics,
  } from "../commit-message";

  export {
    DEFAULT_CONVENTIONAL_PREFIXES,
    SUMMARY_HARD_LIMIT,
    SUMMARY_SOFT_LIMIT,
    appendCoAuthor,
    applyConventionalPrefix,
    applyFixupPrefix,
    applyPastedToSummary,
    combineCommitMessage,
    extractConventionalPrefixes,
    hasCommitBody,
    mergeRecentCommitMessage,
    splitCommitMessage,
    summaryMetrics,
    type CommitMessageParts,
    type SummaryMetrics,
  };

  /** 正文框高度（px）：可拖动提交区上沿调整，记在本机，重启后保持。 */
  export const MESSAGE_HEIGHT_DEFAULT = 112;
  export const MESSAGE_HEIGHT_MIN = 56;
  export const MESSAGE_HEIGHT_MAX = 520;
  /** 静止且没有内容时正文区收起，仅保留单行摘要输入，把高度让给文件列表（R4 / R6）。 */
  export const MESSAGE_HEIGHT_COMPACT = 36;
  const STORAGE_KEY = "twiglane.commitMessageHeight";

  export const DEFAULT_COMMIT_OPTIONS: CommitOptions = {
    signoff: false,
    gpgSign: "default",
    allowEmpty: false,
    noVerify: false,
  };

  export interface RecentCommitMessage {
    oid: string;
    summary: string;
    /** 完整提交说明（含正文）；缺省时退回 summary。 */
    message?: string;
    authorName?: string;
    authorEmail?: string;
  }

  export interface CommitAuthorSuggestion {
    name: string;
    email: string;
  }

  export function countActiveCommitOptions(options?: CommitOptions | null): number {
    if (!options) return 0;
    let count = 0;
    if (options.signoff) count += 1;
    if (options.gpgSign && options.gpgSign !== "default") count += 1;
    if (options.allowEmpty) count += 1;
    if (options.noVerify) count += 1;
    return count;
  }

  /** 判断提交失败是否与 Git 身份（user.name / user.email）或签名配置有关，用于展示直达「打开 Git 配置」入口。 */
  export function isIdentityOrSigningError(error: string | null): boolean {
    if (!error) return false;
    return /签名失败|user\.name|user\.email|提交身份|作者身份|未配置.*身份|gpg|signingkey|commit\.gpgsign/i.test(error);
  }

  export function clampMessageHeight(value: number, max = MESSAGE_HEIGHT_MAX): number {
    const upper = Math.max(MESSAGE_HEIGHT_MIN, Math.min(MESSAGE_HEIGHT_MAX, max));
    return Math.round(Math.min(upper, Math.max(MESSAGE_HEIGHT_MIN, value)));
  }

  function readStoredHeight(): number {
    try {
      const raw = Number(globalThis.localStorage?.getItem(STORAGE_KEY));
      return Number.isFinite(raw) && raw > 0 ? clampMessageHeight(raw) : MESSAGE_HEIGHT_DEFAULT;
    } catch {
      return MESSAGE_HEIGHT_DEFAULT;
    }
  }

  function storeHeight(value: number): void {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, String(value));
    } catch {
      // 存储不可用时只在本次会话里生效。
    }
  }
</script>

<script lang="ts">
  import { onDestroy, tick, type Snippet } from "svelte";
  import { effectiveBinding, keyEventToBinding } from "../shortcut-bindings.svelte";
  import { BUSY_REASON, commitBlocker } from "../ui";
  import { placePopover } from "../popover";
  import { createQuietActivity } from "../quiet-activity";
  import { floatingPanel } from "../actions/floatingPanel";
  import { tooltip } from "../actions/tooltip";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import SelectMenu, { type SelectMenuOption } from "./SelectMenu.svelte";
  import Icon from "./Icon.svelte";
  import Kbd from "./Kbd.svelte";
  import { openModalCount } from "./Modal.svelte";

  /**
   * 提交区：一个说明框（第一行是摘要）→ 已启用的非默认选项 → 一行不能提交的原因 → 主次两个按钮与「更多」。
   * 目标分支不再重复画胶囊：顶栏常驻当前分支，提交按钮的说明里同样点名目标。
   * 说明框静止时只占一行，聚焦或有内容时展开到记住的高度。
   *
   * 提交区上沿是一条可拖动的分隔线：向上拖把说明框拉高、向下拖还给文件列表，
   * 键盘聚焦后用 ↑/↓ 调整、Home/End 到最小/最大，双击恢复默认高度。
   * 已暂存数量只写在文件列表的分组标题，这里只在有已暂存文件被筛选藏起时说明。全部暂存的入口也在那里（ADR-4 #4）。
   * 提交范围、选项、历史说明、前缀和其他低频动作收进「更多」菜单；偏离默认的状态仍常驻显示。
   */
  interface Props {
    branch: string;
    detached?: boolean;
    scope: string;
    paths: string[];
    /** 被文件列表的搜索或状态筛选藏起、但仍会提交的已暂存文件数。 */
    hiddenStaged?: number;
    hasConflicts?: boolean;
    value: string;
    disabled: boolean;
    busy?: string | null;
    /**
     * 上一次提交失败的原因（R5）：缺身份、钩子拒绝、索引锁或过期都走这里。
     * 与右下角通知条同源，但提交区里必须也留一份可见文本，通知条不能是唯一渠道。
     */
    error?: string | null;
    /**
     * 本地提交已经完成、但后续推送失败时的原因（R6）。提交区把两个阶段分开说明，
     * 并提供一个只重试推送的入口；重试不会再次创建本地提交。
     */
    pushError?: string | null;
    /** 推送失败时 Git 的原始输出：主文只留可读说明，原始输出收进可展开的详情（R16）。 */
    pushErrorDetail?: string | null;
    /** 只重试推送；由外壳复用同一条推送路径，不重跑本地提交。 */
    onRetryPush?: () => void;
    onInput: (value: string) => void;
    onBlur: () => void;
    onCommit: () => void;
    onCommitPush?: () => void;
    /** 不可用的具体原因（连接断开、远端结果待确认）。缺省按正在读写说明。 */
    disabledReason?: string | null;
    /** 打开「本次提交范围」modal。 */
    onScope?: () => void;
    /** 有文件只暂存了一部分：提交内容与工作区不同，范围入口此时常驻显示。 */
    partialScope?: boolean;
    /** 近期提交说明列表（可选，静态传入或作为默认回退）。 */
    recentMessages?: RecentCommitMessage[];
    /** 按需读取当前仓库最近提交说明（最多取前 10 条）。 */
    onLoadRecentMessages?: () => Promise<RecentCommitMessage[]>;
    /** R4 单次提交选项（--signoff / 签名策略 / --allow-empty / --no-verify）。 */
    options?: CommitOptions;
    /** 提交选项变化回调。 */
    onOptionsChange?: (next: CommitOptions) => void;
    /** 旧版远端组件不支持新增提交参数时的禁用说明。 */
    optionsDisabledReason?: string | null;
    /** R4 commit.template 读取失败/超限时的非阻塞提示。 */
    templateWarning?: string | null;
    /** R4 重新载入 commit.template 回调。 */
    onReloadTemplate?: () => void | Promise<void>;
    /** R4 Co-authors 候选作者列表（来自近期提交）。 */
    recentAuthors?: CommitAuthorSuggestion[];
    /** R4 / R8 提交身份或签名报错时直达「设置 → Git 配置」的入口。 */
    onOpenGitConfig?: () => void;
    /** 是否处于修订最近提交模式（用于清晰视觉态区分普通提交）。 */
    amending?: boolean;
    /** 修订目标提交摘要或短哈希，用于在状态提示中指明被改写对象。 */
    amendTargetSummary?: string | null;
    /** 当前分支是否存在上游追踪分支（可选；用于修订模式下判断 HEAD 是否可能已推送）。 */
    hasUpstream?: boolean;
    /** 当前分支领先上游的提交数（可选；当 hasUpstream 且 ahead === 0 时提示可能已推送）。 */
    ahead?: number;
    /** 显式标明待修订的 HEAD 已推送到远端（可选；为 true 时直接展示强推同步警告）。 */
    amendAlreadyPushed?: boolean;
    /** 退出修订模式并回到普通提交。 */
    onCancelAmend?: () => void;
    /** 溢出菜单内容：由外壳注入，参数用来收起菜单并把焦点还给「更多」按钮。 */
    overflow?: Snippet<[() => void]>;
  }

  let {
    branch,
    detached = false,
    scope,
    paths,
    hiddenStaged = 0,
    hasConflicts = false,
    value,
    disabled,
    busy = null,
    error = null,
    pushError = null,
    pushErrorDetail = null,
    onRetryPush,
    onInput,
    onBlur,
    onCommit,
    onCommitPush,
    disabledReason = null,
    onScope,
    partialScope = false,
    recentMessages,
    onLoadRecentMessages,
    options,
    onOptionsChange,
    optionsDisabledReason = null,
    templateWarning = null,
    onReloadTemplate,
    recentAuthors = [],
    onOpenGitConfig,
    amending = false,
    amendTargetSummary = null,
    hasUpstream,
    ahead,
    amendAlreadyPushed = false,
    onCancelAmend,
    overflow,
  }: Props = $props();

  const SUMMARY_SOFT = SUMMARY_SOFT_LIMIT;
  const SUMMARY_HARD = SUMMARY_HARD_LIMIT;
  const KEY_STEP = 16;
  /** 按下后移动不到这个距离算点击，手抖不改写记住的高度。 */
  const DRAG_SLOP = 3;
  const FILE_LIST_RESERVE = 300;
  /**
   * 超过这个长度（或带换行）的失败原因单行一定读不全：钩子输出、索引锁路径和
   * 远程错误经常这么长。这类原因默认仍占一行，但提供可键盘操作的展开入口（R3）。
   */
  const ERROR_EXPAND_CHARS = 56;

  let parts = $derived(splitCommitMessage(value));
  let metrics = $derived(summaryMetrics(value));
  let summaryChars = $derived(metrics.length);
  let moreOpen = $state(false);
  let moreAnchor = $state<HTMLDivElement | null>(null);
  let moreButton = $state<HTMLButtonElement | null>(null);
  let moreMenu = $state<HTMLDivElement | null>(null);
  let section = $state<HTMLElement | null>(null);
  let scrollArea = $state<HTMLDivElement | null>(null);
  let summaryInput = $state<HTMLInputElement | null>(null);
  let textarea = $state<HTMLTextAreaElement | null>(null);
  let menuStyle = $state("");
  let height = $state(readStoredHeight());
  /** 拖动中的显示高度：从按下时看到的高度起算，所以收起态开始拖也不会跳变。 */
  let dragHeight = $state<number | null>(null);
  let dragging = $derived(dragHeight !== null);
  /** 用户正在写说明或调高度。只由输入框和分隔线打开，点提交区里的按钮不改变布局，否则按钮会在按下时移位。 */
  let active = $state(false);
  // 手动收起只应用于当前正文。粘贴多行、切换模板或载入其他草稿时重新展开。
  let bodyOpen = $state(false);
  let foldedBody = $state<string | null>(null);
  let bodyVisible = $derived(bodyOpen || dragging || (parts.body.length > 0 && parts.body !== foldedBody));
  $effect(() => {
    if (foldedBody !== null && foldedBody !== parts.body) foldedBody = null;
  });
  let shownHeight = $derived(dragHeight ?? height);
  let historyOpen = $state(false);
  let historyPopover = $state<HTMLDivElement | null>(null);
  let historyStyle = $state("");
  let historyLoading = $state(false);
  let historyError = $state<string | null>(null);
  let loadedRecent = $state<RecentCommitMessage[] | null>(null);
  /** 提示里的快捷键读命令当前生效的绑定（随用户改绑更新），不手拼修饰键文案（R18）。 */
  /**
   * 说明框里的「提交到本地」按命令当前生效的绑定匹配（与按钮上的 Kbd 一致）：
   * 改绑后新键生效、旧键不再提交；清除绑定后说明框里也不再用键提交。
   */
  function isCommitKey(event: KeyboardEvent): boolean {
    const binding = effectiveBinding("commit.local");
    if (!binding) return false;
    const pressed = keyEventToBinding(event);
    return pressed.ok && pressed.binding === binding;
  }

  /** 本次签名策略：与其他下拉统一用 SelectMenu（R20），不再用原生 select。 */
  const GPG_SIGN_OPTIONS: SelectMenuOption[] = [
    { value: "default", label: "跟随仓库默认", detail: "按 commit.gpgsign 配置" },
    { value: "sign", label: "本次强制签名", detail: "-S" },
    { value: "no-sign", label: "本次不签名", detail: "--no-gpg-sign" },
  ];
  let pendingRecent = $state<{ summary: string; text: string } | null>(null);
  let historyRequestSeq = 0;
  let recentSource = $derived((loadedRecent ?? recentMessages ?? []).slice(0, 10));
  let hasHistoryEntry = $derived(Boolean(onLoadRecentMessages || (recentMessages && recentMessages.length > 0)));
  let prefixes = $derived(extractConventionalPrefixes(recentSource, recentSource.length > 0 ? 5 : 6));
  let activePrefix = $derived.by(() => {
    const match = parts.summary.match(/^\s*([a-z][a-z0-9-]{1,15})(?:\([^)]+\))?:\s*/i);
    return match ? `${match[1].toLowerCase()}:` : null;
  });
  let showAmendPushedWarning = $derived(
    amending && (amendAlreadyPushed || (hasUpstream === true && ahead === 0)),
  );
  let activeOptions = $derived<CommitOptions>(options ?? DEFAULT_COMMIT_OPTIONS);
  let activeOptionCount = $derived(countActiveCommitOptions(activeOptions));
  /** 已启用的非默认选项。跳过钩子另有警示行，空提交在暂存区为空时另有说明，不重复列出。 */
  let activeOptionLabels = $derived.by(() => {
    const labels: string[] = [];
    if (activeOptions.signoff) labels.push("附加署名");
    if (activeOptions.gpgSign === "sign") labels.push("本次强制签名");
    else if (activeOptions.gpgSign === "no-sign") labels.push("本次不签名");
    if (activeOptions.allowEmpty && (paths.length > 0 || amending)) labels.push("允许空提交");
    return labels;
  });
  type Helper = "options" | "coauthor" | "fixup";
  let helper = $state<Helper | null>(null);
  /** 前缀条由「更多」里的「规范前缀」打开，直到再次关闭。 */
  let prefixOpen = $state(false);
  let optionsOpen = $derived(helper === "options");
  let coAuthorOpen = $derived(helper === "coauthor");
  let fixupOpen = $derived(helper === "fixup");
  let coAuthorName = $state("");
  let coAuthorEmail = $state("");
  let fixupKind = $state<"fixup!" | "squash!">("fixup!");
  let committing = $derived(busy === "commit" || busy === "commit-push");
  let retryingPush = $derived(busy === "push");
  let allowEmpty = $derived(Boolean(activeOptions.allowEmpty));
  let needsStagedFiles = $derived(paths.length === 0 && !allowEmpty && !amending);
  let blocker = $derived(commitBlocker(value, paths.length, allowEmpty || amending, hasConflicts));
  let ready = $derived(!blocker && !disabled);
  /**
   * 提交按钮不可用的原因（R18）：按钮保持可聚焦并 aria-disabled，原因由提示浮层在悬停与聚焦时说明，
   * 点击不生效。写入在途时焦点也留在按钮上，不会掉到 body。
   */
  let lockReason = $derived(disabledReason ?? BUSY_REASON);
  let commitReason = $derived(disabled ? lockReason : blocker);
  /** 短暂读写很快结束，原因行等它明显变慢再出现，避免每次暂存都闪一下。 */
  let busyVisible = $state(false);
  const busyActivity = createQuietActivity((visible) => (busyVisible = visible), { showDelay: 600, minVisible: 600 });
  onDestroy(() => busyActivity.reset());
  $effect(() => {
    busyActivity.set(disabled && !disabledReason && !committing && !retryingPush);
  });
  /** 常驻的一行原因：连接断开与忙碌分开说明，提交进行中由按钮自己表示。 */
  let visibleReason = $derived(
    committing ? "" : disabled && disabledReason ? disabledReason : disabled && busyVisible ? BUSY_REASON : blocker,
  );
  let pushReason = $derived(
    amending ? "修订模式只改写本地提交，不会推送" : commitReason || (onCommitPush ? "" : "这里只能提交到本地"),
  );
  /**
   * 聚焦提交按钮时一并读出的风险说明。固定写全：不存在的 id 会被忽略，
   * 而动态改写这个属性会冲掉提示浮层（use:tooltip）追加的 id，读屏就读不到不能提交的原因。
   */
  const COMMIT_NOTES = "commit-hook-warning commit-hidden-staged";
  let counterTone = $derived(metrics.tone);
  /** 合并近期作者候选：优先外部传入的 recentAuthors，其次从 recentSource 提取。 */
  let authorCandidates = $derived.by<CommitAuthorSuggestion[]>(() => {
    const seen = new Set<string>();
    const list: CommitAuthorSuggestion[] = [];
    const add = (name?: string, email?: string) => {
      const n = (name ?? "").trim();
      const e = (email ?? "").trim();
      if (!n || !e) return;
      const key = `${n.toLowerCase()}\0${e.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ name: n, email: e });
    };
    for (const item of recentAuthors) add(item.name, item.email);
    for (const item of recentSource) add(item.authorName, item.authorEmail);
    return list.slice(0, 8);
  });
  let wasCommitting = false;
  $effect(() => {
    if (committing) {
      wasCommitting = true;
      return;
    }
    if (wasCommitting) {
      wasCommitting = false;
      // R4：--no-verify 在本次提交完成后自动复位为关闭，不跨次持久化。
      if (!error && value.trim() === "" && activeOptions.noVerify && onOptionsChange) {
        onOptionsChange({ ...activeOptions, noVerify: false });
      }
    }
  });

  function updateOptions(patch: Partial<CommitOptions>) {
    if (!onOptionsChange || optionsDisabledReason) return;
    onOptionsChange({ ...activeOptions, ...patch });
  }

  function addCoAuthor(name: string, email: string) {
    const next = appendCoAuthor(value, name, email);
    if (next === value) return;
    onInput(next);
    coAuthorName = "";
    coAuthorEmail = "";
    dismissHelper();
    active = true;
    bodyOpen = true;
    void tick().then(() => textarea?.focus());
  }

  // 只滚动编辑区。滚动整个窗口会把终端和上方的文件选择一起带走。
  function reveal(selector: string) {
    const node = scrollArea?.querySelector<HTMLElement>(selector);
    if (!scrollArea || !node) return;
    const rect = node.getBoundingClientRect();
    const bounds = scrollArea.getBoundingClientRect();
    if (rect.top < bounds.top || rect.height > bounds.height) scrollArea.scrollTop += rect.top - bounds.top;
    else if (rect.bottom > bounds.bottom) scrollArea.scrollTop += rect.bottom - bounds.bottom;
  }

  $effect(() => {
    if (pushError) reveal("[data-push-error]");
    else if (error) reveal(".composer-meta:has([data-commit-error])");
  });

  function toggleHelper(next: Helper) {
    moreOpen = false;
    helper = helper === next ? null : next;
    if (historyOpen) void closeHistory();
    if (helper === "fixup" && loadedRecent === null) void loadRecent();
  }

  function dismissHelper() {
    helper = null;
  }

  function closeHelper() {
    dismissHelper();
    moreButton?.focus({ preventScroll: true });
  }

  /** 两个入口共享读取状态，同时打开时不重复请求，也不会留下永远在加载的面板。 */
  async function loadRecent() {
    if (!onLoadRecentMessages || historyLoading) return;
    const seq = ++historyRequestSeq;
    historyLoading = true;
    historyError = null;
    try {
      const loaded = (await onLoadRecentMessages()).slice(0, 10);
      if (seq === historyRequestSeq) loadedRecent = loaded;
    } catch (caught) {
      if (seq === historyRequestSeq) historyError = caught instanceof Error ? caught.message : "读取最近提交说明失败";
    } finally {
      if (seq === historyRequestSeq) {
        historyLoading = false;
        if (historyOpen && historyPopover === document.activeElement) void focusHistoryPopover();
      }
    }
  }

  function pickFixupCommit(item: RecentCommitMessage) {
    const next = applyFixupPrefix(value, fixupKind, item.summary);
    onInput(next);
    dismissHelper();
    active = true;
    void tick().then(() => summaryInput?.focus());
  }
  /**
   * 展开的是哪一条原因（提交失败 / 推送失败）。用原因文本本身做键：新的失败原因到达时
   * 旧展开状态自动失效，不会把上一条错误的展开结果套到这一条上。
   */
  let expandedError = $state<string | null>(null);
  let errorOpen = $derived(error !== null && expandedError !== null && expandedError === error);
  let pushOpen = $derived(pushError !== null && expandedError !== null && expandedError === pushError);
  let errorLong = $derived(error !== null && needsExpansion(error));
  /** 签名失败（signing_failed）的原因单独标出：它不是钩子拒绝，要改的是签名程序或密钥配置。 */
  let signingError = $derived(error !== null && error.includes("签名失败"));
  let configError = $derived(isIdentityOrSigningError(error));
  let pushLong = $derived(pushError !== null && needsExpansion(pushError));

  function needsExpansion(text: string): boolean {
    return text.length > ERROR_EXPAND_CHARS || text.includes("\n");
  }

  function toggleError(text: string | null) {
    if (text === null) return;
    expandedError = expandedError === text ? null : text;
    if (expandedError) void tick().then(() => reveal(".composer-meta.expanded"));
  }

  $effect(() => {
    if (!moreOpen) return;
    const close = (event: MouseEvent) => {
      if (openModalCount() > 0 || moreMenu?.querySelector("[data-modal-backdrop]")) return;
      if (moreAnchor && !moreAnchor.contains(event.target as Node)) moreOpen = false;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || openModalCount() > 0 || moreMenu?.querySelector("[data-modal-backdrop]")) return;
      event.preventDefault();
      closeMore();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key);
    };
  });

  /** 分支、静态近期列表或加载回调变化时失效旧缓存与在途请求，防止跨仓/跨分支残留。 */
  $effect(() => {
    void branch;
    void recentMessages;
    void onLoadRecentMessages;
    historyRequestSeq += 1;
    loadedRecent = null;
    historyError = null;
    historyLoading = false;
    pendingRecent = null;
  });

  /** 最近提交说明弹层：点击外部收起，Esc 优先取消覆盖确认再收起并归还焦点。 */
  $effect(() => {
    if (!historyOpen) return;
    const close = (event: MouseEvent) => {
      if (openModalCount() > 0) return;
      if (moreAnchor && !moreAnchor.contains(event.target as Node)) {
        void closeHistory();
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || openModalCount() > 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (pendingRecent) {
        pendingRecent = null;
        void focusHistoryPopover();
        return;
      }
      void closeHistory(true);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key);
    };
  });

  function historyItems(): HTMLButtonElement[] {
    if (!historyPopover) return [];
    return [...historyPopover.querySelectorAll<HTMLButtonElement>(".composer-history-item:not(:disabled)")];
  }

  async function focusHistoryPopover() {
    await tick();
    if (!historyOpen) return;
    if (pendingRecent) return;
    const items = historyItems();
    if (items.length > 0) items[0].focus({ preventScroll: true });
    else historyPopover?.focus({ preventScroll: true });
  }

  function onHistoryPopoverKey(event: KeyboardEvent) {
    if (openModalCount() > 0) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (pendingRecent) {
        pendingRecent = null;
        void focusHistoryPopover();
        return;
      }
      void closeHistory(true);
      return;
    }
    if (pendingRecent) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const items = historyItems();
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = current < 0 ? (delta > 0 ? 0 : items.length - 1) : (current + delta + items.length) % items.length;
      items[next]?.focus();
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
      return;
    }
    if (event.key === "Enter" && current >= 0) {
      event.preventDefault();
      items[current]?.click();
    }
  }

  function menuPosition(button: HTMLElement, width: number, maxHeight: number): string {
    const place = placePopover(button.getBoundingClientRect(), window, { width, maxHeight, prefer: "up", align: "end" });
    const side = place.top !== null ? `top:${place.top}px;bottom:auto` : `top:auto;bottom:${place.bottom}px`;
    return `position:fixed;${side};left:${place.left}px;right:auto;max-height:${place.maxHeight}px`;
  }

  $effect(() => {
    if (!moreOpen && !historyOpen) return;
    const position = () => {
      if (moreOpen && moreButton) menuStyle = menuPosition(moreButton, 248, 560);
      if (historyOpen && moreButton) historyStyle = menuPosition(moreButton, 320, 340);
    };
    position();
    window.addEventListener("resize", position);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    if (section) observer?.observe(section);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
    };
  });

  function toggleHistory() {
    if (historyOpen) {
      void closeHistory();
      return;
    }
    moreOpen = false;
    pendingRecent = null;
    dismissHelper();
    historyOpen = true;
    void focusHistoryPopover();
    void loadRecent();
  }

  async function closeHistory(restoreFocus = false) {
    if (!fixupOpen) {
      historyRequestSeq += 1;
      historyLoading = false;
    }
    historyOpen = false;
    pendingRecent = null;
    if (restoreFocus) {
      await tick();
      moreButton?.focus();
    }
  }

  async function applyDraftText(next: string) {
    onInput(next);
    historyOpen = false;
    pendingRecent = null;
    active = true;
    if (hasCommitBody(next)) bodyOpen = true;
    await tick();
    summaryInput?.focus();
  }

  function pickRecent(item: RecentCommitMessage) {
    const text = (item.message ?? item.summary).trim();
    if (!text) return;
    if (value.trim() === "" || value.trim() === text) {
      void applyDraftText(text);
      return;
    }
    pendingRecent = { summary: item.summary, text };
    void focusHistoryPopover();
  }

  function confirmRecent(mode: "replace" | "append") {
    if (!pendingRecent) return;
    const next = mergeRecentCommitMessage(value, pendingRecent.text, mode);
    void applyDraftText(next);
  }

  async function togglePrefixes() {
    closeMore();
    prefixOpen = !prefixOpen;
    if (!prefixOpen) return;
    active = true;
    await tick();
    summaryInput?.focus();
  }

  async function insertPrefix(prefix: string) {
    if (disabled) return;
    onInput(applyConventionalPrefix(value, prefix));
    active = true;
    await tick();
    if (summaryInput) {
      summaryInput.focus();
      const end = summaryInput.value.length;
      summaryInput.setSelectionRange?.(end, end);
    }
  }

  function onSummaryInput(event: Event) {
    const nextSummary = (event.currentTarget as HTMLInputElement).value;
    onInput(combineCommitMessage(nextSummary, parts.body));
  }

  function onSummaryPaste(event: ClipboardEvent) {
    const pasted = event.clipboardData?.getData("text/plain") ?? "";
    if (!/[\r\n]/.test(pasted)) return;
    event.preventDefault();
    const inputEl = event.currentTarget as HTMLInputElement;
    const merged = applyPastedToSummary(
      parts.summary,
      parts.body,
      pasted,
      inputEl.selectionStart ?? undefined,
      inputEl.selectionEnd ?? undefined,
    );
    active = true;
    if (merged.body.length > 0) bodyOpen = true;
    onInput(combineCommitMessage(merged.summary, merged.body));
  }

  function onBodyInput(event: Event) {
    const nextBody = (event.currentTarget as HTMLTextAreaElement).value;
    onInput(combineCommitMessage(parts.summary, nextBody));
  }

  async function openBodyAndFocus() {
    foldedBody = null;
    active = true;
    bodyOpen = true;
    await tick();
    textarea?.focus();
  }

  async function toggleBodyArea() {
    if (bodyVisible) {
      foldedBody = parts.body || null;
      bodyOpen = false;
      await tick();
      summaryInput?.focus();
      return;
    }
    await openBodyAndFocus();
  }

  /** 按提交区外的位置或焦点离开时才收起，提交区内的点击不会让布局中途变化。 */
  $effect(() => {
    if (!active) return;
    const leave = (event: Event) => {
      const target = event.target as Node | null;
      if (!section || !target || section.contains(target)) return;
      // WebKit 点击不可聚焦的按钮时，焦点会落到外层可聚焦容器（提交区的祖先）上；
      // 那仍是提交区里的点击，不能当成离开，否则说明框会在按钮 click 前收起。
      if (event.type === "focusin" && target.contains(section)) return;
      active = false;
      if (parts.body.length === 0) bodyOpen = false;
    };
    window.addEventListener("pointerdown", leave);
    window.addEventListener("focusin", leave);
    return () => {
      window.removeEventListener("pointerdown", leave);
      window.removeEventListener("focusin", leave);
    };
  });

  function moreMenuItems(): HTMLButtonElement[] {
    if (!moreMenu) return [];
    return [...moreMenu.querySelectorAll<HTMLButtonElement>(':is([role="menuitem"], [role="menuitemcheckbox"]):not(:disabled)')];
  }

  async function toggleMore(focusEdge?: "first" | "last") {
    if (moreOpen) {
      moreOpen = false;
      return;
    }
    void closeHistory();
    dismissHelper();
    moreOpen = true;
    if (focusEdge) {
      await tick();
      const items = moreMenuItems();
      (focusEdge === "last" ? items[items.length - 1] : items[0])?.focus();
    }
  }

  function onMoreMenuKey(event: KeyboardEvent) {
    if (openModalCount() > 0 || moreMenu?.querySelector("[data-modal-backdrop]")) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const items = moreMenuItems();
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") {
      items[0]?.focus();
      return;
    }
    if (event.key === "End") {
      items[items.length - 1]?.focus();
      return;
    }
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next = current < 0 ? (delta > 0 ? 0 : items.length - 1) : (current + delta + items.length) % items.length;
    items[next]?.focus();
  }

  function closeMore(restoreFocus = true) {
    if (restoreFocus) moreButton?.focus();
    moreOpen = false;
  }

  /**
   * 说明框最多能长到多高：给上方留 FILE_LIST_RESERVE（标题、搜索框与至少四五行文件），
   * 窗口很矮时也不会把文件列表挤没。
   */
  function maxHeight(): number {
    const panel = section?.parentElement;
    if (!panel || !section || panel.clientHeight === 0) return MESSAGE_HEIGHT_MAX;
    // 两个值都从 DOM 读：正文区未挂载时 section.offsetHeight 不含 textarea，不能误扣 shownHeight。
    const chrome = section.offsetHeight - (textarea ? textarea.offsetHeight : 0);
    return panel.clientHeight - chrome - FILE_LIST_RESERVE;
  }

  function setHeight(next: number, persist = true) {
    height = clampMessageHeight(next, maxHeight());
    if (persist) storeHeight(height);
  }

  /**
   * 放不下时只在显示上收紧，不改写用户记住的偏好。可用空间不只随窗口变：栏宽改变会让
   * 按钮堆叠、提交区变高，隐藏后再显示左栏也不触发 resize，所以提交区和父面板都要观察。
   */
  $effect(() => {
    if (!section || typeof window === "undefined") return;
    const panel = section.parentElement;
    const fit = () => {
      // 隐藏的左栏宽度为 0，此时量出来的高度没有意义，等它显示回来再算。
      if (dragging || panel?.clientWidth === 0) return;
      height = clampMessageHeight(readStoredHeight(), maxHeight());
    };
    fit();
    window.addEventListener("resize", fit);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(section);
    if (panel) observer?.observe(panel);
    return () => {
      window.removeEventListener("resize", fit);
      observer?.disconnect();
    };
  });

  function startResize(event: PointerEvent) {
    if (event.button !== 0 || dragging) return;
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    const startY = event.clientY;
    const startHeight = bodyVisible ? shownHeight : MESSAGE_HEIGHT_COMPACT;
    const wasActive = active;
    const wasBodyOpen = bodyOpen;
    const fromCompact = !bodyVisible;
    let moved = false;
    active = true;
    bodyOpen = true;
    dragHeight = startHeight;
    handle.setPointerCapture?.(event.pointerId);
    const move = (next: PointerEvent) => {
      if (next.pointerId !== event.pointerId) return;
      const delta = startY - next.clientY;
      if (!moved && Math.abs(delta) < DRAG_SLOP) return;
      moved = true;
      const upper = clampMessageHeight(MESSAGE_HEIGHT_MAX, maxHeight());
      const lower = fromCompact ? MESSAGE_HEIGHT_COMPACT : MESSAGE_HEIGHT_MIN;
      dragHeight = Math.round(Math.min(upper, Math.max(lower, startHeight + delta)));
    };
    const up = (next: PointerEvent) => {
      if (next.pointerId !== event.pointerId) return;
      const final = dragHeight ?? startHeight;
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      handle.removeEventListener("lostpointercapture", up);
      // 净变化为 0，或收起态没拖到最小高度：按点击处理，布局和记住的高度都不变。
      const committed = next.type === "pointerup" && final !== startHeight && !(fromCompact && final < MESSAGE_HEIGHT_MIN);
      if (committed) {
        setHeight(final);
      } else {
        active = wasActive;
        bodyOpen = wasBodyOpen;
      }
      dragHeight = null;
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
    handle.addEventListener("lostpointercapture", up);
  }

  /** 收起态双击也要看得到结果，所以先展开正文区再恢复默认高度。 */
  function resetHeight() {
    active = true;
    bodyOpen = true;
    setHeight(MESSAGE_HEIGHT_DEFAULT);
  }

  function resizeKey(event: KeyboardEvent) {
    const steps: Record<string, number> = { ArrowUp: KEY_STEP, ArrowDown: -KEY_STEP, PageUp: KEY_STEP * 4, PageDown: -KEY_STEP * 4 };
    if (event.key in steps) {
      event.preventDefault();
      active = true;
      bodyOpen = true;
      setHeight(height + steps[event.key]);
    } else if (event.key === "Home") {
      event.preventDefault();
      active = true;
      bodyOpen = true;
      setHeight(MESSAGE_HEIGHT_MIN);
    } else if (event.key === "End") {
      event.preventDefault();
      active = true;
      bodyOpen = true;
      setHeight(MESSAGE_HEIGHT_MAX);
    }
  }
</script>

<section
  class="composer compact"
  aria-label="本地提交"
  class:busy={committing}
  class:resizing={dragging}
  class:amending
  data-amending={amending ? "true" : undefined}
  bind:this={section}
>
  <!-- 上沿分隔线：整条都是拖动命中区（上下各延伸几像素），不只是那 1px。
       可聚焦、带取值的 separator 是 WAI-ARIA 的 window splitter 模式，本身就是可交互控件。 -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    class="composer-resizer"
    role="separator"
    tabindex="0"
    aria-orientation="horizontal"
    aria-label="调整提交说明高度"
    aria-valuemin={MESSAGE_HEIGHT_MIN}
    aria-valuemax={MESSAGE_HEIGHT_MAX}
    aria-valuenow={height}
    title="拖动调整正文高度，双击恢复默认"
    onpointerdown={startResize}
    onkeydown={resizeKey}
    onfocus={() => {
      active = true;
      bodyOpen = true;
    }}
    ondblclick={resetHeight}
  ></div>
  <span class="sr-only">{scope}</span>
  <span class="sr-only" id="composer-summary-hint">建议 50 个字符以内，按回车补充正文</span>
  <div class="composer-scroll" bind:this={scrollArea}>
    {#if amending}
      <div class="composer-meta composer-amend-banner" data-commit-amend-banner role="status">
        <Icon name="pencil" size={12} />
        <span class="truncate" title={amendTargetSummary ? `修订模式：将改写最近一次提交（${amendTargetSummary}）` : "修订模式：将改写最近一次提交"}>
          修订模式：改写最近提交{#if amendTargetSummary}（{amendTargetSummary}）{/if}
        </span>
        {#if onCancelAmend}
          <button
            type="button"
            class="composer-inline-action"
            data-exit-amend
            disabled={disabled}
            title={disabled ? lockReason : "退出修订模式，回到普通提交"}
            onclick={onCancelAmend}
          >退出修订</button>
        {/if}
      </div>
      {#if showAmendPushedWarning}
        <div class="composer-meta composer-amend-pushed-warn" data-commit-amend-pushed-warning role="alert">
          <Icon name="alert" size={12} />
          <span>此提交可能已推送到远端，修订后需强推同步</span>
        </div>
      {/if}
    {/if}

    <div class="composer-box" class:amending class:body-open={bodyVisible} class:summary-over={counterTone === "over"}>
      <div class="composer-summary-wrap">
        <input
          type="text"
          class="composer-summary-input"
          name="commit-message"
          data-commit-summary
          aria-label="提交说明草稿"
          placeholder={amending ? "修订摘要" : "填写提交摘要"}
          aria-describedby="composer-summary-hint"
          autocomplete="off"
          spellcheck="false"
          bind:this={summaryInput}
          value={parts.summary}
          title={disabled ? lockReason : undefined}
          disabled={disabled}
          onfocus={() => (active = true)}
          oninput={onSummaryInput}
          onpaste={onSummaryPaste}
          onblur={onBlur}
          onkeydown={(event) => {
            if (event.isComposing) return;
            if (ready && isCommitKey(event)) {
              event.preventDefault();
              event.stopPropagation();
              onCommit();
              return;
            }
            if (event.key === "Enter" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
              event.preventDefault();
              void openBodyAndFocus();
              return;
            }
            if (event.key === "Escape" && !value) {
              event.preventDefault();
              event.stopPropagation();
              active = false;
              bodyOpen = false;
              summaryInput?.blur();
            }
          }}
        />
        <!-- 摘要字数放在说明框内：不为它常驻一条状态行，开始打字时按钮也不会被顶下去。 -->
        {#if summaryChars > 0}
          <span
            class={`composer-count ${counterTone}`}
            data-summary-tone={counterTone || "ok"}
            title={counterTone === "over"
              ? `摘要已超出 ${SUMMARY_HARD} 个字符建议上限（超出 ${summaryChars - SUMMARY_HARD} 个字符）`
              : counterTone === "near"
                ? `摘要已超过 ${SUMMARY_SOFT} 个字符，建议保持精炼（上限 ${SUMMARY_HARD} 个）`
                : `第一行是摘要：建议不超过 ${SUMMARY_SOFT} 个字符，最多 ${SUMMARY_HARD} 个`}
            aria-label={`摘要 ${summaryChars} 个字符`}
          >{summaryChars}/{SUMMARY_HARD}</span>
        {/if}
        <button
          type="button"
          class="composer-body-expand-inline"
          class:filled={parts.body.length > 0}
          data-body-toggle
          aria-label={bodyVisible ? "收起详细说明" : parts.body.length ? "展开已填写的详细说明" : "展开详细说明"}
          aria-expanded={bodyVisible}
          disabled={disabled}
          title={disabled ? lockReason : bodyVisible ? "收起正文，保留内容" : "展开正文输入框（在摘要中按回车）"}
          onmousedown={(event) => event.preventDefault()}
          onclick={() => void toggleBodyArea()}
        >
          <span>正文{!bodyVisible && parts.body ? " · " + parts.body.split("\n").length + " 行" : ""}</span>
          <Icon name={bodyVisible ? "chevron-up" : "chevron-down"} size={12} />
        </button>
      </div>
      {#if bodyVisible}
        <textarea
          class="composer-body-input"
          name="commit-message-body"
          data-commit-body
          aria-label="详细说明"
          placeholder="补充详细说明、背景或影响（可选）"
          spellcheck="false"
          bind:this={textarea}
          style={`height:${shownHeight}px`}
          value={parts.body}
          title={disabled ? lockReason : undefined}
          disabled={disabled}
          onfocus={() => (active = true)}
          oninput={onBodyInput}
          onblur={onBlur}
          onkeydown={(event) => {
            if (event.isComposing) return;
            if (ready && isCommitKey(event)) {
              event.preventDefault();
              event.stopPropagation();
              onCommit();
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              void toggleBodyArea();
            }
          }}
        ></textarea>
      {/if}
      {#if prefixOpen}
        <div class="composer-prefix-row">
          <div class="composer-prefixes" role="group" aria-label="快捷规范前缀">
            {#each prefixes as prefix (prefix)}
              {@const selectedPrefix = activePrefix === prefix}
              <button
                type="button"
                class="composer-prefix-chip"
                class:active={selectedPrefix}
                aria-pressed={selectedPrefix}
                disabled={disabled}
                aria-label={`插入前缀 ${prefix}`}
                title={disabled ? lockReason : selectedPrefix ? `当前已使用 ${prefix} 前缀` : `在首行插入或替换为 ${prefix}`}
                onmousedown={(event) => event.preventDefault()}
                onclick={() => void insertPrefix(prefix)}
              >{prefix}</button>
            {/each}
          </div>
        </div>
      {/if}
    </div>

    {#if coAuthorOpen && moreButton}
      <div class="composer-subpanel" data-coauthor-panel
        use:floatingPanel={{ anchor: moreButton, width: 350, maxHeight: 320, align: "end", prefer: "up", onClose: dismissHelper }}
        role="dialog" tabindex="-1" aria-label="添加共同作者">
        <div class="composer-subpanel-head">
          <strong title="在提交说明末尾追加 Co-authored-by 尾行">添加共同作者</strong>
          <button type="button" class="icon-btn sm" aria-label="关闭共同作者面板" onclick={closeHelper}>
            <Icon name="x" size={12} />
          </button>
        </div>
        {#if authorCandidates.length > 0}
          <div class="composer-author-chips" role="list" aria-label="近期提交作者">
            {#each authorCandidates as person (`${person.name}\0${person.email}`)}
              <button
                type="button"
                class="composer-prefix-chip"
                title={`插入 Co-authored-by: ${person.name} <${person.email}>`}
                onclick={() => addCoAuthor(person.name, person.email)}
              >{person.name}</button>
            {/each}
          </div>
        {/if}
        <div class="composer-coauthor-form">
          <input
            class="input sm"
            aria-label="共同作者姓名"
            placeholder="姓名"
            bind:value={coAuthorName}
            title={disabled ? lockReason : undefined}
            disabled={disabled}
          />
          <input
            class="input sm"
            aria-label="共同作者邮箱"
            placeholder="email@example.com"
            bind:value={coAuthorEmail}
            title={disabled ? lockReason : undefined}
            disabled={disabled}
            onkeydown={(event) => {
              if (!event.isComposing && event.key === "Enter" && coAuthorName.trim() && coAuthorEmail.trim()) {
                event.preventDefault();
                addCoAuthor(coAuthorName, coAuthorEmail);
              }
            }}
          />
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            title={disabled ? lockReason : !coAuthorName.trim() || !coAuthorEmail.trim() ? "请填写共同作者的姓名和邮箱" : "添加 Co-authored-by 尾行"}
            disabled={disabled || !coAuthorName.trim() || !coAuthorEmail.trim()}
            onclick={() => addCoAuthor(coAuthorName, coAuthorEmail)}
          >添加</button>
        </div>
      </div>
    {/if}

    {#if fixupOpen && moreButton}
      <div class="composer-subpanel" data-fixup-panel
        use:floatingPanel={{ anchor: moreButton, width: 364, maxHeight: 360, align: "end", prefer: "up", onClose: dismissHelper }}
        role="dialog" tabindex="-1" aria-label="关联修复或合并修正提交">
        <div class="composer-subpanel-head">
          <div class="segmented" role="group" aria-label="关联类型">
            <button
              type="button"
              data-fixup-kind="fixup!"
              data-initial-focus
              aria-pressed={fixupKind === "fixup!"}
              title="生成 fixup! 前缀，交互式变基时自动合并且保留原说明"
              onclick={() => (fixupKind = "fixup!")}
            >修复提交</button>
            <button
              type="button"
              data-fixup-kind="squash!"
              aria-pressed={fixupKind === "squash!"}
              title="生成 squash! 前缀，交互式变基时自动合并并可编辑说明"
              onclick={() => (fixupKind = "squash!")}
            >合并修正</button>
          </div>
          <span class="spacer"></span>
          <button type="button" class="icon-btn sm" aria-label="关闭关联修复选择" onclick={closeHelper}>
            <Icon name="x" size={12} />
          </button>
        </div>
        {#if historyLoading}
          <p class="composer-subpanel-empty" role="status"><span class="spinner"></span>正在读取近期提交…</p>
        {:else if historyError}
          <p class="composer-subpanel-empty danger" role="alert">{historyError}</p>
        {:else if recentSource.length === 0}
          <p class="composer-subpanel-empty">暂无可选择的近期提交。</p>
        {:else}
          <div class="composer-fixup-list" role="list">
            {#each recentSource as item (item.oid)}
              <button
                type="button"
                class="composer-history-item"
                title={`${fixupKind} ${item.summary}`}
                onclick={() => pickFixupCommit(item)}
              >
                <span class="composer-history-oid">{item.oid.slice(0, 7)}</span>
                <span class="composer-history-summary">{item.summary}</span>
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}

    {#if optionsOpen && moreButton && (onOptionsChange || optionsDisabledReason)}
      <div class="composer-options-panel" id="composer-options-panel" data-commit-options-panel
        use:floatingPanel={{ anchor: moreButton, width: 288, maxHeight: 212, align: "end", prefer: "up", onClose: dismissHelper }}
        role="dialog" tabindex="-1" aria-label="提交选项">
        <div class="composer-subpanel-head">
          <strong>提交选项</strong>
          <button type="button" class="icon-btn sm" aria-label="关闭提交选项" onclick={closeHelper}>
            <Icon name="x" size={14} />
          </button>
        </div>
        {#if optionsDisabledReason}
          <p class="composer-options-disabled" role="status">
            <Icon name="info" size={12} /><span>{optionsDisabledReason}</span>
          </p>
        {/if}
        <div class="composer-options-grid">
          <label class="composer-opt-check" title="在提交说明末尾追加 Signed-off-by 署名行（--signoff）">
            <input
              type="checkbox"
              data-commit-opt-signoff
              checked={activeOptions.signoff}
              title={disabled ? lockReason : optionsDisabledReason ?? "在提交说明末尾追加 Signed-off-by 署名行（--signoff）"}
              disabled={disabled || Boolean(optionsDisabledReason)}
              onchange={(event) => updateOptions({ signoff: (event.currentTarget as HTMLInputElement).checked })}
            />
            <span>附加署名</span>
          </label>
          <label class="composer-opt-check" title="允许在暂存区为空时创建空提交（--allow-empty）">
            <input
              type="checkbox"
              data-commit-opt-allow-empty
              checked={activeOptions.allowEmpty}
              title={disabled ? lockReason : optionsDisabledReason ?? "允许在暂存区为空时创建空提交（--allow-empty）"}
              disabled={disabled || Boolean(optionsDisabledReason)}
              onchange={(event) => updateOptions({ allowEmpty: (event.currentTarget as HTMLInputElement).checked })}
            />
            <span>允许空提交</span>
          </label>
          <label class="composer-opt-check danger" title="跳过本地 pre-commit / commit-msg 钩子，提交后自动复位（--no-verify）">
            <input
              type="checkbox"
              data-commit-opt-noverify
              checked={activeOptions.noVerify}
              title={disabled ? lockReason : optionsDisabledReason ?? "跳过本地 pre-commit / commit-msg 钩子，提交后自动复位（--no-verify）"}
              disabled={disabled || Boolean(optionsDisabledReason)}
              onchange={(event) => updateOptions({ noVerify: (event.currentTarget as HTMLInputElement).checked })}
            />
            <span>跳过提交钩子</span>
          </label>
          <div class="composer-opt-select" data-commit-opt-gpg>
            <span aria-hidden="true">签名策略</span>
            <SelectMenu
              label="本次签名策略"
              value={activeOptions.gpgSign}
              options={GPG_SIGN_OPTIONS}
              width={220}
              title="选择本次提交的签名策略（默认 / -S / --no-gpg-sign）"
              disabled={disabled || Boolean(optionsDisabledReason)}
              disabledReason={disabled ? lockReason : optionsDisabledReason ?? undefined}
              onChange={(next) => updateOptions({ gpgSign: next as CommitGpgSign })}
            />
          </div>
        </div>
      </div>
    {/if}

    {#if allowEmpty && paths.length === 0 && !amending}
      <div class="composer-meta composer-empty-commit-note" data-commit-allow-empty-note role="status" title="已启用 --allow-empty">
        <Icon name="info" size={12} />
        <span>已允许空提交：当前暂存区为空，将创建一条不含文件改动的提交。</span>
      </div>
    {/if}

    {#if templateWarning}
      <div class="composer-meta warn" data-template-warning role="status">
        <Icon name="alert" size={12} />
        <span class="truncate" title={templateWarning}>提交模板未载入：{templateWarning}</span>
      </div>
    {/if}

    {#if error}
      <div class="composer-meta" class:expanded={errorOpen}>
        <!-- R5：提交失败（缺身份 / 钩子拒绝 / 索引锁 / 过期）同样在这块就地说明。
             不能提交的原因在按钮上方另占一行，两者互不遮盖。
             R3：长原因默认仍是一行，但给出可见、可键盘访问的展开/收起，不再只有 title 能读全。 -->
        <Icon name="alert-circle" size={12} />
        {#if signingError}
          <span class="composer-error-kind" data-commit-error-kind="signing" title="提交签名失败：检查 commit.gpgsign、gpg.program 与 user.signingkey，或关闭提交签名">签名</span>
        {/if}
        <span class="composer-error" class:expanded={errorOpen} data-commit-error title={error}>{error}</span>
        {#if onOpenGitConfig && configError}
          <button
            type="button"
            class="composer-inline-action"
            data-open-git-config
            title="前往设置中的 Git 配置检查身份或签名配置"
            onclick={onOpenGitConfig}
          >打开 Git 配置</button>
        {/if}
        {#if errorLong}
          <button
            type="button"
            class="composer-inline-action composer-expand"
            aria-expanded={errorOpen}
            aria-label={errorOpen ? "收起提交失败原因" : "展开完整提交失败原因"}
            title={errorOpen ? "收起失败原因" : "展开完整失败原因（可换行读全）"}
            onclick={() => toggleError(error)}
          >
            {errorOpen ? "收起" : "展开"}
          </button>
        {/if}
      </div>
    {/if}

    {#if pushError}
      <!-- 两个阶段分开说明：本地提交已完成，失败只在推送；重试入口只推送，不会再次提交（R6）。
           R3：远程错误常见长文本，这里同样可以展开换行读全。 -->
      <div class="composer-meta" data-push-error class:expanded={pushOpen}>
        <Icon name="alert-circle" size={12} />
        <span class="composer-error" class:expanded={pushOpen} role="status" title={pushError}>{pushError}</span>
        {#if pushLong}
          <button
            type="button"
            class="composer-inline-action composer-expand"
            aria-expanded={pushOpen}
            aria-label={pushOpen ? "收起推送失败原因" : "展开完整推送失败原因"}
            title={pushOpen ? "收起失败原因" : "展开完整失败原因（可换行读全）"}
            onclick={() => toggleError(pushError)}
          >
            {pushOpen ? "收起" : "展开"}
          </button>
        {/if}
        {#if onRetryPush}
          <button
            type="button"
            class="composer-inline-action"
            title={disabled || retryingPush ? BUSY_REASON : "只重试推送，不会再次创建本地提交"}
            disabled={disabled || retryingPush}
            onclick={onRetryPush}
          >
            {#if retryingPush}<span class="spinner" aria-hidden="true"></span>{/if}
            {retryingPush ? "正在重试推送…" : "重试推送"}
          </button>
        {/if}
      </div>
      {#if pushErrorDetail}
        <details class="composer-push-detail" data-push-error-detail>
          <summary>原始输出</summary>
          <span class="composer-push-detail-text">{pushErrorDetail}</span>
        </details>
      {/if}
    {/if}

    {#if detached}
      <div class="composer-meta warn" data-commit-detached role="status">
        <Icon name="info" size={12} />
        <span class="truncate" title="当前处于游离 HEAD，新提交不会推进任何分支；需要保留时请新建分支">游离 HEAD：新提交不归属任何分支，需要保留请新建分支</span>
      </div>
    {/if}
  </div>

  {#if activeOptions.noVerify}
    <div class="composer-noverify-warn" id="commit-hook-warning" data-commit-noverify-warning role="status"
      title="已启用 --no-verify，本次提交将跳过本地提交钩子，提交后自动复位">
      <Icon name="alert" size={13} />
      <span>本次跳过提交钩子</span>
      {#if onOptionsChange}
        <button type="button" class="icon-btn sm" aria-label="恢复执行提交钩子" title="恢复执行提交钩子"
          disabled={disabled} onclick={() => updateOptions({ noVerify: false })}>
          <Icon name="x" size={13} />
        </button>
      {/if}
    </div>
  {/if}
  <!-- 状态与原因共用一行并常驻占位：开始写说明后原因消失，说明框不会跟着移动。 -->
  <div class="composer-status">
    {#if hiddenStaged > 0}
      <div class="composer-meta warn" data-commit-hidden-staged>
        <Icon name="info" size={12} />
        <span id="commit-hidden-staged" role="status">另有 {hiddenStaged} 个已暂存文件在筛选外，也会提交</span>
      </div>
    {/if}
    {#if partialScope || activeOptionLabels.length > 0}
      <div class="composer-state" data-commit-state>
        {#if partialScope && onScope}
          <button type="button" class="composer-state-btn" data-commit-partial-scope
            title="有文件只暂存了一部分，未暂存的内容不会进入这次提交；点击查看提交范围" onclick={onScope}>
            <Icon name="layers" size={12} /><span>含部分暂存</span>
          </button>
        {/if}
        {#if activeOptionLabels.length > 0}
          <button type="button" class="composer-state-btn" data-commit-active-options disabled={disabled}
            title={disabled ? lockReason : "本次提交已启用的选项，点击调整"} onclick={() => toggleHelper("options")}>
            <Icon name="sliders" size={12} /><span>{activeOptionLabels.join("、")}</span>
          </button>
        {/if}
      </div>
    {/if}
    {#if visibleReason}
      <div class="composer-meta" class:warn={visibleReason !== blocker || needsStagedFiles || hasConflicts}>
        <Icon name="info" size={12} />
        <span id="commit-blocked-reason" data-commit-blocker role="status">{visibleReason}</span>
      </div>
    {/if}
  </div>
  <div class="composer-actions">
    <button
      type="button"
      class="btn btn-primary composer-commit"
      aria-describedby={COMMIT_NOTES}
      aria-label={amending ? "修订最近提交" : "提交到本地"}
      aria-disabled={commitReason ? "true" : undefined}
      use:tooltip={commitReason
        ? commitReason
        : amending
          ? { text: `修订当前分支 ${branch} 的最近一次提交`, shortcut: "commit.local" }
          : { text: `提交到本地分支 ${branch}，不会推送`, shortcut: "commit.local" }}
      onclick={() => {
        if (ready) onCommit();
      }}
    >
      {#if busy === "commit"}<span class="spinner"></span>{:else}<Icon name={amending ? "pencil" : "check"} size={15} />{/if}
      <span class="composer-commit-label">{busy === "commit" ? (amending ? "正在修订…" : "正在提交…") : amending ? "修订最近提交" : "提交到本地"}</span>
      <Kbd command="commit.local" />
    </button>
    <button
      type="button"
      class="btn btn-secondary composer-push"
      aria-describedby={COMMIT_NOTES}
      aria-label="提交并推送"
      aria-disabled={pushReason ? "true" : undefined}
      use:tooltip={pushReason || "先创建本地提交，再单独推送；推送失败不会重复提交"}
      onclick={() => {
        if (ready && !pushReason) onCommitPush?.();
      }}
    >
      {#if busy === "commit-push"}<span class="spinner"></span>{:else}<Icon name="upload" size={15} />{/if}
      <span class="composer-push-label">提交并推送</span>
    </button>
    <div class="menu-anchor" bind:this={moreAnchor}>
      <button
        type="button"
        class="icon-btn composer-more"
        aria-label="更多提交操作"
        aria-haspopup="menu"
        aria-expanded={moreOpen}
        title="提交范围、选项、历史说明与维护操作"
        bind:this={moreButton}
        onclick={(event) => void toggleMore(event.detail === 0 ? "first" : undefined)}
        onkeydown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            if (!moreOpen) void toggleMore("first");
            else moreMenuItems()[0]?.focus();
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            if (!moreOpen) void toggleMore("last");
            else {
              const items = moreMenuItems();
              items[items.length - 1]?.focus();
            }
          }
        }}
      >
        <Icon name="more" size={15} />
      </button>
      {#if moreOpen}
        <div
          class="menu composer-more-menu"
          role="menu"
          tabindex="-1"
          aria-label="更多提交操作"
          style={menuStyle}
          bind:this={moreMenu}
          onkeydown={onMoreMenuKey}
        >
          {#if onScope}
            <button type="button" class="menu-item" role="menuitem" data-commit-scope title="查看本次提交范围"
              onclick={() => { closeMore(); onScope?.(); }}>
              <Icon name="layers" /><span>本次提交范围…</span>
            </button>
          {/if}
          {#if onOptionsChange || optionsDisabledReason}
            <button type="button" class="menu-item" role="menuitem" data-commit-options-toggle disabled={disabled}
              title={disabled ? lockReason : optionsDisabledReason ?? "署名、签名策略、允许空提交、跳过提交钩子"}
              onclick={() => toggleHelper("options")}>
              <Icon name="sliders" /><span>提交选项…</span>
              {#if activeOptionCount > 0}<span class="composer-menu-state">已启用 {activeOptionCount} 项</span>{/if}
            </button>
          {/if}
          {#if hasHistoryEntry}
            <button type="button" class="menu-item" role="menuitem" data-commit-history disabled={disabled}
              title={disabled ? lockReason : "参考或填入最近提交说明"} onclick={toggleHistory}>
              <Icon name="history" /><span>最近提交说明…</span>
            </button>
          {/if}
          <button type="button" class="menu-item" role="menuitemcheckbox" aria-checked={prefixOpen} data-prefix-toggle disabled={disabled}
            title={disabled ? lockReason : "在说明框下显示规范提交前缀（feat / fix / refactor / docs / chore）"}
            onclick={() => void togglePrefixes()}>
            <Icon name="tag" /><span>规范前缀</span>
            {#if prefixOpen}<Icon name="check" size={13} />{/if}
          </button>
          <button type="button" class="menu-item" role="menuitem" data-coauthor-toggle disabled={disabled}
            title={disabled ? lockReason : "插入 Co-authored-by 共同作者尾行"} onclick={() => toggleHelper("coauthor")}>
            <Icon name="user" /><span>添加共同作者…</span>
          </button>
          {#if hasHistoryEntry}
            <button type="button" class="menu-item" role="menuitem" data-fixup-toggle disabled={disabled}
              title={disabled ? lockReason : "选择近期提交生成 fixup! / squash! 前缀"} onclick={() => toggleHelper("fixup")}>
              <Icon name="commit" /><span>关联修复…</span>
            </button>
          {/if}
          {#if onReloadTemplate}
            <button type="button" class="menu-item" role="menuitem" data-reload-template disabled={disabled}
              title={disabled ? lockReason : "从仓库配置的提交模板重新载入说明（commit.template）"}
              onclick={() => { closeMore(); void onReloadTemplate?.(); }}>
              <Icon name="file" /><span>载入提交模板</span>
            </button>
          {/if}
          {#if overflow}
            <div class="menu-sep"></div>
            {@render overflow(closeMore)}
          {/if}
        </div>
      {/if}
      {#if historyOpen}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="menu composer-history-popover"
          role="dialog"
          tabindex="-1"
          aria-label="最近提交说明"
          style={historyStyle}
          bind:this={historyPopover}
          onkeydown={onHistoryPopoverKey}
        >
          <div class="composer-history-head">
            <strong>最近提交说明</strong>
            <button
              type="button"
              class="icon-btn sm"
              aria-label="关闭最近提交说明"
              onclick={() => void closeHistory(true)}
            >
              <Icon name="x" size={12} />
            </button>
          </div>
          {#if historyLoading}
            <p class="composer-history-empty" role="status">
              <span class="spinner" aria-hidden="true"></span>
              <span>正在读取最近提交…</span>
            </p>
          {:else if historyError}
            <p class="composer-history-empty danger" role="alert">{historyError}</p>
          {:else if recentSource.length === 0}
            <p class="composer-history-empty" role="status">暂无可参考的最近提交</p>
          {:else}
            <div class="composer-history-list" role="list">
              {#each recentSource as item (item.oid)}
                {@const full = (item.message ?? item.summary).trim()}
                {@const hasBody = full.includes("\n")}
                <button
                  type="button"
                  class="composer-history-item"
                  title={full}
                  onclick={() => pickRecent(item)}
                >
                  <span class="composer-history-oid">{item.oid.slice(0, 7)}</span>
                  <span class="composer-history-summary">{item.summary}</span>
                  {#if hasBody}
                    <span class="composer-history-tag" aria-label="含详细说明">含正文</span>
                  {/if}
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
      {#if pendingRecent}
        <ConfirmDialog
          title="替换当前提交说明草稿？"
          titleId="composer-history-confirm-title"
          icon="alert"
          tone="warning"
          message="当前已有提交说明草稿，请选择填入方式："
          confirmLabel="替换当前草稿"
          secondaryLabel="追加到末尾"
          focus="cancel"
          impact="composer-history-confirm"
          onConfirm={() => confirmRecent("replace")}
          onSecondary={() => confirmRecent("append")}
          onCancel={() => {
            pendingRecent = null;
            void focusHistoryPopover();
          }}
        >
          <p class="composer-history-confirm-preview">{pendingRecent.summary}</p>
        </ConfirmDialog>
      {/if}
    </div>
  </div>
</section>

<style>

  .composer-history-popover {
    width: min(320px, calc(100vw - 16px));
    padding: var(--space-6);
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    overflow: hidden;
    z-index: var(--z-menu);
  }

  .composer-history-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    padding: var(--space-2) var(--space-4);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }

  .composer-history-head strong {
    font-weight: var(--weight-semibold);
    color: var(--fg);
  }

  .composer-history-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    overflow-y: auto;
    max-height: 240px;
  }

  .composer-history-item {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    width: 100%;
    padding: var(--space-6) var(--space-8);
    border: 0;
    border-radius: var(--radius-xs);
    background: transparent;
    color: var(--fg);
    font-size: var(--text-sm);
    text-align: left;
    cursor: pointer;
    transition: var(--transition-colors);
  }

  .composer-history-item:hover {
    background: var(--hover);
  }

  .composer-history-item:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .composer-history-oid {
    flex: none;
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }

  .composer-history-summary {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .composer-history-tag {
    flex: none;
    padding: 0 var(--space-4);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }

  .composer-history-empty {
    margin: 0;
    padding: var(--space-12) var(--space-8);
    display: flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-sm);
    color: var(--fg-muted);
  }

  .composer-history-empty.danger {
    color: var(--danger-text);
  }

  .composer-history-confirm-preview {
    margin: 0;
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-family: var(--mono);
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    color: var(--fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .composer-prefix-row {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    padding: var(--space-6) var(--space-8);
    border-top: 1px solid var(--border);
  }

  .composer-prefixes {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-4);
    min-width: 0;
  }

  .composer-prefix-chip {
    flex: none;
    height: var(--control-pill);
    padding: 0 var(--space-6);
    border: 1px solid var(--field-border);
    border-radius: var(--radius-xs);
    background: var(--surface-2);
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
    cursor: pointer;
    transition: var(--transition-interactive);
  }

  .composer-prefix-chip:hover:not(:disabled) {
    border-color: var(--control-border-hover);
    background: var(--accent-softer);
    color: var(--accent-text);
  }

  .composer-prefix-chip.active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
    font-weight: var(--weight-semibold);
  }

  .composer-prefix-chip:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }

  .composer-prefix-chip:disabled {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }

  .composer-options-panel,
  .composer-subpanel {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    z-index: var(--z-menu);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: var(--space-12);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    box-shadow: var(--shadow-md);
  }

  .composer-options-disabled {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    margin: 0;
    color: var(--warning-text);
    font-size: var(--text-xs);
  }

  .composer-options-grid {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }

  .composer-options-grid > label {
    min-height: var(--control-h-28);
    padding-inline: var(--space-6);
    border-radius: var(--radius-xs);
    font-size: var(--text-sm);
  }
  .composer-options-grid > label:hover { background: var(--hover); }

  .composer-opt-check {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-xs);
    color: var(--fg);
    cursor: pointer;
  }

  .composer-opt-check.danger {
    color: var(--danger-text);
  }

  .composer-opt-select {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }

  .composer-opt-select > span { flex: none; }

  .composer-opt-select :global(.select-menu) {
    flex: 1 1 auto;
    min-width: 0;
  }

  .composer-opt-select :global(.select-menu.is-field .select-menu-trigger) {
    height: var(--control-height-xs);
    font-size: var(--text-xs);
  }

  .composer-menu-state {
    margin-left: auto;
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }

  .composer-status {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-8);
    min-width: 0;
    min-height: var(--control-h-22);
  }

  .composer-state {
    display: flex;
    flex: 0 1 auto;
    flex-wrap: wrap;
    gap: var(--space-4);
    min-width: 0;
  }

  .composer-state-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    min-width: 0;
    min-height: var(--control-h-22);
    padding: 0 var(--space-6);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg);
    font-size: var(--text-xs);
    text-align: left;
  }

  .composer-state-btn:hover:not(:disabled) {
    background: var(--hover);
  }

  .composer-state-btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }

  .composer-noverify-warn {
    display: flex;
    flex: none;
    gap: var(--space-4);
    align-items: center;
    min-height: var(--control-h-24);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    background: var(--danger-soft);
    color: var(--danger-text);
    padding: 0 2px 0 var(--space-6);
    border-radius: var(--radius-xs);
  }

  .composer-noverify-warn .icon-btn {
    color: inherit;
    margin-left: auto;
  }

  .composer-empty-commit-note {
    background: var(--info-soft);
    color: var(--info-text);
    padding: var(--space-4) var(--space-6);
    border-radius: var(--radius-xs);
  }

  .composer-subpanel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-6);
    font-size: var(--text-xs);
    color: var(--fg);
  }

  .composer-subpanel-head strong { font-size: var(--text-base); }
  .composer-author-chips .composer-prefix-chip {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    max-width: 100%;
  }

  .composer-author-chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-4);
  }

  .composer-coauthor-form {
    display: flex;
    align-items: center;
    gap: var(--space-4);
  }

  .composer-coauthor-form .input {
    flex: 1 1 0;
    min-width: 0;
    height: var(--control-height-sm);
    font-size: var(--text-xs);
  }

  .composer-fixup-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    max-height: 160px;
    overflow-y: auto;
  }

  .composer-subpanel-empty {
    margin: 0;
    display: flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }

  .composer-subpanel-empty.danger {
    color: var(--danger-text);
  }

  .composer-amend-banner {
    background: var(--warning-soft);
    color: var(--warning-text);
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-xs);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--warning) 35%, transparent);
  }

  .composer-amend-pushed-warn {
    background: var(--warning-soft);
    color: var(--warning-text);
    font-weight: var(--weight-medium);
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-xs);
    box-shadow: inset 2px 0 0 var(--warning), inset 0 0 0 1px color-mix(in srgb, var(--warning) 30%, transparent);
  }

  .composer-count {
    font-variant-numeric: tabular-nums;
    border-radius: var(--radius-xs);
    transition: var(--transition-colors);
  }

  .composer-count.near {
    padding: 1px var(--space-6);
    background: var(--warning-soft);
    color: var(--warning-text);
    font-weight: var(--weight-medium);
  }

  .composer-count.over {
    padding: 1px var(--space-6);
    background: var(--danger-soft);
    color: var(--danger-text);
    font-weight: var(--weight-semibold);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--danger) 32%, transparent);
  }

  .composer-box.amending {
    border-color: color-mix(in srgb, var(--warning) 60%, var(--control-border));
  }

  .composer-box.summary-over {
    border-color: color-mix(in srgb, var(--danger) 50%, var(--control-border));
  }

  .composer-summary-wrap {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    min-width: 0;
  }

  .composer-summary-input {
    display: block;
    flex: 1 1 auto;
    min-width: 0;
    height: var(--control-h-34);
    padding: 0 var(--space-10);
    border: 0;
    outline: none;
    background: transparent;
    color: var(--fg);
    font-family: inherit;
    font-size: var(--text-base);
    font-weight: var(--weight-medium);
    line-height: 1.4;
  }

  .composer-summary-input::placeholder {
    color: var(--fg-subtle);
    font-weight: var(--weight-normal);
  }

  .composer-summary-input:disabled {
    cursor: not-allowed;
    color: var(--fg-muted);
  }

  .composer-body-expand-inline {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    flex: none;
    height: var(--control-h-22);
    margin-right: var(--space-6);
    padding: 0 var(--space-6);
    border: 1px solid var(--border);
    border-radius: var(--radius-xs);
    background: var(--surface-2);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    white-space: nowrap;
    cursor: pointer;
    transition: var(--transition-interactive);
  }

  .composer-body-expand-inline.filled {
    color: var(--accent-text);
    background: var(--accent-softer);
  }

  .composer-body-expand-inline:hover:not(:disabled) {
    border-color: var(--control-border-hover);
    color: var(--fg);
    background: var(--hover);
  }

  .composer-body-expand-inline:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }

  .composer-body-expand-inline:disabled {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }

  .composer-box.body-open .composer-summary-wrap {
    border-bottom: 1px solid var(--border);
  }

  .composer-body-input {
    font-size: var(--text-sm);
    line-height: 1.55;
  }
</style>
