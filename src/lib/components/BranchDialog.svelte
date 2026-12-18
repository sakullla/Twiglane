<script lang="ts">
  import { BUSY_REASON } from "../ui";
  import { tick, untrack } from "svelte";
  import * as apiModule from "../api";
  import { pickDirectory, type LinkedWorktreeRemoval } from "../api";
  import { isRemoteRepositoryKey, parseRemoteRepositoryKey } from "../remote-worktree";
  import { shortOid } from "../history";
  const { api } = apiModule;
  import {
    joinPath,
    rememberWorktreeParent,
    rememberedWorktreeParent,
    repoParentOf,
    sameDirectory,
    splitWorktreeDir,
    worktreeDirIssue,
    worktreeFolderName,
  } from "../worktree-path";
  import {
    bucketBranches,
    classifyBranchCleanupCandidates,
    filterBranches,
    filterLocalBranchesByStatus,
    groupIsOpen,
    isDefaultBranch,
    mainBranchNames,
    selectGoneCleanupNames,
    selectMergedCleanupNames,
    trackingMap,
    trackNameFor,
    type BranchCleanupCandidate,
    type LocalBranchStatusFilter,
  } from "../branches";
  import {
    BranchCleanupRunner,
    replaceBranchCleanupResult,
    retryBranchCleanupItem,
    summarizeBranchCleanup,
    type BranchCleanupResult,
  } from "../branch-cleanup";
  import { joinMenuGroups } from "../menu-helpers";
  import { recordRecentBranch } from "../recent-branches";
  import { normalizeError } from "../errors";
  import type {
    AppFailure,
    AutolinkRule,
    BranchRecord,
    BranchState,
    BranchTrack,
    CompareRef,
    HttpCredential,
    OpenedRepository,
    RecentRepo,
    RepoHead,
    StashPreview,
    StatusSnapshot,
    SwitchWithStashMode,
    SwitchWithStashResult,
    TagSortOrder,
    WorktreeCreateMode,
    WorktreeItem,
    WorktreePrunePreview,
  } from "../types";
  import ConfirmDialog, { type ConfirmNote, type ConfirmTarget } from "./ConfirmDialog.svelte";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest, isContextKey, pointFor } from "./ContextMenu.svelte";
  import BranchPicker from "./BranchPicker.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import TagManager from "./TagManager.svelte";

  type BranchTab = "local" | "remote" | "tags";

  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    onClose: () => void;
    onBusy: (name: string | null) => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onOpenHistory?: (query: string) => void;
    /** 把某个分支合并到当前分支：关闭本 modal，打开分支合并并预选来源。 */
    onMergeBranch?: (name: string) => void;
    /** 把当前分支合并到某个本地分支：打开分支合并并预选目标。 */
    onMergeInto?: (name: string) => void;
    /** 把当前分支变基到所点分支：所点分支是基底，当前分支会被改写。 */
    onRebaseBranch?: (name: string) => void;
    /** 与当前分支只读对比：关闭本 modal 并打开只读对比弹窗（关闭后可返回分支管理）。 */
    onCompare?: (target: CompareRef) => void;
    /** 打开意图：入口本身就是「新建分支」时，打开即展开表单并聚焦名称，不必再点一次。 */
    startCreating?: boolean;
    /** 和 startCreating 一起给出的起点（例如分支弹层里右键「从此分支新建」）；空串表示当前分支。 */
    startBase?: string;
    /**
     * 和 startBase 一起给出：起点不是分支名（例如标签的目标提交 oid）时的显示名，
     * 起点选择器显示「标签 v1.2.0」而不是一串哈希。
     */
    startBaseLabel?: string;
    /** 和 startCreating 一起给出的新分支名称（例如从分支搜索无结果直接新建时带入）。 */
    startName?: string;
    /** 和 startCreating 一起给出：表单打开时就选中「放到新工作区」（「新建工作区」入口）。 */
    startInWorktree?: boolean;
    /** 打开后直接对这个分支弹出删除确认（分支弹层右键「删除」）；列表读完才执行，只执行一次。 */
    startDelete?: { name: string; remote: boolean } | null;
    /** R6 从历史右键「在此提交新建标签…」进入时直接切到标签分页并锁定目标提交。 */
    initialTagTarget?: { oid: string; summary: string } | null;
    /** 写锁来自后台克隆：它不碰当前仓库，读取照常，写入仍被拦住。 */
    backgroundClone?: boolean;
    /** 设置里的分支分组。缺省开启，与持久化缺省一致。 */
    branchGroups?: boolean;
    /** 标签列表排序方式；缺省按时间倒序，透传给标签分页并与标签视图共享。 */
    sortOrder?: TagSortOrder;
    /** 切换标签列表排序方式；透传给标签分页以持久化保存。 */
    onSortOrder?: (order: TagSortOrder) => void;
    /** 写入或读取进行中时，打开其他工作区被拒绝的原因。 */
    blockedReason?: string | null;
    /** 仓库当前进行中的操作（none / merge / rebase / cherry-pick / revert / bisect 等）。 */
    operation?: string | null;
    /** 打开其他工作区成功后交给外壳切换当前仓库。 */
    onOpened?: (repo: OpenedRepository) => void;
    /**
     * 打开其他工作区之前的外壳关卡（例如当前仓库还有未保存的编辑草稿）。
     * 返回 false 表示用户取消：不读取、不切换，对话框留在原处。
     */
    beforeOpen?: (path: string) => Promise<boolean>;
    /** 删除附属工作区后，后端返回的最新「最近仓库」列表交给外壳。 */
    onRecent?: (recent: RecentRepo[]) => void;
    /** 关闭后焦点去处（命令面板打开时由外壳传入）。 */
    returnFocus?: HTMLElement | null;
    /** 从「合并分支」返回时恢复进入前的分区、搜索词、分组展开与滚动位置。 */
    initialView?: {
      tab: BranchTab;
      query: string;
      groupOverrides: Record<string, boolean>;
      scrollTop: number;
    } | null;
    nextId: () => number;
    /** 同步更新仓库代次（如只读预览或失败附带最新 generation）。 */
    onGeneration?: (generation: number) => void;
    /** R1：确认「暂存并切换」前的外壳关卡（例如检查未保存编辑器草稿）。返回 false 时不写入。 */
    beforeStashSwitch?: () => Promise<boolean>;
    /** R1：「暂存并切换」执行成功后的完整结果回调（含冲突状态与保留的储藏 OID）。 */
    onStashSwitchResult?: (result: SwitchWithStashResult) => void;
    /** R1：带回改动发生冲突时，直接打开冲突解决面板的入口。 */
    onOpenMerge?: () => void;
    /**
     * 删除远程分支遇到 HTTP(S) 认证失败：外壳弹出就地登录，带凭据重试同一次删除。
     * 返回 false 表示没有接手，按普通失败说明。
     */
    onAuthRequired?: (
      failure: AppFailure,
      action: string,
      retry: (credential: HttpCredential) => Promise<AppFailure | null>,
    ) => boolean;
    /** R5：提交说明自动链接规则（按仓库配置，透传给标签分页的 TagManager）。 */
    autolinkRules?: readonly AutolinkRule[];
  }

  let {
    opened,
    disabled,
    onClose,
    onBusy,
    onSnapshot,
    onFailure,
    onNotice,
    onOpenHistory,
    onMergeBranch,
    onMergeInto,
    onRebaseBranch,
    onCompare,
    startCreating = false,
    startBase = "",
    startBaseLabel = "",
    startName = "",
    startInWorktree = false,
    startDelete = null,
    initialTagTarget = null,
    backgroundClone = false,
    branchGroups = true,
    sortOrder,
    onSortOrder,
    blockedReason = null,
    operation = null,
    onOpened,
    beforeOpen,
    onRecent,
    returnFocus = null,
    initialView = null,
    nextId,
    onGeneration,
    beforeStashSwitch,
    onStashSwitchResult,
    onOpenMerge,
    onAuthRequired,
    autolinkRules = [],
  }: Props = $props();

  let branches = $state<BranchRecord[]>([]);
  let defaultBranch = $state<string | null>(null);
  let groupOverrides = $state<Record<string, boolean>>(untrack(() => (initialView ? { ...initialView.groupOverrides } : {})));
  let openingWorktree = $state(false);
  /**
   * 被其他工作区占用的分支所在目录的身份：是不是 `git worktree add` 建的附属工作区、目录还在不在。
   * 只有附属工作区能在这里删除；主工作区和已经不存在的目录给出原因，不发请求。
   */
  let worktreeHeads = $state<Record<string, RepoHead>>({});
  /** R6：工作区元数据（锁定状态、锁定原因、可清理标记）。 */
  let worktreeMeta = $state<Record<string, WorktreeItem>>({});
  /** R6：新建工作区的三种模式（新建分支 / 检出已有分支 / 游离提交）。 */
  let worktreeMode = $state<WorktreeCreateMode>("new-branch");
  /** R6：清理失效工作区记录（git worktree prune）的预览确认弹窗状态。 */
  let prunePrompt = $state<{ loading: boolean; preview: WorktreePrunePreview | null; error: string | null } | null>(null);
  /** R6：锁定工作区（git worktree lock）的输入弹窗状态。 */
  let lockPrompt = $state<{ path: string; branchName: string; reason: string; error: string | null } | null>(null);
  let lockReasonInput = $state<HTMLInputElement | null>(null);
  /** 删除工作区的确认：force 在 Git 报告有未提交改动后才置真，由用户再确认一次。 */
  let worktreePrompt = $state<{ branch: BranchRecord; path: string; force: boolean; error: string | null; preview?: LinkedWorktreeRemoval } | null>(null);
  let worktreePreviewRequest = 0;
  let worktreePreviewBusy = $state(false);
  /** 删除工作区后顺手删掉这个本地分支。默认不勾：分支和工作区是两件事。 */
  let alsoDeleteBranch = $state(false);
  /** 删除工作区后顺手从远程删掉同名分支（MR/PR 合并后的清理）。默认不勾：远程删除会影响别人。 */
  let alsoDeleteRemote = $state(false);
  let branchQuery = $state(untrack(() => initialView?.query ?? ""));
  /** 新建表单按需展开，展开时替换搜索和列表（R10：不和列表同时铺开）。 */
  let creating = $state(untrack(() => startCreating));
  let branchName = $state(untrack(() => (startCreating ? startName : "")));
  /** 新分支的起点：空串表示当前分支（或游离 HEAD 的当前提交）。 */
  let createBase = $state(untrack(() => (startCreating ? startBase : "")));
  /** 起点是标签等非分支引用时的显示项（值为目标提交 oid）；换了起点即不再显示。 */
  let createBaseExtra = $state<{ value: string; label: string } | null>(
    untrack(() => (startCreating && startBase && startBaseLabel ? { value: startBase, label: startBaseLabel } : null)),
  );
  let createCheckout = $state(true);
  /**
   * 新分支放进新的附属工作区（git worktree）：当前工作区不切换、不动未提交改动。
   * SSH 远端仓库同样可用：位置是远端主机上的完整路径，由远端组件创建（旧组件提示更新）。
   */
  let createInWorktree = $state(untrack(() => startCreating && startInWorktree));
  /** 新工作区的完整路径；用户没手改过时 = 父目录 + 随分支名生成的文件夹名。 */
  let worktreeDir = $state("");
  let worktreeDirTouched = $state(false);
  /** 用「选择目录」挑的父目录，绑定所属仓库；没挑过就用这个仓库上次用的目录，再没有就放在仓库旁边。 */
  let worktreeParentPick = $state<{ repo: string; path: string } | null>(null);
  let pickingWorktreeParent = $state(false);
  let worktreeDirInput = $state<HTMLInputElement | null>(null);
  /** SSH 远端仓库：本机文件夹选择器选不到远端目录，只能直接填写远端完整路径。 */
  let remoteRepo = $derived(isRemoteRepositoryKey(opened.summary.path));
  /** 路径拼装用的仓库位置：远端仓库键换成远端主机上的真实路径。 */
  let repoLocation = $derived(parseRemoteRepositoryKey(opened.summary.path)?.path ?? opened.summary.path);
  let siblingParent = $derived(repoParentOf(repoLocation));
  let worktreeParent = $derived(
    worktreeParentPick?.repo === opened.summary.path
      ? worktreeParentPick.path
      : (rememberedWorktreeParent(opened.summary.path) ?? siblingParent),
  );
  let worktreeTarget = $derived(splitWorktreeDir(worktreeDir));
  let worktreeIssue = $derived(worktreeDirIssue(worktreeDir, repoLocation));
  /** 位置已经不在仓库旁边（挑过目录、沿用上次的目录或手改过）：给出一键放回。 */
  let worktreeCustomized = $derived(
    worktreeDirTouched || !sameDirectory(worktreeParent, siblingParent),
  );
  let worktreeBlockReason = $derived(createInWorktree ? worktreeIssue : null);
  let renaming = $state<{ name: string; value: string } | null>(null);
  let menu = $state<ContextMenuRequest | null>(null);
  let nameInput = $state<HTMLInputElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let createToggle = $state<HTMLButtonElement | null>(null);
  let listBox = $state<HTMLDivElement | null>(null);
  let renameInput = $state<HTMLInputElement | null>(null);
  /** 写入在途：取消按钮禁用、Esc 不收起，结果未定时不能让界面看起来已经放弃。 */
  let writing = $state(false);
  /** 标签分区的写入在途：结果未定时同样不能切走或关闭。 */
  let tagWriting = $state(false);
  /** 确认区打开前的焦点和列表滚动位置，收起时原样还回去。 */
  let promptOrigin: { focus: HTMLElement | null; scrollTop: number } | null = null;
  let tab = $state<BranchTab>(untrack(() => (initialTagTarget ? "tags" : startCreating ? "local" : (initialView?.tab ?? "local"))));

  /** 跳转到合并分支前捕获当前浏览上下文，返回时原样恢复分区、搜索词与滚动位置。 */
  export function captureView() {
    return {
      tab,
      query: branchQuery,
      groupOverrides: { ...groupOverrides },
      scrollTop: listBox?.scrollTop ?? 0,
    };
  }
  let localBusy = $state(false);
  let errorText = $state<string | null>(null);
  /**
   * 最近一次失败的 code。删除本地分支后是否给出「强删」引导必须看它：
   * 只有 Git 明确回报 branch_unmerged 才说明是「未合入」，
   * 认证、网络、权限等失败不能把用户带向更危险的动作。
   */
  let lastFailureCode = $state<string | null>(null);
  let lastFailure = $state<AppFailure | null>(null);
  /**
   * 列表读取的结果：只有真正读完才写入，写锁期间跳过的那次不算。
   * ok 为假时不再自动重读（失败也会释放锁，否则会循环），由「重试」清空。
   * generation 过期不算失败：readBranches 内部跟上后重读一次，只有重读也失败才记 ok 为假。
   */
  let loaded = $state<{ key: string; ok: boolean } | null>(null);
  /** 本地同名远程分支：remote 是远程名，name 是去掉远程名的分支名，full 是 remote/name。 */
  type RemoteTwin = { remote: string; name: string; full: string };
  let confirmDelete = $state<
    | { kind: "local"; name: string; force: boolean; twin: RemoteTwin | null; branch: BranchRecord }
    | { kind: "remote"; remote: string; name: string; force: false; branch: BranchRecord }
    | null
  >(null);
  /** 删除本地分支时是否同时删除同名远程分支。默认不勾：远程删除会影响别人，要用户明确选择。 */
  let alsoRemote = $state(false);
  /** 判定「已合入主干」的主干分支（后端给出），用在标记和提示里。 */
  let mergeBases = $state<string[]>([]);
  /** 主干分支：本地默认分支及其远程对应分支，列表里用星标。 */
  let mainNames = $derived(mainBranchNames({ defaultBranch, mergeBases }));
  /** R3：本地分支相对上游的跟踪状态（ahead/behind/gone）；读取失败时降级为空且不阻塞列表。 */
  let tracking = $state.raw<Map<string, BranchTrack>>(new Map());
  let trackingFailed = $state(false);
  let trackingToken = 0;
  /** R3：本地分支页状态筛选。 */
  let statusFilter = $state<LocalBranchStatusFilter>("all");
  const LOCAL_STATUS_FILTERS: readonly { id: LocalBranchStatusFilter; label: string; title: string }[] = [
    { id: "all", label: "全部", title: "全部本地分支" },
    { id: "merged", label: "已合并", title: "已完整合入默认主干的本地分支" },
    { id: "gone", label: "上游已删除", title: "配置的上游远程分支已被删除的本地分支" },
    { id: "sync", label: "有待同步", title: "领先或落后于上游的本地分支" },
  ];
  /** R3：本地分支安全批量清理弹窗状态。 */
  interface BranchCleanupModalState {
    phase: "preview" | "running" | "report";
    candidates: BranchCleanupCandidate[];
    excluded: {
      current: BranchRecord[];
      main: BranchRecord[];
      worktree: BranchRecord[];
    };
    selected: string[];
    progress: { done: number; total: number; currentName: string | null };
    cancelling: boolean;
    results: BranchCleanupResult[];
    retryingName: string | null;
  }
  let cleanupModal = $state<BranchCleanupModalState | null>(null);
  let cleanupRunner: BranchCleanupRunner | null = null;
  let cleanupGeneration = 0;

  const TABS: { id: BranchTab; label: string; icon: "branch" | "cloud" | "tag" }[] = [
    { id: "local", label: "本地分支", icon: "branch" },
    { id: "remote", label: "远程分支", icon: "cloud" },
    { id: "tags", label: "标签", icon: "tag" },
  ];

  let blocked = $derived(disabled || localBusy);
  let readBlocked = $derived(localBusy || (disabled && !backgroundClone));
  let operationActive = $derived(Boolean(operation && operation !== "none"));
  let cleanupBusy = $derived(
    cleanupModal !== null && (cleanupModal.phase === "running" || cleanupModal.retryingName !== null),
  );
  let writeInFlight = $derived(writing || tagWriting || cleanupBusy);
  /** 确认区和重命名区替换搜索与列表，不用算高度，也不必滚动就能看全说明和按钮。 */
  let prompting = $derived(renaming !== null);
  /** 删除确认框的内容：一句话、受影响的分支、后果和按钮文字都按这次要删的东西生成。 */
  let deletePrompt = $derived.by(() => {
    const target = confirmDelete;
    if (!target) return null;
    if (target.kind === "remote") {
      const full = `${target.remote}/${target.name}`;
      return {
        title: "删除远程分支",
        message: `从远程 ${target.remote} 删除分支 ${target.name}？`,
        targets: [{ icon: "cloud", name: full, detail: "远程分支", tag: target.branch.merged ? "已合入主干" : undefined, tagTone: "ok" }] as ConfirmTarget[],
        notes: [
          ...(target.branch.merged ? [{ tone: "ok", text: mergedNote(true) } as ConfirmNote] : []),
          { tone: "warn", text: "远程上的这个分支会被移除，其他协作者也将看不到它。" },
          { tone: "info", text: "不会强行推送；本地分支不受影响。" },
        ] as ConfirmNote[],
        confirm: "从远程删除",
      };
    }
    const twin = alsoRemote ? target.twin : null;
    const local: ConfirmTarget = {
      icon: "branch",
      name: target.name,
      detail: target.branch.upstream ? `本地分支 · 跟踪 ${target.branch.upstream}` : "本地分支 · 仅存在于本地",
      tag: target.branch.merged ? "已合入主干" : undefined,
      tagTone: "ok",
    };
    const notes: ConfirmNote[] = [];
    if (target.force) notes.push({ tone: "warn", text: "它含有尚未合入当前分支的提交，删除后这些提交不能由这里自动恢复。" });
    else if (target.branch.merged) notes.push({ tone: "ok", text: `${mergedNote()}。` });
    else notes.push({ tone: "info", text: "如果它还有未合入当前分支的提交，会再请你确认一次。" });
    if (twin) notes.push({ tone: "warn", text: `远程分支 ${twin.full} 会从远程移除，其他协作者也将看不到它。` });
    return {
      title: target.force ? "删除未合入的分支" : twin ? "删除本地和远程分支" : "删除本地分支",
      message: target.force
        ? `分支 ${target.name} 还有未合入的提交，仍要删除吗？`
        : twin
          ? `删除本地分支 ${target.name}，并从远程删除 ${twin.full}？`
          : `删除本地分支 ${target.name}？`,
      targets: twin ? [local, { icon: "cloud", name: twin.full, detail: "远程分支" } as ConfirmTarget] : [local],
      notes,
      confirm: target.force ? "仍然删除" : twin ? "删除本地和远程" : "删除分支",
    };
  });
  let remoteCount = $derived(branches.reduce((count, branch) => count + Number(branch.remote), 0));
  let localCount = $derived(branches.length - remoteCount);
  let hasLinkedWorktrees = $derived(
    branches.some((branch) => Boolean(branch.worktree && !branch.current)) ||
      Object.values(worktreeMeta).some((item) => item.linked || item.prunable || item.missing) ||
      Object.values(worktreeHeads).some((head) => head.worktree || head.missing),
  );
  let listScope = $derived(tab === "remote" ? "remote" : "local");
  let localBranches = $derived(branches.filter((branch) => !branch.remote));
  let localFilterCounts = $derived({
    all: localBranches.length,
    merged: filterLocalBranchesByStatus(localBranches, tracking, "merged").length,
    gone: filterLocalBranchesByStatus(localBranches, tracking, "gone").length,
    sync: filterLocalBranchesByStatus(localBranches, tracking, "sync").length,
  });
  let visibleBranches = $derived.by(() => {
    const scoped =
      listScope === "local"
        ? filterLocalBranchesByStatus(branches, tracking, statusFilter)
        : branches.filter((branch) => branch.remote);
    return filterBranches(scoped, branchQuery);
  });
  let current = $derived(opened.snapshot.branch);
  /** 可以作为上游的远程跟踪分支：不含 origin/HEAD 这类符号引用。 */
  let upstreamCandidates = $derived(branches.filter((branch) => branch.remote && !branch.name.endsWith("/HEAD")));
  /** 从远程跟踪分支推出的远程名（取第一段）；新建上游时据此补全远程前缀。 */
  let upstreamRemotes = $derived([...new Set(upstreamCandidates.map((branch) => branch.name.split("/")[0]).filter(Boolean))]);
  /**
   * 上游选择器里输入远程上还没有的名字时，顶部给出「新建远程分支」：
   * 输入已带远程前缀（origin/xxx）就照用，否则补上当前上游所在的远程（没有时优先 origin）。
   */
  function newUpstreamOption(typed: string): { name: string; text: string; note: string } | null {
    if (upstreamRemotes.length === 0) return null;
    const name = typed.replace(/^\/+|\/+$/g, "");
    if (!name) return null;
    const prefixed = upstreamRemotes.some((remote) => name.startsWith(`${remote}/`) && name.length > remote.length + 1);
    const currentRemote = current.upstream?.split("/")[0];
    const remote = currentRemote && upstreamRemotes.includes(currentRemote)
      ? currentRemote
      : upstreamRemotes.includes("origin") ? "origin" : upstreamRemotes[0];
    const full = prefixed ? name : `${remote}/${name}`;
    return { name: full, text: `新建远程分支 ${full}`, note: `推送 ${current.name ?? "当前分支"} 到远程并设为上游` };
  }
  /** 当前分支能不能改上游：游离 HEAD 和还没有提交的分支都不行。 */
  let canChangeUpstream = $derived(Boolean(current.name) && !current.detached && !current.unborn);
  let listReady = $derived(loaded?.key === opened.summary.path && loaded.ok);
  let listFailed = $derived(loaded?.key === opened.summary.path && !loaded.ok);
  let cleanupDisabledReason = $derived(
    operationActive
      ? `当前仓库存在进行中的操作（${operation}），完成后才能清理分支`
      : blocked || writeInFlight
        ? (blockedReason ?? BUSY_REASON)
        : !listReady
          ? "正在读取分支列表"
          : undefined,
  );
  let grouping = $derived(branchGroups !== false && branchQuery.trim() === "" && (listScope !== "local" || statusFilter === "all"));
  let buckets = $derived(grouping ? bucketBranches(visibleBranches) : { top: visibleBranches, groups: [] });
  /** 换仓库或重新打开分组时回到「当前分支所在组展开」。 */
  let layoutKey = untrack(() => (initialView ? `${opened.summary.path}\0${branchGroups !== false}` : ""));
  let pendingScrollRestore = untrack(() => (initialView && initialView.scrollTop > 0 ? initialView.scrollTop : null));

  $effect(() => {
    const nextKey = `${opened.summary.path}\0${branchGroups !== false}`;
    if (nextKey === layoutKey) return;
    layoutKey = nextKey;
    groupOverrides = {};
  });

  $effect(() => {
    if (pendingScrollRestore === null || !listReady || !listBox) return;
    const top = pendingScrollRestore;
    pendingScrollRestore = null;
    void tick().then(() => {
      if (listBox) listBox.scrollTop = top;
    });
  });

  $effect(() => {
    if (loaded?.key === opened.summary.path || readBlocked) return;
    confirmDelete = null;
    worktreeHeads = {};
    worktreeMeta = {};
    tracking = new Map();
    trackingFailed = false;
    statusFilter = "all";
    cleanupRunner = null;
    cleanupModal = null;
    void loadBranches();
  });

  /** 列表读取只占本组件的读取状态；只有实际写入才占宿主写锁。 */
  async function run<T>(
    action: () => Promise<T>,
    reading = false,
    suppressFailure?: (failure: AppFailure) => boolean,
  ): Promise<T | undefined> {
    if (reading ? readBlocked : blocked) return undefined;
    const quiet = reading;
    localBusy = true;
    errorText = null;
    lastFailureCode = null;
    lastFailure = null;
    if (!quiet) onBusy("branch");
    try {
      return await action();
    } catch (error) {
      const failure = normalizeError(error);
      lastFailureCode = failure.code;
      lastFailure = failure;
      if (failure.generation !== undefined) onGeneration?.(failure.generation);
      // 用户主动取消的远程删除不算失败：结果在确认框关闭后用提示说明，不弹错误。
      if (failure.code === "cancelled" && abortingRemoval) return undefined;
      // 已被调用方接管为就地恢复流（如 local_changes → 暂存并切换、stale → 重新预览）的错误不再重复弹失败通知。
      if (suppressFailure?.(failure)) return undefined;
      errorText = failure.message;
      onFailure(failure);
      return undefined;
    } finally {
      localBusy = false;
      if (!quiet) onBusy(null);
    }
  }

  /** 被拦下的重复动作不能碰 writing：它属于正在途中的那次写入，复位会让取消重新可用。 */
  async function write<T>(
    action: () => Promise<T>,
    suppressFailure?: (failure: AppFailure) => boolean,
  ): Promise<T | undefined> {
    if (blocked) return undefined;
    writing = true;
    try {
      return await run(action, false, suppressFailure);
    } finally {
      writing = false;
    }
  }

  function rememberOrigin() {
    promptOrigin = {
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scrollTop: listBox?.scrollTop ?? 0,
    };
  }

  /** 列表显示回来后还原滚动，焦点回到触发按钮；它已不存在（行被删、被改名）时落在搜索框。 */
  async function restoreOrigin() {
    const origin = promptOrigin;
    promptOrigin = null;
    await tick();
    if (listBox && origin) listBox.scrollTop = origin.scrollTop;
    const target = origin?.focus;
    if (target?.isConnected && !target.matches(":disabled")) target.focus({ preventScroll: true });
    else searchInput?.focus();
  }

  function cancelPrompt() {
    if (writing) return;
    confirmDelete = null;
    renaming = null;
    void restoreOrigin();
  }

  function onPromptKey(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancelPrompt();
  }

  function applyBranches(result: BranchState, refreshTracking = true) {
    branches = result.branches;
    defaultBranch = result.defaultBranch ?? null;
    mergeBases = result.mergeBases ?? [];
    onSnapshot(result.snapshot);
    void readWorktreeHeads(result.branches);
    if (refreshTracking) void loadTracking(opened.summary.path, result.generation);
  }

  /** R3：读取各本地分支的上下游领先/落后与 gone 状态；stale 时按后端最新代次重试 1 次，失败不阻塞列表。 */
  async function readTracking(path: string, initialGeneration: number): Promise<BranchTrack[]> {
    try {
      const result = await api.branchTracking(path, initialGeneration, nextId());
      return result.branches;
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined) throw failure;
      if (opened.summary.path !== path) throw failure;
      const result = await api.branchTracking(path, failure.generation, nextId());
      return result.branches;
    }
  }

  async function loadTracking(path: string, initialGeneration?: number) {
    if (typeof api.branchTracking !== "function") {
      tracking = new Map();
      trackingFailed = false;
      return;
    }
    const token = ++trackingToken;
    const gen = initialGeneration ?? opened.generation;
    try {
      const tracks = await readTracking(path, gen);
      if (token !== trackingToken || opened.summary.path !== path) return;
      tracking = trackingMap(tracks);
      trackingFailed = false;
    } catch {
      if (token !== trackingToken || opened.summary.path !== path) return;
      tracking = new Map();
      trackingFailed = true;
    }
  }

  function openCleanup() {
    if (cleanupDisabledReason) return;
    menu = null;
    const classified = classifyBranchCleanupCandidates(localBranches, tracking, mainNames);
    cleanupRunner = null;
    cleanupGeneration = opened.generation;
    cleanupModal = {
      phase: "preview",
      candidates: classified.candidates,
      excluded: classified.excluded,
      selected: [],
      progress: { done: 0, total: 0, currentName: null },
      cancelling: false,
      results: [],
      retryingName: null,
    };
  }

  function closeCleanupModal() {
    if (cleanupBusy) return;
    cleanupRunner = null;
    cleanupModal = null;
  }

  function toggleCleanupCandidate(name: string, checked: boolean) {
    if (!cleanupModal || cleanupModal.phase !== "preview") return;
    const next = checked
      ? cleanupModal.selected.includes(name)
        ? cleanupModal.selected
        : [...cleanupModal.selected, name]
      : cleanupModal.selected.filter((item) => item !== name);
    cleanupModal = { ...cleanupModal, selected: next };
  }

  function applyCleanupPreset(kind: "merged" | "gone" | "clear") {
    if (!cleanupModal || cleanupModal.phase !== "preview") return;
    const selected =
      kind === "merged"
        ? selectMergedCleanupNames(cleanupModal.candidates)
        : kind === "gone"
          ? selectGoneCleanupNames(cleanupModal.candidates)
          : [];
    cleanupModal = { ...cleanupModal, selected };
  }

  async function startBranchCleanup() {
    const modal = cleanupModal;
    if (!modal || modal.phase !== "preview" || modal.selected.length === 0 || blocked || operationActive) return;
    const anchor = opened.summary.path;
    const names = [...modal.selected];
    let latestState: BranchState | null = null;
    cleanupGeneration = Math.max(opened.generation, cleanupGeneration);
    const runner = new BranchCleanupRunner({
      repoPath: anchor,
      names,
      generation: cleanupGeneration,
      nextRequestId: nextId,
      onState: (state) => {
        latestState = state;
        cleanupGeneration = Math.max(cleanupGeneration, state.generation);
        if (opened.summary.path === anchor) {
          onGeneration?.(state.generation);
          applyBranches(state, false);
        }
      },
    });
    cleanupRunner = runner;
    cleanupModal = {
      ...modal,
      phase: "running",
      cancelling: false,
      progress: { done: 0, total: runner.total, currentName: names[0] ?? null },
      results: [],
    };
    writing = true;
    localBusy = true;
    onBusy("branch");
    try {
      const outcome = await runner.run((done, total, currentName) => {
        if (opened.summary.path !== anchor || !cleanupModal) return;
        cleanupModal = {
          ...cleanupModal,
          progress: { done, total, currentName },
          results: [...runner.results],
        };
      });
      if (opened.summary.path !== anchor) return;
      cleanupGeneration = Math.max(cleanupGeneration, outcome.generation);
      onGeneration?.(cleanupGeneration);
      const finalState = outcome.lastState ?? latestState;
      if (finalState) {
        applyBranches(finalState, true);
      } else {
        void loadTracking(anchor, cleanupGeneration);
      }
      if (cleanupModal) {
        cleanupModal = {
          ...cleanupModal,
          phase: "report",
          cancelling: false,
          results: outcome.results,
          progress: { done: outcome.results.length, total: runner.total, currentName: null },
        };
      }
      const summary = summarizeBranchCleanup(outcome.results);
      if (summary.ok > 0 && summary.failed === 0 && summary.cancelled === 0) {
        onNotice(`已清理 ${summary.ok} 个本地分支。远程分支不受影响。`);
      } else if (summary.ok > 0) {
        onNotice(
          `已清理 ${summary.ok} 个本地分支，${summary.failed} 个失败${summary.cancelled > 0 ? `，${summary.cancelled} 个已取消` : ""}。`,
        );
      }
    } finally {
      writing = false;
      localBusy = false;
      onBusy(null);
    }
  }

  function cancelRunningCleanup() {
    if (!cleanupRunner || !cleanupModal || cleanupModal.phase !== "running") return;
    cleanupRunner.cancel();
    cleanupModal = { ...cleanupModal, cancelling: true };
  }

  async function retryCleanupItem(name: string) {
    const modal = cleanupModal;
    if (!modal || modal.phase !== "report" || modal.retryingName !== null || blocked || operationActive) return;
    const anchor = opened.summary.path;
    cleanupModal = { ...modal, retryingName: name };
    writing = true;
    localBusy = true;
    onBusy("branch");
    try {
      const outcome = await retryBranchCleanupItem({
        repoPath: anchor,
        name,
        generation: Math.max(opened.generation, cleanupGeneration),
        nextRequestId: nextId,
        onState: (state) => {
          cleanupGeneration = Math.max(cleanupGeneration, state.generation);
          if (opened.summary.path === anchor) {
            onGeneration?.(state.generation);
            applyBranches(state, true);
          }
        },
      });
      if (opened.summary.path !== anchor) return;
      cleanupGeneration = Math.max(cleanupGeneration, outcome.generation);
      if (outcome.generation > opened.generation) onGeneration?.(outcome.generation);
      if (cleanupModal) {
        cleanupModal = {
          ...cleanupModal,
          retryingName: null,
          results: replaceBranchCleanupResult(cleanupModal.results, outcome.result),
        };
      }
      if (outcome.result.status === "ok") {
        onNotice(`已重试并删除本地分支 ${name}。`);
      }
    } finally {
      if (cleanupModal && cleanupModal.retryingName === name) {
        cleanupModal = { ...cleanupModal, retryingName: null };
      }
      writing = false;
      localBusy = false;
      onBusy(null);
    }
  }

  /** 读一次占用分支的目录身份与锁定/可清理元数据；无分支绑定工作区时仍查工作区总览，避免漏掉游离/失效附属工作区。 */
  async function readWorktreeHeads(list: BranchRecord[]) {
    const paths = [...new Set(list.filter((branch) => branch.worktree && !branch.current).map((branch) => branch.worktree as string))];
    const anchor = opened.summary.path;
    if (paths.length === 0) {
      worktreeHeads = {};
    } else {
      try {
        const heads = isRemoteRepositoryKey(anchor) ? await api.linkedWorktreeHeads(anchor, paths) : await api.repoHeads(paths);
        if (opened.summary.path !== anchor) return;
        worktreeHeads = Object.fromEntries(heads.map((head) => [head.path, head]));
      } catch {
        worktreeHeads = {};
      }
    }
    if (isRemoteRepositoryKey(anchor)) {
      if (typeof api.linkedWorktreeOverview === "function") {
        try {
          const overview = await api.linkedWorktreeOverview(anchor);
          if (opened.summary.path !== anchor) return;
          worktreeMeta = Object.fromEntries(
            (overview?.items ?? []).map((item) => [parseRemoteRepositoryKey(item.path)?.path ?? item.path, item]),
          );
        } catch {
          // 读取远端工作区总览失败不阻断列表展示
        }
      } else {
        worktreeMeta = {};
      }
    } else if (typeof api.worktreeOverview === "function") {
      try {
        const overview = await api.worktreeOverview([anchor, ...paths], nextId());
        if (opened.summary.path !== anchor) return;
        worktreeMeta = Object.fromEntries((overview?.items ?? []).map((item) => [item.path, item]));
      } catch {
        // 读取总览失败不阻断列表展示
      }
    } else {
      worktreeMeta = {};
    }
  }

  /** 这个工作区为什么不能在这里删除；能删时返回 undefined。 */
  function worktreeRemoveReason(path: string): string | undefined {
    const meta = worktreeMeta[path];
    if (meta?.locked) {
      return `工作区已锁定${meta.lockReason ? `（${meta.lockReason}）` : ""}，请先解锁后再删除`;
    }
    const head = worktreeHeads[path];
    if (head?.missing || meta?.prunable) {
      return "目录已经不存在，请点击「清理失效工作区」预览并移除记录";
    }
    if (head && !head.worktree) return "这是主工作区，不能删除；只能删除附属工作区";
    return undefined;
  }

  async function openPruneWorktrees() {
    if (blocked) return;
    menu = null;
    const anchor = opened.summary.path;
    prunePrompt = { loading: true, preview: null, error: null };
    try {
      const preview = await withFreshGeneration(opened, (generation) =>
        api.worktreePrunePreview(anchor, generation, nextId()),
      );
      if (opened.summary.path !== anchor) return;
      prunePrompt = { loading: false, preview, error: null };
    } catch (error) {
      if (opened.summary.path !== anchor) return;
      prunePrompt = { loading: false, preview: null, error: normalizeError(error).message };
    }
  }

  async function confirmPruneWorktrees() {
    const prompt = prunePrompt;
    if (!prompt?.preview || prompt.preview.entries.length === 0 || blocked) return;
    const anchor = opened.summary.path;
    const result = await write(
      () => api.worktreePrune(anchor, prompt.preview!.generation, nextId()),
      (failure) => failure.code === "stale",
    );
    if (opened.summary.path !== anchor) return;
    if (!result) {
      if (lastFailureCode === "stale") {
        const nextGen = lastFailure?.generation;
        if (nextGen !== undefined) onGeneration?.(nextGen);
        prunePrompt = { loading: true, preview: prompt.preview, error: null };
        try {
          const refreshed = await withFreshGeneration(
            nextGen !== undefined && nextGen > opened.generation ? { ...opened, generation: nextGen } : opened,
            (generation) => api.worktreePrunePreview(anchor, generation, nextId()),
          );
          if (opened.summary.path !== anchor) return;
          prunePrompt = {
            loading: false,
            preview: refreshed,
            error: "仓库状态刚刚变化，已重新核对失效工作区，请确认后再清理。",
          };
        } catch (error) {
          if (opened.summary.path !== anchor) return;
          prunePrompt = { loading: false, preview: null, error: normalizeError(error).message };
        }
        return;
      }
      if (prunePrompt) prunePrompt = { ...prunePrompt, error: errorText ?? "清理失效工作区失败" };
      return;
    }
    prunePrompt = null;
    onNotice(result.note || `已清理 ${result.pruned.length} 条失效工作区记录。`);
    await loadBranches();
  }

  async function openLockWorktree(branch: BranchRecord) {
    const path = branch.worktree;
    if (!path || blocked) return;
    menu = null;
    lockPrompt = { path, branchName: branch.name, reason: "", error: null };
    await tick();
    lockReasonInput?.focus();
  }

  async function confirmLockWorktree() {
    const prompt = lockPrompt;
    if (!prompt || blocked) return;
    const anchor = opened.summary.path;
    const reason = prompt.reason.trim() || null;
    const result = await write(() =>
      api.lockWorktree(anchor, prompt.path, reason, opened.generation, nextId()),
    );
    if (opened.summary.path !== anchor) return;
    if (!result) {
      if (lockPrompt) lockPrompt = { ...lockPrompt, error: errorText ?? "锁定工作区失败" };
      return;
    }
    const existing = worktreeMeta[prompt.path];
    worktreeMeta = {
      ...worktreeMeta,
      [prompt.path]: {
        ...(existing ?? {
          path: prompt.path,
          mainPath: anchor,
          branch: prompt.branchName,
          detached: null,
          missing: false,
          linked: true,
          recent: false,
          dirty: null,
          changed: null,
          staged: null,
          unstaged: null,
          untracked: null,
          conflicted: null,
          upstream: null,
          ahead: null,
          behind: null,
          liveRemoteChecked: false,
          remoteCheckedAtMs: null,
          remoteCheckStale: false,
          status: "unknown",
          note: "",
          checkedAtMs: null,
        }),
        locked: true,
        lockReason: result.reason ?? reason,
      },
    };
    lockPrompt = null;
    onNotice(result.note || `已锁定工作区 ${worktreeName(prompt.path)}。`);
  }

  async function unlockWorktree(branch: BranchRecord) {
    const path = branch.worktree;
    if (!path || blocked) return;
    menu = null;
    const anchor = opened.summary.path;
    const result = await write(() =>
      api.unlockWorktree(anchor, path, opened.generation, nextId()),
    );
    if (opened.summary.path !== anchor) return;
    if (!result) return;
    const existing = worktreeMeta[path];
    if (existing) {
      worktreeMeta = { ...worktreeMeta, [path]: { ...existing, locked: false, lockReason: null } };
    }
    onNotice(result.note || `已解锁工作区 ${worktreeName(path)}。`);
  }

  function worktreeName(path: string): string {
    const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts[parts.length - 1] || path;
  }

  function isDefault(branch: BranchRecord): boolean {
    return isDefaultBranch(branch, defaultBranch);
  }

  /** 已合入主干的说明：标记的提示与删除确认里共用。 */
  function mergedNote(remote = false): string {
    // 远程分支只看远程主干（服务器上合并后本地主干可能还没拉取）；本地分支要两边都包含。
    const bases = remote ? [mergeBases.find((base) => base.includes("/")) ?? mergeBases[0]].filter(Boolean) : mergeBases;
    return bases.length > 0 ? `已完整包含在 ${bases.join(" 和 ")} 中，删除不会丢失提交` : "已完整包含在主干中，删除不会丢失提交";
  }

  /**
   * 与本地分支同名的远程分支：优先它跟踪的上游（名称相同时），否则 origin/同名。
   * 名称不同的上游不算——删除本地时顺手删掉一个别名的远程分支太容易出意外。
   */
  function remoteTwin(branch: BranchRecord): RemoteTwin | null {
    if (branch.remote) return null;
    const exists = (full: string) => branches.some((item) => item.remote && item.name === full);
    const candidates: string[] = [];
    if (branch.upstream) candidates.push(branch.upstream);
    candidates.push(`origin/${branch.name}`);
    for (const full of candidates) {
      const slash = full.indexOf("/");
      if (slash <= 0 || full.slice(slash + 1) !== branch.name || !exists(full)) continue;
      return { remote: full.slice(0, slash), name: full.slice(slash + 1), full };
    }
    return null;
  }

  /** 别的工作区正在用这个分支。这时只打开那个工作区，不在当前工作区检出。 */
  function elsewhereReason(branch: BranchRecord): string | undefined {
    return branch.worktree && !branch.current ? `正被其他工作区使用：${branch.worktree}` : undefined;
  }

  function rowLabel(branch: BranchRecord): string {
    const base = branch.current
      ? `当前分支 ${branch.name}`
      : elsewhereReason(branch)
        ? `${branch.name}，已在其他工作区检出`
        : `切换到 ${branch.name}`;
    return isDefault(branch) ? `${base}，默认分支` : base;
  }

  function groupKey(prefix: string): string {
    return `${listScope}:${prefix}`;
  }

  function groupOpen(prefix: string, members: BranchRecord[]): boolean {
    return groupIsOpen(members, current.name, groupOverrides, groupKey(prefix));
  }

  function toggleGroup(prefix: string, members: BranchRecord[]) {
    const open = groupOpen(prefix, members);
    groupOverrides = { ...groupOverrides, [groupKey(prefix)]: !open };
  }

  /** 过期时用后端给的 generation 重读一次；成功后由 onSnapshot 让外壳跟上，再过期就按失败处理。 */
  async function readBranches(path: string, request = api.branchState): Promise<BranchState> {
    try {
      return await request(path, opened.generation, nextId());
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined) throw failure;
      if (opened.summary.path !== path) throw failure;
      return request(path, failure.generation, nextId());
    }
  }

  async function loadBranches() {
    const path = opened.summary.path;
    void loadTracking(path, opened.generation);
    const result = await run(async () => {
      try {
        const state = await readBranches(path);
        loaded = { key: path, ok: true };
        return state;
      } catch (error) {
        loaded = { key: path, ok: false };
        throw error;
      }
    }, true);
    if (!result || opened.summary.path !== path) return;
    applyBranches(result, false);
  }

  /**
   * 刷新：列表留在原处，只在按钮上转圈；读完替换成新列表（含「已合入主干」标记）。
   * 远程分支页先从远程获取并清理已删除的分支，否则远程上删掉的分支会一直留在列表里。
   */
  let refreshing = $state(false);
  async function refresh() {
    if (refreshing || readBlocked) return;
    refreshing = true;
    try {
      if (tab !== "remote" || blocked) {
        await loadBranches();
        return;
      }
      const path = opened.summary.path;
      const result = await write(() => readBranches(path, api.fetchBranches));
      if (opened.summary.path !== path) return;
      if (result) {
        applyBranches(result);
        return;
      }
      // fetch --all 可能只更新了部分远程，重读本地引用，同时保留获取失败的原因。
      const fetchError = errorText;
      await loadBranches();
      if (opened.summary.path === path && !errorText) errorText = fetchError;
    } finally {
      refreshing = false;
    }
  }

  /** 重试会把按钮换成加载态：先把焦点放到常驻的搜索框，否则焦点掉到 body，Esc 就到不了 Modal。 */
  function retryLoad() {
    searchInput?.focus();
    loaded = null;
  }

  /** 起点的实际值：选了分支就用分支名；默认用当前分支，游离 HEAD 时用当前提交。 */
  function startPoint(): string {
    return createBase || current.name || current.headOid || "HEAD";
  }

  /** 提示里的起点名：标签等非分支起点显示「标签 vX」而不是哈希。 */
  function startLabel(start: string): string {
    return createBaseExtra && createBaseExtra.value === start ? createBaseExtra.label : start;
  }

  /** 没手改过位置时：父目录 + <仓库名>-<分支或起点名>，随输入和所选父目录实时更新。 */
  let worktreeFolderSeed = $derived(
    worktreeMode === "new-branch"
      ? branchName
      : worktreeMode === "existing-branch"
        ? createBase
        : createBaseExtra && createBaseExtra.value === createBase
          ? createBaseExtra.label.replace(/^标签\s*/, "")
          : (createBase || "detached"),
  );
  $effect(() => {
    const next = joinPath(worktreeParent, worktreeFolderName(repoLocation, worktreeFolderSeed));
    if (!worktreeDirTouched) worktreeDir = next;
  });
  let existingBranchOccupied = $derived.by(() => {
    if (!createInWorktree || worktreeMode !== "existing-branch" || !createBase) return null;
    const matched = branches.find((item) => !item.remote && item.name === createBase);
    if (!matched) return null;
    if (matched.current) return `分支 ${matched.name} 正在当前工作区中检出，无法重复检出`;
    if (matched.worktree) return `分支 ${matched.name} 已被其他工作区占用：${matched.worktree}`;
    return null;
  });

  /**
   * 选择新工作区的父目录：新文件夹建在所选目录里面，所以选的是「放在哪」而不是工作区本身。
   * 手改过文件夹名时保留那个名字，只换父目录；否则名字继续跟随分支名。
   */
  async function chooseWorktreeParent() {
    if (pickingWorktreeParent || writing || remoteRepo) return;
    const repo = opened.summary.path;
    const target = splitWorktreeDir(worktreeDir);
    pickingWorktreeParent = true;
    let picked: string | null = null;
    try {
      picked = await pickDirectory("选择新工作区所在的目录", target?.parent ?? worktreeParent);
    } catch (error) {
      errorText = `没有打开文件夹选择器：${normalizeError(error).message}`;
    } finally {
      pickingWorktreeParent = false;
    }
    if (!picked || opened.summary.path !== repo || !creating || !createInWorktree) return;
    if (worktreeDirTouched) {
      worktreeDir = joinPath(picked, target?.directory || worktreeFolderName(repoLocation, branchName));
    } else {
      worktreeParentPick = { repo, path: picked };
    }
    await tick();
    worktreeDirInput?.focus();
  }

  /** 放回仓库旁边，文件夹名重新跟随分支名。 */
  function resetWorktreeDir() {
    worktreeParentPick = { repo: opened.summary.path, path: siblingParent };
    worktreeDirTouched = false;
    worktreeDir = joinPath(siblingParent, worktreeFolderName(repoLocation, branchName));
    worktreeDirInput?.focus();
  }

  async function createBranchInWorktree() {
    const currentRepo = opened;
    const mode = worktreeMode;
    const name = branchName.trim();
    if (mode === "new-branch" && !name) return;
    if (mode === "existing-branch" && !createBase) {
      errorText = "请先选择一个要检出的已有本地分支。";
      return;
    }
    if (existingBranchOccupied) {
      errorText = existingBranchOccupied;
      return;
    }
    const target = splitWorktreeDir(worktreeDir);
    const issue = worktreeDirIssue(worktreeDir, parseRemoteRepositoryKey(currentRepo.summary.path)?.path ?? currentRepo.summary.path);
    if (issue || !target) {
      errorText = `${issue ?? "工作区位置无效"}。未创建工作区。`;
      worktreeDirInput?.focus();
      return;
    }
    const start = mode === "existing-branch" ? createBase : startPoint();
    const shown = startLabel(start);
    nameInput?.focus();
    const created = await write(() =>
      mode === "new-branch"
        ? api.createWorktree(currentRepo.summary.path, name, start, target.parent, target.directory, currentRepo.generation, nextId())
        : api.createWorktree(currentRepo.summary.path, null, start, target.parent, target.directory, currentRepo.generation, nextId(), mode),
    );
    if (opened.summary.path !== currentRepo.summary.path) return;
    if (!created) return;
    rememberWorktreeParent(currentRepo.summary.path, target.parent);
    resetCreate();
    onNotice(
      mode === "new-branch"
        ? `已从 ${shown} 创建分支 ${name}，并放进新工作区 ${created.path}。当前工作区没有切换。`
        : mode === "existing-branch"
          ? `已将已有分支 ${start} 检出到新工作区 ${created.path}。当前工作区没有切换。`
          : `已以游离 HEAD（${shown}）创建新工作区 ${created.path}。当前工作区没有切换。`,
    );
    // 原仓库多了一个工作区/分支：先重读列表（打开新工作区失败时对话框仍显示最新状态），再打开新工作区。
    await loadBranches();
    if (opened.summary.path !== currentRepo.summary.path) return;
    await openWorktree(created.path);
  }

  async function createNamedBranch() {
    if (createInWorktree) {
      await createBranchInWorktree();
      return;
    }
    const currentRepo = opened;
    const name = branchName.trim();
    if (!name) return;
    const start = startPoint();
    const shown = startLabel(start);
    const checkout = createCheckout;
    // 提交按钮在途时会被禁用，先把焦点放回一直可用的名称框。
    nameInput?.focus();
    const result = await write(() =>
      api.createBranchFrom(currentRepo.summary.path, name, start, checkout, currentRepo.generation, nextId()),
    );
    if (opened.summary.path !== currentRepo.summary.path) return;
    // 失败时表单和焦点都留着，让用户直接改名重试；若分支已创建但切换失败，同步刷新列表以显示新分支。
    if (!result) {
      if (checkout && (lastFailureCode === "local_changes" || lastFailureCode === "switch_failed" || lastFailure?.message.includes("已创建"))) {
        const savedError = errorText;
        await loadBranches();
        if (opened.summary.path === currentRepo.summary.path && savedError) errorText = savedError;
      }
      return;
    }
    applyBranches(result);
    void closeCreate();
    if (checkout) {
      onNotice(`已从 ${shown} 创建并切换到 ${name}。`);
      onClose();
    } else {
      onNotice(`已从 ${shown} 创建分支 ${name}，当前分支没有切换。`);
    }
  }

  /** 新分支总是本地分支：在远程分区点新建也落到本地分区，高亮和内容一致。 */
  async function openCreate(base = "", baseLabel = "", inWorktree = false) {
    tab = "local";
    creating = true;
    createBase = base;
    createBaseExtra = base && baseLabel ? { value: base, label: baseLabel } : null;
    // SSH 远端仓库同样支持新建工作区（位置填远端主机上的路径）：「新建工作区」入口不能退化成只建分支。
    if (inWorktree) {
      createInWorktree = true;
      worktreeMode = "new-branch";
    }
    await tick();
    nameInput?.focus();
  }

  function resetCreate() {
    creating = false;
    branchName = "";
    createBase = "";
    createBaseExtra = null;
    createInWorktree = false;
    worktreeMode = "new-branch";
    worktreeDirTouched = false;
    worktreeParentPick = null;
  }

  /** 创建或取消后收起并清空；表单节点随之消失，焦点交还给「新建分支」按钮。 */
  async function closeCreate() {
    resetCreate();
    await tick();
    createToggle?.focus();
  }

  function createFrom(branch: BranchRecord) {
    menu = null;
    // 起点下拉不列当前分支本身，它由空值代表。
    void openCreate(branch.current ? "" : branch.name);
  }

  async function askRename(branch: BranchRecord) {
    rememberOrigin();
    renaming = { name: branch.name, value: branch.name };
    await tick();
    renameInput?.focus();
    renameInput?.select();
  }

  async function confirmRename() {
    const target = renaming;
    const currentRepo = opened;
    if (!target || blocked) return;
    const next = target.value.trim();
    if (!next || next === target.name) {
      cancelPrompt();
      return;
    }
    const result = await write(() =>
      api.renameBranch(currentRepo.summary.path, target.name, next, currentRepo.generation, nextId()),
    );
    if (!result || opened.summary.path !== currentRepo.summary.path) return;
    renaming = null;
    void restoreOrigin();
    applyBranches(result);
    onNotice(`已把分支 ${target.name} 重命名为 ${next}。远程上的同名分支不受影响。`);
  }

  async function copyName(name: string) {
    try {
      await navigator.clipboard.writeText(name);
      onNotice(`已复制分支名 ${name}`);
    } catch {
      onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制分支名。" });
    }
  }

  function compareReason(branch: BranchRecord): string | undefined {
    if (current.unborn || !current.headOid) {
      return "当前仓库还没有提交（无 HEAD），暂时无法对比";
    }
    if (!branch.targetOid) {
      return "缺少该分支的目标提交号，无法对比";
    }
    return undefined;
  }

  /** 分支行的操作菜单：右键、菜单键或行尾的「⋯」都打开这一份；与分支弹层统一分组，当前分支隐藏自指无意义项。 */
  function branchMenu(branch: BranchRecord, point: { x: number; y: number }) {
    if (elsewhereReason(branch)) {
      worktreeMenu(branch, point);
      return;
    }
    const busy = blocked || openingWorktree ? (blockedReason ?? BUSY_REASON) : undefined;
    const elsewhere = elsewhereReason(branch);

    const navigationGroup: ContextMenuEntry[] = [];
    if (!branch.current) {
      navigationGroup.push({
        id: "switch",
        label: branch.remote ? "检出为本地分支并切换" : "切换到此分支",
        icon: "check-circle",
        disabledReason: elsewhere ?? busy,
        run: () => void switchTo(branch.name),
      });
    }

    const branchGroup: ContextMenuEntry[] = [
      {
        id: "create",
        label: "从此分支新建分支…",
        icon: "plus",
        disabledReason: busy,
        run: () => createFrom(branch),
      },
    ];
    if (onCompare && !branch.current) {
      branchGroup.push({
        id: "compare",
        label: "与当前分支对比…",
        icon: "git-compare",
        disabledReason: (writeInFlight || openingWorktree ? BUSY_REASON : undefined) ?? compareReason(branch),
        run: () => {
          if (writeInFlight || openingWorktree || !branch.targetOid) return;
          onCompare({
            kind: branch.remote ? "remote" : "local",
            name: branch.name,
            oid: branch.targetOid,
          });
        },
      });
    }

    const mergeGroup: ContextMenuEntry[] = [];
    if (!branch.current) {
      if (onMergeBranch) {
        mergeGroup.push({
          id: "merge",
          label: `合并到当前分支（${current.name ?? "HEAD"}）…`,
          icon: "merge",
          disabledReason: busy,
          run: () => onMergeBranch?.(branch.name),
        });
      }
      if (onMergeInto && !branch.remote && current.name) {
        mergeGroup.push({
          id: "merge-into",
          label: `把 ${current.name} 合并到此分支…`,
          icon: "merge",
          disabledReason: elsewhere ?? busy,
          run: () => onMergeInto?.(branch.name),
        });
      }
      if (onRebaseBranch && current.name) {
        mergeGroup.push({
          id: "rebase",
          label: "把当前分支变基到此分支…",
          icon: "branch",
          disabledReason: elsewhere ?? busy,
          run: () => onRebaseBranch?.(branch.name),
        });
      }
    }

    const editGroup: ContextMenuEntry[] = [];
    if (branch.remote && canChangeUpstream && !branch.name.endsWith("/HEAD")) {
      editGroup.push({
        id: "set-upstream",
        label: `设为 ${current.name} 的上游`,
        icon: "link",
        disabledReason: current.upstream === branch.name ? "它已经是当前分支的上游" : busy,
        run: () => void changeUpstream(branch.name),
      });
    }
    if (!branch.remote) {
      editGroup.push({
        id: "rename",
        label: "重命名…",
        icon: "pencil",
        disabledReason: elsewhere ?? busy,
        run: () => void askRename(branch),
      });
    }
    editGroup.push({ id: "copy", label: "复制分支名", icon: "copy", run: () => void copyName(branch.name) });

    const dangerGroup: ContextMenuEntry[] = [];
    if (!branch.current) {
      dangerGroup.push({
        id: "delete",
        label: branch.remote ? "从远程删除…" : "删除分支…",
        icon: "trash",
        danger: true,
        disabledReason: elsewhere ?? busy,
        run: () => requestDelete(branch),
      });
    }

    const entries = joinMenuGroups(navigationGroup, branchGroup, mergeGroup, editGroup, dangerGroup);
    menu = { x: point.x, y: point.y, entries, label: `${branch.name} 的操作` };
  }

  /**
   * 被其他工作区占用的分支：切换、合并进它、重命名、删除都要先把它从那个工作区里放出来，
   * 这里不再逐条列出灰掉的同一个原因，而是直接给能做的事——打开那个工作区，或删除它。
   * 以它为基底的动作（新建分支、合并到当前分支、把当前分支变基到它上面）不碰它，照常可用。
   */
  function worktreeMenu(branch: BranchRecord, point: { x: number; y: number }) {
    const busy = blocked || openingWorktree ? (blockedReason ?? BUSY_REASON) : undefined;
    const path = branch.worktree ?? "";

    const navigationGroup: ContextMenuEntry[] = [
      { heading: `已在工作区 ${worktreeName(path)} 中检出` },
      { id: "open-worktree", label: "打开此工作区", icon: "folder-open", disabledReason: busy, run: () => void openWorktree(path) },
    ];

    const branchGroup: ContextMenuEntry[] = [
      { id: "create", label: "从此分支新建分支…", icon: "plus", disabledReason: busy, run: () => createFrom(branch) },
    ];
    if (onCompare && !branch.current) {
      branchGroup.push({
        id: "compare",
        label: "与当前分支对比…",
        icon: "git-compare",
        disabledReason: (writeInFlight || openingWorktree ? BUSY_REASON : undefined) ?? compareReason(branch),
        run: () => {
          if (writeInFlight || openingWorktree || !branch.targetOid) return;
          onCompare({
            kind: branch.remote ? "remote" : "local",
            name: branch.name,
            oid: branch.targetOid,
          });
        },
      });
    }

    const mergeGroup: ContextMenuEntry[] = [];
    if (onMergeBranch) {
      mergeGroup.push({
        id: "merge",
        label: `合并到当前分支（${current.name ?? "HEAD"}）…`,
        icon: "merge",
        disabledReason: busy,
        run: () => onMergeBranch?.(branch.name),
      });
    }
    if (onRebaseBranch && current.name) {
      mergeGroup.push({
        id: "rebase",
        label: "把当前分支变基到此分支…",
        icon: "branch",
        disabledReason: busy,
        run: () => onRebaseBranch?.(branch.name),
      });
    }

    const copyGroup: ContextMenuEntry[] = [
      { id: "copy", label: "复制分支名", icon: "copy", run: () => void copyName(branch.name) },
      { id: "copy-worktree", label: "复制工作区路径", icon: "copy", run: () => void copyText(path, "工作区路径") },
    ];

    const head = worktreeHeads[path];
    const meta = worktreeMeta[path];
    const isMissing = Boolean(head?.missing || meta?.prunable);
    const isLinked = head ? head.worktree : true;
    const isLocked = Boolean(meta?.locked);
    const worktreeManageGroup: ContextMenuEntry[] = [
      ...(isLinked && !isMissing
        ? [
            isLocked
              ? {
                  id: "unlock-worktree",
                  label: "解锁工作区",
                  icon: "check-circle" as const,
                  disabledReason: busy,
                  run: () => void unlockWorktree(branch),
                }
              : {
                  id: "lock-worktree",
                  label: "锁定工作区…",
                  icon: "alert" as const,
                  disabledReason: busy,
                  run: () => void openLockWorktree(branch),
                },
          ]
        : []),
      ...(isMissing
        ? [
            {
              id: "prune-worktree",
              label: "清理失效工作区记录…",
              icon: "eraser" as const,
              disabledReason: busy,
              run: () => void openPruneWorktrees(),
            },
          ]
        : []),
    ];
    const worktreeDangerGroup: ContextMenuEntry[] = [
      {
        id: "remove-worktree",
        label: "删除工作区…",
        icon: "trash",
        danger: true,
        disabledReason: worktreeRemoveReason(path) ?? busy,
        run: () => requestDelete(branch),
      },
    ];

    const entries = joinMenuGroups(navigationGroup, branchGroup, mergeGroup, copyGroup, worktreeManageGroup, worktreeDangerGroup);
    menu = { x: point.x, y: point.y, entries, label: `${branch.name} 的操作` };
  }

  async function copyText(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      onNotice(`已复制${what}`);
    } catch {
      onFailure({ code: "clipboard", message: `无法写入剪贴板，请手动复制${what}。` });
    }
  }

  function askRemoveWorktree(branch: BranchRecord) {
    const path = branch.worktree;
    if (!path || worktreeRemoveReason(path) || blocked) return;
    menu = null;
    alsoDeleteBranch = false;
    alsoDeleteRemote = false;
    rememberOrigin();
    worktreePrompt = { branch, path, force: false, error: null };
    const anchor = opened.summary.path;
    if (!isRemoteRepositoryKey(anchor)) return;
    const request = ++worktreePreviewRequest;
    worktreePreviewBusy = true;
    void api.previewLinkedWorktreeRemoval(anchor, path, opened.generation).then((preview) => {
      if (request === worktreePreviewRequest && opened.summary.path === anchor && worktreePrompt?.path === path) {
        worktreePrompt = preview.branch === branch.name
          ? { ...worktreePrompt, preview }
          : { ...worktreePrompt, error: "工作区已切换分支，请关闭确认框并刷新分支列表。" };
      }
    }).catch((failure) => {
      if (request === worktreePreviewRequest && opened.summary.path === anchor && worktreePrompt?.path === path) {
        worktreePrompt = { ...worktreePrompt, error: normalizeError(failure).message };
      }
    }).finally(() => {
      if (request === worktreePreviewRequest) worktreePreviewBusy = false;
    });
  }

  function cancelWorktreePrompt() {
    if (writing) return;
    worktreePreviewRequest += 1;
    worktreePreviewBusy = false;
    worktreePrompt = null;
    void restoreOrigin();
  }

  let startDeleteDone = false;
  $effect(() => {
    if (startDeleteDone || !startDelete || !listReady || blocked) return;
    const wanted = startDelete;
    // 列表在读取结束后才写入：没找到就等下一次列表更新，不提前作废意图。
    const target = branches.find((item) => item.name === wanted.name && item.remote === wanted.remote);
    if (!target) return;
    startDeleteDone = true;
    tab = target.remote ? "remote" : "local";
    untrack(() => requestDelete(target));
  });

  /** 图标、右键和更多菜单共用删除入口，按当前列表的占用状态选择确认框。 */
  function requestDelete(branch: BranchRecord) {
    const target = branches.find((item) => item.name === branch.name && item.remote === branch.remote);
    if (!target || target.current || blocked) return;
    menu = null;
    if (elsewhereReason(target)) askRemoveWorktree(target);
    else askDelete(target);
  }

  /** 删除工作区及失败的 Git 写入都可能推进代次，后续删分支统一跟上再试一次。 */
  async function deleteLocalBranch(repo: OpenedRepository, name: string, force: boolean): Promise<BranchState> {
    return withFreshGeneration(repo, (generation) => api.deleteBranch(repo.summary.path, name, force, generation, nextId()));
  }

  async function withFreshGeneration<T>(repo: OpenedRepository, ask: (generation: number) => Promise<T>): Promise<T> {
    try {
      return await ask(repo.generation);
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined) throw failure;
      return ask(failure.generation);
    }
  }

  /** 删工作区由主仓库执行 git worktree remove；有未提交改动时 Git 拒绝，再确认一次才带 --force。 */
  async function confirmRemoveWorktree() {
    const prompt = worktreePrompt;
    const currentRepo = opened;
    const remote = isRemoteRepositoryKey(currentRepo.summary.path);
    if (!prompt || blocked || (remote && !prompt.preview)) return;
    const dropBranch = alsoDeleteBranch && !prompt.branch.remote;
    const twin = alsoDeleteRemote ? remoteTwin(prompt.branch) : null;
    let remoteNote: string | null = null;
    let branchNote: string | null = null;
    let branchUnmerged = false;
    let deletedBranchState: BranchState | null = null;
    let failure: AppFailure | null = null;
    writing = true;
    localBusy = true;
    onBusy("branch");
    worktreePrompt = { ...prompt, error: null };
    try {
      if (remote && prompt.preview) {
        const snapshot = await api.removeLinkedWorktree(currentRepo.summary.path, prompt.preview, prompt.force, currentRepo.generation);
        if (opened.summary.path === currentRepo.summary.path) onSnapshot(snapshot);
      } else {
        const recent = await api.removeWorktree(prompt.path, prompt.force, nextId());
        onRecent?.(recent);
      }
      // 先删远程、再用 git branch -d 删本地：本地分支未合入时会被保留，提交不会因为远程副本没了而丢失。
      if (twin) {
        try {
          deletedBranchState = await withFreshGeneration(currentRepo, (generation) =>
            api.deleteRemoteBranch(currentRepo.summary.path, twin.remote, twin.name, true, generation, nextId()));
        } catch (error) {
          remoteNote = `远程分支 ${twin.full} 没有删除：${normalizeError(error).message}`;
        }
      }
      if (dropBranch) {
        try {
          deletedBranchState = await deleteLocalBranch(currentRepo, prompt.branch.name, false);
        } catch (error) {
          const branchFailure = normalizeError(error);
          branchUnmerged = branchFailure.code === "branch_unmerged";
          branchNote = branchUnmerged
            ? `分支 ${prompt.branch.name} 还有未合入的提交，尚未删除；再次确认后才会删除分支。`
            : `分支 ${prompt.branch.name} 没有删除：${branchFailure.message}`;
        }
      }
    } catch (error) {
      failure = normalizeError(error);
      if (failure.generation !== undefined) onGeneration?.(failure.generation);
    } finally {
      writing = false;
      localBusy = false;
      onBusy(null);
    }
    if (opened.summary.path !== currentRepo.summary.path) return;
    if (failure) {
      if (failure.code === "worktree_dirty" && !prompt.force) {
        worktreePrompt = { ...prompt, force: true, error: null };
      } else {
        worktreePrompt = { ...prompt, error: failure.message };
      }
      return;
    }
    worktreePrompt = null;
    // 先同步真实列表，再显示部分成功的说明，避免读取入口清掉刚写下的错误。
    if (deletedBranchState) applyBranches(deletedBranchState);
    else await loadBranches();
    if (opened.summary.path !== currentRepo.summary.path) return;
    const remoteDone = twin && !remoteNote ? `、远程分支 ${twin.full}` : "";
    if (branchNote || remoteNote) errorText = `已删除工作区 ${worktreeName(prompt.path)}${remoteDone}。${[remoteNote, branchNote].filter(Boolean).join(" ")}`;
    else onNotice(
      dropBranch
        ? `已删除工作区 ${worktreeName(prompt.path)}${remoteDone} 和本地分支 ${prompt.branch.name}。`
        : twin
          ? `已删除工作区 ${worktreeName(prompt.path)}${remoteDone}，本地分支 ${prompt.branch.name} 保留。`
          : `已删除工作区 ${worktreeName(prompt.path)}，分支 ${prompt.branch.name} 和提交都保留。`,
    );
    if (branchUnmerged) {
      const branch = branches.find((item) => !item.remote && item.name === prompt.branch.name);
      if (branch && !branch.current && !elsewhereReason(branch)) {
        alsoRemote = false;
        confirmDelete = { kind: "local", name: branch.name, force: true, twin: remoteTwin(branch), branch };
        return;
      }
    }
    void restoreOrigin();
  }

  /** 打开占用该分支的工作区。不检出到当前工作区，也不改两边的提交和文件。 */
  async function openWorktree(path: string) {
    if (!path || blocked || openingWorktree) {
      if (blocked) errorText = blockedReason ?? BUSY_REASON;
      return;
    }
    const currentRepo = opened;
    menu = null;
    openingWorktree = true;
    errorText = null;
    // 关卡在读取之前：取消时什么都没有发生，仓库和对话框保持原样。
    if (beforeOpen) {
      let proceed = false;
      try {
        proceed = await beforeOpen(path);
      } catch {
        proceed = false;
      }
      if (!proceed || opened.summary.path !== currentRepo.summary.path) {
        openingWorktree = false;
        return;
      }
      // 等回答期间开始了别的写入：和一开始就被拦住一样说明原因。
      if (blocked) {
        openingWorktree = false;
        errorText = blockedReason ?? BUSY_REASON;
        return;
      }
    }
    onBusy("open");
    try {
      const next = isRemoteRepositoryKey(currentRepo.summary.path)
        ? await api.openLinkedWorktree(currentRepo.summary.path, path)
        : await api.openRepository(path, nextId());
      if (opened.summary.path !== currentRepo.summary.path) return;
      onOpened?.(next);
      onClose();
    } catch (error) {
      const failure = normalizeError(error);
      errorText = failure.message;
      onFailure(failure);
    } finally {
      openingWorktree = false;
      onBusy(null);
    }
  }

  /** 远程分支的短名已被跟踪别处的本地分支占用时，提供以新名称检出。 */
  let mismatch = $state<{ remote: string; local: string; suggested: string } | null>(null);

  /** R1：因本地未提交改动导致切换被拦截时，就地展开「暂存并切换」确认流。 */
  interface StashSwitchFlow {
    targetName: string;
    trackAsName: string | null;
    displayTarget: string;
    reason: string;
    mode: SwitchWithStashMode;
    includeUntracked: boolean;
    untrackedConflictHint: boolean;
    loadingPreview: boolean;
    preview: StashPreview | null;
    previewError: string | null;
    previewGeneration: number;
    staleNotice: string | null;
    conflictResult: SwitchWithStashResult | null;
  }
  let stashSwitch = $state<StashSwitchFlow | null>(null);
  let stashPreviewSerial = 0;

  function supportsStashSwitch(path: string): boolean {
    const check = (apiModule as { remoteHasCapability?: (key: string, capability: string) => boolean }).remoteHasCapability;
    return typeof check === "function" ? check(path, "branchSwitchWithStash") : true;
  }

  let canStashSwitch = $derived(supportsStashSwitch(opened.summary.path));

  function canOfferStashSwitch(): boolean {
    return (
      !(operation && operation !== "none") &&
      !opened.snapshot.branch.unborn &&
      !opened.snapshot.files.some((file) => file.unmerged)
    );
  }

  function fallbackStashPreview(includeUntracked: boolean): StashPreview {
    const files = opened.snapshot.files ?? [];
    const trackedPaths = files.filter((file) => !file.untracked).map((file) => file.path);
    const untrackedPaths = files.filter((file) => file.untracked).map((file) => file.path);
    const willSavePaths = includeUntracked ? [...trackedPaths, ...untrackedPaths] : trackedPaths;
    return {
      trackedCount: trackedPaths.length,
      untrackedCount: untrackedPaths.length,
      ignoredCount: 0,
      trackedPaths,
      untrackedPaths,
      ignoredPaths: [],
      includeUntracked,
      willSaveCount: willSavePaths.length,
      willSavePaths,
      canSave: willSavePaths.length > 0,
      summary: `已跟踪 ${trackedPaths.length} 个、未跟踪 ${untrackedPaths.length} 个`,
    };
  }

  async function loadStashSwitchPreview(includeUntracked: boolean, startGeneration?: number, retried = false) {
    if (!stashSwitch) return;
    const path = opened.summary.path;
    const serial = ++stashPreviewSerial;
    const gen = startGeneration ?? Math.max(opened.generation, stashSwitch.previewGeneration);
    if (typeof api.stashState !== "function") {
      stashSwitch = {
        ...stashSwitch,
        loadingPreview: false,
        preview: fallbackStashPreview(includeUntracked),
        previewError: null,
        previewGeneration: gen,
      };
      return;
    }
    stashSwitch = { ...stashSwitch, loadingPreview: true, previewError: null };
    try {
      const state = await api.stashState(path, includeUntracked, gen, nextId());
      if (serial !== stashPreviewSerial || opened.summary.path !== path || !stashSwitch) return;
      onGeneration?.(state.generation);
      stashSwitch = {
        ...stashSwitch,
        loadingPreview: false,
        preview: state.preview,
        previewError: null,
        previewGeneration: state.generation,
      };
    } catch (error) {
      if (serial !== stashPreviewSerial || opened.summary.path !== path || !stashSwitch) return;
      const failure = normalizeError(error);
      if (failure.generation !== undefined) onGeneration?.(failure.generation);
      if ((failure.code === "stale" || failure.code === "stale_state") && !retried && failure.generation !== undefined) {
        await loadStashSwitchPreview(includeUntracked, failure.generation, true);
        return;
      }
      stashSwitch = {
        ...stashSwitch,
        loadingPreview: false,
        preview: fallbackStashPreview(includeUntracked),
        previewError: failure.message,
        previewGeneration: Math.max(opened.generation, failure.generation ?? gen),
      };
    }
  }

  function openStashSwitch(targetName: string, trackAsName: string | null, reason: string, failureGeneration?: number) {
    const untrackedConflictHint = /未跟踪|untracked/i.test(reason);
    const initialGeneration = Math.max(opened.generation, failureGeneration ?? 0);
    errorText = null;
    mismatch = null;
    stashSwitch = {
      targetName,
      trackAsName,
      displayTarget: trackAsName ?? targetName,
      reason,
      mode: "keep",
      includeUntracked: untrackedConflictHint,
      untrackedConflictHint,
      loadingPreview: false,
      preview: null,
      previewError: null,
      previewGeneration: initialGeneration,
      staleNotice: null,
      conflictResult: null,
    };
    void loadStashSwitchPreview(untrackedConflictHint, initialGeneration);
  }

  function cancelStashSwitch() {
    if (writing) return;
    stashPreviewSerial += 1;
    stashSwitch = null;
    errorText = null;
  }

  function toggleStashUntracked(checked: boolean) {
    if (!stashSwitch || writing) return;
    stashSwitch = { ...stashSwitch, includeUntracked: checked, staleNotice: null };
    void loadStashSwitchPreview(checked);
  }

  async function confirmStashSwitch() {
    const flow = stashSwitch;
    if (!flow || blocked || !canStashSwitch || (flow.preview && !flow.preview.canSave)) return;
    const currentRepo = opened;
    if (currentRepo.generation > flow.previewGeneration) {
      stashSwitch = {
        ...flow,
        staleNotice: "仓库在预览后已发生变化，本次未临时保存或切换。已重新核对受影响改动，请确认后再执行。",
      };
      await loadStashSwitchPreview(flow.includeUntracked, currentRepo.generation);
      return;
    }
    if (beforeStashSwitch) {
      let proceed = false;
      try {
        proceed = await beforeStashSwitch();
      } catch {
        proceed = false;
      }
      if (!proceed || !stashSwitch || opened.summary.path !== currentRepo.summary.path) return;
    }
    const result = await write(
      () =>
        api.switchBranchWithStash(
          currentRepo.summary.path,
          flow.targetName,
          flow.trackAsName,
          flow.mode,
          flow.includeUntracked,
          flow.previewGeneration,
          nextId(),
        ),
      (failure) =>
        opened.summary.path === currentRepo.summary.path &&
        (failure.code === "stale" || failure.code === "stale_state"),
    );
    if (!result) {
      if (
        (lastFailureCode === "stale" || lastFailureCode === "stale_state") &&
        opened.summary.path === currentRepo.summary.path &&
        stashSwitch
      ) {
        errorText = null;
        stashSwitch = {
          ...flow,
          staleNotice: "仓库在预览后已发生变化，本次未临时保存或切换。已重新核对受影响改动，请确认后再执行。",
        };
        void loadStashSwitchPreview(flow.includeUntracked, lastFailure?.generation ?? opened.generation);
      }
      return;
    }
    if (opened.summary.path !== currentRepo.summary.path) return;
    if (!currentRepo.snapshot.branch.detached && currentRepo.snapshot.branch.name && currentRepo.snapshot.branch.name !== result.snapshot.branch.name) {
      recordRecentBranch(currentRepo.summary.path, currentRepo.snapshot.branch.name);
    }
    onGeneration?.(result.generation);
    applyBranches(result.branchState);
    onStashSwitchResult?.(result);
    const target = result.snapshot.branch.name ?? flow.displayTarget;
    if (result.conflicted) {
      onNotice(result.note || `已切换到 ${target}，带回改动时发生 ${result.conflictPaths.length} 个冲突，原临时保存记录已保留。`);
      stashSwitch = { ...flow, staleNotice: null, conflictResult: result };
      return;
    }
    stashSwitch = null;
    onNotice(
      result.note ||
        (result.applied
          ? `已临时保存、切换到 ${target} 并带回改动（原临时保存记录已保留）。`
          : `已临时保存改动并切换到 ${target}（改动留在临时保存列表中）。`),
    );
    onClose();
  }

  async function switchTo(name: string) {
    const currentRepo = opened;
    mismatch = null;
    stashSwitch = null;
    const result = await write(
      () => api.switchBranch(currentRepo.summary.path, name, currentRepo.generation, nextId()),
      (failure) =>
        opened.summary.path === currentRepo.summary.path &&
        failure.code === "local_changes" &&
        canOfferStashSwitch(),
    );
    if (!result && lastFailureCode === "branch_upstream_mismatch" && opened.summary.path === currentRepo.summary.path) {
      const short = name.slice(name.indexOf("/") + 1);
      mismatch = { remote: name, local: short, suggested: trackNameFor(name, branches) };
      return;
    }
    if (!result && lastFailureCode === "local_changes" && opened.summary.path === currentRepo.summary.path && canOfferStashSwitch()) {
      openStashSwitch(name, null, lastFailure?.message ?? "当前工作区存在未提交改动，切换分支被拦截。", lastFailure?.generation);
      return;
    }
    if (!result || opened.summary.path !== currentRepo.summary.path) return;
    if (!currentRepo.snapshot.branch.detached && currentRepo.snapshot.branch.name && currentRepo.snapshot.branch.name !== result.snapshot.branch.name) {
      recordRecentBranch(currentRepo.summary.path, currentRepo.snapshot.branch.name);
    }
    applyBranches(result);
    onNotice(`已切换到 ${result.snapshot.branch.name ?? name}`);
    onClose();
  }

  /** 把当前分支的上游改成所选远程分支（可以不同名）。只改配置，不推送；之后「推送」会推到这条上游。 */
  async function changeUpstream(upstream: string) {
    const currentRepo = opened;
    const branchName = currentRepo.snapshot.branch.name;
    if (!upstream || !branchName || upstream === currentRepo.snapshot.branch.upstream) return;
    // 列表里没有的名字来自「新建远程分支」：推送当前分支创建它，再设为上游。
    const create = !upstreamCandidates.some((branch) => branch.name === upstream);
    const result = await write(() =>
      create
        ? api.setUpstream(currentRepo.summary.path, upstream, currentRepo.generation, nextId(), true)
        : api.setUpstream(currentRepo.summary.path, upstream, currentRepo.generation, nextId()),
    );
    if (!result || opened.summary.path !== currentRepo.summary.path) return;
    applyBranches(result);
    onNotice(create ? `已新建远程分支 ${upstream}，并设为 ${branchName} 的上游。` : `已把 ${branchName} 的上游改为 ${upstream}。这一步没有推送。`);
  }

  async function trackAs(remote: string, local: string) {
    const currentRepo = opened;
    stashSwitch = null;
    const result = await write(
      () => api.trackRemoteAs(currentRepo.summary.path, remote, local, currentRepo.generation, nextId()),
      (failure) =>
        opened.summary.path === currentRepo.summary.path &&
        failure.code === "local_changes" &&
        canOfferStashSwitch(),
    );
    if (!result && lastFailureCode === "local_changes" && opened.summary.path === currentRepo.summary.path && canOfferStashSwitch()) {
      openStashSwitch(remote, local, lastFailure?.message ?? "当前工作区存在未提交改动，切换分支被拦截。", lastFailure?.generation);
      return;
    }
    if (!result || opened.summary.path !== currentRepo.summary.path) return;
    mismatch = null;
    if (!currentRepo.snapshot.branch.detached && currentRepo.snapshot.branch.name && currentRepo.snapshot.branch.name !== result.snapshot.branch.name) {
      recordRecentBranch(currentRepo.summary.path, currentRepo.snapshot.branch.name);
    }
    applyBranches(result);
    onNotice(`已检出 ${remote} 为本地分支 ${local} 并切换过去。`);
    onClose();
  }

  function askDelete(branch: BranchRecord) {
    menu = null;
    let prompt: typeof confirmDelete;
    if (branch.remote) {
      const slash = branch.name.indexOf("/");
      if (slash <= 0) return;
      prompt = { kind: "remote", remote: branch.name.slice(0, slash), name: branch.name.slice(slash + 1), force: false, branch };
    } else {
      prompt = { kind: "local", name: branch.name, force: false, twin: remoteTwin(branch), branch };
    }
    alsoRemote = false;
    rememberOrigin();
    // 确认框默认把焦点放在安全的「取消」上，破坏性操作必须多走一步。
    confirmDelete = prompt;
  }

  /** 这次删除会访问远程：网络或凭据卡住时允许取消。 */
  let removalRemote = $state(false);
  let abortingRemoval = $state(false);

  function abortRemoval() {
    if (!removalRemote || abortingRemoval) return;
    abortingRemoval = true;
    void api.cancelRemote(opened.summary.path).catch((error: unknown) => {
      abortingRemoval = false;
      onFailure(error);
    });
  }

  /** 删除远程分支；认证失败且外壳接手登录时，说明会在登录后重试，原失败不再当成终点。 */
  async function deleteRemoteOrLogin(path: string, remote: string, name: string, generation: number): Promise<BranchState> {
    try {
      return await api.deleteRemoteBranch(path, remote, name, true, generation, nextId());
    } catch (error) {
      const failure = normalizeError(error);
      if (
        failure.code === "auth" && failure.authTarget
        && onAuthRequired?.(failure, "删除远程分支", (credential) => retryRemoteDelete(path, remote, name, credential))
      ) {
        throw { ...failure, message: `删除远程分支 ${remote}/${name} 需要登录远程，登录后会重试。` };
      }
      throw error;
    }
  }

  /** 登录窗提交后的重试：再次被拒绝时把失败交回登录窗；成功或其他失败在这里照常说明。 */
  async function retryRemoteDelete(path: string, remote: string, name: string, credential: HttpCredential): Promise<AppFailure | null> {
    if (opened.summary.path !== path) return null;
    try {
      const state = await api.deleteRemoteBranch(path, remote, name, true, opened.generation, nextId(), credential);
      if (opened.summary.path !== path) return null;
      errorText = null;
      applyBranches(state);
      onNotice(`已删除远程分支 ${remote}/${name}`);
      if (credential.remember) {
        onNotice(state.snapshot.credentialNote || "没有拿到凭据助手的保存结果，无法确认凭据是否已保存。");
      }
      return null;
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "auth") return failure;
      onFailure(failure);
      return null;
    }
  }

  async function confirmRemoval() {
    const currentRepo = opened;
    const target = confirmDelete;
    if (!target || blocked) return;
    const twin = target.kind === "local" && alsoRemote ? target.twin : null;
    let remoteFailure: string | null = null;
    let remoteUnconfirmed = false;
    removalRemote = target.kind === "remote" || Boolean(twin);
    abortingRemoval = false;
    const result = await write(async () => {
      if (target.kind === "remote") {
        return deleteRemoteOrLogin(currentRepo.summary.path, target.remote, target.name, currentRepo.generation);
      }
      const local = await deleteLocalBranch(currentRepo, target.name, target.force);
      if (!twin) return local;
      // 本地已经删掉：远程失败时不回滚，也不把整次操作算作失败，只如实说明哪一半没完成。
      try {
        return await api.deleteRemoteBranch(currentRepo.summary.path, twin.remote, twin.name, true, local.generation, nextId());
      } catch (error) {
        const failure = normalizeError(error);
        remoteFailure = failure.message;
        remoteUnconfirmed = failure.code === "write_pending" || failure.code === "cancelled";
        return local;
      }
    });
    const cancelled = abortingRemoval && (lastFailureCode === "cancelled" || remoteFailure !== null);
    removalRemote = false;
    abortingRemoval = false;
    if (cancelled && !result) {
      confirmDelete = null;
      void restoreOrigin();
      onNotice(
        target.kind === "remote"
          ? `已取消删除远程分支 ${target.remote}/${target.name}。远程可能已经收到请求，列表已刷新为实际状态。`
          : `已取消删除。列表已刷新为实际状态。`,
      );
      void loadBranches();
      return;
    }
    // 只有「未合入」这一种失败才升级为强删确认；其它失败按普通错误处理并收起确认层。
    if (!result && target.kind === "local" && !target.force && lastFailureCode === "branch_unmerged") {
      confirmDelete = { ...target, force: true };
      return;
    }
    confirmDelete = null;
    void restoreOrigin();
    if (!result) return;
    applyBranches(result);
    if (target.kind === "remote") {
      onNotice(`已删除远程分支 ${target.remote}/${target.name}`);
    } else if (twin && remoteFailure) {
      errorText = remoteUnconfirmed
        ? `本地分支 ${target.name} 已删除。远程分支 ${twin.full} 的删除结果待确认。${remoteFailure}`
        : `本地分支 ${target.name} 已删除；远程分支 ${twin.full} 没有删除：${remoteFailure}`;
    } else if (twin) {
      onNotice(`已删除本地分支 ${target.name} 和远程分支 ${twin.full}`);
    } else {
      onNotice(`已删除本地分支 ${target.name}`);
    }
  }

  /** 切分区统一放弃当前的表单和确认区，切回时不残留；写入在途时结果未定，先不让切。 */
  function selectTab(next: BranchTab) {
    if (next === tab || writeInFlight) return;
    resetCreate();
    confirmDelete = null;
    renaming = null;
    promptOrigin = null;
    tab = next;
  }

  /** 行内按钮的 Enter/空格只属于按钮本身，不能冒泡成切换分支；Esc 等其它键照常上浮到 Modal。 */
  function keepRowKeys(event: KeyboardEvent) {
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  }

  function focusTab(key: string) {
    const order = TABS.map((entry) => entry.id);
    const index = order.indexOf(tab);
    const next = key === "ArrowRight" ? (index + 1) % order.length : (index - 1 + order.length) % order.length;
    selectTab(order[next]);
    document.getElementById(`branch-tab-${tab}`)?.focus();
  }
