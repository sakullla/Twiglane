use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::event::{AccessKind, AccessMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::Notify;

use crate::error::AppError;

pub const WATCH_DEBOUNCE: Duration = Duration::from_millis(300);

#[derive(Debug)]
struct WatchShared {
    batch: BatchState,
    clock: DebounceClock,
    error_pending: bool,
}

impl WatchShared {
    fn new() -> Self {
        Self {
            batch: BatchState::default(),
            clock: DebounceClock::new(WATCH_DEBOUNCE),
            error_pending: false,
        }
    }
}

/// 一次去抖窗口内合并的变化。
///
/// `remote_refs_only` 只在窗口内每一条事件的全部路径都落在 `.git/refs/remotes/**` 或
/// `.git/logs/refs/remotes/**`（及内部噪声）上、且窗口内没有因队列满而丢事件时为真；
/// 工作区、索引、HEAD、本地分支、packed-refs、配置等任何其他路径，以及无路径、重扫事件都让它为假。
/// `first`/`last` 是窗口内第一条与最后一条事件被收到的时刻，调用方据此判断变化是否落在某个
/// 已登记的回合（后台获取）之内。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChangeBatch {
    pub remote_refs_only: bool,
    pub first: Instant,
    pub last: Instant,
}

#[derive(Debug, Default)]
struct BatchState {
    window: Option<ChangeBatch>,
}

impl BatchState {
    fn record(&mut self, remote_refs: bool, at: Instant) {
        match &mut self.window {
            Some(batch) => {
                batch.remote_refs_only &= remote_refs;
                batch.first = batch.first.min(at);
                batch.last = batch.last.max(at);
            }
            None => {
                self.window = Some(ChangeBatch {
                    remote_refs_only: remote_refs,
                    first: at,
                    last: at,
                })
            }
        }
    }

    /// 取出这一窗口；期间发生过丢事件（队列满）时不能确认只有远程引用变化。
    fn take(&mut self, lost: bool) -> Option<ChangeBatch> {
        self.window.take().map(|mut batch| {
            if lost {
                batch.remote_refs_only = false;
            }
            batch
        })
    }
}

#[derive(Debug)]
pub struct DebounceClock {
    delay: Duration,
    last_touch: Option<Instant>,
    dirty: bool,
}

impl DebounceClock {
    pub fn new(delay: Duration) -> Self {
        Self {
            delay,
            last_touch: None,
            dirty: false,
        }
    }

    pub fn touch(&mut self, now: Instant) {
        self.dirty = true;
        self.last_touch = Some(now);
    }

    pub fn deadline(&self) -> Option<Instant> {
        if self.dirty {
            self.last_touch.map(|touched| touched + self.delay)
        } else {
            None
        }
    }

    pub fn poll(&mut self, now: Instant) -> bool {
        let Some(deadline) = self.deadline() else {
            return false;
        };
        if now >= deadline {
            self.dirty = false;
            true
        } else {
            false
        }
    }
}

/// Linux 的 notify 订阅了 IN_OPEN：Git 每次只读打开 HEAD、index、目录都会产生 Access 事件，
/// 把它算作变化时，刷新自身就会触发下一轮刷新。只有写后关闭才可能代表内容变了。
fn is_read_access(kind: &EventKind) -> bool {
    matches!(kind, EventKind::Access(access) if *access != AccessKind::Close(AccessMode::Write))
}

/// 事件的全部路径都落在 Git 内部噪声上。没有路径的事件（如队列溢出后的重扫）不算噪声；
/// 改名事件同时带新旧路径，`index.lock` 改名成 `index` 因此仍会触发刷新。
fn is_internal_noise(root: &Path, paths: &[PathBuf]) -> bool {
    !paths.is_empty() && paths.iter().all(|path| is_noise_path(root, path))
}

