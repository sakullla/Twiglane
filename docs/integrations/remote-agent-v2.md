# Twiglane 远端 Git agent v2

日期：2026-11-21

v2 是远端执行面，不是第二套 Git 实现：它以路径依赖使用与桌面端相同的包
（`src-tauri/crates/` 下的 `twiglane-core`、`twiglane-git`、`twiglane-terminal`），所以仓库模型、命令构造、状态解析、行统计、暂存/提交的写入顺序、
代次校验与错误分类与本地后端同源。桌面专属的部分（Tauri 入口、`lib.rs` 命令层、终端、更新、
变更请求、Cliora 接入、项目工作区）不进入远端进程。

## 与 v1 的关系

| | v1 | v2 |
|---|---|---|
| 产物 | `remote-agent/agent`（Python 3.8+） | `twiglane-agent-v2`（Rust 原生） |
| 安装路径 | `~/.local/share/twiglane/agent/v1` | 独立路径，不覆盖 v1 |
| 版本行 | `twiglane-agent/1` | `twiglane-agent/2` |
| 写入记录 | `XDG_STATE_HOME` | Git common dir 下的 `twiglane-agent-v2/` |
| 能力 | open/status/diff/stage/unstage/commit/receipt | 同上 + 按块/按行 patch、cancel、跨进程写锁、状态令牌，以及历史与搜索、分支标签、fetch/pull/push、stash、merge/rebase/cherry-pick/revert、修订撤销和 worktree |

v1 的安装、版本握手和写入记录保持可读；v2 不读取也不 reinterpret v1 的记录。两者可以同时
存在于同一台主机。

## 进程与传输

- 启动：`--stdio`（无参数等价）、`--version`、`--probe`。
- 标准输入输出均为 UTF-8 JSON Lines，一问一答，响应可以乱序返回，客户端按 `id` 匹配。
- 请求最多 8 MiB，单条响应最多 4 MiB，同一通道最多 16 个在途请求（超限返回 `remote_busy`）。
  8 MiB 是为了让文件保存与终端输入装得下共享实现的 2 MiB 编辑上限（JSON 转义还会放大）；
  超过上限的整条请求被拒绝（`request_too_large`，此时回答的 `id` 是占位符 `0`，因为超限行
  在解析出 `id` 之前就被丢掉），不截断正文，也不执行。围栏在读取侧生效：标准输入按 64 KiB
  分块读入，越过上限就立刻丢弃该行剩余字节（到下一个换行为止）并回 `request_too_large`，
  不会先把任意大的行缓冲进内存；后续帧照常解析。
- 一个进程持有一个打开的工作树；`repo` 字段必须等于打开时的规范路径。

`--probe` 输出一行 JSON，供安装方在选择产物前判断目标：

``json
{"protocol":2,"agent":"twiglane-agent/2","version":"0.3.40","os":"macos","arch":"aarch64","host":"…","git":"git version …","capabilities":["open","status","diff","stage","unstage","patch","commit","receipt","cancel","history","fileHistory","commitDetail","commitDiff","compare","commitBranches","compareFileDiff","branchList","branchState","branchTracking","fetchBranches","deleteRemoteBranch","setUpstream","associateUpstream","tagRemoteState","branchCreate","branchSwitch","branchRename","branchDelete","branchTrack","branchUpdate","branchPublish","tagState","tagCreate","tagDelete","tagPush","remoteState","remoteAdd","remoteSetUrl","fetch","pull","push","pushToRemote","publishBranch","stashState","stashSave","stashApply","stashDelete","mergePreview","mergeSession","mergeStart","mergeComplete","mergeAbort","conflictView","resolveConflict","cherryPick","revert","undoCommit","checkoutCommit","amendCommit","discard","worktrees","worktreeRemove","directory","fileContent","filePreview","document","documentResource","documentRemoteImage","pathSearch","contentSearch","reviewToken","editSnapshot","editSave","createEntry","copyEntry","moveEntry","deleteEntries","events","terminalProfiles","terminalList","terminalCreate","terminalAttach","terminalInput","terminalResize","terminalRestart","terminalClose"]}
``

## 帧

请求：`{"v":2,"id":"<token>","op":"<name>", ...字段}`
成功：`{"v":2,"id":"<token>","ok":true,"result":{...}}`
失败：`{"v":2,"id":"<token>","ok":false,"error":{"code":"…","message":"…","generation":…}}`

`id` 为 1–80 个 ASCII 字母、数字、下划线或连字符；`v` 不等于 2 时返回
`unsupported_protocol`，不按 v2 处理。

自定义字段一律 camelCase，与桌面 DTO 完全一致。

## 只读操作

