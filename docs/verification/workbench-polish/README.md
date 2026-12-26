# Twiglane 多仓工作台与经典布局

2026-12-26 · [使用说明](../../../README.md) · [技术参考](../../reference.md) · [预览参数与自动检查](../../../scripts/ui-preview/README.md)

默认使用经典布局。在 **设置 → 外观 → 实验性功能** 开启「多仓工作台」。也可以按 `⌘/Ctrl+K` 输入「多仓工作台设置」跳到开关所在位置。命令本身不会改动偏好。

## 一次改动从哪里开始

[![浅色工作台，左起依次为 Git 对象、改动与提交、代码差异](../../screenshots/changes.png)](../../screenshots/changes.png)

分支和同步操作始终在仓库工具栏。宽度不足 1120 像素时，工作台默认收起 Git 对象栏。用 `⌘/Ctrl+B` 展开。改动和文件视图可用 `⌘/Ctrl+Shift+M` 专注阅读。按 `Esc` 逐层退出当前操作，恢复之前的布局。

| 从最近仓库进入，支持多词筛选 | 搜索设置并定位工作台开关 |
| --- | --- |
| [![起始页的打开、克隆和最近仓库](welcome.webp)](welcome.webp) | [![外观设置的实验性功能](settings.webp)](settings.webp) |
| **900 × 600 的工作台** | **经典布局** |
| [![窄窗保留提交与分支入口](compact.webp)](compact.webp) | [![深色经典布局查看差异](classic.webp)](classic.webp) |

## 同时处理多个仓库

- 拖动标签到边缘可以连续滚动。拖动期间按 `Esc` 取消。聚焦标签后也能用 `Shift+←/→` 调整顺序。用 `⌘/Ctrl+Shift+T` 恢复最近关闭的标签。
- 用 `⌘/Ctrl+0` 进入总览或返回当前仓库。搜索、排序和滚动位置随范围保留，切换范围会清除原勾选。筛选后可以单独核对隐藏的选择。
- 快进预览中的搜索只影响明细。取消勾选会改变执行范围和确认数量。写入结果未知时，先进入对应仓库核对，再回到总览确认并重新读取。

| 选中仓库，核对分支与工作区 | 两个可快进位置中只执行一个 |
| --- | --- |
| [![业务项目、仓库列表和当前仓库详情](overview.webp)](overview.webp) | [![窄窗按旧路径过滤改名文件并排除另一个仓库](batch.webp)](batch.webp) |

## 定位、阅读与写入

在改动列表和文件树用 `Page Up`、`Page Down` 按可见行数翻页。按住 `Shift` 扩展选择，`Home`、`End` 跳到首尾。全文搜索用 `F3`、`Shift+F3` 前后查找。提交历史按回车放大详情，按 `Esc` 恢复分栏。

| 历史图谱与提交详情 | 全文搜索定位到具体行 |
| --- | --- |
| [![所有分支的历史和当前提交](../../screenshots/history.png)](../../screenshots/history.png) | [![搜索命中和文件上下文](search.webp)](search.webp) |
| **合并前核对影响范围** | **逐处消解冲突** |
| [![合并前检查和改动文件](../../screenshots/merge.png)](../../screenshots/merge.png) | [![当前、来源与可编辑的结果](conflict.webp)](conflict.webp) |
| **从指定起点创建工作区** | **检索快捷键与自定义入口** |
| [![新建分支、已有分支和分离检出](worktree.webp)](worktree.webp) | [![紧凑尺寸的纵向快捷键一览](shortcuts.webp)](shortcuts.webp) |

[![经典布局下的 Cliora 任务净差异与行内审查意见草稿](../../screenshots/review.png)](../../screenshots/review.png)

## 复现图片

以上图片均来自 `npm run preview:ui` 启动的本机 Chrome 模拟仓库，按两倍像素密度采集，点击可查看原图。使用独立浏览器上下文，避免上一次保存的布局影响截图。时间、仓库路径、终端与同步数据是演示数据。原生 Git 验证另列。

| 界面 | 在 `http://127.0.0.1:1430/` 后追加的参数和操作 |
| --- | --- |
| 起始页、外观、快捷键 | `?recent=many&theme=light` 查看最近仓库。在浅色主题进入设置的「外观」，或在非输入状态按 `?` |
| 浅色工作台、历史图谱、创建工作区 | `?experimentalWorkbench=on&theme=light&conflict=none`，从最近仓库进入。切到历史并选所有分支，或搜索新建工作区命令 |
| 窄工作台、经典 | 将工作台主题换成 `dark`，窗口缩至 900 × 600。经典图使用 `?theme=dark` |
| 总览、批量快进 | 工作台追加 `&projects=1&batch=many`，进入项目总览，选择 `/work/beta/demo` 和 `service-04`。深色窄窗预览中排除后者，展开前者并搜索 `Legacy` |
| 合并前检查 | 深色工作台使用 `&conflict=none`，打开合并分支，选择来源并查看预检结果 |
| 全文搜索、冲突、审查 | 深色工作台追加 `&projects=1`，全文搜索 `const` 并定位第 13 个命中。浅色工作台用 `&merge=conflict` 进入冲突处理。经典布局用 `?cliora=1&theme=light` 展开行内意见编辑 |
| 大列表 | `?experimentalWorkbench=on&conflict=none&changes=many`，滚动后打开可见文件，依次试用 End、Page Up、Home、Page Down，再搜索 `row-2000.ts` |

