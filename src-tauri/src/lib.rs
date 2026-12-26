mod atomic;
mod change_request;
mod cli;
mod cliora;
mod cliora_feedback;
mod error;
mod exit_guard;
mod external_tools;
mod git;
mod measure;
mod model;
mod redact;
mod remote_ssh;
#[doc(hidden)]
pub use remote_ssh::handle_ssh_host_key_callback;
pub use git::rebase_editor::handle_rebase_editor;
mod remote_ssh_sync;
mod remote_worktree;
mod remote_provision;
pub mod remote_worktree_transport;
mod shutdown;
mod state;
mod terminal;
mod update;
mod watch;
mod workspaces;

pub use measure::mark_process_start;

use update::update_install_supported;

#[cfg(test)]
mod security;
#[cfg(any(test, feature = "benchmarks"))]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) mod test_support;

#[cfg(feature = "benchmarks")]
#[path = "../../scripts/benchmarks/git.rs"]
mod benchmarks;
#[cfg(feature = "benchmarks")]
pub use benchmarks::run as benchmark_git;

use std::path::PathBuf;
use std::sync::Arc;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, State, WindowEvent};

use crate::error::AppError;
use crate::git::ops::{self, Backend};
use crate::git::runner::RealRunner;
use crate::model::{
    AbortImpact, AmendOutcome, BatchDeleteResult, BranchState, CherryPickOutcome, CloneResult, CommitDetail,
    CommitPushReport, CommitResult, ConflictView, DiffContextSlice, DiffResponse, DiscardResult,
    FileHistoryPage, GitInfo, HistoryPage, IgnoreOutcome, MergeComplete, MergePreview, MergeSession,
    OpenedRepository, PanelWidths, RecentRepo, RemoteState, RemoteTag, RepoChanged,
    RepositoryContentSearch, RepositoryDirectory, RepositoryEditSnapshot, RepositoryFileContent,
    RepositoryPathSearch, RepositorySearchScope, RevertOutcome,
    StashApplyResult, StashDetail, StashSaveResult, StashState, StatusSnapshot, TagState, Theme,
    UndoResult,
};
use crate::shutdown::Shutdown;
use crate::state::{AppStore, HistoryMenuMode, PullIntegration, TagSortOrder, TerminalPrefs};
use crate::terminal::{TerminalActivity, TerminalManager, TerminalProfile, TerminalSnapshot};

pub fn run() {
    // host-sync helper 必须在 Tauri 之前分流：来源应用已退出也要能完成一次同步会话。
    if remote_ssh_sync::helper_entry() {
        return;
    }
    let shutdown = Shutdown::new();
    let shutdown_for_run = shutdown.clone();
    let app = tauri::Builder::default()
        // single-instance 必须最先注册：第二次启动负责把窗口置前，并转交深链或本机 CLI 路径。
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            bring_to_front(app);
            let cwd_path = (!cwd.is_empty()).then(|| std::path::Path::new(&cwd));
            if let Some(request) = cli::parse_cli_launch(&argv, cwd_path) {
                if let Some(pending) = app.try_state::<cli::PendingCliLaunch>() {
                    pending.set(request.clone());
                }
                let _ = app.emit("cli-open-repo", &request);
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(exit_guard::ExitGuard::default())
        .on_page_load(|webview, page| {
            if webview.label() == "main" && page.event() == tauri::webview::PageLoadEvent::Started {
                webview.state::<exit_guard::ExitGuard>().reset();
            }
        })
        .setup(move |app| {
            install_menu(app)?;
            register_deep_link(app);
            // macOS 不经过 single-instance：运行中的实例直接从系统收到链接事件，在这里把窗口带到前台。
            // 其他平台两条路径都会触发，重复聚焦无副作用。
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |_event| bring_to_front(&handle));
            }
            let dir = app
                .path()
                .app_data_dir()
                .map_err(|error| error.to_string())?;
            std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
            app.manage(Arc::new(workspaces::Discovery::default()));
            let store = AppStore::open(dir.join("state.json"));
            let theme = store.snapshot().theme;
            let backend = Arc::new(Backend::new(
                store,
                RealRunner::default(),
                Arc::new(shutdown),
            ));
            app.manage(backend);
            app.manage(Arc::new(remote_worktree::RemoteWorktrees::new(dir.join("remote-worktrees"))));
            // Twiglane 自有 SSH 主机簿：产物目录随发行包，测试/开发可用环境变量指定。
            let agent_artifacts = remote_ssh::RemoteSsh::artifacts_for(app.handle(), &dir);
            app.manage(Arc::new(remote_ssh::RemoteSsh::new(agent_artifacts)));
            // host-sync 会话与 helper 指向同一目录：桌面退出后仍能按 sessionRef 结算。
            app.manage(Arc::new(remote_ssh_sync::HostSync::new(
                dir.join("host-sync"),
            )));
            // 终端独立于 Git 调度器与当前仓库监听：按仓库保存在应用内存中。
            app.manage(TerminalManager::new(Arc::new(terminal::AppEvents::new(
                app.handle().clone(),
            ))));
            // cliora 审查来源只在内存里：返回时按它读取真实工作区状态。
            app.manage(cliora::ReviewSources::default());
            // 外部 Diff/Merge 只读临时文件池：仓库切换或退出时统一清理。
            app.manage(Arc::new(external_tools::ExternalDiffTemps::default()));
            // R8：冷启动 CLI 路径解析；前端 onMount 调用 take_cli_launch 消费即清空。
            let pending_cli = cli::PendingCliLaunch::default();
            let cli_args: Vec<String> = std::env::args().collect();
            let cli_cwd = std::env::current_dir().ok();
            if let Some(request) = cli::parse_cli_launch(&cli_args, cli_cwd.as_deref()) {
                pending_cli.set(request);
            }
            app.manage(pending_cli);
            create_main_window(app, theme)?;
            // 启动 20 秒后静默检查一次更新：失败不打断当前版本使用。
            let update_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                update::auto_check_update(&update_handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            remote_worktree::review::remote_review_begin,
            remote_worktree::review::remote_review_accept,
            remote_worktree::review::remote_review_end,
            remote_worktree::review::remote_review_return,
            remote_worktree::remote_worktree_targets,
            remote_worktree::remote_worktree_open,
            remote_worktree::remote_worktree_cancel_open,
            remote_worktree::clone_task_progress,
            remote_worktree::cancel_clone_task,
            remote_worktree::remote_ssh_browse_open,
            remote_worktree::remote_ssh_browse_list,
            remote_worktree::remote_ssh_browse_close,
            remote_worktree::remote_worktree_reconnect,
            remote_worktree::remote_worktree_cancel_reconnect,
            remote_worktree::remote_worktree_close,
            remote_worktree::remote_worktree_status,
            remote_worktree::remote_worktree_diff,
            remote_worktree::remote_worktree_write,
            remote_worktree::remote_worktree_recover,
            remote_worktree::remote_worktree_call,
            remote_worktree::remote_change_request,
            remote_worktree::remote_worktree_file_copy,
            remote_worktree::remote_worktree_events,
            remote_worktree::remote_worktree_cancel_reads,
            remote_ssh::remote_ssh_settings,
            remote_ssh::set_remote_ssh_enabled,
            remote_ssh::remote_ssh_save_target,
            remote_ssh::remote_ssh_delete_target,
            remote_ssh::remote_ssh_set_password,
            remote_ssh::remote_ssh_delete_password,
            remote_ssh::remote_ssh_test,
            remote_ssh::remote_ssh_cancel,
            remote_ssh::remote_ssh_install_agent,
            detect_git,
            set_git_executable,
            clear_git_executable,
            get_settings,
            workspace_list,
            workspace_create,
            workspace_preview,
            workspace_attach,
            workspace_update,
            workspace_refresh,
            workspace_publish,
            workspace_favorite,
            workspace_candidates,
            workspace_discover,
            workspace_cancel_discovery,
            workspace_delete,
            workspace_preview_link,
            workspace_open_in_cliora,
            add_repository,
            create_repository,
            open_repository,
            close_repository,
            forget_recent,
            refresh_status,
            load_diff,
            diff_context_lines,
            file_preview,
            repository_document,
            document_resource,
            open_document_url,
            document_remote_image,
            cancel_document_resources,
            repository_directory,
            repository_file_content,
            repository_edit_snapshot,
            repository_edit_save,
            repository_create_entry,
            repository_copy_entry,
            repository_move_entry,
            repository_delete_entry,
            repository_delete_entries,
            repository_path_search,
            repository_content_search,
            task_review,
            load_task_diff,
            task_review_token,
            stage_files,
            unstage_files,
            stage_hunks,
            stage_lines,
            discard_hunks,
            discard_lines,
            commit_changes,
            clone_repository,
            remote_state,
            add_remote,
            set_remote_url,
            rename_remote,
            remove_remote_preview,
            remove_remote,
            set_remote_push_url,
            fetch_remote,
            submodule_list,
            submodule_update,
            fetch_branches,
            batch_sync_preview,
            batch_sync_apply,
            pull_fast_forward,
            push_branch,
            push_to_remote,
            force_push_preview,
            force_push_with_lease,
            pull_config_hint,
            track_remote_as,
            cancel_remote,
            repo_heads,
            worktree_overview,
            tab_status_poll,
            remove_worktree,
            worktree_branch_plan,
            remove_worktree_with_branches,
            publish_branch,
            associate_upstream,
            set_upstream,
            commit_and_push,
            branch_state,
            branch_list,
            branch_tracking,
            update_branch,
            push_local_branch,
            create_branch,
            create_branch_from,
            create_worktree,
            rename_branch,
            reveal_path,
            open_path,
            ignore_path,
            switch_branch,
            delete_branch,
            delete_remote_branch,
            tag_state,
            tag_remote_state,
            tag_range,
            create_tag,
            delete_tag,
            push_tag,
            history_page,
            commit_detail,
            commit_file_diff,
            compare_file_diff,
            compare_files,
            commit_branches,
            file_history,
            file_blame,
            blame_view,
            cherry_pick_commits,
            revert_commits,
            checkout_commit,
            stash_state,
            stash_detail,
            stash_file_diff,
            save_stash,
            apply_stash,
            pop_stash,
            delete_stash,
            merge_preview,
            start_merge,
            merge_session,
            conflict_view,
            resolve_conflict,
            complete_merge,
            abort_merge,
            undo_commit,
            reflog_list,
            reflog_restore_preview,
            reflog_restore,
            interactive_rebase_plan,
            interactive_rebase_start,
            amend_commit,
            discard_changes,
            set_theme,
            set_pull_integration,
            set_auto_fetch,
            set_branch_groups,
            set_files_view,
            set_tags_view,
            set_titlebar_navigation,
            set_tag_sort,
            set_history_menu_mode,
            set_change_requests_enabled,
            change_request_prepare,
            change_request_create,
            change_request_token_status,
            change_request_set_token,
            change_request_delete_token,
            change_request_draft,
            change_request_open_web,
            change_request_instances,
            change_request_save_instance,
            change_request_delete_instance,
            set_panel_widths,
            save_draft,
            cancel_reads,
            measure_probe,
            measure_sample,
            measure_finish,
            measure_wait,
            update_install_supported,
            cliora_review_request,
            cliora_review_receipt,
            cliora_review_return,
            cliora_review_forget,
            cliora_review_sources,
            prepare_review_feedback,
            terminal_profiles,
            terminal_list,
            terminal_create,
            terminal_attach,
            terminal_restart,
            terminal_close,
            terminal_close_repo,
            set_terminal_prefs,
            terminal_write,
            terminal_resize,
            terminate_terminals,
            exit_guard::window_exit_guard,
            reset_preview,
            reset_branch,
            stash_branch,
            commit_template,
            line_history,
            resolve_revision,
            delete_remote_tag,
            worktree_prune_preview,
            worktree_prune,
            lock_worktree,
            unlock_worktree,
            export_patch,
            read_patch_file,
            apply_patch_preview,
            apply_patch,
            git_config_list,
            git_config_set,
            git_config_unset,
            detect_external_tools,
            set_external_tools,
            open_external_tool,
            tag_move,
            tag_push_force,
            tag_fetch,
            tag_verify,
            tag_changelog_export,
            cancel_job,
            compare_files_page,
            git_config_list_all,
            identity_profiles_get,
            identity_profiles_set,
            identity_profile_apply,
            ignore_file_read,
            ignore_file_write,
            ignored_tracked_files,
            untrack_paths,
            discard_backups_list,
            discard_backup_restore,
            save_review_markdown,
            git_activity_log,
            clear_git_activity_log,
            switch_branch_with_stash,
            restore_commit_file_preview,
            restore_commit_file,
            commit_worktree_file_diff,
            bisect_state,
            bisect_start,
            bisect_mark,
            bisect_reset,
            clean_preview,
            clean_untracked,
            set_keybindings,
            set_diff_algorithm,
            set_repo_autolinks,
            set_experimental_workbench,
            stash_count,
            stash_restore_file_preview,
            stash_restore_file,
            take_cli_launch
        ])
        .build(tauri::generate_context!())
        .expect("启动 Twiglane 失败");
    app.run(move |app_handle, event| {
        if focused(&event) {
            let _ = app_handle.emit("window-focused", ());
        }
        if blurred(&event) {
            let _ = app_handle.emit("window-blurred", ());
        }
        route_run_event(app_handle, &event, &shutdown_for_run);
    });
}

/// 已校验的 v2/v3 审查请求。前端只按 worktree_path 打开，不再自己解析一次链接。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ClioraReviewRequest {
    protocol_version: u8,
    workspace_id: Option<String>,
    repository_id: Option<String>,
    workspace_name: Option<String>,
    review_id: String,
    session_id: String,
    worktree_path: String,
    baseline: Option<String>,
}

/// 解析并校验 cliora 的 v2/v3 审查链接。不打开仓库、不读 Git、不落盘；校验通过的
/// reviewId → 工作树只在内存里暂存为待定。前端此时还没决定是否接受这条链接，
/// 要等 accepted 回执才成为返回时读取真实工作区状态的来源。
#[tauri::command]
fn cliora_review_request(
    sources: State<'_, cliora::ReviewSources>,
    url: String,
) -> Result<ClioraReviewRequest, AppError> {
    let request = cliora::parse_review_url(&url)?;
    sources.stage_request(&request)?;
    Ok(ClioraReviewRequest {
        protocol_version: request.protocol_version,
        workspace_id: request.workspace_id,
        repository_id: request.repository_id,
        workspace_name: request.workspace_name,
        review_id: request.review_id,
        session_id: request.session_id,
        worktree_path: request.worktree_path,
        baseline: request.baseline,
    })
}

/// 回送接收结果。accepted 为假时必须带协议里的稳定错误码。
///
/// 接受时把这条链接的待定记录提升为正式来源（同一 reviewId 已有正式来源时不覆盖）；
/// 拒绝时丢掉待定记录。被忽略、被拒绝或打开失败的链接因此不会改写当前审查的来源。
#[tauri::command(rename_all = "camelCase")]
fn cliora_review_receipt<R: Runtime>(
    app: AppHandle<R>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: String,
    session_id: String,
    accepted: bool,
    reason: Option<String>,
) -> Result<(), AppError> {
    let request = sources.request_for(&review_id, &session_id, false)?;
    let url = if accepted {
        let path = ops::canonical_existing(std::path::Path::new(&request.worktree_path))?;
        let url = cliora::source_event_url(&request, None, cliora::accepted_url(&review_id, &session_id)?)?;
        sources.accept_path(&review_id, &session_id, path.to_string_lossy().into_owned())?;
        url
    } else {
        let reason = reason.unwrap_or_else(|| "open_failed".to_string());
        let url = cliora::source_event_url(&request, None, cliora::rejected_url(&review_id, &session_id, &reason)?)?;
        sources.reject(&review_id, &session_id);
        url
    };
    // 回执只是告诉 cliora 结果，用户此刻要在 Twiglane 里审查：不把 cliora 切到前台。
    cliora::notify_cliora(&app, &url)
}

/// Hydrate the running process's bounded source state after a webview reload. No disk restore.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ClioraReviewSources {
    sources: Vec<cliora::ReviewSourceSnapshot>,
    expired_pending: usize,
}
#[tauri::command(rename_all = "camelCase")]
fn cliora_review_sources(sources: State<'_, cliora::ReviewSources>, reset_pending: Option<bool>) -> ClioraReviewSources {
    let expired_pending = if reset_pending == Some(true) { sources.expire_pending() } else { 0 };
    ClioraReviewSources { sources: sources.snapshots(), expired_pending }
}

/// Explicitly release a source; this does not close a repository or discard any draft.
#[tauri::command(rename_all = "camelCase")]
fn cliora_review_forget(sources: State<'_, cliora::ReviewSources>, review_id: String, session_id: String) -> Result<(), AppError> {
    sources.forget(&review_id, &session_id)
}

/// 准备 feedback-v1 交接：先核对来源、结果版本、工作树与任务起点，再把这一批意见写进
/// 私有一次性文件并回读核对，最后才打开只带标识与 digest 的深链。
///
/// 失败不打开 cliora、不写仓库、也不产生任何 Agent 操作；正文只留在文件里，不进 URL 与日志。
#[tauri::command(rename_all = "camelCase")]
fn prepare_review_feedback<R: Runtime>(
    app: AppHandle<R>,
    sources: State<'_, cliora::ReviewSources>,
    request: cliora_feedback::FeedbackRequest,
) -> Result<cliora_feedback::PreparedFeedback, AppError> {
    // 只有已被前端接受（真正打开过）的来源才能准备交接。
    let source = sources.request_for(&request.review_id, &request.session_id, true)?;
    let revision = sources
        .current_return_revision(&request.review_id, &request.session_id)
        .ok_or_else(|| AppError::new("source_expired", "审查来源已失效，请从 Cliora 重新发起。"))?;
    if request.result_revision != revision {
        return Err(AppError::new(
            "stale_result",
            "这批意见对应的结果版本已经变化，请重新读取任务后再准备。",
        ));
    }
    let root = ops::canonical_existing(std::path::Path::new(&request.worktree_path)).map_err(|_| {
        AppError::new(
            "feedback_source_mismatch",
            "意见来自的目录已经不可用，未打开 cliora。",
        )
    })?;
    if std::path::Path::new(&source.worktree_path) != root {
        return Err(AppError::new(
            "feedback_source_mismatch",
            "这批意见不属于当前打开的工作树，未打开 cliora。",
        ));
    }
    if source.baseline.as_deref() != Some(request.baseline_oid.as_str()) {
        return Err(AppError::new(
            "feedback_range_changed",
            "任务起点与这次审查的来源不一致，请重新读取任务。",
        ));
    }
    // 原生记录过的提交/合入结果必须是这批意见看到的 HEAD；否则旧意见已经不对应当前范围。
    if let Some(head) = sources.recorded_head(&request.review_id, &request.session_id) {
        if head != request.head_oid {
            return Err(AppError::new(
                "feedback_range_changed",
                "任务 HEAD 已经变化，这批意见已失效，请重新读取任务。",
            ));
        }
    }
    let feedback = cliora_feedback::Feedback {
        v: cliora_feedback::VERSION,
        feedback_id: uuid::Uuid::new_v4().to_string(),
        review_id: request.review_id,
        session_id: request.session_id,
        result_revision: request.result_revision,
        worktree_path: request.worktree_path,
        range_version: request.range_version,
        baseline_oid: request.baseline_oid,
        head_oid: request.head_oid,
        comments: request.comments,
        digest: String::new(),
    };
    let written = cliora_feedback::prepare(&cliora_feedback::feedback_dir(), feedback)?;
    let url = cliora_feedback::feedback_url(&written)?;
    cliora::open_checked_cliora(&app, &url)?;
    Ok(cliora_feedback::PreparedFeedback {
        feedback_id: written.feedback_id,
        digest: written.digest,
        comment_count: written.comments.len(),
        url,
    })
}

/// 返回后告诉前端这次实际发送的工作区状态，提示据此如实说明；uncommitted 只在读到时有值。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ClioraReturnSent {
    worktree_state: &'static str,
    uncommitted: Option<u32>,
}

/// 按审查来源工作树读一次真实 `git status`，返回未提交文件数。Git 不可用、非零退出或
/// 读不懂输出都返回 None（声明为 unknown），不当作干净。只读，不写仓库。
async fn cliora_uncommitted_files(backend: &Backend, worktree: &std::path::Path) -> Option<usize> {
    let git = ops::require_git(backend).await.ok()?;
    let root = ops::canonical_existing(worktree).ok()?;
    // Match open_repository's root requirement. Git must not walk up to a parent after .git disappears.
    if !root.join(".git").exists() { return None; }
    let (program, args) = crate::git::command::status_command(&git.path, &root);
    let scheduled = ops::run_git(
        backend,
        &ops::repo_key(&root),
        crate::git::schedule::JobKind::Read,
        crate::git::schedule::internal_request_id(),
        program,
        args,
        None,
    )
    .await
    .ok()?;
    if scheduled.output.exit_code != 0 {
        return None;
    }
    crate::git::parse::parse_status(&scheduled.output.stdout)
        .ok()
        .map(|snapshot| snapshot.files.len())
}