| op | 其余字段 | result |
|---|---|---|
| hello | `client?` | `{protocol,agent,version,os,arch,host,client,capabilities,receipts:"git-common-dir",generation:"numeric",stateToken:"opaque"}` |
| open | `path` | 打开摘要：`{repo,root,name,host,generation,stateToken,snapshot,draft,abbrevLength,watchDegraded,events:"notification",capabilities}`；`watchDegraded` 为真表示远端 watch 不可用，只剩显式刷新 |
| status | `repo,generation?` | `{repo,generation,stateToken,snapshot}` |
| diff | `repo,path,view,original?,offset?,limit?,context?,cursor?` | `{repo,path,staged,generation,stateToken,nextCursor,diff}` |
| history | `repo,query?,offset?,scope?,author?,since?,until?,pathFilter?` | `{repo,generation,page,nextOffset}`，`page` 是桌面的 `HistoryPage` |
| fileHistory | `repo,path,query?,offset?,scope?,author?,since?,until?` | `{repo,path,generation,page,nextOffset}`，`page` 是 `FileHistoryPage` |
| commitDetail | `repo,oid,parent?` | `{repo,generation,commit}`，`commit` 是 `CommitDetail` |
| commitDiff | `repo,oid,parent?,path,offset?,limit?,context?,asText?` | `{repo,path,generation,diff}`，`diff` 是 `DiffResponse` |
| compare | `repo,base?,head` | `{repo,base,head,compare}`，`compare` 是 `CompareFiles` |
| branchList | `repo` | `{repo,branches}`，`branches` 是 `BranchListing` |
| branchState | `repo` | `{repo,branchState}`，`branchState` 是 `BranchState`（分支列表 + 状态快照） |
| branchTracking | `repo` | `{repo,branchTracking}`，`branchTracking` 是 `BranchTracking`（每条分支的 `ahead`/`behind`/`gone`；`BranchListing` 里没有这些数字，客户端不能自己推） |
| tagRemoteState | `repo,remote` | `{repo,remote,tagRemoteState}`，`tagRemoteState` 是 `RemoteTag[]`（`ls-remote` 的结果） |
| commitBranches | `repo,oid` | `{repo,oid,commitBranches}`，`commitBranches` 是 `CommitBranches`（`branches[]`、`total`、`current`） |
| compareFileDiff | `repo,base,head,path,offset?,limit?,context?` | `{repo,path,base,head,generation,compareFileDiff}`，`compareFileDiff` 是 `DiffResponse`；`base` 为空串时按空树比较 |
| tagState | `repo` | `{repo,tags}`，`tags` 是 `TagState` |
| remoteState | `repo` | `{repo,remote}`，`remote` 是 `RemoteState` |
| stashState | `repo,includeUntracked?` | `{repo,stash}`，`stash` 是 `StashState` |
| mergePreview | `repo,source,target?` | `{repo,preview}`，`preview` 是 `MergePreview` |
| mergeSession | `repo` | `{repo,merge}`，`merge` 是进行中的 `MergeSession`（没有进行中的操作时也返回该结构） |
| conflictView | `repo,path` | `{repo,conflict}`，`conflict` 是 `ConflictView` |
| worktrees | `repo,paths?` | `{repo,worktrees}`，`worktrees` 是 `WorktreeOverview`；缺省只查当前仓库 |
| directory | `repo,relative?,includeIgnored?` | `{repo,generation,directory}`，`directory` 是 `RepositoryDirectory`（一层条目、`errors[]`、被跳过的原因） |
| fileContent | `repo,relative,offset?,limit?` | `{repo,generation,content}`，`content` 是 `RepositoryFileContent`（`kind`、`lines`、`nextOffset`、`hasMore`、`version`） |
| filePreview | `repo,source:{revision,path},download?` | `{repo,generation,preview}`，`preview` 是 `FilePreview`（图片/压缩包/LFS 指针；与桌面同一份大小与类型边界） |
| document | `repo,source,mode?,offset?,limit?,expectedVersion?` | `{repo,generation,document}`，`document` 是 `RepositoryDocument`；`mode` 为 `document`（排版）或 `source`（分页源码） |
| documentResource | `repo,source` | `{repo,generation,resource}`，`resource` 是 `FilePreview`（Markdown 内嵌图片、字体） |
| documentRemoteImage | `repo,url` | `{repo,image}`，`image` 是 `FilePreview`；抓取发生在远端，只接受 `http(s)` 外链 |
| pathSearch | `repo,query,directory?,includeIgnored?,limit?` | `{repo,generation,search}`，`search` 是 `RepositoryPathSearch`（`truncated` 显式标记截断） |
| contentSearch | `repo,query,scope,includeIgnored?,limit?` | `{repo,generation,search}`，`search` 是 `RepositoryContentSearch`（`matches[].line` 从 1 起算，`skipped[]` 给出跳过原因） |
| reviewToken | `repo,relative` | `{repo,generation,token}`，`token` 是 `RepositoryReviewToken`（只有 `current` 带 token 与 `contentVersion`） |
| editSnapshot | `repo,relative` | `{repo,generation,edit}`，`edit` 是 `RepositoryEditSnapshot`（`digest` 是保存时要回传的预期内容版本） |
| events | `repo,after?` | `{repo,seq,watchDegraded,resync,events[]}`；见「变化事件」 |
| receipt | `repo,operationId` | `{receipt,operationId,repo}` 或 `{receipt:null,state:"unknown",reason:"not_recorded",operationId,repo}` |
| cancel | `targetId` | `{targetId,cancelled:bool,remoteStopped?:bool}` |
| listDirectory | `path?,showHidden?`（不需要 `repo`） | `{path,parent,home,isRepository,entries[],truncated,hiddenCount,limit}`；见「目录浏览（listDirectory）」 |