/// 实测的只读路径里，只有 `.git/objects` 会被反复写：`merge-tree --write-tree` 首次写对象，
/// 之后每次用 utime 刷新已有对象的时间。工作区里的同名路径和 `*.lock` 都不算。
fn is_noise_path(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let mut parts = relative.components().map(Component::as_os_str);
    if parts.next() != Some(OsStr::new(".git")) {
        return false;
    }
    match parts.next() {
        // `.git` 目录自身的时间戳变化不说明内容；真正的变化有各自文件的事件。
        None => true,
        Some(name)
            if name == "objects"
                || name == "lfs"
                || name == "FETCH_HEAD"
                || name == "gc.pid"
                || name == "gc.log" =>
        {
            true
        }
        Some(_) => path.extension() == Some(OsStr::new("lock")),
    }
}

/// 远程跟踪引用及其 reflog：`.git/refs/remotes/**` 与 `.git/logs/refs/remotes/**`（含目录自身）。
/// `packed-refs`、本地分支、HEAD 等都不在其中。
fn is_remote_ref_path(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let parts: Vec<&OsStr> = relative.components().map(Component::as_os_str).collect();
    let prefix: &[&str] = match parts.get(1).and_then(|part| part.to_str()) {
        Some("refs") => &[".git", "refs", "remotes"],
        Some("logs") => &[".git", "logs", "refs", "remotes"],
        _ => return false,
    };
    parts.len() >= prefix.len()
        && parts.iter().zip(prefix).all(|(part, expected)| *part == OsStr::new(expected))
}

/// 一条（未被忽略的）事件是否只触及远程跟踪引用：必须带路径、不是重扫，且每条路径都是远程引用或内部噪声。
pub(crate) fn touches_only_remote_refs(root: &Path, event: &Event) -> bool {
    !event.need_rescan()
        && !event.paths.is_empty()
        && event
            .paths
            .iter()
            .all(|path| is_remote_ref_path(root, path) || is_noise_path(root, path))
}

/// 带重扫标记的事件说明有事件丢失（macOS 上还带路径），不能按路径或类型判断，必须放行。
pub(crate) fn is_ignored(root: &Path, event: &Event) -> bool {
    !event.need_rescan() && (is_read_access(&event.kind) || is_internal_noise(root, &event.paths))
}

struct Session {
    watcher: RecommendedWatcher,
    abort: tokio::task::AbortHandle,
}

pub struct WatchHub {
    session: Mutex<Option<Session>>,
}

impl WatchHub {
    pub fn new() -> Self {
        Self {
            session: Mutex::new(None),
        }
    }

    pub fn stop(&self) {
        if let Some(session) = self
            .session
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
        {
            session.abort.abort();
            drop(session.watcher);
        }
    }