/// 回送返回事件：Git 结果必须匹配原生成功缓存，工作区状态按来源工作树重新读取真实 Git 状态
/// 填写（读不到就是 unknown）。不带原始 Git 输出；返回本身不写仓库。
#[tauri::command(rename_all = "camelCase")]
async fn cliora_review_return<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<Backend>>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: String,
    session_id: String,
    outcome: String,
    head_oid: Option<String>,
) -> Result<ClioraReturnSent, AppError> {
    let outcome = cliora::Outcome::parse(&outcome).ok_or_else(|| {
        AppError::new(
            cliora::INVALID_RECEIPT,
            "返回结果只能是 reviewed、committed 或 merged，未回送任何结果。",
        )
    })?;
    let request = sources.request_for(&review_id, &session_id, true)?;
    let actual = sources.snapshots().into_iter().find(|entry| entry.source.review_id == review_id).and_then(|entry| entry.result);
    let matches = match actual {
        Some(result) => result.outcome == outcome && Some(result.head_oid.as_str()) == head_oid.as_deref(),
        None => outcome == cliora::Outcome::Reviewed && head_oid.is_none(),
    };
    if !matches { return Err(AppError::new("source_result_changed", "来源的 Git 结果已变化或无法恢复，请重新选择来源后重试；未发送结果。")); }
    // Allocate on request entry, before async Git reads: a slow older request keeps its older revision.
    let revision = sources.next_result_revision(&review_id, &session_id)?;
    let uncommitted = cliora_uncommitted_files(state.inner(), std::path::Path::new(&request.worktree_path)).await;
    // A source explicitly closed during the read cannot send a late return.
    sources.request_for(&review_id, &session_id, true)?;
    let worktree_state = cliora::worktree_state_of(uncommitted);
    let declaration = cliora::ReviewReturn {
        review_id,
        session_id,
        outcome,
        head_oid,
        worktree_state,
        // 说明性元数据：只放应用版本这类短事实，cliora 保留但不据此改变 Git 结论。
        meta: vec![(
            "twiglane.version".to_string(),
            env!("CARGO_PKG_VERSION").to_string(),
        )],
    };
    let url = cliora::source_event_url(&request, Some(revision), cliora::returned_url(&declaration)?)?;
    sources.remember_return(revision, &declaration)?;
    cliora::open_in_cliora(&app, &url)?;
    Ok(ClioraReturnSent {
        worktree_state: worktree_state.as_str(),
        uncommitted: uncommitted.map(|count| u32::try_from(count).unwrap_or(u32::MAX)),
    })
}

/// 浅色 / 深色主题的底色，与 src/styles/tokens.css 的 `--bg` 保持一致。
const LIGHT_BACKGROUND: tauri::window::Color = tauri::window::Color(0xf0, 0xf1, 0xf3, 0xff);
const DARK_BACKGROUND: tauri::window::Color = tauri::window::Color(0x0b, 0x0c, 0x0e, 0xff);

/// 首帧前写入主题的脚本：页面脚本与样式加载前就把 `data-theme` 定好，
/// 并把用户选择交给前端作为初始值，避免 App 挂载时先回落到默认深色。
fn theme_boot_script(theme: Theme) -> String {
    let choice = match theme {
        Theme::Light => "light",
        Theme::Dark => "dark",
        Theme::System => "system",
    };
    format!(
        r#"(function () {{
  var choice = "{choice}";
  window.__TWIGLANE_INITIAL_THEME__ = choice;
  var resolved = choice;
  if (choice === "system") {{
    try {{ resolved = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"; }}
    catch (_) {{ resolved = "dark"; }}
  }}
  function apply() {{
    var root = document.documentElement;
    if (!root) return false;
    root.setAttribute("data-theme", resolved);
    return true;
  }}
  if (!apply()) {{
    var observer = new MutationObserver(function () {{ if (apply()) observer.disconnect(); }});
    observer.observe(document, {{ childList: true }});
  }}
}})();"#
    )
}

/// 按 tauri.conf.json 的 main 配置（`create: false`）创建主窗口，附带主题底色与首帧脚本。
fn create_main_window<R: Runtime>(app: &tauri::App<R>, theme: Theme) -> tauri::Result<()> {
    let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
    else {
        return Ok(());
    };
    let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
        .initialization_script(theme_boot_script(theme));
    let builder = match theme {
        Theme::Light => builder.background_color(LIGHT_BACKGROUND),
        Theme::Dark => builder.background_color(DARK_BACKGROUND),
        Theme::System => builder,
    };
    #[cfg(windows)]
    let builder = {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tauri::webview::PageLoadEvent;

        let shown = AtomicBool::new(false);
        builder.visible(false).on_page_load(move |window, page| {
            if page.event() != PageLoadEvent::Finished
                || page.url().scheme() == "about"
                || shown.swap(true, Ordering::Relaxed)
            {
                return;
            }
            if matches!(theme, Theme::System) {
                let background = match window.theme() {
                    Ok(tauri::Theme::Light) => LIGHT_BACKGROUND,
                    _ => DARK_BACKGROUND,
                };
                let _ = window.set_background_color(Some(background));
            }
            // 自绘标题栏负责显示菜单。隐藏原生菜单栏，保留它注册的快捷键。
            let _ = window.hide_menu();
            let _ = window.show();
            let _ = window.set_focus();
        })
    };
    builder.build()?;
    Ok(())
}

/// 通过链接唤起时把主窗口带到前台：先显示、取消最小化，再请求焦点。
pub(crate) fn bring_to_front<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        // 首次加载完成时会显示并聚焦窗口。此时到达的深链接照常交给前端处理。
        #[cfg(windows)]
        if matches!(window.is_visible(), Ok(false)) && matches!(window.is_minimized(), Ok(false)) {
            return;
        }
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Windows 的 scheme 统一由安装器登记，debug 和 release 启动都不覆盖，
/// 避免开发构建把正式版的 twiglane:// 入口劫持到 target/debug。
/// Linux 没有安装器负责登记，仍在运行期注册。失败只影响链接入口，不中断启动。
fn register_deep_link<R: Runtime>(app: &tauri::App<R>) {
    #[cfg(target_os = "linux")]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        if let Err(error) = app.deep_link().register_all() {
            eprintln!("cliora 审查 scheme 登记失败：{error}");
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
    }
}
fn install_menu<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    let search = MenuItem::with_id(app, "focus-search", "搜索仓库", true, Some("CmdOrCtrl+K"))?;
    let commit = MenuItem::with_id(
        app,
        "commit-local",
        "提交到本地",
        true,
        Some("CmdOrCtrl+Enter"),
    )?;
    // 系统编辑动作不进 menu_event_name，因此不会打开搜索，也不会提交。
    let undo = PredefinedMenuItem::undo(app, Some("撤销"))?;
    let redo = PredefinedMenuItem::redo(app, Some("重做"))?;
    let cut = PredefinedMenuItem::cut(app, Some("剪切"))?;
    let copy = PredefinedMenuItem::copy(app, Some("复制"))?;
    let paste = PredefinedMenuItem::paste(app, Some("粘贴"))?;
    let select_all = PredefinedMenuItem::select_all(app, Some("全选"))?;
    let edit = Submenu::with_id_and_items(
        app,
        "app-edit",
        "编辑",
        true,
        &[&undo, &redo, &cut, &copy, &paste, &select_all],
    )?;
    let menu = Menu::with_items(app, &[&search, &commit, &edit])?;
    app.set_menu(menu)?;
    app.on_menu_event(|app_handle, event| {
        let Some(name) = menu_event_name(event.id().0.as_str()) else {
            return;
        };
        let _ = app_handle.emit(name, ());
    });
    Ok(())
}

/// 只有搜索和提交是应用命令。编辑项的 id 落在这里会得到 None。
fn menu_event_name(id: &str) -> Option<&'static str> {
    match id {
        "focus-search" => Some("menu-search"),
        "commit-local" => Some("menu-commit"),
        _ => None,
    }
}

fn focused(event: &RunEvent) -> bool {
    matches!(
        event,
        RunEvent::WindowEvent {
            event: WindowEvent::Focused(true),
            ..
        }
    )
}

fn blurred(event: &RunEvent) -> bool {
    matches!(
        event,
        RunEvent::WindowEvent {
            event: WindowEvent::Focused(false),
            ..
        }
    )
}

#[cfg(test)]
mod menu_edit {
    use super::menu_event_name;

    #[test]
    fn system_edit_items_do_not_open_search_or_commit() {
        assert_eq!(menu_event_name("focus-search"), Some("menu-search"));
        assert_eq!(menu_event_name("commit-local"), Some("menu-commit"));
        for id in ["app-edit", "undo", "redo", "cut", "copy", "paste", "select_all"] {
            assert_eq!(menu_event_name(id), None, "{id}");
        }
    }
}

/// 草稿与终端都处理完才停止后端，确保确认期间仍能保存原工作区文件。
fn route_run_event(app: &AppHandle, event: &RunEvent, fallback: &Shutdown) {
    match event {
        RunEvent::WindowEvent {
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            if exit_guard::prevent(app) {
                api.prevent_close();
            } else {
                stop_backend(app, fallback);
            }
        }
        RunEvent::ExitRequested { api, .. } => {
            if exit_guard::prevent(app) {
                api.prevent_exit();
            } else {
                terminate_terminals_best_effort(app);
                stop_backend(app, fallback);
            }
        }
        RunEvent::WindowEvent {
            event: WindowEvent::Destroyed,
            ..
        }
        | RunEvent::Exit => {
            terminate_terminals_best_effort(app);
            stop_backend(app, fallback);
        }
        _ => {}
    }
}

/// 只以管理器记录的活动进程为准，不看前端面板是否展开。
fn active_terminals<R: Runtime>(app: &AppHandle<R>) -> Vec<TerminalActivity> {
    let mut sessions = app.try_state::<TerminalManager>().map_or_else(Vec::new, |manager| manager.active());
    if let Some(remote) = app.try_state::<Arc<remote_worktree::RemoteWorktrees>>() {
        sessions.extend(remote.active_terminals());
    }
    sessions
}

fn terminate_terminals_best_effort(app: &AppHandle) {
    if let Some(manager) = app.try_state::<TerminalManager>() {
        manager.shutdown();
    }
}

fn stop_backend(app: &AppHandle, fallback: &Shutdown) {
    if let Some(temps) = app.try_state::<Arc<external_tools::ExternalDiffTemps>>() {
        temps.clear();
    }
    if let Some(backend) = app.try_state::<Arc<Backend>>() {
        backend.watches.stop();
        backend.shutdown.cancel();
    } else {
        fallback.cancel();
    }
}

fn start_watch<R: Runtime>(app: &AppHandle<R>, backend: &Arc<Backend>, path: &str) -> bool {
    let watched = path.to_string();
    let backend_for_event = Arc::clone(backend);
    let app_for_event = app.clone();
    let degraded_backend = Arc::clone(backend);
    let degraded_app = app.clone();
    let degraded_path = watched.clone();
    backend
        .watches
        .watch(
            PathBuf::from(&watched),
            Arc::new(move |batch: crate::watch::ChangeBatch| {
                // 后台获取自身写入的远程跟踪引用不算外部变更：不推进代次、不发事件。
                let Some(generation) =
                    crate::git::sync::note_watch_batch(&backend_for_event, &watched, &batch)
                else {
                    return;
                };
                let _ = app_for_event.emit(
                    "repo-changed",
                    RepoChanged {
                        path: watched.clone(),
                        generation,
                        degraded: false,
                    },
                );
            }),
            Arc::new(move || {
                let generation = degraded_backend
                    .scheduler
                    .current_generation(&degraded_path);
                let _ = degraded_app.emit(
                    "repo-changed",
                    RepoChanged {
                        path: degraded_path.clone(),
                        generation,
                        degraded: true,
                    },
                );
            }),
        )
        .is_err()
}

#[tauri::command]
async fn detect_git(state: State<'_, Arc<Backend>>) -> Result<GitInfo, AppError> {
    ops::detect_git(state.inner()).await
}

#[tauri::command]
async fn set_git_executable(
    state: State<'_, Arc<Backend>>,
    path: String,
) -> Result<GitInfo, AppError> {
    ops::set_git_executable(state.inner(), &path).await
}

#[tauri::command]
async fn clear_git_executable(state: State<'_, Arc<Backend>>) -> Result<GitInfo, AppError> {
    ops::clear_git_executable(state.inner()).await
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsResponse {
    #[serde(flatten)]
    base: ops::AppSettings,
    keybindings: std::collections::BTreeMap<String, Option<String>>,
    diff_algorithm: crate::model::DiffAlgorithm,
    autolinks: std::collections::BTreeMap<String, Vec<crate::model::AutolinkRule>>,
    experimental_workbench: bool,
}

#[tauri::command]
async fn get_settings(state: State<'_, Arc<Backend>>) -> Result<SettingsResponse, AppError> {
    let mut base = ops::get_settings(state.inner()).await?;
    // R11：旧单槽位外部工具配置在读取视图层迁移为 tools + defaults（ops.rs 与远端 agent 共用，不在那里引用桌面模块）。
    base.external_tools = external_tools::migrate_legacy_config(base.external_tools);
    let keybindings = state.store.keybindings();
    let diff_algorithm = state.store.diff_algorithm();
    let autolinks = state.store.autolinks();
    let experimental_workbench = state.store.experimental_workbench();
    Ok(SettingsResponse {
        base,
        keybindings,
        diff_algorithm,
        autolinks,
        experimental_workbench,
    })
}

#[tauri::command(rename_all = "camelCase")]
async fn add_repository<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<Backend>>,
    path: String,
    request_id: u64,
) -> Result<OpenedRepository, AppError> {
    if let Some(temps) = app.try_state::<Arc<external_tools::ExternalDiffTemps>>() {
        temps.clear();
    }
    let backend = Arc::clone(state.inner());
    let mut opened = ops::add_repository(&backend, &path, request_id).await?;
    opened.watch_degraded = start_watch(&app, &backend, &opened.summary.path);
    Ok(opened)
}

#[tauri::command(rename_all = "camelCase")]
async fn create_repository<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<Backend>>,
    path: String,
    request_id: u64,
) -> Result<OpenedRepository, AppError> {
    if let Some(temps) = app.try_state::<Arc<external_tools::ExternalDiffTemps>>() {
        temps.clear();
    }
    let backend = Arc::clone(state.inner());
    let mut opened = ops::create_repository(&backend, &path, request_id).await?;
    opened.watch_degraded = start_watch(&app, &backend, &opened.summary.path);
    Ok(opened)
}

#[tauri::command(rename_all = "camelCase")]
async fn open_repository<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<Backend>>,
    path: String,
    request_id: u64,
) -> Result<OpenedRepository, AppError> {
    if let Some(temps) = app.try_state::<Arc<external_tools::ExternalDiffTemps>>() {
        temps.clear();
    }
    let backend = Arc::clone(state.inner());
    let mut opened = ops::open_repository(&backend, &path, request_id).await?;
    opened.watch_degraded = start_watch(&app, &backend, &opened.summary.path);
    Ok(opened)
}

#[tauri::command]
fn close_repository<R: Runtime>(app: AppHandle<R>, state: State<'_, Arc<Backend>>) {
    if let Some(temps) = app.try_state::<Arc<external_tools::ExternalDiffTemps>>() {
        temps.clear();
    }
    ops::close_repository(state.inner());
}

#[tauri::command]
fn forget_recent(
    state: State<'_, Arc<Backend>>,
    path: String,
) -> Result<Vec<RecentRepo>, AppError> {
    ops::forget_recent(state.inner(), &path)
}

