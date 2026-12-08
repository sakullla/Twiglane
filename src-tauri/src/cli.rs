//! R8：本机 CLI 命令行唤起参数解析与单实例待消费队列。
//!
//! 仅支持本机文件路径（含 `.` 与相对路径），不接受 SSH 远端地址、非 `twiglane://`
//! 协议链接、未知选项或多个位置参数；内部保留参数与 `twiglane://` 深链保持最高优先级，
//! 由既有处理路径接管。

use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const MAX_CLI_PATH_BYTES: usize = 4096;

/// 内部保留参数：由进程早期入口、helper 或既有模块处理，不作为 CLI 仓库路径解析。
const INTERNAL_FLAGS: &[&str] = &[
    "--twiglane-rebase-editor",
    "--twiglane-ssh-host-key",
    "--host-sync-v1",
    "--twiglane-remote-v1",
];

/// 解析后的 CLI 唤起请求：发往前端由 `handleCliLaunch` 统一经草稿/写锁守卫消费。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CliLaunchRequest {
    /// 打开指定本地目录（若位于 Git 仓库子目录，由 `add_repository` 向上定位仓库根）。
    OpenPath { path: String },
    /// 命令行参数非法：前端置前提示，原打开仓库保持不变。
    Error { message: String },
}

/// 托管于 Tauri `State` 的待消费 CLI 唤起槽位。
///
/// 冷启动在 `setup()` 写入；热唤起在 `single_instance` 回调中写入并发射 `"cli-open-repo"`。
/// 前端在 `onMount` 与收到 `"cli-open-repo"` 时统一调用 `take_cli_launch` 消费即清空，
/// 避免冷启动漏接、早到热唤起丢失或刷新重放。
#[derive(Default)]
pub struct PendingCliLaunch {
    pending: Mutex<Option<CliLaunchRequest>>,
}

impl PendingCliLaunch {
    pub fn set(&self, request: CliLaunchRequest) {
        let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(request);
    }

    pub fn take(&self) -> Option<CliLaunchRequest> {
        let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    }
}

/// 解析命令行参数与调用方工作目录，决定是否产生本机 CLI 打开仓库请求。
///
/// - `args` 遵循 OS `argv` 惯例，第 0 项为可执行文件路径（会被忽略）。
/// - 命中内部保留参数、`twiglane://` 深链或无有效参数时返回 `None`。
/// - 仅接受单个本地文件路径；相对路径（含 `.`）结合 `cwd` 解析并做词法规范化。
pub fn parse_cli_launch(args: &[String], cwd: Option<&Path>) -> Option<CliLaunchRequest> {
    let raw_args: Vec<&str> = args
        .iter()
        .skip(1)
        .map(String::as_str)
        .filter(|arg| !arg.starts_with("-psn_"))
        .collect();

    if raw_args.is_empty() {
        return None;
    }

    // 内部保留参数与 twiglane:// 深链保持最高优先级，不进入 CLI 路径解析。
    if raw_args.iter().any(|arg| {
        INTERNAL_FLAGS.contains(arg) || arg.to_ascii_lowercase().starts_with("twiglane://")
    }) {
        return None;
    }

    let mut positional: Vec<&str> = Vec::new();
    let mut after_double_dash = false;
    for arg in raw_args {
        if !after_double_dash && arg == "--" {
            after_double_dash = true;
            continue;
        }
        if !after_double_dash && arg.starts_with('-') {
            let safe = sanitize_display(arg);
            return Some(CliLaunchRequest::Error {
                message: format!(
                    "不支持的命令行选项（{safe}）。仅支持传入单个本地仓库路径，例如 twiglane <目录>。"
                ),
            });
        }
        positional.push(arg);
    }

    if positional.is_empty() {
        return Some(CliLaunchRequest::Error {
            message: "未指定要打开的本地仓库路径。".to_string(),
        });
    }
    if positional.len() > 1 {
        return Some(CliLaunchRequest::Error {
            message: "命令行唤起一次只支持打开单个本地仓库路径，请不要传入多个路径参数。".to_string(),
        });
    }

    let raw = positional[0];
    if raw.trim().is_empty()
        || raw.len() > MAX_CLI_PATH_BYTES
        || raw.contains('\0')
        || raw.chars().any(char::is_control)
    {
        return Some(CliLaunchRequest::Error {
            message: "命令行传入的路径无效或包含控制字符，未打开仓库。".to_string(),
        });
    }

    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("ssh://") || is_scp_ssh_address(raw) {
        return Some(CliLaunchRequest::Error {
            message: "命令行唤起仅支持本地仓库路径，不支持 SSH 远端地址。".to_string(),
        });
    }
    if has_uri_scheme(raw) {
        return Some(CliLaunchRequest::Error {
            message: "命令行唤起仅支持本地文件路径，不支持该协议链接。".to_string(),
        });
    }

    let candidate = Path::new(raw);
    let combined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        let Some(base) = cwd.filter(|dir| !dir.as_os_str().is_empty()) else {
            return Some(CliLaunchRequest::Error {
                message: "无法解析相对路径的工作目录，请传入绝对路径。".to_string(),
            });
        };
        base.join(candidate)
    };

    let normalized = lexical_normalize(&combined);
    let resolved = normalized.to_string_lossy().into_owned();
    if resolved.is_empty() || resolved.len() > MAX_CLI_PATH_BYTES || resolved.contains('\0') {
        return Some(CliLaunchRequest::Error {
            message: "解析后的本地路径无效或过长，未打开仓库。".to_string(),
        });
    }

    Some(CliLaunchRequest::OpenPath { path: resolved })
}

