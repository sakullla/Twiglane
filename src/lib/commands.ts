import { commitBlocker } from "./ui";
import type { DiffToolId } from "./diff";
import type { IconName } from "./icons";
import { effectiveShortcutLabel, registerShortcutCommandIds } from "./shortcut-bindings.svelte";
import type { CommandView, RecentRepo, TaskModal, Theme } from "./types";

/**
 * 动作注册表：标题栏、左栏、溢出菜单与命令面板都从这里取同一份 id、名称与可用性判断，
 * 四处只是同一条命令的不同入口，因此结果不会分叉（R11）。
 *
 * 本文件保持纯函数：它只描述「有哪些命令、什么时候可用」，
 * 真正执行由外壳的 runCommand(id) 决定。
 *
 * 排列约束：同一 group 的命令必须连续。命令面板按「组首次出现」的次序展开 DOM，
 * 组在注册表里交错排列会让 DOM 序与过滤序分叉（面板的方向键按后者移动），
 * 于是高亮与键盘焦点会指向不同条目。
 */
export type CommandGroup = "视图" | "提交" | "同步" | "任务" | "仓库" | "外观" | "界面";

export interface CommandState {
  hasRepo: boolean;
  /** 未开启实验工作台时无值。总览前台的 hasRepo 为 false，单独保留可返回的仓库。 */
  workbench?: {
    tabs: number;
    closed: number;
    canReturn: boolean;
    /** 当前激活仓库标签是否已固定（总览态或无活动仓库时省略）。 */
    activeTabPinned?: boolean;
    /** 当前可直接关闭的干净未固定标签数。 */
    cleanTabs?: number;
  };
  /** 覆盖常规工作区的视图，不沿用其文件选择、写入范围或搜索目标。 */
  surface?: "overview" | "stash" | "terminal" | "activity";
  surfaceSearchable?: boolean;
  refreshBlocked?: string | null;
  remoteWriteBlocker?: string | null;
  /** 当前视图；审查工作台里有任务范围时为 task。 */
  workspaceView: CommandView;
  /**
   * 审查工作台：是否存在审查目标（本地已接受来源或远程审查来源），以及完成栏两个动作的
   * 不可用原因（null 表示可用）。缺省时视为没有审查目标。
   */
  reviewWorkbench?: {
    available: boolean;
    feedbackReason: string | null;
    returnReason: string | null;
  } | null;
  taskModal: TaskModal | null;
  sidebarHidden: boolean;
  /** 实验性工作台可临时收起 Git 对象栏与文件栏。 */
  canFocusReading?: boolean;
  focusedReading?: boolean;
  writeLocked: boolean;
  /**
   * 仅指「有写操作在飞行中」（暂存、提交、同步等），不含「正在读取仓库」与「差异续读」。
   * 它只影响不可用原因的措辞，不再决定切换仓库是否可用。
   */
  writing: boolean;
  /** 有读取在飞行中（读取仓库或续读差异）：它只锁写动作，不锁切换仓库。 */
  reading: boolean;
  /**
   * 切换仓库会不会被外壳拒绝：等价于「有任意操作在飞行中」（写、克隆，或差异续读）。
   * 它是 openRecent 的执行 guard 与三个入口共用的唯一判定——只读整仓库时它仍为假，
   * 因为那时切换是「取消上一次读取」的文档化路径，外壳会取消旧读取再打开新仓库（R11）。
   */
  switchingBlocked: boolean;
  upstreamMissing: boolean;
  /** 安全强推入口：普通推送刚被拒绝，或本地与上游已分叉（R3）。缺省视为没有。 */
  forcePushAvailable?: boolean;
  /** 当前分支有名字（不是游离 HEAD、也不是还没有提交）：只有这时才能修改上游。 */
  upstreamEditable?: boolean;
  /** 仓库里有可以中止的合并、变基或拣选。 */
  mergeAbortable?: boolean;
  hasConflicts?: boolean;
  /** R3：仓库当前是否处于 Git Bisect 二分排查状态。 */
  bisectActive?: boolean;
  /** 当前仓库最近访问过的上一个本地分支（排除当前分支）；为空表示尚无记录。 */
  previousBranch?: string | null;
  /** 提交范围口径的已暂存文件数，与提交区 paths.length 同源。 */
  stagedCount: number;
  /** 是否开启了「允许空提交（--allow-empty）」：开启时暂存区为空且草稿非空即可提交。 */
  allowEmptyCommit?: boolean;
  /** 当前仓库是否为 SSH 远端仓库：为真时禁用仅限本机的外部工具入口。 */
  isRemoteRepo?: boolean;
  /** 「全部暂存」的精确目标：列表当前可见、未暂存且非冲突的文件路径。 */
  stageTargets: string[];
  /** 「全部取消暂存」的精确目标：列表当前可见、已暂存且非冲突的文件路径。 */
  unstageTargets: string[];
  /** 当前视图的上一个/下一个文件：null 表示这里没有文件可切，原因字段非空表示到头了。 */
  fileNav?: { prevReason: string | null; nextReason: string | null } | null;
  /**
   * 审查视图的连续审阅队列：未审阅导航与已看标记只在审查视图里存在，改动等其他视图为 null。
   * 命令面板、工作台按钮与快捷键都读这一份，禁用原因因此不会分叉。
   */
  review?: {
    prevReason: string | null;
    nextReason: string | null;
    /** 标记/撤销为什么不可用：没有选中文件或正在确认快照。 */
    toggleReason: string | null;
    /** 当前文件已审阅与否，决定命令标题是「标记」还是「撤销」。 */
    reviewed: boolean;
    remaining: number;
    total: number;
  } | null;
  /**
   * 整文件真实写入：改动视图作用于索引，任务净差异里暂存的是这个路径的真实工作区内容。
   * `side` 说明当前选中文件在真实状态里属于哪一侧，`none` 表示没有可写的真实改动。
   */
  /** otherSide：这个路径的另一侧是否也有真实改动，禁用原因据此指向用户选中的那一侧。 */
  fileStage?: { path: string | null; side: "staged" | "unstaged" | "none"; reason: string | null; otherSide?: boolean } | null;
  /** 当前差异提供的上一处/下一处改动。连续阅读可在文件之间跳转。 */
  hunkNav?: { prevReason: string | null; nextReason: string | null } | null;
  /** 当前差异收进「更多」的操作；缺少的项表示当前差异不支持。 */
  diffTools?: Partial<Record<DiffToolId, { reason: string | null; on?: boolean }>> | null;
  draft: string;
  theme: Theme;
  recentRepos: RecentRepo[];
  /** 当前打开的仓库路径：命令面板里标出「当前仓库」，切换命令仍可用于重新读取。 */
  currentRepoPath?: string | null;
  /** 改动视图当前选中的文件：「在文件树中显示」以它为目标。 */
  currentFilePath?: string | null;
  /** 设置里是否显示文件视图；缺省为显示。关闭时文件视图的入口都不可用。 */
  filesViewEnabled?: boolean;
  /** 设置里是否显示标签视图；缺省为显示（新用户默认开启，已有的显式设置由外壳传入）。 */
  tagsViewEnabled?: boolean;
  /**
   * 外部工具入口不可用的原因（未配置对应类别等）；远端仓库仍由 isRemoteRepo 判定。
   * 缺省视为可用（配置尚未读到时不猜测）。
   */
  externalEditorReason?: string | null;
  externalTerminalReason?: string | null;
  /** 忽略规则编辑不可用的原因（远端组件版本过旧）。 */
  ignoreRulesReason?: string | null;
  /**
   * 逐行追溯的目标：null 时给出原因（没有选中文件、远端仓库等）。open 表示面板已经打开，
   * 再执行一次就是关闭。
   */
  blame?: { open: boolean; reason: string | null } | null;
  /** 当前工作树的跨视图浏览记录，文件视图也使用其打开记录。 */
  fileHistory?: { backReason: string | null; forwardReason: string | null } | null;
  /** R6：当前仓库是否尚无任何提交（空仓库 / unborn HEAD）；缺省按已有提交处理。 */
  unbornHead?: boolean;
}

