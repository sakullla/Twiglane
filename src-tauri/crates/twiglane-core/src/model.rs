use serde::{Deserialize, Serialize};

pub const MIN_PANEL_WIDTH: u32 = 160;
pub const MAX_PANEL_WIDTH: u32 = 560;
pub const DEFAULT_SIDEBAR_WIDTH: u32 = 280;
pub const DEFAULT_FILES_WIDTH: u32 = 340;
pub const MAX_RECENT: usize = 30;
pub const MAX_DRAFT_CHARS: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Light,
    #[default]
    Dark,
    /// Follows the system appearance. The frontend resolves it to light or dark.
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PanelWidths {
    pub sidebar: u32,
    pub files: u32,
}

impl Default for PanelWidths {
    fn default() -> Self {
        Self {
            sidebar: DEFAULT_SIDEBAR_WIDTH,
            files: DEFAULT_FILES_WIDTH,
        }
    }
}

impl PanelWidths {
    pub fn clamped(mut self) -> Self {
        self.sidebar = clamp_width(self.sidebar);
        self.files = clamp_width(self.files);
        self
    }
}

pub fn clamp_width(value: u32) -> u32 {
    value.clamp(MIN_PANEL_WIDTH, MAX_PANEL_WIDTH)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentRepo {
    pub name: String,
    pub path: String,
    pub opened_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub overridden: bool,
    pub below_baseline: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoSummary {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    None,
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Unmerged,
    Unknown,
}

impl ChangeKind {
    pub fn from_status_char(value: char) -> Self {
        match value {
            '.' => Self::None,
            'A' => Self::Added,
            'M' => Self::Modified,
            'D' => Self::Deleted,
            'R' => Self::Renamed,
            'C' => Self::Copied,
            'T' => Self::TypeChanged,
            'U' => Self::Unmerged,
            _ => Self::Unknown,
        }
    }
}

/// 文本差异的新增与删除行数。两个计数都是 `None` 时表示二进制，不能用 0 冒充。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LineStat {
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    /// 二进制改动前后的字节数（改动前不存在或读不到时为空）。文本文件不填。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub original_path: Option<String>,
    pub staged: ChangeKind,
    pub unstaged: ChangeKind,
    pub untracked: bool,
    pub unmerged: bool,
    /// 已暂存一侧。没有这一侧的变化时不填。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_lines: Option<LineStat>,
    /// 未暂存一侧。未跟踪文本文件的新增行数是文件当前行数，删除为 0。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unstaged_lines: Option<LineStat>,
    /// 这一行是子模块（gitlink，mode 160000）时的状态；普通文件不填。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submodule: Option<SubmoduleChange>,
}

/// porcelain v2 的 `S<c><m><u>` 字段：指针变化、子模块内已跟踪文件有修改、子模块内有未跟踪文件。
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleChange {
    pub commit_changed: bool,
    pub modified: bool,
    pub untracked: bool,
}

/// 子模块在超级仓库中的状态（`git submodule status` 的前缀字符）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SubmoduleState {
    /// `-`：还没有初始化（工作区里没有检出）。
    Uninitialized,
    /// ` `：已检出，且检出的提交就是超级仓库记录的提交。
    CheckedOut,
    /// `+`：已检出，但检出的提交与超级仓库记录的不同。
    PointerChanged,
    /// `U`：合并冲突中。
    Conflict,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleEntry {
    pub path: String,
    /// 未初始化与已检出时是超级仓库记录的提交；指针不同时是子模块当前检出的提交。冲突时为全 0。
    pub oid: String,
    pub state: SubmoduleState,
    /// 指针不同时超级仓库（索引）记录的提交，即更新会检出的提交（`git submodule status --cached`）。
    /// 其他状态与 `oid` 相同，不重复给出；旧远端组件也不提供。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_oid: Option<String>,
    /// `git describe` 的结果（例如标签名），没有时为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub describe: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleList {
    pub generation: u64,
    pub entries: Vec<SubmoduleEntry>,
}

/// gitlink 差异：新旧两侧记录的子模块提交。新增子模块没有旧提交，删除没有新提交。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleDiff {
    pub old_oid: Option<String>,
    pub new_oid: Option<String>,
    /// 工作区一侧带 `-dirty`：子模块内有未提交的修改。
    pub dirty: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: Option<String>,
    pub detached: bool,
    pub unborn: bool,
    pub head_oid: Option<String>,
    pub upstream: Option<String>,
    /// `branch.ab` counts. Porcelain signs are directions, so both values stay non-negative.
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    /// True only after a successful remote check that is still inside the fresh window.
    pub live_remote_checked: bool,
    #[serde(default)]
    pub remote_checked_at_ms: Option<u64>,
    #[serde(default)]
    pub remote_check_stale: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StatusSnapshot {
    pub generation: u64,
    pub branch: BranchInfo,
    pub files: Vec<FileChange>,
    /// 就地登录成功且用户选择「保存」时，凭据助手保存结果的说明（不含凭据本身）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_note: Option<String>,
}

/// 差异行的行尾类型：普通 LF 省略（不序列化，节省内存与 JSON 体积），只在 CRLF / CR 时标注。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DiffLineEnding {
    Crlf,
    Cr,
}

/// R2：受控 Diff 算法枚举（绝不把任意原始字符串传给 Git）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum DiffAlgorithm {
    #[default]
    Myers,
    Histogram,
    Patience,
    Minimal,
}

impl DiffAlgorithm {
    /// 仅在非默认算法时返回 `--diff-algorithm=<alg>`，保持默认行为与历史版本一致。
    pub fn as_git_arg(self) -> Option<&'static str> {
        match self {
            Self::Myers => None,
            Self::Histogram => Some("--diff-algorithm=histogram"),
            Self::Patience => Some("--diff-algorithm=patience"),
            Self::Minimal => Some("--diff-algorithm=minimal"),
        }
    }

    pub fn is_default(self) -> bool {
        matches!(self, Self::Myers)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: String,
    pub text: String,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
    pub hunk_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eol: Option<DiffLineEnding>,
}

/// 选中的差异行身份。kind 只允许 add / del；上下文、块标题、meta 与「没有换行」标记
/// 不可选，也不参与逐行补丁。oldNo/newNo 与 DiffLine 完全一致，前后端用同一份身份。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLineSelection {
    pub hunk_index: u32,
    pub kind: String,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub index: u32,
    pub header: String,
    pub complete: bool,
    pub stageable: bool,
    pub start_line: u32,
    pub line_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSource {
    pub revision: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSources {
    pub repository: String,
    pub old: Option<PreviewSource>,
    pub new: Option<PreviewSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<PreviewSources>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<PreviewSources>,
    pub generation: u64,
    pub path: String,
    pub staged: bool,
    pub binary: bool,
    pub text: Option<String>,
    pub summary: String,
    pub additions: u64,
    pub deletions: u64,
    pub complete: bool,
    pub truncated: bool,
    pub snapshot: String,
    pub hunks: Vec<DiffHunk>,
    pub lines: Vec<DiffLine>,
    pub offset: u32,
    pub total_lines: u32,
    /// 二进制改动前后的字节数，与 LineStat 同义。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_size: Option<u64>,
    /// 子模块指针（gitlink）差异：显示新旧提交卡片，而不是一行「Subproject commit」文本。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submodule: Option<SubmoduleDiff>,
}

/// 差异上下文按段展开返回的行切片（1 起算）。只读，不改动原始差异快照与块索引。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffContextSlice {
    pub generation: u64,
    pub path: String,
    pub staged: bool,
    pub start_line: u32,
    pub total_lines: u32,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub oid: String,
    pub generation: u64,
    pub branch: String,
    pub summary: String,
    pub files: Vec<String>,
    /// Local commit never pushes. The flag stays false so the two actions stay distinct.
    pub pushed: bool,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedRepository {
    pub summary: RepoSummary,
    pub generation: u64,
    pub snapshot: StatusSnapshot,
    pub draft: String,
    pub watch_degraded: bool,
    /// 提交缩写长度（Git 的 core.abbrev / 自动长度）。旧数据缺省时按 Git 的最小默认 7 位。
    #[serde(default = "default_abbrev_length")]
    pub abbrev_length: u8,
}

/// Git 自动缩写的下限，也是读不到仓库缩写长度（空仓库、命令失败）时的退路。
pub const DEFAULT_ABBREV_LENGTH: u8 = 7;

fn default_abbrev_length() -> u8 {
    DEFAULT_ABBREV_LENGTH
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SettingsDto {
    pub theme: Theme,
    pub panel_widths: PanelWidths,
    pub git: GitInfo,
    pub recent: Vec<RecentRepo>,
    pub settings_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoChanged {
    pub path: String,
    pub generation: u64,
    pub degraded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    pub name: String,
    pub fetch_url: String,
    pub push_url: Option<String>,
}

/// 删除远程前的预览：以它为上游的本地分支会失去上游，确认时原样带回以核对没有变化。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRemovePreview {
    pub generation: u64,
    pub name: String,
    pub branches: Vec<String>,
}

/// 强推预览与分叉拉取里列出的一条提交。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitBrief {
    pub oid: String,
    pub summary: String,
    pub author_name: String,
    pub authored_at: i64,
}

/// 安全强推预览：期望值是本地远程跟踪引用当前指向的提交。
/// overwritten 是强推后远程将不再包含的提交（HEAD..@{u}），pushing 是将推送的提交（@{u}..HEAD）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForcePushPreview {
    pub generation: u64,
    pub branch: String,
    pub upstream: String,
    pub remote: String,
    pub remote_ref: String,
    pub expected_oid: String,
    pub head_oid: String,
    pub overwritten: Vec<CommitBrief>,
    pub overwritten_truncated: bool,
    pub pushing: Vec<CommitBrief>,
    pub pushing_truncated: bool,
}

