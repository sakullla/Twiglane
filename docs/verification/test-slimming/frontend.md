# 其余前端测试精简记录

基线 `a399ec9`，日期 2026-12-27。范围是执行计划 T2 列出的 115 个文件。

| | 文件 | 用例（Vitest 报告） |
| --- | --- | --- |
| 精简前 | 115 | 1961 |
| 精简后 | 49 | 91 |

精简后 91 项全部通过，没有跳过。用例上限为 91 项。

## 合并方式

- 同一流程的原用例成为一个用例里的步骤，断言原样保留。共并入 444 个原用例定义，约 2590 处断言。
- `tests/helpers/steps.ts` 是本次新增的共用辅助。步骤之间依次执行 `afterEach`、卸载组件和 `beforeEach`，与真实用例之间的隔离相同。任何一步失败，整项用例失败，报告带步骤名并保留断言差异与堆栈。
- 每步上限仍是 5 秒。每个多步用例单独声明“步骤数 × 5 秒”的上限，没有修改全局超时。实测最慢的一项约 3.4 秒。
- 表格输入写在一个用例内，步骤名带输入值。

相对原断言只有以下加强，没有放宽：

- 迟到响应的否定断言前多等一轮事件循环，涉及 merge-flow、tag-manager、review-queue、staged-review、change-request、change-request-preview、markdown-preview、task-review。原来只等微任务，“旧响应不覆盖新选择”在实现被改坏后仍会通过。
- 任务审阅新增一步，核对同一来源刷新时范围失效也会撤下旧结果。
- “回执仍未知时保持待确认并禁用写入”增加提交通道的断言。原用例只检查暂存，提交通道的保护被去掉也不会失败。

## 保留用例

编号与任务清单一致。R6、R7、R10 至 R12、B10 是必须保留的提示回归，单独成项。M11 保留冲突文件被筛选隐藏时的提示。B20 含 `a399ec9` 新增的批量删除标签回归。