- `snapshot` 就是桌面的 `StatusSnapshot`（数值 generation、`BranchInfo`、带重命名/冲突/行统计的
  `FileChange`），差异就是 `DiffResponse`（`hunks`、`lines`、`snapshot`、`offset`、
  `totalLines`）。主界面不需要另一套解析。
- `branchState`、`branchTracking`、`tagRemoteState`、`commitBranches`、`compareFileDiff` 这五个
  入口把结果放在与 op 同名的字段里（`branchState`/`branchTracking`/`tagRemoteState`/`commitBranches`/
  `compareFileDiff`），DTO 仍是本地同名类型。只读入口里 `branches` 只属于 `branchList`
  （`BranchListing`）；写入入口的 `branches` 是 `BranchState`（见写入结果表），两者按 op 区分，
  新增的只读入口不用这些短名，避免 `branchList` 与 `branchState` 抢同一个字段。
- `view` 只能是 `staged` 或 `unstaged`；`limit` 默认 200、上限 2000 行（`commitDiff` 同样适用）。
- 历史与搜索按页读取：`page.pageSize` 是共享实现的分页大小，`page.hasMore` 为真时 `nextOffset`
  给出下一页偏移；`page.state` 是 `ok`、`empty_repository`、`empty_branch`、`no_match` 之一。
  换查询或换范围就是新的一次分页读取，不沿用上一页结果。
- 只读入口在返回前核对取消标记，读的过程中被取消会返回 `cancelled`，不会把半截结果交出去。
- `cancel` 同时做两件事：翻转本进程的取消标记，以及在目标请求访问远程时停掉共享 `git::sync`
  调度器里那条远程命令（等价于桌面端 `cancel_remote`，排队中或运行中的子进程都会停）。因此
  `remoteStopped:true` 才表示「在途 fetch/pull/push 真的被中止」；远程可能已经收到部分请求，
  回答只说明不再等待，结果以刷新后的状态与回执为准。

## 目录浏览（listDirectory）

打开、克隆或新建远端仓库前，桌面端用它在选择器里浏览远端目录。它是 `hello.capabilities`
里声明的独立能力：桌面只在组件声明了 `listDirectory` 时提供浏览，否则返回 `remote_unsupported`
（“请直接输入远端路径”）。

请求字段：

- `path`：远端绝对路径。缺省或空串时列远端用户的主目录（POSIX 读 `HOME`，Windows 读
  `USERPROFILE`；拿不到绝对路径时报 `home_unavailable`）。必须是绝对路径，不能含控制字符，
  也不能有 `.`、`..` 段——上一级由结果里的 `parent` 给出，不靠拼 `..`。不符合时报 `invalid_path`。
- `showHidden`：为真时列出 `.` 开头的条目；缺省为假，只计入 `hiddenCount`。

结果字段：

| 字段 | 含义 |
|---|---|
| `path` | 实际列出的目录，规整形式（去掉多余与结尾分隔符；Windows 统一为 `C:/...`） |
| `parent` | 上一级目录；根目录（`/` 或 `C:/`）为 `null` |
| `home` | 远端用户主目录；拿不到时为 `null` |
| `isRepository` | 这个目录本身含 `.git`（文件或目录） |
| `entries[]` | `{name,isDir,isRepository,readable,reason?}`：目录在前，再按名字（不分大小写）排序；`isRepository` 只对可读目录判断；不能读的目录 `readable:false` 并附 `reason`（“没有读取权限”“目录已不存在”“无法读取”） |
| `truncated` | 条目超过上限或扫描超过上限时为真；不分页 |
| `hiddenCount` | 已扫描条目中因 `showHidden:false` 略过的隐藏条目数 |
| `limit` | 本次返回的条目上限（2000） |

错误码：`invalid_path`、`home_unavailable`、`permission_denied`、`path_not_found`、
`not_a_directory`、`browse_failed`，被 `cancel` 中止时为 `cancelled`。

边界与限制：

- 目录浏览只读目录与元数据，不创建、不修改远端任何文件，不需要也不建立仓库会话
  （不发 `open`、不写回执与 journal）。回归见
  `list_directory_browses_without_a_repository_session_and_never_writes`。
