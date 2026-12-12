# 标签、配置与外部工具补强：T13 集成截图核对

`capture.mjs` 用 Chrome DevTools Protocol 驱动 mock 预览（`npm run preview:ui`），在 **深 / 浅主题 × 1280×840 / 900×600** 四种组合下各截 8 个场景，共 32 张。每张图都记录页面级横向溢出，结果写入 `metrics.json`。

```bash
npm run preview:ui
node docs/verification/tags-config-tools-ux/capture.mjs [--base http://127.0.0.1:1430] [--out <目录>]
```

## 场景与核对结论

最近一次运行：32/32 成功，所有截图的 `horizontalOverflow` 都是 0。

| 场景 | 预览参数 | 核对内容 | 结果 |
| --- | --- | --- | --- |
| `tags-view` | 无 | R7：新用户默认开启标签视图。左栏直接出现「标签」，选中 v0.2.0 后详情与区间都正常 | 1280×840 下 13 行，900×600 下 11 行 |
| `history-short-window` | 无 | R19：矮窗口历史。高度 ≤720px 时，提交详情头部收成一行标题，引用胶囊折叠成「+N」 | 详情头部高度：1280×840 为 130px，900×600 为 71px |
| `toast-queue-identity` | `?identity=prompt` | 通知队列与身份提示见下方说明 | 两条通知，都带动作 |
| `settings-git-config` | 无 | Git 配置分区由 GitConfigSettings 渲染，含作用域切换、来源徽标和分组 | 6 组，20 个键 |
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

## 新增的预览参数（`scripts/ui-preview/mock-api.ts`）

- `?tools=multi`：配置多个外部工具，包括 VS Code 与 Cursor 两个编辑器、Windows Terminal、Beyond Compare、KDiff3，并把本仓库的默认编辑器设为 Cursor。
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
