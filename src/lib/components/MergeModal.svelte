<script lang="ts">
  import { setContext } from "svelte";
  import type { ExternalToolContext } from "../external-tools";
  import type { OpenedRepository, StatusSnapshot } from "../types";
  import MergePanel from "./MergePanel.svelte";
  import { MERGE_NOTICE_CONTEXT } from "./MergeReview.svelte";
  import { DIVERGED_PULL_CONTEXT, type DivergedPull, type MergeMode } from "./MergeSetup.svelte";
  import Modal from "./Modal.svelte";

  interface Props {
    opened: OpenedRepository;
    focusPath?: string | null;
    initialSource?: string | null;
    initialTarget?: string | null;
    initialMode?: MergeMode | null;
    /** 打开后直接弹出中止确认（主界面「中止合并」入口）。 */
    initialAbort?: boolean;
    /** 分叉拉取（R2）：显示两侧提交与仓库配置提示；按设置预选，仍需确认。 */
    divergedPull?: DivergedPull | null;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    /** 关闭按钮的文字：从别的 modal 跳过来时写明会回到哪里，例如「返回分支与标签」。 */
    closeLabel?: string;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onGeneration: (generation: number) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onOpenStash: () => void;
    onOpenChanges?: () => void;
    onOpenHistory?: () => void;
    /** 完成页的「推送」：由外壳走统一的同步流程。 */
    onPush?: () => void;
    /** 设置里的分支分组，传给来源与目标两个分支选择器。 */
    branchGroups?: boolean;
    /** 压缩合并（Squash）完成后交给外壳：切回改动视图并在草稿为空时预填默认摘要。 */
    onSquashDone?: (summary: string | null) => void;
    /** R9 外部 Merge 工具（仅本地仓库）：在冲突解决工具条提供入口。 */
    onOpenExternalMerge?: (path: string, toolId?: string | null) => void | Promise<void> | Promise<boolean>;
    externalMergeDisabledReason?: string | null;
    /** 外部工具上下文：冲突工具条据此显示工具名、「用…合并」子菜单与未配置原因。 */
    externalTools?: ExternalToolContext | null;
    /** 关闭后焦点去处（命令面板打开时由外壳传入）。 */
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    focusPath = null,
    initialSource = null,
    initialTarget = null,
    initialMode = null,
    initialAbort = false,
    divergedPull = null,
    disabled,
    nextId,
    onClose,
    closeLabel,
    onSnapshot,
    onGeneration,
    onFailure,
    onNotice,
    onOpenStash,
    onOpenChanges,
    onOpenHistory,
    onPush,
    branchGroups = true,
    onSquashDone,
    onOpenExternalMerge,
    externalMergeDisabledReason = null,
    externalTools = null,
    returnFocus = null,
  }: Props = $props();

  setContext(MERGE_NOTICE_CONTEXT, () => onNotice);
  setContext(DIVERGED_PULL_CONTEXT, () => divergedPull);

  /** 路由与中止的落点：在标题行里排在标题之后，宽度不依赖标题长度。 */
  let headTarget = $state<HTMLElement | null>(null);
  /** 面板读到会话后上报真实操作：还原会话的窗口标题不能一直写成“合并分支”。 */
  let sessionOperation = $state("none");
  let writing = $state(false);
  let sessionUnresolved = $state(0);
  let modalTitle = $derived(
    sessionOperation === "unmerged" ? "处理冲突" :
    sessionOperation === "rebase" ? "变基" :
    sessionOperation === "cherry-pick" ? "拣选提交" :
    sessionOperation === "revert"
      ? sessionUnresolved > 0
        ? "还原冲突"
        : "还原提交"
      : sessionOperation === "squash"
        ? sessionUnresolved > 0
          ? "压缩合并冲突"
          : "压缩合并"
        : "合并分支",
  );
  let modalIcon = $derived<"undo" | "merge">(sessionOperation === "revert" ? "undo" : "merge");

  /**
   * R9 外部 Merge 工具保存返回自动刷新冲突视图：
   * 记录拉起外部 Merge 工具时的文件路径与代次，一旦外部保存触发仓库 generation 推进，
   * 递增重挂载 epoch 以按最新 generation 重读 mergeSession 与 conflictView 并重建 ConflictResolver。
   * 仅在挂起外部 Merge 时生效，不影响正常编辑态或面板内部写入。
   */
  let pendingExternalMerge = $state.raw<{ token: number; repo: string; path: string; generation: number } | null>(null);
  let externalMergeToken = 0;
  let externalMergeReloadFocus = $state<string | null>(null);
  let externalMergeReloadEpoch = $state(0);
  let effectiveFocusPath = $derived(externalMergeReloadFocus ?? focusPath);

  function clearExternalMerge() {
    pendingExternalMerge = null;
    externalMergeReloadFocus = null;
  }

  function handleOpenExternalMerge(path: string, toolId: string | null = null) {
    if (!onOpenExternalMerge) return;
    const token = ++externalMergeToken;
    pendingExternalMerge = { token, repo: opened.summary.path, path, generation: opened.generation };
    const outcome = onOpenExternalMerge(path, toolId);
    if (outcome && typeof (outcome as Promise<unknown>).then === "function") {
      void (outcome as Promise<unknown>).then(
        (ok) => {
          if (ok === false && pendingExternalMerge?.token === token) {
            clearExternalMerge();
          }
        },
        () => {
          if (pendingExternalMerge?.token === token) {
            clearExternalMerge();
          }
        },
      );
    }
  }

  $effect(() => {
    const repo = opened.summary.path;
    const gen = opened.generation;
    const pending = pendingExternalMerge;
    if (!pending) return;
    if (pending.repo !== repo) {
      clearExternalMerge();
      return;
    }
    if (gen > pending.generation) {
      externalMergeReloadFocus = pending.path;
      pendingExternalMerge = { ...pending, generation: gen };
      externalMergeReloadEpoch += 1;
    }
  });