## 实现与验证

| 关注点 | 实现位置和约束 |
| --- | --- |
| 布局和恢复 | [工作台尺寸](../../../src/lib/workbench-layout.svelte.ts)与[历史分栏](../../../src/lib/history-layout.svelte.ts)分离。总览打开时，背景单仓视图保留阅读位置并退出焦点顺序 |
| 读写隔离 | [后台轮转](../../../src/lib/background-tabs.ts)、[总览读取](../../../src/lib/overview-reader.ts)和 [Git 对象](../../../src/lib/workbench-objects.svelte.ts)各自核对请求有效性。后台轮转仅处理本地仓库。远端连接需要显式操作 |
| 大数据与延迟加载 | [差异布局](../../../src/lib/diff-layout.ts)按行高定位。[任务面板](../../../src/lib/task-panels.svelte.ts)只缓存组件定义。取消后，迟到的加载结果不会重新打开窗口，重试加载也不会重放 Git 写入 |
| 输入与焦点 | [交互层](../../../src/lib/interaction-layers.ts)与[弹窗背景](../../../src/lib/dialog-background.ts)协调键盘和焦点。输入法组字期间忽略列表导航。操作取消和面板切换后恢复到可用控件 |

在同一轮打磨中，对比任务面板拆分前后的两次生产构建。按 `dist/index.html` 直接引用的入口、预加载模块和样式表统计，使用未压缩字节数。JavaScript 从 2,665,683 降至 1,940,784（约 27%），CSS 从 629,794 降至 527,861（约 16%）。此处只统计初始引用资源。没有测量启动耗时，按需加载的模块仍随应用一起交付。

### 复跑命令

```sh
npm run check
npm test -- --maxWorkers=3 --reporter=verbose
npm run test:integration
node scripts/check-contrast.mjs
node --test .github/scripts/release-gate.test.cjs
node scripts/run-ui-verification.mjs --workbench
node scripts/run-ui-verification.mjs --projects
node scripts/run-ui-verification.mjs
node scripts/run-ui-verification.mjs --shots-only --full
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run tauri -- build --no-bundle --ci
```

脚本自动生成的场景、焦点记录与截图保存在运行输出目录。上方手工采集的图与脚本图的交互步骤、画布尺寸和相对时间可能不同。

### 本次验证范围

在 macOS arm64 使用 Node.js 26、稳定版 Rust 与系统 Git。界面检查和真实仓库检查分开执行。

| 检查 | 结果 |
| --- | --- |
| 类型、组件与集成 | Svelte 与 TypeScript 零错误、零警告。Vitest 152 个文件共 3,181 项通过，集成测试另有 25 项通过 |
| 颜色 | 深浅主题 1,950 对通过。已登记的正文最低 4.53∶1，交互边界与焦点环最低 3.36∶1。覆盖导航和列表底色、选中态、半透明合成。该检查只覆盖登记的令牌组合 |
| Chrome 输入 | 默认场景 93 项通过，包含 17 项工作台场景。2,000 条改动的测试从可视区中部打开文件，核对滚动与翻页后的选中路径、差异标题和过滤结果，检查同时挂载的文件行少于 100 |
| Chrome 截图 | 默认图集 54 张，8 组键盘巡检共 240 个焦点均可见。完整矩阵另有 104 张，其中 52 张为失败状态。各图集中未检测到页面横向溢出或已登记的关键操作裁切 |
| 专项复跑 | 工作台 17 个场景通过，深浅主题各测 900 × 600 和 1280 × 840，16 张截图通过，8 组键盘巡检中的 236 个焦点均可见。业务项目 6 个场景和 4 张截图通过。专项与默认场景存在重叠 |
| Rust 与构建 | Rust 877 项通过，按原配置忽略 2 项，分别依赖 JetBrains 真机启动和超大历史仓库。Clippy、前端构建、Tauri 本机无打包构建、7 项发布门禁单测通过 |

原生检查使用隔离的临时用户目录和本机仓库，通过[应用测量入口](../../../src/lib/measure.ts)传入操作并用系统 Git 核对结果。该组临时仓库检查独立于上面的自动测试。经典布局和多仓工作台均覆盖同名仓库往返、状态刷新、文件差异、命令面板、主题切换与偏好保存。另在两套布局中克隆到含空格与中文的路径，通过真实 Git 核对以下结果。

- 只暂存两处改动中的第一处，提交后推送到临时本地裸仓库。核对远端、索引与工作区内容，第二处仍保留为未暂存改动。
- 制造同一行冲突，写入手动解决结果并合并。核对两个父提交、最终内容和干净的工作区。
- 打开包含 750 个改动文件的仓库，核对当前提交和改动数量。再打开一个 40,000 行、3.24 MB 的文本文件，两种布局均连续读取两次，四次都返回了预览截断标记。

**验证边界**　锁屏期间有一次经典布局长流程在语法高亮阶段超时。将高亮提前并缩短差异轮换后，两套布局复跑均通过。原生连续绘制采样及大文件 30 次循环仍超时，不据此给出帧率和延迟数据。浏览器输入与截图使用模拟 API，Windows 标题栏属于模拟布局。没有在 Windows 或 Linux 实机运行，未连接真实 SSH 主机、外部托管服务或发布渠道。生产构建保留入口与两份语法包超过 500 kB 的体积提醒。本地远端组件目录为空，本次未生成安装包或签名。
