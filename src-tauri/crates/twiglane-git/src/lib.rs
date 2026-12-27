//! Git 能力：命令构造、解析、调度与全部仓库操作。桌面端与远端组件共用同一份实现。

/// 写入已经完成之后的读取。
///
/// 写锁释放后，文件监视器可能因为刚才的写入再推高 generation，此时按旧 generation
/// 读取会得到 `stale`。前端把 `stale` 理解为「什么都没写、可以按新 generation 重试」，
/// 于是会把已经成功的写操作再执行一次（例如临时保存成功后又报「没有可保存的内容」）。
/// 因此写后读取遇到 `stale` 时在后端用最新 generation 重读，绝不把 `stale` 交出去。
macro_rules! settle_read {
    ($backend:expr, $root:expr, $generation:expr, |$g:ident| $body:expr) => {{
        let mut $g: u64 = $generation;
        let mut attempt = 0u32;
        loop {
            match $body {
                Err(error) if error.code == "stale" && attempt < 6 => {
                    attempt += 1;
                    $g = $backend
                        .scheduler
                        .current_generation(&crate::ops::repo_key($root));
                }
                other => break other,
            }
        }
    }};
}

use twiglane_core::{atomic, error, model, paths, redact, shutdown, state, watch, web_url};
#[cfg(windows)]
use twiglane_core::job_object;

pub mod activity;
pub(crate) mod advice;
pub mod batch;
pub mod bisect;
pub mod blame;
pub mod changes;
pub mod changelog;
pub mod clean;
pub mod clone_task;
pub mod command;
pub mod config;
pub mod credential;
pub(crate) mod diff_cache;
pub mod discard_backup;
pub mod document;
pub mod files;
pub mod gate;
pub mod heads;
pub mod history;
pub mod identity_profile;
pub mod ignore_rules;
pub mod local_save;
pub mod locate;
pub mod ops;
pub mod parse;
pub mod patch;
pub mod preview;
pub mod project_paths;
pub mod range_files;
pub mod rebase_editor;
pub mod reflog;
pub mod remote_provision;
pub mod resolve;
pub mod runner;
pub mod schedule;
pub(crate) mod sizes;
pub mod stream;
pub mod submodule;
pub mod sync;
pub mod tag_ops;
pub mod tags;
pub mod task;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
pub(crate) mod text_cursor;
pub mod workspace;
pub mod worktree;

#[cfg(feature = "benchmarks")]
#[path = "../../../../scripts/benchmarks/git.rs"]
mod benchmarks;
#[cfg(feature = "benchmarks")]
pub use benchmarks::run as benchmark_git;
