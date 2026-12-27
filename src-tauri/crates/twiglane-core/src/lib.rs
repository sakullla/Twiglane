//! 桌面端与远端组件共用的基础：错误、数据结构、设置存储、原子写入、文件监听与脱敏。

pub mod atomic;
pub mod error;
#[cfg(windows)]
pub mod job_object;
pub mod model;
pub mod paths;
pub mod redact;
pub mod shutdown;
pub mod state;
pub mod watch;
pub mod web_url;
pub mod workspace_model;

#[cfg(test)]
use twiglane_test_support as test_support;
