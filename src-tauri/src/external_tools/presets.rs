//! R13：各平台常见外部工具的只读探测预设（编辑器、终端、Diff、Merge）。
//!
//! 只做路径拼接与存在性 / 可执行性检查，从不执行任何程序或脚本。
//! JetBrains 全家桶由 `jetbrains` 模块单独探测（产品表 + product-info.json 版本识别）。

#[cfg(target_os = "windows")]
use std::env;
#[cfg(target_os = "windows")]
use std::fs;
use std::path::{Path, PathBuf};

use crate::model::ExternalToolKind;

/// 一个探测预设：按 `known_paths` → PATH 下 `path_names` → PATH 下脚本垫片推导真实可执行的顺序查找。
pub(super) struct ToolProbeSpec {
    pub kind: ExternalToolKind,
    pub preset_id: &'static str,
    pub name: &'static str,
    pub path_names: &'static [&'static str],
    pub known_paths: Vec<PathBuf>,
    pub default_args: &'static [&'static str],
    /// Windows：PATH 命中 `bin\code.cmd` 等脚本垫片时，沿上层目录推导同级的真实可执行
    /// （`(脚本名, 可执行名)`）。只做路径推导与存在性校验，绝不执行脚本。
    pub script_shims: &'static [(&'static str, &'static str)],
    /// 非空时，其中至少一个路径存在才视为已安装（如 iTerm2 通过 `/usr/bin/open -a iTerm` 启动）。
    pub requires_any: Vec<PathBuf>,
    /// 同类别下若已探测到该预设，则跳过本预设（如有 emacsclient 时不再提供 emacs）。
    pub unless_preset: Option<&'static str>,
}

impl ToolProbeSpec {
    fn new(
        kind: ExternalToolKind,
        preset_id: &'static str,
        name: &'static str,
        path_names: &'static [&'static str],
        known_paths: Vec<PathBuf>,
        default_args: &'static [&'static str],
    ) -> Self {
        Self {
            kind,
            preset_id,
            name,
            path_names,
            known_paths,
            default_args,
            script_shims: &[],
            requires_any: Vec::new(),
            unless_preset: None,
        }
    }

    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    fn shims(mut self, shims: &'static [(&'static str, &'static str)]) -> Self {
        self.script_shims = shims;
        self
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn requires(mut self, paths: Vec<PathBuf>) -> Self {
        self.requires_any = paths;
        self
    }

    fn unless(mut self, preset_id: &'static str) -> Self {
        self.unless_preset = Some(preset_id);
        self
    }
}

pub(super) const VSCODE_EDITOR_ARGS: &[&str] = &["{repo}", "--goto", "{file}:{line}:{col}"];
pub(super) const VSCODE_DIFF_ARGS: &[&str] = &["--diff", "{local}", "{remote}"];
pub(super) const VSCODE_MERGE_ARGS: &[&str] = &["--merge", "{remote}", "{local}", "{base}", "{merged}"];
const SIMPLE_EDITOR_ARGS: &[&str] = &["{repo}", "{file}:{line}:{col}"];
const EMACSCLIENT_ARGS: &[&str] = &["-n", "+{line}:{col}", "{file}"];
const EMACS_ARGS: &[&str] = &["+{line}:{col}", "{file}"];

#[cfg(target_os = "windows")]
const VSCODE_SHIMS: &[(&str, &str)] = &[("code.cmd", "Code.exe")];
#[cfg(target_os = "windows")]
const VSCODIUM_SHIMS: &[(&str, &str)] = &[("codium.cmd", "VSCodium.exe")];

/// 已移除 / 不再推荐的旧预设显示名（迁移旧配置时仍需友好名）。
pub(super) const RETIRED_PRESET_NAMES: &[(&str, &str)] =
    &[("idea", "IntelliJ IDEA"), ("nvim", "Neovim")];

/// 查找预设友好名：当前平台预设表 → JetBrains 产品表 → 已移除预设。
pub(super) fn preset_display_name(preset_id: &str) -> Option<String> {
    if let Some(spec) = platform_probe_specs()
        .into_iter()
        .find(|spec| spec.preset_id == preset_id)
    {
        return Some(spec.name.to_string());
    }
    if let Some(name) = super::jetbrains::preset_product_name(preset_id) {
        return Some(name.to_string());
    }
    RETIRED_PRESET_NAMES
        .iter()
        .find(|(id, _)| *id == preset_id)
        .map(|(_, name)| (*name).to_string())
}