    pub fn watch(
        &self,
        path: PathBuf,
        on_quiet: Arc<dyn Fn(ChangeBatch) + Send + Sync>,
        on_degraded: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<(), AppError> {
        self.stop();
        if !path.is_dir() {
            return Err(AppError::new("watch_path", "无法监听该目录。"));
        }
        let root = dunce::canonicalize(&path).unwrap_or_else(|_| path.clone());
        // 直接在共享窗口内合并事件并用 Notify 唤醒，避免固定容量通道在批量更新（如后台 fetch
        // 或 Windows 突发通知）时溢出而丢失 remote_refs_only 判定或误报永久降级。
        let shared = Arc::new(Mutex::new(WatchShared::new()));
        let notify = Arc::new(Notify::new());
        let shared_events = Arc::clone(&shared);
        let notify_events = Arc::clone(&notify);
        let mut watcher =
            notify::recommended_watcher(move |result: Result<notify::Event, notify::Error>| {
                match &result {
                    Ok(event) if is_ignored(&root, event) => return,
                    Ok(event) => {
                        let now = Instant::now();
                        let remote_refs = touches_only_remote_refs(&root, event);
                        let mut state = shared_events
                            .lock()
                            .unwrap_or_else(|error| error.into_inner());
                        state.batch.record(remote_refs, now);
                        state.clock.touch(now);
                    }
                    Err(_) => {
                        let mut state = shared_events
                            .lock()
                            .unwrap_or_else(|error| error.into_inner());
                        state.error_pending = true;
                    }
                }
                notify_events.notify_one();
            })
            .map_err(|_| AppError::new("watch_unavailable", "文件监听不可用。"))?;
        watcher
            .watch(&path, RecursiveMode::Recursive)
            .map_err(|_| AppError::new("watch_unavailable", "文件监听不可用。"))?;
        let announced = Arc::new(AtomicBool::new(false));
        let degraded = on_degraded;
        let quiet = on_quiet;
        let handle = tokio::spawn(async move {
            loop {
                let (has_error, deadline) = {
                    let mut state = shared
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    let has_error = std::mem::take(&mut state.error_pending);
                    let deadline = state.clock.deadline();
                    (has_error, deadline)
                };
                if has_error && !announced.swap(true, Ordering::SeqCst) {
                    degraded();
                }
                if let Some(deadline) = deadline {
                    let wait = deadline.saturating_duration_since(Instant::now());
                    tokio::select! {
                        _ = notify.notified() => {}
                        _ = tokio::time::sleep(wait) => {
                            let window = {
                                let now = Instant::now();
                                let mut state = shared
                                    .lock()
                                    .unwrap_or_else(|error| error.into_inner());
                                if state.clock.poll(now) {
                                    Some(
                                        state
                                            .batch
                                            .take(false)
                                            .unwrap_or(ChangeBatch {
                                                remote_refs_only: false,
                                                first: now,
                                                last: now,
                                            }),
                                    )
                                } else {
                                    None
                                }
                            };
                            if let Some(window) = window {
                                quiet(window);
                            }
                        }
                    }
                } else {
                    notify.notified().await;
                }
            }
        });
        let abort = handle.abort_handle();
        *self
            .session
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(Session { watcher, abort });
        Ok(())
    }
}

impl Default for WatchHub {
    fn default() -> Self {
        Self::new()
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debounce_waits_for_a_quiet_period() {
        let start = Instant::now();
        let mut clock = DebounceClock::new(WATCH_DEBOUNCE);
        clock.touch(start);
        clock.touch(start + Duration::from_millis(200));
        assert!(!clock.poll(start + Duration::from_millis(499)));
        assert!(clock.poll(start + WATCH_DEBOUNCE + Duration::from_millis(200)));
        assert!(!clock.poll(start + Duration::from_secs(2)));
    }

    fn noise(paths: &[&str]) -> bool {
        let root = Path::new("/repo");
        let paths: Vec<PathBuf> = paths.iter().map(|path| root.join(path)).collect();
        is_internal_noise(root, &paths)
    }

    #[test]
    fn git_internal_writes_are_noise() {
        for path in [
            ".git",
            ".git/objects",
            ".git/objects/ab",
            ".git/objects/ab/cdef",
            ".git/objects/tmp_obj_abc",
            ".git/objects/pack/pack-1.idx",
            ".git/objects/info/commit-graph",
            ".git/lfs/tmp/upload",
            ".git/index.lock",
            ".git/HEAD.lock",
            ".git/packed-refs.lock",
            ".git/gc.pid.lock",
            ".git/gc.pid",
            ".git/gc.log",
            ".git/refs/heads/main.lock",
            ".git/logs/HEAD.lock",
            ".git/FETCH_HEAD",
        ] {
            assert!(noise(&[path]), "{path}");
        }
        assert!(noise(&[".git/objects/ab/x", ".git/index.lock"]));
    }

    #[test]
    fn repository_state_changes_are_not_noise() {
        for path in [
            ".git/HEAD",
            ".git/index",
            ".git/refs/heads/main",
            ".git/refs/remotes/origin/main",
            ".git/packed-refs",
            ".git/MERGE_HEAD",
            ".git/config",
            "src/main.rs",
            "Cargo.lock",
            "objects/data.bin",
            "lfs/file.bin",
            "vendor/.git/objects/ab/cdef",
            ".gitignore",
            ".github/index.lock",
        ] {
            assert!(!noise(&[path]), "{path}");
        }
    }

    #[test]
    fn rename_into_place_and_mixed_batches_still_refresh() {
        assert!(!noise(&[".git/index.lock", ".git/index"]));
        assert!(!noise(&[
            ".git/refs/heads/main.lock",
            ".git/refs/heads/main"
        ]));
        assert!(!noise(&[".git/objects/ab/cdef", "src/main.rs"]));
    }

    #[test]
    fn events_without_paths_or_outside_the_root_are_not_noise() {
        let root = Path::new("/repo");
        assert!(!is_internal_noise(root, &[]));
        assert!(!is_internal_noise(
            root,
            &[PathBuf::from("/other/.git/objects/ab")]
        ));
        assert!(!is_internal_noise(root, &[root.to_path_buf()]));
    }

    #[test]
    fn only_remote_tracking_refs_and_their_reflogs_count_as_remote_refs() {
        use notify::event::{Flag, ModifyKind};

        let root = Path::new("/repo");
        let event = |paths: &[&str]| {
            paths.iter().fold(Event::new(EventKind::Modify(ModifyKind::Any)), |event, path| {
                event.add_path(root.join(path))
            })
        };
        for paths in [
            &[".git/refs/remotes/origin/main"][..],
            &[".git/refs/remotes"],
            &[".git/refs/remotes/origin"],
            &[".git/logs/refs/remotes/origin/feature/x"],
            &[".git/refs/remotes/origin/main.lock", ".git/refs/remotes/origin/main"],
            &[".git/logs/refs/remotes/origin/main", ".git/objects/ab/cdef", ".git/FETCH_HEAD"],
        ] {
            assert!(touches_only_remote_refs(root, &event(paths)), "{paths:?}");
        }
        for paths in [
            &[".git/packed-refs"][..],
            &[".git/refs/heads/main"],
            &[".git/logs/refs/heads/main"],
            &[".git/logs/HEAD"],
            &[".git/HEAD"],
            &[".git/index"],
            &[".git/config"],
            &[".git/refs"],
            &[".git/logs/refs"],
            &[".git/refs/remotes-old/x"],
            &["refs/remotes/origin/main"],
            &["src/main.rs"],
            &[".git/refs/remotes/origin/main", "src/main.rs"],
            &[".git/refs/remotes/origin/main", ".git/packed-refs"],
            &[],
        ] {
            assert!(!touches_only_remote_refs(root, &event(paths)), "{paths:?}");
        }
        assert!(!touches_only_remote_refs(
            root,
            &event(&[".git/refs/remotes/origin/main"]).set_flag(Flag::Rescan)
        ));
        assert!(!touches_only_remote_refs(
            root,
            &Event::new(EventKind::Any).add_path(PathBuf::from("/other/.git/refs/remotes/origin/main"))
        ));
    }

    #[test]
    fn a_window_is_remote_refs_only_when_every_event_is() {
        let start = Instant::now();
        let later = start + Duration::from_millis(100);
        let mut batch = BatchState::default();
        assert_eq!(batch.take(false), None);
        batch.record(true, later);
        batch.record(true, start);
        assert_eq!(
            batch.take(false),
            Some(ChangeBatch { remote_refs_only: true, first: start, last: later })
        );
        batch.record(true, start);
        batch.record(false, later);
        assert!(!batch.take(false).unwrap().remote_refs_only);
        // 队列满丢过事件：不能确认只有远程引用。
        batch.record(true, start);
        assert!(!batch.take(true).unwrap().remote_refs_only);
    }

    #[test]
    fn read_access_is_ignored_but_writes_are_not() {
        use notify::event::{CreateKind, DataChange, MetadataKind, ModifyKind};

        let root = Path::new("/repo");
        let event = |kind: EventKind, path: &str| Event::new(kind).add_path(root.join(path));
        for read in [
            EventKind::Access(AccessKind::Open(AccessMode::Any)),
            EventKind::Access(AccessKind::Read),
            EventKind::Access(AccessKind::Close(AccessMode::Read)),
        ] {
            assert!(is_ignored(root, &event(read, ".git/HEAD")));
            assert!(is_ignored(root, &event(read, "src/main.rs")));
            assert!(is_ignored(root, &event(read, "")));
        }
        for write in [
            EventKind::Access(AccessKind::Close(AccessMode::Write)),
            EventKind::Create(CreateKind::File),
            EventKind::Modify(ModifyKind::Data(DataChange::Any)),
            EventKind::Modify(ModifyKind::Metadata(MetadataKind::Any)),
        ] {
            assert!(!is_ignored(root, &event(write, ".git/HEAD")));
            assert!(!is_ignored(root, &event(write, "src/main.rs")));
            assert!(is_ignored(root, &event(write, ".git/objects/ab/cdef")));
        }
    }

    #[test]
    fn rescan_events_always_refresh() {
        use notify::event::{Flag, ModifyKind};

        let root = Path::new("/repo");
        let rescan = |kind: EventKind, path: &str| {
            Event::new(kind)
                .set_flag(Flag::Rescan)
                .add_path(root.join(path))
        };
        assert!(!is_ignored(
            root,
            &rescan(EventKind::Modify(ModifyKind::Any), ".git/objects/ab/cdef")
        ));
        assert!(!is_ignored(
            root,
            &rescan(EventKind::Other, ".git/index.lock")
        ));
        assert!(!is_ignored(
            root,
            &rescan(EventKind::Access(AccessKind::Read), "src/main.rs")
        ));
        assert!(!is_ignored(
            root,
            &Event::new(EventKind::Other).set_flag(Flag::Rescan)
        ));
    }

    #[tokio::test]
    async fn watcher_stays_quiet_for_object_writes_and_reports_ref_changes() {
        let dir = crate::test_support::TempDir::new("watch-noise");
        let objects = dir.path().join(".git/objects/ab");
        std::fs::create_dir_all(&objects).unwrap();
        std::fs::create_dir_all(dir.path().join(".git/refs/heads")).unwrap();
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_callback = hits.clone();
        let hub = WatchHub::new();
        hub.watch(
            dir.path().to_path_buf(),
            Arc::new(move |_| {
                hits_callback.fetch_add(1, Ordering::SeqCst);
            }),
            Arc::new(|| {}),
        )
        .unwrap();
        // 个别平台会补发监听开始前的事件，等它们落定后再取基线。
        tokio::time::sleep(Duration::from_millis(700)).await;
        let baseline = hits.load(Ordering::SeqCst);
        std::fs::write(objects.join("cdef"), b"object").unwrap();
        std::fs::write(dir.path().join(".git/index.lock"), b"lock").unwrap();
        std::fs::remove_file(dir.path().join(".git/index.lock")).unwrap();
        let _ = std::fs::read(objects.join("cdef")).unwrap();
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(
            hits.load(Ordering::SeqCst),
            baseline,
            "内部写入不应推进刷新"
        );

        std::fs::write(dir.path().join(".git/refs/heads/main"), b"oid").unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while hits.load(Ordering::SeqCst) == baseline && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            hits.load(Ordering::SeqCst) > baseline,
            "引用变化必须触发刷新"
        );
        hub.stop();
    }

    #[tokio::test]
    async fn watcher_coalesces_events_and_stops() {
        let dir = crate::test_support::TempDir::new("watch");
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_callback = hits.clone();
        let hub = WatchHub::new();
        hub.watch(
            dir.path().to_path_buf(),
            Arc::new(move |_| {
                hits_callback.fetch_add(1, Ordering::SeqCst);
            }),
            Arc::new(|| {}),
        )
        .unwrap();
        tokio::time::sleep(Duration::from_millis(150)).await;
        std::fs::write(dir.path().join("a.txt"), b"1").unwrap();
        std::fs::write(dir.path().join("b.txt"), b"2").unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while hits.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let after_burst = hits.load(Ordering::SeqCst);
        assert!(after_burst >= 1, "监听没有在去抖后报告外部写入");
        tokio::time::sleep(Duration::from_millis(400)).await;
        let settled = hits.load(Ordering::SeqCst);
        assert!(settled <= 2, "同一批写入触发了过多刷新: {settled}");
        hub.stop();
        let stopped_at = hits.load(Ordering::SeqCst);
        std::fs::write(dir.path().join("c.txt"), b"3").unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(hits.load(Ordering::SeqCst), stopped_at);
    }
}
