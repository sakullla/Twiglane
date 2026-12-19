# 日常 Git 操作验证记录

2026-12-19 在 macOS 上使用 Node.js 26、系统 Git、稳定版 Rust 和无头 Chrome 验证。以下界面来自 `npm run preview:ui` 的模拟数据。运行 `node scripts/ui-preview/check-scenarios.mjs --only "日常 Git"` 可重放键鼠操作、检查弹窗焦点与横向溢出。

| 流程 | 900×600 浅色 | 1280×840 深色 | 观察 |
| --- | --- | --- | --- |
| 浏览与同步 | [窄窗](sync-900.png) | [宽窗](sync-1280.png) | 从历史后退回改动，前进可用。同步菜单显示领先 2、落后 1 和核对时间，方向键可聚焦待推送提交。 |
| 暂存审阅 | [窄窗](staged-900.png) | [宽窗](staged-1280.png) | 两份完全暂存和一份部分暂存。打开第二份 README.md，返回清单后再进入，仍是第二份。 |
| 撤销与恢复 | [窄窗](recovery-900.png) | [宽窗](recovery-1280.png) | 命令面板可达，提交区说明阻断原因，最近放弃可聚焦。 |
| 项目总览 | [窄窗](project-900.png) | [宽窗](project-1280.png) | 选中同名仓库中的指定路径，展开预览可核对两条提交和一个文件。 |
| 创建 MR / PR | [窄窗](mr-900.png) | [宽窗](mr-1280.png) | 从分支菜单打开，选择文件后可查看远程净差异。没有向平台提交请求。 |

## 行为验证

- `npm run test:integration` 收集 tests/integration 下的两个测试文件，25 项通过。快捷键帮助、暂存审阅、批量处理和创建请求等 5 个测试文件共 61 项通过。
- 真实 Git 临时仓库覆盖备份写入失败时原文件保留、按块和行放弃、索引与工作区恢复、覆盖冲突和过期清理。可运行 `cargo test --manifest-path src-tauri/Cargo.toml --lib discard` 复验。
- `src-tauri/src/git/sync.rs` 中批量测试核对预览绑定、分叉、工作区变动、多远程与子模块隔离。`src-tauri/src/git/resolve.rs` 的 tracking_preview 测试核对远程跟踪引用与同名本地分支。
- `remote-agent/v2/tests/protocol.rs` 使用真实组件进程核对 Git 写入回执。前端测试模拟旧组件能力、迟到响应、切换目标和平台创建结果。没有连接真实 SSH 主机或第三方 MR / PR 服务，也没有手动安装 Windows、Linux 或 macOS 发布包。