| 编号 | 用例 | 来源 |
| --- | --- | --- |
| M1 | 合并成功：用最新代次开始，无冲突一次完成，已包含来源时说明 | resolve（3） |
| M2 | 合并预检：状态不变不重检，过期有限重试，分支前进重检 | resolve（5） |
| M3 | 变基与拣选：先确认，可继续或中止，非当前分支不可用 | resolve（5） |
| M4 | 还原与中止：先确认，后续目标只能中止，列出影响路径 | resolve（4） |
| M5 | 从冲突到完成：未解决不能完成，明确标记才写入 | resolve（4） |
| M6 | 跨文件冲突：前后跳转、跳过已完成文件，草稿仍在 | resolve（5） |
| M7 | 放弃与撤销：只处理所选，在途不能取消，说明原因与影响 | resolve（4） |
| M8 | 修订最近提交：预填、成功、失败保留草稿、不可用原因、切仓作废 | resolve（5） |
| M9 | 冲突写入边界：旧请求、旧确认与变化的内容都不会写入 | merge-flow（7） |
| M10 | 合并方式与完成页：推送、--no-ff、Squash 收尾 | merge-flow（3） |
| M11 | 合并风险提示：筛选藏起冲突、无共同祖先、预检失败与收起后的说明 | merge-review（5） |
| M12 | 冲突解析表：切分、逐字节还原、只替换对应块、换行与残缺标记 | conflict（6） |
| M13 | 逐处处理冲突：全选后才能标记，撤销、重置与草稿恢复 | conflict（6） |
| M14 | 整文件编辑保持行尾：CRLF、孤立 CR、LF 与混合 | conflict（7） |
| M15 | 交互式变基：计划校验、已推送追加确认、停在冲突与过期重读 | interactive-rebase（7） |
| M16 | 快捷撤销与改写：成功、阻断与已推送强阻断 | quick-undo-rewrite（7） |
| M17 | 重置：三种模式、--hard 二次确认、阻断与过期重读 | git-workflows-core（5） |
| M18 | 应用补丁：先预检，损坏阻断，过期重新预检 | git-workflows-core（3） |
| B1 | 新建分支：校验名称、新建并切换、新工作区 | branch-actions（5） |
| B2 | 删除分支：未合入再确认，远程删除可取消并如实说明失败 | branch-actions（6） |
| B3 | 删除工作区：有改动再确认，主工作区不可删，分支不被强删 | branch-actions（5） |
| B4 | 写锁期间的首次读取：解锁后读一次，过期重读一次 | branch-dialog（4） |
| B5 | 工作区维护：prune 先预览，锁定保护 | branch-dialog（3） |
| B6 | 批量清理分支：排除受保护分支，不强删，可取消剩余与单项重试 | branch-cleanup-ui（3）、branch-cleanup（2） |
| B7 | 储藏并切换：成功、冲突保留储藏、取消或过期不写、阻断状态 | branch-stash-switch（4） |
| B8 | 后台自动获取：默认关闭、按间隔、让行写入、失败标记与切仓 | auto-fetch（7） |
| B9 | 远程管理：重命名、推送地址、删除确认 | auto-fetch（3） |
| B10 | 清理未跟踪文件：只删勾选项，筛选外的勾选项有提示 | clean-untracked（1） |
| B11 | 清理未跟踪文件的失败路径：命中草稿时拦截，预览失败与过期代次 | clean-untracked（2），T4 另补“勾选的文件本身有未保存草稿” |
| B12 | 恢复最近放弃：整次、单文件、逐个选择，旧清单与旧选择不生效 | discard-backups（6） |
| B13 | 放弃确认：列出不备份文件，清单变化再确认，不虚假承诺恢复 | discard-backups（4） |
| B14 | 储藏单文件恢复：旧范围只读，过期不自动写，覆盖警示 | stash-file-restore-ui（4） |
| B15 | 储藏恢复并删除：冲突保留记录，读取失败不冒充为空 | ui-polish（2） |
| B16 | 操作记录重置：再次确认，脏工作区阻断，HEAD 变化作废预览 | reflog（3） |
| B17 | 通用确认框：默认焦点在取消，在途锁定，只发一次，切仓作废 | confirm-dialog（6） |
| B18 | 标签名校验与版本建议表 | tags（9） |
| B19 | 标签增删：创建并推送、失败保留表单、确认后才删、在途锁定 | tag-manager（5） |
| B20 | 批量标签：部分失败、登录后继续、取消，版本推进后逐项核对 | tag-manager（8） |
| B21 | 远程标签：批量删除、仅远程、拉取冲突不覆盖、清理勾选项 | tag-manager（4） |
| B22 | 移动标签：强推二次确认与 lease，外部已改被拒，只推所选远程 | tag-manager（4） |
| B23 | 标签迟到响应：切仓、切远程、旧代次与旧确认都不生效 | tag-manager（4） |
| B24 | 文件批量操作：列出影响，中途失败，代次推进与有限重试 | context-menu（7） |
| R1 | 接收审查链接：冷启动、只处理一次、不写 Git | cliora-integration（3） |
| R2 | 拒绝审查链接：打开失败、路径失效、旧失败与无效链接 | cliora-integration（4） |
| R3 | 接收竞态：预览取消、accepted 迟到、恢复与重载 | cliora-integration（5） |
| R4 | 多个审查来源：关闭、不自动选择、各自保留基线 | cliora-integration（4） |
| R5 | 远端审查来源：确认安装后接收，主机变更拒绝，用原身份重试 | cliora-integration（3） |
| R6 | 完成栏已写明时不弹提示，未写明的仍提示 | cliora-integration（1） |
| R7 | 离开审查后，未知用警告、失败用错误提示 | cliora-integration（1） |
| R8 | 准备送回：不声称已发送，代次前进后失效，失败可重试 | cliora-integration（4） |
| R9 | 关闭来源：未送回意见与草稿先确认，准备后新增仍拦截 | review-sources-close（5）、review-workbench-state（1，T4 补回） |
| R10 | 失败只在完成栏说一次，不在眼前的另一项失败仍弹出 | review-sources-close（1） |
| R11 | 离开审查后送审失败仍提示 | review-sources-close（1） |
| R12 | 工作区结果未知不报成功，离开后用警告 | review-sources-close（1） |
| R13 | 意见草稿关卡：二次放弃、上限、失效分区、切来源与送回 | review-inline-comments（8） |
| R14 | 意见批次：只改当前批次、上限、非法路径、范围与代次变化 | review-comments（6） |
| R15 | 审阅进度：变化后取消已看，按工作树与起点隔离 | review-progress（7） |
| R16 | 已看推进：折叠前进，确认失败停留，不覆盖新位置 | review-queue（4） |
| R17 | 审查完成栏状态表 | review-completion（12） |
| R18 | 暂存区审阅：快照分页、基线失效、断线与迟到响应 | staged-review（8） |
| R19 | 创建 PR：来源核对、令牌、失败保留输入、结果未知与迟到响应 | change-request（8） |
| R20 | PR 预览与草稿：换目标失效、按范围隔离、含凭据时清除 | change-request-preview（6） |
| R21 | 审查页异常：无起点、读取失败、范围与来源失效 | review-workbench（5） |
| D1 | 远端命令白名单与特性清单和 Rust 协议对齐 | remote-worktree-ui（1）、remote-new-features（1） |
| D2 | 本地与远端命令参数 | remote-new-features（2） |
| D3 | 远端提交与推送：被拒、结果未知、丢失回执 | remote-worktree-ui（6） |
| D4 | 远端明确失败与结果未知 | remote-worktree-ui（3）、remote-new-features（1） |
| D5 | 远端后台获取与写入让行 | remote-worktree-ui（5） |
| D6 | 本地后台获取与写入让行 | remote-worktree-ui（6） |
| D7 | 远端会话隔离：旧响应、两台主机、断线只读与只核对不重发 | remote-worktree-ui（6） |
| D8 | 远端打开与克隆：凭据留在桌面，精确取消，保留回执与详情 | remote-worktree-ui（5） |
| D9 | 远端不可逆操作：强推 lease、放弃、删除工作区、批量部分失败 | remote-worktree-ui（5） |
| D10 | 自动重连：次数上限、最终错误码、计数沿用与切仓取消 | remote-reconnect（4） |
| D11 | 重连核对：核对前禁写，未知、未执行、部分完成与再次断开 | remote-reconnect（8） |
| D12 | SSH 前端契约：命令参数、无秘密字段与同步回执 | remote-host-sync（4）、remote-ssh-native（2） |
| D13 | SSH 设置：失败保留草稿，密码单独处理，删除确认与迟到结果 | remote-ssh-settings（6） |
| D14 | 远端桥接：预览后才写，无凭据差异不可暂存，提交未登记不算完成 | branches（6） |
| D15 | 提交与同步：推送失败只重推，提交失败保留草稿，确认层阻止切仓 | sync（3） |
| D16 | 强制推送：预览后确认，HEAD、跟踪引用或工作区变化都拦截 | sync-force-push（5） |
| D17 | 就地登录：只重试一次，被拒保留窗口，取消不重试，沿用 lease | sync-auth（6） |
| D18 | 暂存队列：快速勾选、先后顺序与自动分片 | stage-queue（3） |
| D19 | 暂存队列失败：单项回滚、过期重试、切仓作废与分片部分失败 | stage-queue（7） |
| E1 | 终端事件：按会话与序号接收，加载期间补齐，旧回执不进新会话 | terminal（6） |
| E2 | 终端路径插入：按终端加引号，插入但不回车 | terminal（5） |
| E3 | 关闭终端：失败保留，切仓保留会话，多窗格与关窗先确认 | terminal（6） |
| E4 | URL 与文档路径的安全边界表 | markdown（3）、document-session（1）、autolinks（1） |
| E5 | Markdown 阅读：HTML 不执行，远程图不自动加载，迟到结果作废 | markdown-preview（5） |
| E6 | 提交草稿与错误：旧结果作废，路径不串仓 | workspace（4） |
| E7 | Git 配置：按序保存、校验、离开确认与写锁 | git-config-settings（8） |
| E8 | 读取队列：取消、乱序、失败释放与订阅清理 | read-lifecycle（7） |
| E9 | 任务审阅：迟到的列表与失效的范围都不生效 | task-review（4） |