export interface CommandSpec {
  id: string;
  group: CommandGroup;
  title: string;
  /** 一行以内的补充说明，标题栏菜单与命令面板共用。 */
  hint: string;
  /**
   * 只参与命令面板过滤、不显示的检索词（例如切换仓库时带上仓库路径）。
   * 面板的过滤串是 title + group + keywords，界面文案仍只看 title 与 hint。
   */
  keywords?: string;
  /**
   * 命令面板选项上的一行弱化补充（不进可访问名称的主体判断）。
   * 只给需要区分的条目：同名仓库带路径，当前仓库带「当前仓库」。
   */
  detail?: string;
  shortcut?: string;
  available: (state: CommandState) => boolean;
  reason?: (state: CommandState) => string;
}

const hasRepo = (state: CommandState) => state.hasRepo;
const hasRepoReason = () => "先打开一个仓库";
/** 文件视图的入口：要有仓库，并且没在设置里关闭文件视图。 */
export const FILES_VIEW_OFF = "文件视图已在设置里关闭";
const filesAvailable = (state: CommandState) => state.hasRepo && state.filesViewEnabled !== false;
const filesReason = (state: CommandState) => (state.hasRepo ? FILES_VIEW_OFF : "先打开一个仓库");
/** 标签视图默认开启：要有仓库，并且没有在设置里关闭。 */
export const TAGS_VIEW_OFF = "标签视图已在设置里关闭";
const tagsAvailable = (state: CommandState) => state.hasRepo && state.tagsViewEnabled !== false;
const tagsReason = (state: CommandState) => (state.hasRepo ? TAGS_VIEW_OFF : "先打开一个仓库");
const idle = (state: CommandState) => !state.writeLocked;

/**
 * 忙碌原因：写与读分开说。
 * 以前一律报「正在写入」，可是差异续读、仓库读取期间写动作同样是灰的，
 * 把它们也说成「正在写入」会让 R11 的原因失真。
 */
function busyReason(state: CommandState): string {
  if (state.writing) return "正在写入，稍后再试";
  if (state.reading) return "正在读取，稍后再试";
  return "先等当前操作结束";
}

/** 有仓库 + 空闲才可用的命令：没仓库时说仓库，有仓库说在读还是在写。 */
const repoBusyReason = (state: CommandState) => (state.hasRepo ? busyReason(state) : "先打开一个仓库");

/**
 * 切换仓库的唯一判定（R11）：标题栏仓库弹层与命令面板都读它，
 * 外壳的 openRecent 也用同一个判定提前返回并说明原因，
 * 否则差异续读期间点下去什么都不发生。
 */
export const switchBlocked = (state: CommandState) => state.switchingBlocked;

/** 被拒的原因与外层一致：写操作说写入，差异续读说读取（R11 要求说清为什么）。 */
export const switchBlockedReason = (state: CommandState) => busyReason(state);

const commitReason = (state: CommandState) => {
  if (!state.hasRepo) return "先打开一个仓库";
  if (state.writeLocked) return busyReason(state);
  if (state.focusedReading) return "退出专注阅读后核对提交范围";
  return commitBlocker(state.draft, state.stagedCount, state.allowEmptyCommit, state.hasConflicts);
};
const canCommit = (state: CommandState) => !commitReason(state);

const EXTERNAL_TOOL_REMOTE_REASON = "外部本机工具仅支持本地仓库，SSH 远端仓库不可用";
const localToolAvailable = (state: CommandState) => hasRepo(state) && !state.isRemoteRepo;
const localToolReason = (state: CommandState) => (!state.hasRepo ? "先打开一个仓库" : EXTERNAL_TOOL_REMOTE_REASON);
/** 外部工具命令：本地仓库且已配置对应类别；未配置时说明去「外部工具设置」。 */
function externalToolCommand(field: "externalEditorReason" | "externalTerminalReason") {
  return {
    available: (state: CommandState) => localToolAvailable(state) && !state[field],
    reason: (state: CommandState) =>
      localToolAvailable(state) && state[field] ? `${state[field]}，可在「设置 → 外部工具」配置` : localToolReason(state),
  };
}

const NO_FILE_REASON = "先选择一个文件";
/** 审查工作台只在有审查目标时存在。 */
const NO_REVIEW_TARGET = "没有审查来源：可在本地发起工作区审阅，或从 Cliora 发起审查";
/** 只有改动视图与历史里的任务净差异有审阅队列；其它位置说明原因，而不是说「先选文件」。 */
const NO_REVIEW_QUEUE = "只在审查视图里可用";

/** 审阅队列只在审查视图里成立：别的视图即使带着旧值也不放行。 */
function reviewQueueOf(state: CommandState): NonNullable<CommandState["review"]> | null {
  return state.workspaceView === "task" && state.review ? state.review : null;
}
/** 整文件写入不可用的原因：没有选中、正在读写、或这一侧本来就没有可写的真实改动。 */
function fileStageReason(state: CommandState, action: "stage" | "unstage"): string {
  if (!state.hasRepo) return "先打开一个仓库";
  if (state.writeLocked) return busyReason(state);
  if (!state.fileStage?.path) {
    return state.workspaceView === "changes" || state.workspaceView === "task"
      ? NO_FILE_REASON
      : "改动视图或任务净差异里才能写入索引";
  }
  // 同一路径两侧都有改动时，原因必须指向用户选中的那一侧，否则另一侧明明有改动却被说成「没有改动」。
  const { side, otherSide } = state.fileStage;
  if (action === "stage") {
    if (side !== "staged") return "当前文件没有可暂存的真实改动";
    return otherSide ? "选中的是已暂存侧，要暂存请先选未暂存侧" : "当前文件没有可暂存的真实改动";
  }
  if (side !== "unstaged") return "当前文件没有已暂存的改动";
  return otherSide ? "选中的是未暂存侧，要取消暂存请先选已暂存侧" : "当前文件没有已暂存的改动";
}
const HUNK_ABSENT = "当前没有可跳转的改动块";

/** 与差异「更多」菜单同名的命令。activeReason 用于布局：已是当前布局时不重复执行。 */
function diffToolCommand(
  id: string, tool: DiffToolId, title: string, hint: string, absent: string, activeReason?: string,
): CommandSpec {
  const blocked = (state: CommandState): string | null => {
    if (!state.hasRepo) return "先打开一个仓库";
    const current = state.diffTools?.[tool];
    if (!current) return absent;
    return current.reason ?? (activeReason && current.on ? activeReason : null);
  };
  return { id, group: "视图", title, hint, available: (state) => blocked(state) === null, reason: (state) => blocked(state) ?? "" };
}

