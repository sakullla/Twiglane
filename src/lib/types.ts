export type Theme = "light" | "dark" | "system";
/** 分叉拉取预选的方式。旧设置没有这项时按合并。 */
export type PullIntegration = "merge" | "rebase";
/** 标签列表排序方式。旧设置没有这项时按时间倒序。 */
export type TagSortOrder = "time" | "version";
/** 提交历史单提交右键菜单模式。旧设置没有这项时按折叠处理。 */
export type HistoryMenuMode = "nested" | "flat";
/**
 * 主视图四个：改动、历史、文件与审查。四者同时保活，切换不重挂组件；
 * 临时保存、合并等低频任务进 modal 槽位。
 * 审查是独立工作台：只在存在审查目标（本地已接受来源或远程审查来源）时出现。
 */
export type WorkspaceView = "changes" | "files" | "tags" | "history" | "review";
/**
 * 命令可用性用的视图：审查工作台里有任务范围时记为 task，
 * 审阅队列、整文件暂存等命令据此作用在任务范围上。
 */
export type CommandView = WorkspaceView | "task";
/** 单槽 modal 的九个任务入口（data-task-modal 的取值集合就由它决定）。 */
export type TaskModal =
  | "stash"
  | "merge"
  | "compare"
  | "branch"
  | "remote"
  | "settings"
  | "scope"
  | "publish"
  | "changeRequest"
  | "forcePush"
  | "reflog"
  | "interactiveRebase"
  | "reset"
  | "patch"
  | "lineHistory"
  | "bisect"
  | "clean"
  | "quickUndo"
  | "quickCommitRewrite"
  | "commitWorktreeDiff";

/** 独立只读对比的引用类别：区分本地分支、远程分支、标签、游离 HEAD 与任意提交。 */
export type CompareRefKind = "local" | "remote" | "tag" | "head" | "commit";

/** 独立只读对比的一个端点引用（使用已解析的目标提交号，不触发写入或网络请求）。 */
export interface CompareRef {
  kind: CompareRefKind;
  name: string;
  oid: string | null;
}

export type ChangeKind =
  | "none"
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "typeChanged"
  | "unmerged"
  | "unknown";

/** 删除工作区前的分支预览：它检出的本地分支与同名远程分支，以及各自是否已合入主干。 */
export interface WorktreeBranchPlan {
  branch: string | null;
  branchMerged: boolean;
  /** 同名远程分支（remote/name）；名称不同的上游不算。 */
  remoteBranch: string | null;
  remoteMerged: boolean;
  mergeBases: string[];
}

/** 删除工作区并处理分支的结果：工作区已删除，分支各自成功或说明原因。 */
export interface WorktreeRemoval {
  recent: RecentRepo[];
  branch: string | null;
  branchDeleted: boolean;
  branchError?: { code: string; message: string };
  remoteBranch: string | null;
  remoteDeleted: boolean;
  remoteError?: { code: string; message: string };
}

export interface RecentRepo {
  name: string;
  /** 稳定仓库键；远端仓库是 ssh://hostId/远端路径，不是本机路径。 */
  path: string;
  openedAtMs: number;
  projectHostId?: string;
  /** 远端仓库的主机地址；本机仓库缺省。 */
  host?: string | null;
  /** 远端仓库真实的远端路径；本机仓库缺省，此时 path 就是用户路径。 */
  remotePath?: string | null;
}

export interface RemoteRecentRepo {
  targetId: string;
  projectHostId?: string;
  host: string;
  path: string;
  name: string;
  openedAtMs: number;
}

export interface RemoteProjectHost {
  workspaceHostId: string;
  targetId: string;
  host: string;
}

export type StoredReviewProgress = Record<string, Record<string, string>>;

export interface GitInfo {
  available: boolean;
  path: string | null;
  version: string | null;
  overridden: boolean;
  belowBaseline: boolean;
  message: string;
}

export interface RepoSummary {
  name: string;
  /**
   * 稳定、可持久化的仓库键：本机仓库是规范路径，远端仓库是
   * `ssh://<hostId>/<远端绝对路径>`。它用于最近记录、草稿与审阅进度的分区，
   * 因此不能包含显示名、会话 ID 或任何秘密。
   */
  path: string;
  /** 远端仓库的主机地址（user@host:port）；本机仓库缺省。只在展示层使用。 */
  host?: string | null;
  /** 远端仓库真实的远端绝对路径；本机仓库缺省，此时 `path` 本身就是用户路径。 */
  remotePath?: string | null;
}

/**
 * 仓库位置：本机目录或 SSH 主机上的远端工作树。同一个位置在应用内只有一个仓库键，
 * 由 `path`（本机）或 `hostId` + `path`（远端）决定。
 */
export type RepositoryLocation =
  | { kind: "local"; path: string }
  | { kind: "ssh"; hostId: string; hostRevision: string; path: string };

/** 一个位置的展示身份：内部键与用户路径分开，界面显示真实主机与远端路径。 */
export interface RepositoryEndpoint {
  kind: "local" | "ssh";
  /** 稳定仓库键，进程重启后仍然指向同一个仓库。 */
  key: string;
  /** 用户看到的路径：本机路径或远端绝对路径。 */
  displayPath: string;
  /** 远端主机地址；本机仓库为 null。 */
  host: string | null;
}

/** 文本文件的新增与删除行数。两个计数都是 null 时表示二进制，不能显示成 +0 −0。 */
export interface LineStat {
  additions: number | null;
  deletions: number | null;
  /** 二进制改动前后的字节数：新增时没有 oldSize，删除时没有 newSize，读不到时都缺省。 */
  oldSize?: number | null;
  newSize?: number | null;
}

export interface FileChange {
  path: string;
  originalPath: string | null;
  staged: ChangeKind;
  unstaged: ChangeKind;
  untracked: boolean;
  unmerged: boolean;
  /** 已暂存一侧。没有这一侧的变化、或行数尚未读到时缺省。 */
  stagedLines?: LineStat | null;
  /** 未暂存一侧。未跟踪文本文件的新增行数是当前行数。 */
  unstagedLines?: LineStat | null;
  /**
   * 任务净结果里这一行是「工作区重建」：起点里本来有这条路径，现在工作区里是未跟踪的同名文件。
   * 行数只统计重建后的文件，不能当作纯新增，界面必须标出这层语义。
   */
  rebuilt?: boolean;
  /** 子模块（gitlink）行：指针变化、内部已跟踪文件有修改、内部有未跟踪文件。普通文件缺省。 */
  submodule?: SubmoduleChange | null;
}

export interface SubmoduleChange {
  commitChanged: boolean;
  modified: boolean;
  untracked: boolean;
}

/** 未初始化、已检出、检出的提交与记录不同、合并冲突。 */
export type SubmoduleState = "uninitialized" | "checkedOut" | "pointerChanged" | "conflict";

export interface SubmoduleEntry {
  path: string;
  /** 未初始化与已检出时是仓库记录的提交；指针变化时是子模块当前检出的提交。 */
  oid: string;
  state: SubmoduleState;
  /** 指针变化时仓库（索引）记录、更新会检出的提交；其他状态与旧远端组件没有这一项。 */
  recordedOid?: string | null;
  describe?: string | null;
}

export interface SubmoduleList {
  generation: number;
  entries: SubmoduleEntry[];
}

/** gitlink 差异：新旧两侧记录的子模块提交。新增没有旧提交，删除没有新提交。 */
export interface SubmoduleDiff {
  oldOid: string | null;
  newOid: string | null;
  dirty: boolean;
}

export interface BranchInfo {
  name: string | null;
  detached: boolean;
  unborn: boolean;
  headOid: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  liveRemoteChecked: boolean;
  remoteCheckedAtMs: number | null;
  remoteCheckStale: boolean;
}

export interface StatusSnapshot {
  /** Present only on the immediate receipt of a hunk or line discard. */
  backupId?: string | null;
  backupSkipped?: string[];
  generation: number;
  branch: BranchInfo;
  files: FileChange[];
  /** 就地登录成功且选择保存时，系统凭据助手的保存结果说明（不含凭据）。 */
  credentialNote?: string | null;
}

/** R2：受控 Diff 算法枚举（绝不把任意原始字符串传给 Git）。 */
export type DiffAlgorithm = "myers" | "histogram" | "patience" | "minimal";

/** R2：差异上下文行数可选档位（默认 3）。 */
export type DiffContextLines = 1 | 3 | 6 | 15;

export interface DiffLine {
  kind: "add" | "del" | "context" | "hunk" | "meta" | "nonewline" | string;
  text: string;
  oldNo: number | null;
  newNo: number | null;
  hunkIndex: number | null;
  /** 行尾类型：普通 LF 省略，仅 CRLF / CR 时存在，用于识别换行符差异与显示不可见字符。 */
  eol?: "crlf" | "cr";
}

/**
 * 选中的差异行身份：hunkIndex + kind + oldNo + newNo。统一与并排视图共用同一份，
 * 上下文行、块标题、meta 与「没有换行」标记不可选。
 */
export interface DiffLineSelection {
  hunkIndex: number;
  kind: "add" | "del";
  oldNo: number | null;
  newNo: number | null;
}

export interface DiffHunk {
  index: number;
  header: string;
  complete: boolean;
  stageable: boolean;
  startLine: number;
  lineCount: number;
}

export interface PreviewSource { revision: string; path: string }
export interface PreviewSources { repository: string; old: PreviewSource | null; new: PreviewSource | null }
/** HEAD is returned as a fixed commit OID. Reuse index snapshot for all linked reads;
 * a changed index rejects the session as stale instead of silently switching versions.
 * `repository` is the root the source was read from: the backend rejects a source whose
 * repository differs from the root passed to `repositoryDocument`/`documentResource`, so a
 * source left over from a previous repository cannot relabel a same-named file in the new one.
 * It stays optional because diff/history sides only carry `revision` + `path`; reads bind it. */
