//! 远端能力的 Tauri 命令：只做参数转交，实现与校验都在 twiglane-remote。

use std::sync::Arc;

use serde_json::Value;
use tauri::{ipc::Channel, AppHandle, Runtime, State};

use crate::cliora_launch::{notify_checked_cliora, open_checked_cliora};
use crate::error::AppError;
use crate::git::clone_task::{Progress as CloneProgress, Task as CloneTask};
use crate::git::ops::Backend;
use crate::remote_ssh::{self, InstallProgress, InstallRequest, Probe, RemoteSsh, Settings, TargetView};
use crate::remote_worktree::{
    self, review, BrowseOpenRequest, CallRequest, DiffRequest, OpenRequest, Progress,
    RemoteChangeRequest, RemoteFileCopyRequest, RemoteWorktrees, Target, WriteRequest,
};
use crate::state::SshTarget;
use crate::OpenerHandle;

type Result<T> = std::result::Result<T, AppError>;
type Backends<'a> = State<'a, Arc<Backend>>;
type Worktrees<'a> = State<'a, Arc<RemoteWorktrees>>;
type Ssh<'a> = State<'a, Arc<RemoteSsh>>;

/// 把进度转发到前端通道。界面已离开时发送失败，不影响操作本身。
fn forward<T: tauri::ipc::IpcResponse + Send + Sync + 'static>(channel: Channel<T>) -> twiglane_remote::Channel<T> {
    twiglane_remote::Channel::new(move |progress| {
        let _ = channel.send(progress);
    })
}

#[tauri::command]
pub(crate) async fn remote_review_begin<R: Runtime>(
    app: AppHandle<R>,
    state: Worktrees<'_>,
    url: String,
) -> Result<Option<review::Source>> {
    review::remote_review_begin(state.inner(), url, |url| notify_checked_cliora(&app, url))
}

#[tauri::command]
pub(crate) async fn remote_review_accept<R: Runtime>(
    app: AppHandle<R>,
    state: Worktrees<'_>,
    review_id: String,
    session_id: String,
) -> Result<()> {
    review::remote_review_accept(state.inner(), review_id, session_id, |url| notify_checked_cliora(&app, url))
}

#[tauri::command]
pub(crate) async fn remote_review_end<R: Runtime>(
    app: AppHandle<R>,
    state: Worktrees<'_>,
    review_id: String,
    reason: String,
) -> Result<()> {
    review::remote_review_end(state.inner(), review_id, reason, |url| notify_checked_cliora(&app, url))
}

#[tauri::command]
pub(crate) async fn remote_review_return<R: Runtime>(
    app: AppHandle<R>,
    state: Worktrees<'_>,
    review_id: String,
    session_id: String,
    outcome: Option<String>,
) -> Result<&'static str> {
    review::remote_review_return(state.inner(), review_id, session_id, outcome, |url| {
        open_checked_cliora(&app, url)
    })
    .await
}

