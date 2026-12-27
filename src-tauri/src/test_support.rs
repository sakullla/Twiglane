use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use crate::git::ops::Backend;
use crate::git::runner::RealRunner;
use crate::shutdown::Shutdown;
use crate::state::AppStore;

static SEQ: AtomicU64 = AtomicU64::new(1);

pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "twiglane-{label}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        // Windows 的 TEMP 可能使用不同大小写或短路径，macOS 的 /tmp 也可能是链接。
        // 测试查询 generation 时必须使用和应用入口相同的规范路径。
        let path = dunce::canonicalize(path).unwrap();
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub struct GitFixture {
    root: TempDir,
}

impl GitFixture {
    pub fn path(&self) -> &Path {
        self.root.path()
    }

    pub fn repo(&self, name: &str) -> PathBuf {
        let path = self
            .root
            .path()
            .join(SEQ.fetch_add(1, Ordering::Relaxed).to_string())
            .join(name);
        fs::create_dir_all(&path).unwrap();
        path
    }

    pub fn backend(&self) -> Backend {
        self.backend_with_limit(1024 * 1024, Vec::new())
    }

    pub fn backend_with_extra_env(&self, extra: Vec<(OsString, OsString)>) -> Backend {
        self.backend_with_limit(1024 * 1024, extra)
    }

    pub fn backend_with_limit(&self, limit: usize, extra: Vec<(OsString, OsString)>) -> Backend {
        let mut extra_env = vec![
            (OsString::from("GIT_CONFIG_NOSYSTEM"), OsString::from("1")),
            (
                OsString::from("GIT_CONFIG_GLOBAL"),
                isolated_gitconfig().as_os_str().to_os_string(),
            ),
            (
                OsString::from("GIT_CEILING_DIRECTORIES"),
                self.root.path().as_os_str().to_os_string(),
            ),
            (
                OsString::from("GIT_AUTHOR_NAME"),
                OsString::from("Twiglane Test"),
            ),
            (
                OsString::from("GIT_AUTHOR_EMAIL"),
                OsString::from("twiglane-test@example.com"),
            ),
            (
                OsString::from("GIT_COMMITTER_NAME"),
                OsString::from("Twiglane Test"),
            ),
            (
                OsString::from("GIT_COMMITTER_EMAIL"),
                OsString::from("twiglane-test@example.com"),
            ),
        ];
        extra_env.extend(extra);
        let store = AppStore::open(self.root.path().join("state.json"));
        let runner = RealRunner {
            timeout: Duration::from_secs(30),
            output_limit: limit,
            extra_env,
        };
        Backend::new(store, runner, std::sync::Arc::new(Shutdown::new()))
    }
}

pub fn git_fixture(label: &str) -> GitFixture {
    GitFixture {
        root: TempDir::new(label),
    }
}

/// 为分页测试追加一段线性历史。传入文件名时，每次都将提交标题写入该文件。
#[cfg(test)]
pub fn append_main_history(
    repo: &Path,
    file: Option<&str>,
    commits: impl IntoIterator<Item = (String, u64)>,
) {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let git = || {
        let mut command = Command::new(system_git());
        command
            .current_dir(repo)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", isolated_gitconfig());
        command
    };
    let mut child = git()
        .args(["fast-import", "--quiet", "--done"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = Vec::new();
    for (index, (subject, timestamp)) in commits.into_iter().enumerate() {
        let len = subject.len() + 1;
        writeln!(input, "commit refs/heads/main").unwrap();
        writeln!(
            input,
            "committer Twiglane Test <twiglane-test@example.com> {timestamp} +0000"
        )
        .unwrap();
        writeln!(input, "data {len}\n{subject}").unwrap();
        if index == 0 {
            writeln!(input, "from refs/heads/main^0").unwrap();
        }
        if let Some(path) = file {
            writeln!(input, "M 100644 inline {path}\ndata {len}\n{subject}").unwrap();
        }
        writeln!(input).unwrap();
    }
    writeln!(input, "done").unwrap();
    child.stdin.take().unwrap().write_all(&input).unwrap();
    assert!(child.wait().unwrap().success());

    // fast-import 只更新对象和引用。后续真实的 git mv / merge 需要匹配的索引与工作树。
    if let Some(path) = file {
        assert!(git()
            .args([
                "restore",
                "--source=HEAD",
                "--staged",
                "--worktree",
                "--",
                path
            ])
            .status()
            .unwrap()
            .success());
    }
}

pub fn isolated_gitconfig() -> &'static Path {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let path = std::env::temp_dir().join(format!("twiglane-gitconfig-{}", std::process::id()));
        fs::write(&path, "[init]\n\tdefaultBranch = main\n").unwrap();
        path
    })
}