function hunkSide(state: CommandState, side: "prev" | "next"): { ok: boolean; reason: string } {
  if (!state.hasRepo) return { ok: false, reason: "先打开一个仓库" };
  const nav = state.hunkNav;
  if (!nav) return { ok: false, reason: HUNK_ABSENT };
  const reason = side === "prev" ? nav.prevReason : nav.nextReason;
  return { ok: reason === null, reason: reason ?? HUNK_ABSENT };
}

/** 视图与提交：主工作台的两个视图、提交范围、全部暂存/全部取消暂存与两种提交。 */
const VIEW_COMMANDS: CommandSpec[] = [
  {
    id: "view.changes",
    group: "视图",
    title: "改动",
    hint: "同屏看文件列表与差异",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "view.history",
    group: "视图",
    title: "提交历史",
    hint: "浏览提交，不改动工作区",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    /** 与左栏切换条同序：改动 1、历史 2、文件 3，面板里不再出现与快捷键错位的顺序。 */
    id: "view.files",
    group: "视图",
    title: "文件",
    hint: "按目录浏览仓库中的文件，只读预览内容",
    available: filesAvailable,
    reason: filesReason,
  },
  {
    /** 审查工作台：排在第四位，只在有审查目标时可用。 */
    id: "view.review",
    group: "视图",
    title: "审查",
    hint: "打开审查工作台：逐文件检视改动与批注",
    available: (state) => hasRepo(state) && Boolean(state.reviewWorkbench?.available),
    reason: (state) => (state.hasRepo ? NO_REVIEW_TARGET : "先打开一个仓库"),
  },
  {
    /** 标签：左栏列出全部标签，右侧看详情与操作；切换条上紧跟「文件」，快捷键与面板顺序排第五（Mod+5）。 */
    id: "view.tags",
    group: "视图",
    title: "标签",
    hint: "在左栏列出全部标签，新建、推送、对比或删除",
    available: tagsAvailable,
    reason: tagsReason,
  },
  {
    id: "review.feedback",
    group: "视图",
    title: "送回意见",
    hint: "准备这批意见并打开 Cliora 预览；先在 Cliora 确认后才会发送",
    available: (state) => hasRepo(state) && Boolean(state.reviewWorkbench?.available) && state.reviewWorkbench?.feedbackReason === null,
    reason: (state) =>
      !state.hasRepo ? "先打开一个仓库" : !state.reviewWorkbench?.available ? NO_REVIEW_TARGET : (state.reviewWorkbench.feedbackReason ?? "当前不可用"),
  },
  {
    id: "review.return",
    group: "视图",
    title: "返回 Cliora",
    hint: "把 Git 结果与工作区状态带回 Cliora；不写 Git、不关闭来源",
    available: (state) => hasRepo(state) && Boolean(state.reviewWorkbench?.available) && state.reviewWorkbench?.returnReason === null,
    reason: (state) =>
      !state.hasRepo ? "先打开一个仓库" : !state.reviewWorkbench?.available ? NO_REVIEW_TARGET : (state.reviewWorkbench.returnReason ?? "当前不可用"),
  },
  {
    id: "file.prev",
    group: "视图",
    title: "上一个文件",
    hint: "按列表顺序切到上一个文件，多选时在选中文件之间切换",
    available: (state) => hasRepo(state) && Boolean(state.fileNav) && !state.fileNav?.prevReason,
    reason: (state) => (state.hasRepo ? (state.fileNav?.prevReason ?? NO_FILE_REASON) : "先打开一个仓库"),
  },
  {
    id: "file.next",
    group: "视图",
    title: "下一个文件",
    hint: "按列表顺序切到下一个文件，多选时在选中文件之间切换",
    available: (state) => hasRepo(state) && Boolean(state.fileNav) && !state.fileNav?.nextReason,
    reason: (state) => (state.hasRepo ? (state.fileNav?.nextReason ?? NO_FILE_REASON) : "先打开一个仓库"),
  },
  {
    id: "review.prev",
    group: "视图",
    title: "上一个未看文件",
    hint: "审查视图里只在未看文件之间往回走；到队首停下，不循环",
    available: (state) => hasRepo(state) && reviewQueueOf(state) !== null && !state.review?.prevReason,
    reason: (state) => {
      if (!state.hasRepo) return "先打开一个仓库";
      const review = reviewQueueOf(state);
      return review ? (review.prevReason ?? NO_FILE_REASON) : NO_REVIEW_QUEUE;
    },
  },
  {
    id: "review.next",
    group: "视图",
    title: "下一个未看文件",
    hint: "审查视图里只在未看文件之间往前走；到队尾说明没有更多，不循环",
    available: (state) => hasRepo(state) && reviewQueueOf(state) !== null && !state.review?.nextReason,
    reason: (state) => {
      if (!state.hasRepo) return "先打开一个仓库";
      const review = reviewQueueOf(state);
      return review ? (review.nextReason ?? NO_FILE_REASON) : NO_REVIEW_QUEUE;
    },
  },
  {
    id: "review.toggle",
    group: "视图",
    title: "标记/取消已看",
    hint: "审查视图里标记当前文件已看：先确认文件的当前完整快照，折叠后跳到下一个未看文件；只改变本地阅读记录，不暂存、不提交",
    available: (state) => hasRepo(state) && reviewQueueOf(state) !== null && !state.review?.toggleReason,
    reason: (state) => {
      if (!state.hasRepo) return "先打开一个仓库";
      const review = reviewQueueOf(state);
      return review ? (review.toggleReason ?? NO_FILE_REASON) : NO_REVIEW_QUEUE;
    },
  },
  {
    id: "diff.hunk.prev",
    group: "视图",
    title: "上一处改动",
    hint: "滚到当前差异里上一处改动块的开头",
    available: (state) => hunkSide(state, "prev").ok,
    reason: (state) => hunkSide(state, "prev").reason,
  },
  {
    id: "diff.hunk.next",
    group: "视图",
    title: "下一处改动",
    hint: "滚到当前差异里下一处改动块的开头",
    available: (state) => hunkSide(state, "next").ok,
    reason: (state) => hunkSide(state, "next").reason,
  },
  diffToolCommand("diff.layout.unified", "unified", "统一视图显示差异", "删除与新增上下排列，选择会被记住", "当前没有可切换布局的文本差异", "已经是统一视图"),
  diffToolCommand("diff.layout.split", "split", "并排视图显示差异", "改动前后左右对照，选择会被记住", "当前没有可切换布局的文本差异", "已经是并排视图"),
  diffToolCommand("diff.wrap", "wrap", "切换差异自动换行", "长行在视口内折行，选择会被记住", "当前没有可换行的文本差异"),
  diffToolCommand("diff.pickLines", "pick", "选择差异行", "选中新增或删除行后单独暂存或放弃，再次执行退出", "当前差异不支持选择行"),
  diffToolCommand("diff.edit", "edit", "编辑当前差异的文件", "在文件视图里编辑工作区文件，不暂存、不提交", "当前差异没有可编辑的工作区文件"),
  diffToolCommand("diff.readDocument", "read", "阅读当前文档", "按版本阅读 Markdown 正文", "当前差异不是可阅读的文档"),
  {
    id: "view.find",
    group: "视图",
    title: "聚焦搜索",
    hint: "把焦点放到当前视图的搜索框",
    available: (state) => state.surfaceSearchable !== false,
    reason: () => "当前页面没有可搜索的列表",
  },
  {
    /** 路径快速打开与全文搜索是两个入口：一个只查路径，一个查工作区文本。 */
    id: "files.quickOpen",
    group: "视图",
    title: "按路径打开文件",
    hint: "输入路径片段，在文件视图里直接打开这个文件",
    available: filesAvailable,
    reason: filesReason,
  },
  {
    id: "files.search",
    group: "视图",
    title: "全仓库搜索",
    hint: "搜索文件内容：在工作区文本里查找固定字符串，结果按文件分组",
    available: filesAvailable,
    reason: filesReason,
  },
  {
    id: "file.reveal",
    group: "视图",
    title: "在文件树中显示",
    hint: "展开目录并定位到改动列表里选中的文件",
    available: (state) => filesAvailable(state) && Boolean(state.currentFilePath),
    reason: (state) => (filesAvailable(state) ? "先在改动里选择一个文件" : filesReason(state)),
  },
  {
    id: "file.blame",
    group: "视图",
    title: "逐行追溯",
    hint: "当前文件的每一行最后由哪个提交写入：作者、时间、提交说明，可继续追溯此前版本；再执行一次关闭",
    available: (state) => state.hasRepo && Boolean(state.blame) && (state.blame?.open === true || state.blame?.reason === null),
    reason: (state) => (!state.hasRepo ? "先打开一个仓库" : state.blame?.reason ?? "先选中一个文件"),
  },
  {
    id: "file.back",
    group: "视图",
    title: "后退",
    hint: "回到上一个浏览位置（改动、历史、文件或追溯）",
    available: (state) => state.hasRepo && Boolean(state.fileHistory) && !state.fileHistory?.backReason,
    reason: (state) => !state.hasRepo ? "先打开一个仓库" : state.fileHistory?.backReason ?? "当前视图没有浏览记录",
  },
  {
    id: "file.forward",
    group: "视图",
    title: "前进",
    hint: "前往下一个浏览位置（改动、历史、文件或追溯）",
    available: (state) => state.hasRepo && Boolean(state.fileHistory) && !state.fileHistory?.forwardReason,
    reason: (state) => !state.hasRepo ? "先打开一个仓库" : state.fileHistory?.forwardReason ?? "当前视图没有浏览记录",
  },
  {
    id: "history.jumpHead",
    group: "视图",
    title: "定位到 HEAD",
    hint: "在提交历史中定位并选中当前 HEAD 提交",
    available: (state) => hasRepo(state) && state.unbornHead !== true,
    reason: (state) => (!state.hasRepo ? "先打开一个仓库" : "当前仓库还没有提交"),
  },
];