</script>

<!-- 合并内容接近全屏，但仍是 modal 语义：标题、关闭入口与 Esc 都在。
     主操作与关闭放在面板底部同一行，不再额外占一条 modal 底栏，把高度留给预览与冲突内容。 -->
<Modal
  title={modalTitle}
  titleId="merge-modal-title"
  icon={modalIcon}
  width="min(1480px, calc(100vw - 32px))"
  fill
  task="merge"
  {returnFocus}
  onClose={onClose}
  locked={writing}
  lockedAction="Git 操作"
>
  {#snippet headExtra()}
    <div class="mp-head-slot" bind:this={headTarget}></div>
  {/snippet}
  {#key externalMergeReloadEpoch}
    <MergePanel
      {opened}
      focusPath={effectiveFocusPath}
      {initialSource}
      {initialTarget}
      {initialMode}
      initialAbort={externalMergeReloadEpoch === 0 && initialAbort}
      {disabled}
      {nextId}
      onSnapshot={(snapshot) => {
        if (pendingExternalMerge) {
          clearExternalMerge();
        }
        onSnapshot(snapshot);
      }}
      {onGeneration}
      {onFailure}
      {onNotice}
      {onOpenStash}
      {onOpenChanges}
      {onOpenHistory}
      {onPush}
      {branchGroups}
      {onSquashDone}
      onOpenExternalMerge={onOpenExternalMerge ? handleOpenExternalMerge : undefined}
      {externalTools}
      {externalMergeDisabledReason}
      onWriting={(value) => writing = value}
      onOperation={(operation, unresolved) => {
        sessionOperation = operation;
        sessionUnresolved = unresolved;
        if (pendingExternalMerge && (operation === "none" || unresolved === 0)) {
          clearExternalMerge();
        }
      }}
      {onClose}
      {closeLabel}
      embedded
      {headTarget}
    />
  {/key}
</Modal>
