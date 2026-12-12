# 标签、配置与外部工具补强：T13 集成截图核对

`capture.mjs` 用 Chrome DevTools Protocol 驱动 mock 预览（`npm run preview:ui`），在 **深 / 浅主题 × 1280×840 / 900×600** 四种组合下各截 11 个场景，共 44 张。每张图都记录页面级横向溢出，结果写入 `metrics.json`。

```bash
npm run preview:ui
node docs/verification/tags-config-tools-ux/capture.mjs [--base http://127.0.0.1:1430] [--out <目录>] [--only 场景1,场景2]
```

`--only` 只重拍指定场景，`metrics.json` 中其余场景的记录保留不变。

## 场景与核对结论

最近一次运行：44/44 成功，所有截图的 `horizontalOverflow` 都是 0。

| 场景 | 预览参数 | 核对内容 | 结果 |
| --- | --- | --- | --- |
| `tags-view` | 无 | R7：新用户默认开启标签视图。左栏直接出现「标签」，选中 v0.2.0 后详情与区间都正常 | 1280×840 下 13 行，900×600 下 11 行 |
| `history-short-window` | 无 | R19：矮窗口历史。高度 ≤720px 时，提交详情头部收成一行标题，引用胶囊折叠成「+N」 | 详情头部高度：1280×840 为 130px，900×600 为 71px |
| `toast-queue-identity` | `?identity=prompt` | 通知队列与身份提示见下方说明 | 两条通知，都带动作；批量暂存通知说明「其中 1 个原先已有部分暂存，撤销时保持原样」 |
| `settings-git-config` | 无 | Git 配置分区由 GitConfigSettings 渲染，含作用域切换、来源徽标和分组 | 6 组，20 个键 |
| `settings-git-config-all` | 无 | R8：Git 配置切到「全部配置」页签，只读列出全部生效键值、作用域与来源文件，凭据类值脱敏 | 四种组合都是 8 行；`credential.helper` 显示 `••••` 与「已隐藏」，列表里没有可编辑输入框（`editableInputs` 为 0），白名单键给「在上方编辑」 |
| `merge-setup` | 无 | R19：从命令面板打开「分支合并」，看配置区在矮窗口下的折叠 | 1280×840：配置区完整展开，没有摘要条。900×600：配置区折叠成一行摘要条（来源 → 目标、方式、检查结论、「修改配置」），`.ms-top` 隐藏，文件 / 提交 / 冲突明细与底栏「开始合并并解决冲突」都在视口内 |
| `merge-conflict` | `?merge=conflict&tools=multi` | R19、R11：合并进行中打开合并弹窗，看冲突处理界面 | 三个冲突文件、逐处处理、底栏导航都可见；外部合并按钮在 1280×840 下显示「用 KDiff3 合并」，在 900×600 下只显示图标（见下方说明）。`toolbarClipped` 与 `footClipped` 在四种组合下都为空 |
| `settings-identity` | 无 | 「身份档案」是新的设置分区，挂载 IdentityProfiles | 正常 |
| `settings-external-tools` | `?tools=multi` | 外部工具分区由 ExternalToolsSettings 渲染，多工具按类别列出 | 5 个工具 |
| `open-with-menu` | `?tools=multi` | 标题栏仓库右键菜单的内容见下方说明 | 正常 |
| `discard-backups` | 无 | 从命令面板「最近放弃…」打开 DiscardBackups 列表，可整次恢复或单个文件恢复 | 正常 |

**`toast-queue-identity` 的核对内容（R9、R15、R16）：**

- 打开仓库时，因为没有本地邮箱、且远程主机命中档案规则，出现非阻塞的「应用身份」提示，带「应用 / 忽略 / 不再提示此仓库」三个动作，不会自动写入。
- 随后点「全部暂存」，叠加一条带「撤销」的通知，两条一起组成通知队列。

**`open-with-menu` 的核对内容（R9、R11、R14）：**

- 菜单顶部显示当前提交身份。
- 主项用本仓库默认工具，例如「在 Cursor 中打开仓库」。
- 「用…打开」子菜单列出所有工具，并标出默认工具。
- 还有「设为本仓库默认」「忽略规则…」「最近放弃…」三个入口。

**`merge-conflict` 发现并修复的缺陷（R19）：**

第一次补拍时，900×600 下冲突处理工具条放不下：T10 把外部合并按钮改成带工具名的「用 KDiff3 合并」后，工具条末尾的「快捷键」和「更多冲突操作」被挤出可见区（`toolbarClipped` 为 `["快捷键","更多冲突操作"]`，页面级横向溢出仍是 0，所以原来的量测发现不了）。修复方法：窗口宽度 ≤1100px 时，外部合并按钮只显示图标（`components.css` 中的 `.cr-ext-label`）。按钮的 `aria-label` 仍是完整文案，悬停提示 `title` 仍带工具名；未配置或远端时，`title` 仍显示禁用原因。重拍后，四种组合的 `toolbarClipped` 都为空。

## 新增的预览参数（`scripts/ui-preview/mock-api.ts`）

- `?tools=multi`：配置多个外部工具，包括 VS Code 与 Cursor 两个编辑器、Windows Terminal、Beyond Compare、KDiff3，并把本仓库的默认编辑器设为 Cursor。
- `?merge=conflict`（原有参数）：直接进入合并冲突处理，供 `merge-conflict` 场景使用。
- `?identity=prompt`：去掉当前仓库的本地 `user.email`，并给身份档案加一条 `github.com` 远程主机规则。
- 标签视图的预览默认值改为与后端一致，即默认开启（R7）。`?tagsView=off` 用来预览在设置里显式关闭后的状态。

## 边界

这些截图只证明浏览器 + mock 数据下的外观与可达性，不代表以下行为：

- 真实 Git
- 桌面 WebView
- 外部程序的启动
- 平台行为

以下标签场景由 T8 的组件测试覆盖，这里没有单独截图：

- 批量
- 移动
- 仅远程
- 变更日志进度

## 真机：JetBrains（Windows 11，2026-12-13）

用被忽略的测试 `external_tools::tests::real_host_jetbrains_detect_and_launch` 走正式探测与启动路径：

```
cd src-tauri
cargo test --lib real_host_jetbrains -- --ignored --nocapture            # 只探测
TWIGLANE_REAL_LAUNCH=1 cargo test --lib real_host_jetbrains -- --ignored --nocapture
```

- 探测：IntelliJ IDEA 2026.3 RC（263.7307.112）、DataGrip 2026.3 RC、Android Studio 2026.2.2，均来自 `%LOCALAPPDATA%\Programs`；Android Studio 的版本取 `dataDirectoryName`（其 `version` 字段是内部构建号）。
- 打开项目、打开文件到第 12 行第 5 列：`real-idea-open-file-line12-col5.png`，状态栏为 `12:5`。实测 JetBrains 的 `--column` 从 0 起算（`--column 0` 落在第 1 列），预设因此改用 `{col0}`；仍是旧默认参数的已保存配置在加载时自动升级。
- 外部对比（暂存区 ↔ 工作区）：`real-idea-diff-index-worktree.png`。
- 首次打开新目录时 IDE 会先弹「信任并打开项目」，确认后才处理排队的打开文件与对比请求。
- IDE 仍在启动时再次调用启动器，IDE 自身可能报 `DirectoryLock$CannotActivateException`（Android Studio 上见到过）；等 IDE 启动完成再操作即可。
- 未实测：macOS、Linux、Toolbox 新布局与 Gateway。
