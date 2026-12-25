# 多仓工作台开发验证

2026-12-25。在 macOS 上运行 `npm run preview:ui`，确认 `/__ui-preview/health` 返回模拟 API。在 Chrome 中使用 `?projects=1&experimentalWorkbench=on&theme=light` 和 `theme=dark`。以下截图来自 Svelte 应用，数据是模拟的。

- [浅色总览，1280×840](light-overview.jpg)。在总览选择北辰业务平台，60 个位置中包含两个同名 demo、目录缺失、读取失败和长名称。首行和长名行实测均高 55 CSS 像素。冲突详情可核对文件。切到第二行可见待拉取的两条提交。
- [深色快进预览，900×600](dark-preview.jpg)。勾选两个 demo，筛选冲突，已选清单和预览均标出筛选外的第二项。第一项有改动被跳过，第二项可展开查看两条提交和一个文件。确认按钮仅计一项，预览横向溢出为 0。
- 窄窗口点击仓库展开详情，关闭回到列表。在滚动偏移 2170 处对 service-41 按回车，活动标签实际路径为 `/work/business-platform/independent-services/service-41`。回到总览的焦点仍为该位置，滚动偏移 2170，原两项仍勾选。搜索无匹配后可清除条件。
- 从管理项目打开共用总览，在 900×600 下容器可用宽度和滚动宽度均为 838，操作栏底部位于 569。单独选中 beta/demo，预览能展开提交和文件。放大到 1280×840 后宽度均为 1042。
- 单独用 `cargo test --locked --manifest-path src-tauri/Cargo.toml batch_sync_` 运行三项临时 Git 仓库测试，通过预览固定、脏工作区与分叉阻断、获取边界和跳过远程等检查。未连接生产 SSH 主机，未在安装版应用中执行跨仓操作。