export interface DocumentSource extends PreviewSource { snapshot?: string | null; repository?: string | null }
export interface RepositoryDocument {
  generation: number;
  source: DocumentSource;
  kind: RepositoryFileKind | "tooLarge";
  size: number;
  /** Pass this as expectedVersion for subsequent pages; a mismatch rejects as stale. */
  version: string | null;
  /** Original UTF-8 document, including line endings; only complete=true is renderable. */
  text: string | null;
  complete: boolean;
  offset: number;
  lines: string[];
  nextOffset: number;
  hasMore: boolean;
  truncated: boolean;
  message: string | null;
}
export interface FilePreview {
  generation: number;
  kind: "missing" | "unsupported" | "error" | "image" | "archive" | "lfs";
  size: number | null;
  dataUrl: string | null;
  entries: { name: string; size: number; directory: boolean }[];
  truncated: boolean;
  message: string;
  lfsOid: string | null;
  canDownload: boolean;
}

export type RepositoryEntryKind =
  | "file"
  | "directory"
  | "symlink"
  | "special"
  | "nestedRepository"
  | "error";

export interface RepositoryDirectoryEntry {
  name: string;
  path: string;
  kind: RepositoryEntryKind;
  ignored: boolean;
  size: number | null;
  /** 元数据版本；旧后端或无法读取修改时间时为空。 */
  version?: string | null;
  error: string | null;
}

export interface RepositoryDirectory {
  generation: number;
  path: string;
  entries: RepositoryDirectoryEntry[];
  errors: string[];
}

/**
 * 文件视图的结构操作：只新建/复制/移动/删除工作区里的普通文件与目录。
 * 这些动作不暂存、不提交、不推送；删除的落点（回收站或永久删除）由确认框里的选项决定。
 */
export type FileEntryAction = "createFile" | "createDirectory" | "copy" | "move" | "delete";

/** 一次结构操作的完整请求：目标路径都是仓库相对路径，不含绝对路径或 shell 片段。 */
export interface FileEntryRequest {
  action: FileEntryAction;
  /** 复制、移动与删除的源路径；新建时为空字符串。 */
  source: string;
  /** 新建、复制与移动的目标路径；删除时为空字符串。 */
  target: string;
  /** 新建的条目类型；复制与移动沿用源项目的类型。 */
  kind: "file" | "directory";
  /** 只对删除有意义：为真时跳过回收站直接永久删除；缺省进系统回收站。 */
  permanent?: boolean;
}

/** 批量删除里失败的单个条目：路径是仓库相对路径，code 是后端的稳定错误码。 */
export interface BatchDeleteFailure {
  path: string;
  code: string;
  message: string;
}

/** 批量删除结果：一次请求只推进一个代次，snapshot 是这次请求对应的真实状态。 */
export interface BatchDeleteResult {
  snapshot: StatusSnapshot;
  deleted: string[];
  skipped: string[];
  failures: BatchDeleteFailure[];
}

/** 结构操作结果：失败时保留归一化后的原因，交给表单就地显示。 */
export interface FileEntryResult {
  ok: boolean;
  code: string;
  message: string;
  /** 成功时新建/复制/移动的目标路径；删除为空字符串。 */
  path: string;
}

export type RepositoryFileKind =
  | "text"
  | "resource"
  | "binary"
  | "invalidUtf8"
  | "missing"
  | "special";

export interface RepositoryFileContent {
  generation: number;
  path: string;
  kind: RepositoryFileKind;
  size: number;
  version?: string | null;
  offset: number;
  lines: string[];
  nextOffset: number;
  hasMore: boolean;
  truncated: boolean;
  message: string | null;
}

/**
 * 轻量编辑一次读取/保存的能力状态（与后端 RepositoryEditState 一致）。
 * 只有 editable 带完整文本；其余状态说明这条路径为什么继续只读。
 */
export type RepositoryEditState =
  | "editable"
  | "missing"
  | "symlink"
  | "special"
  | "tooLarge"
  | "binary"
  | "invalidUtf8"
  | "mixedLineEndings"
  | "resource";

/** 文件原本的统一行尾；mixed 只出现在只读原因里，保存不会写出混合行尾。 */
export type RepositoryLineEnding = "none" | "lf" | "crlf" | "mixed";

/**
 * 当前工作区文件的完整编辑快照。digest 是原始字节（含 BOM）的 SHA-256，是保存时的冲突凭据；
 * text 去掉 BOM、行尾统一为 LF，保存时后端按 bom / lineEnding 还原。
 */
export interface RepositoryEditSnapshot {
  generation: number;
  path: string;
  state: RepositoryEditState;
  editable: boolean;
  size: number;
  digest: string | null;
  text: string | null;
  bom: boolean;
  lineEnding: RepositoryLineEnding;
  finalNewline: boolean;
  message: string;
}

/** 路径搜索的结果类型：文件来自 Git 路径集合，目录由文件祖先派生。 */
export type RepositoryPathKind = "file" | "directory";

export interface RepositoryPathEntry {
  path: string;
  kind: RepositoryPathKind;
  ignored: boolean;
}

export interface RepositoryPathSearch {
  generation: number;
  query: string;
  directory: string | null;
  includeIgnored: boolean;
  /** 参与匹配的路径条数（含派生目录）：用来区分"没有匹配"与"没有枚举到路径"。 */
  scanned: number;
  entries: RepositoryPathEntry[];
  /** 枚举被输出上限截断，或匹配数超过本次 limit。 */
  truncated: boolean;
  message: string | null;
}

/** 内容搜索范围：全仓、某个目录、单个文件，或当前改动的路径集合。 */
export type RepositorySearchScope =
  | { kind: "repository" }
  | { kind: "directory"; path: string }
  | { kind: "file"; path: string }
  | { kind: "changed" };

export type RepositorySkipReason =
  | "binary"
  | "invalidUtf8"
  | "unsupported"
  | "symlink"
  | "special"
  | "nestedRepository"
  | "tooLarge"
  | "missing"
  | "unreadable";

export interface RepositorySearchSkip {
  path: string;
  reason: RepositorySkipReason;
}

export interface RepositoryContentMatch {
  path: string;
  /** 1 起算的行号。 */
  line: number;
  /** 1 起算的列号，按 Unicode 字符计数。 */
  column: number;
  text: string;
}

export interface RepositoryContentSearch {
  generation: number;
  query: string;
  scope: "repository" | "directory" | "file" | "changed";
  scopePath: string | null;
  matches: RepositoryContentMatch[];
  /** 真正读到并完整解码的文件数，不含被跳过的文件。 */
  filesScanned: number;
  /** 被跳过文件的原因明细（有界）；完整数量见 skippedFiles。 */
  skipped: RepositorySearchSkip[];
  skippedFiles: number;
  /** 达到结果数/文件数/读取上限，或路径枚举被截断：不能当作完整结果。 */
  truncated: boolean;
  /** 匹配行的展示文本被截短过；行号与列号仍然准确。 */
  textTruncated: boolean;
  message: string | null;
}

/**
 * 单个路径的整文件快照状态（任务范围 `task_review_token` 使用）。只有 current 带 token：
 * 其余状态表示这条路径现在没有净改动、工作区里已经没有它，或内容无法确认，界面不能据此标记已审阅。
 */
export type RepositoryReviewState = "current" | "unchanged" | "missing" | "unconfirmed";

/**
 * 任务范围内一条路径的最终净状态：起点到工作区的净差异，后端已合并后续提交、暂存、
 * 未暂存改动与未跟踪文件。status 与 CommitFileChange 用同一套名称。
 */
export interface TaskFileChange {
  path: string;
  originalPath: string | null;
  /** added / modified / deleted / renamed / copied / typeChanged / unmerged / unknown */
  status: string;
  additions?: number | null;
  deletions?: number | null;
  binary?: boolean;
  /** 二进制改动前后的字节数：改动前取自起点里的版本，改动后取自工作区。 */
  oldSize?: number | null;
  newSize?: number | null;
  /** 起点里没有这条路径：来自未跟踪文件。 */
  untracked?: boolean;
  unmerged?: boolean;
  /**
   * 起点里有这条路径、但工作区里现在是未跟踪的同名文件（删除后重建）。
   * 行数只统计重建后的内容，界面上标为「工作区重建」而不是纯新增。
   */
  rebuilt?: boolean;
}

/** 一次只读任务读取的结果：只有完整读取成功才返回，空任务用 empty 表示。 */
export interface TaskReview {
  generation: number;
  /** canonical worktree 路径：范围身份的一部分。 */
  worktree: string;
  /** 用户给出的起点写法，只用于显示。 */
  baselineRef: string;
  /** 校验过的完整起点提交标识；后续读取原样带回。 */
  baselineOid: string;
  /** 读取时的 HEAD 完整提交标识；后续读取原样带回。 */
  headOid: string;
  branch: BranchInfo;
  /** 范围内提交的第一页，新的在前。 */
  commits: HistoryCommit[];
  commitCount: number;
  commitsTruncated: boolean;
  files: TaskFileChange[];
  filesTotal: number;
  filesTruncated: boolean;
  additions: number;
  deletions: number;
  /** 索引、工作区或未跟踪文件里还有未提交改动。 */
  dirty: boolean;
  untrackedFiles: number;
  conflicted: boolean;
  /** 起点之后没有任何提交，也没有净改动；读取失败不会走到这里。 */
  empty: boolean;
  /** 范围版本：绑定 worktree、起点、HEAD 与未提交状态的形状。 */
  rangeVersion: string;
  message: string;
}

/** 本次审查期间真实完成的 Git 操作：reviewed 表示没有提交或合入（不再表示“只浏览”）。 */
export type ClioraOutcome = "reviewed" | "committed" | "merged";

/** 返回前重新读到的工作区状态，与 outcome 正交；读不到就是 unknown，绝不当作 clean。 */
export type ClioraWorktreeState = "clean" | "dirty" | "unknown";

/**
 * 返回 cliora 后后端告诉前端这次实际发送的工作区状态。工作区状态由后端按审查来源工作树
 * 读取真实 Git 状态填写，前端不声明；uncommitted 只在读到时有值。
 */
export interface ClioraReturnSent {
  worktreeState: ClioraWorktreeState;
  uncommitted: number | null;
}

/**
 * 一次 feedback-v1 交接里的行定位意见。身份来自任务差异（路径 + 块号 + 行类型 + 行号），
 * 只描述「哪一行、说了什么」，不复用任何暂存语义。
 */
export interface ReviewFeedbackComment {
  id: string;
  path: string;
  hunkIndex: number;
  kind: "add" | "del" | "context";
  oldNo: number | null;
  newNo: number | null;
  body: string;
}