/// Windows：从 PATH 中的脚本垫片（如 `...\Microsoft VS Code\bin\code.cmd`）向上最多 4 层查找真实可执行。
pub(super) fn shim_candidates(dir: &Path, shims: &[(&str, &str)]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for (script, exe) in shims {
        if !dir.join(script).is_file() {
            continue;
        }
        for ancestor in dir.ancestors().skip(1).take(4) {
            out.push(ancestor.join(exe));
        }
    }
    out
}

#[cfg(target_os = "windows")]
fn visual_studio_paths(program_files: &[PathBuf]) -> Vec<PathBuf> {
    fn rank(year: &str) -> u32 {
        match year.parse::<u32>() {
            Ok(2017) => 15,
            Ok(2019) => 16,
            Ok(2022) => 17,
            Ok(n) if n < 100 => n,
            _ => 0,
        }
    }
    let mut found: Vec<(u32, PathBuf)> = Vec::new();
    for pf in program_files {
        let Ok(years) = fs::read_dir(pf.join("Microsoft Visual Studio")) else {
            continue;
        };
        for year in years.flatten() {
            let year_name = year.file_name().to_string_lossy().into_owned();
            let Ok(editions) = fs::read_dir(year.path()) else {
                continue;
            };
            for edition in editions.flatten() {
                let devenv = edition
                    .path()
                    .join("Common7")
                    .join("IDE")
                    .join("devenv.exe");
                if devenv.is_file() {
                    found.push((rank(&year_name), devenv));
                }
            }
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    found.into_iter().map(|(_, path)| path).collect()
}

pub(super) fn platform_probe_specs() -> Vec<ToolProbeSpec> {
    use ExternalToolKind::{DiffTool, Editor, MergeTool, Terminal};
    let mut specs = Vec::new();

    #[cfg(target_os = "windows")]
    {
        let local_app = env::var_os("LOCALAPPDATA").map(PathBuf::from);
        let program_files = env::var_os("ProgramFiles").map(PathBuf::from);
        let program_files_x86 = env::var_os("ProgramFiles(x86)").map(PathBuf::from);
        let all_pf: Vec<PathBuf> = program_files
            .iter()
            .chain(program_files_x86.iter())
            .cloned()
            .collect();

        let mut vscode_paths = Vec::new();
        let mut vscodium_paths = Vec::new();
        let mut cursor_paths = Vec::new();
        let mut windsurf_paths = Vec::new();
        let mut sublime_paths = Vec::new();
        let mut notepadpp_paths = Vec::new();
        let mut winmerge_paths = Vec::new();
        let mut bcompare_paths = Vec::new();
        let mut kdiff3_paths = Vec::new();
        let mut meld_paths = Vec::new();
        let mut p4merge_paths = Vec::new();
        let mut wt_paths = Vec::new();
        let mut git_bash_paths = Vec::new();

        if let Some(local) = &local_app {
            let programs = local.join("Programs");
            vscode_paths.push(programs.join("Microsoft VS Code").join("Code.exe"));
            vscodium_paths.push(programs.join("VSCodium").join("VSCodium.exe"));
            cursor_paths.push(programs.join("cursor").join("Cursor.exe"));
            windsurf_paths.push(programs.join("Windsurf").join("Windsurf.exe"));
            winmerge_paths.push(programs.join("WinMerge").join("WinMergeU.exe"));
            wt_paths.push(local.join("Microsoft").join("WindowsApps").join("wt.exe"));
        }
        if let Some(pf) = &program_files {
            vscode_paths.push(pf.join("Microsoft VS Code").join("Code.exe"));
            vscodium_paths.push(pf.join("VSCodium").join("VSCodium.exe"));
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
        for pf in &all_pf {
            notepadpp_paths.push(pf.join("Notepad++").join("notepad++.exe"));
        }

        // Editors
        specs.push(
            ToolProbeSpec::new(Editor, "vscode", "Visual Studio Code", &["Code.exe"], vscode_paths.clone(), VSCODE_EDITOR_ARGS)
                .shims(VSCODE_SHIMS),
        );
        specs.push(
            ToolProbeSpec::new(Editor, "vscodium", "VSCodium", &["VSCodium.exe"], vscodium_paths.clone(), VSCODE_EDITOR_ARGS)
                .shims(VSCODIUM_SHIMS),
        );
        specs.push(
            ToolProbeSpec::new(Editor, "cursor", "Cursor", &["Cursor.exe"], cursor_paths, VSCODE_EDITOR_ARGS)
                .shims(&[("cursor.cmd", "Cursor.exe")]),
        );
        specs.push(
            ToolProbeSpec::new(Editor, "windsurf", "Windsurf", &["Windsurf.exe"], windsurf_paths, VSCODE_EDITOR_ARGS)
                .shims(&[("windsurf.cmd", "Windsurf.exe")]),
        );
        specs.push(ToolProbeSpec::new(Editor, "zed", "Zed", &["zed.exe"], Vec::new(), SIMPLE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(
            Editor,
            "sublime",
            "Sublime Text",
            &["sublime_text.exe", "subl.exe"],
            sublime_paths,
            SIMPLE_EDITOR_ARGS,
        ));
        // Visual Studio：无文件时打开仓库目录，有文件时 `/Edit <file>`（不支持行号）。
        specs.push(ToolProbeSpec::new(
            Editor,
            "visual-studio",
            "Visual Studio",
            &["devenv.exe"],
            visual_studio_paths(&all_pf),
            &["/Edit", "{file}"],
        ));
        specs.push(ToolProbeSpec::new(
            Editor,
            "notepadpp",
            "Notepad++",
            &["notepad++.exe"],
            notepadpp_paths,
            // 无文件打开仓库时裁剪为 `-openFoldersAsWorkspace {repo}`：以「文件夹工作区」打开，
            // 而非一次打开目录下全部文件；该开关对文件参数无影响。
            &["-openFoldersAsWorkspace", "-n{line}", "-c{col}", "{file}"],
        ));
        specs.push(ToolProbeSpec::new(
            Editor,
            "emacsclient",
            "Emacs (emacsclient)",
            &["emacsclientw.exe", "emacsclient.exe"],
            Vec::new(),
            EMACSCLIENT_ARGS,
        ));
        specs.push(
            ToolProbeSpec::new(Editor, "emacs", "Emacs", &["runemacs.exe", "emacs.exe"], Vec::new(), EMACS_ARGS)
                .unless("emacsclient"),
        );

        // Terminals：{dir} 为所选目录（文件 → 所在目录，缺省 → 仓库根）。
        specs.push(ToolProbeSpec::new(
            Terminal,
            "windows-terminal",
            "Windows Terminal",
            &["wt.exe"],
            wt_paths,
            &["-d", "{dir}"],
        ));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "pwsh",
            "PowerShell 7",
            &["pwsh.exe"],
            Vec::new(),
            &["-NoExit", "-WorkingDirectory", "{dir}"],
        ));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "git-bash",
            "Git Bash",
            &["git-bash.exe"],
            git_bash_paths,
            &["--cd={dir}"],
        ));

        // Diff tools
        specs.push(
            ToolProbeSpec::new(DiffTool, "vscode-diff", "Visual Studio Code", &["Code.exe"], vscode_paths.clone(), VSCODE_DIFF_ARGS)
                .shims(VSCODE_SHIMS),
        );
        specs.push(
            ToolProbeSpec::new(DiffTool, "vscodium-diff", "VSCodium", &["VSCodium.exe"], vscodium_paths.clone(), VSCODE_DIFF_ARGS)
                .shims(VSCODIUM_SHIMS),
        );
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "bcompare",
            "Beyond Compare",
            &["BCompare.exe"],
            bcompare_paths.clone(),
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "winmerge",
            "WinMerge",
            &["WinMergeU.exe"],
            winmerge_paths.clone(),
            &["/u", "{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "meld",
            "Meld",
            &["Meld.exe"],
            meld_paths.clone(),
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "kdiff3",
            "KDiff3",
            &["kdiff3.exe"],
            kdiff3_paths.clone(),
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "p4merge",
            "P4Merge",
            &["p4merge.exe"],
            p4merge_paths.clone(),
            &["{local}", "{remote}"],
        ));

        // Merge tools
        specs.push(
            ToolProbeSpec::new(MergeTool, "vscode-merge", "Visual Studio Code", &["Code.exe"], vscode_paths, VSCODE_MERGE_ARGS)
                .shims(VSCODE_SHIMS),
        );
        specs.push(
            ToolProbeSpec::new(MergeTool, "vscodium-merge", "VSCodium", &["VSCodium.exe"], vscodium_paths, VSCODE_MERGE_ARGS)
                .shims(VSCODIUM_SHIMS),
        );
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "bcompare-merge",
            "Beyond Compare",
            &["BCompare.exe"],
            bcompare_paths,
            &["{local}", "{remote}", "{base}", "{merged}"],
        ));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "winmerge-merge",
            "WinMerge",
            &["WinMergeU.exe"],
            winmerge_paths,
            &["/u", "{local}", "{base}", "{remote}", "/o", "{merged}"],
        ));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "meld-merge",
            "Meld",
            &["Meld.exe"],
            meld_paths,
            &["{local}", "{base}", "{remote}", "--output", "{merged}"],
        ));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "kdiff3-merge",
            "KDiff3",
            &["kdiff3.exe"],
            kdiff3_paths,
            &["{base}", "{local}", "{remote}", "-o", "{merged}"],
        ));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "p4merge-merge",
            "P4Merge",
            &["p4merge.exe"],
            p4merge_paths,
            &["{base}", "{local}", "{remote}", "{merged}"],
        ));
    }

    #[cfg(target_os = "macos")]
    {
        let vscode = vec![
            PathBuf::from("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
            PathBuf::from("/usr/local/bin/code"),
        ];
        let vscodium = vec![
            PathBuf::from("/Applications/VSCodium.app/Contents/Resources/app/bin/codium"),
            PathBuf::from("/usr/local/bin/codium"),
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
        let emacsclient = vec![PathBuf::from("/Applications/Emacs.app/Contents/MacOS/bin/emacsclient")];
        let emacs = vec![PathBuf::from("/Applications/Emacs.app/Contents/MacOS/Emacs")];
        let bcompare = vec![
            PathBuf::from("/Applications/Beyond Compare.app/Contents/MacOS/bcomp"),
            PathBuf::from("/usr/local/bin/bcomp"),
        ];
        let ksdiff = vec![PathBuf::from("/usr/local/bin/ksdiff")];
        let p4merge = vec![PathBuf::from("/Applications/p4merge.app/Contents/MacOS/p4merge")];

        specs.push(ToolProbeSpec::new(Editor, "vscode", "Visual Studio Code", &["code"], vscode.clone(), VSCODE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(Editor, "vscodium", "VSCodium", &["codium"], vscodium.clone(), VSCODE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(Editor, "cursor", "Cursor", &["cursor"], cursor, VSCODE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(Editor, "zed", "Zed", &["zed"], zed, SIMPLE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(Editor, "sublime", "Sublime Text", &["subl"], sublime, SIMPLE_EDITOR_ARGS));
        specs.push(
            ToolProbeSpec::new(
                Editor,
                "xcode",
                "Xcode",
                &[],
                vec![PathBuf::from("/usr/bin/xed")],
                &["--line", "{line}", "{file}"],
            )
            .requires(vec![PathBuf::from("/Applications/Xcode.app")]),
        );
        specs.push(ToolProbeSpec::new(
            Editor,
            "emacsclient",
            "Emacs (emacsclient)",
            &["emacsclient"],
            emacsclient,
            EMACSCLIENT_ARGS,
        ));
        specs.push(ToolProbeSpec::new(Editor, "emacs", "Emacs", &["emacs"], emacs, EMACS_ARGS).unless("emacsclient"));

        // iTerm2：经 `open -a iTerm` 启动，避免直接执行 .app 内部二进制。
        specs.push(
            ToolProbeSpec::new(
                Terminal,
                "iterm2",
                "iTerm2",
                &[],
                vec![PathBuf::from("/usr/bin/open")],
                &["-a", "iTerm", "{dir}"],
            )
            .requires(vec![PathBuf::from("/Applications/iTerm.app")]),
        );
        specs.push(ToolProbeSpec::new(
            Terminal,
            "ghostty",
            "Ghostty",
            &["ghostty"],
            vec![PathBuf::from("/Applications/Ghostty.app/Contents/MacOS/ghostty")],
            &["--working-directory={dir}"],
        ));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "wezterm",
            "WezTerm",
            &["wezterm"],
            vec![PathBuf::from("/Applications/WezTerm.app/Contents/MacOS/wezterm")],
            &["start", "--cwd", "{dir}"],
        ));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "macos-terminal",
            "Terminal",
            &["open"],
            vec![PathBuf::from("/usr/bin/open")],
            &["-a", "Terminal", "{dir}"],
        ));
        specs.push(ToolProbeSpec::new(DiffTool, "vscode-diff", "Visual Studio Code", &["code"], vscode.clone(), VSCODE_DIFF_ARGS));
        specs.push(ToolProbeSpec::new(DiffTool, "vscodium-diff", "VSCodium", &["codium"], vscodium.clone(), VSCODE_DIFF_ARGS));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "bcompare",
            "Beyond Compare",
            &["bcomp"],
            bcompare.clone(),
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "kaleidoscope",
            "Kaleidoscope",
            &["ksdiff"],
            ksdiff,
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "p4merge",
            "P4Merge",
            &["p4merge"],
            p4merge.clone(),
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(MergeTool, "vscode-merge", "Visual Studio Code", &["code"], vscode, VSCODE_MERGE_ARGS));
        specs.push(ToolProbeSpec::new(MergeTool, "vscodium-merge", "VSCodium", &["codium"], vscodium, VSCODE_MERGE_ARGS));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "bcompare-merge",
            "Beyond Compare",
            &["bcomp"],
            bcompare,
            &["{local}", "{remote}", "{base}", "{merged}"],
        ));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "p4merge-merge",
            "P4Merge",
            &["p4merge"],
            p4merge,
            &["{base}", "{local}", "{remote}", "{merged}"],
        ));
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let code = vec![PathBuf::from("/usr/bin/code")];
        let codium = vec![PathBuf::from("/usr/bin/codium")];
        specs.push(ToolProbeSpec::new(Editor, "vscode", "Visual Studio Code", &["code"], code.clone(), VSCODE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(Editor, "vscodium", "VSCodium", &["codium"], codium.clone(), VSCODE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(Editor, "cursor", "Cursor", &["cursor"], Vec::new(), VSCODE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(Editor, "zed", "Zed", &["zed", "zeditor"], Vec::new(), SIMPLE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(Editor, "sublime", "Sublime Text", &["subl"], Vec::new(), SIMPLE_EDITOR_ARGS));
        specs.push(ToolProbeSpec::new(
            Editor,
            "emacsclient",
            "Emacs (emacsclient)",
            &["emacsclient"],
            Vec::new(),
            EMACSCLIENT_ARGS,
        ));
        specs.push(ToolProbeSpec::new(Editor, "emacs", "Emacs", &["emacs"], Vec::new(), EMACS_ARGS).unless("emacsclient"));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "kitty",
            "Kitty",
            &["kitty"],
            Vec::new(),
            &["--directory", "{dir}"],
        ));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "alacritty",
            "Alacritty",
            &["alacritty"],
            Vec::new(),
            &["--working-directory", "{dir}"],
        ));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "wezterm",
            "WezTerm",
            &["wezterm"],
            Vec::new(),
            &["start", "--cwd", "{dir}"],
        ));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "gnome-terminal",
            "GNOME Terminal",
            &["gnome-terminal"],
            Vec::new(),
            &["--working-directory={dir}"],
        ));
        specs.push(ToolProbeSpec::new(
            Terminal,
            "konsole",
            "Konsole",
            &["konsole"],
            Vec::new(),
            &["--workdir", "{dir}"],
        ));
        specs.push(ToolProbeSpec::new(DiffTool, "vscode-diff", "Visual Studio Code", &["code"], code.clone(), VSCODE_DIFF_ARGS));
        specs.push(ToolProbeSpec::new(DiffTool, "vscodium-diff", "VSCodium", &["codium"], codium.clone(), VSCODE_DIFF_ARGS));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "meld",
            "Meld",
            &["meld"],
            Vec::new(),
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "kdiff3",
            "KDiff3",
            &["kdiff3"],
            Vec::new(),
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(
            DiffTool,
            "bcompare",
            "Beyond Compare",
            &["bcompare"],
            Vec::new(),
            &["{local}", "{remote}"],
        ));
        specs.push(ToolProbeSpec::new(MergeTool, "vscode-merge", "Visual Studio Code", &["code"], code, VSCODE_MERGE_ARGS));
        specs.push(ToolProbeSpec::new(MergeTool, "vscodium-merge", "VSCodium", &["codium"], codium, VSCODE_MERGE_ARGS));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "meld-merge",
            "Meld",
            &["meld"],
            Vec::new(),
            &["{local}", "{base}", "{remote}", "--output", "{merged}"],
        ));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "kdiff3-merge",
            "KDiff3",
            &["kdiff3"],
            Vec::new(),
            &["{base}", "{local}", "{remote}", "-o", "{merged}"],
        ));
        specs.push(ToolProbeSpec::new(
            MergeTool,
            "bcompare-merge",
            "Beyond Compare",
            &["bcompare"],
            Vec::new(),
            &["{local}", "{remote}", "{base}", "{merged}"],
        ));
    }

    specs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_drop_neovim_and_terminals_use_dir_placeholder() {
        let specs = platform_probe_specs();
        assert!(specs.iter().all(|spec| spec.preset_id != "nvim"));
        for spec in specs.iter().filter(|spec| spec.kind == ExternalToolKind::Terminal) {
            assert!(
                spec.default_args.iter().any(|arg| arg.contains("{dir}")),
                "{} 应以 {{dir}} 作为启动目录",
                spec.preset_id
            );
            assert!(
                spec.default_args.iter().all(|arg| !arg.contains("{repo}")),
                "{} 不应再使用 {{repo}}",
                spec.preset_id
            );
        }
        if cfg!(target_os = "macos") {
            let iterm = specs.iter().find(|spec| spec.preset_id == "iterm2").unwrap();
            assert_eq!(iterm.known_paths, vec![PathBuf::from("/usr/bin/open")]);
            assert_eq!(iterm.default_args, &["-a", "iTerm", "{dir}"]);
        }
        assert!(specs.iter().any(|spec| spec.preset_id == "vscodium"));
        assert!(specs.iter().any(|spec| spec.preset_id == "emacsclient"));
        if cfg!(windows) {
            assert!(specs.iter().any(|spec| spec.preset_id == "visual-studio"));
            assert!(specs.iter().any(|spec| spec.preset_id == "notepadpp"));
        }
    }

    #[test]
    fn retired_and_jetbrains_presets_keep_friendly_names() {
        assert_eq!(preset_display_name("nvim").as_deref(), Some("Neovim"));
        assert_eq!(preset_display_name("idea").as_deref(), Some("IntelliJ IDEA"));
        assert_eq!(
            preset_display_name("jetbrains-webstorm-diff").as_deref(),
            Some("WebStorm")
        );
        assert_eq!(preset_display_name("vscode").as_deref(), Some("Visual Studio Code"));
        assert!(preset_display_name("unknown-tool").is_none());
    }

    #[test]
    fn shim_candidates_walk_up_from_bin_without_running_scripts() {
        let dir = crate::test_support::TempDir::new("ext-shim");
        let install = dir.path().join("Microsoft VS Code");
        let bin = install.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("code.cmd"), "@echo off\r\necho executed > marker.txt\r\n").unwrap();
        let candidates = shim_candidates(&bin, &[("code.cmd", "Code.exe")]);
        assert_eq!(candidates.first(), Some(&install.join("Code.exe")));
        assert!(candidates.len() <= 4);
        assert!(shim_candidates(&bin, &[("cursor.cmd", "Cursor.exe")]).is_empty());
        assert!(!bin.join("marker.txt").exists());
    }
}
