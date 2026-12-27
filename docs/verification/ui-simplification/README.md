# 全应用界面精简验证记录

2026-12-27，macOS，Chrome headless。截图与场景使用 `scripts/ui-preview` 的模拟数据，不代表真实 Git、桌面 WebView、真实 SSH、Windows 或 Linux。

## 生成改动前后截图

基线版本是 `c499885`。该提交还没有 `--pages`，所以在仓库外放一份基线源码，再用当前的截图脚本采集：

```bash
mkdir -p /tmp/twiglane-base
git archive c499885 | tar -x -C /tmp/twiglane-base
cp -R node_modules /tmp/twiglane-base/
cp scripts/run-ui-verification.mjs /tmp/twiglane-base/scripts/
cp scripts/ui-preview/{baseline-shots,page-shots}.mjs /tmp/twiglane-base/scripts/ui-preview/
(cd /tmp/twiglane-base && node scripts/run-ui-verification.mjs --pages --layout-report --out /tmp/twiglane-before)

node scripts/run-ui-verification.mjs --pages --out /tmp/twiglane-after
```

T1 时两次各 216 张，文件名相同，可逐张对照。收尾版本增加了总览详情、显示菜单、合并与审查失败等状态，共 284 张，基线里没有对应图的不作对照。每个输出目录都有 `index.html`、`manifest.json` 和 `report.json`。完整图集不提交，这里只留两张样图。
截图脚本的选择器已随入口调整，采集基线时改用 T1 完成时的脚本：把上面两行 `cp scripts/…` 换成从 `b769399` 取出的同名文件。

## T1 共享样式

- [分支弹窗前后对照](t1-branches-light-900.jpg)，左为改动前。次要按钮改为浅底无描边，计数为灰色数字，标题不带装饰图标。
- [旧总览工具栏](t1-overview-two-rows-dark-900.jpg)在 900×600 折成两行。新检查在深浅主题下都报出 `toolbar-rows .overview .tools 2 行，高 76px`，1280×840 不报。工具栏由 T2 修改，在此之前 `--pages` 会因这一项失败，采集时可加 `--layout-report`。
- 前后两套图集均无页面级横向溢出。除上述工具栏外，没有控件裁切或内部横向滚动。

## 改动前的测试基线

计划前的一次全量运行有 6 项失败，只记录了 `review-inline-comments` 并排视图用例的名称。T1 在 `c499885` 源码副本上复跑，均为 2 个 worker、默认 5 秒超时，未改断言：

| 运行 | 平均负载（约） | 结果 |
| --- | --- | --- |
| 第一次 | 70–150 | 3201 通过，21 失败 |
| 第二次 | 10–30 | 3222 通过，0 失败 |

第一次的 21 项如下，第二次全部通过。

- **环境缺文件，3 项**　副本漏了 `src-tauri/build.rs`，报 ENOENT，补上后通过。
  - `change-request-settings`：命令在 build.rs 与主窗口 capability 中登记
  - `remote-ssh-native`：命令在 build.rs 与主窗口 capability 中登记；原地重连与取消重连经独立命令，并在 build.rs 与主窗口 capability 中登记
- **负载超时，18 项**　8 项直接报 5 秒超时，其余 10 项是等待界面或回调时未在时限内就绪。
  - `app-integration-enhancements`：R1 命令面板打开 ResetModal
  - `app-shell`：R5 historyMenuMode；T7 架构开关持久化失败；CompareModal 入口；创建 MR / PR 的 prepare 失败；已有仓库时的状态测量；筛选结果跳到父提交；新建工作区入口；标题栏前进后退；同一路径的整文件命令（R6）
  - `app-single-repo-ux`：R2 默认保持旧架构；R3/R4/R5/R8 实验性模式；项目管理总览打开失败或取消；R2 Diff 算法；R4 储藏计数；R5 自动链接；R6 history.jumpHead
  - `app-ux-enhancements`：R1 暂存并切换带回冲突

没有发现可稳定复现的既有单元测试失败。`review-inline-comments` 在第二次运行中通过。

## 既有场景失败

`工作台：标题栏 windows 900 多标签下的同名检出和恢复`在基线源码上同样失败，不是样式改动引起的。
基线多次报 `.repo-tab-overview 无法直接操作`（x 69，按钮边缘被遮挡）。机器繁忙时会先停在“恢复多仓标签”等待超时。标签栏由 T2 处理。

## 收尾验证

2026-12-27，基于 `b15a1f2` 加收尾改动。机器同时在编译其他项目，平均负载约 40–140。

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型 | `npm run check` | 0 错误，0 警告 |
| 对比度 | `node scripts/check-contrast.mjs` | 2162 对通过 |
| 页面图集 | `node scripts/run-ui-verification.mjs --pages` | 283 张采到，1 张等待超时，单独补采后通过。284 张均无横向溢出、折行或关键操作裁切 |
| 标签场景 | `node scripts/run-ui-verification.mjs --workbench --skip-shots --only 标签` | 5/5 通过 |
| 精选图集与焦点巡检 | `node scripts/run-ui-verification.mjs --shots-only` | 54 张通过，每组 30 个焦点全部可见 |
| 工作台图集与焦点巡检 | `node scripts/run-ui-verification.mjs --workbench --shots-only` | 16 张通过，焦点全部可见 |
| 项目图集 | `node scripts/run-ui-verification.mjs --projects --shots-only` | 4 张通过 |
| 定向测试 | `npx vitest run --maxWorkers=2`，收尾改动涉及的 9 个文件 | 242 项通过 |