/**
 * 准备送回原任务的请求。feedbackId 与 digest 由原生生成，前端只给已校验的来源身份、
 * 当前任务范围和这一批意见；不传 URL、路径片段或凭据。
 */
export interface ReviewFeedbackRequest {
  reviewId: string;
  sessionId: string;
  resultRevision: number;
  worktreePath: string;
  rangeVersion: string;
  baselineOid: string;
  headOid: string;
  comments: ReviewFeedbackComment[];
}

/** 原生准备成功后的结果：只有标识、digest 与条数，没有正文。 */
export interface ReviewFeedbackPrepared {
  feedbackId: string;
  digest: string;
  commentCount: number;
  /** 只带标识与 digest 的深链；正文、路径与代码都不在其中。 */
  url: string;
}

/**
 * 任务范围请求：只来自已校验的 cliora 审查链接。
 * 链接没有起点时不建立任务范围——不会退回当前 HEAD 或默认分支。
 */
export interface TaskRequest {
  baseline: string;
  origin: "cliora";
  /** 每次进入任务页递增：同一个起点也要重新读取一次。 */
  nonce: number;
}

/** 历史顶部「任务净差异」行的摘要：任务净差异组件上报，外壳补上审阅进度后交给历史。 */
export interface TaskSummary {
  /** none：没有任务范围；reading：首次读取中；ready/empty：读取成功；failed：读取失败或范围失效。 */
  state: "none" | "reading" | "ready" | "empty" | "failed";
  /** 已有结果上的重读也算读取中：行里显示转圈，但保留上一份统计。 */
  reading: boolean;
  files: number;
  additions: number;
  deletions: number;
  commits: number;
  dirty: boolean;
  /** 起点的短标识，只用于显示。 */
  baseline: string;
}

/** 单条任务路径的快照确认：只有 current 带 token，其余状态保持未审阅。 */
export interface TaskReviewToken {
  generation: number;
  path: string;
  baselineOid: string;
  state: RepositoryReviewState;
  /** 仅 state 为 current 时有值。 */
  token: string | null;
  status: string;
  untracked: boolean;
  unmerged: boolean;
  /** 起点里这条路径的版本；起点没有它时为 absent。 */
  baselineVersion: string | null;
  /** 工作区内容版本（worktree:<oid> 或 missing）。 */
  contentVersion: string | null;
  /** 这条路径的净差异超过预览上限：只读到一部分，不能标记。 */
  truncated: boolean;
  message: string;
}

/**
 * 远端块级/逐行暂存不可用的真实原因。
 *
 * 只有远端返回了可写入的块与完整快照，界面才显示局部暂存入口。
 */
export const REMOTE_HUNKS_UNSTAGEABLE_REASON =
  "远端没有为这份差异提供可核对的局部暂存快照。可以暂存或撤出整个文件。";

/** 差异上下文按段展开返回的行切片（1 起算）。只读，不改动原始差异快照与块索引。 */
export interface DiffContextSlice {
  generation: number;
  path: string;
  staged: boolean;
  startLine: number;
  totalLines: number;
  lines: string[];
}

export interface DiffResponse {
  preview?: PreviewSources;
  /** Explicit Markdown sides; independent of binary resource preview rendering. */
  document?: PreviewSources;
  generation: number;
  path: string;
  staged: boolean;
  binary: boolean;
  text: string | null;
  summary: string;
  additions: number;
  deletions: number;
  complete: boolean;
  truncated: boolean;
  snapshot: string;
  hunks: DiffHunk[];
  lines: DiffLine[];
  offset: number;
  totalLines: number;
  /** 二进制改动前后的字节数，与 LineStat 同义。 */
  oldSize?: number | null;
  newSize?: number | null;
  /**
   * 这份差异不能按块/按行暂存时的真实原因；只有远端会给（桥接没有 patch 写入）。
   * 缺省表示没有远端层面的限制，按块不可暂存仍按块自身的截断状态说明。
   */
  hunksStageableReason?: string | null;
  /** 子模块指针（gitlink）差异：显示新旧提交卡片，而不是「Subproject commit」文本。 */
  submodule?: SubmoduleDiff | null;
}

export interface CommitResult {
  oid: string;
  generation: number;
  branch: string;
  summary: string;
  files: string[];
  pushed: boolean;
  snapshot: StatusSnapshot;
}

export interface OpenedRepository {
  summary: RepoSummary;
  generation: number;
  snapshot: StatusSnapshot;
  draft: string;
  watchDegraded: boolean;
  remoteReviewProgress?: StoredReviewProgress;
  remoteProjectHostId?: string;
  /** 提交缩写长度（Git 的 core.abbrev / 自动长度）。旧响应可能缺省，按 7 位处理。 */
  abbrevLength?: number;
}

export interface PanelWidths {
  sidebar: number;
  files: number;
}

/**
 * 远程 SSH 主机记录（R3）。只含非秘密配置：密码在系统钥匙串，
 * 列表接口只回布尔 hasPassword，因此这里没有、也不该出现秘密字段。
 */
export interface SshTarget {
  id: string;
  displayName: string;
  host: string;
  port: number;
  user: string;
  /** key | password | agent。密钥与 agent 认证不使用 askpass。 */
  authMethod: string;
  identityFile: string | null;
  sshConfig: string | null;
  defaultPath: string | null;
  enabled: boolean;
  sharedHostId: string | null;
  /** 单调配置修订：只有连接身份字段变化才推进，显示名变化不推进。 */
  revision: number;
  /** 只表示钥匙串里有没有密码，永远不含密码本身。 */
  hasPassword?: boolean;
}

/** 保存主机时提交的字段；revision 由存储推进，前端不提供。 */
export interface SshTargetInput {
  id: string;
  displayName: string;
  host: string;
  port: number;
  user: string;
  authMethod: string;
  identityFile: string | null;
  sshConfig: string | null;
  defaultPath: string | null;
  enabled: boolean;
  sharedHostId?: string | null;
}

export interface RemoteSshSettings {
  /** 缺省关闭：关闭时不新建任何 SSH 连接。 */
  enabled: boolean;
  targets: SshTarget[];
}

/** 连接测试结果：契约里的对端修订与身份都来自本次真实握手。 */
export interface SshProbe {
  targetId: string;
  displayName: string;
  effectiveHost: string;
  configRevision: string;
  peerRevision: string;
  peerIdentity: string;
  system: string;
  architecture: string;
  git: string | null;
  agentInstalled: boolean;
  agentVersion: string | null;
  agentDigest: string | null;
  agentCompatible: boolean;
  hops: string[];
}

export interface SshInstallProgress {
  phase: string;
  sentBytes: number;
  totalBytes: number;
}

/** 安装结果：install_required 只是待确认信息，不传输任何字节。 */
export interface SshInstallOutcome {
  kind: "install_required" | "installed" | "reused" | string;
  confirmationId?: string;
  version?: string | null;
  size?: number;
  sha256?: string | null;
  system?: string;
  architecture?: string;
}

export interface SettingsDto {
  theme: Theme;
  panelWidths: PanelWidths;
  git: GitInfo;
  recent: RecentRepo[];
  remoteRecent?: RemoteRecentRepo[];
  remoteProjectHosts?: RemoteProjectHost[];
  settingsWarning: string | null;
  /** 旧响应可能缺省；外壳按 merge 处理。 */
  pullIntegration?: PullIntegration;
  /** 后台自动获取间隔（分钟），0 为关闭；旧响应缺省时按关闭处理。 */
  autoFetchMinutes?: number;
  /** 旧响应可能缺省；外壳按开启处理。 */
  branchGroups?: boolean;
  /** 左栏是否显示「文件」视图；旧响应缺省时按显示处理。 */
  filesView?: boolean;
  /** 左栏是否显示「标签」视图；默认关闭，旧响应缺省时按关闭处理。 */
  tagsView?: boolean;
  /** 标题栏是否显示后退 / 前进箭头导航按钮；默认关闭，旧响应缺省时按关闭处理。 */
  titlebarNavigation?: boolean;
  /** 标签列表排序方式；默认按时间倒序，旧响应缺省时按 time 处理。 */
  tagSort?: TagSortOrder;
  /** 提交历史单提交右键菜单模式；默认折叠，旧响应缺省时按 nested 处理。 */
  historyMenuMode?: HistoryMenuMode;
  /** 「创建 MR / PR」功能开关；旧响应缺省时按关闭处理，默认不展示创建入口。 */
  changeRequestsEnabled?: boolean;
  /** 终端偏好；旧响应缺省时按平台默认与 13 号字处理。 */
  terminal?: TerminalPrefs;
  /** 本机外部工具配置（仅本地仓库）；旧响应缺省时按未配置处理。 */
  externalTools?: ExternalToolsConfig;
  /** R7：持久化于 `state.json` 的自定义快捷键覆盖表；旧响应缺省时按全默认处理。 */
  keybindings?: KeybindingOverrides;
  /** R2：持久化于 `state.json` 的全局 Diff 算法偏好；旧响应缺省时按 myers 处理。 */
  diffAlgorithm?: DiffAlgorithm;
  /** R5：按仓库键存储于 `state.json` 的提交说明自动链接规则表；旧响应缺省时按空对象处理。 */
  autolinks?: Record<string, AutolinkRule[]>;
  /** R2：实验性新工作台架构开关（默认关闭）；旧响应缺省时按关闭处理。 */
  experimentalWorkbench?: boolean;
}

/** 多远程时的候选：用户显式选择前不会向任何实例发起平台请求。 */
export interface ChangeRequestRemoteChoice {
  remote: string;
  host: string;
  repository: string;
  /** 公共 host 能确认的平台名；自托管实例为 null，需要原生按元数据发现。 */
  provider: string | null;
}

/**
 * prepare 结果。status 为 ready 时其余字段可用；为 remoteChoice 时 choices 非空，
 * 且没有向任何实例发过平台请求。
 */