/// 仓库 `pull.rebase` 的只读提示：merge/rebase，没有配置或无法对应时为空。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PullConfigHint {
    pub generation: u64,
    pub integration: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteState {
    pub generation: u64,
    pub remotes: Vec<RemoteInfo>,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchRecord {
    pub name: String,
    pub remote: bool,
    pub current: bool,
    pub upstream: Option<String>,
    pub worktree: Option<String>,
    #[serde(default)]
    pub target_oid: Option<String>,
    /// 已经完整包含在主干里：本地默认分支和它的远程对应分支（两者都存在时都要包含）。
    /// 主干分支自己不标记。用来提示「可以安全删除」，不影响任何写入判断。
    #[serde(default)]
    pub merged: bool,
}

/// 一个本地分支相对其上游的领先/落后。数字来自本地的远程跟踪引用，只在 fetch 之后才反映远程。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchTrack {
    pub name: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// 配置了上游，但远程跟踪引用已经不在（远程分支被删除）。
    pub gone: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchTracking {
    pub generation: u64,
    pub branches: Vec<BranchTrack>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchListing {
    pub generation: u64,
    pub branches: Vec<BranchRecord>,
    pub default_branch: Option<String>,
    pub merge_bases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchState {
    pub generation: u64,
    pub branches: Vec<BranchRecord>,
    pub snapshot: StatusSnapshot,
    /// 默认分支：`origin/HEAD` 指向的本地分支；否则依次取存在的 main、master、develop。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
    /// 判定 `merged` 用到的主干分支（例如 `master`、`origin/master`）；没有默认分支时为空。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merge_bases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagRecord {
    pub name: String,
    pub target_oid: String,
    /// 标签引用本身指向的对象：附注标签是标签对象 oid，轻量标签与 `target_oid` 相同。
    /// 移动 / 重打标签以它作为期望值（`tag_move` 的 `expectedOid`）；旧后端缺省为空串。
    #[serde(default)]
    pub object_oid: String,
    /// 附注标签的标题行；轻量标签没有自己的说明，为空串。
    pub message: String,
    /// 附注标签取打标签时间，轻量标签取目标提交时间。
    pub created_at: i64,
    #[serde(default)]
    pub annotated: bool,
    #[serde(default)]
    pub signed: bool,
    #[serde(default)]
    pub tagger: Option<String>,
    #[serde(default)]
    pub tagged_at: Option<i64>,
    /// 附注正文（标题行之后，不含签名），可能多行；轻量标签为空。
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub commit_subject: String,
    #[serde(default)]
    pub commit_author: String,
    #[serde(default)]
    pub committed_at: i64,
}

/// 一个标签相对上一个标签（或仓库起点）的提交区间，按页读取。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagRange {
    pub generation: u64,
    pub head_oid: String,
    pub base_oid: Option<String>,
    pub total: u64,
    pub offset: u32,
    pub page_size: u32,
    pub has_more: bool,
    pub commits: Vec<HistoryCommit>,
    /// 当前 HEAD 是否包含该标签；没有 HEAD 或非首页时为 `null`。
    pub in_current_branch: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTag {
    pub name: String,
    /// 附注标签是解引用后的提交，可直接与 `TagRecord::target_oid` 比较。
    pub oid: String,
    /// 远程引用 `refs/tags/<name>` 本身的值（附注标签为标签对象 oid）：强制推送的 lease 期望值。
    /// 旧后端 / 旧远端组件缺省。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object_oid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagState {
    pub generation: u64,
    pub tags: Vec<TagRecord>,
    pub snapshot: StatusSnapshot,
}

/// 新建分支并放进新的附属工作区：返回新工作区的规范路径，由界面按普通「打开仓库」切过去。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreatedWorktree {
    pub path: String,
    pub branch: String,
    /// 是否以游离 HEAD 模式创建（`git worktree add --detach`）。
    #[serde(default)]
    pub detached: bool,
    /// 原仓库写入后的 generation：界面据此刷新原仓库的分支列表。
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloneResult {
    pub path: String,
    pub opened: OpenedRepository,
    /// 用用户名密码克隆时，凭据是否已交给凭据助手保存的说明；不含凭据本身。
    pub credential_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitPushReport {
    pub committed: bool,
    pub pushed: bool,
    pub retry_push: bool,
    pub oid: String,
    pub branch: String,
    pub summary: String,
    pub push_error: Option<String>,
    pub generation: u64,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryLabel {
    pub name: String,
    pub kind: String,
    pub current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCommit {
    pub oid: String,
    pub parents: Vec<String>,
    pub summary: String,
    pub author_name: String,
    pub author_email: String,
    pub authored_at: i64,
    pub labels: Vec<HistoryLabel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub generation: u64,
    pub query: String,
    pub offset: u32,
    pub page_size: u32,
    pub has_more: bool,
    /// `ok`, `empty_repository`, `empty_branch`, or `no_match`.
    pub state: String,
    pub commits: Vec<HistoryCommit>,
    /// `current`、`all`，或本地分支名。
    pub scope: String,
    pub branches: Vec<String>,
    pub head: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitFileChange {
    pub path: String,
    pub original_path: Option<String>,
    pub status: String,
    /// 文本文件的新增与删除行数。二进制不填计数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
    /// 二进制改动前后的字节数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IgnoreOutcome {
    pub snapshot: StatusSnapshot,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub generation: u64,
    pub commit: HistoryCommit,
    pub body: String,
    pub root: bool,
    pub merge: bool,
    /// Parent used for the file list. `None` compares the first commit with the empty tree.
    pub selected_parent: Option<String>,
    pub files: Vec<CommitFileChange>,
    /// 提交签名状态；旧版远端组件不返回此字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<CommitSignature>,
}

/// 提交签名的校验结果。`status` 为 `valid`、`invalid`、`unverifiable` 或 `unsigned`。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitSignature {
    pub status: String,
    pub signer: Option<String>,
    pub key: Option<String>,
    pub note: String,
}

/// 两点之间的净文件清单：`base` 为空表示与空树比较。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompareFiles {
    pub generation: u64,
    pub base: Option<String>,
    pub head: String,
    pub files: Vec<CommitFileChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryPage {
    pub generation: u64,
    pub path: String,
    pub offset: u32,
    pub page_size: u32,
    pub has_more: bool,
    /// `ok`, `empty_repository`, `no_file_history`, or `no_match`.
    pub state: String,
    pub commits: Vec<HistoryCommit>,
    pub scope: String,
    pub branches: Vec<String>,
    pub head: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CherryPickOutcome {
    pub generation: u64,
    /// Branch commits verified inside this controlled cherry-pick, including completed items before conflict.
    pub created: u32,
    pub head_oid: Option<String>,
    pub conflicted: bool,
    pub skipped: Vec<String>,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/// 还原预览里的一个目标提交，顺序与调用方确认的列表一致（由新到旧）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RevertTarget {
    pub oid: String,
    pub summary: String,
    pub author_name: String,
    pub authored_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RevertOutcome {
    pub generation: u64,
    /// `ok`、`revert_conflict`，或预览/确认被拒绝的原因代码。
    pub code: String,
    pub eligible: bool,
    pub wrote: bool,
    /// 预览时是当时的 HEAD；确认后是写入完成后的 HEAD。
    pub head_oid: Option<String>,
    /// 按输入顺序（由新到旧）排列的目标提交。
    pub targets: Vec<RevertTarget>,
    /// 实际创建的逆向提交数。
    pub created: u32,
    /// 是否停在冲突。为 true 时 `created` 可能小于目标数，不能报告为全部完成。
    pub conflicted: bool,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/// 修订最近提交的预览与写入结果。与撤销、拣选结果分开，避免借用字段语义不符的模型。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AmendOutcome {
    pub generation: u64,
    /// `ok`，或预览/确认被拒绝的原因代码。
    pub code: String,
    pub eligible: bool,
    pub wrote: bool,
    /// 预览时是原 HEAD；确认成功时是新的 HEAD。
    pub head_oid: Option<String>,
    /// 原提交的父提交；首个提交为空。
    pub parent_oid: Option<String>,
    /// 原提交的主题行；确认成功后是新说明的主题行。
    pub summary: String,
    /// 预览返回未截断的原说明；原文非法 UTF-8 或超过草稿上限时为空，并由 `note` 说明。
    pub message: String,
    /// 原提交修改的文件。
    pub files: Vec<CommitFileChange>,
    /// 当前暂存区中的路径（未暂存和未跟踪文件不在其中）。
    pub staged_paths: Vec<String>,
    /// 完整 `git diff --cached --raw -z --full-index` 字节的 SHA-256；读取失败时为空。
    pub staged_token: Option<String>,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashPreview {
    pub tracked_count: u32,
    pub untracked_count: u32,
    pub ignored_count: u32,
    pub tracked_paths: Vec<String>,
    pub untracked_paths: Vec<String>,
    pub ignored_paths: Vec<String>,
    pub include_untracked: bool,
    #[serde(default)]
    pub staged_only: bool,
    #[serde(default)]
    pub keep_index: bool,
    #[serde(default)]
    pub staged_count: u32,
    #[serde(default)]
    pub staged_paths: Vec<String>,
    #[serde(default)]
    pub selected_paths: Vec<String>,
    #[serde(default)]
    pub will_save_count: u32,
    #[serde(default)]
    pub will_save_paths: Vec<String>,
    pub can_save: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashRecord {
    pub oid: String,
    pub message: String,
    pub committed_at: i64,
    /// 储藏记录的首个父提交 OID（基线提交），用于历史视图标注储藏徽标；旧版远端缺失时为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_oid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashState {
    pub generation: u64,
    pub preview: StashPreview,
    pub records: Vec<StashRecord>,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashSaveResult {
    pub oid: String,
    pub note: String,
    pub state: StashState,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashFileChange {
    pub path: String,
    pub original_path: Option<String>,
    pub status: String,
    pub untracked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashDetail {
    pub generation: u64,
    pub oid: String,
    pub message: String,
    pub committed_at: i64,
    pub files: Vec<StashFileChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashApplyResult {
    pub generation: u64,
    pub oid: String,
    pub kept: bool,
    /// Always `stash`. Callers must not present this as a branch merge.
    pub operation: String,
    pub conflicted: bool,
    pub conflict_paths: Vec<String>,
    /// Stash apply never creates a merge that can be aborted.
    pub can_abort_merge: bool,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/// R4：工作台轻量储藏计数（仅执行 `git stash list`，不扫描工作区）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashCountResult {
    pub generation: u64,
    pub count: u32,
    pub records: Vec<StashRecord>,
}

/// R4：储藏单文件恢复到工作区的只读预览（不写磁盘、索引或 HEAD，不删除原储藏）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashRestoreFilePreview {
    pub generation: u64,
    pub stash_oid: String,
    pub path: String,
    pub untracked: bool,
    /// `write`（写入储藏中的文件内容）或 `delete`（储藏相对基线删除了该文件，从工作区移除）。
    pub action: String,
    pub worktree_exists: bool,
    pub worktree_dirty: bool,
    pub staged_dirty: bool,
    pub will_overwrite_worktree: bool,
    pub note: String,
}

/// R4：储藏单文件恢复到工作区的执行结果（仅写工作区，不删除原储藏，不修改索引与 HEAD）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashRestoreFileResult {
    pub generation: u64,
    pub stash_oid: String,
    pub path: String,
    pub untracked: bool,
    /// `write` 或 `delete`。
    pub action: String,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MergePreview {
    pub generation: u64,
    pub source: String,
    pub target: String,
    pub head_oid: Option<String>,
    pub dirty: bool,
    pub local_paths: Vec<String>,
    pub can_start: bool,
    pub operation: String,
    pub note: String,
    /// 当前所在分支；目标不是它时会先切换。
    pub current: Option<String>,
    /// 目标不是当前分支：开始前需要先切换过去。
    pub needs_switch: bool,
    /// 来源有、目标没有的提交数（合并会带入）。
    pub incoming: u32,
    /// 目标有、来源没有的提交数；为 0 时可以快进。
    pub outgoing: u32,
    pub up_to_date: bool,
    pub fast_forward: bool,
    pub commits: Vec<HistoryCommit>,
    pub files: Vec<CommitFileChange>,
    pub files_total: u32,
    /// 冲突预测：`clean` / `conflicts` / `unknown`（Git 过旧或无法预测）。
    pub conflict_check: String,
    pub conflict_paths: Vec<String>,
    /// 阻止开始的原因代码：dirty / operation / detached / same / remote_target / up_to_date / worktree。
    pub blocker: Option<String>,
    /// 目标与来源的共同祖先；预览里查看单个文件会带入什么时作为比较起点。
    #[serde(default)]
    pub base_oid: Option<String>,
    /// 来源分支顶端提交。
    #[serde(default)]
    pub source_oid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContainingBranch {
    pub name: String,
    pub remote: bool,
    /// 当前检出的分支。
    pub current: bool,
}

/// 逐行追溯里的一个提交。未提交的行归到 `uncommitted` 的虚拟提交上。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlameCommit {
    pub oid: String,
    pub author: String,
    /// 作者时间（Unix 秒）。
    pub author_time: i64,
    pub summary: String,
    pub uncommitted: bool,
    /// 追溯到了浅克隆或范围边界：更早的历史不在本地。
    pub boundary: bool,
    /// 这些行在该提交里所在的旧路径（改名前）。
    pub previous_path: Option<String>,
    /// 作者邮箱（去掉尖括号）；同名不同人、头像配色按它区分。
    #[serde(default)]
    pub author_mail: String,
    /// 「追溯这次改动之前」：这些行在父提交里的版本（porcelain 的 `previous` 行）。
    /// 文件在这个提交里新建、或到了历史边界时为 None。
    #[serde(default)]
    pub previous_oid: Option<String>,
    /// 父提交里这个文件的路径（改名时与当前路径不同）。
    #[serde(default)]
    pub previous_file: Option<String>,
}

/// 逐行追溯的选项：都对应 git blame 的只读参数。
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct BlameOptions {
    /// `-w`：忽略只改空白的提交。
    pub ignore_whitespace: bool,
    /// `-M -C`：跟踪文件内移动与同一提交里跨文件的复制。
    pub detect_moves: bool,
    /// `--ignore-revs-file .git-blame-ignore-revs`：跳过仓库声明的格式化等大批量提交。
    pub ignore_revs: bool,
}

/// 连续归属同一提交的一段行：`start` 是当前文件里 1 起算的行号。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlameRange {
    pub start: u32,
    pub count: u32,
    /// `commits` 里的下标。
    pub commit: u32,
    /// 在该提交版本里的起始行号。
    pub orig_start: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileBlame {
    pub generation: u64,
    pub path: String,
    pub lines: u32,
    pub commits: Vec<BlameCommit>,
    pub ranges: Vec<BlameRange>,
}

/// 逐行追溯窗口：追溯结果连同每一行的内容（来自同一次 blame 输出），
/// 以及追溯的版本（None 表示工作区当前内容）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlameView {
    pub blame: FileBlame,
    pub text: Vec<String>,
    pub revision: Option<String>,
    /// 仓库根目录有 `.git-blame-ignore-revs`：界面据此决定是否提供「忽略批量提交」。
    #[serde(default)]
    pub ignore_revs_available: bool,
    /// 这次结果实际用上的选项（不可用的选项不会出现在这里）。
    #[serde(default)]
    pub options: BlameOptions,
}

/// 包含某个提交的分支：回答「这个提交在哪些分支上生效」。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitBranches {
    pub generation: u64,
    pub oid: String,
    pub branches: Vec<ContainingBranch>,
    /// 截断前的总数。
    pub total: u32,
    /// 当前检出的分支；游离 HEAD 时为空。
    pub current: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictEntry {
    pub path: String,
    pub kind: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MergeSession {
    pub generation: u64,
    pub operation: String,
    pub can_continue: bool,
    pub can_abort: bool,
    pub source: Option<String>,
    pub target: Option<String>,
    pub head_oid: Option<String>,
    pub conflicts: Vec<ConflictEntry>,
    pub unresolved: u32,
    pub note: String,
    pub snapshot: StatusSnapshot,
    /// 开始前从哪个分支切换过来（目标不是原当前分支时）。
    #[serde(default)]
    pub switched_from: Option<String>,
    /// 以快进方式完成，没有创建合并提交。
    #[serde(default)]
    pub fast_forwarded: bool,
    /// 变基已完成：当前分支上尚未进入基底的提交已接到基底顶端。没有推送。
    #[serde(default)]
    pub rebased: bool,
    /// 压缩合并（Squash）已完成：来源分支净改动已汇总到暂存区，HEAD 未前移，等待用户显式提交。
    #[serde(default)]
    pub squashed: bool,
    /// 压缩合并默认摘要（来自 `.git/SQUASH_MSG`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub squash_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictSide {
    pub present: bool,
    pub binary: bool,
    pub truncated: bool,
    pub text: Option<String>,
    pub summary: String,
    /// 这一侧的字节数；读取被截断时为空（只知道超过了预览上限）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictView {
    pub generation: u64,
    pub path: String,
    pub kind: String,
    pub editable: bool,
    pub ours: ConflictSide,
    pub theirs: ConflictSide,
    pub result: ConflictSide,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MergeComplete {
    /// Operation actually completed under the write guard, never inferred from the active UI.
    pub operation: String,
    pub oid: String,
    pub generation: u64,
    pub summary: String,
    pub files: Vec<String>,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AbortImpact {
    pub generation: u64,
    pub wrote: bool,
    pub paths: Vec<String>,
    pub stash_oids: Vec<String>,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/// HEAD 操作记录的一条：`index` 是 `HEAD@{index}` 的序号，0 为当前。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReflogEntry {
    pub index: u32,
    pub oid: String,
    /// 动作分类：commit、checkout、rebase、reset、merge、pull、cherry-pick、revert、amend 等。
    pub action: String,
    /// Git 记录的原始说明（`%gs`）。
    pub message: String,
    /// 记录时间（秒）。
    pub at: i64,
    /// 该提交的摘要。
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReflogList {
    pub generation: u64,
    pub head_oid: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub entries: Vec<ReflogEntry>,
    pub truncated: bool,
}

/// 恢复预览：dropped 是恢复后当前分支不再包含的提交（target..HEAD），
/// recovered 是恢复后重新找回的提交（HEAD..target）。`blocker` 为空时才能恢复。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReflogRestorePreview {
    pub generation: u64,
    pub target: String,
    pub head_oid: Option<String>,
    pub branch: Option<String>,
    pub dropped: Vec<CommitBrief>,
    pub dropped_truncated: bool,
    pub recovered: Vec<CommitBrief>,
    pub recovered_truncated: bool,
    pub can_restore: bool,
    pub blocker: Option<String>,
    pub note: String,
    /// 阻止恢复的已跟踪改动（最多 200 条）。
    pub local_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReflogRestoreResult {
    pub generation: u64,
    pub previous_head: String,
    pub head_oid: String,
    pub branch: String,
    pub snapshot: StatusSnapshot,
}

/// 交互式变基计划里的一条提交（按应用顺序，从最旧到最新）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebasePlanCommit {
    pub oid: String,
    pub summary: String,
    /// 完整提交说明（去掉末尾换行），用于改说明与压缩时预填。
    pub message: String,
    pub author_name: String,
    pub authored_at: i64,
}

/// 交互式变基计划：`base..HEAD` 的提交，以及是否已推送、能否开始。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRebasePlan {
    pub generation: u64,
    pub base: String,
    pub head_oid: String,
    pub branch: String,
    pub commits: Vec<RebasePlanCommit>,
    /// 范围内的提交已出现在远程跟踪分支或本地推送记录里：改写后需要安全强推。
    pub published: bool,
    /// 已推送时命中的远程跟踪分支（例如 origin/main），只用于提示。
    pub published_refs: Vec<String>,
    pub note: String,
}

/// 交互式变基的一步：pick | reword | squash | fixup | drop，加可选新说明。
/// 说明写在一组（pick/reword 加其后连续的 squash/fixup）的第一步上，作为这一组最终提交的说明。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebaseStep {
    pub oid: String,
    pub action: String,
    #[serde(default)]
    pub message: Option<String>,
}

/// 交互式变基的结果：完成或停在冲突上（completed = false，走现有合并界面继续/中止）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRebaseResult {
    pub generation: u64,
    pub completed: bool,
    pub previous_head: String,
    pub head_oid: Option<String>,
    pub branch: String,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UndoResult {
    pub generation: u64,
    pub code: String,
    pub eligible: bool,
    pub wrote: bool,
    pub head_oid: String,
    pub parent_oid: Option<String>,
    pub summary: String,
    pub reason: String,
    pub snapshot: StatusSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscardFilePlan {
    pub path: String,
    /// Set for a rename so the confirmation list names both sides.
    pub original_path: Option<String>,
    pub staged: ChangeKind,
    pub unstaged: ChangeKind,
    pub untracked: bool,
    pub impact: String,
    pub recovery: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscardResult {
    pub generation: u64,
    pub wrote: bool,
    pub files: Vec<DiscardFilePlan>,
    pub boundary: String,
    pub snapshot: StatusSnapshot,
    /// R17：本次放弃写入的备份清单 ID（`discard_backup_restore` 的 `id`）；预览或未备份时为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_id: Option<String>,
    /// R17：超出单次备份上限、不会备份的路径（预览时即列出，供确认弹窗事先提示）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backup_skipped: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepositoryEntryKind {
    File,
    Directory,
    Symlink,
    Special,
    NestedRepository,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryDirectoryEntry {
    pub name: String,
    pub path: String,
    pub kind: RepositoryEntryKind,
    pub ignored: bool,
    pub size: Option<u64>,
    /// 文件元数据版本；仅用于只读内容刷新，不作为 Git 写入凭据。
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryDirectory {
    pub generation: u64,
    pub path: String,
    pub entries: Vec<RepositoryDirectoryEntry>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepositoryFileKind {
    Text,
    Resource,
    Binary,
    InvalidUtf8,
    Missing,
    Special,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryFileContent {
    pub generation: u64,
    pub path: String,
    pub kind: RepositoryFileKind,
    pub size: u64,
    pub version: Option<String>,
    pub offset: u64,
    pub lines: Vec<String>,
    pub next_offset: u64,
    pub has_more: bool,
    pub truncated: bool,
    pub message: Option<String>,
}

/// 单个改动路径的整文件快照状态。
///
/// 只有 `Current` 会带 token：其余状态说明这条路径现在没有改动、工作区里已经没有它，
/// 或内容无法确认，界面不能据此标记已审阅。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepositoryReviewState {
    Current,
    Unchanged,
    Missing,
    Unconfirmed,
}

/// 一次 `repository_review_token` 的结果：汇总这一条路径的暂存/未暂存/未跟踪/冲突状态
/// 与它当前的内容版本。token 只随内容或状态变化，由前端在当前会话内保存。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryReviewToken {
    pub generation: u64,
    pub path: String,
    pub state: RepositoryReviewState,
    /// 仅 `Current` 有值；其余状态为 null，前端保持未审阅。
    pub token: Option<String>,
    pub staged: ChangeKind,
    pub unstaged: ChangeKind,
    pub untracked: bool,
    pub unmerged: bool,
    /// 工作区内容版本（Git 对象 id 或 `missing`），用于解释 token 依据了哪一份内容。
    pub content_version: Option<String>,
    pub message: String,
}

/// 任务范围内一条路径的最终净状态：起点到工作区的净差异，由后端合并提交、暂存、
/// 未暂存改动与未跟踪文件后给出。`status` 与提交文件列表用同一套名称。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskFileChange {
    pub path: String,
    pub original_path: Option<String>,
    /// added / modified / deleted / renamed / copied / typeChanged / unmerged / unknown
    pub status: String,
    /// 文本文件的新增与删除行数。二进制或行数无法确认时为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
    /// 二进制改动前后的字节数：改动前取自起点里的版本，改动后取自工作区。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_size: Option<u64>,
    /// 起点里没有这条路径：来自未跟踪文件。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub untracked: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unmerged: bool,
    /// 起点里有这条路径，工作区里却是未跟踪的同名文件（删除后重建）。行数只统计重建后
    /// 的内容，界面据此标为「工作区重建」，不暗示为纯新增。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rebuilt: bool,
}

/// 一次只读任务读取的结果。只有完整读取成功才返回：空任务用 `empty` 表示，
/// 不用错误或空列表冒充。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskReview {
    pub generation: u64,
    /// canonical worktree 路径：范围身份的一部分，必须就是前端打开的那个目录。
    pub worktree: String,
    /// 用户给出的起点写法（分支名、简称或完整提交），只用于显示。
    pub baseline_ref: String,
    /// 校验过的完整起点提交标识。
    pub baseline_oid: String,
    /// 读取时的 HEAD 完整提交标识。空分支是单独的错误，不会走到这里。
    pub head_oid: String,
    pub branch: BranchInfo,
    /// 范围内提交的第一页，新的在前。
    pub commits: Vec<HistoryCommit>,
    /// 范围内提交总数；`commits` 只是第一页。
    pub commit_count: u64,
    pub commits_truncated: bool,
    pub files: Vec<TaskFileChange>,
    /// 实际合并进来的文件数；达到上限时 `files_truncated` 为真。
    pub files_total: u32,
    pub files_truncated: bool,
    pub additions: u64,
    pub deletions: u64,
    /// 索引、工作区或未跟踪文件里还有未提交改动。
    pub dirty: bool,
    pub untracked_files: u32,
    pub conflicted: bool,
    /// 起点之后没有任何提交，也没有净改动。
    pub empty: bool,
    /// 范围版本：绑定 worktree、起点、HEAD 与当前未提交状态，供后续失效判断。
    pub range_version: String,
    pub message: String,
}

/// 任务范围内单条路径的快照确认。token 绑定 worktree、起点、这条路径的最终净内容
/// 与两侧状态；无法确认或差异被截断时不产生 token。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskReviewToken {
    pub generation: u64,
    pub path: String,
    pub baseline_oid: String,
    pub state: RepositoryReviewState,
    /// 仅 `Current` 有值；其余状态为 null，前端保持未审阅。
    pub token: Option<String>,
    /// 这条路径相对起点的净状态名称（added / modified / deleted / renamed …）。
    pub status: String,
    pub untracked: bool,
    pub unmerged: bool,
    /// 起点里这一条路径的版本；起点没有它时为 `absent`。
    pub baseline_version: Option<String>,
    /// 工作区内容版本（`worktree:<oid>` 或 `missing`）。
    pub content_version: Option<String>,
    /// 这条路径的净差异超过预览上限：只读到一部分，不能确认整份内容。
    pub truncated: bool,
    pub message: String,
}

/// 路径搜索的结果类型：文件来自 Git 路径集合，目录由文件祖先派生。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepositoryPathKind {
    File,
    Directory,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryPathEntry {
    pub path: String,
    pub kind: RepositoryPathKind,
    pub ignored: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryPathSearch {
    pub generation: u64,
    pub query: String,
    pub directory: Option<String>,
    pub include_ignored: bool,
    /// 实际参与匹配的路径条数（含派生目录），用来区分"没有匹配"与"没有枚举到任何路径"。
    pub scanned: u64,
    pub entries: Vec<RepositoryPathEntry>,
    /// 路径枚举被 Git 输出上限或本地条数上限截断，或匹配数超过本次 limit。
    pub truncated: bool,
    pub message: Option<String>,
}

/// 内容搜索范围：全仓、某个目录、单个文件，或当前改动的路径集合。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum RepositorySearchScope {
    Repository,
    Directory { path: String },
    File { path: String },
    Changed,
}

impl RepositorySearchScope {
    /// 稳定的小写名称：前端只用它区分显示，不据此改变范围语义。
    pub fn label(&self) -> &'static str {
        match self {
            Self::Repository => "repository",
            Self::Directory { .. } => "directory",
            Self::File { .. } => "file",
            Self::Changed => "changed",
        }
    }
}

/// 单个文件为什么没有参与搜索。每一种都要真实出现，不能用"无匹配"掩盖。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepositorySkipReason {
    Binary,
    InvalidUtf8,
    /// 图片、压缩包等走资源预览的类型：它们不是文本，也不生成伪文本匹配。
    Unsupported,
    Symlink,
    Special,
    NestedRepository,
    TooLarge,
    Missing,
    Unreadable,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositorySearchSkip {
    pub path: String,
    pub reason: RepositorySkipReason,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryContentMatch {
    pub path: String,
    /// 1 起算的行号。
    pub line: u64,
    /// 1 起算的列号，按 Unicode 标量计数，前端可直接据此定位字符。
    pub column: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryContentSearch {
    pub generation: u64,
    pub query: String,
    pub scope: String,
    pub scope_path: Option<String>,
    pub matches: Vec<RepositoryContentMatch>,
    /// 真正读到并完整解码的文件数，不含被跳过的文件。
    pub files_scanned: u64,
    /// 被跳过文件的原因明细（有界）；完整数量见 skipped_files。
    pub skipped: Vec<RepositorySearchSkip>,
    pub skipped_files: u64,
    /// 结果达到 limit，或文件数/读取字节数达到上限，或路径枚举本身被截断。
    pub truncated: bool,
    /// 匹配行的展示文本被截短过；行号与列号仍然准确。
    pub text_truncated: bool,
    pub message: Option<String>,
}

/// 轻量编辑一次读取/保存的能力状态。只有 `Editable` 会带完整文本；
/// 其余状态说明这条路径为什么继续保持只读。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepositoryEditState {
    Editable,
    Missing,
    Symlink,
    Special,
    TooLarge,
    Binary,
    InvalidUtf8,
    MixedLineEndings,
    Resource,
}

/// 文件原本的统一行尾。`None` 表示整份内容没有换行；`Mixed` 只出现在只读原因里，
/// 保存不会写出混合行尾。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepositoryLineEnding {
    None,
    Lf,
    Crlf,
    Mixed,
}

/// 一次完整文本编辑读取的快照。
///
/// `digest` 是原始文件字节（含 BOM）的 SHA-256，只随真实内容变化，是保存时的冲突凭据；
/// `text` 去掉 BOM 并把行尾统一为 LF，保存时再按 `lineEnding` 还原。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryEditSnapshot {
    pub generation: u64,
    pub path: String,
    pub state: RepositoryEditState,
    pub editable: bool,
    pub size: u64,
    /// 未完整读取（超限、缺失、非普通文件）时为 null。
    pub digest: Option<String>,
    /// 只有 `editable` 为真时是完整文本；只读状态为 null。
    pub text: Option<String>,
    /// 原始文件带 UTF-8 BOM；保存时原样保留。
    pub bom: bool,
    pub line_ending: RepositoryLineEnding,
    /// 编辑文本自身是否以换行结尾；保存不为它补换行。
    pub final_newline: bool,
    pub message: String,
}

/// 一次批量删除里失败的单个条目：错误码与说明都是给人看的，路径是仓库相对路径。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BatchDeleteFailure {
    pub path: String,
    pub code: String,
    pub message: String,
}

/// 批量删除的结果：快照是这次请求真正对应的真实状态，其余三个列表用来在界面上报告进度。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchDeleteResult {
    pub snapshot: StatusSnapshot,
    /// 已删除（或已离开工作区）的仓库相对路径。
    pub deleted: Vec<String>,
    /// 选择时还在、删除前已经不存在的路径：不算失败。
    pub skipped: Vec<String>,
    pub failures: Vec<BatchDeleteFailure>,
}

/// R12：Git 命令活动日志来源（本地桌面 / SSH 远端 agent）。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GitActivitySource {
    Local,
    Remote,
}

/// R12：Git 命令活动日志操作类型（读取 / 写入）。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GitActivityKind {
    Read,
    Write,
}

/// R12：Git 命令活动日志结果状态。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GitActivityStatus {
    Ok,
    Error,
    Cancelled,
}

/// R12：单条脱敏后的 Git 命令执行记录（仅驻留内存，不落盘，不含 extra_env / stdin）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitActivityEntry {
    pub id: u64,
    pub timestamp_ms: u64,
    pub source: GitActivitySource,
    pub kind: GitActivityKind,
    pub args: Vec<String>,
    pub duration_ms: u64,
    pub status: GitActivityStatus,
    pub exit_code: Option<i32>,
    pub stdout_excerpt: String,
    pub stderr_excerpt: String,
}

/// R8：Git 配置修改作用域。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GitConfigScope {
    Local,
    Global,
}

/// R8：单个白名单配置项在当前上下文的生效来源。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GitConfigSource {
    Local,
    Global,
    System,
    Unset,
}

/// R8：单个白名单 Git 配置项的多作用域视图。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitConfigEntry {
    pub key: String,
    pub local_value: Option<String>,
    pub global_value: Option<String>,
    pub effective_value: Option<String>,
    pub source: GitConfigSource,
    /// R8：system 作用域的值；旧后端 / 旧远端组件缺省。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_value: Option<String>,
    /// R8：各作用域值所在的配置文件（`--show-origin`）；旧后端缺省。
    #[serde(default, skip_serializing_if = "GitConfigOrigins::is_empty")]
    pub origins: GitConfigOrigins,
    /// R8：该键的元数据（分组、取值类型、可选值）；旧后端缺省，前端按文本处理。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spec: Option<GitConfigKeySpec>,
}

/// R8：配置值来源文件（`--show-origin` 的 `file:<path>`，去掉前缀）。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct GitConfigOrigins {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub global: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
}

impl GitConfigOrigins {
    pub fn is_empty(&self) -> bool {
        self.local.is_none() && self.global.is_none() && self.system.is_none()
    }
}

/// R8：白名单配置键的取值类型。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GitConfigValueKind {
    Bool,
    Enum,
    Text,
    Path,
    Email,
}

/// R8：白名单配置键的元数据（`config.rs` 的 `CONFIG_KEYS` 表导出给界面）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitConfigKeySpec {
    pub key: String,
    /// 分组标识：`identity`、`commit`、`signing`、`sync`、`merge`、`core` 等。
    pub group: String,
    pub kind: GitConfigValueKind,
    /// `Enum` 的可选值；其他类型为空。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
}

