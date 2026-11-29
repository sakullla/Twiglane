# 界面重设计 2026-11-29：界面证据（T5）

**性质：浏览器 + mock。** 全部证据来自 Chrome headless 打开 `scripts/ui-preview` 的 mock 预览（健康端点确认 `mockApi: true`），
`report.json` 与 `manifest.json` 都写 `nature: "mock"`。它不代表真实 Git、桌面 WebView、安装包，也不代表 Cliora 实机联动。

## 复跑

```bash
node scripts/run-ui-verification.mjs --workflow 2026-11-29-ui-ux-redesign --task T5 --out docs/verification/ui-ux-redesign-2026-11-29/ui
```

结果：`ui/report.json` 为 `passed`，键鼠场景 66/66，截图 54 张（`ui/manifest.json` 逐张记录字节数与 SHA-256，`ui/index.html` 汇总浏览）。

## 截图覆盖

深色/浅色 × 1280×840/900×600 四种组合都有：

- 改动 `changes`、历史 `history`、文件 `files`、设置 `settings`、合并 `merge`
- 审查：默认 `review`、意见编辑 `review-comment`、多来源 `review-sources`、读取失败 `review-error`、交接失败 `review-feedback-error`

其余图按代表组合分摊：起始页、工作区总览、提交区、Markdown 目录、同步/提交/文档/搜索失败态、返回状态未知，以及 4 张项目图。

## 逐张检查（写进 report.json 的 `checks`）

- **横向溢出**：每张图截取前都量 `scrollWidth - innerWidth`。54/54 张都有记录，没有页面级横向溢出。
- **关键操作裁切**：标题栏、视图切换、审查头部、完成栏、提交按钮和弹窗底部的按钮，必须完整落在窗口里，文字不能被截断。54/54 张都有记录，没有一项被裁切。
- **焦点可见**：每种主题和尺寸都在工作区和审查工作台里，从页面起点真实按 30 次 Tab。拿到焦点的控件都要画出焦点指示（描边、阴影、焦点条或输入框外壳）。8 组共 240 次焦点，全部可见。

## 本次场景（check-scenarios.mjs，新增与更新）

- 审查：
  - 单来源头部只显示来源文字。
  - 点击目录会定位到对应文件的块首；真实滚轮滚动后，目录高亮会跟到最上面的文件。
- 审查：逐个勾选「已看」后：
  - 文件折叠，并跳到下一个未看文件；
  - 勾完最后一个时，只显示「已全部看完（仅表示阅读进度）」，不会回到开头；
  - 取消勾选后，文件重新展开。
- 审查：提示槽位和完成栏都只显示一条最重要的信息。顺序是：意见反馈 → 草稿未保存 → 草稿不在当前视图。
- 普通视图（R7）：
  - 已删除的重复入口：品牌标识不再打开命令面板；提交区没有「全部暂存」；同步菜单没有分支入口；冲突分组头没有「去处理」；历史视图不再显示储藏按钮。
  - 保留的入口仍然可用：⌘K/Ctrl+K、分组头的「全部暂存」、分支按钮、合并横幅、「解决此文件冲突」，以及改动视图里的储藏入口。
- 终端：
  - 面板不再重复提供「关闭当前终端」和「收起终端」。
  - 在标签上按 Shift+F10，可以用纯键盘打开菜单，选「关闭当前窗格」只关闭焦点所在的那一格。
- 场景之间改用独立的浏览器上下文，localStorage 不会跨场景残留。之前两个「项目：」场景失败，原因是前一个场景留下了已选项目；单独运行时它们一直能通过。

## 限制

- 这次重设计没有改动 Cliora 交接协议（review protocol v3 / feedback-v1）、深链路由或原生交接逻辑。审查场景中的深链、回执、意见交接和返回，都由 `mock-deep-link.ts` / `mock-api.ts` 模拟，只证明界面接线、状态和文案。真实 Twiglane + Cliora 的双端联动没有在这里验证。协议层的证据由 `tests/cliora-integration.spec.ts`、Rust 测试和之前的实机记录覆盖。
- 截图在 Chrome headless 中拍摄，和 Tauri 窗口的原生标题栏、弹层存在差异。只在 macOS 上运行过（见 `report.json` 的 `environment`）。