相对清单增加的步骤：E9 任务审阅范围失效；B20 的单项重试写锁；D3 的部分推送；E1 的写入结果不明；R20 的凭据与来源隔离。

## 逐文件去向

“并入”括号内是原用例定义数，按源码中的 `it` 计。

### 保留的文件

| 文件 | 原数 | 现数 | 并入 | 其余用例的删除原因 |
| --- | --- | --- | --- | --- |
| auto-fetch | 13 | 2 | B8（7）、B9（3） | 按钮标记、菜单挂载位置与获取全部的入口 |
| branch-actions | 50 | 3 | B1（5）、B2（6）、B3（5） | 菜单条目、徽章、分组、路径输入与焦点归还 |
| branch-cleanup-ui | 7 | 1 | B6（3） | 徽标、筛选与降级提示 |
| branch-dialog | 66 | 2 | B4（4）、B5（3） | 分组、虚拟列表、徽章、焦点、上游选择器与标签入口 |
| branch-stash-switch | 8 | 1 | B7（4） | 旧组件提示、文案与另一入口的同一流程 |
| branches | 21 | 1 | D14（6） | 各远端命令的逐项转发 |
| change-request-preview | 16 | 1 | R20（6） | 折叠与长路径展示，切换文件的迟到响应由 R18 与 D7 覆盖同类风险 |
| change-request | 21 | 1 | R19（8） | 入口显隐、远程选择与准备阶段提示 |
| clean-untracked | 4 | 2 | B10（1）、B11（2） | 旧组件提示 |
| cliora-integration | 43 | 8 | R1（3）、R2（4）、R3（5）、R4（4）、R5（3）、R6（1）、R7（1）、R8（4） | 提示文案、菜单展示、最近记录与证据门禁脚本 |
| confirm-dialog | 10 | 1 | B17（6） | 长清单渲染、按钮钩子与取消的展示 |
| conflict | 78 | 3 | M12（6）、M13（6）、M14（7） | 三栏滚动联动、来源标记、键盘提示与菜单焦点 |
| context-menu | 46 | 1 | B24（7） | 菜单定位、排版、焦点、复制与打开方式 |
| discard-backups | 19 | 2 | B12（6）、B13（4） | 列表展示、空状态、焦点与样式契约 |
| git-config-settings | 15 | 1 | E7（8） | 分组展示、全部配置视图与旧组件提示 |
| git-workflows-core | 23 | 2 | M17（5）、M18（3） | 行历史、外部工具、补丁导出、储藏范围与文案 |
| interactive-rebase | 9 | 1 | M15（7） | 行内快捷键与按钮显隐 |
| markdown-preview | 18 | 1 | E5（5） | 定位、复制、分批挂载与展示 |
| markdown | 25 | 1 | E4（3） | 解析结构、样式与后台线程的其余状态 |
| merge-flow | 22 | 2 | M9（7）、M10（3） | 步骤条、右键菜单条目与打开方式的展示 |
| merge-review | 30 | 1 | M11（5） | 审阅列表、复制、远程菜单与摘要条的展示 |
| quick-undo-rewrite | 7 | 1 | M16（7） | 全部合并，没有删除 |
| read-lifecycle | 12 | 1 | E8（7） | 与保留步骤重复的队列组合 |
| reflog | 8 | 1 | B16（3） | 列表切换与菜单入口 |
| remote-host-sync | 12 | 1 | D12（4） | 契约文档的源码检查与文案 |
| remote-new-features | 7 | 1 | D1（1）、D2（2）、D4（1） | 差异偏好、命令注册与旧组件能力查询 |
| remote-reconnect | 31 | 2 | D10（4）、D11（8） | 状态栏展示、打开进度与文案 |
| remote-ssh-settings | 14 | 1 | D13（6） | 连接测试、组件安装提示与启停 |
| remote-worktree-ui | 97 | 8 | D1（1）、D3（6）、D4（3）、D5（5）、D6（6）、D7（6）、D8（5）、D9（5） | 各远端功能的逐项转发、持久化与最近列表 |
| resolve | 67 | 8 | M1（3）、M2（5）、M3（5）、M4（4）、M5（4）、M6（5）、M7（4）、M8（5） | 文案、标题、窗口归一与设置窗口的展示，以及已被 M1 至 M8 覆盖的重复路径 |
| review-comments | 19 | 1 | R14（6） | 预览文字、签名与草稿槽的细节 |
| review-completion | 34 | 1 | R17（12） | 常驻文案优先级与本地审阅展示 |
| review-inline-comments | 26 | 1 | R13（8） | 编辑器位置、抽屉展示，以及与草稿关卡相同的其他入口 |
| review-progress | 14 | 1 | R15（7） | 计数与旧记录兼容 |
| review-queue | 21 | 1 | R16（4） | 目录展示、虚拟列表、键盘与命令可用性 |
| review-sources-close | 10 | 4 | R9（5）、R10（1）、R11（1）、R12（1） | 来源菜单文字与无内容时的轻量关闭 |
| review-workbench | 28 | 1 | R21（5） | 布局、抽屉、焦点分层与差异布局偏好 |
| stage-queue | 15 | 2 | D18（3）、D19（7） | 等待接口、去重与禁用态延迟 |
| staged-review | 17 | 1 | R18（8） | 筛选、折叠、提示与样式 |
| stash-file-restore-ui | 10 | 1 | B14（4） | 阅读位置、旧组件提示与补丁导出 |
| sync-auth | 9 | 1 | D17（6） | 目标解析、权限不足与 SSH 失败的说明 |
| sync-force-push | 11 | 1 | D16（5） | 入口显隐与待推送列表 |
| sync | 7 | 1 | D15（3） | 搜索、刷新提示与暂存范围展示 |
| tag-manager | 109 | 5 | B19（5）、B20（8）、B21（4）、B22（4）、B23（4） | 排序、详情区、快捷键、签名、日志、分页与检出入口 |
| tags | 63 | 1 | B18（9） | 排序、系列识别、签名显示与日志辅助函数 |
| task-review | 33 | 1 | E9（4） | 目录、分页、意见卡片与右键菜单的展示 |
| terminal | 58 | 3 | E1（6）、E2（5）、E3（6） | 标签页、拆分、WebGL、尺寸、查找、菜单与高度 |
| ui-polish | 23 | 1 | B15（2） | 图标、菜单、标题栏、状态栏与空状态的展示 |
| workspace | 25 | 1 | E6（4） | 路径显示、标尺、品牌与刷新提示 |