#[tauri::command]
pub(crate) async fn remote_worktree_targets(backend: Backends<'_>) -> Result<Vec<Target>> {
    remote_worktree::remote_worktree_targets(backend.inner()).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_open(
    state: Worktrees<'_>,
    backend: Backends<'_>,
    ssh: Ssh<'_>,
    request: OpenRequest,
    on_progress: Channel<Progress>,
) -> Result<Value> {
    remote_worktree::remote_worktree_open(
        state.inner(), backend.inner(), ssh.inner(), request, forward(on_progress),
    )
    .await
}

#[tauri::command]
pub(crate) fn remote_worktree_cancel_open(state: Worktrees<'_>, request_id: String) {
    remote_worktree::remote_worktree_cancel_open(state.inner(), request_id);
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) fn clone_task_progress(task_id: String) -> Option<CloneProgress> {
    CloneTask::get(&task_id).map(|task| task.snapshot())
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) fn cancel_clone_task(task_id: String) -> bool {
    CloneTask::get(&task_id).is_some_and(|task| task.request_cancel())
}

#[tauri::command]
pub(crate) async fn remote_ssh_browse_open(
    state: Worktrees<'_>,
    backend: Backends<'_>,
    ssh: Ssh<'_>,
    request: BrowseOpenRequest,
) -> Result<Value> {
    remote_worktree::remote_ssh_browse_open(state.inner(), backend.inner(), ssh.inner(), request).await
}

#[tauri::command]
pub(crate) async fn remote_ssh_browse_list(
    state: Worktrees<'_>,
    browse_id: String,
    path: Option<String>,
    show_hidden: Option<bool>,
) -> Result<Value> {
    remote_worktree::remote_ssh_browse_list(state.inner(), browse_id, path, show_hidden).await
}

#[tauri::command]
pub(crate) async fn remote_ssh_browse_close(state: Worktrees<'_>, browse_id: String) -> Result<()> {
    remote_worktree::remote_ssh_browse_close(state.inner(), browse_id).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_reconnect(
    state: Worktrees<'_>,
    backend: Backends<'_>,
    ssh: Ssh<'_>,
    session_id: String,
    on_progress: Channel<Progress>,
) -> Result<Value> {
    remote_worktree::remote_worktree_reconnect(
        state.inner(), backend.inner(), ssh.inner(), session_id, forward(on_progress),
    )
    .await
}

#[tauri::command]
pub(crate) fn remote_worktree_cancel_reconnect(state: Worktrees<'_>, session_id: String) {
    remote_worktree::remote_worktree_cancel_reconnect(state.inner(), session_id);
}

#[tauri::command]
pub(crate) async fn remote_worktree_close(state: Worktrees<'_>, session_id: String) -> Result<()> {
    remote_worktree::remote_worktree_close(state.inner(), session_id).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_status(state: Worktrees<'_>, session_id: String) -> Result<Value> {
    remote_worktree::remote_worktree_status(state.inner(), session_id).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_events(state: Worktrees<'_>, session_id: String) -> Result<Value> {
    remote_worktree::remote_worktree_events(state.inner(), session_id).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_cancel_reads(
    state: Worktrees<'_>,
    session_id: String,
    request_id: Option<u64>,
) -> Result<()> {
    remote_worktree::remote_worktree_cancel_reads(state.inner(), session_id, request_id).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_diff(state: Worktrees<'_>, request: DiffRequest) -> Result<Value> {
    remote_worktree::remote_worktree_diff(state.inner(), request).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_call(
    state: Worktrees<'_>,
    backend: Backends<'_>,
    request: CallRequest,
) -> Result<Value> {
    remote_worktree::remote_worktree_call(state.inner(), backend.inner(), request).await
}

#[tauri::command]
pub(crate) async fn remote_change_request<R: Runtime>(
    app: AppHandle<R>,
    backend: Backends<'_>,
    state: Worktrees<'_>,
    request: RemoteChangeRequest,
) -> Result<Value> {
    remote_worktree::remote_change_request(OpenerHandle(app), backend.inner(), state.inner(), request).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_file_copy<R: Runtime>(
    app: AppHandle<R>,
    state: Worktrees<'_>,
    request: RemoteFileCopyRequest,
) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;

    remote_worktree::remote_worktree_file_copy(state.inner(), request, move |path, reveal| {
        if reveal {
            app.opener().reveal_item_in_dir(path)
        } else {
            app.opener().open_path(path.to_string_lossy(), None::<&str>)
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn remote_worktree_write(
    state: Worktrees<'_>,
    backend: Backends<'_>,
    request: WriteRequest,
) -> Result<Value> {
    remote_worktree::remote_worktree_write(state.inner(), backend.inner(), request).await
}

#[tauri::command]
pub(crate) async fn remote_worktree_recover(
    state: Worktrees<'_>,
    backend: Backends<'_>,
    session_id: String,
    operation_id: String,
) -> Result<Value> {
    remote_worktree::remote_worktree_recover(state.inner(), backend.inner(), session_id, operation_id).await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn remote_ssh_settings(backend: Backends<'_>, state: Ssh<'_>) -> Result<Settings> {
    remote_ssh::remote_ssh_settings(backend.inner(), state.inner()).await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn set_remote_ssh_enabled(backend: Backends<'_>, enabled: bool) -> Result<()> {
    remote_ssh::set_remote_ssh_enabled(backend.inner(), enabled).await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn remote_ssh_save_target(
    backend: Backends<'_>,
    state: Ssh<'_>,
    target: SshTarget,
) -> Result<TargetView> {
    remote_ssh::remote_ssh_save_target(backend.inner(), state.inner(), target).await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn remote_ssh_delete_target(
    backend: Backends<'_>,
    state: Ssh<'_>,
    target_id: String,
) -> Result<()> {
    remote_ssh::remote_ssh_delete_target(backend.inner(), state.inner(), target_id).await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn remote_ssh_set_password(
    backend: Backends<'_>,
    state: Ssh<'_>,
    target_id: String,
    password: String,
) -> Result<()> {
    remote_ssh::remote_ssh_set_password(backend.inner(), state.inner(), target_id, password).await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn remote_ssh_delete_password(
    backend: Backends<'_>,
    state: Ssh<'_>,
    target_id: String,
) -> Result<()> {
    remote_ssh::remote_ssh_delete_password(backend.inner(), state.inner(), target_id).await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn remote_ssh_test(
    state: Ssh<'_>,
    backend: Backends<'_>,
    request_id: String,
    target_id: String,
) -> Result<Probe> {
    remote_ssh::remote_ssh_test(state.inner(), backend.inner(), request_id, target_id).await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) fn remote_ssh_cancel(state: Ssh<'_>, request_id: String) {
    remote_ssh::remote_ssh_cancel(state.inner(), request_id);
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn remote_ssh_install_agent(
    state: Ssh<'_>,
    backend: Backends<'_>,
    request: InstallRequest,
    on_progress: Channel<InstallProgress>,
) -> Result<Value> {
    remote_ssh::remote_ssh_install_agent(state.inner(), backend.inner(), request, forward(on_progress)).await
}