/// R8：Git 配置白名单快照。无仓库时 `has_repo = false` 且 `generation = None`。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitConfigSnapshot {
    pub has_repo: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    pub entries: Vec<GitConfigEntry>,
}

/// R4：`commit.template` 读取结果。缺失、不可读或超过 64 KiB 上限时只返回 `warning` 不阻塞提交。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitTemplateResult {
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// R5：`git log -L` 行历史中的单条提交及对应片段差异。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LineHistoryEntry {
    pub commit: HistoryCommit,
    pub file_path: String,
    pub patch: String,
    pub lines: Vec<DiffLine>,
}

/// R5：选区行历史响应。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LineHistory {
    pub generation: u64,
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<String>,
    pub entries: Vec<LineHistoryEntry>,
    pub has_more: bool,
}

/// R5：任意提交引用解析结果（`git rev-parse --verify <rev>^{commit}`）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRevision {
    pub generation: u64,
    pub input: String,
    pub oid: String,
    pub summary: String,
    pub author_name: String,
    pub authored_at: i64,
}

/// R1：受保护任意提交重置模式。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ResetMode {
    Soft,
    #[default]
    Mixed,
    Hard,
}

impl ResetMode {
    #[allow(dead_code)]
    pub fn as_flag(self) -> &'static str {
        match self {
            Self::Soft => "--soft",
            Self::Mixed => "--mixed",
            Self::Hard => "--hard",
        }
    }

    #[allow(dead_code)]
    pub fn label(self) -> &'static str {
        match self {
            Self::Soft => "soft",
            Self::Mixed => "mixed",
            Self::Hard => "hard",
        }
    }
}