const COMMIT_COMMANDS: CommandSpec[] = [
  {
    id: "task.scope",
    group: "提交",
    title: "本次提交范围",
    hint: "查看将要提交的全部路径",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "stage.all",
    group: "提交",
    title: "全部暂存",
    hint: "暂存列表中所有未暂存文件",
    available: (state) => hasRepo(state) && idle(state) && state.stageTargets.length > 0,
    reason: (state) => {
      if (!state.hasRepo) return "先打开一个仓库";
      if (state.writeLocked) return busyReason(state);
      return "没有可暂存的改动";
    },
  },
  {
    id: "unstage.all",
    group: "提交",
    title: "全部取消暂存",
    hint: "把已暂存文件移回未暂存",
    available: (state) => hasRepo(state) && idle(state) && state.unstageTargets.length > 0,
    reason: (state) => {
      if (!state.hasRepo) return "先打开一个仓库";
      if (state.writeLocked) return busyReason(state);
      return "暂存区是空的";
    },
  },
  {
    id: "stage.file",
    group: "提交",
    title: "暂存当前文件",
    hint: "按这个文件的真实工作区内容写入索引；任务净差异本身不被暂存",
    available: (state) =>
      hasRepo(state) && idle(state) && state.fileStage?.side === "unstaged" && Boolean(state.fileStage?.path),
    reason: (state) => fileStageReason(state, "stage"),
  },
  {
    id: "unstage.file",
    group: "提交",
    title: "取消暂存当前文件",
    hint: "把这个文件移回未暂存，改动内容保留在工作区",
    available: (state) =>
      hasRepo(state) && idle(state) && state.fileStage?.side === "staged" && Boolean(state.fileStage?.path),
    reason: (state) => fileStageReason(state, "unstage"),
  },
  {
    id: "commit.local",
    group: "提交",
    title: "提交到本地",
    hint: "只创建本地提交，不推送",
    available: canCommit,
    reason: commitReason,
  },
  {
    id: "commit.push",
    group: "提交",
    title: "提交并推送",
    hint: "提交后再单独推送",
    available: canCommit,
    reason: commitReason,
  },
];

const SYNC_COMMANDS: CommandSpec[] = [
  {
    id: "task.publish",
    group: "同步",
    title: "发布分支",
    hint: "推送一次并建立上游关联",
    available: (state) => state.hasRepo && state.upstreamMissing,
    reason: () => "当前分支已有上游",
  },
  {
    id: "sync.fetch",
    group: "同步",
    title: "获取更新",
    hint: "只下载远程信息，不改文件",
    available: (state) => hasRepo(state) && idle(state),
    reason: repoBusyReason,
  },
  {
    id: "sync.pull",
    group: "同步",
    title: "拉取",
    hint: "能快进就快进；分叉时再选择合并或变基",
    available: (state) => hasRepo(state) && idle(state),
    reason: repoBusyReason,
  },
  {
    id: "sync.push",
    group: "同步",
    title: "推送",
    hint: "不强行推送",
    available: (state) => hasRepo(state) && idle(state),
    reason: repoBusyReason,
  },
  {
    id: "sync.upstream",
    group: "同步",
    title: "修改上游分支",
    hint: "选择任意远程分支作为推送与拉取的上游，可以不同名",
    available: (state) => hasRepo(state) && idle(state) && state.upstreamEditable !== false,
    reason: (state) => (state.hasRepo && !state.writeLocked ? "当前不在有提交的分支上" : repoBusyReason(state)),
  },
  {
    id: "sync.forcePush",
    group: "同步",
    title: "强制推送（安全）…",
    hint: "先预览将覆盖的提交，确认后才执行；远程有新提交时不覆盖",
    available: (state) => hasRepo(state) && idle(state) && state.forcePushAvailable === true,
    reason: (state) =>
      state.hasRepo && !state.writeLocked ? "只在推送被拒绝或本地与上游分叉时可用" : repoBusyReason(state),
  },
];