### 并入其他文件后删除

| 文件 | 原数 | 并入 | 其余用例的删除原因 |
| --- | --- | --- | --- |
| autolinks | 10 | E4（1） | 外链渲染、预设与高亮 |
| branch-cleanup | 6 | B6（2） | 筛选、串行与取消，由界面用例走同一执行器覆盖 |
| document-session | 13 | E4（1） | 阅读位置与缓存 |
| remote-ssh-native | 13 | D12（2） | 对 Rust 源码与登记清单的字符串检查 |

### 整文件删除

清单列出 63 个，其中 task-review 因 E9 保留，实际整文件删除 62 个。核对方式：逐个列出用例，用脚本从断言正文提取“被断言的调用”和错误码，与保留用例比较，再阅读差异集中的部分。没有逐行通读每个文件。

| 文件 | 原数 | 原因 |
| --- | --- | --- |
| abbrev | 3 | 展示、样式或源码字符串，只锁定缩写长度 |
| binary-preview | 19 | 阅读与渲染的展示 |
| binary-size | 5 | 展示、样式或源码字符串 |
| bisect | 7 | 便利功能或缓存，不涉及不可逆操作，流程由 Rust 测试覆盖 |
| blame-pane | 7 | 阅读与渲染的展示 |
| blame | 10 | 阅读与渲染的展示 |
| branch-switcher-sync | 10 | 便利功能或缓存，不涉及不可逆操作 |
| change-request-draft | 6 | 便利功能或缓存，不涉及不可逆操作，创建流程由 R19 覆盖 |
| change-request-settings | 7 | 主要风险已由保留用例覆盖（R19，命令登记由 Rust 测试覆盖） |
| classic-ux-polish | 10 | 展示、样式或源码字符串 |
| cliora-link-errors | 5 | 主要风险已由保留用例覆盖（R2） |
| cliora-sources | 8 | 主要风险已由保留用例覆盖（R3、R4） |
| clone-task | 3 | 便利功能或缓存，不涉及不可逆操作 |
| code-prefs | 13 | 阅读与渲染的展示 |
| compare-modal | 11 | 便利功能或缓存，不涉及不可逆操作 |
| component-source | 10 | 展示、样式或源码字符串 |
| context-submenu | 13 | 展示、样式或源码字符串 |
| delivery | 5 | 交付与测量脚本自身的测试 |
| document-reader | 22 | 阅读与渲染的展示，危险路径由 E4、E5 覆盖 |
| editor-text | 21 | 阅读与渲染的展示 |
| external-tools-ui | 11 | 便利功能或缓存，不涉及不可逆操作 |
| find-seed | 11 | 展示、样式或源码字符串 |
| glossary | 5 | 展示、样式或源码字符串 |
| http-auth-form | 1 | 展示、样式或源码字符串，登录流程由 D17 覆盖 |
| identity | 20 | 便利功能或缓存，不涉及不可逆操作 |
| ignore-rules | 9 | 便利功能或缓存，不涉及不可逆操作 |
| image-diff | 8 | 阅读与渲染的展示 |
| input-modality | 3 | 展示、样式或源码字符串 |
| measure | 9 | 交付与测量脚本自身的测试 |
| memory-hygiene | 10 | 便利功能或缓存，不涉及不可逆操作 |
| modal | 21 | 展示、样式或源码字符串，写入锁定与焦点由 B17 覆盖 |
| navigation | 2 | 便利功能或缓存，不涉及不可逆操作 |
| overview-inspector | 7 | 便利功能或缓存，不涉及不可逆操作 |
| overview-navigation | 4 | 便利功能或缓存，不涉及不可逆操作 |
| overview-reader | 7 | 便利功能或缓存，不涉及不可逆操作 |
| palette-match | 8 | 展示、样式或源码字符串 |
| pane-resizer | 9 | 展示、样式或源码字符串 |
| popover-position | 9 | 展示、样式或源码字符串 |
| quiet-activity | 4 | 展示、样式或源码字符串 |
| remote-browse | 18 | 便利功能或缓存，不涉及不可逆操作 |
| remote-diff-inflight | 8 | 便利功能或缓存，不涉及不可逆操作 |
| review-diff | 24 | 阅读与渲染的展示 |
| review-workbench-state | 9 | 主要风险已由保留用例覆盖（R8、R9、R13）。准备送回期间新增或改过意见的竞态由 T4 补回为 R9 的步骤 |
| select-scope | 5 | 展示、样式或源码字符串 |
| settings-layout | 14 | 展示、样式或源码字符串 |
| settings-shortcuts | 5 | 便利功能或缓存，不涉及不可逆操作 |
| shortcut-bindings | 11 | 便利功能或缓存，不涉及不可逆操作 |
| shortcuts-and-branches | 11 | 便利功能或缓存，不涉及不可逆操作 |
| submodule | 10 | 便利功能或缓存，不涉及不可逆操作 |
| switcher-menus | 9 | 展示、样式或源码字符串 |
| syntax-memory | 10 | 阅读与渲染的展示 |
| syntax | 11 | 阅读与渲染的展示 |
| tag-batch | 8 | 主要风险已由保留用例覆盖（B20、B21 走同一执行器） |
| tag-changelog | 8 | 便利功能或缓存，不涉及不可逆操作 |
| task-panels | 3 | 便利功能或缓存，不涉及不可逆操作 |
| toasts | 13 | 展示、样式或源码字符串，失败提示由 R6、R7、R10 至 R12 覆盖 |
| tokens | 12 | 展示、样式或源码字符串 |
| tooltip-kbd | 10 | 展示、样式或源码字符串 |
| virtual-list | 11 | 阅读与渲染的展示 |
| workflow-ux-panels | 18 | 主要风险已由保留用例覆盖（E7、R14、R21） |
| worktree-path | 4 | 便利功能或缓存，不涉及不可逆操作，新工作区由 B1 覆盖 |
| worktree | 3 | 阅读与渲染的展示 |