#[tauri::command(rename_all = "camelCase")]
async fn refresh_status(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    ops::refresh_status(state.inner(), &path, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn load_diff(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    original: Option<String>,
    staged: bool,
    generation: u64,
    request_id: u64,
    offset: Option<u32>,
    limit: Option<u32>,
    context: Option<u32>,
    as_text: Option<bool>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<DiffResponse, AppError> {
    crate::git::changes::load_diff_with_options(
        state.inner(),
        &path,
        &relative,
        original.as_deref(),
        staged,
        generation,
        request_id,
        offset.unwrap_or(0),
        limit.unwrap_or(0),
        context.unwrap_or(3),
        as_text.unwrap_or(false),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn diff_context_lines(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    original: Option<String>,
    staged: bool,
    start_line: u32,
    count: u32,
    generation: u64,
    request_id: u64,
) -> Result<DiffContextSlice, AppError> {
    crate::git::changes::diff_context_lines(
        state.inner(),
        &path,
        &relative,
        original.as_deref(),
        staged,
        start_line,
        count,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn stage_files(
    state: State<'_, Arc<Backend>>,
    path: String,
    paths: Vec<String>,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::changes::stage_files(state.inner(), &path, &paths, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn unstage_files(
    state: State<'_, Arc<Backend>>,
    path: String,
    paths: Vec<String>,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::changes::unstage_files(state.inner(), &path, &paths, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn stage_hunks(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    original: Option<String>,
    staged: bool,
    hunks: Vec<u32>,
    snapshot: String,
    generation: u64,
    request_id: u64,
    context: Option<u32>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<StatusSnapshot, AppError> {
    crate::git::changes::stage_hunks_with_options(
        state.inner(),
        &path,
        &relative,
        original.as_deref(),
        staged,
        &hunks,
        &snapshot,
        generation,
        request_id,
        context.unwrap_or(3),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn stage_lines(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    original: Option<String>,
    staged: bool,
    lines: Vec<crate::model::DiffLineSelection>,
    snapshot: String,
    generation: u64,
    request_id: u64,
    context: Option<u32>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<StatusSnapshot, AppError> {
    crate::git::changes::stage_lines_with_options(
        state.inner(),
        &path,
        &relative,
        original.as_deref(),
        staged,
        &lines,
        &snapshot,
        generation,
        request_id,
        context.unwrap_or(3),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn discard_hunks(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    original: Option<String>,
    staged: bool,
    hunks: Vec<u32>,
    snapshot: String,
    generation: u64,
    request_id: u64,
    context: Option<u32>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<crate::git::changes::DiscardPatchResult, AppError> {
    crate::git::changes::discard_hunks_with_options(
        state.inner(),
        &path,
        &relative,
        original.as_deref(),
        staged,
        &hunks,
        &snapshot,
        generation,
        request_id,
        context.unwrap_or(3),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn discard_lines(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    original: Option<String>,
    staged: bool,
    lines: Vec<crate::model::DiffLineSelection>,
    snapshot: String,
    generation: u64,
    request_id: u64,
    context: Option<u32>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<crate::git::changes::DiscardPatchResult, AppError> {
    crate::git::changes::discard_lines_with_options(
        state.inner(),
        &path,
        &relative,
        original.as_deref(),
        staged,
        &lines,
        &snapshot,
        generation,
        request_id,
        context.unwrap_or(3),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn commit_changes(
    state: State<'_, Arc<Backend>>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: Option<String>,
    path: String,
    message: String,
    generation: u64,
    request_id: u64,
    options: Option<crate::model::CommitOptions>,
) -> Result<CommitResult, AppError> {
    let result = match options.filter(|opts| !opts.is_default()) {
        Some(opts) => {
            crate::git::changes::commit_index_with_options(
                state.inner(),
                &path,
                &message,
                &opts,
                generation,
                request_id,
            )
            .await?
        }
        None => {
            crate::git::changes::commit_index(state.inner(), &path, &message, generation, request_id)
                .await?
        }
    };
    sources.record_git_result(review_id.as_deref(), &path, cliora::Outcome::Committed, &result.oid);
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)]
async fn clone_repository<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<Backend>>,
    url: String,
    parent: String,
    name: String,
    credential: Option<crate::git::credential::HttpCredential>,
    request_id: u64,
    recurse_submodules: Option<bool>,
) -> Result<CloneResult, AppError> {
    let backend = Arc::clone(state.inner());
    let mut cloned = crate::git::sync::clone_repository_with_submodules(
        &backend,
        &url,
        &parent,
        &name,
        credential.as_ref(),
        request_id,
        recurse_submodules == Some(true),
    )
    .await?;
    cloned.opened.watch_degraded = start_watch(&app, &backend, &cloned.opened.summary.path);
    Ok(cloned)
}

#[tauri::command(rename_all = "camelCase")]
async fn remote_state(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    crate::git::sync::remote_state(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn add_remote(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    url: String,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    crate::git::sync::add_remote(state.inner(), &path, &name, &url, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn set_remote_url(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    url: String,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    crate::git::sync::set_remote_url(state.inner(), &path, &name, &url, generation, request_id)
        .await
}

#[tauri::command(rename_all = "camelCase")]
async fn rename_remote(
    state: State<'_, Arc<Backend>>,
    path: String,
    old_name: String,
    new_name: String,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    crate::git::sync::rename_remote(state.inner(), &path, &old_name, &new_name, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn remove_remote_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::RemoteRemovePreview, AppError> {
    crate::git::sync::remove_remote_preview(state.inner(), &path, &name, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn remove_remote(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    expected_branches: Vec<String>,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    crate::git::sync::remove_remote(state.inner(), &path, &name, &expected_branches, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn set_remote_push_url(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    url: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    crate::git::sync::set_remote_push_url(state.inner(), &path, &name, url.as_deref(), generation, request_id).await
}

/// `background` 为真是后台自动获取：不接受凭据（认证失败不会进入登录流程），
/// 同步操作在途时返回 `busy_skipped` 跳过本轮。
#[tauri::command(rename_all = "camelCase")]
async fn fetch_remote(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
    background: Option<bool>,
) -> Result<crate::git::sync::BackgroundFetched, AppError> {
    if background == Some(true) {
        return crate::git::sync::fetch_remote_background(state.inner(), &path, generation, request_id).await;
    }
    // 手动获取没有 fetchedGeneration，序列化结果与 StatusSnapshot 相同。
    let snapshot = crate::git::sync::fetch_remote(state.inner(), &path, generation, request_id, credential.as_ref()).await?;
    Ok(crate::git::sync::BackgroundFetched { snapshot, fetched_generation: None })
}

/// 只读：顶层子模块与状态（未初始化、已检出、指针不同、冲突）。
#[tauri::command(rename_all = "camelCase")]
async fn submodule_list(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::SubmoduleList, AppError> {
    crate::git::submodule::submodule_list(state.inner(), &path, generation, request_id).await
}

/// 初始化并更新所选子模块：可取消（cancel_remote），HTTP(S) 认证失败后可带一次性凭据重试。
#[tauri::command(rename_all = "camelCase")]
async fn submodule_update(
    state: State<'_, Arc<Backend>>,
    path: String,
    paths: Vec<String>,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    crate::git::sync::submodule_update(state.inner(), &path, &paths, generation, request_id, credential.as_ref()).await
}

#[tauri::command(rename_all = "camelCase")]
async fn fetch_branches(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<BranchState, AppError> {
    crate::git::sync::fetch_branches(state.inner(), &path, generation, request_id, credential.as_ref()).await
}

#[tauri::command(rename_all = "camelCase")]
async fn batch_sync_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    fetch: bool,
    request_id: u64,
) -> Result<crate::git::batch::BatchSyncPreview, AppError> {
    crate::git::batch::preview(state.inner(), &path, fetch, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn batch_sync_apply(
    state: State<'_, Arc<Backend>>,
    path: String,
    fetch: bool,
    token: String,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::batch::apply(state.inner(), &path, fetch, &token, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn pull_fast_forward(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    crate::git::sync::pull_fast_forward(state.inner(), &path, generation, request_id, credential.as_ref()).await
}

#[tauri::command(rename_all = "camelCase")]
async fn push_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    crate::git::sync::push_branch(state.inner(), &path, generation, request_id, credential.as_ref()).await
}

#[tauri::command(rename_all = "camelCase")]
async fn push_to_remote(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    crate::git::sync::push_to_remote(state.inner(), &path, &remote, generation, request_id, credential.as_ref()).await
}

#[tauri::command(rename_all = "camelCase")]
async fn force_push_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::ForcePushPreview, AppError> {
    crate::git::sync::force_push_preview(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn force_push_with_lease(
    state: State<'_, Arc<Backend>>,
    path: String,
    expected_oid: String,
    expected_head: Option<String>,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    crate::git::sync::force_push_with_lease(
        state.inner(),
        &path,
        &expected_oid,
        expected_head.as_deref(),
        generation,
        request_id,
        credential.as_ref(),
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn pull_config_hint(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::PullConfigHint, AppError> {
    crate::git::sync::pull_config_hint(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn track_remote_as(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote_branch: String,
    local: String,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::track_remote_as(
        state.inner(),
        &path,
        &remote_branch,
        &local,
        generation,
        request_id,
    )
    .await
}

/// `background` 为真时只取消这个仓库正在进行的后台自动获取；没有后台获取在途时不做任何事，
/// 不会打断用户自己发起的远程操作。
#[tauri::command]
fn cancel_remote(state: State<'_, Arc<Backend>>, path: String, background: Option<bool>) -> Result<(), AppError> {
    if background == Some(true) {
        return crate::git::sync::cancel_background_fetch(state.inner(), &path).map(|_| ());
    }
    crate::git::sync::cancel_remote(state.inner(), &path)
}

#[tauri::command]
async fn repo_heads(paths: Vec<String>) -> Result<Vec<crate::git::heads::RepoHead>, AppError> {
    tauri::async_runtime::spawn_blocking(move || crate::git::heads::repo_heads(&paths))
        .await
        .map_err(|_| AppError::new("cancelled", "读取仓库分支已中断。"))
}

/// worktree 总览：从最近仓库解析主仓库、枚举附属工作区并逐项读取真实状态。
/// 只读、不 fetch；单项失败只影响该项。前端另起请求，不阻塞搜索与切换。
#[tauri::command(rename_all = "camelCase")]
async fn worktree_overview(
    state: State<'_, Arc<Backend>>,
    paths: Vec<String>,
    request_id: u64,
) -> Result<crate::git::heads::WorktreeOverview, AppError> {
    crate::git::heads::worktree_overview(state.inner(), &paths, request_id).await
}

/// 后台标签轻量状态轮询：仅读取传入路径本身的真实状态，跳过 `git worktree list` 枚举。
/// 只读、不 fetch；单项失败只影响该项。
#[tauri::command(rename_all = "camelCase")]
async fn tab_status_poll(
    state: State<'_, Arc<Backend>>,
    paths: Vec<String>,
    request_id: Option<u64>,
) -> Result<crate::git::heads::WorktreeOverview, AppError> {
    let request_id = request_id.unwrap_or_else(crate::git::schedule::internal_request_id);
    crate::git::heads::tab_status_poll(state.inner(), &paths, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn remove_worktree(
    state: State<'_, Arc<Backend>>,
    path: String,
    force: bool,
    request_id: u64,
    main_path: Option<String>,
) -> Result<Vec<RecentRepo>, AppError> {
    crate::git::worktree::remove_worktree_with_main(
        state.inner(),
        &path,
        force,
        request_id,
        main_path.as_deref(),
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn worktree_branch_plan(
    state: State<'_, Arc<Backend>>,
    path: String,
) -> Result<crate::git::worktree::WorktreeBranchPlan, AppError> {
    crate::git::worktree::worktree_branch_plan(state.inner(), &path).await
}

#[tauri::command(rename_all = "camelCase")]
async fn remove_worktree_with_branches(
    state: State<'_, Arc<Backend>>,
    path: String,
    force: bool,
    delete_branch: bool,
    delete_remote: bool,
    request_id: u64,
) -> Result<crate::git::worktree::WorktreeRemoval, AppError> {
    crate::git::worktree::remove_worktree_with_branches(state.inner(), &path, force, delete_branch, delete_remote, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn publish_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    crate::git::sync::publish_branch(state.inner(), &path, &remote, generation, request_id, credential.as_ref()).await
}

#[tauri::command(rename_all = "camelCase")]
async fn associate_upstream(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::sync::associate_upstream(state.inner(), &path, &remote, generation, request_id)
        .await
}

#[tauri::command(rename_all = "camelCase")]
async fn set_upstream(
    state: State<'_, Arc<Backend>>,
    path: String,
    upstream: String,
    create: Option<bool>,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    if create == Some(true) {
        return crate::git::sync::create_upstream(state.inner(), &path, &upstream, generation, request_id).await;
    }
    crate::git::sync::set_upstream(state.inner(), &path, &upstream, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn commit_and_push(
    state: State<'_, Arc<Backend>>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: Option<String>,
    path: String,
    message: String,
    generation: u64,
    request_id: u64,
    options: Option<crate::model::CommitOptions>,
) -> Result<CommitPushReport, AppError> {
    let report = match options.filter(|opts| !opts.is_default()) {
        Some(opts) => {
            crate::git::sync::commit_and_push_with_options(
                state.inner(),
                &path,
                &message,
                &opts,
                generation,
                request_id,
            )
            .await?
        }
        None => {
            crate::git::sync::commit_and_push(state.inner(), &path, &message, generation, request_id)
                .await?
        }
    };
    if report.committed { sources.record_git_result(review_id.as_deref(), &path, cliora::Outcome::Committed, &report.oid); }
    Ok(report)
}

#[tauri::command(rename_all = "camelCase")]
async fn file_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    source: crate::git::preview::PreviewSource,
    generation: u64,
    download: bool,
) -> Result<crate::git::preview::FilePreview, AppError> {
    crate::git::preview::file_preview(state.inner(), &path, &source, generation, download).await
}

#[tauri::command(rename_all = "camelCase")]
async fn repository_directory(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    include_ignored: bool,
    generation: u64,
    request_id: u64,
) -> Result<RepositoryDirectory, AppError> {
    crate::git::files::repository_directory(
        state.inner(),
        &path,
        &relative,
        include_ignored,
        generation,
        request_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn repository_document(
    state: State<'_, Arc<Backend>>,
    path: String,
    source: crate::git::document::DocumentSource,
    generation: u64,
    request_id: u64,
    mode: String,
    offset: u64,
    limit: Option<usize>,
    expected_version: Option<String>,
) -> Result<crate::git::document::RepositoryDocument, AppError> {
    crate::git::document::repository_document(
        state.inner(),
        &path,
        &source,
        generation,
        request_id,
        &mode,
        offset,
        limit,
        expected_version.as_deref(),
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn document_resource(
    state: State<'_, Arc<Backend>>,
    path: String,
    source: crate::git::document::DocumentSource,
    generation: u64,
    request_id: u64,
) -> Result<crate::git::preview::FilePreview, AppError> {
    crate::git::document::document_resource(state.inner(), &path, &source, generation, request_id)
        .await
}

#[tauri::command(rename_all = "camelCase")]
async fn open_document_url(app: AppHandle, url: String) -> Result<(), AppError> {
    use tauri_plugin_opener::OpenerExt;
    let url = crate::git::document::validate_web_url(&url)?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|_| AppError::new("document_url", "无法打开系统浏览器。"))
}

#[tauri::command(rename_all = "camelCase")]
async fn document_remote_image(
    state: State<'_, Arc<Backend>>,
    url: String,
    request_id: u64,
) -> Result<crate::git::preview::FilePreview, AppError> {
    crate::git::document::document_remote_image(state.inner(), &url, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
fn cancel_document_resources(request_id: u64) {
    crate::git::document::cancel_document_resources(request_id);
}

#[tauri::command(rename_all = "camelCase")]
async fn repository_file_content(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    offset: u64,
    limit: Option<usize>,
    generation: u64,
    request_id: u64,
) -> Result<RepositoryFileContent, AppError> {
    crate::git::files::repository_file_content(
        state.inner(),
        &path,
        &relative,
        offset,
        limit,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn repository_edit_snapshot(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    generation: u64,
    request_id: u64,
) -> Result<RepositoryEditSnapshot, AppError> {
    crate::git::files::repository_edit_snapshot(
        state.inner(),
        &path,
        &relative,
        generation,
        request_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn repository_edit_save(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    expected_digest: String,
    content: String,
    generation: u64,
    request_id: u64,
) -> Result<RepositoryEditSnapshot, AppError> {
    crate::git::files::repository_edit_save(
        state.inner(),
        &path,
        &relative,
        &expected_digest,
        &content,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn repository_create_entry(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    kind: crate::git::files::RepositoryCreateEntryKind,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::files::repository_create_entry(
        state.inner(),
        &path,
        &relative,
        kind,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn repository_copy_entry(
    state: State<'_, Arc<Backend>>,
    path: String,
    source: String,
    target: String,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::files::repository_copy_entry(
        state.inner(),
        &path,
        &source,
        &target,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn repository_move_entry(
    state: State<'_, Arc<Backend>>,
    path: String,
    source: String,
    target: String,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::files::repository_move_entry(
        state.inner(),
        &path,
        &source,
        &target,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn repository_delete_entry(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::files::repository_delete_entry(
        state.inner(),
        &path,
        &relative,
        generation,
        request_id,
    )
    .await
}
/// 删除命令（含单条）：权限与参数形状一致，只多一个 `relatives` 数组与显式的 `permanent` 落点。
/// `permanent` 为假时进系统回收站；为真时才是不可恢复的永久删除，绝不降级、绝不隐式切换。
#[tauri::command(rename_all = "camelCase")]
async fn repository_delete_entries(
    state: State<'_, Arc<Backend>>,
    path: String,
    relatives: Vec<String>,
    permanent: bool,
    generation: u64,
    request_id: u64,
) -> Result<BatchDeleteResult, AppError> {
    let mode = if permanent {
        crate::git::files::DeleteMode::Permanent
    } else {
        crate::git::files::DeleteMode::Trash
    };
    crate::git::files::repository_delete_entries(
        state.inner(),
        &path,
        &relatives,
        mode,
        generation,
        request_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn repository_path_search(
    state: State<'_, Arc<Backend>>,
    path: String,
    query: String,
    directory: Option<String>,
    include_ignored: bool,
    limit: Option<usize>,
    generation: u64,
    request_id: u64,
) -> Result<RepositoryPathSearch, AppError> {
    crate::git::files::repository_path_search(
        state.inner(),
        &path,
        &query,
        directory.as_deref(),
        include_ignored,
        limit,
        generation,
        request_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn repository_content_search(
    state: State<'_, Arc<Backend>>,
    path: String,
    query: String,
    scope: RepositorySearchScope,
    include_ignored: bool,
    limit: Option<usize>,
    generation: u64,
    request_id: u64,
) -> Result<RepositoryContentSearch, AppError> {
    crate::git::files::repository_content_search(
        state.inner(),
        &path,
        &query,
        scope,
        include_ignored,
        limit,
        generation,
        request_id,
    )
    .await
}

/// 只读任务范围：起点提交 → HEAD → 索引 → 工作区（含未跟踪文件）的最终净差异。
#[tauri::command(rename_all = "camelCase")]
async fn task_review(
    state: State<'_, Arc<Backend>>,
    path: String,
    baseline: String,
    generation: u64,
    request_id: u64,
    include_commits: Option<bool>,
) -> Result<crate::model::TaskReview, AppError> {
    crate::git::task::task_review(
        state.inner(), &path, &baseline, generation, request_id, include_commits.unwrap_or(true),
    ).await
}

/// 只读单文件任务差异：必须带上任务快照的完整起点与 HEAD。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn load_task_diff(
    state: State<'_, Arc<Backend>>,
    path: String,
    baseline: String,
    head: String,
    relative: String,
    original: Option<String>,
    generation: u64,
    request_id: u64,
    offset: Option<u32>,
    limit: Option<u32>,
    context: Option<u32>,
    as_text: Option<bool>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<DiffResponse, AppError> {
    crate::git::task::load_task_diff_with_options(
        state.inner(),
        &path,
        &baseline,
        &head,
        &relative,
        original.as_deref(),
        generation,
        request_id,
        offset.unwrap_or(0),
        limit.unwrap_or(0),
        context.unwrap_or(3),
        as_text.unwrap_or(false),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

/// 单条任务路径的只读快照确认：token 只在完整确认这条路径的净内容时产生。
#[tauri::command(rename_all = "camelCase")]
async fn task_review_token(
    state: State<'_, Arc<Backend>>,
    path: String,
    baseline: String,
    head: String,
    relative: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::TaskReviewToken, AppError> {
    crate::git::task::task_review_token(
        state.inner(),
        &path,
        &baseline,
        &head,
        &relative,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn branch_list(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::BranchListing, AppError> {
    crate::git::sync::branch_list(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn branch_tracking(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::BranchTracking, AppError> {
    crate::git::sync::branch_tracking(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn update_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::update_branch(state.inner(), &path, &name, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn push_local_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::push_local_branch(state.inner(), &path, &name, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn branch_state(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::branch_state(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn create_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::create_branch(state.inner(), &path, &name, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn create_branch_from(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    start: String,
    checkout: bool,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::create_branch_from(
        state.inner(),
        &path,
        &name,
        &start,
        checkout,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)]
async fn create_worktree(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: Option<String>,
    start: String,
    parent: String,
    directory: String,
    generation: u64,
    request_id: u64,
    mode: Option<crate::model::WorktreeCreateMode>,
) -> Result<crate::model::CreatedWorktree, AppError> {
    let mode = mode.unwrap_or_default();
    if mode == crate::model::WorktreeCreateMode::NewBranch {
        if let Some(branch_name) = name.as_deref() {
            return crate::git::sync::create_worktree(
                state.inner(),
                &path,
                branch_name,
                &start,
                &parent,
                &directory,
                generation,
                request_id,
            )
            .await;
        }
    }
    crate::git::sync::create_worktree_with_mode(
        state.inner(),
        &path,
        mode,
        name.as_deref(),
        &start,
        &parent,
        &directory,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn rename_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    old: String,
    new: String,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::rename_branch(state.inner(), &path, &old, &new, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn reveal_path(path: String, relative: String) -> Result<(), AppError> {
    crate::git::workspace::reveal_path(&path, &relative)
}

#[tauri::command(rename_all = "camelCase")]
async fn open_path(path: String, relative: String) -> Result<(), AppError> {
    crate::git::workspace::open_path(&path, &relative)
}

#[tauri::command(rename_all = "camelCase")]
async fn ignore_path(
    state: State<'_, Arc<Backend>>,
    path: String,
    pattern: String,
    local: bool,
    generation: u64,
    request_id: u64,
) -> Result<IgnoreOutcome, AppError> {
    let written = crate::git::workspace::ignore_path(
        state.inner(),
        &path,
        &pattern,
        local,
        generation,
        request_id,
    )
    .await?;
    let snapshot = ops::refresh_status(
        state.inner(),
        &path,
        written.generation,
        crate::git::schedule::internal_request_id(),
    )
    .await?;
    Ok(IgnoreOutcome {
        snapshot,
        note: written.note,
    })
}

#[tauri::command(rename_all = "camelCase")]
async fn switch_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::switch_branch(state.inner(), &path, &name, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn delete_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    confirm_unmerged: bool,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    crate::git::sync::delete_branch(
        state.inner(),
        &path,
        &name,
        confirm_unmerged,
        generation,
        request_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn delete_remote_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    name: String,
    confirm: bool,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<BranchState, AppError> {
    crate::git::sync::delete_remote_branch(
        state.inner(),
        &path,
        &remote,
        &name,
        confirm,
        generation,
        request_id,
        credential.as_ref(),
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn tag_state(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    crate::git::tags::tag_state(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn tag_range(
    state: State<'_, Arc<Backend>>,
    path: String,
    head_oid: String,
    base_oid: Option<String>,
    offset: u32,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::TagRange, AppError> {
    crate::git::tags::tag_range(
        state.inner(),
        &path,
        &head_oid,
        base_oid.as_deref(),
        offset,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn tag_remote_state(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
) -> Result<Vec<RemoteTag>, AppError> {
    crate::git::tags::tag_remote_state(state.inner(), &path, &remote).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn create_tag(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    target: String,
    message: String,
    generation: u64,
    request_id: u64,
    sign: Option<bool>,
) -> Result<TagState, AppError> {
    if sign == Some(true) {
        crate::git::tags::create_tag_with_options(
            state.inner(),
            &path,
            &name,
            &target,
            &message,
            true,
            generation,
            request_id,
        )
        .await
    } else {
        crate::git::tags::create_tag(
            state.inner(),
            &path,
            &name,
            &target,
            &message,
            generation,
            request_id,
        )
        .await
    }
}

#[tauri::command(rename_all = "camelCase")]
async fn delete_tag(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    crate::git::tags::delete_tag(state.inner(), &path, &name, confirm, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn push_tag(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    name: String,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<TagState, AppError> {
    if credential.is_some() {
        crate::git::tags::push_tag_with_credential(
            state.inner(),
            &path,
            &remote,
            &name,
            generation,
            request_id,
            credential.as_ref(),
        )
        .await
    } else {
        crate::git::tags::push_tag(state.inner(), &path, &remote, &name, generation, request_id)
            .await
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn history_page(
    state: State<'_, Arc<Backend>>,
    path: String,
    query: String,
    offset: u32,
    generation: u64,
    request_id: u64,
    scope: Option<String>,
    author: Option<String>,
    since: Option<i64>,
    until: Option<i64>,
    path_filter: Option<String>,
    pickaxe: Option<String>,
    pickaxe_regex: Option<bool>,
    grep_regex: Option<bool>,
    case_sensitive: Option<bool>,
    first_parent: Option<bool>,
    no_merges: Option<bool>,
    branches: Option<Vec<String>>,
) -> Result<HistoryPage, AppError> {
    let request = crate::git::history::HistoryRequest {
        query,
        offset,
        scope: scope.unwrap_or_else(|| "current".to_string()),
        author: author.unwrap_or_default(),
        since,
        until,
        path: path_filter.unwrap_or_default(),
    };
    let options = crate::git::history::HistoryOptions {
        pickaxe,
        pickaxe_regex: pickaxe_regex.unwrap_or(false),
        grep_regex: grep_regex.unwrap_or(false),
        case_sensitive: case_sensitive.unwrap_or(false),
        first_parent: first_parent.unwrap_or(false),
        no_merges: no_merges.unwrap_or(false),
        branches: branches.unwrap_or_default(),
    };
    if options == crate::git::history::HistoryOptions::default() {
        crate::git::history::history_page(state.inner(), &path, &request, generation, request_id)
            .await
    } else {
        crate::git::history::history_page_with_options(
            state.inner(),
            &path,
            &request,
            &options,
            generation,
            request_id,
        )
        .await
    }
}

#[tauri::command(rename_all = "camelCase")]
async fn commit_detail(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    parent: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<CommitDetail, AppError> {
    crate::git::history::commit_detail(
        state.inner(),
        &path,
        &oid,
        parent.as_deref(),
        generation,
        request_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn commit_file_diff(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    parent: Option<String>,
    relative: String,
    generation: u64,
    request_id: u64,
    offset: Option<u32>,
    limit: Option<u32>,
    context: Option<u32>,
    as_text: Option<bool>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<DiffResponse, AppError> {
    crate::git::history::commit_file_diff_with_options(
        state.inner(),
        &path,
        &oid,
        parent.as_deref(),
        &relative,
        generation,
        request_id,
        offset.unwrap_or(0),
        limit.unwrap_or(0),
        context.unwrap_or(3),
        as_text.unwrap_or(false),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn compare_file_diff(
    state: State<'_, Arc<Backend>>,
    path: String,
    base: String,
    head: String,
    relative: String,
    generation: u64,
    request_id: u64,
    offset: Option<u32>,
    limit: Option<u32>,
    context: Option<u32>,
    as_text: Option<bool>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<DiffResponse, AppError> {
    crate::git::history::compare_file_diff_with_options(
        state.inner(),
        &path,
        &base,
        &head,
        &relative,
        generation,
        request_id,
        offset.unwrap_or(0),
        limit.unwrap_or(0),
        context.unwrap_or(3),
        as_text.unwrap_or(false),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn compare_files(
    state: State<'_, Arc<Backend>>,
    path: String,
    base: Option<String>,
    head: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::CompareFiles, AppError> {
    crate::git::history::compare_files(
        state.inner(),
        &path,
        base.as_deref(),
        &head,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn commit_branches(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::CommitBranches, AppError> {
    crate::git::history::commit_branches(state.inner(), &path, &oid, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn file_history(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    offset: u32,
    generation: u64,
    request_id: u64,
    scope: Option<String>,
    author: Option<String>,
    since: Option<i64>,
    until: Option<i64>,
    query: Option<String>,
) -> Result<FileHistoryPage, AppError> {
    let request = crate::git::history::HistoryRequest {
        query: query.unwrap_or_default(),
        offset,
        scope: scope.unwrap_or_else(|| "current".to_string()),
        author: author.unwrap_or_default(),
        since,
        until,
        path: String::new(),
    };
    crate::git::history::file_history(
        state.inner(),
        &path,
        &relative,
        &request,
        generation,
        request_id,
    )
    .await
}

/// 逐行追溯：只读，追溯当前工作区里这个文件的每一行。
#[tauri::command(rename_all = "camelCase")]
async fn file_blame(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::FileBlame, AppError> {
    crate::git::blame::file_blame(state.inner(), &path, &relative, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn blame_view(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    revision: Option<String>,
    options: Option<crate::model::BlameOptions>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::BlameView, AppError> {
    crate::git::blame::blame_view(
        state.inner(),
        &path,
        &relative,
        revision.as_deref(),
        options.unwrap_or_default(),
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn cherry_pick_commits(
    state: State<'_, Arc<Backend>>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: Option<String>,
    path: String,
    oids: Vec<String>,
    generation: u64,
    request_id: u64,
) -> Result<CherryPickOutcome, AppError> {
    let result = crate::git::resolve::cherry_pick_commits(state.inner(), &path, &oids, generation, request_id).await?;
    if result.created > 0 { if let Some(oid) = result.head_oid.as_deref() { sources.record_git_result(review_id.as_deref(), &path, cliora::Outcome::Committed, oid); } }
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)]
async fn revert_commits(
    state: State<'_, Arc<Backend>>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: Option<String>,
    path: String,
    oids: Vec<String>,
    expected_head: String,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<RevertOutcome, AppError> {
    let result = crate::git::resolve::revert_commits(
        state.inner(),
        &path,
        &oids,
        &expected_head,
        confirm,
        generation,
        request_id,
    ).await?;
    if result.wrote && result.created > 0 { if let Some(oid) = result.head_oid.as_deref() { sources.record_git_result(review_id.as_deref(), &path, cliora::Outcome::Committed, oid); } }
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
async fn checkout_commit(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    crate::git::resolve::checkout_commit(state.inner(), &path, &oid, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn stash_state(
    state: State<'_, Arc<Backend>>,
    path: String,
    include_untracked: bool,
    generation: u64,
    request_id: u64,
    staged_only: Option<bool>,
    keep_index: Option<bool>,
    paths: Option<Vec<String>>,
) -> Result<StashState, AppError> {
    let options = crate::model::StashOptions {
        include_untracked,
        staged_only: staged_only.unwrap_or(false),
        keep_index: keep_index.unwrap_or(false),
        paths: paths.unwrap_or_default(),
    };
    if !options.staged_only && !options.keep_index && options.paths.is_empty() {
        crate::git::history::stash_state(
            state.inner(),
            &path,
            include_untracked,
            generation,
            request_id,
        )
        .await
    } else {
        crate::git::history::stash_state_with_options(
            state.inner(),
            &path,
            &options,
            generation,
            request_id,
        )
        .await
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn save_stash(
    state: State<'_, Arc<Backend>>,
    path: String,
    include_untracked: bool,
    message: String,
    generation: u64,
    request_id: u64,
    staged_only: Option<bool>,
    keep_index: Option<bool>,
    paths: Option<Vec<String>>,
) -> Result<StashSaveResult, AppError> {
    let options = crate::model::StashOptions {
        include_untracked,
        staged_only: staged_only.unwrap_or(false),
        keep_index: keep_index.unwrap_or(false),
        paths: paths.unwrap_or_default(),
    };
    if !options.staged_only && !options.keep_index && options.paths.is_empty() {
        crate::git::history::save_stash(
            state.inner(),
            &path,
            include_untracked,
            &message,
            generation,
            request_id,
        )
        .await
    } else {
        crate::git::history::save_stash_with_options(
            state.inner(),
            &path,
            &options,
            &message,
            generation,
            request_id,
        )
        .await
    }
}

#[tauri::command(rename_all = "camelCase")]
async fn apply_stash(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    generation: u64,
    request_id: u64,
) -> Result<StashApplyResult, AppError> {
    crate::git::history::apply_stash(state.inner(), &path, &oid, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn stash_detail(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    generation: u64,
    request_id: u64,
) -> Result<StashDetail, AppError> {
    crate::git::history::stash_detail(state.inner(), &path, &oid, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn stash_file_diff(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    relative: String,
    original: Option<String>,
    untracked: bool,
    generation: u64,
    request_id: u64,
    offset: Option<u32>,
    limit: Option<u32>,
    context: Option<u32>,
    as_text: Option<bool>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<DiffResponse, AppError> {
    crate::git::history::stash_file_diff_with_options(
        state.inner(),
        &path,
        &oid,
        &relative,
        original.as_deref(),
        untracked,
        generation,
        request_id,
        offset.unwrap_or(0),
        limit.unwrap_or(0),
        context.unwrap_or(3),
        as_text.unwrap_or(false),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

/// R4：工作台轻量储藏计数（只执行 `git stash list`，不扫描工作区）。
#[tauri::command(rename_all = "camelCase")]
async fn stash_count(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::StashCountResult, AppError> {
    crate::git::history::stash_count(state.inner(), &path, generation, request_id).await
}

/// R4：储藏单文件恢复到工作区的只读预览（不写磁盘、索引或 HEAD，不删除原储藏）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn stash_restore_file_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    relative: String,
    untracked: bool,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::StashRestoreFilePreview, AppError> {
    crate::git::history::stash_restore_file_preview(
        state.inner(),
        &path,
        &oid,
        &relative,
        untracked,
        generation,
        request_id,
    )
    .await
}

/// R4：储藏单文件恢复到工作区（写锁内核验进行中操作与冲突，保留原储藏，不修改索引与 HEAD）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn stash_restore_file(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    relative: String,
    untracked: bool,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::StashRestoreFileResult, AppError> {
    crate::git::history::stash_restore_file(
        state.inner(),
        &path,
        &oid,
        &relative,
        untracked,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn pop_stash(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    generation: u64,
    request_id: u64,
) -> Result<StashApplyResult, AppError> {
    crate::git::history::pop_stash(state.inner(), &path, &oid, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn merge_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    source: String,
    target: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<MergePreview, AppError> {
    crate::git::resolve::merge_preview(
        state.inner(),
        &path,
        &source,
        target.as_deref(),
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)]
async fn start_merge(
    state: State<'_, Arc<Backend>>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: Option<String>,
    path: String,
    source: String,
    target: Option<String>,
    mode: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<MergeSession, AppError> {
    let result = crate::git::resolve::start_merge(
        state.inner(),
        &path,
        &source,
        target.as_deref(),
        mode.as_deref(),
        generation,
        request_id,
    ).await?;
    if result.fast_forwarded || result.rebased { if let Some(oid) = result.head_oid.as_deref() { sources.record_git_result(review_id.as_deref(), &path, cliora::Outcome::Merged, oid); } }
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
async fn merge_session(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<MergeSession, AppError> {
    crate::git::resolve::merge_session(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn conflict_view(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    generation: u64,
    request_id: u64,
) -> Result<ConflictView, AppError> {
    crate::git::resolve::conflict_view(state.inner(), &path, &relative, generation, request_id)
        .await
}

#[tauri::command(rename_all = "camelCase")]
async fn resolve_conflict(
    state: State<'_, Arc<Backend>>,
    path: String,
    relative: String,
    choice: String,
    content: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<MergeSession, AppError> {
    crate::git::resolve::resolve_conflict(
        state.inner(),
        &path,
        &relative,
        &choice,
        content,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn complete_merge(
    state: State<'_, Arc<Backend>>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: Option<String>,
    path: String,
    message: String,
    generation: u64,
    request_id: u64,
) -> Result<MergeComplete, AppError> {
    let done = crate::git::resolve::complete_merge(state.inner(), &path, &message, generation, request_id).await?;
    let outcome = match done.operation.as_str() { "revert" | "cherry-pick" => cliora::Outcome::Committed, _ => cliora::Outcome::Merged };
    sources.record_git_result(review_id.as_deref(), &path, outcome, &done.oid);
    Ok(done)
}

#[tauri::command(rename_all = "camelCase")]
async fn abort_merge(
    state: State<'_, Arc<Backend>>,
    path: String,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<AbortImpact, AppError> {
    crate::git::resolve::abort_merge(state.inner(), &path, confirm, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn undo_commit(
    state: State<'_, Arc<Backend>>,
    path: String,
    expected_head: String,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<UndoResult, AppError> {
    crate::git::resolve::undo_commit(
        state.inner(),
        &path,
        &expected_head,
        confirm,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn reflog_list(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::ReflogList, AppError> {
    crate::git::reflog::reflog_list(state.inner(), &path, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn reflog_restore_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    target: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::ReflogRestorePreview, AppError> {
    crate::git::reflog::reflog_restore_preview(state.inner(), &path, &target, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn reflog_restore(
    state: State<'_, Arc<Backend>>,
    path: String,
    target: String,
    expected_head: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::ReflogRestoreResult, AppError> {
    crate::git::reflog::reflog_restore(state.inner(), &path, &target, &expected_head, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
async fn interactive_rebase_plan(
    state: State<'_, Arc<Backend>>,
    path: String,
    base: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::InteractiveRebasePlan, AppError> {
    crate::git::rebase_editor::interactive_rebase_plan(state.inner(), &path, &base, generation, request_id).await
}

#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)]
async fn interactive_rebase_start(
    state: State<'_, Arc<Backend>>,
    path: String,
    base: String,
    expected_head: String,
    steps: Vec<crate::model::RebaseStep>,
    allow_published: bool,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::InteractiveRebaseResult, AppError> {
    crate::git::rebase_editor::interactive_rebase_start(
        state.inner(),
        &path,
        &base,
        &expected_head,
        &steps,
        allow_published,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)]
async fn amend_commit(
    state: State<'_, Arc<Backend>>,
    sources: State<'_, cliora::ReviewSources>,
    review_id: Option<String>,
    path: String,
    expected_head: String,
    message: Option<String>,
    include_staged: bool,
    staged_token: Option<String>,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<AmendOutcome, AppError> {
    let result = crate::git::resolve::amend_commit(
        state.inner(),
        &path,
        &expected_head,
        message.as_deref(),
        include_staged,
        staged_token.as_deref(),
        confirm,
        generation,
        request_id,
    ).await?;
    if result.wrote { if let Some(oid) = result.head_oid.as_deref() { sources.record_git_result(review_id.as_deref(), &path, cliora::Outcome::Committed, oid); } }
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
async fn discard_changes(
    state: State<'_, Arc<Backend>>,
    path: String,
    paths: Vec<String>,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<DiscardResult, AppError> {
    crate::git::resolve::discard_changes(
        state.inner(),
        &path,
        &paths,
        confirm,
        generation,
        request_id,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn delete_stash(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<StashState, AppError> {
    crate::git::history::delete_stash(state.inner(), &path, &oid, confirm, generation, request_id)
        .await
}

#[tauri::command]
fn set_theme(state: State<'_, Arc<Backend>>, theme: Theme) -> Result<(), AppError> {
    ops::set_theme(state.inner(), theme)
}

#[tauri::command(rename_all = "camelCase")]
fn set_pull_integration(
    state: State<'_, Arc<Backend>>,
    pull_integration: PullIntegration,
) -> Result<(), AppError> {
    ops::set_pull_integration(state.inner(), pull_integration)
}

#[tauri::command(rename_all = "camelCase")]
fn set_auto_fetch(state: State<'_, Arc<Backend>>, minutes: u32) -> Result<(), AppError> {
    ops::set_auto_fetch(state.inner(), minutes)
}

#[tauri::command(rename_all = "camelCase")]
fn set_branch_groups(state: State<'_, Arc<Backend>>, branch_groups: bool) -> Result<(), AppError> {
    ops::set_branch_groups(state.inner(), branch_groups)
}

#[tauri::command(rename_all = "camelCase")]
fn set_files_view(state: State<'_, Arc<Backend>>, files_view: bool) -> Result<(), AppError> {
    ops::set_files_view(state.inner(), files_view)
}

#[tauri::command(rename_all = "camelCase")]
fn set_tags_view(state: State<'_, Arc<Backend>>, tags_view: bool) -> Result<(), AppError> {
    ops::set_tags_view(state.inner(), tags_view)
}

#[tauri::command(rename_all = "camelCase")]
fn set_titlebar_navigation(
    state: State<'_, Arc<Backend>>,
    titlebar_navigation: bool,
) -> Result<(), AppError> {
    ops::set_titlebar_navigation(state.inner(), titlebar_navigation)
}

#[tauri::command(rename_all = "camelCase")]
fn set_tag_sort(state: State<'_, Arc<Backend>>, tag_sort: TagSortOrder) -> Result<(), AppError> {
    ops::set_tag_sort(state.inner(), tag_sort)
}

#[tauri::command(rename_all = "camelCase")]
fn set_history_menu_mode(
    state: State<'_, Arc<Backend>>,
    history_menu_mode: HistoryMenuMode,
) -> Result<(), AppError> {
    ops::set_history_menu_mode(state.inner(), history_menu_mode)
}

#[tauri::command(rename_all = "camelCase")]
fn set_change_requests_enabled(
    state: State<'_, Arc<Backend>>,
    change_requests_enabled: bool,
) -> Result<(), AppError> {
    ops::set_change_requests_enabled(state.inner(), change_requests_enabled)
}

/// 用 tauri-plugin-opener 打开已校验过的回退网页。打开失败由 change_request
/// 映射成 browser_open，不显示创建或回退成功。
struct OpenerHandle<R: Runtime>(AppHandle<R>);

impl<R: Runtime> change_request::WebOpener for OpenerHandle<R> {
    fn open(&self, url: &str) -> Result<(), AppError> {
        use tauri_plugin_opener::OpenerExt;
        self.0
            .opener()
            .open_url(url, None::<&str>)
            .map_err(|_| AppError::new("browser_open", "无法打开系统浏览器。"))
    }
}

#[tauri::command(rename_all = "camelCase")]
async fn change_request_prepare(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: Option<String>,
    generation: u64,
    request_id: u64,
    gitlab_instance_url: Option<String>,
) -> Result<change_request::ChangeRequestPrepare, AppError> {
    let backend = state.inner();
    let prepared = change_request::prepare(
        backend, &path, remote.as_deref(), generation, request_id, gitlab_instance_url.as_deref(),
    ).await?;
    remember_gitlab_instance(backend, gitlab_instance_url.is_some(), &prepared);
    Ok(prepared)
}

/// 用户本次手填的自建 GitLab 地址确认成功后记下来，下次同一远程主机自动沿用。
/// 记不住只影响下次是否要再填一次，不影响这次创建。
pub(crate) fn remember_gitlab_instance(
    backend: &Backend,
    manual: bool,
    prepared: &change_request::ChangeRequestPrepare,
) {
    if !manual || prepared.remote_host.is_empty() {
        return;
    }
    if let Some(url) = prepared.gitlab_instance_url() {
        let _ = backend.store.save_gitlab_instance(&prepared.remote_host, url);
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn change_request_draft(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    source_branch: String,
    target_branch: String,
    generation: u64,
    request_id: u64,
) -> Result<change_request::ChangeRequestDraft, AppError> {
    change_request::draft(state.inner(), &path, &remote, &source_branch, &target_branch, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn change_request_open_web<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: Option<String>,
    target_branch: String,
    title: String,
    body: String,
    generation: u64,
    request_id: u64,
    expected: Option<change_request::ExpectedSource>,
) -> Result<change_request::ChangeRequestOutcome, AppError> {
    let input = change_request::CreateInput { path, remote, target_branch, title, body };
    change_request::open_web(state.inner(), input, generation, request_id, &OpenerHandle(app), expected.as_ref()).await
}

/// 设置里展示的已记住实例：附带令牌是否已在钥匙串（读不到时为 null）。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GitLabInstanceView {
    host: String,
    url: String,
    saved_at_ms: u64,
    token_configured: Option<bool>,
}

fn instance_views(entries: Vec<state::GitLabInstanceEntry>) -> Vec<GitLabInstanceView> {
    entries
        .into_iter()
        .map(|entry| GitLabInstanceView {
            token_configured: change_request::instance_token_configured(&entry.url).ok(),
            host: entry.host,
            url: entry.url,
            saved_at_ms: entry.saved_at_ms,
        })
        .collect()
}

#[tauri::command]
fn change_request_instances(state: State<'_, Arc<Backend>>) -> Result<Vec<GitLabInstanceView>, AppError> {
    Ok(instance_views(state.inner().store.gitlab_instances()))
}

#[tauri::command(rename_all = "camelCase")]
fn change_request_save_instance(
    state: State<'_, Arc<Backend>>,
    host: String,
    url: String,
) -> Result<Vec<GitLabInstanceView>, AppError> {
    let url = change_request::normalize_instance_url(&url)?;
    Ok(instance_views(state.inner().store.save_gitlab_instance(&host, &url)?))
}

#[tauri::command(rename_all = "camelCase")]
fn change_request_delete_instance(
    state: State<'_, Arc<Backend>>,
    host: String,
    delete_token: bool,
) -> Result<Vec<GitLabInstanceView>, AppError> {
    let store = &state.inner().store;
    if delete_token {
        let host_key = host.trim().to_ascii_lowercase();
        if let Some(entry) = store.gitlab_instances().into_iter().find(|entry| entry.host == host_key) {
            change_request::delete_instance_token(&entry.url)?;
        }
    }
    Ok(instance_views(store.delete_gitlab_instance(&host)?))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn change_request_create<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: Option<String>,
    target_branch: String,
    title: String,
    body: String,
    generation: u64,
    request_id: u64,
    expected: Option<change_request::ExpectedSource>,
) -> Result<change_request::ChangeRequestOutcome, AppError> {
    let input = change_request::CreateInput {
        path,
        remote,
        target_branch,
        title,
        body,
    };
    change_request::create(
        state.inner(),
        input,
        generation,
        request_id,
        &OpenerHandle(app),
        expected.as_ref(),
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn change_request_token_status(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    generation: u64,
    request_id: u64,
    expected: Option<change_request::ExpectedSource>,
) -> Result<change_request::ChangeRequestTokenStatus, AppError> {
    change_request::token_status(state.inner(), &path, &remote, generation, request_id, expected.as_ref()).await
}

#[tauri::command(rename_all = "camelCase")]
async fn change_request_set_token(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    token: String,
    generation: u64,
    request_id: u64,
    expected: Option<change_request::ExpectedSource>,
) -> Result<change_request::ChangeRequestTokenStatus, AppError> {
    change_request::set_token(
        state.inner(),
        &path,
        &remote,
        &token,
        generation,
        request_id,
        expected.as_ref(),
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
async fn change_request_delete_token(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    generation: u64,
    request_id: u64,
    expected: Option<change_request::ExpectedSource>,
) -> Result<change_request::ChangeRequestTokenStatus, AppError> {
    change_request::delete_token(state.inner(), &path, &remote, generation, request_id, expected.as_ref()).await
}

#[tauri::command]
fn set_panel_widths(
    state: State<'_, Arc<Backend>>,
    widths: PanelWidths,
) -> Result<PanelWidths, AppError> {
    ops::set_panel_widths(state.inner(), widths)
}

#[tauri::command]
fn save_draft(
    state: State<'_, Arc<Backend>>,
    path: String,
    message: String,
) -> Result<(), AppError> {
    ops::save_draft(state.inner(), &path, &message)
}

#[tauri::command]
fn cancel_reads(state: State<'_, Arc<Backend>>) -> Result<(), AppError> {
    state.scheduler.cancel_reads();
    Ok(())
}

/// 终端只接受仓库路径、会话 id 与终端类型 id：shell 程序、参数、工作目录和进程树都由
/// 后端按本机探测结果与仓库规范路径固定。
#[tauri::command(async)]
fn terminal_profiles(state: State<'_, TerminalManager>) -> Vec<TerminalProfile> {
    state.profiles()
}

#[tauri::command(async)]
fn terminal_list(
    state: State<'_, TerminalManager>,
    path: String,
) -> Result<Vec<TerminalSnapshot>, AppError> {
    state.list(&path)
}

#[tauri::command(async)]
fn terminal_create(
    state: State<'_, TerminalManager>,
    backend: State<'_, Arc<Backend>>,
    path: String,
    profile: Option<String>,
) -> Result<TerminalSnapshot, AppError> {
    let preferred = backend.store.snapshot().terminal.profile;
    state.create(&path, profile.as_deref(), preferred.as_deref())
}

#[tauri::command(async, rename_all = "camelCase")]
fn terminal_attach(
    state: State<'_, TerminalManager>,
    session_id: String,
) -> Result<TerminalSnapshot, AppError> {
    state.attach(&session_id)
}

#[tauri::command(async, rename_all = "camelCase")]
fn terminal_restart(
    state: State<'_, TerminalManager>,
    session_id: String,
) -> Result<TerminalSnapshot, AppError> {
    state.restart(&session_id)
}

#[tauri::command(async, rename_all = "camelCase")]
fn terminal_close(state: State<'_, TerminalManager>, session_id: String) -> Result<(), AppError> {
    state.close(&session_id)
}

#[tauri::command(async, rename_all = "camelCase")]
fn terminal_close_repo(
    state: State<'_, TerminalManager>,
    repo_path: String,
) -> Result<usize, AppError> {
    state.close_repo(&repo_path)
}

#[tauri::command(rename_all = "camelCase")]
fn set_terminal_prefs(
    state: State<'_, Arc<Backend>>,
    prefs: TerminalPrefs,
) -> Result<TerminalPrefs, AppError> {
    state.store.set_terminal_prefs(prefs)
}

#[tauri::command(rename_all = "camelCase")]
fn terminal_write(
    state: State<'_, TerminalManager>,
    session_id: String,
    data: String,
) -> Result<(), AppError> {
    state.write(&session_id, &data)
}

// ConPTY 尺寸调整可能等待控制台响应，不能占用窗口消息线程。
#[tauri::command(async, rename_all = "camelCase")]
fn terminal_resize(
    state: State<'_, TerminalManager>,
    session_id: String,
    rows: u16,
    cols: u16,
) -> Result<(), AppError> {
    state.resize(&session_id, rows, cols)
}

#[tauri::command]
async fn terminate_terminals<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, TerminalManager>,
) -> Result<Vec<TerminalActivity>, AppError> {
    let mut terminated = state.terminate_all()?;
    if let Some(remote) = app.try_state::<Arc<remote_worktree::RemoteWorktrees>>() {
        terminated.extend(remote.terminate_terminals().await?);
    }
    Ok(terminated)
}

/// R11：本地审阅 Markdown 导出文件大小上限（4 MiB）。
const MAX_REVIEW_MARKDOWN_BYTES: usize = 4 * 1024 * 1024;

pub(crate) fn validate_local_save_path(path: &str) -> Result<PathBuf, AppError> {
    let target = ops::validate_input_path(path)?;
    if target.is_dir() {
        return Err(AppError::new(
            "not_file",
            "目标路径是目录，未写入文件。",
        ));
    }
    let Some(parent) = target.parent() else {
        return Err(AppError::new(
            "invalid_path",
            "目标文件路径缺少父目录，未写入文件。",
        ));
    };
    if !parent.exists() || !parent.is_dir() {
        return Err(AppError::new(
            "path_missing",
            "目标目录不存在，未写入文件。",
        ));
    }
    Ok(target)
}

pub(crate) fn write_bounded_local_file(
    path: &str,
    bytes: &[u8],
    max_bytes: usize,
    label: &str,
) -> Result<(PathBuf, u64), AppError> {
    if bytes.len() > max_bytes {
        return Err(AppError::new(
            "file_too_large",
            format!("{label}超过 4 MiB 上限，未写入文件。"),
        ));
    }
    let target = validate_local_save_path(path)?;
    crate::atomic::atomic_write(&target, bytes).map_err(|error| {
        AppError::new(
            "file_write_failed",
            format!(
                "无法保存{label}：{}",
                crate::redact::redact_error_text(&error.to_string())
            ),
        )
    })?;
    Ok((target, bytes.len() as u64))
}

fn read_bounded_patch_file(path: &str) -> Result<crate::model::ReadPatchFileResult, AppError> {
    use std::io::Read;
    let target = ops::validate_input_path(path)?;
    let meta = std::fs::metadata(&target).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => AppError::new("path_missing", "所选补丁文件不存在。"),
        std::io::ErrorKind::PermissionDenied => {
            AppError::new("permission", "没有权限读取所选补丁文件。")
        }
        _ => AppError::new(
            "path_unreadable",
            format!(
                "无法读取补丁文件信息：{}",
                crate::redact::redact_error_text(&error.to_string())
            ),
        ),
    })?;
    if !meta.is_file() {
        return Err(AppError::new(
            "patch_not_file",
            "所选路径不是普通文件，未读取。",
        ));
    }
    let max_bytes = crate::git::patch::MAX_PATCH_BYTES;
    if meta.len() > max_bytes as u64 {
        return Err(AppError::new(
            "patch_too_large",
            "补丁文件超过 4 MiB 上限，未读取。",
        ));
    }
    let file = std::fs::File::open(&target).map_err(|error| {
        AppError::new(
            "path_unreadable",
            format!(
                "无法打开补丁文件：{}",
                crate::redact::redact_error_text(&error.to_string())
            ),
        )
    })?;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| {
            AppError::new(
                "path_unreadable",
                format!(
                    "读取补丁文件失败：{}",
                    crate::redact::redact_error_text(&error.to_string())
                ),
            )
        })?;
    if bytes.len() > max_bytes {
        return Err(AppError::new(
            "patch_too_large",
            "补丁文件超过 4 MiB 上限，未读取。",
        ));
    }
    if bytes.contains(&0) {
        return Err(AppError::new(
            "patch_binary",
            "补丁文件包含二进制空字节，未读取。",
        ));
    }
    let byte_len = bytes.len() as u64;
    let content = String::from_utf8(bytes).map_err(|_| {
        AppError::new(
            "patch_encoding",
            "补丁文件不是有效的 UTF-8 文本，未读取。",
        )
    })?;
    let resolved = dunce::canonicalize(&target).unwrap_or(target);
    Ok(crate::model::ReadPatchFileResult {
        path: resolved.display().to_string(),
        content,
        byte_len,
    })
}

/// R1：受保护任意提交 Reset 只读预览。
#[tauri::command(rename_all = "camelCase")]
async fn reset_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    target: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::ResetPreview, AppError> {
    crate::git::resolve::reset_preview(state.inner(), &path, &target, generation, request_id).await
}

/// R1：受保护任意提交 Reset（写锁内复核分支、HEAD 与脏工作区 `--hard` 二次确认）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn reset_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    target: String,
    mode: crate::model::ResetMode,
    expected_branch: String,
    expected_head: String,
    confirm_dirty_hard: bool,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::ResetResult, AppError> {
    crate::git::resolve::reset_branch(
        state.inner(),
        &path,
        &target,
        mode,
        &expected_branch,
        &expected_head,
        confirm_dirty_hard,
        generation,
        request_id,
    )
    .await
}

/// R3：从指定 Stash 记录创建新分支并应用（`git stash branch`）。
#[tauri::command(rename_all = "camelCase")]
async fn stash_branch(
    state: State<'_, Arc<Backend>>,
    path: String,
    oid: String,
    branch_name: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::StashBranchResult, AppError> {
    crate::git::history::stash_branch(
        state.inner(),
        &path,
        &oid,
        &branch_name,
        generation,
        request_id,
    )
    .await
}

/// R4：读取当前仓库生效的 `commit.template` 文件（上限 64 KiB）。
#[tauri::command(rename_all = "camelCase")]
async fn commit_template(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::CommitTemplateResult, AppError> {
    crate::git::config::commit_template(state.inner(), &path, generation, request_id).await
}

/// R5：选区行历史（`git log -L`）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn line_history(
    state: State<'_, Arc<Backend>>,
    path: String,
    file_path: String,
    start_line: u32,
    end_line: u32,
    rev: Option<String>,
    limit: Option<u32>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::LineHistory, AppError> {
    crate::git::history::line_history(
        state.inner(),
        &path,
        &file_path,
        start_line,
        end_line,
        rev.as_deref(),
        limit,
        generation,
        request_id,
    )
    .await
}

/// R5：将任意短/长 OID 或引用解析为完整提交信息。
#[tauri::command(rename_all = "camelCase")]
async fn resolve_revision(
    state: State<'_, Arc<Backend>>,
    path: String,
    rev: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::ResolvedRevision, AppError> {
    crate::git::history::resolve_revision(state.inner(), &path, &rev, generation, request_id).await
}

/// R6：受保护删除远程标签（支持可选同步删除本地标签与 HTTP(S) 一次性凭据）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn delete_remote_tag(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    name: String,
    delete_local: bool,
    confirm: bool,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<TagState, AppError> {
    crate::git::tags::delete_remote_tag(
        state.inner(),
        &path,
        &remote,
        &name,
        delete_local,
        confirm,
        generation,
        request_id,
        credential.as_ref(),
    )
    .await
}

/// R6：失效附属工作区清理只读预览（`git worktree prune --dry-run`）。
#[tauri::command(rename_all = "camelCase")]
async fn worktree_prune_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::WorktreePrunePreview, AppError> {
    crate::git::worktree::worktree_prune_preview(state.inner(), &path, generation, request_id).await
}

/// R6：清理失效附属工作区记录（`git worktree prune`）。
#[tauri::command(rename_all = "camelCase")]
async fn worktree_prune(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::WorktreePruneResult, AppError> {
    crate::git::worktree::worktree_prune(state.inner(), &path, generation, request_id).await
}

/// R6：锁定附属工作区（可选原因）。
#[tauri::command(rename_all = "camelCase")]
async fn lock_worktree(
    state: State<'_, Arc<Backend>>,
    path: String,
    target_path: String,
    reason: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::WorktreeLockResult, AppError> {
    crate::git::worktree::lock_worktree(
        state.inner(),
        &path,
        &target_path,
        reason.as_deref(),
        generation,
        request_id,
    )
    .await
}

/// R6：解锁附属工作区。
#[tauri::command(rename_all = "camelCase")]
async fn unlock_worktree(
    state: State<'_, Arc<Backend>>,
    path: String,
    target_path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::WorktreeLockResult, AppError> {
    crate::git::worktree::unlock_worktree(
        state.inner(),
        &path,
        &target_path,
        generation,
        request_id,
    )
    .await
}

/// R7：从工作区改动或提交列表导出 `.patch`，可选原子落盘至 `dest_path`。
#[tauri::command(rename_all = "camelCase")]
async fn export_patch(
    state: State<'_, Arc<Backend>>,
    path: String,
    source: crate::model::PatchExportSource,
    dest_path: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::PatchExportResult, AppError> {
    let dest = dest_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if let Some(target) = dest.as_deref() {
        validate_local_save_path(target)?;
    }
    let result =
        crate::git::patch::export_patch(state.inner(), &path, &source, generation, request_id)
            .await?;
    if let Some(target) = dest {
        let bytes = result.patch_text.as_bytes().to_vec();
        tauri::async_runtime::spawn_blocking(move || {
            write_bounded_local_file(&target, &bytes, crate::git::patch::MAX_PATCH_BYTES, "补丁文件")
        })
        .await
        .map_err(|_| AppError::new("file_write_failed", "保存补丁文件已中断。"))??;
    }
    Ok(result)
}

/// R7：桌面端受控只读读取本机 `.patch`/`.diff` 文件（上限 4 MiB，不开启 `fs:*`）。
#[tauri::command(rename_all = "camelCase")]
async fn read_patch_file(
    file_path: String,
) -> Result<crate::model::ReadPatchFileResult, AppError> {
    tauri::async_runtime::spawn_blocking(move || read_bounded_patch_file(&file_path))
        .await
        .map_err(|_| AppError::new("path_unreadable", "读取补丁文件已中断。"))?
}

/// R7：应用补丁前的只读预检（含 4 MiB 与路径穿越拦截）。
#[tauri::command(rename_all = "camelCase")]
async fn apply_patch_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    patch_text: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::PatchApplyPreview, AppError> {
    crate::git::patch::apply_patch_preview(
        state.inner(),
        &path,
        &patch_text,
        generation,
        request_id,
    )
    .await
}

/// R7：应用补丁到工作区、暂存区（`--index`）或三方合并（`--3way`）。
#[tauri::command(rename_all = "camelCase")]
async fn apply_patch(
    state: State<'_, Arc<Backend>>,
    path: String,
    patch_text: String,
    mode: crate::model::PatchApplyMode,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::PatchApplyResult, AppError> {
    crate::git::patch::apply_patch(
        state.inner(),
        &path,
        &patch_text,
        mode,
        generation,
        request_id,
    )
    .await
}

/// R8：读取严格白名单内的 Git 配置项（无仓库时仅读本机 `--global`）。
#[tauri::command(rename_all = "camelCase")]
async fn git_config_list(
    state: State<'_, Arc<Backend>>,
    path: Option<String>,
    generation: Option<u64>,
    request_id: u64,
) -> Result<crate::model::GitConfigSnapshot, AppError> {
    crate::git::config::git_config_list(state.inner(), path.as_deref(), generation, request_id)
        .await
}

/// R8：写入严格白名单内的 Git 配置项。`allowMissingPath` 为 true 时跳过路径存在性检查（「仍然保存」）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn git_config_set(
    state: State<'_, Arc<Backend>>,
    path: Option<String>,
    scope: crate::model::GitConfigScope,
    key: String,
    value: String,
    allow_missing_path: Option<bool>,
    generation: Option<u64>,
    request_id: u64,
) -> Result<crate::model::GitConfigSnapshot, AppError> {
    crate::git::config::git_config_set_with_options(
        state.inner(),
        path.as_deref(),
        scope,
        &key,
        &value,
        allow_missing_path.unwrap_or(false),
        generation,
        request_id,
    )
    .await
}

/// R8：清除指定作用域下白名单内的 Git 配置项。
#[tauri::command(rename_all = "camelCase")]
async fn git_config_unset(
    state: State<'_, Arc<Backend>>,
    path: Option<String>,
    scope: crate::model::GitConfigScope,
    key: String,
    generation: Option<u64>,
    request_id: u64,
) -> Result<crate::model::GitConfigSnapshot, AppError> {
    crate::git::config::git_config_unset(
        state.inner(),
        path.as_deref(),
        scope,
        &key,
        generation,
        request_id,
    )
    .await
}

/// R9：只读探测本机常见外部工具（编辑器、终端、Diff、Merge）。
#[tauri::command(rename_all = "camelCase")]
async fn detect_external_tools() -> Result<Vec<crate::model::DetectedExternalTool>, AppError> {
    tauri::async_runtime::spawn_blocking(external_tools::detect_external_tools)
        .await
        .map_err(|_| AppError::new("external_tool_detect", "探测外部工具已中断。"))
}

/// R9：校验并持久化外部工具配置到 `state.json`。
#[tauri::command(rename_all = "camelCase")]
fn set_external_tools(
    state: State<'_, Arc<Backend>>,
    config: crate::model::ExternalToolsConfig,
) -> Result<crate::model::ExternalToolsConfig, AppError> {
    let validated = external_tools::validate_external_tools_config(config)?;
    state.store.set_external_tools(validated)
}

/// R9：在本地仓库以纯参数数组安全启动外部工具（不支持 SSH 远端）。
#[tauri::command(rename_all = "camelCase")]
async fn open_external_tool(
    state: State<'_, Arc<Backend>>,
    temps: State<'_, Arc<external_tools::ExternalDiffTemps>>,
    request: crate::model::ExternalToolLaunchRequest,
) -> Result<crate::model::ExternalToolLaunchResult, AppError> {
    external_tools::open_external_tool(state.inner(), temps.inner(), request).await
}

/* ------------------------------------------------------------------ *
 * 标签、配置、外部工具补强与 UI/UX 打磨：新增 IPC 命令（契约层）
 *
 * 领域实现在 git/tag_ops.rs、git/changelog.rs、git/range_files.rs、git/stream.rs、
 * git/config.rs、git/identity_profile.rs、git/ignore_rules.rs、git/discard_backup.rs 中填充。
 * ------------------------------------------------------------------ */

/// R2：移动 / 重打标签（写锁内比对标签对象 oid，不一致返回 `tag_changed`）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn tag_move(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    expected_oid: String,
    target: String,
    message: Option<String>,
    sign: Option<bool>,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    crate::git::tag_ops::tag_move(
        state.inner(),
        &path,
        &name,
        &expected_oid,
        &target,
        message.as_deref(),
        sign.unwrap_or(false),
        generation,
        request_id,
    )
    .await
}

/// R2：以 `--force-with-lease` 强制推送标签（支持 HTTP(S) 一次性凭据）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn tag_push_force(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    name: String,
    expected_remote_oid: Option<String>,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<TagState, AppError> {
    crate::git::tag_ops::tag_push_force(
        state.inner(),
        &path,
        &remote,
        &name,
        expected_remote_oid.as_deref(),
        generation,
        request_id,
        credential.as_ref(),
    )
    .await
}

/// R3：从远程拉取标签（`names` 缺省为全部），不覆盖本地同名不同指向的标签。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn tag_fetch(
    state: State<'_, Arc<Backend>>,
    path: String,
    remote: String,
    names: Option<Vec<String>>,
    generation: u64,
    request_id: u64,
    credential: Option<crate::git::credential::HttpCredential>,
) -> Result<crate::model::TagFetchResult, AppError> {
    crate::git::tag_ops::tag_fetch(
        state.inner(),
        &path,
        &remote,
        names.as_deref(),
        generation,
        request_id,
        credential.as_ref(),
    )
    .await
}

/// R5：验证标签签名（只读）。
#[tauri::command(rename_all = "camelCase")]
async fn tag_verify(
    state: State<'_, Arc<Backend>>,
    path: String,
    names: Vec<String>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::TagVerifyReport, AppError> {
    crate::git::tag_ops::tag_verify(state.inner(), &path, &names, generation, request_id).await
}

/// R6：导出完整变更日志，进度经 `onProgress` 通道回报，可用 `cancel_job(jobId)` 取消。
///
/// 远端仓库由前端带上 `remoteSessionId`：桌面端循环拉取 agent 的 `changelogChunk` 并在本机写出。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn tag_changelog_export(
    state: State<'_, Arc<Backend>>,
    remote: State<'_, Arc<remote_worktree::RemoteWorktrees>>,
    path: String,
    base: Option<String>,
    head: String,
    options: crate::model::ChangelogOptions,
    target: crate::model::ChangelogTarget,
    job_id: String,
    on_progress: tauri::ipc::Channel<crate::model::ChangelogProgress>,
    generation: u64,
    request_id: u64,
    remote_session_id: Option<String>,
) -> Result<crate::model::ChangelogExportResult, AppError> {
    let progress: crate::git::changelog::ProgressSink = Arc::new(move |value| {
        let _ = on_progress.send(value);
    });
    match remote_session_id {
        Some(session_id) => {
            let source = remote_worktree::changelog_source(remote.inner(), &session_id)?;
            crate::git::changelog::export_from_chunks(
                &source,
                base.as_deref(),
                &head,
                &options,
                &target,
                &job_id,
                progress,
            )
            .await
        }
        None => {
            crate::git::changelog::tag_changelog_export(
                state.inner(),
                &path,
                base.as_deref(),
                &head,
                &options,
                &target,
                &job_id,
                progress,
                generation,
                request_id,
            )
            .await
        }
    }
}

/// R6：取消一个在途的长任务（变更日志导出、区间文件分页）。
#[tauri::command(rename_all = "camelCase")]
fn cancel_job(job_id: String) -> Result<bool, AppError> {
    crate::git::stream::cancel_job(&job_id)
}

/// R6/R7：区间文件列表分页（统计只覆盖当前页）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn compare_files_page(
    state: State<'_, Arc<Backend>>,
    path: String,
    base: Option<String>,
    head: String,
    offset: u32,
    limit: Option<u32>,
    job_id: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::CompareFilesPage, AppError> {
    let limit = limit
        .unwrap_or(crate::git::range_files::DEFAULT_PAGE_LIMIT)
        .clamp(1, crate::git::range_files::MAX_PAGE_LIMIT);
    crate::git::range_files::compare_files_page(
        state.inner(),
        &path,
        base.as_deref(),
        &head,
        offset,
        limit,
        job_id.as_deref(),
        generation,
        request_id,
    )
    .await
}

/// R8：只读、脱敏的全部 Git 配置视图。
#[tauri::command(rename_all = "camelCase")]
async fn git_config_list_all(
    state: State<'_, Arc<Backend>>,
    path: Option<String>,
    generation: Option<u64>,
    request_id: u64,
) -> Result<crate::model::GitConfigListAll, AppError> {
    crate::git::config::git_config_list_all(state.inner(), path.as_deref(), generation, request_id)
        .await
}

/// R9：读取应用内身份档案与「不再提示」仓库列表。
#[tauri::command(rename_all = "camelCase")]
fn identity_profiles_get(
    state: State<'_, Arc<Backend>>,
) -> Result<crate::model::IdentityProfilesState, AppError> {
    Ok(state.store.identity_profiles())
}

/// R9：校验并保存身份档案（不得含私钥内容）。
#[tauri::command(rename_all = "camelCase")]
fn identity_profiles_set(
    state: State<'_, Arc<Backend>>,
    config: crate::model::IdentityProfilesState,
) -> Result<crate::model::IdentityProfilesState, AppError> {
    let validated = crate::git::identity_profile::validate_identity_profiles(config)?;
    state.store.set_identity_profiles(validated)
}

/// R9：把身份档案写入本地仓库的 local 配置（远端仓库由前端逐项调用 gitConfigSet）。
#[tauri::command(rename_all = "camelCase")]
async fn identity_profile_apply(
    state: State<'_, Arc<Backend>>,
    path: String,
    profile_id: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::IdentityApplyResult, AppError> {
    let profile = state
        .store
        .identity_profiles()
        .profiles
        .into_iter()
        .find(|profile| profile.id == profile_id)
        .ok_or_else(|| {
            AppError::new("identity_profile_missing", "找不到这个身份档案，可能已被删除。")
        })?;
    crate::git::identity_profile::identity_profile_apply(
        state.inner(),
        &path,
        &profile,
        generation,
        request_id,
    )
    .await
}

/// R10：读取 `.gitignore` 或 `.git/info/exclude`（内容 + 哈希）。
#[tauri::command(rename_all = "camelCase")]
async fn ignore_file_read(
    state: State<'_, Arc<Backend>>,
    path: String,
    kind: crate::model::IgnoreFileKind,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::IgnoreFileContent, AppError> {
    crate::git::ignore_rules::ignore_file_read(state.inner(), &path, kind, generation, request_id)
        .await
}

/// R10：保存忽略规则（内容哈希不一致返回 `file_changed`）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn ignore_file_write(
    state: State<'_, Arc<Backend>>,
    path: String,
    kind: crate::model::IgnoreFileKind,
    content: String,
    expected_hash: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::IgnoreFileWriteResult, AppError> {
    crate::git::ignore_rules::ignore_file_write(
        state.inner(),
        &path,
        kind,
        &content,
        expected_hash.as_deref(),
        generation,
        request_id,
    )
    .await
}

/// R10：列出被忽略规则命中但仍被跟踪的文件。
#[tauri::command(rename_all = "camelCase")]
async fn ignored_tracked_files(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::IgnoredTrackedFiles, AppError> {
    crate::git::ignore_rules::ignored_tracked_files(state.inner(), &path, generation, request_id)
        .await
}

/// R10：取消跟踪所选路径（`git rm --cached`，不删除工作区文件）。
#[tauri::command(rename_all = "camelCase")]
async fn untrack_paths(
    state: State<'_, Arc<Backend>>,
    path: String,
    paths: Vec<String>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::UntrackResult, AppError> {
    crate::git::ignore_rules::untrack_paths(state.inner(), &path, &paths, generation, request_id)
        .await
}

/// R17：列出最近的放弃备份。
#[tauri::command(rename_all = "camelCase")]
async fn discard_backups_list(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::DiscardBackupList, AppError> {
    crate::git::discard_backup::discard_backups_list(state.inner(), &path, generation, request_id)
        .await
}

/// R17：从放弃备份恢复（冲突项只有在 `overwrite` 中确认后才覆盖）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn discard_backup_restore(
    state: State<'_, Arc<Backend>>,
    path: String,
    id: String,
    paths: Option<Vec<String>>,
    overwrite: Option<Vec<String>>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::DiscardRestoreResult, AppError> {
    crate::git::discard_backup::discard_backup_restore(
        state.inner(),
        &path,
        &id,
        paths.as_deref(),
        overwrite.as_deref().unwrap_or_default(),
        generation,
        request_id,
    )
    .await
}

/// R11：受控原子写出本地审阅 Markdown 文件（上限 4 MiB，不开启 `fs:*`）。
#[tauri::command(rename_all = "camelCase")]
async fn save_review_markdown(
    file_path: String,
    content: String,
) -> Result<crate::model::SaveReviewMarkdownResult, AppError> {
    if content.contains('\0') {
        return Err(AppError::new(
            "invalid_content",
            "Markdown 内容包含非法空字节，未写入文件。",
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (target, byte_len) = write_bounded_local_file(
            &file_path,
            content.as_bytes(),
            MAX_REVIEW_MARKDOWN_BYTES,
            "审阅 Markdown 文件",
        )?;
        let resolved = dunce::canonicalize(&target).unwrap_or(target);
        Ok(crate::model::SaveReviewMarkdownResult {
            path: resolved.display().to_string(),
            byte_len,
        })
    })
    .await
    .map_err(|_| AppError::new("file_write_failed", "保存审阅 Markdown 已中断。"))?
}

/// R12：读取当前仓库的内存态脱敏 Git 活动日志。
#[tauri::command(rename_all = "camelCase")]
fn git_activity_log(
    state: State<'_, Arc<Backend>>,
    path: String,
) -> Result<Vec<crate::model::GitActivityEntry>, AppError> {
    crate::git::activity::git_activity_log(state.inner(), &path)
}

/// R12：清空当前仓库的内存态 Git 活动日志。
#[tauri::command(rename_all = "camelCase")]
fn clear_git_activity_log(state: State<'_, Arc<Backend>>, path: String) -> Result<(), AppError> {
    crate::git::activity::clear_git_activity_log(state.inner(), &path)
}

/// R1：脏工作区「暂存并切换（Stash & Switch）」（单写锁内暂存、切换与可选带回）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn switch_branch_with_stash(
    state: State<'_, Arc<Backend>>,
    path: String,
    name: String,
    track_as_name: Option<String>,
    mode: String,
    include_untracked: bool,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::SwitchWithStashResult, AppError> {
    crate::git::sync::switch_branch_with_stash(
        state.inner(),
        &path,
        &name,
        track_as_name.as_deref(),
        &mode,
        include_untracked,
        generation,
        request_id,
    )
    .await
}

/// R2：历史单文件恢复到工作区的只读预览（不写磁盘与索引）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn restore_commit_file_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    commit_oid: String,
    parent_oid: Option<String>,
    mode: String,
    relative: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::RestoreCommitFilePreview, AppError> {
    crate::git::history::restore_commit_file_preview(
        state.inner(),
        &path,
        &commit_oid,
        parent_oid.as_deref(),
        &mode,
        &relative,
        generation,
        request_id,
    )
    .await
}

/// R2：历史单文件恢复到工作区（仅写工作区，不写索引与 HEAD）。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn restore_commit_file(
    state: State<'_, Arc<Backend>>,
    path: String,
    commit_oid: String,
    parent_oid: Option<String>,
    mode: String,
    relative: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::RestoreCommitFileResult, AppError> {
    crate::git::history::restore_commit_file(
        state.inner(),
        &path,
        &commit_oid,
        parent_oid.as_deref(),
        &mode,
        &relative,
        generation,
        request_id,
    )
    .await
}

/// R2：只读对比历史提交中的指定文件与当前工作区。
#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
async fn commit_worktree_file_diff(
    state: State<'_, Arc<Backend>>,
    path: String,
    commit_oid: String,
    relative: String,
    generation: u64,
    request_id: u64,
    offset: Option<u32>,
    limit: Option<u32>,
    context: Option<u32>,
    as_text: Option<bool>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
) -> Result<DiffResponse, AppError> {
    crate::git::history::commit_worktree_file_diff_with_options(
        state.inner(),
        &path,
        &commit_oid,
        &relative,
        generation,
        request_id,
        offset.unwrap_or(0),
        limit.unwrap_or(0),
        context.unwrap_or(3),
        as_text.unwrap_or(false),
        diff_algorithm.unwrap_or_default(),
    )
    .await
}

/// R3：只读读取当前仓库 Git Bisect 状态（自动识别外部终端启动的 bisect）。
#[tauri::command(rename_all = "camelCase")]
async fn bisect_state(
    state: State<'_, Arc<Backend>>,
    path: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::BisectState, AppError> {
    crate::git::bisect::bisect_state(state.inner(), &path, generation, request_id).await
}

/// R3：启动可视化 Git Bisect。
#[tauri::command(rename_all = "camelCase")]
async fn bisect_start(
    state: State<'_, Arc<Backend>>,
    path: String,
    bad_rev: String,
    good_rev: String,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::BisectActionResult, AppError> {
    crate::git::bisect::bisect_start(state.inner(), &path, &bad_rev, &good_rev, generation, request_id)
        .await
}

/// R3：标记当前或指定提交为 good / bad / skip。
#[tauri::command(rename_all = "camelCase")]
async fn bisect_mark(
    state: State<'_, Arc<Backend>>,
    path: String,
    verdict: String,
    oid: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::BisectActionResult, AppError> {
    crate::git::bisect::bisect_mark(
        state.inner(),
        &path,
        &verdict,
        oid.as_deref(),
        generation,
        request_id,
    )
    .await
}

/// R3：结束并重置当前 Git Bisect 回到原分支/位置。
#[tauri::command(rename_all = "camelCase")]
async fn bisect_reset(
    state: State<'_, Arc<Backend>>,
    path: String,
    confirm_dirty: bool,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::BisectActionResult, AppError> {
    crate::git::bisect::bisect_reset(state.inner(), &path, confirm_dirty, generation, request_id).await
}

/// R4：只读 dry-run 预览待清理的未跟踪文件/目录。
#[tauri::command(rename_all = "camelCase")]
async fn clean_preview(
    state: State<'_, Arc<Backend>>,
    path: String,
    include_directories: bool,
    include_ignored: bool,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::CleanPreview, AppError> {
    crate::git::clean::clean_preview(
        state.inner(),
        &path,
        include_directories,
        include_ignored,
        generation,
        request_id,
    )
    .await
}

/// R4：精确清理已勾选的未跟踪路径（跳过嵌套 Git 仓库，不触碰已跟踪文件）。
#[tauri::command(rename_all = "camelCase")]
async fn clean_untracked(
    state: State<'_, Arc<Backend>>,
    path: String,
    paths: Vec<String>,
    include_directories: bool,
    include_ignored: bool,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::CleanResult, AppError> {
    crate::git::clean::clean_untracked(
        state.inner(),
        &path,
        &paths,
        include_directories,
        include_ignored,
        generation,
        request_id,
    )
    .await
}

/// R7：校验并持久化本机自定义全局快捷键映射。
#[tauri::command(rename_all = "camelCase")]
fn set_keybindings(
    state: State<'_, Arc<Backend>>,
    keybindings: std::collections::BTreeMap<String, Option<String>>,
) -> Result<std::collections::BTreeMap<String, Option<String>>, AppError> {
    state.store.set_keybindings(keybindings)
}

/// R2：持久化全局 Diff 算法偏好到 `state.json`。
#[tauri::command(rename_all = "camelCase")]
fn set_diff_algorithm(
    state: State<'_, Arc<Backend>>,
    diff_algorithm: crate::model::DiffAlgorithm,
) -> Result<(), AppError> {
    state.store.set_diff_algorithm(diff_algorithm)
}

/// R5：按仓库键保存提交说明自动链接规则到 `state.json`（不触碰 `.git/config`）。
#[tauri::command(rename_all = "camelCase")]
fn set_repo_autolinks(
    state: State<'_, Arc<Backend>>,
    repo_key: String,
    rules: Vec<crate::model::AutolinkRule>,
) -> Result<Vec<crate::model::AutolinkRule>, AppError> {
    state.store.set_repo_autolinks(repo_key, rules)
}

/// R2：持久化实验性新工作台架构开关到 `state.json`（默认关闭）。
#[tauri::command(rename_all = "camelCase")]
fn set_experimental_workbench(
    state: State<'_, Arc<Backend>>,
    enabled: bool,
) -> Result<(), AppError> {
    state.store.set_experimental_workbench(enabled)
}

/// R8：消费并清空待处理的本机 CLI 唤起请求（冷启动或早到热唤起）。
#[tauri::command(rename_all = "camelCase")]
fn take_cli_launch(
    pending: State<'_, cli::PendingCliLaunch>,
) -> Option<cli::CliLaunchRequest> {
    pending.take()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MeasureProbe {
    enabled: bool,
    elapsed_ms: u128,
    script: Option<serde_json::Value>,
}

#[tauri::command]
fn measure_probe() -> Result<MeasureProbe, AppError> {
    let enabled = measure::directory().is_some();
    let script = if enabled {
        measure::load_script().map_err(|message| AppError::new("measure", message))?
    } else {
        None
    };
    Ok(MeasureProbe {
        enabled,
        elapsed_ms: measure::elapsed_ms(),
        script,
    })
}

#[tauri::command]
fn measure_sample(name: String, detail: serde_json::Value) -> Result<(), AppError> {
    if measure::directory().is_none() {
        return Err(AppError::new("measure", "测量模式未开启。"));
    }
    measure::append_sample(&name, &detail).map_err(|message| AppError::new("measure", message))
}

#[tauri::command]
async fn measure_wait(ms: u64) -> Result<(), AppError> {
    if measure::directory().is_none() {
        return Err(AppError::new("measure", "测量模式未开启。"));
    }
    tokio::time::sleep(std::time::Duration::from_millis(ms.min(120_000))).await;
    Ok(())
}

#[tauri::command]
fn measure_finish(app: AppHandle) -> Result<(), AppError> {
    if measure::directory().is_none() {
        return Err(AppError::new("measure", "测量模式未开启。"));
    }
    measure::append_sample("finished", &serde_json::json!({}))
        .map_err(|message| AppError::new("measure", message))?;
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod ipc_contract {
    use std::fs;
    use std::path::Path;
    use std::process::Command;
    use std::sync::Arc;
    use std::time::Duration;

    use crate::git::ops::repo_key;

    const API_SOURCE: &str = include_str!("../../src/lib/api.ts");
    const LIB_SOURCE: &str = include_str!("lib.rs");
    const BUILD_SOURCE: &str = include_str!("../build.rs");
    const CAPABILITIES: &str = include_str!("../capabilities/default.json");

    fn handler_commands() -> Vec<String> {
        let start = LIB_SOURCE
            .find("generate_handler![")
            .expect("invoke handler")
            + "generate_handler![".len();
        let end = start + LIB_SOURCE[start..].find(']').expect("handler end");
        LIB_SOURCE[start..end]
            .split(',')
            .filter_map(|name| name.trim().rsplit("::").next())
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
            .collect()
    }

    /// 注册到 invoke handler 的命令必须同时进入 app manifest 与主窗口 capability，
    /// 否则前端调用会在运行时报 `Command xxx not allowed by ACL`。
    #[test]
    fn every_handler_command_is_allowed_by_acl() {
        let commands = handler_commands();
        assert!(commands.len() > 40, "{commands:?}");
        let mut missing = Vec::new();
        for command in &commands {
            if !BUILD_SOURCE.contains(&format!("\"{command}\"")) {
                missing.push(format!("build.rs: {command}"));
            }
            let permission = format!("\"allow-{}\"", command.replace('_', "-"));
            if !CAPABILITIES.contains(&permission) {
                missing.push(format!("capabilities/default.json: {permission}"));
            }
        }
        assert!(missing.is_empty(), "命令未放行：{missing:#?}");
    }

    /// 联动入口的静态注册：scheme 写在 tauri.conf.json，出/入站命令必须在 handler、
    /// app manifest 与 capability 三处齐全，否则运行时会被 ACL 拒绝或系统不会转交链接。
    #[test]
    fn cliora_review_entry_is_registered() {
        let config = include_str!("../tauri.conf.json");
        assert!(
            config.contains("\"deep-link\""),
            "tauri.conf.json 缺少 deep-link 配置"
        );
        assert!(
            config.contains(&format!("\"{}\"", crate::cliora::SCHEME)),
            "tauri.conf.json 缺少 {} scheme",
            crate::cliora::SCHEME
        );
        assert!(
            CAPABILITIES.contains("\"deep-link:default\""),
            "capabilities 缺少 deep-link:default",
        );
        let commands = handler_commands();
        for command in [
            "cliora_review_request",
            "cliora_review_receipt",
            "cliora_review_return",
        ] {
            assert!(
                commands.iter().any(|name| name == command),
                "{command} 没有注册到 invoke handler",
            );
        }
    }

    /// 本版本的 host-sync 只有 helper 级入口：run() 必须在 Tauri 初始化之前分流
    /// --host-sync-v1，否则来源应用桌面退出后无法完成同步。应用内 IPC 接收接线
    /// 延后到 T6，所以这里同时断言 handler 里还没有这两条命令。
    #[test]
    fn host_sync_helper_entry_runs_before_tauri() {
        let helper = LIB_SOURCE
            .find("remote_ssh_sync::helper_entry()")
            .expect("run() 缺少 helper 分流");
        let builder = LIB_SOURCE
            .find("tauri::Builder::default()")
            .expect("run() 缺少 Tauri 初始化");
        assert!(
            helper < builder,
            "helper 必须在 Tauri 初始化之前分流，桌面退出后才能同步",
        );
        let commands = handler_commands();
        for command in ["remote_host_sync_begin", "remote_host_sync_receive"] {
            assert!(
                !commands.iter().any(|name| name == command),
                "{command} 属于 T6 的接收接线，本版本不应注册",
            );
        }
    }

    /// Windows 的协议归安装器管理。没有注册插件的 app 也必须能完成此步骤，
    /// 防止开发启动再次调用插件，把正式版入口覆盖为当前 debug/test 可执行文件。
    #[cfg(windows)]
    #[test]
    fn windows_startup_leaves_installer_protocol_registration_alone() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        super::register_deep_link(&app);
    }

    /// 返回时的工作区状态由后端读真实 `git status`：干净是 0，有修改或未跟踪文件按条数计，
    /// 来源目录已不存在时读不到（None，声明为 unknown），不会被当作干净。
    #[tokio::test]
    async fn cliora_return_reads_the_real_worktree_state() {
        let fixture = crate::test_support::git_fixture("cliora-return");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "one
").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        let backend = fixture.backend();

        assert_eq!(crate::cliora_uncommitted_files(&backend, &repo).await, Some(0));
        fs::write(repo.join("a.txt"), "one
two
").unwrap();
        fs::write(repo.join("new.txt"), "fresh
").unwrap();
        assert_eq!(crate::cliora_uncommitted_files(&backend, &repo).await, Some(2));
        assert_eq!(
            crate::cliora::worktree_state_of(crate::cliora_uncommitted_files(&backend, &repo).await),
            crate::cliora::WorktreeState::Dirty,
        );
        let missing = fixture.path().join("gone");
        assert_eq!(crate::cliora_uncommitted_files(&backend, &missing).await, None);
        assert_eq!(
            crate::cliora::worktree_state_of(crate::cliora_uncommitted_files(&backend, &missing).await),
            crate::cliora::WorktreeState::Unknown,
        );
    }

    /// 同一 reviewId、指向另一个仓库的重复链接只被解析、没有被接受：返回时仍读取最初被接受的
    /// 工作树的真实状态，不会用另一个目录的未提交数量冒充当前审查。
    #[tokio::test]
    async fn duplicate_review_link_does_not_change_the_worktree_read_on_return() {
        let fixture = crate::test_support::git_fixture("cliora-duplicate");
        let accepted = fixture.repo("accepted");
        let other = fixture.repo("other");
        for repo in [&accepted, &other] {
            git(repo, &["init", "-b", "main"]);
            fs::write(repo.join("a.txt"), "one\n").unwrap();
            git(repo, &["add", "--", "a.txt"]);
            git(repo, &["commit", "-m", "init"]);
        }
        fs::write(other.join("a.txt"), "changed\n").unwrap();
        fs::write(other.join("b.txt"), "new\n").unwrap();
        let backend = fixture.backend();
        let sources = crate::cliora::ReviewSources::default();
        let review = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
        let session = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";

        let request = crate::cliora::ReviewRequest {
            protocol_version: 3, workspace_id: None, repository_id: None, workspace_name: None,
            review_id: review.into(), session_id: session.into(), worktree_path: accepted.to_string_lossy().into_owned(), baseline: None,
        };
        sources.stage_request(&request).unwrap();
        sources.accept_path(review, session, request.worktree_path.clone()).unwrap();
        // 重复链接：解析成功，但前端因为 reviewId 已处理而忽略，不会再回执。
        assert!(sources.stage_request(&crate::cliora::ReviewRequest { worktree_path: other.to_string_lossy().into_owned(), ..request.clone() }).is_err());
        let worktree = sources.request_for(review, session, true).unwrap().worktree_path;
        assert_eq!(
            crate::cliora_uncommitted_files(&backend, std::path::Path::new(&worktree)).await,
            Some(0),
            "返回时读取的是最初被接受的干净工作树",
        );
        // 即便重复链接之后又收到一次 accepted 回执，也不覆盖已有正式来源。
        sources.accept_path(review, session, other.to_string_lossy().into_owned()).unwrap();
        let worktree = sources.request_for(review, session, true).unwrap().worktree_path;
        assert_eq!(
            crate::cliora_uncommitted_files(&backend, std::path::Path::new(&worktree)).await,
            Some(0),
        );
        assert_eq!(crate::cliora_uncommitted_files(&backend, &other).await, Some(2));
    }

    #[tokio::test]
    async fn expired_review_root_never_falls_back_to_a_parent_repository() {
        let fixture = crate::test_support::git_fixture("cliora-expired-nested");
        let parent = fixture.repo("parent");
        git(&parent, &["init", "-b", "main"]);
        let child = parent.join("child"); fs::create_dir(&child).unwrap();
        git(&child, &["init", "-b", "main"]);
        let backend = fixture.backend();
        assert_eq!(crate::cliora_uncommitted_files(&backend, &child).await, Some(0));
        fs::remove_dir_all(child.join(".git")).unwrap();
        // Without the review root guard, ordinary Git discovery still succeeds on the parent.
        git(&child, &["rev-parse", "--show-toplevel"]);
        assert_eq!(crate::cliora_uncommitted_files(&backend, &child).await, None);
    }

    #[tokio::test]
    async fn review_states_are_read_from_main_and_linked_roots_independently() {
        let fixture = crate::test_support::git_fixture("cliora-main-linked");
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "one\n").unwrap();
        git(&main, &["add", "--", "a.txt"]); git(&main, &["commit", "-m", "init"]);
        let linked = fixture.path().join("linked");
        git(&main, &["worktree", "add", "-b", "feature", linked.to_str().unwrap()]);
        fs::write(linked.join("b.txt"), "linked remains dirty\n").unwrap();
        let backend = fixture.backend();
        assert_eq!(crate::cliora_uncommitted_files(&backend, &main).await, Some(0));
        assert_eq!(crate::cliora_uncommitted_files(&backend, &linked).await, Some(1));
    }

    /// 发给前端的返回结果只有实际发送的工作区状态和读到的条数，camelCase 与 TS 类型一致。
    #[test]
    fn cliora_return_sent_serializes_in_camel_case() {
        let sent = crate::ClioraReturnSent { worktree_state: "dirty", uncommitted: Some(2) };
        assert_eq!(
            serde_json::to_value(&sent).unwrap(),
            serde_json::json!({ "worktreeState": "dirty", "uncommitted": 2 }),
        );
        let unknown = crate::ClioraReturnSent { worktree_state: "unknown", uncommitted: None };
        assert_eq!(
            serde_json::to_value(&unknown).unwrap(),
            serde_json::json!({ "worktreeState": "unknown", "uncommitted": null }),
        );
    }

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "{args:?}");
    }

    fn cliora_cherry_pick_case(case: &str) {
        use tauri::Manager;
        let skip = case.starts_with("skip"); let failure = case.starts_with("failure"); let preserve = case.ends_with("preserve");
        let fixture = crate::test_support::git_fixture("cliora-cherry-result");
        let repo = fixture.repo("A"); let other = fixture.repo("B");
        for path in [&repo, &other] {
            git(path, &["init", "-b", "main"]);
            fs::write(path.join("shared.txt"), "base\n").unwrap();
            git(path, &["add", "--", "shared.txt"]); git(path, &["commit", "-m", "base"]);
        }
        let oid = |path: &Path, reference: &str| {
            let output = Command::new(crate::test_support::system_git()).current_dir(path).args(["rev-parse", reference]).output().unwrap();
            assert!(output.status.success()); String::from_utf8(output.stdout).unwrap().trim().to_owned()
        };
        git(&repo, &["checkout", "-b", "feature"]);
        let conflict = matches!(case, "conflict" | "continue" | "partial") || failure;
        let first = if case == "partial" {
            fs::write(repo.join("picked.txt"), "first\n").unwrap(); git(&repo, &["add", "--", "picked.txt"]);
            git(&repo, &["commit", "-m", "first", "--date=2001-01-01T00:00:00Z"]);
            Some(oid(&repo, "HEAD"))
        } else { None };
        fs::write(repo.join(if conflict { "shared.txt" } else { "picked.txt" }), "picked\n").unwrap();
        git(&repo, &["add", "--", "."]); git(&repo, &["commit", "-m", "picked", "--date=2002-01-01T00:00:00Z"]);
        let patch = oid(&repo, "HEAD"); git(&repo, &["checkout", "main"]);
        if conflict && !failure {
            fs::write(repo.join("shared.txt"), "main\n").unwrap(); git(&repo, &["commit", "-am", "main"]);
        }
        if skip || preserve {
            // The service rejects root/merge commits before ancestor skipping; use a normal existing commit.
            fs::write(repo.join("existing.txt"), "already here\n").unwrap();
            git(&repo, &["add", "--", "existing.txt"]); git(&repo, &["commit", "-m", "already"]);
        }
        let before = oid(&repo, "HEAD"); let other_before = oid(&other, "HEAD");
        if failure { fs::write(repo.join("shared.txt"), "local unsaved\n").unwrap(); }
        let backend = Arc::new(fixture.backend()); let sources = crate::cliora::ReviewSources::default();
        let review_a = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
        let review_b = "1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
        let session = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";
        for (review, path) in [(review_a, &repo), (review_b, &other)] {
            let request = crate::cliora::ReviewRequest { protocol_version: 3, workspace_id: None, repository_id: None, workspace_name: None, review_id: review.into(), session_id: session.into(), worktree_path: repo_key(path), baseline: Some(oid(path, if review == review_a && preserve { "HEAD~1" } else { "HEAD" })) };
            sources.stage_request(&request).unwrap(); sources.accept_path(review, session, repo_key(path)).unwrap();
        }
        if preserve { sources.record_git_result(Some(review_a), &repo_key(&repo), crate::cliora::Outcome::Committed, &before); }
        let app = tauri::test::mock_builder().manage(Arc::clone(&backend)).manage(sources)
            .invoke_handler(tauri::generate_handler![super::cherry_pick_commits, super::complete_merge])
            .build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let path = repo_key(&repo); let mut picks = first.into_iter().collect::<Vec<_>>();
        picks.push(if skip { before.clone() } else { patch });
        let result = invoke(&window, "cherry_pick_commits", serde_json::json!({ "path": path, "oids": picks, "generation": backend.scheduler.current_generation(&path), "requestId": 99001, "reviewId": review_a }));
        if failure { assert!(result.is_err()); }
        else {
            let result = result.unwrap();
            assert_eq!(result["conflicted"], matches!(case, "conflict" | "continue" | "partial"));
            if skip { assert_eq!(result["skipped"].as_array().unwrap().len(), 1); }
            assert_eq!(result["created"], if matches!(case, "success" | "partial") { 1 } else { 0 });
            assert_eq!(result["headOid"], if matches!(case, "success" | "partial") { serde_json::json!(oid(&repo, "HEAD")) } else { serde_json::Value::Null });
        }
        if case == "continue" {
            git(&repo, &["checkout", "--theirs", "--", "shared.txt"]); git(&repo, &["add", "--", "shared.txt"]);
            let completed = invoke(&window, "complete_merge", serde_json::json!({ "path": path, "message": "", "generation": backend.scheduler.current_generation(&path), "requestId": 99002, "reviewId": review_a })).unwrap();
            assert_eq!(completed["operation"], "cherry-pick");
        }
        let snapshots = app.state::<crate::cliora::ReviewSources>().snapshots();
        let a = snapshots.iter().find(|source| source.source.review_id == review_a).unwrap();
        let b = snapshots.iter().find(|source| source.source.review_id == review_b).unwrap();
        if matches!(case, "success" | "partial" | "continue") {
            let after = oid(&repo, "HEAD"); assert_ne!(after, before);
            let result = a.result.as_ref().expect("a real created commit must be retained for source A");
            assert_eq!(result.outcome, crate::cliora::Outcome::Committed); assert_eq!(result.head_oid, after);
        } else {
            assert_eq!(oid(&repo, "HEAD"), before);
            if preserve { assert_eq!(a.result.as_ref().unwrap().head_oid, before); } else { assert!(a.result.is_none()); }
        }
        assert!(b.result.is_none()); assert_eq!(oid(&other, "HEAD"), other_before);
        assert_eq!(fs::read_to_string(other.join("shared.txt")).unwrap(), "base\n");
    }

    #[test]
    fn cliora_cherry_pick_success_records_real_source_commit() { cliora_cherry_pick_case("success"); }
    #[test]
    fn cliora_cherry_pick_all_skipped_records_no_commit() { cliora_cherry_pick_case("skip"); }
    #[test]
    fn cliora_cherry_pick_pure_conflict_records_no_commit() { cliora_cherry_pick_case("conflict"); }
    #[test]
    fn cliora_cherry_pick_failure_records_no_commit() { cliora_cherry_pick_case("failure"); }
    #[test]
    fn cliora_cherry_pick_partial_conflict_retains_created_commit() { cliora_cherry_pick_case("partial"); }
    #[test]
    fn cliora_cherry_pick_continue_is_committed_not_merged() { cliora_cherry_pick_case("continue"); }

    #[test]
    fn cliora_cherry_pick_skip_preserves_existing_result() { cliora_cherry_pick_case("skip-preserve"); }
    #[test]
    fn cliora_cherry_pick_failure_preserves_existing_result() { cliora_cherry_pick_case("failure-preserve"); }

    fn payload_after(command: &str) -> &str {
        // 定位 invoke 调用处（`invoke<T>("command"`），不被命令名清单等其他引用干扰。
        let marker = format!(">(\"{command}\"");
        let start = API_SOURCE
            .find(&marker)
            .unwrap_or_else(|| panic!("missing {command}"));
        let rest = &API_SOURCE[start + marker.len()..];
        let end = rest.find("invoke<").unwrap_or(rest.len());
        &rest[..end]
    }

    fn invoke<W>(
        webview: &W,
        cmd: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, String>
    where
        W: AsRef<tauri::Webview<tauri::test::MockRuntime>>,
    {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        webview.as_ref().clone().on_message(
            tauri::webview::InvokeRequest {
                cmd: cmd.to_string(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: if cfg!(windows) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .expect("local origin"),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
            Box::new(move |_webview, _cmd, response, _callback, _error| {
                let _ = tx.send(response);
            }),
        );
        let response = rx
            .recv_timeout(Duration::from_secs(30))
            .map_err(|_| format!("ipc timed out: {cmd}"))?;
        match response {
            tauri::ipc::InvokeResponse::Ok(body) => {
                body.deserialize().map_err(|error| error.to_string())
            }
            tauri::ipc::InvokeResponse::Err(tauri::ipc::InvokeError(value)) => {
                Err(value.to_string())
            }
        }
    }

    #[test]
    fn frontend_and_ipc_use_request_id_camel_case() {
        for command in [
            "add_repository",
            "create_repository",
            "open_repository",
            "refresh_status",
            "load_diff",
            "stage_files",
            "unstage_files",
            "stage_hunks",
            "stage_lines",
            "commit_changes",
            "clone_repository",
            "remote_state",
            "add_remote",
            "set_remote_url",
            "rename_remote",
            "remove_remote_preview",
            "remove_remote",
            "set_remote_push_url",
            "fetch_remote",
            "submodule_list",
            "submodule_update",
            "fetch_branches",
            "batch_sync_preview",
            "batch_sync_apply",
            "pull_fast_forward",
            "push_branch",
            "force_push_preview",
            "force_push_with_lease",
            "pull_config_hint",
            "publish_branch",
            "associate_upstream",
            "set_upstream",
            "commit_and_push",
            "branch_state",
            "create_branch",
            "switch_branch",
            "delete_branch",
            "delete_remote_branch",
            "tag_state",
            "tag_range",
            "create_tag",
            "delete_tag",
            "push_tag",
            "history_page",
            "commit_detail",
            "commit_file_diff",
            "file_history",
            "repository_path_search",
            "repository_content_search",
            "task_review",
            "load_task_diff",
            "task_review_token",
            "stash_state",
            "save_stash",
            "apply_stash",
            "delete_stash",
            "merge_preview",
            "start_merge",
            "merge_session",
            "conflict_view",
            "resolve_conflict",
            "complete_merge",
            "abort_merge",
            "undo_commit",
            "reflog_list",
            "reflog_restore_preview",
            "reflog_restore",
            "interactive_rebase_plan",
            "interactive_rebase_start",
            "discard_changes",
            "tag_move",
            "tag_push_force",
            "tag_fetch",
            "tag_verify",
            "tag_changelog_export",
            "compare_files_page",
            "git_config_list_all",
            "identity_profile_apply",
            "ignore_file_read",
            "ignore_file_write",
            "ignored_tracked_files",
            "untrack_paths",
            "discard_backups_list",
            "discard_backup_restore",
        ] {
            let payload = payload_after(command);
            assert!(payload.contains("requestId"), "{command}: {payload}");
            assert!(!payload.contains("request_id"), "{command}: {payload}");
        }

        let fixture = crate::test_support::git_fixture("ipc-contract");
        let repo = fixture.repo("demo");
        fs::create_dir_all(repo.join("sub")).unwrap();
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file one.txt"), "before\n").unwrap();
        git(&repo, &["add", "--", "file one.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        fs::write(repo.join("file one.txt"), "before\nafter\n").unwrap();
        let plain = fixture.path().join("plain-dir");
        fs::create_dir(&plain).unwrap();
        fs::write(plain.join("keep.txt"), b"same").unwrap();

        let backend = Arc::new(fixture.backend());
        let app = tauri::test::mock_builder()
            .manage(Arc::clone(&backend))
            .manage(crate::cliora::ReviewSources::default())
            .invoke_handler(tauri::generate_handler![
                super::add_repository,
                super::create_repository,
                super::open_repository,
                super::refresh_status,
                super::load_diff,
                super::stage_files,
                super::unstage_files,
                super::stage_hunks,
                super::stage_lines,
                super::commit_changes,
                super::clone_repository,
                super::fetch_remote,
                super::commit_and_push,
                super::delete_branch,
                super::history_page,
                super::delete_stash,
                super::revert_commits,
                super::merge_session,
                super::abort_merge,
                super::undo_commit,
                super::amend_commit,
                super::discard_changes
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("ipc test app");
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("ipc test window");

        for (cmd, body) in [
            (
                "add_repository",
                serde_json::json!({"path": "/tmp/unused", "request_id": 1}),
            ),
            (
                "create_repository",
                serde_json::json!({"path": "/tmp/unused", "request_id": 1}),
            ),
            (
                "open_repository",
                serde_json::json!({"path": "/tmp/unused", "request_id": 1}),
            ),
            (
                "refresh_status",
                serde_json::json!({"path": "/tmp/unused", "generation": 1, "request_id": 1}),
            ),
            (
                "load_diff",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "relative": "a",
                    "staged": false,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "stage_files",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "paths": ["a"],
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "unstage_files",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "paths": ["a"],
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "stage_hunks",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "relative": "a",
                    "staged": false,
                    "hunks": [0],
                    "snapshot": "abc",
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "stage_lines",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "relative": "a",
                    "staged": false,
                    "lines": [{"hunkIndex": 0, "kind": "add", "oldNo": null, "newNo": 3}],
                    "snapshot": "abc",
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "commit_changes",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "message": "note",
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "clone_repository",
                serde_json::json!({
                    "url": "https://example.com/app.git",
                    "parent": "/tmp/unused",
                    "name": "app",
                    "request_id": 1
                }),
            ),
            (
                "fetch_remote",
                serde_json::json!({"path": "/tmp/unused", "generation": 1, "request_id": 1}),
            ),
            (
                "commit_and_push",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "message": "note",
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "delete_branch",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "name": "topic",
                    "confirmUnmerged": false,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "history_page",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "query": "",
                    "offset": 0,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "delete_stash",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "oid": "abc",
                    "confirm": false,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "revert_commits",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "oids": ["abc"],
                    "expectedHead": "def",
                    "confirm": false,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "merge_session",
                serde_json::json!({"path": "/tmp/unused", "generation": 1, "request_id": 1}),
            ),
            (
                "abort_merge",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "confirm": false,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "undo_commit",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "expectedHead": "abc",
                    "confirm": false,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "amend_commit",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "expectedHead": "abc",
                    "message": "next",
                    "includeStaged": false,
                    "stagedToken": "def",
                    "confirm": false,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
            (
                "discard_changes",
                serde_json::json!({
                    "path": "/tmp/unused",
                    "paths": ["a"],
                    "confirm": false,
                    "generation": 1,
                    "request_id": 1
                }),
            ),
        ] {
            let error = invoke(&window, cmd, body).expect_err(cmd);
            assert!(error.contains("requestId"), "{cmd}: {error}");
        }

        let repo_path = repo_key(&crate::git::ops::canonical_existing(&repo).unwrap());
        let sub_path = repo_key(&repo.join("sub"));
        let opened = invoke(
            &window,
            "add_repository",
            serde_json::json!({"path": sub_path, "requestId": 11}),
        )
        .expect("add");
        assert_eq!(opened["summary"]["path"], repo_path);
        assert_eq!(opened["snapshot"]["branch"]["name"], "main");
        assert_eq!(opened["snapshot"]["branch"]["liveRemoteChecked"], false);
        assert!(opened["snapshot"]["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|file| file["path"] == "file one.txt"));
        let generation = opened["generation"].as_u64().unwrap();
        let refreshed = invoke(
            &window,
            "refresh_status",
            serde_json::json!({"path": repo_path, "generation": generation, "requestId": 12}),
        )
        .expect("refresh");
        assert_eq!(refreshed["branch"]["name"], "main");
        let diff = invoke(
            &window,
            "load_diff",
            serde_json::json!({
                "path": repo_path,
                "relative": "file one.txt",
                "staged": false,
                "generation": generation,
                "requestId": 13
            }),
        )
        .expect("diff");
        assert!(diff["text"].as_str().unwrap().contains("+after"));
        let reopened = invoke(
            &window,
            "open_repository",
            serde_json::json!({"path": repo_path, "requestId": 14}),
        )
        .expect("open");
        assert_eq!(reopened["summary"]["path"], repo_path);
        let plain_path = repo_key(&plain);
        let created = invoke(
            &window,
            "create_repository",
            serde_json::json!({"path": plain_path, "requestId": 15}),
        )
        .expect("create");
        assert_eq!(created["summary"]["name"], "plain-dir");
        assert!(plain.join(".git").is_dir());
        assert_eq!(fs::read(plain.join("keep.txt")).unwrap(), b"same");
        backend.watches.stop();
    }

    #[test]
    fn change_request_switch_ipc_defaults_off_and_keeps_camel_case() {
        let fixture = crate::test_support::git_fixture("ipc-change-requests");
        let backend = Arc::new(fixture.backend());
        let app = tauri::test::mock_builder()
            .manage(Arc::clone(&backend))
            .invoke_handler(tauri::generate_handler![
                super::set_change_requests_enabled,
                super::get_settings
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        // 升级/新装：IPC 上读到的就是关闭，前端不需要额外推断。
        let initial = invoke(&window, "get_settings", serde_json::json!({})).expect("settings");
        assert_eq!(initial["changeRequestsEnabled"], false);

        // snake_case 参数必须被拒绝，否则前端 camelCase 契约会悄悄失效。
        let snake = invoke(
            &window,
            "set_change_requests_enabled",
            serde_json::json!({ "change_requests_enabled": true }),
        )
        .expect_err("snake_case must be rejected");
        assert!(snake.contains("changeRequestsEnabled"), "{snake}");
        assert!(!backend.store.change_requests_enabled());

        invoke(
            &window,
            "set_change_requests_enabled",
            serde_json::json!({ "changeRequestsEnabled": true }),
        )
        .expect("camelCase");
        assert!(backend.store.change_requests_enabled());
        let after = invoke(&window, "get_settings", serde_json::json!({})).expect("settings");
        assert_eq!(after["changeRequestsEnabled"], true);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&fs::read_to_string(backend.store.path()).unwrap())
                .unwrap()["changeRequestsEnabled"],
            true
        );
        backend.watches.stop();
    }

    #[test]
    fn change_request_commands_are_gated_and_use_camel_case_arguments() {
        let fixture = crate::test_support::git_fixture("ipc-change-request-commands");
        let backend = Arc::new(fixture.backend());
        let app = tauri::test::mock_builder()
            .manage(Arc::clone(&backend))
            .invoke_handler(tauri::generate_handler![
                super::change_request_prepare,
                super::change_request_create,
                super::change_request_token_status,
                super::change_request_set_token,
                super::change_request_delete_token,
                super::set_change_requests_enabled
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let path = repo_key(fixture.path());

        // snake_case 参数被拒绝，前端必须传 camelCase。
        for (cmd, body) in [
            (
                "change_request_prepare",
                serde_json::json!({ "path": path, "remote": null, "generation": 0, "request_id": 1 }),
            ),
            (
                "change_request_create",
                serde_json::json!({
                    "path": path,
                    "remote": "origin",
                    "targetBranch": "main",
                    "title": "t",
                    "body": "",
                    "generation": 0,
                    "request_id": 1
                }),
            ),
            (
                "change_request_token_status",
                serde_json::json!({ "path": path, "remote": "origin", "generation": 0, "request_id": 1 }),
            ),
            (
                "change_request_set_token",
                serde_json::json!({ "path": path, "remote": "origin", "token": "t", "generation": 0, "request_id": 1 }),
            ),
            (
                "change_request_delete_token",
                serde_json::json!({ "path": path, "remote": "origin", "generation": 0, "request_id": 1 }),
            ),
        ] {
            let error = invoke(&window, cmd, body).expect_err(cmd);
            assert!(error.contains("requestId"), "{cmd}: {error}");
        }

        // 关闭时全部拒绝：不读钥匙串、不探测远程、不发平台请求。
        for (cmd, body) in [
            (
                "change_request_prepare",
                serde_json::json!({ "path": path, "remote": null, "generation": 0, "requestId": 1 }),
            ),
            (
                "change_request_create",
                serde_json::json!({
                    "path": path,
                    "remote": "origin",
                    "targetBranch": "main",
                    "title": "标题",
                    "body": "",
                    "generation": 0,
                    "requestId": 1
                }),
            ),
            (
                "change_request_token_status",
                serde_json::json!({ "path": path, "remote": "origin", "generation": 0, "requestId": 1 }),
            ),
            (
                "change_request_set_token",
                serde_json::json!({ "path": path, "remote": "origin", "token": "token-value-1234", "generation": 0, "requestId": 1 }),
            ),
            (
                "change_request_delete_token",
                serde_json::json!({ "path": path, "remote": "origin", "generation": 0, "requestId": 1 }),
            ),
        ] {
            let error = invoke(&window, cmd, body).expect_err(cmd);
            assert!(error.contains("已关闭"), "{cmd}: {error}");
        }

        // 启用后应用参数进入实际解析：这里刻意用一个不是仓库的目录。
        invoke(
            &window,
            "set_change_requests_enabled",
            serde_json::json!({ "changeRequestsEnabled": true }),
        )
        .expect("enable");
        let error = invoke(
            &window,
            "change_request_prepare",
            serde_json::json!({ "path": path, "remote": null, "generation": 0, "requestId": 2 }),
        )
        .expect_err("prepare on non-repository");
        assert!(error.contains("不是 Git 仓库"), "{error}");
        backend.watches.stop();
    }

    /// R11：旧单槽位外部工具配置经 get_settings 返回时已迁移为 tools + defaults。
    #[test]
    fn get_settings_returns_migrated_external_tools() {
        let fixture = crate::test_support::git_fixture("ipc-external-tools-migrate");
        let backend = Arc::new(fixture.backend());
        backend
            .store
            .set_external_tools(crate::model::ExternalToolsConfig {
                editor: crate::model::ExternalToolEntry {
                    preset_id: Some("vscode".into()),
                    executable: "/opt/code/code".into(),
                    args: vec!["{repo}".into()],
                },
                ..Default::default()
            })
            .unwrap();
        let app = tauri::test::mock_builder()
            .manage(Arc::clone(&backend))
            .invoke_handler(tauri::generate_handler![super::get_settings])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let settings = invoke(&window, "get_settings", serde_json::json!({})).expect("settings");
        let tools = &settings["externalTools"];
        assert_eq!(tools["editor"]["executable"], "");
        assert_eq!(tools["tools"][0]["id"], "legacy-editor");
        assert_eq!(tools["tools"][0]["kind"], "editor");
        assert_eq!(tools["tools"][0]["executable"], "/opt/code/code");
        assert_eq!(tools["tools"][0]["name"], "Visual Studio Code");
        assert_eq!(tools["defaults"]["editor"], "legacy-editor");
        // 磁盘上的原始设置不被读取改写，下一次保存才写入新结构。
        assert_eq!(backend.store.snapshot().external_tools.editor.executable, "/opt/code/code");
    }

    #[test]
    fn core_git_enhancement_ipc_and_controlled_file_io_work_without_fs_plugin() {
        let fixture = crate::test_support::git_fixture("ipc-enhancements");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "first"]);
        fs::write(repo.join("a.txt"), "one\ntwo-staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        fs::write(repo.join("a.txt"), "one\ntwo-staged\ntwo-unstaged\n").unwrap();

        let backend = Arc::new(fixture.backend());
        let temps = Arc::new(crate::external_tools::ExternalDiffTemps::default());
        let app = tauri::test::mock_builder()
            .manage(Arc::clone(&backend))
            .manage(Arc::clone(&temps))
            .invoke_handler(tauri::generate_handler![
                super::get_settings,
                super::open_repository,
                super::reset_preview,
                super::commit_template,
                super::resolve_revision,
                super::line_history,
                super::export_patch,
                super::read_patch_file,
                super::apply_patch_preview,
                super::apply_patch,
                super::git_config_list,
                super::git_config_set,
                super::git_config_unset,
                super::detect_external_tools,
                super::set_external_tools,
                super::save_review_markdown,
                super::git_activity_log,
                super::clear_git_activity_log,
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        let settings = invoke(&window, "get_settings", serde_json::json!({})).expect("settings");
        assert!(settings.get("externalTools").is_some());

        let repo_path = repo_key(&crate::git::ops::canonical_existing(&repo).unwrap());
        let opened = invoke(
            &window,
            "open_repository",
            serde_json::json!({ "path": repo_path, "requestId": 100 }),
        )
        .expect("open");
        let generation = opened["generation"].as_u64().unwrap();

        // camelCase 校验：snake_case 必须被拒绝
        let bad_case = invoke(
            &window,
            "reset_preview",
            serde_json::json!({ "path": repo_path, "target": "HEAD", "generation": generation, "request_id": 101 }),
        )
        .expect_err("snake_case");
        assert!(bad_case.contains("requestId"), "{bad_case}");

        let preview = invoke(
            &window,
            "reset_preview",
            serde_json::json!({ "path": repo_path, "target": "HEAD", "generation": generation, "requestId": 101 }),
        )
        .expect("reset_preview");
        assert_eq!(preview["canReset"], true);

        let resolved = invoke(
            &window,
            "resolve_revision",
            serde_json::json!({ "path": repo_path, "rev": "HEAD", "generation": generation, "requestId": 102 }),
        )
        .expect("resolve_revision");
        assert_eq!(resolved["summary"], "first");

        let line_hist = invoke(
            &window,
            "line_history",
            serde_json::json!({
                "path": repo_path,
                "filePath": "a.txt",
                "startLine": 1,
                "endLine": 2,
                "generation": generation,
                "requestId": 103
            }),
        )
        .expect("line_history");
        assert_eq!(line_hist["entries"].as_array().unwrap().len(), 1);

        // R7: export_patch 原子写出 + stagedOnly: true 区分暂存与未暂存 + read_patch_file 校验
        let staged_exported = invoke(
            &window,
            "export_patch",
            serde_json::json!({
                "path": repo_path,
                "source": { "kind": "worktree", "paths": ["a.txt"], "stagedOnly": true },
                "generation": generation,
                "requestId": 1031
            }),
        )
        .expect("export_patch stagedOnly");
        let staged_text = staged_exported["patchText"].as_str().unwrap();
        assert!(staged_text.contains("+two-staged"), "{staged_text}");
        assert!(!staged_text.contains("two-unstaged"), "{staged_text}");

        let patch_dest = fixture.path().join("exported.patch");
        let exported = invoke(
            &window,
            "export_patch",
            serde_json::json!({
                "path": repo_path,
                "source": { "kind": "worktree", "paths": ["a.txt"], "stagedOnly": false },
                "destPath": repo_key(&patch_dest),
                "generation": generation,
                "requestId": 104
            }),
        )
        .expect("export_patch");
        assert!(exported["patchText"].as_str().unwrap().contains("+two-unstaged"));
        assert!(patch_dest.is_file());

        let read_back = invoke(
            &window,
            "read_patch_file",
            serde_json::json!({ "filePath": repo_key(&patch_dest) }),
        )
        .expect("read_patch_file");
        assert_eq!(read_back["content"], exported["patchText"]);

        // read_patch_file 拒绝目录、二进制 NUL 与 > 4 MiB 超限文件
        let dir_err = invoke(
            &window,
            "read_patch_file",
            serde_json::json!({ "filePath": repo_key(fixture.path()) }),
        )
        .expect_err("directory rejected");
        assert!(dir_err.contains("patch_not_file"), "{dir_err}");

        let bin_patch = fixture.path().join("bin.patch");
        fs::write(&bin_patch, b"diff\0binary").unwrap();
        let bin_err = invoke(
            &window,
            "read_patch_file",
            serde_json::json!({ "filePath": repo_key(&bin_patch) }),
        )
        .expect_err("binary rejected");
        assert!(bin_err.contains("patch_binary"), "{bin_err}");

        let huge_patch = fixture.path().join("huge.patch");
        fs::write(&huge_patch, vec![b'a'; crate::git::patch::MAX_PATCH_BYTES + 1]).unwrap();
        let huge_err = invoke(
            &window,
            "read_patch_file",
            serde_json::json!({ "filePath": repo_key(&huge_patch) }),
        )
        .expect_err("oversized rejected");
        assert!(huge_err.contains("patch_too_large"), "{huge_err}");

        // R11: save_review_markdown 原子写出 + 拒绝目录与 NUL
        let md_dest = fixture.path().join("review.md");
        let saved_md = invoke(
            &window,
            "save_review_markdown",
            serde_json::json!({ "filePath": repo_key(&md_dest), "content": "# Review\n- Looks good\n" }),
        )
        .expect("save_review_markdown");
        assert_eq!(fs::read_to_string(&md_dest).unwrap(), "# Review\n- Looks good\n");
        assert_eq!(saved_md["byteLen"], "# Review\n- Looks good\n".len() as u64);

        let nul_md_err = invoke(
            &window,
            "save_review_markdown",
            serde_json::json!({ "filePath": repo_key(&md_dest), "content": "bad\0md" }),
        )
        .expect_err("nul rejected");
        assert!(nul_md_err.contains("invalid_content"), "{nul_md_err}");

        // R8: git_config_list / set / unset
        let set_cfg = invoke(
            &window,
            "git_config_set",
            serde_json::json!({
                "path": repo_path,
                "scope": "local",
                "key": "user.name",
                "value": "IPC User",
                "generation": generation,
                "requestId": 105
            }),
        )
        .expect("git_config_set");
        let gen2 = set_cfg["generation"].as_u64().unwrap();
        let entry = set_cfg["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["key"] == "user.name")
            .unwrap();
        assert_eq!(entry["localValue"], "IPC User");

        let unset_cfg = invoke(
            &window,
            "git_config_unset",
            serde_json::json!({
                "path": repo_path,
                "scope": "local",
                "key": "user.name",
                "generation": gen2,
                "requestId": 106
            }),
        )
        .expect("git_config_unset");
        let entry_after = unset_cfg["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["key"] == "user.name")
            .unwrap();
        assert!(entry_after["localValue"].is_null());

        // R12: git_activity_log & clear_git_activity_log
        let log = invoke(
            &window,
            "git_activity_log",
            serde_json::json!({ "path": repo_path }),
        )
        .expect("git_activity_log");
        assert!(!log.as_array().unwrap().is_empty());
        invoke(
            &window,
            "clear_git_activity_log",
            serde_json::json!({ "path": repo_path }),
        )
        .expect("clear_git_activity_log");
        let log_empty = invoke(
            &window,
            "git_activity_log",
            serde_json::json!({ "path": repo_path }),
        )
        .expect("git_activity_log empty");
        assert!(log_empty.as_array().unwrap().is_empty());

        // R9: detect_external_tools
        let detected = invoke(&window, "detect_external_tools", serde_json::json!({}))
            .expect("detect_external_tools");
        assert!(detected.is_array());

        backend.watches.stop();
    }

    #[test]
    fn git_ux_enhancement_ipc_commands_preserve_camel_case_boundary() {
        let fixture = crate::test_support::git_fixture("git-ux-ipc-contract");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "v1\n").unwrap();
        fs::write(repo.join(".gitignore"), "*.log\n").unwrap();
        git(&repo, &["add", "--", "a.txt", ".gitignore"]);
        git(&repo, &["commit", "-m", "c1"]);
        let c1 = String::from_utf8(
            Command::new(crate::test_support::system_git())
                .current_dir(&repo)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        fs::write(repo.join("a.txt"), "v2\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "c2"]);
        let c2 = String::from_utf8(
            Command::new(crate::test_support::system_git())
                .current_dir(&repo)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        fs::write(repo.join("a.txt"), "v3\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "c3"]);
        let c3 = String::from_utf8(
            Command::new(crate::test_support::system_git())
                .current_dir(&repo)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        git(&repo, &["branch", "other", &c1]);

        let backend = Arc::new(fixture.backend());
        let pending_cli = crate::cli::PendingCliLaunch::default();
        pending_cli.set(crate::cli::CliLaunchRequest::OpenPath {
            path: repo_key(&repo),
        });

        let app = tauri::test::mock_builder()
            .manage(Arc::clone(&backend))
            .manage(pending_cli)
            .invoke_handler(tauri::generate_handler![
                super::open_repository,
                super::get_settings,
                super::set_keybindings,
                super::set_diff_algorithm,
                super::set_repo_autolinks,
                super::set_experimental_workbench,
                super::take_cli_launch,
                super::switch_branch_with_stash,
                super::restore_commit_file_preview,
                super::restore_commit_file,
                super::commit_worktree_file_diff,
                super::bisect_state,
                super::bisect_start,
                super::bisect_mark,
                super::bisect_reset,
                super::clean_preview,
                super::clean_untracked
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("mock window");

        // R8: take_cli_launch 消费即清空
        let first_launch = invoke(&window, "take_cli_launch", serde_json::json!({}))
            .expect("take_cli_launch first");
        assert_eq!(first_launch["kind"], "openPath");
        assert_eq!(first_launch["path"], repo_key(&repo));
        let second_launch = invoke(&window, "take_cli_launch", serde_json::json!({}))
            .expect("take_cli_launch second");
        assert!(second_launch.is_null());

        // R7: get_settings 与 set_keybindings 往返一致
        let saved_kb = invoke(
            &window,
            "set_keybindings",
            serde_json::json!({
                "keybindings": {
                    "git.pull": "Mod+Shift+L",
                    "view.history": null
                }
            }),
        )
        .expect("set_keybindings");
        assert_eq!(saved_kb["git.pull"], "Mod+Shift+L");
        assert!(saved_kb["view.history"].is_null());

        let settings = invoke(&window, "get_settings", serde_json::json!({}))
            .expect("get_settings");
        assert_eq!(settings["keybindings"]["git.pull"], "Mod+Shift+L");
        assert!(settings["keybindings"]["view.history"].is_null());
        assert_eq!(settings["diffAlgorithm"], "myers");
        assert_eq!(settings["experimentalWorkbench"], false);

        // R2: set_experimental_workbench 往返一致
        invoke(
            &window,
            "set_experimental_workbench",
            serde_json::json!({ "enabled": true }),
        )
        .expect("set_experimental_workbench true");
        let settings_exp = invoke(&window, "get_settings", serde_json::json!({}))
            .expect("get_settings after experimentalWorkbench");
        assert_eq!(settings_exp["experimentalWorkbench"], true);
        invoke(
            &window,
            "set_experimental_workbench",
            serde_json::json!({ "enabled": false }),
        )
        .expect("set_experimental_workbench false");

        // R2 & R5: set_diff_algorithm 与 set_repo_autolinks 往返一致
        invoke(
            &window,
            "set_diff_algorithm",
            serde_json::json!({ "diffAlgorithm": "histogram" }),
        )
        .expect("set_diff_algorithm");
        let saved_links = invoke(
            &window,
            "set_repo_autolinks",
            serde_json::json!({
                "repoKey": repo_key(&repo),
                "rules": [{
                    "id": "jira",
                    "pattern": "PROJ-(\\d+)",
                    "urlTemplate": "https://tracker.example.com/browse/PROJ-{1}",
                    "enabled": true
                }]
            }),
        )
        .expect("set_repo_autolinks");
        assert_eq!(saved_links[0]["id"], "jira");
        let settings2 = invoke(&window, "get_settings", serde_json::json!({}))
            .expect("get_settings after update");
        assert_eq!(settings2["diffAlgorithm"], "histogram");
        assert_eq!(
            settings2["autolinks"][repo_key(&repo)][0]["urlTemplate"],
            "https://tracker.example.com/browse/PROJ-{1}"
        );

        let repo_path = repo_key(&repo);
        let opened = invoke(
            &window,
            "open_repository",
            serde_json::json!({ "path": repo_path, "requestId": 201 }),
        )
        .expect("open_repository");
        // 停止后台文件监视器，避免测试内直接 fs::write/remove_file 触发异步代次递增导致竞态 stale
        backend.watches.stop();
        let mut generation = backend.scheduler.current_generation(&repo_path).max(opened["generation"].as_u64().unwrap());

        // R4: clean_preview & clean_untracked
        fs::write(repo.join("junk.txt"), "junk\n").unwrap();
        fs::write(repo.join("keep.txt"), "keep\n").unwrap();
        fs::write(repo.join("debug.log"), "ignored\n").unwrap();
        let clean_prev = invoke(
            &window,
            "clean_preview",
            serde_json::json!({
                "path": repo_path,
                "includeDirectories": false,
                "includeIgnored": true,
                "generation": generation,
                "requestId": 202
            }),
        )
        .expect("clean_preview");
        assert_eq!(clean_prev["includeIgnored"], true);
        let entries = clean_prev["entries"].as_array().unwrap();
        assert!(entries.iter().any(|e| e["path"] == "junk.txt" && e["ignored"] == false));
        assert!(entries.iter().any(|e| e["path"] == "debug.log" && e["ignored"] == true));

        let cleaned = invoke(
            &window,
            "clean_untracked",
            serde_json::json!({
                "path": repo_path,
                "paths": ["junk.txt", "debug.log"],
                "includeDirectories": false,
                "includeIgnored": true,
                "generation": generation,
                "requestId": 203
            }),
        )
        .expect("clean_untracked");
        generation = cleaned["generation"].as_u64().unwrap();
        assert!(!repo.join("junk.txt").exists());
        assert!(!repo.join("debug.log").exists());
        assert!(repo.join("keep.txt").exists());
        fs::remove_file(repo.join("keep.txt")).unwrap();

        // R2: commit_worktree_file_diff, restore_commit_file_preview, restore_commit_file
        let wt_diff = invoke(
            &window,
            "commit_worktree_file_diff",
            serde_json::json!({
                "path": repo_path,
                "commitOid": c1,
                "relative": "a.txt",
                "generation": generation,
                "requestId": 204
            }),
        )
        .expect("commit_worktree_file_diff");
        assert!(wt_diff["lines"].as_array().unwrap().iter().any(|l| l["text"] == "-v1"));

        let rest_prev = invoke(
            &window,
            "restore_commit_file_preview",
            serde_json::json!({
                "path": repo_path,
                "commitOid": c2,
                "parentOid": c1,
                "mode": "before",
                "relative": "a.txt",
                "generation": generation,
                "requestId": 205
            }),
        )
        .expect("restore_commit_file_preview");
        assert_eq!(rest_prev["sourceOid"], c1);
        assert_eq!(rest_prev["action"], "write");

        let restored = invoke(
            &window,
            "restore_commit_file",
            serde_json::json!({
                "path": repo_path,
                "commitOid": c2,
                "parentOid": c1,
                "mode": "before",
                "relative": "a.txt",
                "generation": generation,
                "requestId": 206
            }),
        )
        .expect("restore_commit_file");
        generation = restored["generation"].as_u64().unwrap();
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "v1\n");

        // R1: switch_branch_with_stash (当前 a.txt 已修改为 v1，与 HEAD v3 不同)
        let switched = invoke(
            &window,
            "switch_branch_with_stash",
            serde_json::json!({
                "path": repo_path,
                "name": "other",
                "trackAsName": null,
                "mode": "keep",
                "includeUntracked": false,
                "generation": generation,
                "requestId": 207
            }),
        )
        .expect("switch_branch_with_stash");
        assert_eq!(switched["kept"], true);
        assert_eq!(switched["applied"], false);
        assert_eq!(switched["snapshot"]["branch"]["name"], "other");
        // 切回 main 准备测 R3 bisect
        git(&repo, &["switch", "main"]);
        let reopened = invoke(
            &window,
            "open_repository",
            serde_json::json!({ "path": repo_path, "requestId": 208 }),
        )
        .expect("reopen");
        backend.watches.stop();
        generation = backend.scheduler.current_generation(&repo_path).max(reopened["generation"].as_u64().unwrap());

        // R3: bisect_state / bisect_start / bisect_mark / bisect_reset
        let inactive = invoke(
            &window,
            "bisect_state",
            serde_json::json!({
                "path": repo_path,
                "generation": generation,
                "requestId": 209
            }),
        )
        .expect("bisect_state inactive");
        assert_eq!(inactive["active"], false);

        let started = invoke(
            &window,
            "bisect_start",
            serde_json::json!({
                "path": repo_path,
                "badRev": c3,
                "goodRev": c1,
                "generation": generation,
                "requestId": 210
            }),
        )
        .expect("bisect_start");
        generation = started["generation"].as_u64().unwrap();
        assert_eq!(started["bisectState"]["active"], true);

        let marked = invoke(
            &window,
            "bisect_mark",
            serde_json::json!({
                "path": repo_path,
                "verdict": "good",
                "oid": null,
                "generation": generation,
                "requestId": 211
            }),
        )
        .expect("bisect_mark");
        generation = marked["generation"].as_u64().unwrap();
        assert_eq!(marked["bisectState"]["culpritOid"], c3);

        let reset = invoke(
            &window,
            "bisect_reset",
            serde_json::json!({
                "path": repo_path,
                "confirmDirty": false,
                "generation": generation,
                "requestId": 212
            }),
        )
        .expect("bisect_reset");
        assert_eq!(reset["bisectState"]["active"], false);
        assert_eq!(reset["snapshot"]["branch"]["name"], "main");

        backend.watches.stop();
    }
}

async fn workspace_io<T: Send + 'static>(work: impl FnOnce() -> Result<T, AppError> + Send + 'static) -> Result<T, AppError> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|_| AppError::new("workspace", "项目读取已中断"))?
}
#[tauri::command]
async fn workspace_list(state: State<'_, Arc<Backend>>) -> Result<workspaces::Projects, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::list(&backend.store)).await
}
#[tauri::command]
async fn workspace_create(state: State<'_, Arc<Backend>>, name: String) -> Result<workspaces::Projects, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::create(&backend.store, &name)).await
}
#[tauri::command]
async fn workspace_preview(state: State<'_, Arc<Backend>>, path: String) -> Result<workspaces::Preview, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::preview(&backend.store, &path)).await
}
#[tauri::command]
async fn workspace_attach(state: State<'_, Arc<Backend>>, preview: workspaces::Preview, adopt: bool) -> Result<workspaces::Projects, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::attach(&backend.store, preview, adopt)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn workspace_update(state: State<'_, Arc<Backend>>, manifest: workspaces::Manifest, expected_revision: u64) -> Result<workspaces::Projects, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::update(&backend.store, manifest, expected_revision)).await
}
#[tauri::command]
async fn workspace_refresh(state: State<'_, Arc<Backend>>, id: String) -> Result<workspaces::Projects, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::refresh(&backend.store, &id)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn workspace_publish(state: State<'_, Arc<Backend>>, id: String, expected_revision: u64, path: String) -> Result<workspaces::Projects, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::publish(&backend.store, &id, expected_revision, &path)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn workspace_favorite(state: State<'_, Arc<Backend>>, id: String, repository_id: String, enabled: bool) -> Result<workspaces::Projects, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::favorite(&backend.store, &id, &repository_id, enabled)).await
}
#[tauri::command(rename_all = "camelCase")]
async fn workspace_candidates(state: State<'_, Arc<Backend>>, paths: Vec<String>, request_id: u64) -> Result<Vec<workspaces::Candidate>, AppError> {
    workspaces::candidates(state.inner(), paths, request_id, None).await
}
#[tauri::command(rename_all = "camelCase")]
async fn workspace_discover(state: State<'_, Arc<Backend>>, discovery: State<'_, Arc<workspaces::Discovery>>, root: String, request_id: u64) -> Result<workspaces::DiscoveryResult, AppError> {
    use std::sync::atomic::Ordering;
    let discovery = Arc::clone(discovery.inner());
    // One discovery at a time; a second call must not reset an active caller's cancel token.
    static RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if RUNNING.swap(true, Ordering::SeqCst) { return Err(AppError::new("workspace_busy", "仓库发现正在进行，请先取消或等待")); }
    struct Guard;
    impl Drop for Guard { fn drop(&mut self) { RUNNING.store(false, Ordering::SeqCst); } }
    let _guard = Guard;
    discovery.0.store(false, Ordering::SeqCst);
    let scan = Arc::clone(&discovery);
    let (paths, issues, partial) = workspace_io(move || workspaces::discover_paths(&root, &scan.0)).await?;
    let mut candidates = issues;
    candidates.extend(workspaces::candidates(state.inner(), paths, request_id, Some(discovery.clone())).await?);
    Ok(workspaces::DiscoveryResult { candidates, partial, cancelled: discovery.0.load(Ordering::SeqCst) })
}
#[tauri::command]
fn workspace_cancel_discovery(discovery: State<'_, Arc<workspaces::Discovery>>) {
    discovery.0.store(true, std::sync::atomic::Ordering::SeqCst);
}
#[tauri::command]
async fn workspace_delete(state: State<'_, Arc<Backend>>, id: String) -> Result<workspaces::Projects, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::delete(&backend.store, &id)).await
}
#[tauri::command]
async fn workspace_preview_link(state: State<'_, Arc<Backend>>, url: String) -> Result<workspaces::Preview, AppError> {
    let backend = Arc::clone(state.inner());
    workspace_io(move || workspaces::preview_link(&backend.store, &url)).await
}
#[tauri::command]
fn workspace_open_in_cliora<R: Runtime>(app: AppHandle<R>, path: String, repository_id: String) -> Result<(), AppError> {
    workspaces::open_in_cliora(&app, &path, &repository_id)
}