const TASK_COMMANDS: CommandSpec[] = [
  {
    id: "task.stash",
    group: "任务",
    title: "临时保存",
    hint: "收起未完成的工作",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.merge",
    group: "任务",
    title: "分支合并",
    hint: "预览影响并处理冲突",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.compare",
    group: "任务",
    title: "对比分支或标签…",
    hint: "只读查看任意两个分支或标签之间的净文件差异，不改动工作区",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.reflog",
    group: "任务",
    title: "操作记录…",
    hint: "查看 HEAD 最近的提交、切换、变基与重置记录，可恢复到某一步；不会推送",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.abortMerge",
    group: "任务",
    title: "中止当前操作",
    hint: "撤销进行中的合并、变基、拣选或还原，回到开始之前",
    available: (state) => hasRepo(state) && idle(state) && state.mergeAbortable === true,
    reason: (state) => {
      if (!state.hasRepo) return "先打开一个仓库";
      if (state.writeLocked) return busyReason(state);
      return "当前没有进行中的合并、变基、拣选或还原";
    },
  },
  {
    id: "branch.switch",
    group: "任务",
    title: "切换分支",
    hint: "搜索本地或远程分支并切换",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "branch.previous",
    group: "任务",
    title: "切回上一分支",
    hint: "切回当前仓库最近访问过的上一个本地分支",
    available: (state) => hasRepo(state) && idle(state) && Boolean(state.previousBranch),
    reason: (state) => {
      if (!state.hasRepo) return "先打开一个仓库";
      if (state.writeLocked) return busyReason(state);
      return "还没有可切回的上一分支";
    },
  },
  {
    id: "branch.create",
    group: "任务",
    title: "新建分支",
    hint: "从当前分支或指定起点创建",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "branch.worktree",
    group: "任务",
    title: "新建工作区",
    hint: "在新目录检出新分支、已有分支或游离提交",
    keywords: "worktree 工作树 附属目录 已有分支 游离 HEAD",
    // SSH 远端仓库同样可用：由远端组件在远端主机上创建（旧组件提示更新）。
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.branch",
    group: "任务",
    title: "分支与标签",
    hint: "切换、创建、删除与标签同层",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.remote",
    group: "任务",
    title: "远程",
    hint: "查看与修改远程地址",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.settings",
    group: "任务",
    title: "设置",
    hint: "外观、快捷键、Git 配置与外部工具",
    available: () => true,
  },
  {
    id: "task.workbench",
    group: "任务",
    title: "多仓工作台设置…",
    hint: "查看实验性工作台，切换经典单仓与多仓布局",
    available: () => true,
  },
  {
    id: "task.reset",
    group: "任务",
    title: "重置当前分支…",
    hint: "将当前分支重置到指定提交，执行前先预览影响",
    available: (state) => hasRepo(state) && idle(state),
    reason: repoBusyReason,
  },
  {
    id: "task.patch",
    group: "任务",
    title: "补丁导出与应用…",
    hint: "将工作区改动或提交导出为 .patch，或预检后应用本地补丁",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.localReview",
    group: "任务",
    title: "本地审阅工作区改动",
    hint: "在独立审阅工作台逐文件检视并批注当前工作区改动",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.gitConfig",
    group: "任务",
    title: "Git 配置…",
    hint: "查看与修改全局与当前仓库常用 Git 配置（作者、签名、模板等）",
    available: () => true,
  },
  {
    id: "task.identity",
    group: "任务",
    title: "身份档案…",
    hint: "管理常用的提交身份，并应用到当前仓库",
    available: () => true,
  },
  {
    id: "task.ignoreRules",
    group: "任务",
    title: "忽略规则…",
    hint: "编辑 .gitignore 与 info/exclude，插入常用模板",
    available: (state) => hasRepo(state) && !state.ignoreRulesReason,
    reason: (state) => (!state.hasRepo ? "先打开一个仓库" : (state.ignoreRulesReason ?? "当前不可用")),
  },
  {
    id: "task.discardBackups",
    group: "任务",
    title: "撤销与恢复…",
    hint: "查看最近放弃的备份、撤销未推送的提交或通过操作记录恢复",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "task.externalTools",
    group: "任务",
    title: "外部工具配置…",
    hint: "探测并配置本机外部编辑器、终端与对比/合并工具（仅限本地仓库）",
    available: () => true,
  },
  {
    id: "task.bisect",
    group: "任务",
    title: "二分排查…",
    hint: "通过二分法定位引入问题的首个提交",
    available: (state) => hasRepo(state) && idle(state),
    reason: repoBusyReason,
  },
  {
    id: "task.clean",
    group: "任务",
    title: "清理未跟踪文件…",
    hint: "先预览并勾选，确认后永久删除未跟踪文件或目录",
    available: (state) => hasRepo(state) && idle(state),
    reason: repoBusyReason,
  },
  {
    id: "task.quickUndo",
    group: "任务",
    title: "撤销上一步操作…",
    hint: "定位最近一次 HEAD 操作并预览影响，确认后安全恢复；不会推送",
    available: (state) => hasRepo(state) && idle(state),
    reason: repoBusyReason,
  },
  {
    id: "task.shortcuts",
    group: "任务",
    title: "快捷键设置…",
    hint: "自定义全局快捷键、查看冲突并一键恢复默认",
    available: () => true,
  },
];