export interface ChangeRequestPrepare {
  status: "ready" | "remoteChoice" | string;
  choices: ChangeRequestRemoteChoice[];
  provider: string;
  providerLabel: string;
  remote: string;
  host: string;
  repository: string;
  /** 平台仓库网页地址（canonical）；只用于展示，不作为前端请求目标。 */
  repositoryWeb: string;
  sourceBranch: string;
  /** 平台元数据给出的目标分支；本地默认分支只作预选。 */
  targetBranch: string;
  defaultBranch: string | null;
  generation: number;
  gitlabInstance?: { url: string; remoteFingerprint: string };
  /** Git 远程地址里的主机名：记住自建 GitLab 实例时的键。旧原生缺这个字段。 */
  remoteHost?: string;
  /** 这次使用的 GitLab 实例来自设置里记住的配置。 */
  instanceSaved?: boolean;
}

/** MR 草稿原料：来源相对目标多出的提交（新的在前）。 */
export interface ChangeRequestDraftCommit {
  subject: string;
  body: string;
}

export interface ChangeRequestDraft {
  commits: ChangeRequestDraftCommit[];
  truncated: boolean;
}

/** 设置里记住的自建 GitLab 实例（按 Git 远程主机名）。 */
export interface GitLabInstanceEntry {
  host: string;
  url: string;
  savedAtMs: number;
  /** 钥匙串里是否已有这个实例的令牌；读不到时为 null。 */
  tokenConfigured: boolean | null;
}

/** 令牌状态只有布尔值：原生永不把令牌本身交给前端。 */
export interface ChangeRequestTokenStatus {
  configured: boolean;
}

/**
 * 创建结果。created 是平台返回并已验证的链接；fallbackOpened 表示原生已打开
 * 新建网页、需要用户在网页继续，不当作创建成功。
 */
export interface ChangeRequestOutcome {
  status: "created" | "fallbackOpened" | string;
  url: string;
  provider: string;
  providerLabel: string;
  repository: string;
  sourceBranch: string;
  targetBranch: string;
  /** 网页回退时标题与描述是否已预填（GitLab 只确认来源参数，因此为 false）。 */
  webPrefilled: boolean;
}

export interface RepoChanged {
  path: string;
  generation: number;
  degraded: boolean;
}

export interface RemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string | null;
}

/** 强推预览与分叉拉取里列出的一条提交。 */
export interface CommitBrief {
  oid: string;
  summary: string;
  authorName: string;
  authoredAt: number;
}

/**
 * 安全强推预览：expectedOid 是预览时本地远程跟踪引用指向的提交，确认时作为 lease 期望值；
 * overwritten 是强推后远程不再包含的提交，pushing 是将推送的本地提交。
 */
export interface ForcePushPreview {
  generation: number;
  branch: string;
  upstream: string;
  remote: string;
  remoteRef: string;
  expectedOid: string;
  headOid: string;
  overwritten: CommitBrief[];
  overwrittenTruncated: boolean;
  pushing: CommitBrief[];
  pushingTruncated: boolean;
}

/** 仓库 `pull.rebase` 对应的整合方式，只用于标注；没有配置时为 null。 */
export interface PullConfigHint {
  generation: number;
  integration: PullIntegration | null;
}

export interface RemoteState {
  generation: number;
  remotes: RemoteInfo[];
  snapshot: StatusSnapshot;
}

/** 删除远程前的预览：以它为上游、删除后会失去上游的本地分支。确认时原样带回核对。 */
export interface RemoteRemovePreview {
  generation: number;
  name: string;
  branches: string[];
}

export interface BranchRecord {
  name: string;
  remote: boolean;
  current: boolean;
  upstream: string | null;
  worktree: string | null;
  targetOid?: string | null;
  /** 已完整包含在主干里（本地默认分支和它的远程对应分支都包含），删除不会丢提交。主干自己不标记。 */
  merged?: boolean;
}

/** 本地分支相对上游的领先/落后：来自本地远程跟踪引用，fetch 之后才反映远程。 */
export interface BranchTrack {
  name: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** 配置了上游，但远程分支已经不在。 */
  gone: boolean;
}

export interface BranchTracking {
  generation: number;
  branches: BranchTrack[];
}

export interface BranchListing {
  generation: number;
  branches: BranchRecord[];
  defaultBranch?: string | null;
  mergeBases?: string[];
}

export interface BranchState {
  generation: number;
  branches: BranchRecord[];
  snapshot: StatusSnapshot;
  /** 分支刷新时算好的默认分支。没有符合判定的分支时缺省或为 null。 */
  defaultBranch?: string | null;
  /** 判定 merged 用到的主干分支，例如 ["master", "origin/master"]。 */
  mergeBases?: string[];
}

export interface TagRecord {
  name: string;
  targetOid: string;
  /** 标签引用本身指向的对象：附注标签为标签对象 oid，轻量标签同 targetOid。移动标签时作为 expectedOid；旧后端缺省。 */
  objectOid?: string;
  /** 附注标签的标题行；轻量标签为空串（旧后端可能借用提交标题）。 */
  message: string;
  /** 附注标签为打标签时间，轻量标签为提交时间（秒）。 */
  createdAt: number;
  /** 以下字段由新后端提供；旧后端或旧远端组件缺失时界面按「类型未知」降级。 */
  /** true 为附注标签，false 为轻量标签。 */
  annotated?: boolean;
  /** 附注标签是否带签名。 */
  signed?: boolean;
  /** 打标签人；轻量标签为 null。 */
  tagger?: string | null;
  /** 打标签时间（秒）；轻量标签为 null。 */
  taggedAt?: number | null;
  /** 附注正文（不含标题行），可能多行；没有时为空串。 */
  body?: string;
  /** 目标提交的标题。 */
  commitSubject?: string;
  /** 目标提交的作者。 */
  commitAuthor?: string;
  /** 目标提交的提交时间（秒）。 */
  committedAt?: number;
}

/** 标签区间：base（上一个标签）到 head（本标签）之间的提交；base 为 null 表示自仓库起点。 */
export interface TagRange {
  generation: number;
  headOid: string;
  baseOid: string | null;
  /** 区间内提交总数。 */
  total: number;
  offset: number;
  pageSize: number;
  hasMore: boolean;
  /** 当前页提交，新的在前。 */
  commits: HistoryCommit[];
  /** 当前分支是否包含本标签；无 HEAD 或非首页时为 null。 */
  inCurrentBranch: boolean | null;
}

/** 远程上的标签；oid 已解引用，可直接与 TagRecord.targetOid 比较。 */
export interface RemoteTag {
  name: string;
  oid: string;
  /** 远程引用本身的值（附注标签为标签对象 oid）：强制推送的 lease 期望值；旧后端 / 旧远端组件缺省。 */
  objectOid?: string | null;
}

export interface TagState {
  generation: number;
  tags: TagRecord[];
  snapshot: StatusSnapshot;
}

/** 新建分支并放进新的附属工作区的结果：新工作区路径与原仓库写入后的 generation。 */
export interface CreatedWorktree {
  path: string;
  branch: string;
  /** 是否以游离 HEAD 模式创建（`git worktree add --detach`）。 */
  detached?: boolean;
  generation: number;
}

export interface CloneResult {
  path: string;
  opened: OpenedRepository;
  /** 用用户名密码克隆时，凭据是否已交给凭据助手保存的说明。 */
  credentialNote?: string | null;
}

/** HTTP(S) 认证失败的目标：只有协议与主机（含端口），不含路径、用户名或凭据。 */
export interface AuthTarget {
  scheme: "http" | "https";
  host: string;
}

/** HTTP(S) 克隆与同步用的一次性凭据；只作为这一次 Git 进程的认证头，不进入应用数据。 */
export interface HttpCredential {
  username: string;
  password: string;
  /** 成功后交给系统凭据助手保存（没有配置凭据助手时不保存）。 */
  remember: boolean;
  /** 同步操作的认证目标（来自上一次失败的 authTarget）；克隆用克隆地址本身，不需要它。 */
  target?: AuthTarget;
}

export interface CommitPushReport {
  committed: boolean;
  pushed: boolean;
  retryPush: boolean;
  pushUnconfirmed?: boolean;
  oid: string;
  branch: string;
  summary: string;
  pushError: string | null;
  generation: number;
  snapshot: StatusSnapshot;
}

export interface AppFailure {
  code: string;
  message: string;
  generation?: number;
  /** HTTP(S) 认证失败时可就地登录的协议与主机；SSH 等其他失败没有。 */
  authTarget?: AuthTarget;
}

export type DiffSide = "staged" | "unstaged";

export interface FileSelection {
  path: string;
  side: DiffSide;
}

export interface FileRow extends FileChange {
  side: DiffSide;
}

export interface HistoryLabel {
  name: string;
  kind: string;
  current: boolean;
}

export interface HistoryCommit {
  oid: string;
  parents: string[];
  summary: string;
  authorName: string;
  authorEmail: string;
  authoredAt: number;
  labels: HistoryLabel[];
}

export interface HistoryPage {
  generation: number;
  query: string;
  offset: number;
  pageSize: number;
  hasMore: boolean;
  /** ok、empty_repository、empty_branch、no_match。 */
  state: string;
  commits: HistoryCommit[];
  /** current、all，或本地分支名。 */
  scope: string;
  branches: string[];
  head: string | null;
}

/** R6：历史多分支叠加筛选的分支数量上限（与后端 `MAX_HISTORY_SCOPE_BRANCHES` 一致）。 */
export const MAX_HISTORY_SCOPE_BRANCHES = 32;

/** 两点之间的净文件清单：base 为 null 表示与空树比较。 */
export interface CompareFiles {
  generation: number;
  base: string | null;
  head: string;
  files: CommitFileChange[];
}

export interface CommitFileChange {
  path: string;
  originalPath: string | null;
  status: string;
  /** 文本文件的新增与删除行数。未知时缺省，二进制不填计数。 */
  additions?: number | null;
  deletions?: number | null;
  binary?: boolean;
  /** 二进制改动前后的字节数。 */
  oldSize?: number | null;
  newSize?: number | null;
}

export interface IgnoreOutcome {
  snapshot: StatusSnapshot;
  note: string;
}

export interface CommitDetail {
  generation: number;
  commit: HistoryCommit;
  body: string;
  root: boolean;
  merge: boolean;
  selectedParent: string | null;
  files: CommitFileChange[];
  /** 提交签名状态；旧版远端组件不返回。 */
  signature?: CommitSignature | null;
}

