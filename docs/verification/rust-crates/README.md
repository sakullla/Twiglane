# Rust 拆包与耗时记录

日期 2026-12-27，macOS arm64，8 核。每个提交使用独立检出与独立 target，数据见 [samples.json](samples.json)。

**只测了一轮，第一轮也未跑完**：按用户要求中途停止，没有取三次中位数。下表只反映趋势，不能当作稳定的提速结论。

| 步骤（墙钟秒） | 基线 `a1e8b30` | 精简后、拆分前 `1ad21c3` | 拆分后 `036b660` |
| --- | --- | --- | --- |
| 桌面全新编译 | 64.9 | 53.0 | 50.9 |
| 远端组件全新编译 | 22.7 | 22.6 | 20.9 |
| 改 Git 包后编译 | 4.0 | 3.8 | 3.4 |
| 改桌面入口后编译 | 3.7 | 3.8 | 2.3 |
| 桌面测试编译 | 30.6 | 29.7 | 27.1 |
| 远端组件测试编译 | 2.9 | 2.7 | 12.8 |
| 桌面 Rust 测试 | 77.2 | 69.6 | 未测 |
| 远端组件测试 | 27.0 | 22.9 | 未测 |

- 远端组件的测试编译变慢，原因未确认。
- 拆分后的 Rust 测试执行时间和前端测试的前后对比没有数据。
- 基线各步骤开始时的负载多在 4 至 6，其余两个版本多在 2.5 至 4，全新编译的差距可能有一部分来自负载。

重新测量：`python3 scripts/benchmarks/rust-build.py --work <空目录> --out result.json base=a1e8b30 final=HEAD`

## 包结构

依赖方向为 core ← git、terminal ← integrations ← remote ← 桌面入口（terminal 不依赖 git，integrations 不依赖 terminal）。只有桌面入口依赖 Tauri。

| 修改的包 | 重新编译的包 |
| --- | --- |
| twiglane-remote | remote、桌面入口 |
| twiglane-integrations | integrations、remote、桌面入口 |
| 桌面入口 | 桌面入口 |
| twiglane-git | git、integrations、remote、桌面入口 |

Linux 与 Windows 的结果以 CI 为准。