/// R1：任意提交重置前的只读预览。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResetPreview {
    pub generation: u64,
    pub target: String,
    pub target_summary: String,
    pub target_author_name: String,
    pub target_authored_at: i64,
    pub head_oid: Option<String>,
    pub head_summary: Option<String>,
    pub branch: Option<String>,
    pub dropped: Vec<CommitBrief>,
    pub dropped_truncated: bool,
    pub recovered: Vec<CommitBrief>,
    pub recovered_truncated: bool,
    pub staged_paths: Vec<String>,
    pub unstaged_paths: Vec<String>,
    pub untracked_paths: Vec<String>,
    pub staged_count: u32,
    pub unstaged_count: u32,
    pub untracked_count: u32,
    pub has_dirty_tracked: bool,
    pub can_reset: bool,
    pub blocker: Option<String>,
    pub note: String,
}

/// R1：任意提交重置执行结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResetResult {
    pub generation: u64,
    pub mode: ResetMode,
    pub previous_head: String,
    pub head_oid: String,
    pub branch: String,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/// R3：精细化 Stash 预览与保存选项。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct StashOptions {
    pub include_untracked: bool,
    pub staged_only: bool,
    pub keep_index: bool,
    pub paths: Vec<String>,
}

/// R3：从指定 Stash 记录新建分支并应用的结果（`git stash branch`）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashBranchResult {
    pub generation: u64,
    pub oid: String,
    pub branch: String,
    /// 若应用发生冲突，原 Stash 记录按 Git 语义保留。
    pub kept: bool,
    pub conflicted: bool,
    pub conflict_paths: Vec<String>,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/// R4：单次提交的 GPG/SSH 签名策略。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CommitGpgSign {
    #[default]
    Default,
    Sign,
    NoSign,
}

