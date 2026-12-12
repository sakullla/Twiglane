//! R9：本机外部工具只读探测、配置校验与零 shell 参数数组启动。
//!
//! 安全边界：
//! - 严格限定本地仓库（`validate_input_path` + `repo_root` + `resolve_inside`），绝不接受 `ssh://` 或越界相对路径；
//! - 严禁通过任何 shell 包装执行，Windows 下拒绝 `.bat`/`.cmd` 等脚本扩展名避免 `cmd.exe` 隐式展开；
//! - 参数模板只允许 8 个白名单占位符（`{repo}`, `{file}`, `{line}`, `{col}`, `{local}`, `{remote}`, `{base}`, `{merged}`）逐元素展开；
//! - 外部 Diff/Merge 所需的历史/索引只读临时文件统一由 `ExternalDiffTemps`（Unix `0o700` 目录 + 只读文件）托管并在切换/退出时清理。

use std::collections::HashSet;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

use crate::error::AppError;
use crate::git::locate::is_executable;
use crate::git::ops::{
    canonical_existing, repo_key, require_git, run_git, safe_relative, validate_input_path, Backend,
};
use crate::git::schedule::{internal_request_id, JobKind};
use crate::model::{
    ConfiguredExternalTool, DetectedExternalTool, ExternalToolDefaults, ExternalToolEntry,
    ExternalToolKind, ExternalToolLaunchRequest, ExternalToolLaunchResult, ExternalToolsConfig,
};
use crate::redact::redact_error_text;

pub const ALLOWED_PLACEHOLDERS: &[&str] = &[
    "{repo}", "{file}", "{line}", "{col}", "{local}", "{remote}", "{base}", "{merged}",
];

const MAX_ARGS: usize = 64;
const MAX_ARG_LEN: usize = 4096;
const MAX_PATH_LEN: usize = 4096;
const MAX_PRESET_ID_LEN: usize = 64;
const MAX_TOOL_NAME_LEN: usize = 128;
const MAX_CONFIGURED_TOOLS: usize = 64;
const MAX_REPO_DEFAULTS: usize = 500;
const MAX_TEMP_DIRS: usize = 32;

/// 托管一次外部 Diff / Merge 创建的只读临时目录。
/// Drop 前在 Windows 上清除只读位，确保临时文件能够被彻底删除。
struct ManagedTempDir {
    dir: tempfile::TempDir,
}

impl ManagedTempDir {
    fn new() -> Result<Self, AppError> {
        let dir = tempfile::Builder::new()
            .prefix("twiglane-ext-")
            .tempdir()
            .map_err(|error| {
                AppError::new(
                    "external_tool_temp",
                    format!(
                        "无法创建外部工具临时目录：{}",
                        redact_error_text(&error.to_string())
                    ),
                )
            })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700));
        }
        Ok(Self { dir })
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }
}

impl Drop for ManagedTempDir {
    fn drop(&mut self) {
        clear_readonly_in_dir(self.dir.path());
    }
}

fn clear_readonly_in_dir(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = fs::metadata(&path) {
            let mut perms = meta.permissions();
            if perms.readonly() {
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                let _ = fs::set_permissions(&path, perms);
            }
        }
    }
}

/// Tauri 托管的外部 Diff/Merge 只读临时文件池。
#[derive(Default)]
pub struct ExternalDiffTemps {
    dirs: Mutex<Vec<ManagedTempDir>>,
}

impl ExternalDiffTemps {
    pub fn create_dir(&self) -> Result<PathBuf, AppError> {
        let managed = ManagedTempDir::new()?;
        let path = managed.path().to_path_buf();
        let mut dirs = self.dirs.lock().unwrap_or_else(|e| e.into_inner());
        while dirs.len() >= MAX_TEMP_DIRS {
            dirs.remove(0);
        }
        dirs.push(managed);
        Ok(path)
    }

    pub fn write_readonly_file(
        &self,
        dir: &Path,
        file_name: &str,
        bytes: &[u8],
    ) -> Result<PathBuf, AppError> {
        let target = dir.join(file_name);
        fs::write(&target, bytes).map_err(|error| {
            AppError::new(
                "external_tool_temp",
                format!(
                    "无法写入外部对比临时文件：{}",
                    redact_error_text(&error.to_string())
                ),
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o400));
        }
        #[cfg(not(unix))]
        {
            if let Ok(meta) = fs::metadata(&target) {
                let mut perms = meta.permissions();
                perms.set_readonly(true);
                let _ = fs::set_permissions(&target, perms);
            }
        }
        Ok(target)
    }

    pub fn clear(&self) {
        let mut dirs = self.dirs.lock().unwrap_or_else(|e| e.into_inner());
        dirs.clear();
    }
}

struct ToolProbeSpec {
    kind: ExternalToolKind,
    preset_id: &'static str,
    name: &'static str,
    path_names: &'static [&'static str],
    known_paths: Vec<PathBuf>,
    default_args: &'static [&'static str],
}

/// 只读探测本机常见外部工具（编辑器、终端、Diff、Merge），不触发网络或 shell。
pub fn detect_external_tools() -> Vec<DetectedExternalTool> {
    let path_dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|value| env::split_paths(&value).collect())
        .unwrap_or_default();
    let specs = platform_probe_specs();
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    for spec in specs {
        let key = (format!("{:?}", spec.kind), spec.preset_id);
        if seen.contains(&key) {
            continue;
        }
        if let Some(executable) = probe_spec(&spec, &path_dirs) {
            seen.insert(key);
            found.push(DetectedExternalTool {
                kind: spec.kind,
                preset_id: spec.preset_id.to_string(),
                name: spec.name.to_string(),
                executable: executable.display().to_string(),
                default_args: spec.default_args.iter().map(|s| (*s).to_string()).collect(),
                version: None,
                build_number: None,
                recommended: false,
            });
        }
    }
    found
}

fn probe_spec(spec: &ToolProbeSpec, path_dirs: &[PathBuf]) -> Option<PathBuf> {
    for candidate in &spec.known_paths {
        if is_safe_tool_executable(candidate) {
            return dunce::canonicalize(candidate).ok();
        }
    }
    for dir in path_dirs {
        for name in spec.path_names {
            let candidate = dir.join(name);
            if is_safe_tool_executable(&candidate) {
                return dunce::canonicalize(&candidate).ok();
            }
        }
    }
    None
}