- 一次最多扫描 100000 条（含隐藏项），仅在内存中保留排序最靠前的 2000 条。
- 跳过含反斜杠、控制字符或非 UTF-8 的名字；符号链接按目标判断是否目录。
- 可以用 `cancel` 中止在途的列举。
- 桌面端只接受 `/` 开头或盘符形式（`C:/`）的绝对路径：结果的 `path`/`parent` 不是这两种形式
  （例如 Windows 远端主目录在 UNC 路径上）时按 `remote_protocol_mismatch` 拒绝，需要直接输入
  路径。Windows 远端浏览目前没有实机验证。

桌面端的浏览会话（`remote_ssh_browse_open` / `remote_ssh_browse_list` / `remote_ssh_browse_close`）：

- 与打开仓库同一套建连、安装确认与握手核对，但不发 `open`；浏览的安装确认不能被仓库打开冒用。
- 选择器收起浏览面板或关闭时关闭会话并结束传输。同时最多 4 个浏览会话。
- 选择器没能关闭会话时（例如界面重载）也会回收：传输在列举中断开、或一次列举 60 秒没有回答时，
  会话立即移除；10 分钟没有列举的会话由后台关闭传输，并在下一次浏览操作前移出登记。
  已回收的会话再列举返回 `remote_browse_closed`，需要重新打开浏览。
- 新建仓库时在浏览面板“选为父目录”只填入以 `/` 结尾的父目录（包括根目录 `/`），
  仍须输入新目录名，新建按钮在此之前保持禁用。

## 克隆控制

已有 SSH 工作树继续直接使用 `open`。主动克隆到主机时，`provisionRepository` 仅用于首次发起，客户端用同一账号、操作号和目标指纹核对原请求。握手同时声明 `cloneStatus` 和 `cancelClone` 时，可从独立连接发送这两个请求。它们使用 `operationId` 和 `fingerprint`，无需重发登录凭据。

运行中的回执包含阶段和可选的阶段百分比。请求取消后仍需等待停止或完成回执，任务已经完成时按成功处理。失联或活跃性无法核实时保留待核对状态。旧组件仍可执行原有克隆，需升级后才能跟踪进度和取消。

## 写入操作

每类写入都是独立的 op 名，回执按它区分动作，而不是共用「有 operationId 就算同类」：合并、变基、
拣选、回退、修订撤销、stash 与 worktree 的 Git 原子边界不同，回执必须能显示是哪一个停在半途。

| 类别 | op | 其余字段（除 `repo,operationId,stateToken`） |
|---|---|---|
| 改动 | `stage` / `unstage` | `paths[]` |
| 改动 | `patch` | `path,original?,staged,snapshot,hunks[] 或 lines[]` |
| 改动 | `discard` | `paths[],confirm` |
| 提交 | `commit` | `message` |
| 提交 | `amendCommit` | `expectedHead,message?,includeStaged?,stagedToken?,confirm` |
| 分支 | `branchCreate` | `name,start?,checkout?` |
| 分支 | `branchSwitch` / `branchUpdate` / `branchPublish` | `name` |
| 分支 | `branchRename` | `old,new` |
| 分支 | `branchDelete` | `name,confirmUnmerged?` |
| 分支 | `branchTrack` | `remoteBranch,name` |
| 分支 | `setUpstream` | `upstream`（已有远程跟踪分支名，如 `origin/main`） |
| 分支 | `associateUpstream` | `remote?`（可空串，由共享实现按现有远程决定） |
| 标签 | `tagCreate` | `name,target,message?` |
| 标签 | `tagDelete` | `name,confirm` |
| 标签 | `tagPush` | `remote,name` |
| 同步 | `remoteAdd` / `remoteSetUrl` | `name,url` |
| 同步 | `fetch` / `pull` / `push` | 无 |
| 同步 | `pushToRemote` / `publishBranch` | `remote` |
| 同步 | `fetchBranches` | 无（fetch 后返回 `BranchState`） |
| 同步 | `deleteRemoteBranch` | `remote,name,confirm` |
| stash | `stashSave` | `includeUntracked?,message?` |
| stash | `stashApply` | `oid` |
| stash | `stashDelete` | `oid,confirm` |
| 合并 | `mergeStart` | `source,target?,mode?`（`mode` 为 `merge` 或 `rebase`） |
| 合并 | `mergeComplete` / `mergeAbort` | `message?` / `confirm` |
| 合并 | `resolveConflict` | `path,choice,content?`（`choice` 为 `text`、`ours` 或 `theirs`） |
| 历史 | `cherryPick` | `oids[]` |
| 历史 | `revert` | `oids[],expectedHead,confirm` |
| 历史 | `undoCommit` | `expectedHead,confirm` |
| 历史 | `checkoutCommit` | `oid` |
| worktree | `worktreeRemove` | `force`（只接受这四个字段，见下文） |
| 文件 | `editSave` | `path,expectedDigest,content`（`expectedDigest` 是保存的预期内容版本） |
| 文件 | `createEntry` | `path,kind`（`kind` 为 `file` 或 `directory`） |
| 文件 | `copyEntry` / `moveEntry` | `source,target` |
| 文件 | `deleteEntries` | `relatives[],permanent?`（`permanent` 缺省为假，即进系统回收站） |

