# Rust 包结构

依赖方向为 core ← git、terminal ← integrations ← remote ← 桌面入口（terminal 不依赖 git，integrations 不依赖 terminal）。只有桌面入口依赖 Tauri。

| 修改的包 | 重新编译的包 |
| --- | --- |
| twiglane-remote | remote、桌面入口 |
| twiglane-integrations | integrations、remote、桌面入口 |
| 桌面入口 | 桌面入口 |
| twiglane-git | git、integrations、remote、桌面入口 |

Linux 与 Windows 的结果以 CI 为准。