/// R4：单次提交的可选参数。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct CommitOptions {
    pub signoff: bool,
    pub gpg_sign: CommitGpgSign,
    pub allow_empty: bool,
    pub no_verify: bool,
}

impl CommitOptions {
    #[allow(dead_code)]
    pub fn is_default(&self) -> bool {
        !self.signoff
            && self.gpg_sign == CommitGpgSign::Default
            && !self.allow_empty
            && !self.no_verify
    }
}

/// R6：创建附属工作区的模式。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum WorktreeCreateMode {
    #[default]
    NewBranch,
    ExistingBranch,
    Detach,
}

/// R6：单条可清理的失效工作区记录。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePruneEntry {
    pub path: String,
    pub reason: String,
}

/// R6：`git worktree prune --dry-run` 只读预览。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePrunePreview {
    pub generation: u64,
    pub entries: Vec<WorktreePruneEntry>,
    pub note: String,
}

/// R6：`git worktree prune` 清理结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePruneResult {
    pub generation: u64,
    pub pruned: Vec<WorktreePruneEntry>,
    pub note: String,
}

/// R6：`git worktree lock/unlock` 操作结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeLockResult {
    pub generation: u64,
    pub path: String,
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub note: String,
}

/// R7 / R4：导出补丁的来源（工作区未提交改动、提交列表或储藏记录）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum PatchExportSource {
    Worktree {
        #[serde(default)]
        paths: Vec<String>,
        #[serde(default)]
        staged_only: bool,
    },
    Commits {
        oids: Vec<String>,
    },
    Stash {
        oid: String,
    },
}