## 不再自动验证的行为

以下指前端侧。注明 Rust 的部分取决于 T3 的保留结果。

- **界面展示**　主题对比度、焦点环、减少动效、术语、不可用原因、提示浮层、菜单定位、分隔条、虚拟列表、命令搜索。
- **阅读**　图片对比、逐行追溯、语法高亮、差异导航与查找、文档阅读器、缓存与内存上限。
- **快捷键与设置**　改绑冲突与保存失败回滚、设置分区、外部工具、身份档案（含残留签名设置的提示）。
- **忽略规则**　保存冲突、取消跟踪、未保存修改的关闭确认。
- **引用与标签**　引用对比、上游修改、快进更新非当前分支、标签检出、编辑附注、签名、系列、分页与变更日志导出。
- **任务与总览**　克隆任务的取消与迟到进度、多仓总览的读取与详情竞态、活动日志的清空与迟到响应。
- **审查**　来源数量上限；关闭来源后迟到的原生快照；本地独立审阅的 Markdown 导出。
- **远端**　目录浏览、差异在途共享、连接测试与取消、子模块、逐行追溯、操作记录与交互式变基的转发，多分支推送关联的后续步骤。
- **由 Rust 测试兜底**　二分、askpass、命令登记与权限、产物选择、SSH 命令行为。