/** 提交签名校验结果。 */
export type CommitSignatureStatus = "valid" | "invalid" | "unverifiable" | "unsigned";

export interface CommitSignature {
  status: CommitSignatureStatus;
  signer: string | null;
  key: string | null;
  note: string;
}

export interface FileHistoryPage {
  generation: number;
  path: string;
  offset: number;
  pageSize: number;
  hasMore: boolean;
  /** ok、empty_repository、no_file_history、no_match。 */
  state: string;
  commits: HistoryCommit[];
  scope: string;
  branches: string[];
  head: string | null;
}

export interface CherryPickOutcome {
  generation: number;
  /**
   * 实际创建的提交数。远端只经原生桥接拿到新状态，finish_write 暂未回传 v2 的 cherryPick
   * DTO，因此这里是 undefined（不知道），不是 0。
   */
  created?: number;
  headOid: string | null;
  conflicted: boolean;
  /** 被跳过的提交。同样暂未回传：undefined 表示不知道，不是「一个都没跳过」。 */
  skipped?: string[];
  note: string;
  snapshot: StatusSnapshot;
}

/** 还原预览里的一个目标提交：顺序与调用方确认的列表一致（由新到旧）。 */
export interface RevertTarget {
  oid: string;
  summary: string;
  authorName: string;
  authoredAt: number;
}

export interface RevertOutcome {
  generation: number;
  /** ok / revert_conflict，或预览、确认被拒绝的原因代码。 */
  code: string;
  eligible: boolean;
  wrote: boolean;
  /** 预览时是当时的 HEAD；确认后是写入完成后的 HEAD。 */
  headOid: string | null;
  /** 按输入顺序（由新到旧）排列的目标提交。 */
  targets: RevertTarget[];
  /**
   * 实际创建的逆向提交数。远端只经原生桥接拿到新状态，finish_write 暂未回传 v2 的 revert
   * DTO，因此这里是 undefined（不知道），不是 0。
   */
  created?: number;
  /** 是否停在冲突。为 true 时 created 可能小于目标数。 */
  conflicted: boolean;
  note: string;
  snapshot: StatusSnapshot;
}

/**
 * 修订最近提交的预览与写入结果（字段与 Rust AmendOutcome 的 camelCase 一致）。
 * 预览返回未截断的原说明、原提交文件、当前暂存路径与快照令牌；确认成功返回新 HEAD。
 */
export interface AmendOutcome {
  generation: number;
  /** ok、amend_token_unavailable，或预览/确认被拒绝的原因代码。 */
  code: string;
  /**
   * 这次修订能不能确认。远端预览拿不到暂存区快照令牌时直接给 false：本机核对不了暂存区，
   * 重新预览也拿不到令牌，界面据此说明「请在远端终端执行修订」而不是引导反复预览。
   */
  eligible: boolean;
  wrote: boolean;
  /** 预览时是原 HEAD；确认成功时是新的 HEAD。 */
  headOid: string | null;
  /** 原提交的父提交；首个提交为空。 */
  parentOid: string | null;
  /** 原提交的主题行；确认成功后是新说明的主题行。 */
  summary: string;
  /** 预览返回未截断的原说明；原文非法 UTF-8 或超过草稿上限时为空，并由 note 说明。 */
  message: string;
  /** 原提交修改的文件。 */
  files: CommitFileChange[];
  /** 当前暂存区中的路径（未暂存和未跟踪文件不在其中）。 */
  stagedPaths: string[];
  /** 完整暂存快照的令牌；读取失败时为空。 */
  stagedToken: string | null;
  note: string;
  snapshot: StatusSnapshot;
}

export interface StashPreview {
  trackedCount: number;
  untrackedCount: number;
  ignoredCount: number;
  trackedPaths: string[];
  untrackedPaths: string[];
  ignoredPaths: string[];
  includeUntracked: boolean;
  stagedOnly?: boolean;
  keepIndex?: boolean;
  stagedCount?: number;
  stagedPaths?: string[];
  selectedPaths?: string[];
  willSaveCount?: number;
  willSavePaths?: string[];
  canSave: boolean;
  summary: string;
}

export interface StashRecord {
  oid: string;
  message: string;
  committedAt: number;
  /** R6：储藏记录的首个父提交 OID（基线提交），用于历史视图标注储藏徽标；旧版远端缺失时缺省。 */
  parentOid?: string | null;
}

export interface StashState {
  generation: number;
  preview: StashPreview;
  records: StashRecord[];
  snapshot: StatusSnapshot;
}

export interface StashSaveResult {
  oid: string;
  note: string;
  state: StashState;
}

export interface StashFileChange {
  path: string;
  originalPath: string | null;
  status: string;
  untracked: boolean;
  additions?: number | null;
  deletions?: number | null;
  binary?: boolean;
  oldSize?: number | null;
  newSize?: number | null;
}

export interface StashDetail {
  generation: number;
  oid: string;
  message: string;
  committedAt: number;
  files: StashFileChange[];
}

export interface StashApplyResult {
  generation: number;
  oid: string;
  kept: boolean;
  operation: string;
  conflicted: boolean;
  conflictPaths: string[];
  canAbortMerge: boolean;
  note: string;
  snapshot: StatusSnapshot;
}

/** R4：工作台轻量储藏计数（仅执行 `git stash list`，不扫描工作区）。 */
export interface StashCountResult {
  generation: number;
  count: number;
  records: StashRecord[];
}

/** R4：储藏单文件恢复到工作区的实际动作：`write`（写入文件内容）或 `delete`（移除工作区文件）。 */
export type StashRestoreFileAction = "write" | "delete";

/** R4：储藏单文件恢复到工作区的只读预览（不写磁盘、索引或 HEAD，不删除原储藏）。 */
export interface StashRestoreFilePreview {
  generation: number;
  stashOid: string;
  path: string;
  untracked: boolean;
  action: StashRestoreFileAction;
  worktreeExists: boolean;
  worktreeDirty: boolean;
  stagedDirty: boolean;
  willOverwriteWorktree: boolean;
  note: string;
}

/** R4：储藏单文件恢复到工作区的执行结果（仅写工作区，不删除原储藏，不修改索引与 HEAD）。 */
export interface StashRestoreFileResult {
  generation: number;
  stashOid: string;
  path: string;
  untracked: boolean;
  action: StashRestoreFileAction;
  note: string;
  snapshot: StatusSnapshot;
}

export interface MergePreview {
  generation: number;
  source: string;
  target: string;
  headOid: string | null;
  dirty: boolean;
  localPaths: string[];
  canStart: boolean;
  operation: string;
  note: string;
  /** 当前所在分支；目标不是它时开始合并会先切换。 */
  current: string | null;
  needsSwitch: boolean;
  /** 来源有、目标没有的提交数（合并会带入）。 */
  incoming: number;
  /** 目标有、来源没有的提交数；为 0 时可以快进。 */
  outgoing: number;
  upToDate: boolean;
  fastForward: boolean;
  commits: HistoryCommit[];
  files: CommitFileChange[];
  filesTotal: number;
  /** clean / conflicts / unknown */
  conflictCheck: string;
  conflictPaths: string[];
  /** dirty / operation / detached / same / remote_target / up_to_date */
  blocker: string | null;
  /** 目标与来源的共同祖先；查看单个文件带入了什么时作为比较起点。 */
  baseOid?: string | null;
  /** 来源分支顶端提交。 */
  sourceOid?: string | null;
}

export interface ContainingBranch {
  name: string;
  remote: boolean;
  current: boolean;
}

/** 包含某个提交的分支：这次提交在哪些分支上生效。 */
export interface CommitBranches {
  generation: number;
  oid: string;
  branches: ContainingBranch[];
  total: number;
  current: string | null;
}

/** 仓库当前检出的分支（直接读 HEAD 文件）。 */
/** worktree 总览的一项：每项自带状态来源与读取时间，缺失与未知分开表达（R3）。 */
export interface WorktreeItem {
  path: string;
  /** 所属主仓库的工作区路径；无法归属时为 null。 */
  mainPath: string | null;
  branch: string | null;
  detached: string | null;
  missing: boolean;
  /** 是 git worktree add 建出来的附属工作区。 */
  linked: boolean;
  locked: boolean;
  /** `git worktree lock --reason` 附带的锁定原因。 */
  lockReason?: string | null;
  /** Git 标记为可清理（prunable）的失效工作区记录。 */
  prunable?: boolean;
  /** Git 给出的可清理原因文本。 */
  prunableReason?: string | null;
  /** 这一项来自最近仓库列表；枚举出来的附属工作区可能不在其中。 */
  recent: boolean;
  /** 未提交状态读不到时为 null，界面显示未知而不是「干净」。 */
  dirty: boolean | null;
  changed: number | null;
  staged: number | null;
  unstaged: number | null;
  untracked: number | null;
  conflicted: number | null;
  /** 本地 upstream 及其计数；没有实时核对过远程时只代表本地记录。 */
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  liveRemoteChecked: boolean;
  remoteCheckedAtMs: number | null;
  remoteCheckStale: boolean;
  status: "ready" | "unknown" | "missing";
  /** 该项的失败或限制说明；空字符串表示没有。 */
  note: string;
  /** 读到状态的时间；失败、超限、缺失这类没读到的项为 null，界面不得拿它冒充当前状态。 */
  checkedAtMs: number | null;
}

export interface BatchSyncPreview {
  generation: number;
  commonId: string;
  branch: string | null;
  upstream: string | null;
  headOid: string | null;
  targetOid: string | null;
  blocker: string | null;
  token: string | null;
  commits: HistoryCommit[];
  files: CommitFileChange[];
}

/** 只在项目总览中持有。预览与执行必须使用同一次打开的会话。 */
export interface BatchSyncSession {
  overview: (requestId: number) => Promise<WorktreeOverview>;
  preview: (fetch: boolean, requestId: number) => Promise<BatchSyncPreview>;
  apply: (fetch: boolean, plan: BatchSyncPreview, requestId: number) => Promise<void>;
  close: () => Promise<void>;
}

export interface WorktreeOverview {
  items: WorktreeItem[];
  checkedAtMs: number;
}

export interface RepoHead {
  path: string;
  branch: string | null;
  detached: string | null;
  missing: boolean;
  /** 是 `git worktree add` 建出来的附属工作区。 */
  worktree: boolean;
  /** 附属工作区所属主仓库的工作目录。 */
  mainPath: string | null;
}