写入结果统一为 `{repo,generation,stateToken,receipt,<结果字段>}`，结果字段沿用本地同名 DTO：

| op | 结果字段 |
|---|---|
| `stage` / `unstage` / `patch` / `fetch` / `pull` / `push` / `pushToRemote` / `publishBranch` / `checkoutCommit` | `snapshot` |
| `commit` | `commit` |
| `associateUpstream` | `snapshot`（`StatusSnapshot`，含新的 `branch.upstream`） |
| `branchCreate` / `branchSwitch` / `branchRename` / `branchDelete` / `branchTrack` / `branchUpdate` / `branchPublish` / `setUpstream` / `fetchBranches` / `deleteRemoteBranch` | `branches`（`BranchState`） |
| `tagCreate` / `tagDelete` / `tagPush` | `tags`（`TagState`） |
| `remoteAdd` / `remoteSetUrl` | `remote`（`RemoteState`） |
| `stashSave` / `stashApply` / `stashDelete` | `stash` |
| `mergeStart` / `mergeComplete` / `mergeAbort` / `resolveConflict` | `merge` |
| `cherryPick` / `revert` / `undoCommit` | `cherryPick` / `revert` / `undo` |
| `amendCommit` | `amend` |
| `discard` | `discard` |
| `worktreeRemove` | `recent` |
| `editSave` | `edit`（`RepositoryEditSnapshot`，含保存后的新 `digest`） |
| `createEntry` / `copyEntry` / `moveEntry` | `snapshot` |
| `deleteEntries` | `delete`（`BatchDeleteResult`：`deleted[]`、`skipped[]`、`failures[]`、`snapshot`） |

- `patch` 用 `hunks` 或 `lines` 二选一，另一项必须缺省或为空；`snapshot` 是读取该差异时得到的
  `diff.snapshot` 令牌，写入时重新读取差异并核对，因此行身份过期会失败而不是错写。
- 写后只回一次新状态：具体结果、新令牌和 `generation` 在同一个响应里，客户端不需要再补一次
  `status`。`worktreeRemove` 删掉的正是被读取的那棵工作树，因此该项成功时可能不带 `stateToken`；
  客户端应关闭这棵工作树，而不是继续用旧令牌写入。
- `worktreeRemove` 只接受 `repo`、`operationId`、`stateToken`、`force` 四个字段。多带任何
  字段（例如本地命令习惯里的 `path`）返回 `invalid_request` 且不删任何东西：v2 的这条 op
  删除的始终是「当前打开的那棵工作树」，不按字段另选目录，所以静默忽略一个 `path` 会让调用方
  以为删了别的目录。
- `mergeAbort` 的结果字段也是 `merge`，但它的 DTO 是「撤销影响」而不是进行中的会话：
  `mergeStart`/`resolveConflict` 回的是 `MergeSession`（`unresolved`、`conflicts[]`、`canContinue`），
  `mergeComplete` 回 `MergeComplete`（`oid`、`files[]`、`snapshot`），`mergeAbort` 回的是撤销后
  的差异与恢复条目。按 `merge.unresolved` 是否存在判断「还在合并中」，不要共用一套字段假设。
- 同一个 `operationId` 已完成时重放只回原回执：`{receipt,replayed:true,result:null,reconcile:"reread"}`。
  v2 不持久化上次的结果 DTO，客户端应据回执里的 `head`/`branch` 重读一次状态，而不是把这次
  响应当成完整结果。
- 远程写入（`fetch`/`fetchBranches`/`pull`/`push`/`pushToRemote`/`publishBranch`/`deleteRemoteBranch`/`tagPush`）
  在 `cancelled`、`timeout`、`network` 下回执记为 `pending`（`reason` 为真实错误码）而不是
  `failed`：远端可能已经收到这次请求。`pending` 与 `registered` 一样不能重发，只能用 `receipt`
  核对后重读状态。
- 文件与目录写入（`editSave`、`createEntry`、`copyEntry`、`moveEntry`、`deleteEntries`）是远端
  本地操作，不经过网络：失败记 `failed` 与该阶段的真实错误码；进程在 `registered` 与完成之间
  崩溃时回执停在 `registered`，重连只能查询。`pending` 只用于可能已被对端收下的远程写入。

## 数值 generation 与不透明状态令牌

- `generation` 来自共享调度器的仓库车道，进程内单调，供界面判断迟到响应；进程重启后从 1 重新开始，
  因此它不能单独作为「客户端读到的就是当前状态」的证明。
- `stateToken` 是服务端算出的摘要，绑定 HEAD、索引字节、状态条目和每个改动路径的大小、修改时间与
  （预算内）内容。写入必须带客户端见过的令牌，不符时返回 `state_mismatch` 且不写仓库。