const REPO_COMMANDS: CommandSpec[] = [
  {
    id: "repo.add",
    group: "仓库",
    title: "添加仓库",
    hint: "打开一个本地仓库",
    available: idle,
    reason: busyReason,
  },
  {
    id: "repo.openRemote",
    group: "仓库",
    title: "打开远端仓库",
    hint: "打开 Cliora SSH 主机上的 Git 工作树",
    available: idle,
    reason: busyReason,
  },
  {
    id: "repo.clone",
    group: "仓库",
    title: "克隆仓库",
    hint: "克隆到新目录并打开",
    available: idle,
    reason: busyReason,
  },
  {
    id: "repo.create",
    group: "仓库",
    title: "新建仓库",
    hint: "在目录中初始化，确认前不写入",
    available: idle,
    reason: busyReason,
  },
  {
    id: "repo.copyPath",
    group: "仓库",
    title: "复制路径",
    hint: "复制当前仓库的完整路径",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "workbench.overview",
    group: "仓库",
    title: "切换仓库总览",
    hint: "在多仓总览和上次打开的仓库之间切换",
    keywords: "overview workspace workbench 多仓 工作台 总览 返回仓库",
    available: (state) => !!state.workbench && !switchBlocked(state),
    reason: (state) => !state.workbench ? "请先开启多仓工作台" : switchBlockedReason(state),
  },
  {
    id: "workbench.display",
    group: "仓库",
    title: "总览显示选项…",
    hint: "排序、分组和全部状态筛选",
    keywords: "overview display sort group filter 多仓 工作台 总览 显示 排序 分组 筛选 待核对",
    available: (state) => !!state.workbench && state.surface === "overview" && state.surfaceSearchable !== false,
    reason: (state) => !state.workbench ? "请先开启多仓工作台" : state.surface !== "overview" ? "请先打开多仓总览" : "返回总览列表后可以调整显示",
  },
  {
    id: "workbench.tabs",
    group: "仓库",
    title: "查找已打开的仓库标签…",
    hint: "输入名称、路径、分支或状态切换仓库",
    keywords: "workspace tabs 多仓 工作台 查看标签列表 搜索已打开标签",
    available: (state) => (state.workbench?.tabs ?? 0) > 1 && !switchBlocked(state),
    reason: (state) => !state.workbench ? "请先开启多仓工作台" : state.workbench.tabs < 2 ? "打开多个仓库后可筛选标签" : switchBlockedReason(state),
  },
  {
    id: "workbench.reopen",
    group: "仓库",
    title: "恢复最近关闭的仓库标签",
    hint: "重新打开上次关闭的仓库，失败时可再次尝试",
    keywords: "tabs reopen closed 多仓 工作台 撤销关闭 恢复仓库标签",
    available: (state) => !!state.workbench?.closed && !switchBlocked(state),
    reason: (state) => !state.workbench ? "请先开启多仓工作台" : !state.workbench.closed ? "没有最近关闭的标签" : switchBlockedReason(state),
  },
  {
    id: "workbench.closeTab",
    group: "仓库",
    title: "关闭当前仓库标签",
    hint: "关闭当前激活的仓库标签，不会删除本地目录",
    keywords: "close tab workbench 多仓 工作台 关闭标签 关闭当前标签",
    available: (state) => !!state.workbench && state.hasRepo && state.workbench.tabs > 0 && !switchBlocked(state),
    reason: (state) =>
      !state.workbench
        ? "请先开启多仓工作台"
        : !state.hasRepo || state.workbench.tabs === 0
          ? "当前没有可关闭的仓库标签"
          : switchBlockedReason(state),
  },
  {
    id: "workbench.nextTab",
    group: "仓库",
    title: "下一个仓库标签",
    hint: "切换到标签栏中的下一个已打开仓库",
    keywords: "next tab workbench 多仓 工作台 下一个标签 切换标签",
    available: (state) => (state.workbench?.tabs ?? 0) > 1 && !switchBlocked(state),
    reason: (state) =>
      !state.workbench
        ? "请先开启多仓工作台"
        : state.workbench.tabs < 2
          ? "打开多个仓库后可切换标签"
          : switchBlockedReason(state),
  },
  {
    id: "workbench.prevTab",
    group: "仓库",
    title: "上一个仓库标签",
    hint: "切换到标签栏中的上一个已打开仓库",
    keywords: "prev previous tab workbench 多仓 工作台 上一个标签 切换标签",
    available: (state) => (state.workbench?.tabs ?? 0) > 1 && !switchBlocked(state),
    reason: (state) =>
      !state.workbench
        ? "请先开启多仓工作台"
        : state.workbench.tabs < 2
          ? "打开多个仓库后可切换标签"
          : switchBlockedReason(state),
  },
  {
    id: "workbench.pinTab",
    group: "仓库",
    title: "固定/取消固定当前标签",
    hint: "固定当前仓库标签到左侧分组，避免被批量关闭",
    keywords: "pin unpin tab workbench 多仓 工作台 固定标签 取消固定",
    available: (state) => !!state.workbench && state.hasRepo && state.workbench.tabs > 0 && !switchBlocked(state),
    reason: (state) =>
      !state.workbench
        ? "请先开启多仓工作台"
        : !state.hasRepo || state.workbench.tabs === 0
          ? "当前没有可固定的仓库标签"
          : switchBlockedReason(state),
  },
  {
    id: "workbench.closeCleanTabs",
    group: "仓库",
    title: "关闭所有干净标签",
    hint: "关闭所有已核对且干净、无草稿和终端的未固定标签",
    keywords: "close clean tabs workbench 多仓 工作台 清理标签 关闭干净标签",
    available: (state) => !!state.workbench && (state.workbench.cleanTabs ?? state.workbench.tabs) > 0 && !switchBlocked(state),
    reason: (state) =>
      !state.workbench
        ? "请先开启多仓工作台"
        : (state.workbench.cleanTabs ?? state.workbench.tabs) <= 0
          ? "没有可关闭的干净标签"
          : switchBlockedReason(state),
  },
  {
    id: "project.manage",
    group: "仓库",
    title: "业务项目",
    hint: "创建本地项目或打开与 Cliora 共用的 .dev-workspace.json 清单",
    available: idle,
    reason: busyReason,
  },
  {
    id: "external.openEditor",
    group: "仓库",
    title: "在外部编辑器中打开",
    hint: "使用已配置的本机编辑器打开当前仓库或选中文件（仅限本地仓库）",
    ...externalToolCommand("externalEditorReason"),
  },
  {
    id: "external.openTerminal",
    group: "仓库",
    title: "在外部终端中打开",
    hint: "使用已配置的本机外部终端在当前仓库根目录打开（仅限本地仓库）",
    ...externalToolCommand("externalTerminalReason"),
  },
];

const THEME_COMMANDS: CommandSpec[] = [
  {
    id: "theme.light",
    group: "外观",
    title: "浅色外观",
    hint: "固定使用浅色",
    available: (state) => state.theme !== "light",
    reason: () => "已经是浅色",
  },
  {
    id: "theme.dark",
    group: "外观",
    title: "深色外观",
    hint: "固定使用深色",
    available: (state) => state.theme !== "dark",
    reason: () => "已经是深色",
  },
  {
    id: "theme.system",
    group: "外观",
    title: "跟随系统外观",
    hint: "按系统的浅深设置切换",
    available: (state) => state.theme !== "system",
    reason: () => "已经跟随系统",
  },
];

const SHELL_COMMANDS: CommandSpec[] = [
  {
    id: "view.refresh",
    group: "界面",
    title: "刷新工作区",
    hint: "重新读取状态与当前差异",
    available: (state) => (hasRepo(state) || state.surface === "overview") && idle(state) && !state.refreshBlocked,
    reason: (state) => state.refreshBlocked || (state.surface === "overview" ? busyReason(state) : repoBusyReason(state)),
  },
  {
    id: "rail.toggle",
    group: "界面",
    title: "隐藏/显示侧栏",
    hint: "隐藏左栏让主内容铺满，再次执行恢复原宽度",
    available: hasRepo,
    reason: (state) => state.surface === "overview" ? "返回仓库后可调整 Git 侧栏" : "先打开一个仓库",
  },
  {
    id: "view.focus",
    group: "界面",
    title: "切换专注阅读",
    hint: "临时收起 Git 侧栏与文件列表，按 Esc 恢复",
    available: (state) => !!state.canFocusReading && hasRepo(state) && !state.surface,
    reason: () => "请先在实验性工作台中打开改动或文件",
  },
  {
    id: "palette.open",
    group: "界面",
    title: "命令面板",
    hint: "搜索并执行任一动作",
    available: () => true,
  },
  {
    id: "dialog.shortcuts",
    group: "界面",
    title: "快捷键一览",
    hint: "查看并搜索全部键盘快捷键",
    available: () => true,
  },
  {
    id: "dialog.dependencies",
    group: "界面",
    title: "运行依赖",
    hint: "Git 与 WebView2 的安装说明",
    available: () => true,
  },
  {
    /** 与状态栏入口同一条命令：终端是工作台底部面板，不是第四个视图。 */
    id: "terminal.toggle",
    group: "界面",
    title: "终端",
    hint: "在仓库根目录展开或收起底部交互终端",
    keywords: "terminal shell console 命令行 构建 测试 运行",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    /** 新建一个终端标签页（默认终端类型）；面板收起时同时展开。 */
    id: "terminal.new",
    group: "界面",
    title: "新建终端",
    hint: "在仓库根目录新开一个终端标签页",
    keywords: "terminal shell new tab 新终端 标签",
    available: hasRepo,
    reason: hasRepoReason,
  },
  {
    id: "activityLog.toggle",
    group: "界面",
    title: "Git 活动日志",
    hint: "展开或收起底部 Git 活动日志抽屉",
    keywords: "activity log git console command output 活动日志 命令日志 诊断",
    available: hasRepo,
    reason: hasRepoReason,
  },
];

function bindEffectiveShortcut(command: CommandSpec): CommandSpec {
  Object.defineProperty(command, "shortcut", {
    enumerable: true,
    configurable: true,
    get() {
      return effectiveShortcutLabel(command.id);
    },
  });
  return command;
}

/** 静态部分：标题栏、溢出菜单与键盘层按 id 查的就是这一份；shortcut 动态消费单一事实源。 */
export const COMMANDS: CommandSpec[] = [
  ...VIEW_COMMANDS,
  ...COMMIT_COMMANDS,
  ...SYNC_COMMANDS,
  ...TASK_COMMANDS,
  ...REPO_COMMANDS,
  ...THEME_COMMANDS,
  ...SHELL_COMMANDS,
].map(bindEffectiveShortcut);