export interface ConflictEntry {
  path: string;
  kind: string;
  summary: string;
}

export interface MergeSession {
  generation: number;
  operation: string;
  canContinue: boolean;
  canAbort: boolean;
  source: string | null;
  target: string | null;
  headOid: string | null;
  conflicts: ConflictEntry[];
  unresolved: number;
  note: string;
  snapshot: StatusSnapshot;
  /** 开始前从哪个分支切换过来（目标不是原当前分支时）。 */
  switchedFrom?: string | null;
  /** 以快进方式完成，没有创建合并提交。 */
  fastForwarded?: boolean;
  /** 变基已完成，没有推送。 */
  rebased?: boolean;
  /** 压缩合并（Squash）已完成：来源分支净改动已汇总到暂存区，HEAD 未前移，等待用户显式提交。 */
  squashed?: boolean;
  /** 压缩合并默认摘要（来自 `.git/SQUASH_MSG`）。 */
  squashMessage?: string | null;
}

export interface ConflictSide {
  present: boolean;
  binary: boolean;
  truncated: boolean;
  text: string | null;
  summary: string;
  /** 这一侧的字节数；读取被截断时缺省。 */
  size?: number | null;
}

export interface ConflictView {
  generation: number;
  path: string;
  kind: string;
  editable: boolean;
  ours: ConflictSide;
  theirs: ConflictSide;
  result: ConflictSide;
  note: string;
}

export interface MergeComplete {
  operation: "merge" | "rebase" | "cherry-pick" | "revert";
  oid: string;
  generation: number;
  summary: string;
  files: string[];
  snapshot: StatusSnapshot;
}

export interface AbortImpact {
  generation: number;
  wrote: boolean;
  paths: string[];
  stashOids: string[];
  note: string;
  snapshot: StatusSnapshot;
}

/** HEAD 操作记录的一条：index 是 HEAD@{index}，0 为当前。 */
export interface ReflogEntry {
  index: number;
  oid: string;
  /** commit、amend、checkout、rebase、reset、merge、pull、cherry-pick、revert、clone、branch、other。 */
  action: string;
  /** Git 记录的原始说明。 */
  message: string;
  /** 记录时间（秒）。 */
  at: number;
  summary: string;
}

export interface ReflogList {
  generation: number;
  headOid: string | null;
  branch: string | null;
  detached: boolean;
  entries: ReflogEntry[];
  truncated: boolean;
}

/** 恢复预览：dropped 为恢复后当前分支不再包含的提交，recovered 为重新找回的提交。 */
export interface ReflogRestorePreview {
  generation: number;
  target: string;
  headOid: string | null;
  branch: string | null;
  dropped: CommitBrief[];
  droppedTruncated: boolean;
  recovered: CommitBrief[];
  recoveredTruncated: boolean;
  canRestore: boolean;
  blocker: string | null;
  note: string;
  localPaths: string[];
}

export interface ReflogRestoreResult {
  generation: number;
  previousHead: string;
  headOid: string;
  branch: string;
  snapshot: StatusSnapshot;
}

/** 交互式变基计划里的一条提交（由旧到新，即应用顺序）。 */
export interface RebasePlanCommit {
  oid: string;
  summary: string;
  /** 完整提交说明，用于改说明与压缩时预填。 */
  message: string;
  authorName: string;
  authoredAt: number;
}

/** 交互式变基计划：base..HEAD 的提交，以及是否已推送（只看本地远程跟踪记录）。 */
export interface InteractiveRebasePlan {
  generation: number;
  base: string;
  headOid: string;
  branch: string;
  commits: RebasePlanCommit[];
  published: boolean;
  publishedRefs: string[];
  note: string;
}

export type RebaseAction = "pick" | "reword" | "squash" | "fixup" | "drop";

/** 交互式变基的一步；message 只写在一组（pick/reword 加其后的 squash/fixup）的第一步上。 */
export interface RebaseStep {
  oid: string;
  action: RebaseAction;
  message?: string | null;
}

/** 交互式变基结果：completed 为 false 时停在冲突或暂停上，走现有合并界面继续/中止。 */
export interface InteractiveRebaseResult {
  generation: number;
  completed: boolean;
  previousHead: string;
  headOid: string | null;
  branch: string;
  note: string;
  snapshot: StatusSnapshot;
}

export interface UndoResult {
  generation: number;
  code: string;
  eligible: boolean;
  wrote: boolean;
  headOid: string;
  parentOid: string | null;
  summary: string;
  reason: string;
  snapshot: StatusSnapshot;
}

/**
 * 一个仓库的终端快照。`seq` 是 `output` 覆盖的最后一个事件序号：附着之后只接受
 * 同一 `sessionId` 且序号更大的输出/退出事件，否则会在重放时重复写入。
 */
export interface TerminalSnapshot {
  sessionId: string;
  repoPath: string;
  /** 终端类型 id 与显示名（后端探测结果）。旧数据缺省时界面按 shell 文件名显示。 */
  profile?: string;
  label?: string;
  shell: string;
  cwd: string;
  running: boolean;
  exitCode: number | null;
  signal: string | null;
  seq: number;
  output: string;
  replayTruncated?: boolean;
}

export interface TerminalOutputEvent {
  sessionId: string;
  seq: number;
  data: string;
  replay?: boolean;
}

export interface TerminalExitEvent {
  sessionId: string;
  seq: number;
  exitCode: number;
  signal: string | null;
}

/** 关窗确认事件里的一项：仍在运行、按仓库保留的终端会话。 */
export interface TerminalActivity {
  sessionId: string;
  repoPath: string;
}

export interface TerminalCloseRequested {
  sessions: TerminalActivity[];
}

/** 本机可用的终端类型；`path` 只用于在设置里展示。 */
export interface TerminalProfile {
  id: string;
  label: string;
  path: string;
}

/** 终端偏好：默认终端类型（null 表示平台默认）与字号。 */
export interface TerminalPrefs {
  profile?: string | null;
  fontSize: number;
}

export interface DiscardFilePlan {
  path: string;
  originalPath: string | null;
  staged: ChangeKind;
  unstaged: ChangeKind;
  untracked: boolean;
  impact: string;
  recovery: string;
}

export interface DiscardResult {
  generation: number;
  wrote: boolean;
  files: DiscardFilePlan[];
  boundary: string;
  snapshot: StatusSnapshot;
  /** R17：本次放弃写入的备份清单 ID；预览、未备份或旧后端时缺省。 */
  backupId?: string | null;
  /** R17：超出单次备份上限、不会备份的路径（预览时即列出）。 */
  backupSkipped?: string[];
}

/** 逐行追溯里的一个提交；未提交的行归到 uncommitted 的虚拟提交上。 */
export interface BlameCommit {
  oid: string;
  author: string;
  /** 作者时间（Unix 秒）。 */
  authorTime: number;
  summary: string;
  uncommitted: boolean;
  boundary: boolean;
  previousPath: string | null;
  /** 作者邮箱（去掉尖括号）。 */
  authorMail?: string;
  /** 「追溯这次改动之前」的父提交；文件在这个提交里新建或到了历史边界时为 null。 */
  previousOid?: string | null;
  /** 父提交里这个文件的路径。 */
  previousFile?: string | null;
}

/** 逐行追溯的只读选项（git blame -w / -M -C / --ignore-revs-file）。 */
export interface BlameOptions {
  ignoreWhitespace: boolean;
  detectMoves: boolean;
  ignoreRevs: boolean;
}

/** 连续归属同一提交的一段行：start 是当前文件里 1 起算的行号。 */
export interface BlameRange {
  start: number;
  count: number;
  commit: number;
  origStart: number;
}

export interface FileBlame {
  generation: number;
  path: string;
  lines: number;
  commits: BlameCommit[];
  ranges: BlameRange[];
}

/** 逐行追溯窗口：追溯结果 + 每一行内容；revision 为 null 时是工作区当前内容。 */
export interface BlameView {
  blame: FileBlame;
  text: string[];
  revision: string | null;
  /** 仓库根目录有 .git-blame-ignore-revs。 */
  ignoreRevsAvailable?: boolean;
  /** 这次结果实际用上的选项。 */
  options?: BlameOptions;
}

/** 打开远端仓库前浏览到的一个条目（R10）：只读事实，不含任何文件内容。 */
export interface RemoteDirectoryEntry {
  name: string;
  isDir: boolean;
  /** 含 `.git` 文件或目录。 */
  isRepository: boolean;
  /** 目录能否列出；不能时 reason 给出原因（例如没有读取权限）。 */
  readable: boolean;
  reason?: string;
}

/** 一个远端目录的列表：最多 limit 条，超出时 truncated 为 true。 */
export interface RemoteDirectoryListing {
  path: string;
  parent: string | null;
  home: string | null;
  isRepository: boolean;
  entries: RemoteDirectoryEntry[];
  truncated: boolean;
  hiddenCount: number;
  limit: number;
}

/** 建立浏览会话的结果：首次需要安装组件时与打开仓库共用同一份确认。 */
export type RemoteBrowseOpenOutcome =
  | { kind: "browse"; browseId: string }
  | { kind: "install_required"; version: string; size: number; confirmationId: string };

/** R12：Git 命令活动日志来源（本地桌面 / SSH 远端 agent）。 */
export type GitActivitySource = "local" | "remote";
/** R12：Git 命令活动日志操作类型（读取 / 写入）。 */
export type GitActivityKind = "read" | "write";
/** R12：Git 命令活动日志结果状态。 */
export type GitActivityStatus = "ok" | "error" | "cancelled";

/** R12：单条脱敏后的 Git 命令执行记录（仅驻留内存，不落盘，不含 extra_env / stdin）。 */
export interface GitActivityEntry {
  id: number;
  timestampMs: number;
  source: GitActivitySource;
  kind: GitActivityKind;
  args: string[];
  durationMs: number;
  status: GitActivityStatus;
  exitCode: number | null;
  stdoutExcerpt: string;
  stderrExcerpt: string;
}

/** R8：Git 配置修改作用域。 */
export type GitConfigScope = "local" | "global";
/** R8：单个白名单配置项在当前上下文的生效来源。 */
export type GitConfigSource = "local" | "global" | "system" | "unset";