/// R7 / R4：导出补丁结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PatchExportResult {
    pub generation: u64,
    pub patch_text: String,
    pub byte_len: u64,
    pub file_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub untracked_count: Option<u32>,
    pub note: String,
}

fn default_autolink_enabled() -> bool {
    true
}

/// R5：按仓库配置的提交说明 Issue / Ticket 自动链接规则（仅存于应用 `state.json`，不修改 `.git/config`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutolinkRule {
    pub id: String,
    pub pattern: String,
    pub url_template: String,
    #[serde(default = "default_autolink_enabled")]
    pub enabled: bool,
}

/// R7：应用补丁模式。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PatchApplyMode {
    #[default]
    Worktree,
    Index,
    ThreeWay,
}

/// R7：补丁预检中的单文件统计。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PatchFileStat {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
    pub binary: bool,
}

/// R7：应用补丁只读预检结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PatchApplyPreview {
    pub generation: u64,
    pub files: Vec<PatchFileStat>,
    pub additions: u64,
    pub deletions: u64,
    pub can_apply_clean: bool,
    pub can_apply_index: bool,
    pub can_apply_three_way: bool,
    pub note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
}

/// R7：应用补丁执行结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PatchApplyResult {
    pub generation: u64,
    pub mode: PatchApplyMode,
    pub applied_files: Vec<String>,
    pub has_conflicts: bool,
    pub conflict_paths: Vec<String>,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/// R7：桌面端受控只读读取本机 `.patch`/`.diff` 文件的结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadPatchFileResult {
    pub path: String,
    pub content: String,
    pub byte_len: u64,
}

