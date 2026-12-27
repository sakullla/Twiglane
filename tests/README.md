# 测试分工

使用 Node.js 26（与 `.nvmrc`、CI 和发布构建一致）。

- `npm test`：纯逻辑和组件回归，使用 4 个隔离线程；不共享测试文件的 mock 状态。
- `npm run test:integration`：真实 Vite 预览接线与大列表功能边界，CI 单独执行。
- `cargo test --locked --workspace --manifest-path src-tauri/Cargo.toml`：桌面入口与 `src-tauri/crates` 下各包的原生行为、真实 Git/PTY 回归。不加 `--workspace` 只测桌面入口。
- `cargo test --locked --manifest-path remote-agent/v2/Cargo.toml`：远端组件的协议回归。
- `python3 tests/remote-agent/test_agent.py`：远端组件 v1 的协议与写入回归，只在 macOS 和 Linux 上运行。
- `node scripts/count-tests.mjs`：统计以上全部用例，合计必须少于 300 项。Rust 部分复用已编译的产物。
- `npm run benchmark:git -- text`、`npm run benchmark:status -- HEAD`：可选测量，见 [benchmark 说明](../scripts/benchmarks/README.md)。不属于测试套件。

前端用例统一使用 happy-dom。

同一流程的多种输入写成一个用例里的步骤：前端用 `helpers/steps.ts` 的 `runSteps`，Rust 用 `steps!`，Python 用 `run_steps`。每步都有名称，步骤之间重置状态，失败时报告步骤名。新增行为优先加到已有流程里。保留的场景和不再自动验证的行为见 [精简记录](../docs/verification/test-slimming/README.md)。

优先测试用户行为、错误边界、取消/过期响应、资源上限和 Git 写入安全。不锁定 CSS 色值、像素、文件结构和文案。状态机定时行为可使用假时钟；超时保护用于发现挂起，不作为性能基准。

原生菜单单元测试只验证事件路由，不在 Rust 测试线程创建要求主线程的 macOS 菜单。
