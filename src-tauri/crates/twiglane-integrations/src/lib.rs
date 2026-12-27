//! 外部集成：变更请求、外部工具、Cliora 审查与反馈、共享项目清单。不依赖 Tauri，界面能力由调用方传入。

pub mod change_request;
pub mod cliora;
pub mod cliora_feedback;
pub mod external_tools;
pub mod workspaces;

// 共用包保持原有模块名，本包代码仍按 crate::git、crate::model 等路径引用。
use twiglane_core::{error, model, redact, state, workspace_model};
use twiglane_git as git;
#[cfg(test)]
use twiglane_git::test_support;