/// R11：桌面端受控原子写出审阅 Markdown 文件的结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveReviewMarkdownResult {
    pub path: String,
    pub byte_len: u64,
}

/// R9：外部工具类别（仅本地仓库）。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ExternalToolKind {
    #[default]
    Editor,
    Terminal,
    DiffTool,
    MergeTool,
}

/// R9：单个外部工具配置项（预设标识、可执行文件绝对路径与纯参数数组模板）。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalToolEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
}

/// R9：持久化于 `state.json` 的外部工具配置集合。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalToolsConfig {
    /// 旧单槽位（只读兼容输入）：`tools` 为空且旧槽位有值时，加载时迁移为 `tools + defaults`，
    /// 下一次保存写新结构、旧槽位写空。
    pub editor: ExternalToolEntry,
    pub terminal: ExternalToolEntry,
    pub diff_tool: ExternalToolEntry,
    pub merge_tool: ExternalToolEntry,
    /// R11：已配置的多个工具（同一类别可有多个）。
    pub tools: Vec<ConfiguredExternalTool>,
    /// R11：各类别的全局默认工具（工具 `id`）。
    pub defaults: ExternalToolDefaults,
    /// R11：仓库默认（仓库键 → 各类别默认工具 `id`），优先于全局默认。
    pub repo_defaults: std::collections::BTreeMap<String, ExternalToolDefaults>,
}

/// R11：一个已配置的外部工具。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ConfiguredExternalTool {
    /// 稳定标识（前端生成，保存时校验为短 token）。
    pub id: String,
    pub kind: ExternalToolKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    /// 显示名（如「IntelliJ IDEA 2026.3」）。
    pub name: String,
    pub executable: String,
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// R11：各类别的默认工具 `id`；缺省表示未指定。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalToolDefaults {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff_tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_tool: Option<String>,
}


/// R9：只读探测到的已安装本机外部工具。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedExternalTool {
    pub kind: ExternalToolKind,
    pub preset_id: String,
    pub name: String,
    pub executable: String,
    pub default_args: Vec<String>,
    /// R12：产品版本（JetBrains 读 `product-info.json` 的 `version`）；未知时缺省。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// R12：构建号（`buildNumber`），同产品多版本按它降序。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_number: Option<String>,
    /// R12：同产品多版本中的推荐默认项。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recommended: bool,
}

/// R9：启动本地外部工具的结构化请求。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalToolLaunchRequest {
    pub kind: ExternalToolKind,
    pub repo_path: String,
    /// R11：指定工具；缺省 → 仓库默认 → 全局默认。
    #[serde(default)]
    pub tool_id: Option<String>,
    #[serde(default)]
    pub relative_path: Option<String>,
    #[serde(default)]
    pub original_path: Option<String>,
    #[serde(default)]
    pub line: Option<u32>,
    #[serde(default)]
    pub col: Option<u32>,
    #[serde(default)]
    pub staged: Option<bool>,
    #[serde(default)]
    pub old_rev: Option<String>,
    #[serde(default)]
    pub new_rev: Option<String>,
}

/// R9：启动本地外部工具的结果摘要。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalToolLaunchResult {
    pub kind: ExternalToolKind,
    pub executable: String,
    pub launched_args: Vec<String>,
    pub note: String,
}

/// R1：脏工作区「暂存并切换（Stash & Switch）」执行结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchWithStashResult {
    pub generation: u64,
    pub branch_state: BranchState,
    pub snapshot: StatusSnapshot,
    pub stash_oid: String,
    /// `keep`（留在储藏）或 `apply`（切换后尝试带回改动）。
    pub mode: String,
    pub applied: bool,
    /// 始终保留刚创建的储藏记录，不静默丢弃改动。
    pub kept: bool,
    pub conflicted: bool,
    pub conflict_paths: Vec<String>,
    pub note: String,
}

/// R2：历史单文件恢复到工作区的只读预览。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreCommitFilePreview {
    pub generation: u64,
    pub commit_oid: String,
    pub source_oid: String,
    /// `at`（恢复到此提交版本）或 `before`（恢复到此提交之前/父提交版本）。
    pub mode: String,
    pub path: String,
    /// `write`（写入目标版本内容）或 `delete`（目标版本中不存在该文件，从工作区删除）。
    pub action: String,
    pub worktree_exists: bool,
    pub worktree_dirty: bool,
    pub staged_dirty: bool,
    pub will_overwrite_worktree: bool,
    pub note: String,
}

/// R2：历史单文件恢复到工作区的执行结果（仅写工作区，不写索引与 HEAD）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreCommitFileResult {
    pub generation: u64,
    pub commit_oid: String,
    pub source_oid: String,
    /// `at` 或 `before`。
    pub mode: String,
    pub path: String,
    /// `write` 或 `delete`。
    pub action: String,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/// R3：可视化 Git Bisect 当前状态（支持自动接管外部终端启动的 bisect 会话）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BisectState {
    pub active: bool,
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bad_oid: Option<String>,
    pub good_oids: Vec<String>,
    pub skip_oids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_steps: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_commits: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub culprit_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub culprit_summary: Option<String>,
    pub status_note: String,
}

/// R3：Git Bisect 写操作（start / mark / reset）的统一返回结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BisectActionResult {
    pub generation: u64,
    pub bisect_state: BisectState,
    pub snapshot: StatusSnapshot,
    pub note: String,
}

/// R4：预览式清理未跟踪文件的单条待清理项。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanEntry {
    pub path: String,
    pub is_dir: bool,
    pub ignored: bool,
}

/// R4：`git clean` 只读 dry-run 预览结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanPreview {
    pub generation: u64,
    pub include_directories: bool,
    pub include_ignored: bool,
    pub entries: Vec<CleanEntry>,
    pub total_count: u32,
    pub truncated: bool,
    pub note: String,
}

/// R4：`git clean` 精确路径清理结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanResult {
    pub generation: u64,
    pub removed_paths: Vec<String>,
    pub note: String,
    pub snapshot: StatusSnapshot,
}

/* ------------------------------------------------------------------ *
 * 标签、配置、外部工具补强与 UI/UX 打磨：契约类型（T1）
 *
 * 领域实现分别在 git/tag_ops.rs、git/changelog.rs、git/range_files.rs、git/stream.rs、
 * git/config.rs、git/identity_profile.rs、git/ignore_rules.rs、git/discard_backup.rs 与
 * external_tools.rs 中填充；这里只定义跨 IPC / 远端协议的形状。
 * ------------------------------------------------------------------ */

/// R5：标签签名验证状态。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TagVerifyStatus {
    Valid,
    Invalid,
    Unverifiable,
    /// 轻量标签或未签名的附注标签。
    Unsigned,
}

/// R5：单个标签的签名验证结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagVerifyResult {
    pub name: String,
    /// 标签对象 oid（结果按 `(name, tagOid)` 缓存）。
    pub tag_oid: String,
    pub status: TagVerifyStatus,
    /// `unverifiable` / `invalid` 的原因代码：`missing_key`、`no_allowed_signers`、`tool_missing`、
    /// `expired_key`、`revoked_key`、`bad_signature` 等。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// 签名者（GnuPG uid 或 SSH principal）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signer: Option<String>,
    /// 签名密钥标识（GnuPG key id 或 SSH 指纹）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// `gpg`、`ssh` 或 `x509`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    /// 面向用户的说明（已脱敏）。
    pub note: String,
}