- 续页游标绑定仓库、令牌、文件、视图、每页行数和下一页偏移；换了文件或写入推进了令牌即
  `cursor_expired`，必须从第一页重读。新选择会推进选择 epoch，仍在生成的旧页返回 `superseded`。

## 写入顺序与回执

1. 在 common Git dir 上取跨进程写锁（`twiglane-agent-v2.lock`，`create_new` 创建）。
2. 拿锁后按 `operationId` 查回执：已 `completed` 且请求摘要相同 → 直接重放原结果（不动仓库）；
   摘要或 op 名不同 → `operation_conflict`；`registered` 或 `pending` → `operation_pending`；`failed` → 原错误码。
   回执文件存在但无法解析时返回 `receipt_unreadable`，按「结果未确认」处理：既不当成没写过，
   也不当成已完成，同一 `operationId` 不会被重新执行，也不会覆盖那份回执。
3. 核对 `stateToken`；不符时登记一条 `failed` 回执（原因 `state_mismatch`）再返回错误。
4. 登记 `registered` 回执（临时文件 + fsync + rename + 目录 fsync）。查重与登记在同一个写锁
   临界区内完成，所以两个客户端用同一 `operationId` 并发提交时，只有一个能看到「没有记录」。
5. 执行共享写入（`changes::*`、`sync::*`、`tags::*`、`history::*`、`resolve::*`、`worktree::*`），
   成功改为 `completed`，失败记 `failed` 与该阶段的真实错误码。
6. 读一次新状态并与结果一起返回，客户端不需要再补一次 status。

锁的取用与回收按当前实现如实描述（`src-tauri/crates/twiglane-git/src/gate.rs`）：

- 取锁用 `create_new` 创建 `twiglane-agent-v2.lock`，写入 `pid` 与毫秒时间戳并 fsync；拿不到就在
  10 秒内每 25 ms 重试一次，仍拿不到返回 `write_locked`，不改动仓库。进程正常结束时 `Drop` 删除锁文件。
- 回收判据只有文件年龄一项：锁文件修改时间超过 10 分钟即视为持有者已消失，直接 `remove_file`
  后重试创建。
- **尚未实现** `pid` 存活判断、活着时刷新时间戳、以及「先 rename 到本进程独占的临时名再删除」的
  互斥回收。因此当前实现有两个已知限制：一次超过 10 分钟的 fetch/push 期间，另一个进程可以把
  仍在使用的锁当成陈旧锁删掉；两个进程同时判定陈旧时，后一方删除可能落在另一方新建的锁上。
  加固补丁已经写好但不在本 Task 范围内：
  `docs/sakullla-workflow/2026-11-21-remote-repository-parity-ssh/evidence/owner-notes/pending-gate-lock-hardening.patch`
  （改 `gate.rs`，需要单独授权）。在补丁落地前，客户端应把超过 10 分钟的远程写入视为「可能被
  并发写入」，按回执与刷新后的状态核对。

回执位于 `<git-common-dir>/twiglane-agent-v2/receipts/<operationId>.json`，与仓库绑定：同一仓库的多个工作区
和多条连接看到同一份记录。进程在 `registered` 与完成之间崩溃时回执停在 `registered`，重连只能查询，
不能重发。

## 变化事件

`open` 之后 agent 在远端合并文件系统变化，只推送带序号的失效通知；不开轮询，也不因为通知
就去全量读取。

- 通知帧：`{"v":2,"event":"change","repo":"<仓库键>","seq":<单调序号>,"kind":"worktree|git|mixed","paths":[...]}`。
  没有 `id`，与请求/响应帧在同一条通道上多路复用；`seq` 从 1 开始只增不减。
- 合并在远端完成，去抖时钟与桌面后端是同一份（`watch::DebounceClock`，同一个 300 ms 窗口）：
  窗口内的多次写入合成一条通知；连续写入攒满 900 ms 也一定上报一次，不会被无穷的写入饿死。
  `paths[]` 最多 16 条，只提示「哪里变了」，不是变更清单。
- 发送队列满时这一条通知直接丢弃（它们是纯失效信号），客户端用下面的游标查询重新对齐，
  所以丢通知既不会让界面停在过期状态，也不会触发补发历史。
- `events {repo,after}`：返回水位 `seq`、`watchDegraded`、`resync` 和 `after` 之后的事件。
  `after` 比保留窗口（最近 32 条）还旧时 `resync:true` 且不回事件，客户端整体重读一次当前视图。
  `after` 大于水位（客户端留着上一代 agent 的序号）同样按无效游标处理，回 `resync:true` 且
  不补发历史。`after` 是客户端给的整数，取到 `u64::MAX` 也只是「没有可补发的事件」：游标的
  算术全部饱和，越界不会让 agent 崩溃或卡住请求。
- `watchDegraded:true`（远端无法 watch，或环境变量 `TWIGLANE_AGENT_DISABLE_WATCH` 显式关闭）时
  不启动任何轮询线程、也不产生通知帧：状态只在用户聚焦或显式刷新（`status`）时读取。聚焦、
  显式刷新与通知后续读取走同一个失效入口，与本地后端「不可 watch 就只按显式刷新」一致。