registerShortcutCommandIds(COMMANDS.map((command) => command.id));

/** 仓库切换类命令的 id 前缀，后面直接接仓库路径。 */
export const REPO_SWITCH_PREFIX = "repo.switch:";

/**
 * 切换仓库：最近仓库每个一条命令，动作与标题栏仓库弹层里的同名条目相同（都走 openRecent）。
 * 这些命令依赖运行时数据，所以由状态推导，不放进静态注册表。
 *
 * 可用性与 openRecent 的执行 guard 同源（switchBlocked）：有任意操作在飞行中时
 * 面板就地说明原因，而不是显示可点、按下却什么都不发生（R11）。
 */
export function repoSwitchCommands(state: CommandState): CommandSpec[] {
  // 命令 id 里带仓库路径，而命令面板用 id 做 keyed each：同一路径只保留一条。
  const seen = new Set<string>();
  const repos = state.recentRepos.filter((repo) => {
    if (seen.has(repo.path)) return false;
    seen.add(repo.path);
    return true;
  });
  // 同名仓库只看标题分不出是哪一个：给它们带上路径；其余仓库保持只显示名称。
  const nameCount = new Map<string, number>();
  for (const repo of repos) nameCount.set(repo.name, (nameCount.get(repo.name) ?? 0) + 1);
  return repos.map((repo) => {
    const isCurrent = state.currentRepoPath === repo.path;
    const parts = [isCurrent ? (state.surface === "overview" ? "返回已打开的仓库" : "当前仓库 · 重新读取") : "", (nameCount.get(repo.name) ?? 0) > 1 ? repo.path : ""].filter(Boolean);
    return {
      id: `${REPO_SWITCH_PREFIX}${repo.path}`,
      group: "仓库" as const,
      title: `切换到 ${repo.name}`,
      hint: repo.path,
      // 面板过滤要认路径：同名仓库靠路径区分，只按名称搜会分不出是哪一个（R11）。
      keywords: repo.path,
      detail: parts.length > 0 ? parts.join(" · ") : undefined,
      available: (current: CommandState) => !switchBlocked(current),
      reason: switchBlockedReason,
    };
  });
}

/** 仓库组在静态表里的结束位置：动态仓库切换命令插在这里，保持同组连续。 */
const REPO_BLOCK_END = COMMANDS.reduce(
  (end, command, index) => (command.group === "仓库" ? index + 1 : end),
  0,
);

/** 某一时刻完整的命令集：静态表 + 按状态推导的仓库切换命令。 */
export function allCommands(state: CommandState): CommandSpec[] {
  return [
    ...COMMANDS.slice(0, REPO_BLOCK_END),
    ...repoSwitchCommands(state),
    ...COMMANDS.slice(REPO_BLOCK_END),
  ];
}

const BY_ID = new Map(COMMANDS.map((command) => [command.id, command]));

export function commandById(id: string): CommandSpec | undefined {
  return BY_ID.get(id);
}

/** 会直接写入或切换工作区的命令，弹层、远端状态与命令面板共用同一集合。 */
const DIRECT_WRITES = new Set([
  "commit.local", "commit.push", "stage.all", "unstage.all", "stage.file", "unstage.file",
  "sync.fetch", "sync.pull", "sync.push", "branch.previous",
]);

export function writesDirectly(id: string): boolean {
  return DIRECT_WRITES.has(id);
}

function contextReason(id: string, state: CommandState): string | null {
  if (state.surface === "terminal" || state.surface === "activity") {
    if (writesDirectly(id) || id.startsWith("commit.") || id.startsWith("file.") ||
        id.startsWith("diff.") || id.startsWith("review.") || id === "task.scope" || id === "view.focus") {
      return state.surface === "terminal" ? "请先还原终端面板，核对工作区后再操作" : "请先还原活动日志面板，核对工作区后再操作";
    }
    if (id === "view.find" && state.surfaceSearchable === false) return "还没有可查找的终端";
  }
  if (state.surface === "stash") {
    if (id.startsWith("stage.") || id.startsWith("unstage.") || id.startsWith("commit.") || id === "task.scope") {
      return "先回到改动视图核对提交范围";
    }
    if (id.startsWith("review.") || id === "file.blame" || id === "file.reveal" || id === "file.back" || id === "file.forward") {
      return "先关闭储藏预览";
    }
  }
  if (state.hasRepo && state.remoteWriteBlocker && writesDirectly(id)) return state.remoteWriteBlocker;
  return null;
}

export function commandAvailable(command: CommandSpec, state: CommandState): boolean {
  return !contextReason(command.id, state) && command.available(state);
}

export function commandReason(command: CommandSpec, state: CommandState): string {
  const reason = contextReason(command.id, state);
  if (reason) return reason;
  if (command.available(state)) return "";
  return command.reason?.(state) ?? "当前不可用";
}

/**
 * 命令面板的检索别名：Git 的英文叫法与常见的另一种中文说法。只参与匹配，不显示。
 * 空格分开的每一段是一条独立别名（中文别名按整段做不计字序的匹配）。
 * 集中放在一张表里，标题与说明仍然只在各自的命令定义里写一次。
 */
