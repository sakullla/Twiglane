//! Twiglane 远端 Git agent v2。
//!
//! 这个二进制不复制 Git 语义：它与桌面端依赖同一组包（twiglane-core、twiglane-git、
//! twiglane-terminal），因此仓库模型、命令构造、状态解析、行统计、暂存/提交的写入顺序与保护
//! 条件都是同一份实现，不存在第二套「同效」定义。桌面专属的部分（Tauri 入口、命令层、更新、
//! 变更请求、Cliora 接入）都不在这里。两端的差异只在构造时传入：活动日志来源见
//! `server::build_backend`，终端事件出口见 `pty`。
//!
//! 与 v1 的关系：v1 的安装路径 `~/.local/share/twiglane/agent/v1`、`twiglane-agent/1` 版本
//! 字符串和 `XDG_STATE_HOME` 下的写入记录都保持不变；v2 只使用自己的协议号和 Git 目录内的
//! `twiglane-agent-v2/` 子目录，不读取也不 reinterpret v1 的记录。

use twiglane_core::{atomic, error, model, redact, shutdown, state, watch};
use twiglane_git::{self as git, remote_provision};
use twiglane_terminal as terminal;

mod events;
mod identity;
mod journal_identity;
mod protocol;
mod provision;
mod pty;
mod receipts;
mod server;
mod session;

pub const AGENT_NAME: &str = "twiglane-agent/2";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    // 交互式变基时 Git 把本程序当作编辑器调用：与桌面同一份助手，处理完即退出。
    git::rebase_editor::handle_rebase_editor();
    let args: Vec<String> = std::env::args().skip(1).collect();
    for arg in &args {
        match arg.as_str() {
            "--version" => {
                println!("{AGENT_NAME}");
                return;
            }
            "--probe" => {
                println!("{}", probe_line());
                return;
            }
            // 无参数也可启动；保留 --stdio 与 v1 的调用方式一致。
            "--stdio" => {}
            other => {
                eprintln!("twiglane-agent-v2: 未知参数 {other}");
                std::process::exit(2);
            }
        }
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("twiglane-agent-v2: 无法启动运行时：{error}");
            std::process::exit(1);
        }
    };
    if let Err(error) = runtime.block_on(server::serve()) {
        eprintln!("twiglane-agent-v2: {} {}", error.code, error.message);
        std::process::exit(1);
    }
}

/// 目标探测：安装方在传输任何产物前据此选择 system/architecture 对应的签名包。
fn probe_line() -> String {
    let value = serde_json::json!({
        "protocol": protocol::PROTOCOL,
        "agent": AGENT_NAME,
        "version": VERSION,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "host": host_name(),
        "git": git_version(),
        "capabilities": protocol::CAPABILITIES,
    });
    value.to_string()
}

fn git_version() -> Option<String> {
    let output = std::process::Command::new("git")
        .arg("--version")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// 登录主机的显示名。只用于标识会话主机，不参与身份判断。
pub fn host_name() -> String {
    if let Ok(name) = std::env::var("HOSTNAME") {
        let name = name.trim().to_string();
        if !name.is_empty() {
            return name;
        }
    }
    for path in ["/etc/hostname", "/proc/sys/kernel/hostname"] {
        if let Ok(name) = std::fs::read_to_string(path) {
            let name = name.trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    "unknown".to_string()
}