/// R5：`tag_verify` 的批量结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagVerifyReport {
    pub generation: u64,
    pub results: Vec<TagVerifyResult>,
}

/// R3：`tag_fetch` 中没有拉取的单个标签及原因。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagFetchIssue {
    pub name: String,
    /// `conflict`（本地同名不同指向，未覆盖）、`missing`（远程不存在）或 `failed`。
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_oid: Option<String>,
    pub message: String,
}

/// R3：拉取远程标签的结果。`names` 为空表示拉取全部。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagFetchResult {
    pub generation: u64,
    pub remote: String,
    pub all: bool,
    pub fetched: Vec<String>,
    pub issues: Vec<TagFetchIssue>,
    /// 拉取后的标签状态；一次性凭据的保存说明在 `state.snapshot.credentialNote`。
    pub state: TagState,
}

/// R6：变更日志分组方式。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChangelogGrouping {
    /// 按时间序（新的在前）。
    #[default]
    Time,
    /// 按 Conventional Commits 类型分组。
    Conventional,
}

/// R6：变更日志输出格式。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChangelogFormat {
    #[default]
    Markdown,
    Text,
}

/// R6：变更日志生成选项。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ChangelogOptions {
    pub grouping: ChangelogGrouping,
    pub include_merges: bool,
    pub format: ChangelogFormat,
}

/// R6：变更日志写到哪里。文件路径必须为绝对路径且父目录存在（后端校验）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ChangelogTarget {
    File { path: String },
    Clipboard,
}

/// R6：变更日志生成阶段。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChangelogPhase {
    /// 正在统计提交数（`total` 尚未知）。
    Counting,
    /// 逐条写出中。
    Writing,
    /// 拼接分组 / 落盘。
    Finishing,
    Done,
}

/// R6：经 Channel 回报的变更日志进度（每 1000 条或 200 ms 一次）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogProgress {
    pub job_id: String,
    pub phase: ChangelogPhase,
    pub done: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
}

/// R6：变更日志导出结果。剪贴板目标在 `content` 带回正文。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogExportResult {
    pub job_id: String,
    pub base_oid: Option<String>,
    pub head_oid: String,
    pub total: u64,
    pub written: u64,
    pub bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

/// R6：变更日志中的一条提交元数据（远端分块传输用）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogCommit {
    pub oid: String,
    pub author: String,
    /// 作者时间（ISO 8601，`%aI`）。
    pub date: String,
    pub subject: String,
}

/// R6：远端 `changelogChunk` 的一块（≤ 2000 条）。`cursor` 为已发提交数（`--skip`）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogChunk {
    pub base_oid: Option<String>,
    pub head_oid: String,
    pub total: u64,
    pub cursor: u64,
    pub commits: Vec<ChangelogCommit>,
    /// 下一块的游标；已到末尾时为 `None`。
    pub next_cursor: Option<u64>,
}

/// R6/R7：区间文件列表的一页。统计（行数、二进制大小）只覆盖当前页。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompareFilesPage {
    pub generation: u64,
    pub base: Option<String>,
    pub head: String,
    pub files: Vec<CommitFileChange>,
    pub total: u64,
    pub offset: u32,
    pub has_more: bool,
    /// 统计范围：当前固定为 `page`。
    pub stats_scope: String,
    /// 是否做了重命名探测；超大区间自动降级为 `false` 并在界面注明。
    pub rename_detection: bool,
}

/// R8：全部配置视图中的一项（只读、已脱敏）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitConfigListEntry {
    pub key: String,
    /// 已脱敏的值：敏感键整体替换为 `••••`，其余经 URL userinfo / token 脱敏。
    pub value: String,
    /// `system`、`global`、`local`、`worktree` 或 `command`。
    pub scope: String,
    /// 来源（`--show-origin`，如配置文件路径），可能为空。
    pub origin: String,
    pub redacted: bool,
    /// 是否在白名单内、可在上方编辑。
    pub editable: bool,
}

/// R8：`git_config_list_all` 的只读全量视图。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitConfigListAll {
    pub has_repo: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    pub entries: Vec<GitConfigListEntry>,
}

/// R9：身份档案匹配规则类型。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum IdentityRuleKind {
    /// 远程 URL 的主机名命中。
    RemoteHost,
    /// 仓库路径前缀命中。
    PathPrefix,
}

/// R9：身份档案匹配规则。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityRule {
    pub kind: IdentityRuleKind,
    pub pattern: String,
}

/// R9：应用内身份档案（持久化于 `state.json`，不含私钥内容）。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentityProfile {
    pub id: String,
    pub label: String,
    pub user_name: String,
    pub user_email: String,
    /// `gpg.format`：`openpgp`、`ssh` 或 `x509`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signing_format: Option<String>,
    /// `user.signingkey`：密钥 ID 或公钥路径（不是私钥内容）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signing_key: Option<String>,
    /// `commit.gpgsign`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sign_commits: Option<bool>,
    pub rules: Vec<IdentityRule>,
}

/// R9：身份档案与「不再提示」的仓库列表。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentityProfilesState {
    pub profiles: Vec<IdentityProfile>,
    /// 已选择「不再提示」的仓库键（上限 500，最近的在后）。
    pub prompt_dismissed: Vec<String>,
}

/// R9：应用身份档案时写入失败的一项。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityApplyFailure {
    pub key: String,
    pub code: String,
    pub message: String,
}

/// R9：`identity_profile_apply` 的结果：已写入项与失败项分别报告，不回滚已写项。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityApplyResult {
    pub generation: u64,
    pub profile_id: String,
    pub written: Vec<String>,
    pub failed: Vec<IdentityApplyFailure>,
    pub config: GitConfigSnapshot,
}

/// R10：可编辑的忽略规则文件。
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum IgnoreFileKind {
    /// 仓库根的 `.gitignore`。
    Gitignore,
    /// `.git/info/exclude`。
    Exclude,
}

/// R10：忽略规则文件内容与内容哈希（保存时作为 `expectedHash`）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IgnoreFileContent {
    pub generation: u64,
    pub kind: IgnoreFileKind,
    /// 显示用路径（相对仓库根，如 `.gitignore`、`.git/info/exclude`）。
    pub path: String,
    pub exists: bool,
    pub content: String,
    /// 内容哈希（SHA-256 十六进制）；文件不存在时为空串。
    pub hash: String,
}

/// R10：保存忽略规则后的结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IgnoreFileWriteResult {
    pub generation: u64,
    pub file: IgnoreFileContent,
    pub snapshot: StatusSnapshot,
}

/// R10：已被忽略规则命中、但仍被跟踪的文件（最多 5000 条 + 总数）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredTrackedFiles {
    pub generation: u64,
    pub paths: Vec<String>,
    pub total: u64,
    pub truncated: bool,
}

/// R10：取消跟踪（`git rm --cached`）结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UntrackResult {
    pub generation: u64,
    pub untracked: Vec<String>,
    pub snapshot: StatusSnapshot,
}

/// R17：放弃备份中的单个文件。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscardBackupFile {
    pub path: String,
    pub untracked: bool,
    /// 是否备份了工作区内容。
    pub has_worktree: bool,
    /// 是否备份了索引条目。
    pub has_index: bool,
    pub size: u64,
}

/// R17：一次放弃写入的备份清单。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscardBackup {
    pub id: String,
    /// 创建时间（Unix 秒）。
    pub created_at: i64,
    /// 过期时间（Unix 秒，创建后 7 天）。
    pub expires_at: i64,
    pub files: Vec<DiscardBackupFile>,
    /// 超出单次上限未备份的路径。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
}

/// R17：`discard_backups_list` 结果（新的在前）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscardBackupList {
    pub generation: u64,
    pub backups: Vec<DiscardBackup>,
}

/// R17：恢复时当前内容与「放弃后预期内容」不一致的文件。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscardRestoreConflict {
    pub path: String,
    /// `modified`（放弃后又被修改）、`exists`（未跟踪文件路径已被占用）等。
    pub reason: String,
}

/// R17：`discard_backup_restore` 结果。冲突项未覆盖，需在 `overwrite` 中显式确认后重试。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscardRestoreResult {
    pub generation: u64,
    pub id: String,
    pub restored: Vec<String>,
    pub conflicts: Vec<DiscardRestoreConflict>,
    pub skipped: Vec<String>,
    pub snapshot: StatusSnapshot,
}