## 远端 PTY 会话

终端是与仓库 RPC 分离的一组会话 op：普通 Git RPC 没有程序或命令字段，只有这里能把字节写进 PTY。

| op | 其余字段 | result |
|---|---|---|
| terminalProfiles | `repo` | `{repo,profiles:[{id,label,path}]}`：远端探测到的终端类型，前端只能按 `id` 选 |
| terminalList | `repo` | `{repo,sessions[]}`：当前工作树的会话（含已退出但保留输出的会话） |
| terminalCreate | `repo,profile?` | `{repo,terminal}`：在仓库根启动远端登录 shell |
| terminalAttach | `repo,sessionId` | `{repo,terminal}`：重放 + 覆盖到的 `seq`；超过单帧上限时只回尾部并置 `replayTruncated` |
| terminalInput | `repo,sessionId,data` | `{repo,sessionId,accepted:true}` |
| terminalResize | `repo,sessionId,rows,cols` | `{repo,sessionId,rows,cols}` |
| terminalRestart | `repo,sessionId` | `{repo,terminal}`：只对已退出的会话生效，仍在运行时拒绝 |
| terminalClose | `repo,sessionId` | `{repo,sessionId,closed:true}`：先终止 shell 及其子进程再移除 |

- 输出帧：`{"v":2,"event":"terminalOutput","repo":…,"sessionId":…,"seq":…,"part":n,"parts":m,"data":…}`。
  `seq` 是会话的输出序号（与 `TerminalSnapshot.seq` 同源），`part`/`parts` 把一次事件切成不超过
  64 KiB 的片段：客户端先按 `seq` 丢旧片段，再按 `part` 组装。
- 退出帧：`{"v":2,"event":"terminalExit","repo":…,"sessionId":…,"seq":…,"exitCode":…,"signal":…}`。
- 背压：帧走同一条有界写通道，写不进去就阻塞 PTY 读线程，PTY 缓冲再回压到远端 shell 的写入端——
  不静默丢字节，也不无限堆内存。重放缓冲仍有 2 MiB 上限，`terminalAttach` 只回尾部并在
  `replayTruncated` 中说明。
- 断线：PTY 属于 agent 进程，进程退出即会话结束。重连后旧 `sessionId` 一律返回
  `terminal_unknown`，绝不假装原 PTY 还活着；客户端要么附着新会话，要么重建。
- 会话按远端仓库键隔离：`repo` 与打开的工作树不一致时返回 `unknown_repo`，不会跨仓库找会话。
  `terminalClose` 也先核对归属再终止：用另一个仓库的 `repo` 关不掉这里的 shell（会话报
  `unknown_repo` 并保持运行）。归属校验只查会话的仓库键，只有 `terminalAttach` 需要复制
  重放缓冲，`terminalInput`、`terminalResize`、`terminalRestart` 不为拿一个键付这份代价。

## 安全边界

- 任何 op（含终端 op）都不接受 `program`、`command`、`args`、`argv`、`shell`、`cwd`、`env`、
  `environment` 字段：带这些字段的请求返回 `invalid_request` 且什么都不执行。终端只能按
  `terminalProfiles` 的探测结果选 `id`，并只能写 PTY 输入（`data`）。
- 文件与目录操作沿用共享实现的路径校验（相对路径、拒绝 `.git` 元数据、拒绝越界与符号链接
  逃逸），二进制、非 UTF-8、超限截断与跳过原因与桌面同名 DTO 一致。
- 远端外链图片由远端进程抓取，桌面不代理仓库或第三方网络流量；`validate_web_url` 只放行 `http(s)`。

## 与本地同效的核对方式

v2 不复制 Git 语义，而是编译同一批桌面源文件，所以「同效」是按模块对齐的：

