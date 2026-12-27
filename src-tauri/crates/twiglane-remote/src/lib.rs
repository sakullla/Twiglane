//! 远端能力：SSH 主机与直接连接、远端组件安装与传输、远端工作区会话、主机同步。
//! 不依赖 Tauri，命令登记、进度通道与系统打开动作由桌面入口提供。

mod progress;
pub mod remote_ssh;
pub mod remote_ssh_sync;
pub mod remote_worktree;
mod remote_worktree_transport;

pub use progress::Channel;

// 共用包保持原有模块名，本包代码仍按 crate::git、crate::model 等路径引用。
use twiglane_core::{atomic, error, model, redact, state};
use twiglane_git::{self as git, remote_provision};
use twiglane_integrations::change_request;
use twiglane_terminal as terminal;
#[cfg(test)]
use twiglane_git::test_support;