人工对照了总览、改动、历史、合并、审查、设置、标签、储藏、分支、起始页和项目管理的代表图，深浅主题与两种尺寸都有抽查，没有逐张看完 284 张。

收尾时修复的问题：

- **标签详情**：检出、新建、对比和验证签名收进「更多」，提交信息去掉底块。
- **SSH 审查返回**：完成栏已写明结果时不再重复弹出。完成栏不在眼前时仍提示。重复送回，以及新提交或合入未登记，只有提示里才有说明，因此总会提示。
- **总览详情截图**：脚本原来点在整行中间。状态读完后那里是分支名，点击会变成按分支筛选，所以时有时无。现在改点仓库名称。
- **精选图集脚本**：返回后工作区未知、候选仓库已选数量两处仍在等旧文案，已按现在的界面更新。首次加载预热改为所有图集共用。
- **Diff 算法用例**：时间主要花在整页按角色查找和两次打开设置。改为在对应区域内查找，只打开一次设置，并把设置窗口的首次加载移到计时之外。断言和 5 秒时限未变。同一负载下交替运行四次，中位数从约 8.6 秒降到约 4.1 秒。

## 入口迁移

除密度切换按 R5 删除外，其余入口都还在。菜单统一用 Tab 聚焦、Enter 或 ↓ 打开、方向键选择、Esc 关闭。

| 原位置 | 新位置 | 其他键盘路径 |
| --- | --- | --- |
| 总览工具栏的排序、分组、「待核对」和数量为 0 的筛选 | 「显示」菜单 | 命令面板「总览显示选项…」 |
| 总览「全部」筛选、「清除筛选」 | 再点当前筛选、「恢复默认显示」或搜索框清除按钮 | 搜索框内 Esc |
| 总览列表的远程核对时间 | 仓库详情 | 行上按 `i` |
| 总览行的打开、收藏 | 悬停、聚焦或当前行时出现，已收藏常显 | Enter 打开 |
| 总览底栏的批量获取、快进 | 勾选后出现 | `x` 或空格勾选 |
| 状态栏的专注 | 「更多工作区工具」、差异与文件的「更多」，专注时状态栏有「退出专注」 | `⌘/Ctrl+Shift+M`、Esc |
| 状态栏的隐藏侧栏（经典布局） | 「更多工作区工具」，隐藏后状态栏有「显示侧栏」 | `⌘/Ctrl+B` |
| 状态栏的复制当前路径、差异工具条的复制路径 | 文件右键菜单 | Shift+F10 |
| 状态栏的 SSH 重新连接 | 内容区上方的信息条 | Tab |
| 总览状态栏的快捷键一览 | 命令面板 | `⌘/Ctrl+/` 或 `?` |
| 标签上的终端运行图标 | 标签提示与终端面板 | `` ⌘/Ctrl+` `` |
| 提交范围、选项、最近说明、前缀、共同作者、关联修复、模板、修订 | 提交按钮旁「更多提交操作」 | 无 |
| 差异的布局、换行、选行、编辑、阅读文档 | 「更多差异工具」 | 命令面板 |
| 多文件差异的布局、换行、完整文件、展开与收起 | 「更多差异工具」 | 无 |
| 文件视图的目录、换行、追溯、查看改动、复制路径 | 「更多文件操作」 | 无 |
| 合并前的「冲突」页签与统计卡 | 结论句，以及排在最前的冲突文件 | 列表内 ↑↓ |
| 合并文件的上一个、下一个 | 差异工具栏 | 列表内 ↑↓ |
| 审查头部的详情 | 完成栏「详情」，没有完成栏时仍在头部 | Tab |
| 审查意见入口 | 有意见、失效意见或草稿时出现 | Tab |
| 标签详情的检出、新建、对比、验证签名 | 标签详情「更多」 | 标签行 Shift+F10 |
| 项目的刷新清单、重命名、发布、移除或取消关联 | 「更多项目操作」 | 项目行 Shift+F10 |
| 清理分支、清理失效工作区 | 「更多分支操作」 | 无 |
| 储藏的导出补丁、恢复并保留、新建分支、删除 | 记录行「更多」或「更多储藏操作」 | 无 |

鼠标与键盘的验证来自各任务的组件测试和浏览器场景，明细在对应提交的测试里。

常用操作的点击步骤与基线相同。打开最近仓库、暂存文件、获取、拉取、推送和切换视图的入口仍直接可见。提交仍是填写说明后点一次，切换分支仍是打开分支弹层后选择。修订、提交选项和差异布局等低频操作多一次打开菜单的点击。

## 未验证

- 截图和场景都用模拟数据，不能证明真实 Git、桌面 WebView、真实 SSH 或 Cliora 实机行为。
- 没有在 Windows 和 Linux 上运行。
- 本次没有改动 `src-tauri` 和 `remote-agent`，没有运行 cargo 或 Tauri 构建，Rust 由 CI 验证。