## 改坏实现的验证

在仓库外的临时副本逐处改坏一处实现，运行对应文件，再恢复并重跑。35 处均被保留用例发现，恢复后全部通过，副本的 `src` 与仓库一致。

| 类别 | 改坏的内容 | 位置 | 失败的用例 | 恢复后 |
| --- | --- | --- | --- | --- |
| 合并 | 残留冲突标记也按工作区内容写入 | `src/lib/components/MergePanel.svelte:1134` | merge-flow：冲突写入边界：旧请求、旧确认与变化的内容都不会写入，步骤“按工作区内容标记：仍有冲突标记时不写入并说明原因；没有标记时按文本写入” | 2/2 |
| 冲突 | 旧代次的覆盖确认仍然写入 | `src/lib/components/MergePanel.svelte:1050` | merge-flow：冲突写入边界：旧请求、旧确认与变化的内容都不会写入，步骤“整份覆盖需要确认，Esc 回到更多。旧确认不能写入刷新后的仓库” | 2/2 |
| 合并 | 有未解决冲突也能完成 | `src/lib/resolve.ts:79` | resolve：变基与拣选：先确认，可继续或中止，非当前分支不可用，步骤“进行中的变基和拣选可以继续或中止，没有跳过”<br>resolve：还原与中止：先确认，后续目标只能中止，列出影响路径，步骤“还原冲突显示继续/中止还原，不出现完成合并或跳过”<br>resolve：从冲突到完成：未解决不能完成，明确标记才写入，步骤“未解决冲突时不能完成合并” | 8/8 |
| 合并提示 | 筛选藏起冲突文件时不提示 | `src/lib/components/MergeReview.svelte:90` | merge-review：合并风险提示：筛选藏起冲突、无共同祖先、预检失败与收起后的说明，步骤“预计冲突的文件不在已列出的文件里时也补进列表；筛选藏起冲突文件时直接提示” | 1/1 |
| 变基 | 已推送的提交不再追加确认 | `src/lib/components/InteractiveRebaseModal.svelte:344` | interactive-rebase：交互式变基：计划校验、已推送追加确认、停在冲突与过期重读，步骤“已推送时追加确认并提示之后需要安全强推，确认后才允许改写” | 1/1 |
| 重置 | 脏工作区 --hard 不再二次确认 | `src/lib/components/ResetModal.svelte:143` | git-workflows-core：重置：三种模式、--hard 二次确认、阻断与过期重读，步骤“脏工作区选择 --hard 强制二次强确认并要求显式勾选；取消不写入，勾选确认才执行” | 2/2 |
| 清理 | 命中未保存草稿时不拦截 | `src/lib/components/CleanModal.svelte:7` | clean-untracked：清理未跟踪文件的失败路径：命中草稿时拦截，预览失败与过期代次，步骤“命中未保存编辑器草稿（含目录下后代）时拦截删除；取消勾选后恢复可删除” | 2/2 |
| 清理 | 不提示筛选外仍会删除的数量 | `src/lib/components/CleanModal.svelte:95` | clean-untracked：打开即 dry-run 预览，切换目录/忽略开关实时重读，排除保留项后仅清理已勾选路径<br>clean-untracked：清理未跟踪文件的失败路径：命中草稿时拦截，预览失败与过期代次，步骤“预览失败不冒充为空、提供重试；过期代次拒绝删除并重新预览；取消不删除” | 2/2 |
| 储藏 | 切换后带回冲突时收起说明 | `src/lib/components/BranchSwitcher.svelte:342` | branch-stash-switch：储藏并切换：成功、冲突保留储藏、取消或过期不写、阻断状态，步骤“未跟踪文件冲突默认勾选包含未跟踪，apply 带回冲突时保留储藏并提供打开冲突解决入口” | 1/1 |
| 分支删除 | 首次删除就带强制参数 | `src/lib/components/BranchDialog.svelte:1568` | branch-actions：删除分支：未合入再确认，远程删除可取消并如实说明失败，步骤“icon 删除未合入分支：焦点落在取消，再次确认才带 force”<br>branch-actions：删除工作区：有改动再确认，主工作区不可删，分支不被强删，步骤“有未提交改动时再确认一次才强制删除；勾选后顺手删除分支” | 3/3 |
| 分支删除 | 其他失败也升级为强删 | `src/lib/components/BranchDialog.svelte:2105` | branch-actions：删除分支：未合入再确认，远程删除可取消并如实说明失败，步骤“其它失败不升级强删：收起确认、焦点回到触发按钮” | 3/3 |
| 标签删除 | 确认后目标已移动仍然删除 | `src/lib/components/TagManager.svelte:1273` | tag-manager：批量标签：部分失败、登录后继续、取消，版本推进后逐项核对，步骤“批量删除中文件监听推进仓库版本：重新核对后继续；目标已变的标签不删，只让它失败” | 5/5 |
| 标签删除 | 版本变化后不再重试 | `src/lib/components/TagManager.svelte:1281` | tag-manager：批量标签：部分失败、登录后继续、取消，版本推进后逐项核对，步骤“批量删除中文件监听推进仓库版本：重新核对后继续；目标已变的标签不删，只让它失败” | 5/5 |
| 标签删除 | 宿主先收到新版本时不重新核对 | `src/lib/components/TagManager.svelte:1266` | tag-manager：批量标签：部分失败、登录后继续、取消，版本推进后逐项核对，步骤“批量删除中宿主先收到版本变化时同样继续；版本一直变化则有限次重试后停止” | 5/5 |
| 标签删除 | 持续变化时提前停止重试 | `src/lib/components/TagManager.svelte:1282` | tag-manager：批量标签：部分失败、登录后继续、取消，版本推进后逐项核对，步骤“批量删除中宿主先收到版本变化时同样继续；版本一直变化则有限次重试后停止” | 5/5 |
| 凭据 | 含凭据的草稿仍保存 | `src/lib/change-request-session.ts:30` | change-request-preview：PR 预览与草稿：换目标失效、按范围隔离、含凭据时清除，步骤“标题或正文含认证信息时清除同一范围的旧草稿（ssh://name:example@host/project）” | 1/1 |
| 凭据 | 带账号密码的网址当作普通外链 | `src/lib/markdown/links.ts:11` | markdown：URL 与文档路径的安全边界表，步骤“阻止 "https://user:secret@example.com/x"” | 1/1 |
| 强制推送 | 用本地 HEAD 作为 lease 期望值 | `src/lib/components/ForcePushDialog.svelte:103` | sync-force-push：强制推送：预览后确认，HEAD、跟踪引用或工作区变化都拦截，步骤“先只读预览两份清单，确认后才用预览的期望值推送” | 1/1 |
| 远端结果未知 | 结果未知时清掉待核对记录 | `src/lib/api.ts:1214` | remote-worktree-ui：远端提交与推送：被拒、结果未知、丢失回执，步骤“reconciles the original uncertain push after reconnect without repeating either stage”<br>remote-worktree-ui：远端明确失败与结果未知，步骤“后台获取回「未知」时按操作 ID 查回执：确认未生效即清除待核对，后续写入照常”<br>remote-worktree-ui：远端会话隔离：旧响应、两台主机、断线只读与只核对不重发，步骤“回执仍未知时保持待确认并禁用写入” | 8/8 |
| 远端结果未知 | 有待核对写入时仍然发送（提交通道） | `src/lib/api.ts:1252` | remote-worktree-ui：远端会话隔离：旧响应、两台主机、断线只读与只核对不重发，步骤“回执仍未知时保持待确认并禁用写入” | 12/12 |
| 远端结果未知 | 断开前落定的结果不再交出 | `src/lib/api.ts:1695` | remote-reconnect：重连核对：核对前禁写，未知、未执行、部分完成与再次断开，步骤“回执落定为 completed 后刷新又断开：下一次重连成功仍报告该结果，交出后清除” | 2/2 |
| 远端命令清单 | 前端少登记一个写入操作 | `src/lib/remote-worktree.ts:243` | remote-worktree-ui：远端命令白名单与特性清单和 Rust 协议对齐，步骤“白名单与 Rust 侧的 BRIDGE_READ_OPS / BRIDGE_WRITE_OPS 逐项一致” | 8/8 |
| 过期响应 | 切仓后仍应用旧标签响应 | `src/lib/components/TagManager.svelte:942` | tag-manager：标签迟到响应：切仓、切远程、旧代次与旧确认都不生效，步骤“晚到的旧代次失败不覆盖新标签，已卸载的成功也不交回快照” | 5/5 |
| 过期响应 | 任务审阅采用迟到的范围 | `src/lib/components/review/ReviewWorkbench.svelte:1329` | task-review：任务审阅：迟到的列表与失效的范围都不生效，步骤“旧响应不覆盖新选择” | 2/2 |
| 过期响应 | 暂存队列切仓后仍应用快照 | `src/lib/stage-queue.svelte.ts:353` | stage-queue：暂存队列失败：单项回滚、过期重试、切仓作废与分片部分失败，步骤“执行前归属已变化的请求直接作废，不发出写入” | 2/2 |
| 失败提示 | 返回失败时总当作完成栏已显示 | `src/lib/review-actions.svelte.ts:66` | cliora-integration：远程返回时已离开审查视图：成功但工作区未知用警告提示，失败用错误提示<br>review-sources-close：送审或返回失败：完成栏可见时原因只在完成栏出现一处，不再弹出<br>review-sources-close：送审失败时已离开审查视图：完成栏不在眼前，仍弹出原因<br>review-sources-close：返回成功但工作区未知：完成栏写明原因与下一步，不弹成功提示；完成栏不在眼前时用警告提示 | 12/12 |
| 失败提示 | 完成栏已写明时仍重复弹出 | `src/lib/review-actions.svelte.ts:66` | cliora-integration：远程返回的结果已写在完成栏时不再弹出；完成栏没有的说明仍提示<br>review-sources-close：送审或返回失败：完成栏可见时原因只在完成栏出现一处，不再弹出<br>review-sources-close：返回成功但工作区未知：完成栏写明原因与下一步，不弹成功提示；完成栏不在眼前时用警告提示 | 12/12 |
| 远端结果未知 | 有待核对写入时仍然发送（桥接通道） | `src/lib/api.ts:4042` | branches：远端桥接：预览后才写，无凭据差异不可暂存，提交未登记不算完成，步骤“待确认写入期间第二次写入不再发送，重试只核对不重发”<br>remote-worktree-ui：远端会话隔离：旧响应、两台主机、断线只读与只核对不重发，步骤“回执仍未知时保持待确认并禁用写入” | 9/9 |
| 任务审阅 | 范围失效时当作普通读取失败 | `src/lib/components/review/ReviewWorkbench.svelte:1351` | task-review：任务审阅：迟到的列表与失效的范围都不生效，步骤“范围失效时撤下结果并给出重新读取，不提供重选起点” | 1/1 |
| 过期响应 | 切换文件后采用旧的审阅差异 | `src/lib/components/StagedReview.svelte:157` | staged-review：暂存区审阅：快照分页、基线失效、断线与迟到响应，步骤“旧文件的迟到响应不能替换正在核对的新文件，完整分页后可标记” | 1/1 |
| 过期响应 | PR 创建响应迟到后污染新上下文 | `src/lib/components/ChangeRequestModal.svelte:165` | change-request：创建 PR：来源核对、令牌、失败保留输入、结果未知与迟到响应，步骤“切仓后迟到的创建响应不污染新上下文” | 1/1 |
| 过期响应 | 草稿写入前不核对外部变化 | `src/lib/components/MergePanel.svelte:1022` | merge-flow：冲突写入边界：旧请求、旧确认与变化的内容都不会写入，步骤“提交草稿时检查后台变化。文件内容变了就不写，保留旧草稿的复制入口” | 2/2 |
| 凭据 | 凭据被拒后关闭登录窗 | `src/App.svelte:6529` | sync-auth：就地登录：只重试一次，被拒保留窗口，取消不重试，沿用 lease，步骤“凭据被拒绝时保留登录窗并说明原因，再次提交成功后关闭” | 1/1 |
| 放弃 | 放弃时跳过清单变化的再次确认 | `src/lib/components/RecoveryActions.svelte:323` | discard-backups：放弃确认：列出不备份文件，清单变化再确认，不虚假承诺恢复，步骤“重排勾选顺序导致超限文件改变时，重新核对并再次确认后才写入” | 2/2 |
| 任务审阅 | 范围失效后仍保留旧结果 | `src/lib/components/review/ReviewWorkbench.svelte:1347` | task-review：任务审阅：迟到的列表与失效的范围都不生效，步骤“同一来源刷新时范围失效，也要撤下旧结果” | 1/1 |

首轮有四处没有被发现，处理如下：

- 任务审阅采用迟到的范围、提交通道在待核对时仍发送：保留用例的断言偏弱，已按上文加强，重跑后失败。
- 范围失效后仍保留旧结果：原用例同时换了来源，旧结果已由另一处清掉。新增步骤“同一来源刷新时范围失效，也要撤下旧结果”后失败。
- PR 创建响应迟到：首轮改到了令牌保存的分支，不是创建流程，改为 `current()` 后失败。令牌保存与删除期间切仓的保护因此没有自动测试。

## 产品缺陷与遗留

- 没有发现产品缺陷，没有修改产品源码。
- 注释或文档里提到已删除测试的地方（`scripts/check-contrast.mjs`、`src/styles/tokens.css`、`src/styles/review.css`、`docs/integrations/remote-worktree.md`）已由 T4 更新。
- D1 仍直接读取 Rust 源码 `src-tauri/src/remote_worktree.rs` 与 `remote-agent/v2/src/server.rs`，拆包时需要更新路径。
- 共用辅助与夹具已由 T4 清理，见 [汇总](README.md)。

## 复现

```sh
npx vitest run --maxWorkers=3 <本范围保留的 49 个文件>
npm run check
```