fn is_scp_ssh_address(raw: &str) -> bool {
    // 识别 SCP 风格 SSH 远端地址（如 `git@github.com:org/repo.git`、`user@host:/srv/repo`）：
    // 冒号前必须不含路径分隔符，排除绝对路径及单字符 Windows 盘符（如 `C:\repo`）。
    let Some((authority, remote_path)) = raw.split_once(':') else {
        return false;
    };
    if remote_path.is_empty() || authority.contains('/') || authority.contains('\\') {
        return false;
    }
    let Some((user, host)) = authority.split_once('@') else {
        return false;
    };
    !user.is_empty()
        && !host.is_empty()
        && !user.chars().any(char::is_whitespace)
        && !host.chars().any(char::is_whitespace)
}

fn has_uri_scheme(raw: &str) -> bool {
    let Some((scheme, _rest)) = raw.split_once("://") else {
        return false;
    };
    !scheme.is_empty()
        && scheme.bytes().enumerate().all(|(idx, byte)| {
            if idx == 0 {
                byte.is_ascii_alphabetic()
            } else {
                byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.')
            }
        })
}

fn sanitize_display(raw: &str) -> String {
    raw.chars()
        .filter(|ch| !ch.is_control())
        .take(64)
        .collect()
}

/// 纯词法规范化路径中的 `.` 与 `..`，不访问磁盘，兼容未创建的路径与跨平台前缀。
fn lexical_normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    let mut normal_depth: usize = 0;
    let mut has_root = false;

    for component in path.components() {
        match component {
            Component::Prefix(prefix) => {
                normalized.push(prefix.as_os_str());
            }
            Component::RootDir => {
                normalized.push(component.as_os_str());
                has_root = true;
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if normal_depth > 0 {
                    normalized.pop();
                    normal_depth -= 1;
                } else if !has_root {
                    normalized.push(component.as_os_str());
                }
            }
            Component::Normal(part) => {
                normalized.push(part);
                normal_depth += 1;
            }
        }
    }

    normalized
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn no_args_and_macos_psn_return_none() {
        assert_eq!(parse_cli_launch(&[], None), None);
        assert_eq!(parse_cli_launch(&argv(&["twiglane"]), None), None);
        assert_eq!(
            parse_cli_launch(&argv(&["twiglane", "-psn_0_123456"]), None),
            None
        );
    }

    #[test]
    fn internal_flags_and_deep_links_keep_priority() {
        let cwd = Path::new("/srv/work");
        assert_eq!(
            parse_cli_launch(
                &argv(&["twiglane", "--twiglane-rebase-editor", "todo", "/tmp/todo"]),
                Some(cwd)
            ),
            None
        );
        assert_eq!(
            parse_cli_launch(
                &argv(&["twiglane", "--twiglane-ssh-host-key", "verify"]),
                Some(cwd)
            ),
            None
        );
        assert_eq!(
            parse_cli_launch(
                &argv(&["twiglane", "--host-sync-v1", "confirm", "abc"]),
                Some(cwd)
            ),
            None
        );
        assert_eq!(
            parse_cli_launch(
                &argv(&["twiglane", "--twiglane-remote-v1"]),
                Some(cwd)
            ),
            None
        );
        assert_eq!(
            parse_cli_launch(
                &argv(&["twiglane", "twiglane://review?v=2&reviewId=1"]),
                Some(cwd)
            ),
            None
        );
        assert_eq!(
            parse_cli_launch(
                &argv(&["twiglane", "TWIGLANE://workspace?v=2&file=/tmp/a"]),
                Some(cwd)
            ),
            None
        );
    }

    fn test_root() -> PathBuf {
        #[cfg(windows)]
        {
            PathBuf::from(r"C:\")
        }
        #[cfg(not(windows))]
        {
            PathBuf::from("/")
        }
    }

    #[test]
    fn resolves_dot_relative_parent_and_absolute_paths() {
        let root = test_root();
        let cwd = root.join("srv").join("projects").join("demo").join("sub");
        assert_eq!(
            parse_cli_launch(&argv(&["twiglane", "."]), Some(&cwd)),
            Some(CliLaunchRequest::OpenPath {
                path: cwd.to_string_lossy().into_owned()
            })
        );
        assert_eq!(
            parse_cli_launch(&argv(&["twiglane", ".."]), Some(&cwd)),
            Some(CliLaunchRequest::OpenPath {
                path: root
                    .join("srv")
                    .join("projects")
                    .join("demo")
                    .to_string_lossy()
                    .into_owned()
            })
        );
        assert_eq!(
            parse_cli_launch(&argv(&["twiglane", "./nested/dir"]), Some(&cwd)),
            Some(CliLaunchRequest::OpenPath {
                path: cwd.join("nested").join("dir").to_string_lossy().into_owned()
            })
        );
        let opt_repo = root.join("opt").join("repo");
        assert_eq!(
            parse_cli_launch(&argv(&["twiglane", opt_repo.to_str().unwrap()]), Some(&cwd)),
            Some(CliLaunchRequest::OpenPath {
                path: opt_repo.to_string_lossy().into_owned()
            })
        );
        // 支持通过 `--` 打开以 `-` 开头的目录名，且过滤 macOS -psn_ 参数。
        assert_eq!(
            parse_cli_launch(
                &argv(&["twiglane", "-psn_0_99", "--", "-weird-repo"]),
                Some(&cwd)
            ),
            Some(CliLaunchRequest::OpenPath {
                path: cwd.join("-weird-repo").to_string_lossy().into_owned()
            })
        );
    }

    #[test]
    fn rejects_ssh_unknown_options_multiple_args_and_invalid_inputs() {
        let root = test_root();
        let cwd = root.join("srv").join("work");

        let ssh = parse_cli_launch(&argv(&["twiglane", "ssh://user@host/repo"]), Some(&cwd));
        assert!(matches!(ssh, Some(CliLaunchRequest::Error { ref message }) if message.contains("SSH")));

        let scp_git = parse_cli_launch(
            &argv(&["twiglane", "git@github.com:org/repo.git"]),
            Some(&cwd),
        );
        assert!(
            matches!(scp_git, Some(CliLaunchRequest::Error { ref message }) if message.contains("SSH"))
        );

        let scp_abs = parse_cli_launch(&argv(&["twiglane", "user@host:/srv/repo"]), Some(&cwd));
        assert!(
            matches!(scp_abs, Some(CliLaunchRequest::Error { ref message }) if message.contains("SSH"))
        );

        // 含 `@` 的本地目录路径与 Windows 盘符路径不得被误判为 SCP SSH 地址。
        let at_org = root.join("srv").join("@org").join("repo");
        assert_eq!(
            parse_cli_launch(&argv(&["twiglane", at_org.to_str().unwrap()]), Some(&cwd)),
            Some(CliLaunchRequest::OpenPath {
                path: at_org.to_string_lossy().into_owned()
            })
        );
        assert_eq!(
            parse_cli_launch(&argv(&["twiglane", "./@scope/pkg"]), Some(&cwd)),
            Some(CliLaunchRequest::OpenPath {
                path: cwd.join("@scope").join("pkg").to_string_lossy().into_owned()
            })
        );
        let win_drive = parse_cli_launch(&argv(&["twiglane", r"C:\Users\dev\repo"]), Some(&cwd));
        assert!(matches!(win_drive, Some(CliLaunchRequest::OpenPath { .. })));

        let http = parse_cli_launch(&argv(&["twiglane", "https://example.com/repo.git"]), Some(&cwd));
        assert!(matches!(http, Some(CliLaunchRequest::Error { .. })));

        let opt = parse_cli_launch(&argv(&["twiglane", "--unknown"]), Some(&cwd));
        assert!(matches!(opt, Some(CliLaunchRequest::Error { ref message }) if message.contains("--unknown")));

        let multi = parse_cli_launch(&argv(&["twiglane", "/a", "/b"]), Some(&cwd));
        assert!(matches!(multi, Some(CliLaunchRequest::Error { ref message }) if message.contains("单个")));

        let only_dash = parse_cli_launch(&argv(&["twiglane", "--"]), Some(&cwd));
        assert!(matches!(only_dash, Some(CliLaunchRequest::Error { .. })));

        let ctrl = parse_cli_launch(&argv(&["twiglane", "bad\npath"]), Some(&cwd));
        assert!(matches!(ctrl, Some(CliLaunchRequest::Error { .. })));

        let no_cwd = parse_cli_launch(&argv(&["twiglane", "."]), None);
        assert!(matches!(no_cwd, Some(CliLaunchRequest::Error { .. })));
    }

    #[test]
    fn pending_slot_takes_once_and_serializes_in_camel_case() {
        let pending = PendingCliLaunch::default();
        assert_eq!(pending.take(), None);

        let open = CliLaunchRequest::OpenPath {
            path: "/srv/repo".to_string(),
        };
        assert_eq!(
            serde_json::to_value(&open).unwrap(),
            serde_json::json!({ "kind": "openPath", "path": "/srv/repo" })
        );

        let err = CliLaunchRequest::Error {
            message: "无效路径".to_string(),
        };
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            serde_json::json!({ "kind": "error", "message": "无效路径" })
        );

        pending.set(open.clone());
        assert_eq!(pending.take(), Some(open));
        assert_eq!(pending.take(), None, "消费即清空，防重复执行");
    }
}