fn is_windows_script(path: &Path) -> bool {
    if !cfg!(windows) {
        return false;
    }
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .is_some_and(|ext| matches!(ext.as_str(), "bat" | "cmd" | "ps1" | "vbs" | "js" | "wsf"))
}

fn is_safe_tool_executable(path: &Path) -> bool {
    !is_windows_script(path) && is_executable(path)
}

fn platform_probe_specs() -> Vec<ToolProbeSpec> {
    let mut specs = Vec::new();

    #[cfg(target_os = "windows")]
    {
        let local_app = env::var_os("LOCALAPPDATA").map(PathBuf::from);
        let program_files = env::var_os("ProgramFiles").map(PathBuf::from);
        let program_files_x86 = env::var_os("ProgramFiles(x86)").map(PathBuf::from);

        let mut vscode_paths = Vec::new();
        let mut cursor_paths = Vec::new();
        let mut windsurf_paths = Vec::new();
        let mut sublime_paths = Vec::new();
        let mut winmerge_paths = Vec::new();
        let mut bcompare_paths = Vec::new();
        let mut kdiff3_paths = Vec::new();
        let mut meld_paths = Vec::new();
        let mut p4merge_paths = Vec::new();
        let mut wt_paths = Vec::new();
        let mut git_bash_paths = Vec::new();

        if let Some(local) = &local_app {
            vscode_paths.push(local.join("Programs").join("Microsoft VS Code").join("Code.exe"));
            cursor_paths.push(local.join("Programs").join("cursor").join("Cursor.exe"));
            windsurf_paths.push(local.join("Programs").join("Windsurf").join("Windsurf.exe"));
            winmerge_paths.push(local.join("Programs").join("WinMerge").join("WinMergeU.exe"));
            wt_paths.push(local.join("Microsoft").join("WindowsApps").join("wt.exe"));
        }
        if let Some(pf) = &program_files {
            vscode_paths.push(pf.join("Microsoft VS Code").join("Code.exe"));
            sublime_paths.push(pf.join("Sublime Text").join("sublime_text.exe"));
            winmerge_paths.push(pf.join("WinMerge").join("WinMergeU.exe"));
            bcompare_paths.push(pf.join("Beyond Compare 5").join("BCompare.exe"));
            bcompare_paths.push(pf.join("Beyond Compare 4").join("BCompare.exe"));
            kdiff3_paths.push(pf.join("KDiff3").join("bin").join("kdiff3.exe"));
            kdiff3_paths.push(pf.join("KDiff3").join("kdiff3.exe"));
            meld_paths.push(pf.join("Meld").join("Meld.exe"));
            p4merge_paths.push(pf.join("Perforce").join("p4merge.exe"));
            git_bash_paths.push(pf.join("Git").join("git-bash.exe"));
        }
        if let Some(pf86) = &program_files_x86 {
            winmerge_paths.push(pf86.join("WinMerge").join("WinMergeU.exe"));
            meld_paths.push(pf86.join("Meld").join("Meld.exe"));
        }

        // Editors
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "vscode",
            name: "Visual Studio Code",
            path_names: &["Code.exe"],
            known_paths: vscode_paths.clone(),
            default_args: &["{repo}", "--goto", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "cursor",
            name: "Cursor",
            path_names: &["Cursor.exe"],
            known_paths: cursor_paths,
            default_args: &["{repo}", "--goto", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "windsurf",
            name: "Windsurf",
            path_names: &["Windsurf.exe"],
            known_paths: windsurf_paths,
            default_args: &["{repo}", "--goto", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "zed",
            name: "Zed",
            path_names: &["zed.exe"],
            known_paths: Vec::new(),
            default_args: &["{repo}", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "sublime",
            name: "Sublime Text",
            path_names: &["sublime_text.exe", "subl.exe"],
            known_paths: sublime_paths,
            default_args: &["{repo}", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "idea",
            name: "IntelliJ IDEA",
            path_names: &["idea64.exe"],
            known_paths: Vec::new(),
            default_args: &["{repo}", "--line", "{line}", "{file}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "nvim",
            name: "Neovim",
            path_names: &["nvim.exe"],
            known_paths: Vec::new(),
            default_args: &["+{line}", "{file}"],
        });

        // Terminals
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "windows-terminal",
            name: "Windows Terminal",
            path_names: &["wt.exe"],
            known_paths: wt_paths,
            default_args: &["-d", "{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "pwsh",
            name: "PowerShell 7",
            path_names: &["pwsh.exe"],
            known_paths: Vec::new(),
            default_args: &["-NoExit", "-WorkingDirectory", "{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "git-bash",
            name: "Git Bash",
            path_names: &["git-bash.exe"],
            known_paths: git_bash_paths,
            default_args: &["--cd={repo}"],
        });

        // Diff tools
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "vscode-diff",
            name: "Visual Studio Code",
            path_names: &["Code.exe"],
            known_paths: vscode_paths.clone(),
            default_args: &["--diff", "{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "bcompare",
            name: "Beyond Compare",
            path_names: &["BCompare.exe"],
            known_paths: bcompare_paths.clone(),
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "winmerge",
            name: "WinMerge",
            path_names: &["WinMergeU.exe"],
            known_paths: winmerge_paths.clone(),
            default_args: &["/u", "{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "meld",
            name: "Meld",
            path_names: &["Meld.exe"],
            known_paths: meld_paths.clone(),
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "kdiff3",
            name: "KDiff3",
            path_names: &["kdiff3.exe"],
            known_paths: kdiff3_paths.clone(),
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "p4merge",
            name: "P4Merge",
            path_names: &["p4merge.exe"],
            known_paths: p4merge_paths.clone(),
            default_args: &["{local}", "{remote}"],
        });

        // Merge tools
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "vscode-merge",
            name: "Visual Studio Code",
            path_names: &["Code.exe"],
            known_paths: vscode_paths,
            default_args: &["--merge", "{remote}", "{local}", "{base}", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "bcompare-merge",
            name: "Beyond Compare",
            path_names: &["BCompare.exe"],
            known_paths: bcompare_paths,
            default_args: &["{local}", "{remote}", "{base}", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "winmerge-merge",
            name: "WinMerge",
            path_names: &["WinMergeU.exe"],
            known_paths: winmerge_paths,
            default_args: &["/u", "{local}", "{base}", "{remote}", "/o", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "meld-merge",
            name: "Meld",
            path_names: &["Meld.exe"],
            known_paths: meld_paths,
            default_args: &["{local}", "{base}", "{remote}", "--output", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "kdiff3-merge",
            name: "KDiff3",
            path_names: &["kdiff3.exe"],
            known_paths: kdiff3_paths,
            default_args: &["{base}", "{local}", "{remote}", "-o", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "p4merge-merge",
            name: "P4Merge",
            path_names: &["p4merge.exe"],
            known_paths: p4merge_paths,
            default_args: &["{base}", "{local}", "{remote}", "{merged}"],
        });
    }

    #[cfg(target_os = "macos")]
    {
        let vscode = vec![
            PathBuf::from("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
            PathBuf::from("/usr/local/bin/code"),
        ];
        let cursor = vec![
            PathBuf::from("/Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
            PathBuf::from("/usr/local/bin/cursor"),
        ];
        let zed = vec![
            PathBuf::from("/Applications/Zed.app/Contents/MacOS/cli"),
            PathBuf::from("/usr/local/bin/zed"),
        ];
        let sublime = vec![
            PathBuf::from("/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl"),
            PathBuf::from("/usr/local/bin/subl"),
        ];
        let bcompare = vec![
            PathBuf::from("/Applications/Beyond Compare.app/Contents/MacOS/bcomp"),
            PathBuf::from("/usr/local/bin/bcomp"),
        ];
        let ksdiff = vec![PathBuf::from("/usr/local/bin/ksdiff")];
        let p4merge = vec![PathBuf::from("/Applications/p4merge.app/Contents/MacOS/p4merge")];

        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "vscode",
            name: "Visual Studio Code",
            path_names: &["code"],
            known_paths: vscode.clone(),
            default_args: &["{repo}", "--goto", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "cursor",
            name: "Cursor",
            path_names: &["cursor"],
            known_paths: cursor,
            default_args: &["{repo}", "--goto", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "zed",
            name: "Zed",
            path_names: &["zed"],
            known_paths: zed,
            default_args: &["{repo}", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "sublime",
            name: "Sublime Text",
            path_names: &["subl"],
            known_paths: sublime,
            default_args: &["{repo}", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "iterm2",
            name: "iTerm2",
            path_names: &[],
            known_paths: vec![PathBuf::from("/Applications/iTerm.app/Contents/MacOS/iTerm2")],
            default_args: &["{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "ghostty",
            name: "Ghostty",
            path_names: &["ghostty"],
            known_paths: vec![PathBuf::from("/Applications/Ghostty.app/Contents/MacOS/ghostty")],
            default_args: &["--working-directory={repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "wezterm",
            name: "WezTerm",
            path_names: &["wezterm"],
            known_paths: vec![PathBuf::from("/Applications/WezTerm.app/Contents/MacOS/wezterm")],
            default_args: &["start", "--cwd", "{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "macos-terminal",
            name: "Terminal",
            path_names: &["open"],
            known_paths: vec![PathBuf::from("/usr/bin/open")],
            default_args: &["-a", "Terminal", "{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "vscode-diff",
            name: "Visual Studio Code",
            path_names: &["code"],
            known_paths: vscode.clone(),
            default_args: &["--diff", "{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "bcompare",
            name: "Beyond Compare",
            path_names: &["bcomp"],
            known_paths: bcompare.clone(),
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "kaleidoscope",
            name: "Kaleidoscope",
            path_names: &["ksdiff"],
            known_paths: ksdiff,
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "p4merge",
            name: "P4Merge",
            path_names: &["p4merge"],
            known_paths: p4merge.clone(),
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "vscode-merge",
            name: "Visual Studio Code",
            path_names: &["code"],
            known_paths: vscode,
            default_args: &["--merge", "{remote}", "{local}", "{base}", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "bcompare-merge",
            name: "Beyond Compare",
            path_names: &["bcomp"],
            known_paths: bcompare,
            default_args: &["{local}", "{remote}", "{base}", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "p4merge-merge",
            name: "P4Merge",
            path_names: &["p4merge"],
            known_paths: p4merge,
            default_args: &["{base}", "{local}", "{remote}", "{merged}"],
        });
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "vscode",
            name: "Visual Studio Code",
            path_names: &["code"],
            known_paths: vec![PathBuf::from("/usr/bin/code")],
            default_args: &["{repo}", "--goto", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "cursor",
            name: "Cursor",
            path_names: &["cursor"],
            known_paths: Vec::new(),
            default_args: &["{repo}", "--goto", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "zed",
            name: "Zed",
            path_names: &["zed", "zeditor"],
            known_paths: Vec::new(),
            default_args: &["{repo}", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "sublime",
            name: "Sublime Text",
            path_names: &["subl"],
            known_paths: Vec::new(),
            default_args: &["{repo}", "{file}:{line}:{col}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "nvim",
            name: "Neovim",
            path_names: &["nvim"],
            known_paths: Vec::new(),
            default_args: &["+{line}", "{file}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "kitty",
            name: "Kitty",
            path_names: &["kitty"],
            known_paths: Vec::new(),
            default_args: &["--directory", "{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "alacritty",
            name: "Alacritty",
            path_names: &["alacritty"],
            known_paths: Vec::new(),
            default_args: &["--working-directory", "{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "wezterm",
            name: "WezTerm",
            path_names: &["wezterm"],
            known_paths: Vec::new(),
            default_args: &["start", "--cwd", "{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "gnome-terminal",
            name: "GNOME Terminal",
            path_names: &["gnome-terminal"],
            known_paths: Vec::new(),
            default_args: &["--working-directory={repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::Terminal,
            preset_id: "konsole",
            name: "Konsole",
            path_names: &["konsole"],
            known_paths: Vec::new(),
            default_args: &["--workdir", "{repo}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "vscode-diff",
            name: "Visual Studio Code",
            path_names: &["code"],
            known_paths: vec![PathBuf::from("/usr/bin/code")],
            default_args: &["--diff", "{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "meld",
            name: "Meld",
            path_names: &["meld"],
            known_paths: Vec::new(),
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "kdiff3",
            name: "KDiff3",
            path_names: &["kdiff3"],
            known_paths: Vec::new(),
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::DiffTool,
            preset_id: "bcompare",
            name: "Beyond Compare",
            path_names: &["bcompare"],
            known_paths: Vec::new(),
            default_args: &["{local}", "{remote}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "vscode-merge",
            name: "Visual Studio Code",
            path_names: &["code"],
            known_paths: vec![PathBuf::from("/usr/bin/code")],
            default_args: &["--merge", "{remote}", "{local}", "{base}", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "meld-merge",
            name: "Meld",
            path_names: &["meld"],
            known_paths: Vec::new(),
            default_args: &["{local}", "{base}", "{remote}", "--output", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "kdiff3-merge",
            name: "KDiff3",
            path_names: &["kdiff3"],
            known_paths: Vec::new(),
            default_args: &["{base}", "{local}", "{remote}", "-o", "{merged}"],
        });
        specs.push(ToolProbeSpec {
            kind: ExternalToolKind::MergeTool,
            preset_id: "bcompare-merge",
            name: "Beyond Compare",
            path_names: &["bcompare"],
            known_paths: Vec::new(),
            default_args: &["{local}", "{remote}", "{base}", "{merged}"],
        });
    }

    specs
}

/// 校验并规范化外部工具配置（保存至 `state.json` 前调用）。
pub fn validate_external_tools_config(
    config: ExternalToolsConfig,
) -> Result<ExternalToolsConfig, AppError> {
    if config.tools.len() > MAX_CONFIGURED_TOOLS || config.repo_defaults.len() > MAX_REPO_DEFAULTS {
        return Err(invalid_config());
    }
    let mut tools = Vec::with_capacity(config.tools.len());
    let mut ids = HashSet::new();
    for tool in config.tools {
        let tool = validate_configured_tool(tool)?;
        if !ids.insert(tool.id.clone()) {
            return Err(invalid_config());
        }
        tools.push(tool);
    }
    let known = |id: &Option<String>| id.as_ref().is_none_or(|id| ids.contains(id));
    let check_defaults = |defaults: &ExternalToolDefaults| {
        if [&defaults.editor, &defaults.terminal, &defaults.diff_tool, &defaults.merge_tool]
            .into_iter()
            .all(known)
        {
            Ok(())
        } else {
            Err(invalid_config())
        }
    };
    check_defaults(&config.defaults)?;
    for (repo, defaults) in &config.repo_defaults {
        if repo.is_empty() || repo.len() > MAX_PATH_LEN || repo.chars().any(char::is_control) {
            return Err(invalid_config());
        }
        check_defaults(defaults)?;
    }
    Ok(ExternalToolsConfig {
        editor: validate_tool_entry(config.editor)?,
        terminal: validate_tool_entry(config.terminal)?,
        diff_tool: validate_tool_entry(config.diff_tool)?,
        merge_tool: validate_tool_entry(config.merge_tool)?,
        tools,
        defaults: config.defaults,
        repo_defaults: config.repo_defaults,
    })
}

fn invalid_config() -> AppError {
    AppError::new("external_tool_invalid_config", "外部工具配置无效，未保存。")
}

/// R11：多工具列表中的一项。可执行文件、参数与预设标识沿用单槽位的同一套校验。
fn validate_configured_tool(tool: ConfiguredExternalTool) -> Result<ConfiguredExternalTool, AppError> {
    let id = tool.id.trim().to_string();
    if id.is_empty()
        || id.len() > MAX_PRESET_ID_LEN
        || !id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(invalid_config());
    }
    let name = tool.name.trim().to_string();
    if name.len() > MAX_TOOL_NAME_LEN || name.chars().any(char::is_control) {
        return Err(invalid_config());
    }
    let version = tool.version.map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
    if version
        .as_ref()
        .is_some_and(|value| value.len() > MAX_PRESET_ID_LEN || value.chars().any(char::is_control))
    {
        return Err(invalid_config());
    }
    let entry = validate_tool_entry(ExternalToolEntry {
        preset_id: tool.preset_id,
        executable: tool.executable,
        args: tool.args,
    })?;
    if entry.executable.is_empty() {
        return Err(AppError::new(
            "external_tool_invalid_executable",
            "外部工具可执行文件不能为空，未保存。",
        ));
    }
    Ok(ConfiguredExternalTool {
        id,
        kind: tool.kind,
        preset_id: entry.preset_id,
        name,
        executable: entry.executable,
        args: entry.args,
        version,
    })
}

fn validate_tool_entry(entry: ExternalToolEntry) -> Result<ExternalToolEntry, AppError> {
    let preset_id = match entry.preset_id {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else if trimmed.len() > MAX_PRESET_ID_LEN || trimmed.chars().any(char::is_control) {
                return Err(AppError::new(
                    "external_tool_invalid_config",
                    "外部工具预设标识无效，未保存。",
                ));
            } else {
                Some(trimmed)
            }
        }
        None => None,
    };

    let trimmed_exec = entry.executable.trim().to_string();
    let executable = if trimmed_exec.is_empty() {
        String::new()
    } else {
        validate_executable_path(&trimmed_exec)?
            .display()
            .to_string()
    };

    if entry.args.len() > MAX_ARGS {
        return Err(AppError::new(
            "external_tool_invalid_args",
            "外部工具参数数量超过上限（最多 64 项），未保存。",
        ));
    }
    let mut args = Vec::with_capacity(entry.args.len());
    for arg in entry.args {
        if arg.len() > MAX_ARG_LEN || arg.contains('\0') || arg.contains('\n') || arg.contains('\r')
        {
            return Err(AppError::new(
                "external_tool_invalid_args",
                "外部工具参数不能包含换行或控制字符，未保存。",
            ));
        }
        validate_placeholders_in_arg(&arg)?;
        args.push(arg);
    }

    Ok(ExternalToolEntry {
        preset_id,
        executable,
        args,
    })
}

fn validate_executable_path(raw: &str) -> Result<PathBuf, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_PATH_LEN
        || trimmed.contains('\0')
        || trimmed.contains('\n')
        || trimmed.contains('\r')
    {
        return Err(AppError::new(
            "external_tool_invalid_executable",
            "外部工具路径无效，请选择本机可执行文件。",
        ));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(AppError::new(
            "external_tool_invalid_executable",
            "外部工具必须使用本机绝对路径，未执行。",
        ));
    }
    if is_windows_script(&path) {
        return Err(AppError::new(
            "external_tool_invalid_executable",
            "出于安全考虑，Windows 下不支持 .bat/.cmd 等脚本包装文件，请直接选择 .exe 可执行文件。",
        ));
    }
    let canonical = dunce::canonicalize(&path).map_err(|_| {
        AppError::new(
            "external_tool_invalid_executable",
            "找不到所选外部工具可执行文件，请检查路径后重试。",
        )
    })?;
    if !is_safe_tool_executable(&canonical) {
        return Err(AppError::new(
            "external_tool_invalid_executable",
            "所选路径不是可执行文件，请重新选择。",
        ));
    }
    Ok(canonical)
}

fn validate_placeholders_in_arg(arg: &str) -> Result<(), AppError> {
    let bytes = arg.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'{' {
            let Some(rel_end) = arg[index + 1..].find('}') else {
                return Err(AppError::new(
                    "external_tool_invalid_placeholder",
                    format!("参数模板存在未闭合的占位符：{arg}"),
                ));
            };
            let end = index + 1 + rel_end;
            let token = &arg[index..=end];
            if !ALLOWED_PLACEHOLDERS.contains(&token) {
                return Err(AppError::new(
                    "external_tool_invalid_placeholder",
                    format!(
                        "不允许的参数占位符 {token}；仅支持 {{repo}}、{{file}}、{{line}}、{{col}}、{{local}}、{{remote}}、{{base}}、{{merged}}。"
                    ),
                ));
            }
            index = end + 1;
        } else if bytes[index] == b'}' {
            return Err(AppError::new(
                "external_tool_invalid_placeholder",
                format!("参数模板存在孤立的右花括号：{arg}"),
            ));
        } else {
            index += 1;
        }
    }
    Ok(())
}

struct PlaceholderValues {
    repo: String,
    file: Option<String>,
    line: Option<String>,
    col: Option<String>,
    local: Option<String>,
    remote: Option<String>,
    base: Option<String>,
    merged: Option<String>,
}

fn expand_args(
    kind: ExternalToolKind,
    template: &[String],
    values: &PlaceholderValues,
) -> Result<Vec<String>, AppError> {
    let default_template: Vec<String> = if template.is_empty() {
        match kind {
            ExternalToolKind::Editor => {
                if values.file.is_some() {
                    vec!["{file}".to_string()]
                } else {
                    vec!["{repo}".to_string()]
                }
            }
            ExternalToolKind::Terminal => vec!["{repo}".to_string()],
            ExternalToolKind::DiffTool => vec!["{local}".to_string(), "{remote}".to_string()],
            ExternalToolKind::MergeTool => vec![
                "{local}".to_string(),
                "{remote}".to_string(),
                "{base}".to_string(),
                "{merged}".to_string(),
            ],
        }
    } else {
        template.to_vec()
    };

    // 编辑器在仅打开仓库（无 file）且模板携带 {file} 占位符时，优雅裁剪文件参数保留仓库参数。
    let effective_template: Vec<String> = if kind == ExternalToolKind::Editor
        && values.file.is_none()
        && default_template.iter().any(|arg| {
            arg.contains("{file}") || arg.contains("{line}") || arg.contains("{col}")
        })
    {
        let mut filtered = Vec::new();
        let mut idx = 0;
        while idx < default_template.len() {
            let arg = &default_template[idx];
            if arg.contains("{file}") || arg.contains("{line}") || arg.contains("{col}") {
                // 若前一项是专门配合文件定位的开关（如 --goto / -g / --line），一并移除。
                if filtered.last().is_some_and(|prev: &String| {
                    matches!(prev.as_str(), "--goto" | "-g" | "--line")
                }) {
                    filtered.pop();
                }
                idx += 1;
                continue;
            }
            filtered.push(arg.clone());
            idx += 1;
        }
        if filtered.is_empty() {
            vec!["{repo}".to_string()]
        } else {
            filtered
        }
    } else {
        default_template
    };

    let mut out = Vec::with_capacity(effective_template.len());
    for raw in &effective_template {
        validate_placeholders_in_arg(raw)?;
        out.push(expand_single_arg(raw, values)?);
    }
    Ok(out)
}

fn expand_single_arg(template: &str, values: &PlaceholderValues) -> Result<String, AppError> {
    let mut result = String::with_capacity(template.len());
    let mut cursor = 0;
    while let Some(rel_start) = template[cursor..].find('{') {
        let start = cursor + rel_start;
        result.push_str(&template[cursor..start]);
        let end = start
            + 1
            + template[start + 1..].find('}').ok_or_else(|| {
                AppError::new("external_tool_invalid_placeholder", "参数模板占位符未闭合。")
            })?;
        let token = &template[start..=end];
        let replacement = match token {
            "{repo}" => values.repo.as_str(),
            "{file}" => values.file.as_deref().ok_or_else(|| {
                AppError::new(
                    "external_tool_missing_context",
                    "当前操作缺少文件路径上下文，无法展开 {file} 占位符。",
                )
            })?,
            "{line}" => values.line.as_deref().unwrap_or("1"),
            "{col}" => values.col.as_deref().unwrap_or("1"),
            "{local}" => values.local.as_deref().ok_or_else(|| {
                AppError::new(
                    "external_tool_missing_context",
                    "当前操作缺少左侧文件上下文，无法展开 {local} 占位符。",
                )
            })?,
            "{remote}" => values.remote.as_deref().ok_or_else(|| {
                AppError::new(
                    "external_tool_missing_context",
                    "当前操作缺少右侧文件上下文，无法展开 {remote} 占位符。",
                )
            })?,
            "{base}" => values.base.as_deref().ok_or_else(|| {
                AppError::new(
                    "external_tool_missing_context",
                    "当前操作缺少基准版本上下文，无法展开 {base} 占位符。",
                )
            })?,
            "{merged}" => values.merged.as_deref().ok_or_else(|| {
                AppError::new(
                    "external_tool_missing_context",
                    "当前操作缺少合并输出路径上下文，无法展开 {merged} 占位符。",
                )
            })?,
            _ => {
                return Err(AppError::new(
                    "external_tool_invalid_placeholder",
                    format!("不允许的参数占位符 {token}。"),
                ));
            }
        };
        result.push_str(replacement);
        cursor = end + 1;
    }
    result.push_str(&template[cursor..]);
    Ok(result)
}

fn local_repo_root(path: &str) -> Result<PathBuf, AppError> {
    if path.starts_with("ssh://") {
        return Err(AppError::new(
            "external_tool_local_only",
            "外部工具仅支持本地仓库，不支持 SSH 远端仓库。",
        ));
    }
    let root = canonical_existing(&validate_input_path(path)?)?;
    if !root.join(".git").exists() {
        return Err(AppError::new(
            "not_repository",
            "该目录不是 Git 仓库，未启动外部工具。",
        ));
    }
    Ok(root)
}

fn resolve_inside(root: &Path, relative: &str) -> Result<(PathBuf, bool), AppError> {
    let rel = safe_relative(relative)?;
    let mut candidate = root.join(&rel);
    let mut exact = true;
    while !candidate.exists() {
        if let Ok(meta) = fs::symlink_metadata(&candidate) {
            if meta.file_type().is_symlink() {
                return Err(AppError::new(
                    "invalid_path",
                    "外部工具不能打开悬空或越界的符号链接路径，已拒绝。",
                ));
            }
        }
        exact = false;
        if !candidate.pop() || !candidate.starts_with(root) {
            candidate = root.to_path_buf();
            break;
        }
    }
    let resolved = canonical_existing(&candidate)?;
    if !resolved.starts_with(root) {
        return Err(AppError::new(
            "invalid_path",
            "外部工具只能访问仓库内部路径，已拒绝越界路径。",
        ));
    }
    if exact {
        Ok((resolved, true))
    } else {
        Ok((root.join(rel), false))
    }
}

fn validate_revision_token(rev: &str) -> Result<&str, AppError> {
    let trimmed = rev.trim();
    if trimmed.is_empty()
        || trimmed.len() > 256
        || trimmed.starts_with('-')
        || trimmed.contains(':')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(AppError::new(
            "invalid_revision",
            "提交版本标识无效，未启动外部对比工具。",
        ));
    }
    Ok(trimmed)
}

fn safe_temp_suffix(relative: &str) -> String {
    let name = Path::new(relative)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "file".to_string()
    } else {
        cleaned
    }
}

async fn read_git_blob_optional(
    backend: &Backend,
    root: &Path,
    spec: &str,
) -> Result<Vec<u8>, AppError> {
    let git = require_git(backend).await?;
    let mut args = vec![
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
        OsString::from("--no-optional-locks"),
        OsString::from("show"),
        OsString::from(spec),
    ];
    let scheduled = run_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        internal_request_id(),
        git.path,
        std::mem::take(&mut args),
        None,
    )
    .await?;
    if scheduled.output.exit_code == 0 {
        Ok(scheduled.output.stdout)
    } else {
        // 文件在该版本/暂存阶段不存在时返回空字节，便于对比新增/删除文件。
        Ok(Vec::new())
    }
}

/// 在本地仓库以纯参数数组安全启动外部工具。
pub async fn open_external_tool(
    backend: &Backend,
    temps: &ExternalDiffTemps,
    request: ExternalToolLaunchRequest,
) -> Result<ExternalToolLaunchResult, AppError> {
    let root = local_repo_root(&request.repo_path)?;
    let config = backend.store.snapshot().external_tools;
    let entry = match request.kind {
        ExternalToolKind::Editor => config.editor,
        ExternalToolKind::Terminal => config.terminal,
        ExternalToolKind::DiffTool => config.diff_tool,
        ExternalToolKind::MergeTool => config.merge_tool,
    };
    if entry.executable.trim().is_empty() {
        return Err(AppError::new(
            "external_tool_unconfigured",
            "尚未配置该外部工具，请在「设置 → 外部工具」中选择可执行文件。",
        ));
    }
    let executable = validate_executable_path(&entry.executable)?;

    let relative = request
        .relative_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let mut values = PlaceholderValues {
        repo: root.display().to_string(),
        file: None,
        line: request.line.map(|n| n.max(1).to_string()),
        col: request.col.map(|n| n.max(1).to_string()),
        local: None,
        remote: None,
        base: None,
        merged: None,
    };

    if let Some(rel) = relative {
        let (resolved, exact) = resolve_inside(&root, rel)?;
        if matches!(request.kind, ExternalToolKind::Editor) && !exact {
            return Err(AppError::new(
                "path_missing",
                "文件已不在工作区，无法在外部编辑器中打开。",
            ));
        }
        values.file = Some(resolved.display().to_string());
    }

    match request.kind {
        ExternalToolKind::Editor | ExternalToolKind::Terminal => {}
        ExternalToolKind::DiffTool => {
            let rel = relative.ok_or_else(|| {
                AppError::new(
                    "external_tool_missing_context",
                    "启动外部对比工具需要指定仓库内文件路径。",
                )
            })?;
            let old_rel = request
                .original_path
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or(rel);
            let _ = safe_relative(old_rel)?;
            let temp_dir = temps.create_dir()?;
            let suffix = safe_temp_suffix(rel);

            if request.old_rev.is_some() || request.new_rev.is_some() {
                let local_bytes = match request.old_rev.as_deref().filter(|s| !s.trim().is_empty()) {
                    Some(rev) => {
                        let rev = validate_revision_token(rev)?;
                        read_git_blob_optional(backend, &root, &format!("{rev}:{old_rel}")).await?
                    }
                    None => Vec::new(),
                };
                let remote_bytes = match request.new_rev.as_deref().filter(|s| !s.trim().is_empty())
                {
                    Some(rev) => {
                        let rev = validate_revision_token(rev)?;
                        read_git_blob_optional(backend, &root, &format!("{rev}:{rel}")).await?
                    }
                    None => Vec::new(),
                };
                let local_path =
                    temps.write_readonly_file(&temp_dir, &format!("local_{suffix}"), &local_bytes)?;
                let remote_path = temps.write_readonly_file(
                    &temp_dir,
                    &format!("remote_{suffix}"),
                    &remote_bytes,
                )?;
                values.local = Some(local_path.display().to_string());
                values.remote = Some(remote_path.display().to_string());
            } else if request.staged == Some(true) {
                let local_bytes =
                    read_git_blob_optional(backend, &root, &format!("HEAD:{old_rel}")).await?;
                let remote_bytes =
                    read_git_blob_optional(backend, &root, &format!(":{rel}")).await?;
                let local_path =
                    temps.write_readonly_file(&temp_dir, &format!("head_{suffix}"), &local_bytes)?;
                let remote_path = temps.write_readonly_file(
                    &temp_dir,
                    &format!("staged_{suffix}"),
                    &remote_bytes,
                )?;
                values.local = Some(local_path.display().to_string());
                values.remote = Some(remote_path.display().to_string());
            } else {
                let local_bytes =
                    read_git_blob_optional(backend, &root, &format!(":{old_rel}")).await?;
                let local_path = temps.write_readonly_file(
                    &temp_dir,
                    &format!("index_{suffix}"),
                    &local_bytes,
                )?;
                values.local = Some(local_path.display().to_string());
                let (worktree_target, exact) = resolve_inside(&root, rel)?;
                if exact {
                    values.remote = Some(worktree_target.display().to_string());
                } else {
                    let empty_remote = temps.write_readonly_file(
                        &temp_dir,
                        &format!("deleted_{suffix}"),
                        &[],
                    )?;
                    values.remote = Some(empty_remote.display().to_string());
                }
            }
        }
        ExternalToolKind::MergeTool => {
            let rel = relative.ok_or_else(|| {
                AppError::new(
                    "external_tool_missing_context",
                    "启动外部合并工具需要指定冲突文件路径。",
                )
            })?;
            let (merged_target, _) = resolve_inside(&root, rel)?;
            let temp_dir = temps.create_dir()?;
            let suffix = safe_temp_suffix(rel);
            let base_bytes = read_git_blob_optional(backend, &root, &format!(":1:{rel}")).await?;
            let local_bytes = read_git_blob_optional(backend, &root, &format!(":2:{rel}")).await?;
            let remote_bytes = read_git_blob_optional(backend, &root, &format!(":3:{rel}")).await?;
            let base_path =
                temps.write_readonly_file(&temp_dir, &format!("base_{suffix}"), &base_bytes)?;
            let local_path =
                temps.write_readonly_file(&temp_dir, &format!("local_{suffix}"), &local_bytes)?;
            let remote_path =
                temps.write_readonly_file(&temp_dir, &format!("remote_{suffix}"), &remote_bytes)?;
            values.base = Some(base_path.display().to_string());
            values.local = Some(local_path.display().to_string());
            values.remote = Some(remote_path.display().to_string());
            values.merged = Some(merged_target.display().to_string());
        }
    }

    let expanded_args = expand_args(request.kind, &entry.args, &values)?;
    Command::new(&executable)
        .args(&expanded_args)
        .current_dir(&root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| {
            AppError::new(
                "external_tool_spawn_failed",
                format!(
                    "无法启动外部工具：{}",
                    redact_error_text(&error.to_string())
                ),
            )
        })?;

    Ok(ExternalToolLaunchResult {
        kind: request.kind,
        executable: executable.display().to_string(),
        launched_args: expanded_args,
        note: "已启动外部工具。".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn run_git_ok(dir: &Path, args: &[&str]) {
        let git = crate::test_support::system_git();
        let status = Command::new(git)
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

    fn find_node_executable() -> PathBuf {
        let names: &[&str] = if cfg!(windows) {
            &["node.exe"]
        } else {
            &["node"]
        };
        let path_var = env::var_os("PATH").expect("PATH");
        for dir in env::split_paths(&path_var) {
            for name in names {
                let candidate = dir.join(name);
                if is_safe_tool_executable(&candidate) {
                    return dunce::canonicalize(candidate).unwrap();
                }
            }
        }
        panic!("node executable required for external_tools test double");
    }

    fn wait_for_file(path: &Path) -> String {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(content) = fs::read_to_string(path) {
                if !content.trim().is_empty() {
                    return content;
                }
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for test double output: {}",
                path.display()
            );
            std::thread::sleep(Duration::from_millis(30));
        }
    }

    #[test]
    fn validates_placeholders_and_rejects_unsafe_config() {
        let node = find_node_executable().display().to_string();
        let valid = validate_external_tools_config(ExternalToolsConfig {
            editor: ExternalToolEntry {
                preset_id: Some("custom".into()),
                executable: node.clone(),
                args: vec!["{repo}".into(), "--goto".into(), "{file}:{line}:{col}".into()],
            },
            ..Default::default()
        })
        .expect("valid config");
        assert_eq!(valid.editor.preset_id.as_deref(), Some("custom"));

        let bad_placeholder = validate_external_tools_config(ExternalToolsConfig {
            editor: ExternalToolEntry {
                preset_id: None,
                executable: node.clone(),
                args: vec!["{shell}".into()],
            },
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(bad_placeholder.code, "external_tool_invalid_placeholder");

        let relative_exec = validate_external_tools_config(ExternalToolsConfig {
            editor: ExternalToolEntry {
                preset_id: None,
                executable: "code".into(),
                args: vec![],
            },
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(relative_exec.code, "external_tool_invalid_executable");

        let newline_arg = validate_external_tools_config(ExternalToolsConfig {
            editor: ExternalToolEntry {
                preset_id: None,
                executable: node,
                args: vec!["a\nb".into()],
            },
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(newline_arg.code, "external_tool_invalid_args");
    }

    #[test]
    fn detect_external_tools_is_read_only_and_returns_valid_executables() {
        let detected = detect_external_tools();
        for tool in detected {
            let path = Path::new(&tool.executable);
            assert!(path.is_absolute(), "{}", tool.executable);
            assert!(is_safe_tool_executable(path), "{}", tool.executable);
            for arg in &tool.default_args {
                validate_placeholders_in_arg(arg).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn launches_controlled_double_without_shell_and_cleans_diff_temps() {
        let fixture = crate::test_support::git_fixture("external-tools");
        let repo = fixture.repo("demo space");
        run_git_ok(&repo, &["init", "-b", "main"]);
        let file_name = "a; echo pwned.txt";
        fs::write(repo.join(file_name), "line1\nline2\n").unwrap();
        run_git_ok(&repo, &["add", "--", file_name]);
        run_git_ok(&repo, &["commit", "-m", "init"]);
        fs::write(repo.join(file_name), "line1\nline2-staged\n").unwrap();
        run_git_ok(&repo, &["add", "--", file_name]);
        fs::write(repo.join(file_name), "line1\nline2-worktree\n").unwrap();

        let node = find_node_executable();
        let script = fixture.path().join("double.js");
        let report_editor = fixture.path().join("editor.json");
        let report_diff = fixture.path().join("diff.json");
        fs::write(
            &script,
            r#"
const fs = require("node:fs");
const out = process.argv[2];
const args = process.argv.slice(3);
const files = {};
for (const a of args) {
  if (fs.existsSync(a) && fs.statSync(a).isFile()) {
    files[a] = fs.readFileSync(a, "utf8");
  }
}
fs.writeFileSync(out, JSON.stringify({ cwd: process.cwd(), args, files }));
"#,
        )
        .unwrap();

        let backend = fixture.backend();
        let config = validate_external_tools_config(ExternalToolsConfig {
            editor: ExternalToolEntry {
                preset_id: Some("double".into()),
                executable: node.display().to_string(),
                args: vec![
                    script.display().to_string(),
                    report_editor.display().to_string(),
                    "{repo}".into(),
                    "{file}".into(),
                    "{line}:{col}".into(),
                ],
            },
            diff_tool: ExternalToolEntry {
                preset_id: Some("double-diff".into()),
                executable: node.display().to_string(),
                args: vec![
                    script.display().to_string(),
                    report_diff.display().to_string(),
                    "{local}".into(),
                    "{remote}".into(),
                ],
            },
            ..Default::default()
        })
        .unwrap();
        backend.store.set_external_tools(config).unwrap();

        let temps = ExternalDiffTemps::default();
        let repo_str = repo_key(&repo);

        // 拒绝 SSH 远端路径与路径穿越
        let ssh_err = open_external_tool(
            &backend,
            &temps,
            ExternalToolLaunchRequest {
                kind: ExternalToolKind::Editor,
                repo_path: "ssh://host/repo".into(),
                tool_id: None,
                relative_path: None,
                original_path: None,
                line: None,
                col: None,
                staged: None,
                old_rev: None,
                new_rev: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(ssh_err.code, "external_tool_local_only");

        let traversal_err = open_external_tool(
            &backend,
            &temps,
            ExternalToolLaunchRequest {
                kind: ExternalToolKind::Editor,
                repo_path: repo_str.clone(),
                tool_id: None,
                relative_path: Some("../escape.txt".into()),
                original_path: None,
                line: None,
                col: None,
                staged: None,
                old_rev: None,
                new_rev: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(traversal_err.code, "invalid_path");

        // Editor 逐元素展开，含分号与空格的文件名原样作为单个参数，不经 shell
        let launched = open_external_tool(
            &backend,
            &temps,
            ExternalToolLaunchRequest {
                kind: ExternalToolKind::Editor,
                repo_path: repo_str.clone(),
                tool_id: None,
                relative_path: Some(file_name.into()),
                original_path: None,
                line: Some(12),
                col: Some(4),
                staged: None,
                old_rev: None,
                new_rev: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(launched.kind, ExternalToolKind::Editor);
        let editor_json: serde_json::Value =
            serde_json::from_str(&wait_for_file(&report_editor)).unwrap();
        let passed_args: Vec<&str> = editor_json["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(passed_args.len(), 3);
        assert!(passed_args[1].ends_with(file_name));
        assert_eq!(passed_args[2], "12:4");

        // DiffTool (staged): 创建只读临时文件并清理
        let diff_launched = open_external_tool(
            &backend,
            &temps,
            ExternalToolLaunchRequest {
                kind: ExternalToolKind::DiffTool,
                repo_path: repo_str,
                tool_id: None,
                relative_path: Some(file_name.into()),
                original_path: None,
                line: None,
                col: None,
                staged: Some(true),
                old_rev: None,
                new_rev: None,
            },
        )
        .await
        .unwrap();
        let diff_json: serde_json::Value =
            serde_json::from_str(&wait_for_file(&report_diff)).unwrap();
        let local_temp = PathBuf::from(diff_launched.launched_args[2].as_str());
        let remote_temp = PathBuf::from(diff_launched.launched_args[3].as_str());
        assert_eq!(
            diff_json["files"][local_temp.to_string_lossy().as_ref()].as_str(),
            Some("line1\nline2\n")
        );
        assert_eq!(
            diff_json["files"][remote_temp.to_string_lossy().as_ref()].as_str(),
            Some("line1\nline2-staged\n")
        );
        assert!(fs::metadata(&local_temp).unwrap().permissions().readonly());
        assert!(fs::metadata(&remote_temp).unwrap().permissions().readonly());

        // 回收临时目录（模拟切换仓库 / stop_backend）
        temps.clear();
        assert!(!local_temp.exists());
        assert!(!remote_temp.exists());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_inside_rejects_broken_symlink_escaping_repo() {
        use std::os::unix::fs::symlink;
        let fixture = crate::test_support::git_fixture("external-tools-symlink");
        let repo = fixture.repo("repo");
        run_git_ok(&repo, &["init", "-b", "main"]);
        let root = canonical_existing(&repo).unwrap();
        let outside = fixture.path().join("outside-missing.txt");
        symlink(&outside, root.join("dangling.txt")).unwrap();
        let err = resolve_inside(&root, "dangling.txt").unwrap_err();
        assert_eq!(err.code, "invalid_path");
    }
}