</script>

<Modal
  title="分支与标签"
  titleId="repo-dialog-title"
  icon="branch"
  size="xl"
  task="branch"
  locked={writeInFlight}
  {returnFocus}
  {onClose}
>
  <div class="branch-status" data-branch-status>
    <Icon name="branch" size={13} />
    <span>当前分支</span>
    <strong title={current.name ?? "游离 HEAD"}>{current.name ?? "游离 HEAD"}</strong>
    <span class="branch-status-upstream" title={current.upstream ?? undefined}>{current.upstream ? `跟踪 ${current.upstream}` : "尚未关联上游分支"}</span>
    {#if current.upstream}
      <span class="branch-status-sync" title={`待推送 ${current.ahead ?? 0} 个提交`}><Icon name="arrow-up" size={12} />{current.ahead ?? 0}</span>
      <span class="branch-status-sync" title={`待拉取 ${current.behind ?? 0} 个提交`}><Icon name="arrow-down" size={12} />{current.behind ?? 0}</span>
    {/if}
    {#if canChangeUpstream}
      <div class="branch-status-upstream-picker" data-upstream-picker>
        <BranchPicker
          label={current.upstream ? "修改上游分支" : "设置上游分支"}
          branches={upstreamCandidates}
          value=""
          current={null}
          exclude={current.upstream}
          excludeReason="它已经是当前分支的上游"
          placeholder={current.upstream ? "修改上游" : "设置上游"}
          size="md"
          disabled={blocked || !listReady || upstreamCandidates.length === 0}
          disabledReason={blocked ? (blockedReason ?? BUSY_REASON) : upstreamCandidates.length === 0 && listReady ? "还没有远程分支，可以先获取更新或发布" : "正在读取分支列表"}
          branchGroups={false}
          mainBranches={[...mainNames]}
          customOption={newUpstreamOption}
          onChange={(name) => void changeUpstream(name)}
        />
      </div>
    {/if}
  </div>

  <div class="segmented" role="tablist" aria-label="分支与标签分区">
    {#each TABS as entry (entry.id)}
      <button
        type="button"
        role="tab"
        id={`branch-tab-${entry.id}`}
        aria-selected={tab === entry.id}
        aria-disabled={writeInFlight && tab !== entry.id ? "true" : undefined}
        title={writeInFlight && tab !== entry.id ? "写入完成后才能切换分区" : undefined}
        aria-controls="branch-tab-panel"
        tabindex={tab === entry.id ? 0 : -1}
        onclick={() => selectTab(entry.id)}
        onkeydown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          focusTab(event.key);
        }}
      >
        <Icon name={entry.icon} size={12} />{entry.label}
        {#if entry.id === "local" && listReady}<span class="count">{localCount}</span>{/if}
        {#if entry.id === "remote" && listReady}<span class="count">{remoteCount}</span>{/if}
      </button>
    {/each}
  </div>

  <div id="branch-tab-panel" class="branch-panel" role="tabpanel" aria-labelledby={`branch-tab-${tab}`} data-branch-panel={tab}>
    {#if tab === "tags"}
      <TagManager
        bind:writing={tagWriting}
        {opened}
        disabled={blocked}
        {backgroundClone}
        {onBusy}
        {onSnapshot}
        {onFailure}
        {onNotice}
        initialTarget={initialTagTarget?.oid ?? null}
        initialTargetSummary={initialTagTarget?.summary ?? null}
        {onAuthRequired}
        onCreateBranchFrom={(request) => {
          if (tagWriting) return;
          void openCreate(request.oid, request.label, request.worktree);
        }}
        onOpenHistory={(query) => {
          onClose();
          onOpenHistory?.(query);
        }}
        {onCompare}
        {sortOrder}
        {onSortOrder}
        {autolinkRules}
        {nextId}
      />
    {:else if creating}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <form
        id="branch-create-form"
        class="branch-create"
        data-branch-create
        onsubmit={(event) => {
          event.preventDefault();
          void createNamedBranch();
        }}
        onkeydown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          if (!writing) void closeCreate();
        }}
      >
        {#if !createInWorktree || worktreeMode === "new-branch"}
          <label class="label" for="branch-name">新建分支</label>
          <!-- 不随 blocked 禁用：打开时列表正在读取，禁用会把刚给的焦点弄丢；提交本身由 run 拦住。 -->
          <input
            id="branch-name"
            class="input"
            data-autofocus
            readonly={writing}
            bind:this={nameInput}
            bind:value={branchName}
            placeholder="例如 feature/login"
            autocomplete="off"
            spellcheck="false"
          />
        {/if}
        {#if createInWorktree}
          <div class="worktree-mode-row" role="radiogroup" aria-label="工作区创建模式">
            <button
              type="button"
              role="radio"
              class="btn btn-ghost btn-sm"
              aria-checked={worktreeMode === "new-branch"}
              data-worktree-mode="new-branch"
              title={blocked ? BUSY_REASON : "在新目录里新建分支并检出"}
              disabled={blocked}
              onclick={() => (worktreeMode = "new-branch")}
            >新建分支</button>
            <button
              type="button"
              role="radio"
              class="btn btn-ghost btn-sm"
              aria-checked={worktreeMode === "existing-branch"}
              data-worktree-mode="existing-branch"
              title={blocked ? BUSY_REASON : "在新目录里检出已有本地分支"}
              disabled={blocked}
              onclick={() => {
                worktreeMode = "existing-branch";
                if (!createBase) {
                  const firstFree = branches.find((item) => !item.remote && !item.current && !item.worktree);
                  if (firstFree) createBase = firstFree.name;
                }
              }}
            >检出已有分支</button>
            <button
              type="button"
              role="radio"
              class="btn btn-ghost btn-sm"
              aria-checked={worktreeMode === "detach"}
              data-worktree-mode="detach"
              title={blocked ? BUSY_REASON : "以游离状态检出指定分支或提交，不创建新分支（对应 --detach）"}
              disabled={blocked}
              onclick={() => (worktreeMode = "detach")}
            >游离提交</button>
          </div>
        {/if}
        <div class="branch-create-options">
          <div class="branch-base">
            <span id="branch-base-label">
              {createInWorktree && worktreeMode === "existing-branch" ? "已有分支" : createInWorktree && worktreeMode === "detach" ? "目标提交/分支" : "起点"}
            </span>
            <BranchPicker
              label={createInWorktree && worktreeMode === "existing-branch" ? "要检出的已有本地分支" : "新分支的起点"}
              size="md"
              branches={createInWorktree && worktreeMode === "existing-branch"
                ? branches.filter((branch) => !branch.remote)
                : branches.filter((branch) => !branch.current)}
              value={createBase}
              current={null}
              {defaultBranch}
              mainBranches={[...mainNames]}
              extras={createInWorktree && worktreeMode === "existing-branch"
                ? []
                : [
                    { value: "", label: `当前${current.name ? "分支" : "提交"}（${current.name ?? "游离 HEAD"}）`, icon: "branch" },
                    ...(createBaseExtra ? [{ value: createBaseExtra.value, label: createBaseExtra.label, icon: "tag" as const }] : []),
                  ]}
              disabled={blocked}
              allowCustom={createInWorktree && worktreeMode === "detach"}
              {branchGroups}
              onChange={(name) => (createBase = name)}
            />
          </div>
          <div class="branch-create-switches">
            <label class="switch branch-worktree" title="在新目录里检出新分支（git worktree），当前工作区和未提交改动都不动">
              <input type="checkbox" bind:checked={createInWorktree} title={blocked ? BUSY_REASON : undefined} disabled={blocked} />
              <span>放到新工作区</span>
            </label>
            {#if !createInWorktree}
              <label class="switch branch-checkout">
                <input type="checkbox" bind:checked={createCheckout} title={blocked ? BUSY_REASON : undefined} disabled={blocked} />
                <span>创建后切换过去</span>
              </label>
            {/if}
          </div>
        </div>
        {#if createInWorktree}
          <div class="branch-worktree-dir" data-worktree-dir>
            <div class="branch-worktree-head">
              <label class="label" for="branch-worktree-dir">工作区位置</label>
              {#if worktreeCustomized}
                <button
                  type="button"
                  class="btn btn-ghost btn-sm branch-worktree-reset"
                  title={`放回仓库所在目录 ${siblingParent}，文件夹名重新跟随分支名`}
                  disabled={writing}
                  onclick={resetWorktreeDir}
                >
                  <Icon name="undo" size={12} />放回仓库旁边
                </button>
              {/if}
            </div>
            <div class="branch-worktree-input">
              <input
                id="branch-worktree-dir"
                class="input code"
                readonly={writing}
                bind:this={worktreeDirInput}
                value={worktreeDir}
                aria-invalid={worktreeDirTouched && worktreeIssue ? "true" : undefined}
                aria-describedby="branch-worktree-preview"
                oninput={(event) => {
                  worktreeDir = (event.currentTarget as HTMLInputElement).value;
                  worktreeDirTouched = true;
                }}
                placeholder={remoteRepo ? "新工作区在远端主机上的完整路径" : "新工作区的完整路径"}
                autocomplete="off"
                spellcheck="false"
              />
              <button
                type="button"
                class="btn btn-secondary"
                title={remoteRepo ? "SSH 远端仓库请直接填写远端主机上的完整路径" : writing ? BUSY_REASON : "选一个已有目录，新工作区会建在它里面"}
                disabled={writing || pickingWorktreeParent || remoteRepo}
                aria-busy={pickingWorktreeParent ? "true" : undefined}
                onclick={chooseWorktreeParent}
              >
                {#if pickingWorktreeParent}<span class="spinner"></span>{:else}<Icon name="folder-open" size={14} />{/if}选择目录…
              </button>
            </div>
            <p id="branch-worktree-preview" class="branch-worktree-preview" class:invalid={worktreeDirTouched && !!worktreeIssue} aria-live="polite">
              {#if worktreeIssue || !worktreeTarget}
                <Icon name="alert-circle" size={12} /><span>{worktreeIssue ?? "需要一个完整路径"}</span>
              {:else}
                <Icon name="folder-plus" size={12} />
                <span>在 <code title={worktreeTarget.parent}>{worktreeTarget.parent}</code> 里新建 <code>{worktreeTarget.directory}</code></span>
              {/if}
            </p>
          </div>
          <p class="hint">新分支检出到这个新文件夹并自动打开；当前工作区、当前分支和未提交改动都保持原样。文件夹必须还不存在。</p>
        {:else}
          <p class="hint">{createCheckout ? "切换沿用分支切换的保护：会覆盖未提交修改时停下，工作区保持原样。" : "只创建分支，当前分支和工作区都不变。"}</p>
        {/if}
        {#if existingBranchOccupied}
          <div class="callout warn" role="alert" data-worktree-occupied>
            <Icon name="alert" size={14} /><span>{existingBranchOccupied}</span>
          </div>
        {/if}
        <div class="create-form-actions">
          <button type="button" class="btn btn-secondary" title={writing ? BUSY_REASON : undefined} disabled={writing} onclick={closeCreate}>取消</button>
          <button
            type="submit"
            class="btn btn-primary"
            title={blocked
              ? BUSY_REASON
              : (!createInWorktree || worktreeMode === "new-branch") && branchName.trim().length === 0
                ? "先填写分支名称"
                : createInWorktree && worktreeMode === "existing-branch" && !createBase
                  ? "先选择一个已有本地分支"
                  : (existingBranchOccupied ?? worktreeBlockReason ?? undefined)}
            disabled={blocked ||
              pickingWorktreeParent ||
              ((!createInWorktree || worktreeMode === "new-branch") && branchName.trim().length === 0) ||
              (createInWorktree && worktreeMode === "existing-branch" && !createBase) ||
              Boolean(existingBranchOccupied) ||
              !!worktreeBlockReason}
          >
            <Icon name="plus" size={14} />{createInWorktree ? "创建并打开工作区" : createCheckout ? "创建并切换" : "创建分支"}
          </button>
        </div>
      </form>
    {:else}
      <div class="branch-manager-tools" hidden={prompting}>
        <div class="field branch-search">
          <Icon name="search" size={14} />
          <label class="sr-only" for="branch-search">搜索分支</label>
          <input
            id="branch-search"
            data-autofocus
            bind:this={searchInput}
            bind:value={branchQuery}
            placeholder={`搜索${listScope === "local" ? "本地" : "远程"}分支`}
            autocomplete="off"
            spellcheck="false"
            onkeydown={(event) => {
              if (event.key === "Escape" && branchQuery) {
                event.preventDefault();
                event.stopPropagation();
                branchQuery = "";
              }
            }}
          />
          {#if branchQuery}
            <button type="button" class="field-clear" aria-label="清空分支搜索" onclick={() => { branchQuery = ""; searchInput?.focus(); }}><Icon name="x" size={12} /></button>
          {/if}
        </div>
        <button
          type="button"
          class="btn btn-secondary branch-refresh"
          aria-label="刷新分支列表"
          title={readBlocked
            ? BUSY_REASON
            : tab === "remote" && !blocked
              ? "从远程获取最新分支，并清理远程已删除的分支"
              : "重新读取本地和远程分支（远程分支以最近一次获取为准）"}
          disabled={readBlocked || !listReady || refreshing}
          onclick={refresh}
        >
          {#if refreshing || (!listReady && !listFailed)}<span class="spinner"></span>{:else}<Icon name="refresh" size={14} />{/if}
        </button>
        {#if listScope === "local" && hasLinkedWorktrees}
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-worktree-prune
            disabled={blocked}
            title={blocked ? BUSY_REASON : "预览并清理失效的工作区记录（对应 git worktree prune）"}
            onclick={() => void openPruneWorktrees()}
          >
            <Icon name="trash" size={13} />清理失效工作区…
          </button>
        {/if}
        {#if listScope === "local"}
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-branch-cleanup-open
            disabled={Boolean(cleanupDisabledReason)}
            title={cleanupDisabledReason ?? "预览并批量清理已合并或上游已删除的本地分支"}
            onclick={() => openCleanup()}
          >
            <Icon name="eraser" size={13} />清理分支…
          </button>
        {/if}
        <button
          type="button"
          class="btn btn-secondary"
          aria-expanded="false"
          aria-controls="branch-create-form"
          bind:this={createToggle}
          onclick={() => openCreate()}
        >
          <Icon name="plus" size={14} />新建分支
        </button>
      </div>

      {#if listScope === "local"}
        <div class="branch-status-filters" hidden={prompting}>
          <div class="segmented" role="group" aria-label="本地分支状态筛选" data-branch-status-filters>
            {#each LOCAL_STATUS_FILTERS as option (option.id)}
              <button
                type="button"
                aria-pressed={statusFilter === option.id}
                data-branch-filter={option.id}
                title={option.title}
                onclick={() => (statusFilter = option.id)}
              >
                {option.label}
                {#if listReady && option.id !== "all" && localFilterCounts[option.id] > 0}
                  <span class="count">{localFilterCounts[option.id]}</span>
                {/if}
              </button>
            {/each}
          </div>
          {#if listReady && trackingFailed}
            <span class="hint branch-tracking-note" role="status" data-branch-tracking-unavailable>
              <Icon name="info" size={12} />上游同步状态暂不可用
            </span>
          {/if}
        </div>
      {/if}

      <div class="list-box branch-list" aria-label={listScope === "local" ? "本地分支" : "远程分支"} bind:this={listBox} hidden={prompting}>
        <div class="list-section">
          <span>{listScope === "local" ? "本地分支" : "远程分支"}</span>
          <span class="spacer"></span>
          {#if listReady}<span>{visibleBranches.length} 个结果</span>{/if}
        </div>
        {#if listFailed}
          <div class="empty compact branch-empty">
            <span class="empty-icon"><Icon name="alert-circle" size={20} /></span>
            <strong>没有读到分支列表</strong>
            <button type="button" class="btn btn-secondary btn-sm" title={readBlocked ? BUSY_REASON : undefined} disabled={readBlocked} onclick={retryLoad}>重试</button>
          </div>
        {:else if !listReady}
          <div class="empty compact branch-empty" data-branch-loading>
            <span class="empty-icon"><span class="spinner"></span></span>
            <strong>正在读取分支</strong>
          </div>
        {:else if visibleBranches.length === 0}
          <div class="empty compact branch-empty">
            <span class="empty-icon"><Icon name="search" size={20} /></span>
            <strong>没有匹配的分支</strong>
            {#if listScope === "local" && statusFilter !== "all"}
              <p>当前状态筛选下没有符合条件的本地分支。</p>
              <button type="button" class="btn btn-secondary btn-sm" onclick={() => { statusFilter = "all"; branchQuery = ""; }}>查看全部分支</button>
            {:else}
              <p>换一个关键词，或清除搜索后再试。</p>
            {/if}
          </div>
        {:else}
          {#snippet branchRow(branch: BranchRecord)}
            {@const occupied = elsewhereReason(branch)}
            {@const track = !branch.remote ? tracking.get(branch.name) : undefined}
            <div
              class="list-row branch-row"
              class:current={branch.current}
              role="button"
              tabindex="0"
              aria-label={rowLabel(branch)}
              aria-disabled={branch.current || (blocked && !occupied) ? "true" : undefined}
              aria-haspopup={occupied ? "menu" : undefined}
              title={branch.current ? "当前正在使用的分支" : occupied ? `${occupied}
点击查看可用操作：打开或删除这个工作区` : blocked ? (blockedReason ?? BUSY_REASON) : `点击切换到 ${branch.name}`}
              onclick={(event) => {
                // 被其他工作区占用的分支切不过来：点它直接给出能做的事，而不是什么也不发生。
                if (occupied) {
                  const rect = event.currentTarget.getBoundingClientRect();
                  branchMenu(branch, { x: Math.max(rect.left + 24, rect.right - 280), y: rect.bottom - 4 });
                  return;
                }
                if (!branch.current) void switchTo(branch.name);
              }}
              oncontextmenu={(event) => {
                event.preventDefault();
                branchMenu(branch, { x: event.clientX, y: event.clientY });
              }}
              onkeydown={(event) => {
                if (isContextKey(event)) {
                  event.preventDefault();
                  branchMenu(branch, pointFor(event.currentTarget));
                  return;
                }
                if (occupied && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault();
                  branchMenu(branch, pointFor(event.currentTarget));
                  return;
                }
                if (!branch.current && !occupied && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault();
                  void switchTo(branch.name);
                }
              }}
            >
              <span class="branch-row-icon" class:main={mainNames.has(branch.name)} title={mainNames.has(branch.name) ? "主干分支" : undefined}>
                <Icon name={mainNames.has(branch.name) ? "star" : branch.current ? "check-circle" : branch.remote ? "cloud" : occupied ? "folder" : "branch"} size={16} />
              </span>
              <div class="lr-main">
                <span class="lr-title">
                  <span title={branch.name}>{branch.name}</span>
                  {#if branch.merged}<span class="merged-badge" data-merged-branch role="img" aria-label="已合入主干" title={`已合入主干：${mergedNote(branch.remote)}`}><Icon name="check" size={10} /></span>{/if}
                  {#if isDefault(branch)}<span class="chip default-branch" data-default-branch>默认</span>{/if}
                  {#if branch.current}<span class="chip current">当前</span>{/if}
                  {#if track?.gone}<span class="chip warn" data-branch-gone title="配置的上游远程分支已删除">上游已删除</span>{/if}
                  {#if track && (track.ahead > 0 || track.behind > 0)}
                    <span
                      class="branch-row-sync"
                      data-branch-sync
                      title={`${track.ahead > 0 ? `领先上游 ${track.ahead} 个提交` : ""}${track.ahead > 0 && track.behind > 0 ? "，" : ""}${track.behind > 0 ? `落后上游 ${track.behind} 个提交` : ""}`}
                    >
                      {#if track.ahead > 0}<span class="branch-sync-ahead">↑{track.ahead}</span>{/if}
                      {#if track.behind > 0}<span class="branch-sync-behind">↓{track.behind}</span>{/if}
                    </span>
                  {/if}
                  {#if branch.worktree && !branch.current}
                    {@const wtMeta = worktreeMeta[branch.worktree]}
                    <span class="chip">其他工作区</span>
                    {#if wtMeta?.locked}
                      <span class="chip warn" data-worktree-locked={branch.worktree} title={wtMeta.lockReason ? `已锁定：${wtMeta.lockReason}` : "工作区已锁定"}>
                        <Icon name="lock" size={10} />已锁定
                      </span>
                    {/if}
                  {/if}

                </span>
                <span class="lr-sub">
                  {#if branch.upstream}上游 {branch.upstream}{:else if branch.worktree}工作区 {branch.worktree}{:else if branch.remote}远程跟踪分支{:else}仅存在于本地{/if}{#if branch.merged}<span class="lr-merged"> · 已合入{branch.remote ? (mergeBases.find((base) => base.includes("/")) ?? mergeBases[0] ?? "主干") : "主干"}</span>{/if}
                </span>
              </div>
              <span class="lr-actions">
                <button
                  type="button"
                  class="icon-btn sm"
                  aria-label={`${branch.name} 的更多操作`}
                  aria-haspopup="menu"
                  title="更多操作：新建、合并、重命名、复制、删除"
                  onclick={(event) => {
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    branchMenu(branch, { x: rect.right - 232, y: rect.bottom + 4 });
                  }}
                  onkeydown={keepRowKeys}
                >
                  <Icon name="more" size={14} />
                </button>
                {#if occupied && branch.worktree}
                  {@const removeReason = worktreeRemoveReason(branch.worktree)}
                  <!-- 占用中的分支删不掉；行尾的删除换成「删除它所在的工作区」，原因写在提示里。 -->
                  <button
                    type="button"
                    class="icon-btn sm danger"
                    aria-label={`删除工作区 ${worktreeName(branch.worktree)}`}
                    title={removeReason ?? (blocked ? (blockedReason ?? BUSY_REASON) : `删除工作区 ${branch.worktree}（分支和提交保留）`)}
                    disabled={blocked || Boolean(removeReason)}
                    onclick={(event) => {
                      event.stopPropagation();
                      requestDelete(branch);
                    }}
                    onkeydown={keepRowKeys}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                {:else if !branch.current}
                  <button
                    type="button"
                    class="icon-btn sm danger"
                    aria-label={branch.remote ? `删除远程 ${branch.name}` : `删除 ${branch.name}`}
                    title={branch.remote ? "删除远程分支" : "删除本地分支"}
                    disabled={blocked}
                    onclick={(event) => {
                      event.stopPropagation();
                      requestDelete(branch);
                    }}
                    onkeydown={keepRowKeys}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                {/if}
              </span>
            </div>
          {/snippet}
          {#each buckets.top as branch (branch.name)}
            {@render branchRow(branch)}
          {/each}
          {#each buckets.groups as group (group.prefix)}
            {@const open = groupOpen(group.prefix, group.branches)}
            {@const mergedCount = group.branches.filter((branch) => branch.merged).length}
            <button
              type="button"
              class="branch-group"
              data-branch-group={group.prefix}
              aria-expanded={open}
              aria-label={`${open ? "收起" : "展开"}分组 ${group.prefix}`}
              onclick={() => toggleGroup(group.prefix, group.branches)}
            >
              <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
              <span>{group.prefix}</span>
              <span class="count">{group.branches.length}</span>
              {#if mergedCount > 0}<span class="branch-group-merged" data-group-merged={mergedCount} title={`其中 ${mergedCount} 个已合入主干，删除不会丢失提交`}><Icon name="check" size={10} />{mergedCount}</span>{/if}
            </button>
            {#if open}
              {#each group.branches as branch (branch.name)}
                {@render branchRow(branch)}
              {/each}
            {/if}
          {/each}
        {/if}
      </div>

      {#if renaming}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="callout branch-rename" data-branch-rename onkeydown={onPromptKey}>
          <Icon name="pencil" size={15} />
          <div class="callout-body">
            <label class="label" for="branch-rename">重命名本地分支 {renaming.name}</label>
            <div class="row">
              <input
                id="branch-rename"
                class="input"
                bind:this={renameInput}
                bind:value={renaming.value}
                autocomplete="off"
                spellcheck="false"
                readonly={writing}
                onkeydown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void confirmRename();
                  }
                }}
              />
              <button type="button" class="btn btn-secondary btn-sm" title={writing ? BUSY_REASON : undefined} disabled={writing} onclick={cancelPrompt}>取消</button>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                title={blocked ? BUSY_REASON : renaming.value.trim().length === 0 || renaming.value.trim() === renaming.name ? "先填写新的分支名称" : undefined}
                disabled={blocked || renaming.value.trim().length === 0 || renaming.value.trim() === renaming.name}
                onclick={() => {
                  renameInput?.focus();
                  void confirmRename();
                }}
              >确认重命名</button>
            </div>
            <p class="hint">只改本地分支名；已关联的上游配置随之保留，远程上的同名分支不会改动。</p>
          </div>
        </div>
      {/if}

    {/if}
    {#if stashSwitch}
      {@const flow = stashSwitch}
      {@const preview = flow.preview}
      {@const emptyPreview = Boolean(preview && !preview.canSave)}
      {@const trackedCount = preview?.trackedCount ?? 0}
      {@const untrackedCount = preview?.untrackedCount ?? 0}
      {@const previewPaths = preview
        ? (flow.includeUntracked ? [...preview.trackedPaths, ...preview.untrackedPaths] : preview.trackedPaths)
        : []}
      <div class="branch-stash-switch" role="region" aria-label="临时保存改动并切换分支" data-stash-switch-card>
        {#if flow.conflictResult}
          {@const conflict = flow.conflictResult}
          <div class="branch-stash-head">
            <Icon name="alert" size={15} />
            <strong>已切换到 <code>{conflict.snapshot.branch.name ?? flow.displayTarget}</code>，带回改动出现冲突</strong>
          </div>
          <p class="branch-stash-desc">
            原临时保存记录 <code>{shortOid(conflict.stashOid)}</code> 已保留，不会丢弃你的改动。
          </p>
          {#if conflict.conflictPaths.length > 0}
            <ul class="branch-stash-paths" aria-label="带回冲突文件">
              {#each conflict.conflictPaths.slice(0, 8) as path (path)}
                <li class="truncate" title={path}>{path}</li>
              {/each}
              {#if conflict.conflictPaths.length > 8}
                <li class="more">还有 {conflict.conflictPaths.length - 8} 个冲突文件…</li>
              {/if}
            </ul>
          {/if}
          <div class="branch-stash-actions">
            {#if onOpenMerge}
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-stash-switch-resolve
                onclick={() => {
                  stashSwitch = null;
                  onClose();
                  onOpenMerge?.();
                }}
              >
                <Icon name="merge" size={13} />打开冲突解决
              </button>
            {/if}
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => { stashSwitch = null; onClose(); }}>关闭</button>
          </div>
        {:else}
          <div class="branch-stash-head">
            <Icon name="archive" size={15} />
            <strong>临时保存改动并切换到 <code>{flow.displayTarget}</code></strong>
          </div>
          <p class="branch-stash-desc">{flow.reason}</p>
          {#if !canStashSwitch}
            <div class="callout warn" role="status" data-stash-switch-unsupported>
              <Icon name="alert" size={14} />
              <span>当前 SSH 远端组件版本过旧，缺少「临时保存并切换」能力，请先升级远端组件。</span>
            </div>
          {/if}
          {#if flow.loadingPreview}
            <p class="branch-stash-meta" role="status"><span class="spinner"></span>正在统计受影响改动…</p>
          {:else if preview}
            <p class="branch-stash-meta" data-stash-switch-counts>
              受影响改动：已跟踪 <strong>{trackedCount}</strong> 个{#if untrackedCount > 0}，未跟踪 <strong>{untrackedCount}</strong> 个{/if}
            </p>
            {#if previewPaths.length > 0}
              <ul class="branch-stash-paths" aria-label="受影响文件">
                {#each previewPaths.slice(0, 6) as path (path)}
                  <li class="truncate" title={path}>{path}</li>
                {/each}
                {#if previewPaths.length > 6}
                  <li class="more">还有 {previewPaths.length - 6} 个文件…</li>
                {/if}
              </ul>
            {/if}
          {/if}
          {#if flow.previewError}
            <p class="branch-stash-meta">预览提示：{flow.previewError}</p>
          {/if}
          {#if untrackedCount > 0 || flow.untrackedConflictHint}
            <label class="branch-stash-check">
              <input
                type="checkbox"
                class="checkbox"
                data-stash-switch-untracked
                checked={flow.includeUntracked}
                disabled={writing || !canStashSwitch}
                title={!canStashSwitch ? "请先升级 SSH 远端组件以启用临时保存并切换" : writing ? BUSY_REASON : "是否将未跟踪文件一并临时保存"}
                onchange={(event) => toggleStashUntracked(event.currentTarget.checked)}
              />
              <span>
                包含未跟踪文件{#if untrackedCount > 0}（{untrackedCount} 个）{/if}
                {#if flow.untrackedConflictHint}<small>检测到未跟踪文件冲突，已默认勾选</small>{/if}
              </span>
            </label>
          {/if}
          <div class="branch-stash-modes" role="radiogroup" aria-label="临时保存并切换方式">
            <label class="branch-stash-mode" class:selected={flow.mode === "keep"}>
              <input
                type="radio"
                name="dialog-stash-mode"
                value="keep"
                data-stash-switch-mode="keep"
                checked={flow.mode === "keep"}
                disabled={writing || !canStashSwitch}
                title={!canStashSwitch ? "请先升级 SSH 远端组件以启用临时保存并切换" : writing ? BUSY_REASON : "临时保存改动并切换，改动留在临时保存列表中"}
                onchange={() => { if (stashSwitch) stashSwitch = { ...stashSwitch, mode: "keep" }; }}
              />
              <span>
                <strong>临时保存并切换（改动留在列表中）</strong>
                <small>切换后工作区干净，可在临时保存中随时取回</small>
              </span>
            </label>
            <label class="branch-stash-mode" class:selected={flow.mode === "apply"}>
              <input
                type="radio"
                name="dialog-stash-mode"
                value="apply"
                data-stash-switch-mode="apply"
                checked={flow.mode === "apply"}
                disabled={writing || !canStashSwitch}
                title={!canStashSwitch ? "请先升级 SSH 远端组件以启用临时保存并切换" : writing ? BUSY_REASON : "临时保存、切换并尝试将改动带回目标分支"}
                onchange={() => { if (stashSwitch) stashSwitch = { ...stashSwitch, mode: "apply" }; }}
              />
              <span>
                <strong>临时保存、切换并尝试带回改动</strong>
                <small>切完后自动恢复改动；若发生冲突将保留原临时保存记录并提示解决</small>
              </span>
            </label>
          </div>
          {#if flow.staleNotice}
            <div class="callout warn" role="alert" data-stash-switch-stale>
              <Icon name="alert" size={14} />
              <span>{flow.staleNotice}</span>
            </div>
          {/if}
          <div class="branch-stash-actions">
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-stash-switch-confirm
              disabled={blocked || flow.loadingPreview || !canStashSwitch || emptyPreview}
              title={!canStashSwitch
                ? "请先升级 SSH 远端组件以启用临时保存并切换"
                : emptyPreview
                  ? (untrackedCount > 0 && !flow.includeUntracked
                    ? "当前仅有未跟踪改动，请勾选「包含未跟踪文件」后再临时保存并切换"
                    : "当前没有可临时保存的工作区改动")
                  : blocked
                    ? (blockedReason ?? BUSY_REASON)
                    : (flow.mode === "apply" ? "临时保存改动、切换分支并尝试带回改动" : "临时保存改动并切换分支")}
              onclick={() => void confirmStashSwitch()}
            >
              {#if writing}<span class="spinner"></span>{:else}<Icon name="archive" size={13} />{/if}
              {flow.mode === "apply" ? "临时保存并带回改动" : "临时保存并切换"}
            </button>
            <button type="button" class="btn btn-secondary btn-sm" data-stash-switch-cancel disabled={writing} title={writing ? BUSY_REASON : "取消临时保存并切换"} onclick={cancelStashSwitch}>取消</button>
          </div>
        {/if}
      </div>
    {/if}
    {#if errorText}
      <div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{errorText}</span></div>
    {/if}
    {#if mismatch && errorText}
      {@const info = mismatch}
      <div class="branch-mismatch-actions">
        <span>可以用新的本地名检出 <code>{info.remote}</code>，原来的 <code>{info.local}</code> 不受影响。</span>
        <button type="button" class="btn btn-primary btn-sm" disabled={blocked} title={blocked ? (blockedReason ?? BUSY_REASON) : `新建本地分支 ${info.suggested} 并跟踪 ${info.remote}`} onclick={() => void trackAs(info.remote, info.suggested)}><Icon name="branch" size={13} />检出为 {info.suggested}</button>
      </div>
    {/if}
  </div>
  {#if menu}
    <ContextMenu request={menu} onClose={() => (menu = null)} />
  {/if}
  {#if confirmDelete && deletePrompt}
    {@const target = confirmDelete}
    <ConfirmDialog
      title={deletePrompt.title}
      titleId="branch-delete-title"
      message={deletePrompt.message}
      targets={deletePrompt.targets}
      targetsLabel="要删除的分支"
      notes={deletePrompt.notes}
      confirmLabel={deletePrompt.confirm}
      confirmIcon="trash"
      busy={writing}
      confirmBlocked={blocked && !writing ? (blockedReason ?? BUSY_REASON) : null}
      focusKey={target.force}
      impact="branch-delete"
      onConfirm={() => void confirmRemoval()}
      onCancel={cancelPrompt}
      onAbort={removalRemote ? abortRemoval : undefined}
      aborting={abortingRemoval}
    >
      {#if target.kind === "local" && target.twin}
        <label class="confirm-option">
          <input type="checkbox" class="checkbox" bind:checked={alsoRemote} title={writing ? BUSY_REASON : undefined} disabled={writing} />
          <span>同时删除远程分支 <code>{target.twin.full}</code><small>本地和远程同名；勾选后也会从远程移除，其他协作者将看不到它</small></span>
        </label>
      {/if}
    </ConfirmDialog>
  {/if}
  {#if worktreePrompt}
    {@const prompt = worktreePrompt}
    <ConfirmDialog
      title={prompt.force ? "强制删除工作区" : "删除工作区"}
      titleId="branch-worktree-remove-title"
      message={prompt.force
        ? "这个工作区里有未提交的改动或未跟踪文件。强制删除会把它们一起删掉。"
        : `删除分支 ${prompt.branch.name} 所在的工作区目录？`}
      targets={[{ icon: "folder", name: worktreeName(prompt.path), detail: prompt.path, tag: prompt.branch.name, tagTone: "info" }]}
      targetsLabel="要删除的工作区"
      notes={[
        ...(prompt.force ? [{ tone: "warn" as const, text: "未提交的改动和未跟踪文件会被永久删除，本应用不能恢复。" }] : []),
        ...(alsoDeleteRemote && remoteTwin(prompt.branch)
          ? [{ tone: "warn" as const, text: `远程分支 ${remoteTwin(prompt.branch)?.full} 会从远程移除，其他协作者也将看不到它。` }]
          : []),
        alsoDeleteBranch
          ? { tone: "info" as const, text: `随后删除本地分支 ${prompt.branch.name}；它有未合入的提交时，会再次确认是否仍然删除分支。` }
          : { tone: "ok" as const, text: `分支 ${prompt.branch.name} 和已有提交都保留在仓库里，可以随时重新检出。` },
        { tone: "info" as const, text: "锁定的工作区受保护，不会被删除。" },
      ]}
      confirmLabel={prompt.force ? "强制删除" : alsoDeleteBranch || (alsoDeleteRemote && remoteTwin(prompt.branch)) ? "删除工作区和分支" : "删除工作区"}
      confirmIcon="trash"
      busy={writing}
      error={prompt.error}
      confirmBlocked={blocked && !writing ? (blockedReason ?? BUSY_REASON)
        : isRemoteRepositoryKey(opened.summary.path) && !prompt.preview
          ? (worktreePreviewBusy ? "正在读取远端工作区预览。" : "请重新读取远端工作区预览。")
          : null}
      focusKey={prompt.force}
      impact="worktree-remove"
      onConfirm={() => void confirmRemoveWorktree()}
      onCancel={cancelWorktreePrompt}
    >
      {#if !prompt.branch.remote}
        {@const twin = remoteTwin(prompt.branch)}
        {@const twinRecord = twin ? branches.find((item) => item.remote && item.name === twin.full) : undefined}
        <label class="confirm-option">
          <input type="checkbox" class="checkbox" bind:checked={alsoDeleteBranch} title={writing ? BUSY_REASON : undefined} disabled={writing} />
          <span>同时删除本地分支 <code>{prompt.branch.name}</code>{#if prompt.branch.merged}<em class="confirm-option-tag ok">已合入主干</em>{/if}<small>有未合入的提交时，会再次确认是否仍然删除分支</small></span>
        </label>
        {#if twin}
          <label class="confirm-option">
            <input type="checkbox" class="checkbox" bind:checked={alsoDeleteRemote} title={writing ? BUSY_REASON : undefined} disabled={writing} />
            <span>同时删除远程分支 <code>{twin.full}</code>{#if twinRecord?.merged}<em class="confirm-option-tag ok">已合入主干</em>{:else}<em class="confirm-option-tag warn">未合入</em>{/if}<small>从远程移除后其他协作者也将看不到它；不会强行推送</small></span>
          </label>
        {/if}
      {/if}
    </ConfirmDialog>
  {/if}
  {#if prunePrompt}
    <Modal
      title="清理失效工作区记录"
      titleId="worktree-prune-title"
      icon="trash"
      size="md"
      description="预览将被移除的失效附属工作区记录，确认后才执行清理。"
      locked={writing}
      lockedAction="清理工作区"
      onClose={() => { if (!writing) prunePrompt = null; }}
    >
      <div class="worktree-prune-body" data-worktree-prune-dialog>
        {#if prunePrompt.loading}
          <p class="hint" role="status"><span class="spinner"></span>正在检查失效工作区记录…</p>
        {:else if prunePrompt.error}
          <div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{prunePrompt.error}</span></div>
        {:else if prunePrompt.preview && prunePrompt.preview.entries.length === 0}
          <div class="callout ok" role="status">
            <Icon name="check-circle" size={15} />
            <span>{prunePrompt.preview.note || "没有失效的工作区记录，无需清理。"}</span>
          </div>
        {:else if prunePrompt.preview}
          <p class="hint">{prunePrompt.preview.note || `发现 ${prunePrompt.preview.entries.length} 条失效工作区记录：`}</p>
          <ul class="worktree-prune-list" aria-label="将被清理的失效工作区记录">
            {#each prunePrompt.preview.entries as entry (entry.path)}
              <li>
                <code class="truncate" title={entry.path}>{entry.path}</code>
                <span class="hint">{entry.reason}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
      {#snippet footer()}
        <span class="spacer"></span>
        <button type="button" class="btn btn-secondary" title={writing ? BUSY_REASON : undefined} disabled={writing} onclick={() => (prunePrompt = null)}>关闭</button>
        {#if prunePrompt?.preview && prunePrompt.preview.entries.length > 0}
          <button
            type="button"
            class="btn btn-danger"
            data-worktree-prune-confirm
            title={blocked ? BUSY_REASON : "移除上述失效工作区的元数据记录"}
            disabled={blocked}
            onclick={() => void confirmPruneWorktrees()}
          >
            {#if writing}<span class="spinner"></span>{:else}<Icon name="trash" size={14} />{/if}
            确认清理（{prunePrompt.preview.entries.length}）
          </button>
        {/if}
      {/snippet}
    </Modal>
  {/if}
  {#if lockPrompt}
    <Modal
      title="锁定工作区"
      titleId="worktree-lock-title"
      icon="alert"
      size="sm"
      description={`锁定工作区 ${worktreeName(lockPrompt.path)}，防止误删或被自动清理。`}
      locked={writing}
      lockedAction="锁定工作区"
      onClose={() => { if (!writing) lockPrompt = null; }}
    >
      <form
        class="worktree-lock-form"
        data-worktree-lock-form
        onsubmit={(event) => {
          event.preventDefault();
          void confirmLockWorktree();
        }}
      >
        <div class="form-group">
          <label class="label" for="worktree-lock-reason">锁定原因（可选）</label>
          <input
            id="worktree-lock-reason"
            class="input"
            aria-label="锁定原因（可选）"
            placeholder="例如：正在进行长期发布验证"
            bind:this={lockReasonInput}
            value={lockPrompt.reason}
            title={writing ? BUSY_REASON : undefined}
            disabled={writing}
            oninput={(event) => {
              if (lockPrompt) lockPrompt = { ...lockPrompt, reason: (event.currentTarget as HTMLInputElement).value, error: null };
            }}
          />
        </div>
        {#if lockPrompt.error}
          <div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{lockPrompt.error}</span></div>
        {/if}
        <div class="create-form-actions">
          <button type="button" class="btn btn-secondary" title={writing ? BUSY_REASON : undefined} disabled={writing} onclick={() => (lockPrompt = null)}>取消</button>
          <button type="submit" class="btn btn-primary" title={blocked ? BUSY_REASON : undefined} disabled={blocked}>
            {#if writing}<span class="spinner"></span>{:else}<Icon name="lock" size={14} />{/if}
            确认锁定
          </button>
        </div>
      </form>
    </Modal>
  {/if}
  {#if cleanupModal}
    {@const cleanup = cleanupModal}
    {@const mergedCandidateCount = selectMergedCleanupNames(cleanup.candidates).length}
    {@const goneCandidateCount = selectGoneCleanupNames(cleanup.candidates).length}
    {@const cleanupSummary = summarizeBranchCleanup(cleanup.results)}
    <Modal
      title="清理本地分支"
      titleId="branch-cleanup-title"
      icon="eraser"
      size="md"
      description="仅以安全方式删除所选本地分支（不强制删除，也不会删除远程分支）。"
      locked={cleanupBusy}
      lockedAction="清理本地分支"
      onClose={closeCleanupModal}
    >
      <div class="branch-cleanup-body" data-branch-cleanup-dialog>
        {#if cleanup.phase === "preview"}
          {#if cleanup.excluded.current.length > 0 || cleanup.excluded.main.length > 0 || cleanup.excluded.worktree.length > 0}
            <div class="callout info branch-cleanup-protected" data-branch-cleanup-excluded>
              <Icon name="info" size={15} />
              <div class="callout-body">
                <strong>以下受保护分支已自动排除，不可在批量清理中删除：</strong>
                <ul class="branch-cleanup-excluded-list">
                  {#if cleanup.excluded.current.length > 0}
                    <li>当前检出分支：{cleanup.excluded.current.map((b) => b.name).join("、")}</li>
                  {/if}
                  {#if cleanup.excluded.main.length > 0}
                    <li>默认/主干分支：{cleanup.excluded.main.map((b) => b.name).join("、")}</li>
                  {/if}
                  {#if cleanup.excluded.worktree.length > 0}
                    <li>工作区占用分支：{cleanup.excluded.worktree.map((b) => b.name).join("、")}</li>
                  {/if}
                </ul>
              </div>
            </div>
          {/if}

          {#if cleanup.candidates.length === 0}
            <div class="callout ok" role="status" data-branch-cleanup-empty>
              <Icon name="check-circle" size={15} />
              <span>当前没有可清理的其他本地分支。</span>
            </div>
          {:else}
            <div class="branch-cleanup-presets" role="group" aria-label="快捷勾选预设">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-cleanup-preset="merged"
                disabled={mergedCandidateCount === 0}
                title={mergedCandidateCount === 0 ? "没有已合入主干的候选分支" : `勾选全部 ${mergedCandidateCount} 个已合并分支`}
                onclick={() => applyCleanupPreset("merged")}
              >
                勾选全部已合并{#if mergedCandidateCount > 0}（{mergedCandidateCount}）{/if}
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-cleanup-preset="gone"
                disabled={goneCandidateCount === 0}
                title={goneCandidateCount === 0 ? "没有上游已删除的候选分支" : `勾选全部 ${goneCandidateCount} 个上游已删除分支`}
                onclick={() => applyCleanupPreset("gone")}
              >
                勾选全部上游已删除{#if goneCandidateCount > 0}（{goneCandidateCount}）{/if}
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-cleanup-preset="clear"
                disabled={cleanup.selected.length === 0}
                title={cleanup.selected.length === 0 ? "当前没有已勾选的分支" : "清空全部勾选"}
                onclick={() => applyCleanupPreset("clear")}
              >
                清空选择
              </button>
              <span class="spacer"></span>
              <span class="hint">已选 {cleanup.selected.length} / {cleanup.candidates.length}</span>
            </div>

            <ul class="branch-cleanup-list" aria-label="可清理的本地分支" data-branch-cleanup-candidates>
              {#each cleanup.candidates as candidate (candidate.name)}
                <li>
                  <label class="branch-cleanup-row" data-branch-cleanup-row={candidate.name}>
                    <input
                      type="checkbox"
                      class="checkbox"
                      data-branch-cleanup-item={candidate.name}
                      checked={cleanup.selected.includes(candidate.name)}
                      onchange={(event) => toggleCleanupCandidate(candidate.name, (event.currentTarget as HTMLInputElement).checked)}
                    />
                    <span class="branch-cleanup-info">
                      <span class="branch-cleanup-head">
                        <code class="branch-cleanup-name">{candidate.name}</code>
                        {#if candidate.targetOid}
                          <span class="mono branch-cleanup-oid" title={candidate.targetOid}>{shortOid(candidate.targetOid)}</span>
                        {/if}
                        {#if candidate.merged}
                          <span class="chip ok">已合入主干</span>
                        {/if}
                        {#if candidate.gone}
                          <span class="chip warn">上游已删除</span>
                        {/if}
                        {#if candidate.ahead > 0 || candidate.behind > 0}
                          <span class="branch-row-sync">
                            {#if candidate.ahead > 0}<span class="branch-sync-ahead">↑{candidate.ahead}</span>{/if}
                            {#if candidate.behind > 0}<span class="branch-sync-behind">↓{candidate.behind}</span>{/if}
                          </span>
                        {/if}
                      </span>
                      {#if candidate.upstream && !candidate.gone}
                        <small class="hint">上游 {candidate.upstream}</small>
                      {/if}
                      {#if candidate.unmergedGoneWarning}
                        <small class="branch-cleanup-warn" data-branch-cleanup-unmerged-warning={candidate.name}>
                          含未合入提交，默认安全删除将拦截
                        </small>
                      {/if}
                    </span>
                  </label>
                </li>
              {/each}
            </ul>

            <p class="hint branch-cleanup-foot-note">
              将按顺序执行本地安全删除（不会强制删除未合入分支，也不会删除任何远程分支）。
            </p>
          {/if}
        {:else if cleanup.phase === "running"}
          <div class="callout info" role="status" data-branch-cleanup-progress>
            <span class="spinner"></span>
            <div class="callout-body">
              <strong>
                正在清理本地分支（{cleanup.progress.done} / {cleanup.progress.total}）
              </strong>
              {#if cleanup.progress.currentName}
                <p class="hint">当前正在处理：<code>{cleanup.progress.currentName}</code></p>
              {/if}
              {#if cleanup.cancelling}
                <p class="hint">正在等待当前分支完成并停止剩余任务…</p>
              {/if}
            </div>
          </div>
          {#if cleanup.results.length > 0}
            <ul class="branch-cleanup-results" aria-label="已完成结果">
              {#each cleanup.results as item (item.name)}
                <li class="branch-cleanup-result" data-branch-cleanup-result={item.name} data-status={item.status}>
                  <Icon name={item.status === "ok" ? "check" : item.status === "failed" ? "alert-circle" : "minus"} size={12} />
                  <span class="branch-cleanup-result-text">
                    <code>{item.name}</code>
                    <span class="hint">：{item.status === "ok" ? "已删除" : (item.reason ?? "失败")}</span>
                  </span>
                </li>
              {/each}
            </ul>
          {/if}
        {:else}
          <div
            class={`callout ${cleanupSummary.failed > 0 || cleanupSummary.cancelled > 0 ? "warn" : "ok"}`}
            role="status"
            data-branch-cleanup-summary
          >
            <Icon name={cleanupSummary.failed > 0 || cleanupSummary.cancelled > 0 ? "alert" : "check-circle"} size={15} />
            <span>
              清理完成：成功 {cleanupSummary.ok}，失败 {cleanupSummary.failed}{#if cleanupSummary.cancelled > 0}，已取消 {cleanupSummary.cancelled}{/if}。远程分支不受影响。
            </span>
          </div>
          <ul class="branch-cleanup-results" aria-label="分支清理结果" data-branch-cleanup-results>
            {#each cleanup.results as item (item.name)}
              <li class="branch-cleanup-result" data-branch-cleanup-result={item.name} data-status={item.status}>
                <Icon name={item.status === "ok" ? "check" : item.status === "failed" ? "alert-circle" : "minus"} size={13} />
                <span class="branch-cleanup-result-text">
                  <code>{item.name}</code>
                  <span class="branch-cleanup-result-reason">：{item.status === "ok" ? "已删除" : (item.reason ?? "删除失败")}</span>
                </span>
                {#if item.status === "failed"}
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-branch-cleanup-retry={item.name}
                    aria-label={`重试删除 ${item.name}`}
                    disabled={cleanup.retryingName !== null || blocked || operationActive}
                    title={operationActive ? `进行中的操作（${operation}）完成后才能重试` : blocked ? BUSY_REASON : `重新安全删除 ${item.name}`}
                    onclick={() => void retryCleanupItem(item.name)}
                  >
                    {#if cleanup.retryingName === item.name}<span class="spinner"></span>{:else}<Icon name="refresh" size={12} />{/if}
                    重试
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
      {#snippet footer()}
        <span class="spacer"></span>
        {#if cleanup.phase === "preview"}
          <button type="button" class="btn btn-secondary" data-branch-cleanup-cancel onclick={closeCleanupModal}>取消</button>
          {#if cleanup.candidates.length > 0}
            <button
              type="button"
              class="btn btn-danger"
              data-branch-cleanup-confirm
              disabled={cleanup.selected.length === 0 || blocked || operationActive}
              title={cleanup.selected.length === 0 ? "请先勾选要清理的本地分支" : operationActive ? `存在进行中的操作（${operation}）` : blocked ? BUSY_REASON : `安全删除所选 ${cleanup.selected.length} 个本地分支`}
              onclick={() => void startBranchCleanup()}
            >
              <Icon name="trash" size={14} />清理所选分支（{cleanup.selected.length}）
            </button>
          {/if}
        {:else if cleanup.phase === "running"}
          <button
            type="button"
            class="btn btn-secondary"
            data-branch-cleanup-abort
            disabled={cleanup.cancelling}
            title={cleanup.cancelling ? "正在等待当前分支完成并停止剩余任务" : "停止清理剩余未开始的分支"}
            onclick={cancelRunningCleanup}
          >
            {cleanup.cancelling ? "正在取消…" : "取消剩余"}
          </button>
        {:else}
          <button
            type="button"
            class="btn btn-primary"
            data-branch-cleanup-done
            disabled={cleanup.retryingName !== null}
            title={cleanup.retryingName !== null ? `正在重试删除 ${cleanup.retryingName}` : "关闭清理结果"}
            onclick={closeCleanupModal}
          >
            完成
          </button>
        {/if}
      {/snippet}
    </Modal>
  {/if}
  {#snippet footer()}
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" disabled={writeInFlight} title={writeInFlight ? "写入完成后才能关闭" : undefined} onclick={onClose}>关闭</button>
  {/snippet}
</Modal>

<style>
  .worktree-mode-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-4);
  }
  .worktree-mode-row button[aria-checked="true"] {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .worktree-prune-body,
  .worktree-lock-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .worktree-prune-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    max-height: 240px;
    overflow: auto;
  }
  .worktree-prune-list li {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    font-size: var(--text-xs);
  }
  .branch-stash-switch {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    padding: var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    font-size: var(--text-xs);
    color: var(--fg);
  }
  .branch-stash-head {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-sm);
    color: var(--fg);
  }
  .branch-stash-head code,
  .branch-stash-desc code {
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .branch-stash-desc,
  .branch-stash-meta {
    margin: 0;
    color: var(--fg-muted);
    line-height: var(--leading-normal);
  }
  .branch-stash-meta {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    flex-wrap: wrap;
  }
  .branch-stash-paths {
    margin: 0;
    padding: var(--space-6) var(--space-8);
    list-style: none;
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--border);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    max-height: 120px;
    overflow: auto;
  }
  .branch-stash-paths .more {
    font-family: var(--font);
    color: var(--fg-subtle);
  }
  .branch-stash-check {
    display: flex;
    align-items: flex-start;
    gap: var(--space-6);
    cursor: pointer;
    color: var(--fg);
  }
  .branch-stash-check small {
    display: block;
    color: var(--warning-text);
    font-size: var(--text-xs);
  }
  .branch-stash-modes {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: var(--space-8);
  }
  .branch-stash-mode {
    display: flex;
    align-items: flex-start;
    gap: var(--space-8);
    padding: var(--space-8);
    border-radius: var(--radius-sm);
    border: 1px solid var(--control-border);
    background: var(--surface);
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .branch-stash-mode.selected {
    border-color: var(--accent);
    background: var(--accent-softer);
  }
  .branch-stash-mode strong {
    display: block;
    font-size: var(--text-xs);
    color: var(--fg);
  }
  .branch-stash-mode small {
    display: block;
    color: var(--fg-subtle);
    line-height: var(--leading-normal);
  }
  .branch-stash-actions {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex-wrap: wrap;
  }
  .branch-status-filters {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
  }
  .branch-tracking-note {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    font-size: var(--text-xs);
  }
  .branch-row-sync {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    color: var(--fg-muted);
  }
  .branch-sync-ahead {
    color: var(--accent-text);
  }
  .branch-sync-behind {
    color: var(--warning-text);
  }
  .branch-cleanup-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .branch-cleanup-protected strong {
    display: block;
    margin-bottom: var(--space-4);
    font-size: var(--text-xs);
  }
  .branch-cleanup-excluded-list {
    margin: 0;
    padding-left: var(--space-16);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    font-size: var(--text-xs);
  }
  .branch-cleanup-presets {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
  }
  .branch-cleanup-list,
  .branch-cleanup-results {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    max-height: 260px;
    overflow: auto;
  }
  .branch-cleanup-row {
    display: flex;
    align-items: flex-start;
    gap: var(--space-8);
    padding: var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    cursor: pointer;
  }
  .branch-cleanup-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .branch-cleanup-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
  }
  .branch-cleanup-name {
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg);
  }
  .branch-cleanup-oid {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }
  .branch-cleanup-warn {
    color: var(--warning-text);
    font-size: var(--text-xs);
  }
  .branch-cleanup-foot-note {
    margin: 0;
  }
  .branch-cleanup-result {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    font-size: var(--text-xs);
  }
  .branch-cleanup-result[data-status="ok"] {
    color: var(--fg-muted);
  }
  .branch-cleanup-result[data-status="failed"] {
    color: var(--danger-text);
  }
  .branch-cleanup-result-text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .branch-cleanup-result-reason {
    color: var(--fg-muted);
  }
</style>