| 行为 | 共享实现 | 真实 Git 回归 |
|---|---|---|
| 状态、差异、暂存/取消暂存、按块/按行、提交 | `git::changes`、`git::patch`、`git::ops` | `remote-agent/v2/tests/protocol.rs`（stage/patch/commit 用例） |
| 历史与搜索、文件历史、提交详情与比较 | `git::history` | `history_search_file_history_and_commit_diff_page_the_selected_range` |
| 分支与标签 | `git::sync`、`git::tags` | `branch_and_tag_writes_return_the_shared_state_and_replay_receipts` |
| fetch/pull/push | `git::sync` | `fetch_push_and_pull_run_real_git_on_the_remote_side` |
| stash | `git::history` | `stash_save_apply_and_delete_round_trip_through_the_agent` |
| merge/rebase/冲突处理 | `git::resolve` | `merge_conflict_blocks_completion_until_the_conflict_is_resolved` |
| cherry-pick、revert、修订撤销 | `git::resolve` | `cherry_pick_undo_and_revert_write_real_commits` |
| worktree 总览与删除 | `git::heads`、`git::worktree` | `linked_worktrees_are_listed_and_removable_from_the_agent` |
| 写锁、回执、未知结果 | `git::gate`、`receipts` | 钩子失败、索引锁、外部 HEAD 漂移、断线重连、并发占用锁等用例 |
| 分支跟踪、上游关联、远端分支删除、远端标签、提交所属分支、任意两点单文件差异 | `git::sync`、`git::tags`、`git::history` | `the_window_read_entries_track_branches_tags_and_commit_membership`、`upstream_and_remote_branch_writes_go_through_shared_sync` |
| 在途远程命令的取消 | `git::schedule`（`cancel_remote`）+ `git::runner` | `cancel_stops_an_in_flight_fetch_and_leaves_the_result_unknown` |
| 文件树、正文分页、路径/全文搜索、内容版本 | `git::files` | `file_tree_content_and_search_reuse_the_local_dtos`、`file_writes_stay_inside_the_worktree` |
| 文件保存与目录写入（创建/复制/移动/删除） | `git::files` + 写锁与回执 | `saving_a_file_requires_the_expected_content_version`、`folder_writes_create_copy_move_and_delete_leave_receipts` |
| 资源预览与 Markdown 来源/资源 | `git::preview`、`git::document` | 同一批用例里经共享实现返回 `FilePreview`；桌面侧由 `cargo test --manifest-path src-tauri/Cargo.toml -p twiglane-git` 覆盖 |
| 变化事件（合并、序号、降级） | `remote-agent/v2/src/events.rs`（notify） | `change_events_carry_repo_and_merge_bursts`、`watch_unavailable_degrades_to_explicit_refresh_only` |
| 变化事件游标的越界边界 | `remote-agent/v2/src/events.rs`（饱和算术） | `an_out_of_range_event_cursor_is_answered_without_panicking`（`after:u64::MAX` 回可控结果且进程仍可服务） |
| 远端 PTY 会话 | `src-tauri/crates/twiglane-terminal/src/lib.rs`（与桌面同一份 PTY/重放/背压） | `remote_pty_supports_create_attach_input_resize_restart_and_close`、`a_reconnected_agent_reports_previous_pty_sessions_as_unknown` |
| 终端会话的仓库归属（含 `terminalClose`） | `src-tauri/crates/twiglane-terminal/src/lib.rs`（`repo_of`）+ 协议分派 | `terminal_close_cannot_reach_a_session_from_another_repository`（跨仓库关闭被拒、会话仍可附着与输入） |
| 执行字段边界 | 协议分派 | `every_op_rejects_execution_fields`、`an_oversized_request_is_rejected_without_execution` |

每条断言都读取真实 Git（`rev-parse`、`rev-list`、文件内容、`status`），而不是只看 DTO 字段，
因此「远端返回本地同名 DTO」与「远端真的执行了这次 Git」是分别被验证的两件事。同一批共享源文件
也由桌面端的 `cargo test --manifest-path src-tauri/Cargo.toml -p twiglane-git` 覆盖，两边跑的是同一份实现。

跨两端的共享行为清单在 `tests/fixtures/remote-parity/scenarios.json`：每个场景有稳定的 `id`、
步骤和 `expect`（文件内容、次数、错误码这类稳定值）。远端侧由
`shared_parity_scenarios_drive_the_remote_agent` 直接 `include_str!` 读取该文件，按其中的期望值
驱动冲突合并、stash 往返、worktree 增删、文件树/正文分页/保存版本、远端 PTY 往返五个场景；
桌面侧按同一批 `id` 引用，不复制步骤文本。
改期望只改这一份，避免两端各自维护一份会漂移的清单。

## 明确不在 v2 本版本内的能力

- 固定刷新周期或传输量阈值：变化事件只承诺「有变化就有一条失效通知」，不承诺时延或
  单次读取大小之外的性能数字。
- 断线期间的重连代理：agent 不保存会话状态，重连后提交 id 之外的会话身份全部作废。
- 普通 Git RPC 没有程序或命令字段：本协议只在显式终端会话里提供 PTY 输入，不提供任意 shell。

## 已知证据缺口

这些行为已经实现，但目前的自动化证据只覆盖一半，交付时不要按「已端到端验证」讲：

- `documentRemoteImage` 的真实抓取：回归只覆盖 URL 校验与拒绝路径（`file://` 等返回
  `document_url`），成功下载一张外链图片需要在有出网环境的真实 agent 上手工验证，仓库里
  没有这条端到端证据（也不引入网络夹具，避免 CI 依赖外网）。
- `tests/fixtures/remote-parity/scenarios.json` 只有远端侧的执行器
  （`shared_parity_scenarios_drive_the_remote_agent` 用 `include_str!` 驱动）。桌面侧没有按
  `id` 回放同一份场景的代码，靠的是「同一批共享源文件被桌面单元测试覆盖」，因此这些场景
  不是「两端各跑一遍」的契约。

