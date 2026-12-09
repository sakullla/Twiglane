# 标签视图 UX 重构：截图证据（T3）

- 来源：`npm run preview:ui`（mock API，`?tagsView=on`），本机 macOS + Chrome headless，设备像素比 1。
- 重建：先启动 `npm run preview:ui`，再运行 `node docs/verification/tags-view-ux/capture.mjs`。脚本会打开示例仓库，进入「标签」视图并选中 `v0.2.0`（附注、已签名、已推送，上一个标签为 `v0.1.5`，区间内有 6 个提交），然后截图，并把几何测量写入 `metrics.json`。

| 尺寸 | 截图 | 详情区（宽×高） | 变更区起点 / 高度 / 距底 | 事实区列数 |
| --- | --- | --- | --- | --- |
| 1280×840 | `tags-view-1280x840.png` | 919×774 | 291 / 467 / 16 | 2 |
| 1920×1080 | `tags-view-1920x1080.png` | 1559×1014 | 291 / 707 / 16 | 2 |
| 约 900×700（窄窗口） | `tags-view-900x700.png` | 559×634 | 406 / 260 / −32（详情区整体滚动） | 1 |

## R8 检查结论

- 三种尺寸下，详情正文都铺满详情区宽度（`rightGap` 为 0），`.tag-detail-body` 不再有 `max-width`。
- 1280×840 和 1920×1080 下，变更区从标签头和事实区之后开始，一直延伸到距详情区底部 16px（只留内边距）。详情区右侧和下方没有超过半屏的空白。区间提交少时，列表下方的余量留在变更区面板内，不在面板外。
- 详情区宽度 ≥ 900px 时，事实区分两栏，即 1280 和 1920 两种尺寸。窄窗口下退回单列，变更区保持最小高度 260px，详情区整体滚动，标签头和事实区不受挤压。
- 远程一栏只显示一句状态（如「已推送到 origin」），不再出现「origin 已在 origin 上」这类重复。

## 平台限制

- mock 预览不能验证真实 Git 行为：`tagRange` 的计数和分页、`is-ancestor`、批量推送、认证重试等，都由 mock 和单元测试（`tests/tag-manager.spec.ts`）覆盖，没有在真实仓库或真实远程上跑过。
- 截图只在 macOS 上的 Chrome headless 中拍摄，未在 Windows、Linux 或 Tauri WebView 中截图。