pub fn system_git() -> PathBuf {
    std::env::var_os("PATH")
        .and_then(|path| {
            std::env::split_paths(&path).find_map(|dir| {
                let candidate = dir.join(if cfg!(windows) { "git.exe" } else { "git" });
                candidate.is_file().then_some(candidate)
            })
        })
        .unwrap_or_else(|| PathBuf::from("git"))
}

/// 单个步骤的时限。等待子进程、管道或网络的步骤卡住时报告失败，而不是挂住整个测试任务。
#[cfg(test)]
const STEP_LIMIT: Duration = Duration::from_secs(180);

/// 在独立线程里运行一个步骤，失败或超时都指出步骤名。
#[cfg(test)]
pub(crate) fn run_step(name: &'static str, step: impl FnOnce() + Send + 'static) {
    let (done, finished) = std::sync::mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        // 正常结束或 panic 都会释放发送端，等待方随即得知步骤已结束。
        let _done = done;
        step();
    });
    if finished.recv_timeout(STEP_LIMIT) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
        panic!("步骤超时（{} 秒）：{name}", STEP_LIMIT.as_secs());
    }
    if let Err(error) = worker.join() {
        eprintln!("失败步骤：{name}");
        std::panic::resume_unwind(error);
    }
}

/// 每个异步步骤使用独立的运行时，后台任务和计时器不会带到下一步。
#[cfg(test)]
pub(crate) fn run_async<F: std::future::Future<Output = ()>>(
    mut runtime: tokio::runtime::Builder,
    step: impl FnOnce() -> F,
) {
    runtime.enable_all().build().unwrap().block_on(step());
}

/// 依次运行同一场景的步骤。各步骤自建夹具，不共享状态，任何一步失败都会让用例失败。
/// 前缀与 `#[tokio::test]` 的运行方式对应：`async`、`multi_thread`、`paused`。
#[cfg(test)]
macro_rules! steps {
    () => {};
    ($(#[$meta:meta])* async $step:path, $($rest:tt)*) => {
        $crate::test_support::steps!(@run [$(#[$meta])*] $step, $crate::test_support::run_async(
            tokio::runtime::Builder::new_current_thread(), $step));
        $crate::test_support::steps!($($rest)*);
    };
    ($(#[$meta:meta])* paused $step:path, $($rest:tt)*) => {
        $crate::test_support::steps!(@run [$(#[$meta])*] $step, $crate::test_support::run_async(
            {
                let mut runtime = tokio::runtime::Builder::new_current_thread();
                runtime.start_paused(true);
                runtime
            }, $step));
        $crate::test_support::steps!($($rest)*);
    };
    ($(#[$meta:meta])* multi_thread $step:path, $($rest:tt)*) => {
        $crate::test_support::steps!(@run [$(#[$meta])*] $step, $crate::test_support::run_async(
            tokio::runtime::Builder::new_multi_thread(), $step));
        $crate::test_support::steps!($($rest)*);
    };
    (@run [$(#[$meta:meta])*] $step:path, $run:expr) => {
        $(#[$meta])*
        {
            $crate::test_support::run_step(stringify!($step), || $run);
        }
    };
    ($(#[$meta:meta])* $step:path, $($rest:tt)*) => {
        $crate::test_support::steps!(@run [$(#[$meta])*] $step, $step());
        $crate::test_support::steps!($($rest)*);
    };
}
#[cfg(test)]
pub(crate) use steps;