/** R8：单个白名单 Git 配置项的多作用域视图。 */
export interface GitConfigEntry {
  key: string;
  localValue: string | null;
  globalValue: string | null;
  effectiveValue: string | null;
  source: GitConfigSource;
  /** R8：system 作用域的值；旧后端 / 旧远端组件缺省。 */
  systemValue?: string | null;
  /** R8：各作用域值所在的配置文件（`--show-origin`）；旧后端缺省。 */
  origins?: GitConfigOrigins;
  /** R8：键元数据（分组、取值类型、可选值）；旧后端缺省时按文本处理。 */
  spec?: GitConfigKeySpec | null;
}

/** R8：配置值来源文件。 */
export interface GitConfigOrigins {
  local?: string | null;
  global?: string | null;
  system?: string | null;
}

/** R8：白名单配置键的取值类型。 */
export type GitConfigValueKind = "bool" | "enum" | "text" | "path" | "email";

/** R8：白名单配置键的元数据。 */
export interface GitConfigKeySpec {
  key: string;
  /** 分组标识：identity、commit、signing、sync、merge、core 等。 */
  group: string;
  kind: GitConfigValueKind;
  /** enum 的可选值。 */
  options?: string[];
}

/** R8：Git 配置白名单快照。无仓库时 hasRepo 为 false 且 generation 为 null/缺省。 */
export interface GitConfigSnapshot {
  hasRepo: boolean;
  generation?: number | null;
  entries: GitConfigEntry[];
}

/** R4：`commit.template` 读取结果。缺失、不可读或超限时只返回 warning 不阻塞提交。 */
export interface CommitTemplateResult {
  configured: boolean;
  path?: string | null;
  content?: string | null;
  warning?: string | null;
}

/** R4：单次提交的 GPG/SSH 签名策略。 */
export type CommitGpgSign = "default" | "sign" | "no-sign";

/** R4：单次提交的可选参数。 */
export interface CommitOptions {
  signoff: boolean;
  gpgSign: CommitGpgSign;
  allowEmpty: boolean;
  noVerify: boolean;
}

/** R5：`git log -L` 行历史中的单条提交及对应片段差异。 */
export interface LineHistoryEntry {
  commit: HistoryCommit;
  filePath: string;
  patch: string;
  lines: DiffLine[];
}

/** R5：选区行历史响应。 */
export interface LineHistory {
  generation: number;
  path: string;
  startLine: number;
  endLine: number;
  rev?: string | null;
  entries: LineHistoryEntry[];
  hasMore: boolean;
}

/** R5：任意提交引用解析结果（`git rev-parse --verify <rev>^{commit}`）。 */
export interface ResolvedRevision {
  generation: number;
  input: string;
  oid: string;
  summary: string;
  authorName: string;
  authoredAt: number;
}

/** R1：受保护任意提交重置模式。 */
export type ResetMode = "soft" | "mixed" | "hard";

/** R1：任意提交重置前的只读预览。 */
export interface ResetPreview {
  generation: number;
  target: string;
  targetSummary: string;
  targetAuthorName: string;
  targetAuthoredAt: number;
  headOid: string | null;
  headSummary: string | null;
  branch: string | null;
  dropped: CommitBrief[];
  droppedTruncated: boolean;
  recovered: CommitBrief[];
  recoveredTruncated: boolean;
  stagedPaths: string[];
  unstagedPaths: string[];
  untrackedPaths: string[];
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  hasDirtyTracked: boolean;
  canReset: boolean;
  blocker: string | null;
  note: string;
}

/** R1：任意提交重置执行结果。 */
export interface ResetResult {
  generation: number;
  mode: ResetMode;
  previousHead: string;
  headOid: string;
  branch: string;
  note: string;
  snapshot: StatusSnapshot;
}

/** R2：合并模式（创建合并提交 / 仅快进 / 变基 / 压缩合并）。 */
export type MergeMode = "merge" | "ff-only" | "rebase" | "squash";

/** R3：精细化 Stash 预览与保存选项。 */
export interface StashOptions {
  includeUntracked?: boolean;
  stagedOnly?: boolean;
  keepIndex?: boolean;
  paths?: string[];
}

/** R3：从指定 Stash 记录新建分支并应用的结果（`git stash branch`）。 */
export interface StashBranchResult {
  generation: number;
  oid: string;
  branch: string;
  /** 若应用发生冲突，原 Stash 记录按 Git 语义保留。 */
  kept: boolean;
  conflicted: boolean;
  conflictPaths: string[];
  note: string;
  snapshot: StatusSnapshot;
}

/** R6：创建附属工作区的模式。 */
export type WorktreeCreateMode = "new-branch" | "existing-branch" | "detach";

/** R6：单条可清理的失效工作区记录。 */
export interface WorktreePruneEntry {
  path: string;
  reason: string;
}

/** R6：`git worktree prune --dry-run` 只读预览。 */
export interface WorktreePrunePreview {
  generation: number;
  entries: WorktreePruneEntry[];
  note: string;
}

/** R6：`git worktree prune` 清理结果。 */
export interface WorktreePruneResult {
  generation: number;
  pruned: WorktreePruneEntry[];
  note: string;
}

/** R6：`git worktree lock/unlock` 操作结果。 */
export interface WorktreeLockResult {
  generation: number;
  path: string;
  locked: boolean;
  reason?: string | null;
  note: string;
}

/** R7 / R4：导出补丁的来源（工作区未提交改动、提交列表或储藏记录）。 */
export type PatchExportSource =
  | { kind: "worktree"; paths?: string[]; stagedOnly?: boolean }
  | { kind: "commits"; oids: string[] }
  | { kind: "stash"; oid: string };

/** R7 / R4：导出补丁结果。 */
export interface PatchExportResult {
  generation: number;
  patchText: string;
  byteLen: number;
  fileCount: number;
  /** R4：储藏来源导出时包含的未跟踪新文件数量；非储藏来源或旧后端缺省。 */
  untrackedCount?: number;
  note: string;
}

/** R5：按仓库配置的提交说明 Issue / Ticket 自动链接规则（仅存于应用 `state.json`，不修改 `.git/config`）。 */
export interface AutolinkRule {
  id: string;
  pattern: string;
  urlTemplate: string;
  enabled: boolean;
}

/** R7：应用补丁模式。 */
export type PatchApplyMode = "worktree" | "index" | "three-way";

/** R7：补丁预检中的单文件统计。 */
export interface PatchFileStat {
  path: string;
  additions?: number | null;
  deletions?: number | null;
  binary: boolean;
}

/** R7：应用补丁只读预检结果。 */
export interface PatchApplyPreview {
  generation: number;
  files: PatchFileStat[];
  additions: number;
  deletions: number;
  canApplyClean: boolean;
  canApplyIndex: boolean;
  canApplyThreeWay: boolean;
  note: string;
  errorDetail?: string | null;
}

/** R7：应用补丁执行结果。 */
export interface PatchApplyResult {
  generation: number;
  mode: PatchApplyMode;
  appliedFiles: string[];
  hasConflicts: boolean;
  conflictPaths: string[];
  note: string;
  snapshot: StatusSnapshot;
}

/** R7：桌面端受控只读读取本机 `.patch`/`.diff` 文件的结果。 */
export interface ReadPatchFileResult {
  path: string;
  content: string;
  byteLen: number;
}

/** R11：桌面端受控原子写出审阅 Markdown 文件的结果。 */
export interface SaveReviewMarkdownResult {
  path: string;
  byteLen: number;
}

/** R9：外部工具类别（仅本地仓库）。 */
export type ExternalToolKind = "editor" | "terminal" | "diffTool" | "mergeTool";

/** R9：单个外部工具配置项（预设标识、可执行文件绝对路径与纯参数数组模板）。 */
export interface ExternalToolEntry {
  presetId?: string | null;
  executable: string;
  args: string[];
}

/** R9：持久化于 `state.json` 的外部工具配置集合。 */
export interface ExternalToolsConfig {
  /** 旧单槽位（只读兼容输入）：`tools` 为空且旧槽位有值时由后端迁移为 tools + defaults。 */
  editor: ExternalToolEntry;
  terminal: ExternalToolEntry;
  diffTool: ExternalToolEntry;
  mergeTool: ExternalToolEntry;
  /** R11：已配置的多个工具；旧响应缺省。 */
  tools?: ConfiguredExternalTool[];
  /** R11：各类别的全局默认工具 id。 */
  defaults?: ExternalToolDefaults;
  /** R11：仓库键 → 各类别默认工具 id，优先于全局默认。 */
  repoDefaults?: Record<string, ExternalToolDefaults>;
}

/** R11：一个已配置的外部工具。 */
export interface ConfiguredExternalTool {
  id: string;
  kind: ExternalToolKind;
  presetId?: string | null;
  name: string;
  executable: string;
  args: string[];
  version?: string | null;
}

/** R11：各类别的默认工具 id；缺省表示未指定。 */
export interface ExternalToolDefaults {
  editor?: string | null;
  terminal?: string | null;
  diffTool?: string | null;
  mergeTool?: string | null;
}

/** R9：只读探测到的已安装本机外部工具。 */
export interface DetectedExternalTool {
  kind: ExternalToolKind;
  presetId: string;
  name: string;
  executable: string;
  defaultArgs: string[];
  /** R12：产品版本（JetBrains 读 product-info.json）；未知时缺省。 */
  version?: string | null;
  /** R12：构建号，同产品多版本按它降序。 */
  buildNumber?: string | null;
  /** R12：同产品多版本中的推荐默认项。 */
  recommended?: boolean;
}

/** R9：启动本地外部工具的结构化请求。 */
export interface ExternalToolLaunchRequest {
  kind: ExternalToolKind;
  repoPath: string;
  /** R11：指定工具；缺省 → 仓库默认 → 全局默认。 */
  toolId?: string | null;
  relativePath?: string | null;
  originalPath?: string | null;
  line?: number | null;
  col?: number | null;
  staged?: boolean | null;
  oldRev?: string | null;
  newRev?: string | null;
}

/** R9：启动本地外部工具的结果摘要。 */
export interface ExternalToolLaunchResult {
  kind: ExternalToolKind;
  executable: string;
  launchedArgs: string[];
  note: string;
}