const PALETTE_ALIASES: Record<string, string> = {
  "view.changes": "changes status diff 工作区 未提交",
  "view.history": "history log 日志 提交记录",
  "view.files": "files tree explorer 文件树 目录 浏览",
  "view.tags": "tags tag release version 标签 版本 发布",
  "view.review": "review cliora 审查 任务净差异 工作台",
  "review.feedback": "feedback cliora comments 意见 交接 送回",
  "review.return": "return cliora 返回 回报",
  "file.prev": "previous file",
  "file.next": "next file",
  "review.prev": "review previous 审查 未看 未审阅 上一个",
  "review.next": "review next 审查 未看 未审阅 下一个",
  "review.toggle": "review reviewed viewed 已读 已看 已审阅 审查",
  "diff.hunk.prev": "hunk previous 上一块 改动块",
  "diff.hunk.next": "hunk next 下一块 改动块",
  "diff.layout.unified": "unified inline layout 统一 布局",
  "diff.layout.split": "split side by side layout 并排 布局",
  "diff.wrap": "wrap word 换行 折行",
  "diff.pickLines": "select lines stage 选行 逐行暂存",
  "diff.edit": "edit file 编辑文件",
  "diff.readDocument": "read markdown document 阅读文档 预览",
  "view.find": "find search filter 查找 过滤",
  "files.quickOpen": "open file goto 打开文件 跳转文件",
  "files.search": "grep search 全文搜索 搜索内容",
  "file.reveal": "reveal locate 定位文件",
  "file.blame": "blame annotate 追溯 作者 谁改的",
  "file.back": "back",
  "file.forward": "forward",
  "history.jumpHead": "head jump locate history current commit 定位 当前提交 历史 跳转",
  "task.scope": "scope staged 暂存范围",
  "stage.all": "stage add 全部添加",
  "unstage.all": "unstage reset 撤出暂存",
  "stage.file": "stage add 添加文件",
  "unstage.file": "unstage reset 撤出暂存",
  "commit.local": "commit 本地提交",
  "commit.push": "commit push",
  "task.publish": "publish upstream 上游 推送新分支",
  "sync.fetch": "fetch 抓取 下载远程",
  "sync.pull": "pull 更新代码 下拉",
  "sync.push": "push 上传",
  "sync.upstream": "upstream tracking 跟踪分支 设置上游",
  "sync.forcePush": "force push lease 强推 强制推送 覆盖远程",
  "task.stash": "stash 贮藏 储藏 搁置",
  "task.merge": "merge rebase 合并分支 变基",
  "task.compare": "compare diff 对比 比较 差异 分支 标签",
  "task.reflog": "reflog undo history restore 操作记录 撤销 恢复 找回 重置 变基前",
  "task.abortMerge": "abort 取消合并 中止合并 中止变基 中止拣选 中止还原 中止当前操作",
  "branch.switch": "checkout switch branch 检出分支",
  "branch.previous": "previous branch last back 上一个分支 切回分支",
  "branch.create": "create new branch 创建分支",
  "branch.worktree": "worktree add 新工作区 创建工作区 并行开发 新目录",
  "task.branch": "branch tag 管理分支 删除分支 重命名分支 管理标签 新建标签",
  "task.remote": "remote origin url 远端 远程地址",
  "task.workbench": "workbench experimental 已打开的仓库 标签栏 侧栏 总览 经典 架构",
  "task.settings": "settings preferences 偏好 首选项 配置 应用更新",
  "task.reset": "reset soft mixed hard 重置 回退 提交",
  "task.patch": "patch diff export apply format-patch 补丁 导出 应用",
  "task.localReview": "review local worktree 审阅 本地审阅 批注 检视",
  "task.gitConfig": "git config user email gpg signing template 配置 作者 签名 模板",
  "task.externalTools": "external tools editor diff merge terminal 外部工具 编辑器 对比工具",
  "task.identity": "identity profile user email author 身份 作者 邮箱 工作 个人",
  "task.ignoreRules": "gitignore ignore exclude 忽略 模板 取消跟踪",
  "task.discardBackups": "discard restore backup undo 放弃 恢复 备份 找回 误删",
  "task.bisect": "bisect 二分 排查 定位 回归 提交",
  "task.clean": "clean untracked ignored 清理 删除 未跟踪 忽略 文件",
  "task.quickUndo": "undo reflog restore 撤销 回退 上一步 操作记录 恢复",
  "task.shortcuts": "shortcuts keybindings hotkeys keys 快捷键 自定义 键位 设置",
  "repo.add": "open 打开仓库 打开本地仓库",
  "repo.clone": "clone",
  "repo.create": "init 初始化仓库",
  "repo.copyPath": "copy path 仓库路径",
  "project.manage": "project workspace manifest 管理项目 项目清单 多仓库 cliora",
  "external.openEditor": "open editor vscode cursor zed 外部编辑器 打开",
  "external.openTerminal": "open external terminal 外部终端 打开",
  "theme.light": "theme light 主题 亮色 白天",
  "theme.dark": "theme dark 主题 暗色 夜间",
  "theme.system": "theme system auto 主题 自动",
  "view.refresh": "refresh reload 重新读取",
  "rail.toggle": "sidebar 侧边栏 左栏",
  "view.focus": "focus reading maximize 专注阅读 展开正文 恢复布局",
  "palette.open": "command palette",
  "dialog.shortcuts": "shortcuts keybindings hotkeys keys 键盘 快捷方式 帮助 ?",
  "dialog.dependencies": "dependencies environment git 环境 诊断",
};

/** 命令面板条目：与其它入口同源，只是多了「为什么不可用」的就地说明。 */
export interface PaletteItem {
  id: string;
  group: string;
  title: string;
  shortcut?: string;
  /** 只参与过滤、不显示：仓库路径等不能进标题的检索词。 */
  keywords?: string;
  /** 选项上的弱化补充：同名仓库的路径、当前仓库标记。 */
  detail?: string;
  /** 一行说明，跟在标题后面弱化显示并参与匹配。切换仓库的条目不带：路径已经是它的检索词。 */
  hint?: string;
  enabled: boolean;
  reason?: string;
}

/** Navigation and inspection are safe defaults even when Enter follows immediately. */
export function suggestedCommands(state: CommandState): string[] {
  if (state.surface === "overview") return ["view.find", "view.refresh", "project.manage", "repo.add"];
  if (state.surface === "terminal") return ["view.find", "terminal.new", "terminal.toggle", "view.changes"];
  if (state.surface === "activity") return ["view.find", "activityLog.toggle", "view.changes"];
  if (state.surface === "stash") return ["view.find", "file.next", "diff.hunk.next", "view.changes"];
  if (!state.hasRepo) return ["repo.add", "repo.clone", "repo.openRemote"];
  if (state.blame?.open) return ["file.back", "file.blame"];
  const actions: string[] = [];
  if (state.hasConflicts || state.mergeAbortable) actions.push("task.merge");
  switch (state.workspaceView) {
    case "history": actions.push("history.jumpHead", "task.compare", "task.reflog"); break;
    case "files": actions.push("files.quickOpen", "files.search", "file.blame"); break;
    case "review":
    case "task": actions.push("review.next", "review.prev", "review.toggle"); break;
    case "changes":
      if (state.stagedCount) actions.push("task.scope");
      if (state.currentFilePath) actions.push("file.reveal", "file.blame", "diff.hunk.next");
      break;
  }
  if (state.upstreamMissing) actions.push("sync.upstream");
  return [...actions, "file.back", "file.forward"];
}

export function paletteItems(state: CommandState): PaletteItem[] {
  return allCommands(state).filter((item) => state.workbench || !item.id.startsWith("workbench.")).map((command) => {
    const enabled = commandAvailable(command, state);
    const refreshOverview = state.surface === "overview" && command.id === "view.refresh";
    const returnFromOverview = state.surface === "overview" && command.id === "workbench.overview";
    const pinTitle = command.id === "workbench.pinTab" && state.workbench?.activeTabPinned !== undefined
      ? (state.workbench.activeTabPinned ? "取消固定当前标签" : "固定当前标签")
      : null;
    return {
      id: command.id,
      group: command.group,
      title: refreshOverview ? "刷新本机仓库" : returnFromOverview
        ? state.workbench?.canReturn ? "返回当前仓库" : "返回起始页" : (pinTitle ?? command.title),
      shortcut: effectiveShortcutLabel(command.id),
      keywords: command.keywords ?? PALETTE_ALIASES[command.id],
      detail: command.detail,
      hint: refreshOverview ? "重新核对总览里的本机工作区" : command.id.startsWith(REPO_SWITCH_PREFIX) ? undefined : command.hint,
      enabled,
      reason: enabled ? undefined : commandReason(command, state),
    };
  });
}

/** 改动视图的溢出菜单：工作区维护类低频动作集中在这里，移除与主界面/顶栏重复的同步与范围项。 */
export const OVERFLOW_COMMAND_IDS = [
  "task.discardBackups",
  "task.ignoreRules",
  "task.clean",
  "task.publish",
  "dialog.dependencies",
] as const;

/** 溢出菜单里每条动作的图标：菜单项要一眼看出是什么，不再统一用箭头。 */
export const OVERFLOW_COMMAND_ICONS: Record<(typeof OVERFLOW_COMMAND_IDS)[number], IconName> = {
  "task.discardBackups": "rotate-ccw",
  "task.ignoreRules": "eye",
  "task.clean": "eraser",
  "task.publish": "upload",
  "dialog.dependencies": "package",
};