/* ------------------------------------------------------------------ *
 * 高频体验打磨与核心短板补齐（R1–R8）
 * ------------------------------------------------------------------ */

/** R1：脏工作区「暂存并切换（Stash & Switch）」模式：留在储藏或切换后尝试带回。 */
export type SwitchWithStashMode = "keep" | "apply";

/** R1：脏工作区「暂存并切换（Stash & Switch）」执行结果。 */
export interface SwitchWithStashResult {
  generation: number;
  branchState: BranchState;
  snapshot: StatusSnapshot;
  stashOid: string;
  mode: SwitchWithStashMode | string;
  applied: boolean;
  /** 始终保留刚创建的储藏记录，不静默丢弃改动。 */
  kept: boolean;
  conflicted: boolean;
  conflictPaths: string[];
  note: string;
}

/** R2：历史单文件恢复目标：`at`（此提交版本）或 `before`（此提交之前/父提交版本）。 */
export type RestoreCommitFileMode = "at" | "before";

/** R2：历史单文件恢复到工作区的实际动作：`write`（写入内容）或 `delete`（删除工作区文件）。 */
export type RestoreCommitFileAction = "write" | "delete";

/** R2：历史单文件恢复到工作区的只读预览。 */
export interface RestoreCommitFilePreview {
  generation: number;
  commitOid: string;
  sourceOid: string;
  mode: RestoreCommitFileMode;
  path: string;
  action: RestoreCommitFileAction;
  worktreeExists: boolean;
  worktreeDirty: boolean;
  stagedDirty: boolean;
  willOverwriteWorktree: boolean;
  note: string;
}

/** R2：历史单文件恢复到工作区的执行结果（仅写工作区，不写索引与 HEAD）。 */
export interface RestoreCommitFileResult {
  generation: number;
  commitOid: string;
  sourceOid: string;
  mode: RestoreCommitFileMode;
  path: string;
  action: RestoreCommitFileAction;
  note: string;
  snapshot: StatusSnapshot;
}

/** R3：Git Bisect 单步标记结论。 */
export type BisectVerdict = "good" | "bad" | "skip";

/** R3：可视化 Git Bisect 当前状态（支持自动接管外部终端启动的 bisect 会话）。 */
export interface BisectState {
  active: boolean;
  generation: number;
  originalRef?: string | null;
  currentOid?: string | null;
  currentSummary?: string | null;
  badOid?: string | null;
  goodOids: string[];
  skipOids: string[];
  remainingSteps?: number | null;
  remainingCommits?: number | null;
  culpritOid?: string | null;
  culpritSummary?: string | null;
  statusNote: string;
}

/** R3：Git Bisect 写操作（start / mark / reset）的统一返回结果。 */
export interface BisectActionResult {
  generation: number;
  bisectState: BisectState;
  snapshot: StatusSnapshot;
  note: string;
}

/** R4：预览式清理未跟踪文件的单条待清理项。 */
export interface CleanEntry {
  path: string;
  isDir: boolean;
  ignored: boolean;
}

/** R4：`git clean` 只读 dry-run 预览结果。 */
export interface CleanPreview {
  generation: number;
  includeDirectories: boolean;
  includeIgnored: boolean;
  entries: CleanEntry[];
  totalCount: number;
  truncated: boolean;
  note: string;
}

/** R4：`git clean` 精确路径清理结果。 */
export interface CleanResult {
  generation: number;
  removedPaths: string[];
  note: string;
  snapshot: StatusSnapshot;
}

/** R7：持久化于 `state.json` 的自定义全局快捷键覆盖表（规范化键位串，null 表示显式清除默认绑定）。 */
export type KeybindingOverrides = Record<string, string | null>;

/** R8：本机 CLI 命令行唤起请求（冷启动或单实例热唤起）。 */
export type CliLaunchRequest =
  | { kind: "openPath"; path: string }
  | { kind: "error"; message: string };

/* ------------------------------------------------------------------ *
 * 标签、配置、外部工具补强与 UI/UX 打磨：契约类型（与 src-tauri/crates/twiglane-core/src/model.rs 同形）
 * ------------------------------------------------------------------ */

/** R5：标签签名验证状态。 */
export type TagVerifyStatus = "valid" | "invalid" | "unverifiable" | "unsigned";

/** R5：单个标签的签名验证结果；按 (name, tagOid) 缓存。 */
export interface TagVerifyResult {
  name: string;
  tagOid: string;
  status: TagVerifyStatus;
  /** missing_key、no_allowed_signers、tool_missing、expired_key、revoked_key、bad_signature 等。 */
  reason?: string | null;
  signer?: string | null;
  key?: string | null;
  /** gpg、ssh 或 x509。 */
  format?: string | null;
  note: string;
}

export interface TagVerifyReport {
  generation: number;
  results: TagVerifyResult[];
}

/** R3：拉取远程标签时没有拉取的一项。 */
export interface TagFetchIssue {
  name: string;
  /** conflict（本地同名不同指向，未覆盖）、missing（远程不存在）或 failed。 */
  reason: string;
  localOid?: string | null;
  remoteOid?: string | null;
  message: string;
}

/** R3：拉取远程标签结果；凭据保存说明在 state.snapshot.credentialNote。 */
export interface TagFetchResult {
  generation: number;
  remote: string;
  all: boolean;
  fetched: string[];
  issues: TagFetchIssue[];
  state: TagState;
}

/** R6：变更日志分组方式。 */
export type ChangelogGrouping = "time" | "conventional";
/** R6：变更日志输出格式。 */
export type ChangelogFormat = "markdown" | "text";

export interface ChangelogOptions {
  grouping: ChangelogGrouping;
  includeMerges: boolean;
  format: ChangelogFormat;
}

/** R6：变更日志写到哪里；文件路径须为绝对路径（来自保存对话框）。 */
export type ChangelogTarget = { kind: "file"; path: string } | { kind: "clipboard" };

export type ChangelogPhase = "counting" | "writing" | "finishing" | "done";

/** R6：经 Channel 回报的进度。total 在统计完成前缺省。 */
export interface ChangelogProgress {
  jobId: string;
  phase: ChangelogPhase;
  done: number;
  total?: number | null;
}

export interface ChangelogExportResult {
  jobId: string;
  baseOid: string | null;
  headOid: string;
  total: number;
  written: number;
  bytes: number;
  path?: string | null;
  /** 剪贴板目标的正文。 */
  content?: string | null;
}

/** R6/R7：区间文件列表的一页；统计只覆盖当前页。 */
export interface CompareFilesPage {
  generation: number;
  base: string | null;
  head: string;
  files: CommitFileChange[];
  total: number;
  offset: number;
  hasMore: boolean;
  /** 统计范围，当前固定为 "page"。 */
  statsScope: string;
  /** 是否做了重命名探测；超大区间自动降级为 false。 */
  renameDetection: boolean;
}

/** R8：全部配置视图中的一项（只读、已脱敏）。 */
export interface GitConfigListEntry {
  key: string;
  value: string;
  /** system、global、local、worktree 或 command。 */
  scope: string;
  origin: string;
  redacted: boolean;
  /** 是否在白名单内、可在上方编辑。 */
  editable: boolean;
}

export interface GitConfigListAll {
  hasRepo: boolean;
  generation?: number | null;
  entries: GitConfigListEntry[];
}

/** R9：身份档案匹配规则。 */
export type IdentityRuleKind = "remoteHost" | "pathPrefix";

export interface IdentityRule {
  kind: IdentityRuleKind;
  pattern: string;
}

/** R9：应用内身份档案（不含私钥内容）。 */
export interface IdentityProfile {
  id: string;
  label: string;
  userName: string;
  userEmail: string;
  /** gpg.format：openpgp、ssh 或 x509。 */
  signingFormat?: string | null;
  /** user.signingkey：密钥 ID 或公钥路径。 */
  signingKey?: string | null;
  /** commit.gpgsign。 */
  signCommits?: boolean | null;
  rules: IdentityRule[];
}

export interface IdentityProfilesState {
  profiles: IdentityProfile[];
  /** 已选择「不再提示」的仓库键（上限 500）。 */
  promptDismissed: string[];
}

export interface IdentityApplyFailure {
  key: string;
  code: string;
  message: string;
}

/** R9：应用身份档案结果：已写入项与失败项分别报告，不回滚已写项。 */
export interface IdentityApplyResult {
  generation: number;
  profileId: string;
  written: string[];
  failed: IdentityApplyFailure[];
  config: GitConfigSnapshot;
}

/** R10：可编辑的忽略规则文件。 */
export type IgnoreFileKind = "gitignore" | "exclude";

export interface IgnoreFileContent {
  generation: number;
  kind: IgnoreFileKind;
  path: string;
  exists: boolean;
  content: string;
  /** 内容 SHA-256；文件不存在时为空串。保存时作为 expectedHash。 */
  hash: string;
}

export interface IgnoreFileWriteResult {
  generation: number;
  file: IgnoreFileContent;
  snapshot: StatusSnapshot;
}

export interface IgnoredTrackedFiles {
  generation: number;
  paths: string[];
  total: number;
  truncated: boolean;
}

export interface UntrackResult {
  generation: number;
  untracked: string[];
  snapshot: StatusSnapshot;
}

/** R17：放弃备份中的单个文件。 */
export interface DiscardBackupFile {
  path: string;
  untracked: boolean;
  hasWorktree: boolean;
  hasIndex: boolean;
  size: number;
}

/** R17：一次放弃写入的备份清单。 */
export interface DiscardBackup {
  id: string;
  /** Unix 秒。 */
  createdAt: number;
  expiresAt: number;
  files: DiscardBackupFile[];
  skipped?: string[];
}

export interface DiscardBackupList {
  generation: number;
  backups: DiscardBackup[];
}

export interface DiscardRestoreConflict {
  path: string;
  /** modified、exists 等。 */
  reason: string;
}

/** R17：恢复结果；冲突项未覆盖，需在 overwrite 中显式确认后重试。 */
export interface DiscardRestoreResult {
  generation: number;
  id: string;
  restored: string[];
  conflicts: DiscardRestoreConflict[];
  skipped: string[];
  snapshot: StatusSnapshot;
}
