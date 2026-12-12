//! R9：本机外部工具只读探测、配置校验与零 shell 参数数组启动。
//!
//! 安全边界：
//! - 严格限定本地仓库（`validate_input_path` + `repo_root` + `resolve_inside`），绝不接受 `ssh://` 或越界相对路径；
//! - 严禁通过任何 shell 包装执行，Windows 下拒绝 `.bat`/`.cmd` 等脚本扩展名避免 `cmd.exe` 隐式展开；
//! - 参数模板只允许 9 个白名单占位符（`{repo}`, `{dir}`, `{file}`, `{line}`, `{col}`, `{local}`, `{remote}`, `{base}`, `{merged}`）逐元素展开；
//! - R11 多工具：`tools + defaults + repoDefaults`，旧单槽位配置经 [`migrate_legacy_config`] 迁移；
//! - R12 JetBrains 全家桶由 `jetbrains` 子模块只读探测（Toolbox 脚本只解析文本、从不执行）；
//! - 启动后在后台线程 `wait()` 回收子进程，避免 Unix 僵尸进程；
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

mod jetbrains;
mod presets;

use presets::{platform_probe_specs, ToolProbeSpec};

pub const ALLOWED_PLACEHOLDERS: &[&str] = &[
    "{repo}", "{dir}", "{file}", "{line}", "{col}", "{col0}", "{local}", "{remote}", "{base}", "{merged}",
];

/// 携带文件定位信息的参数（仅打开仓库时连同前置开关一起裁掉）。
fn is_file_locator_arg(arg: &str) -> bool {
    ["{file}", "{line}", "{col}", "{col0}"]
        .iter()
        .any(|token| arg.contains(token))
}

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

/// 只读探测本机常见外部工具（编辑器、终端、Diff、Merge）与 JetBrains 全家桶，不触发网络、shell 或任何程序。
pub fn detect_external_tools() -> Vec<DetectedExternalTool> {
    let path_dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|value| env::split_paths(&value).collect())
        .unwrap_or_default();
    let mut found = detect_from_specs(platform_probe_specs(), &path_dirs);
    found.extend(jetbrains::detect_jetbrains_tools());
    found
}

fn detect_from_specs(specs: Vec<ToolProbeSpec>, path_dirs: &[PathBuf]) -> Vec<DetectedExternalTool> {
    let mut found = Vec::new();
    // ExternalToolKind 未实现 Hash，以类别序号作键。
    let mut seen: HashSet<(u8, &'static str)> = HashSet::new();
    for spec in specs {
        if seen.contains(&(spec.kind as u8, spec.preset_id)) {
            continue;
        }
        if spec
            .unless_preset
            .is_some_and(|other| seen.contains(&(spec.kind as u8, other)))
        {
            continue;
        }
        if !spec.requires_any.is_empty() && !spec.requires_any.iter().any(|path| path.exists()) {
            continue;
        }
        if let Some(executable) = probe_spec(&spec, path_dirs) {
            seen.insert((spec.kind as u8, spec.preset_id));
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

/// 依次尝试已知路径 → PATH 下的可执行名 → PATH 下脚本垫片推导出的真实可执行；
/// 任一候选 canonicalize 失败时继续尝试后续候选。
fn probe_spec(spec: &ToolProbeSpec, path_dirs: &[PathBuf]) -> Option<PathBuf> {
    let accept = |candidate: &Path| {
        if is_safe_tool_executable(candidate) {
            dunce::canonicalize(candidate)
                .ok()
                .filter(|canonical| is_safe_tool_executable(canonical))
        } else {
            None
        }
    };
    if let Some(found) = spec.known_paths.iter().find_map(|path| accept(path)) {
        return Some(found);
    }
    for dir in path_dirs {
        if let Some(found) = spec.path_names.iter().find_map(|name| accept(&dir.join(name))) {
            return Some(found);
        }
    }
    if spec.script_shims.is_empty() {
        return None;
    }
    path_dirs.iter().find_map(|dir| {
        presets::shim_candidates(dir, spec.script_shims)
            .iter()
            .find_map(|candidate| accept(candidate))
    })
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

const LEGACY_TOOL_IDS: [(ExternalToolKind, &str); 4] = [
    (ExternalToolKind::Editor, "legacy-editor"),
    (ExternalToolKind::Terminal, "legacy-terminal"),
    (ExternalToolKind::DiffTool, "legacy-diff-tool"),
    (ExternalToolKind::MergeTool, "legacy-merge-tool"),
];

fn kind_label(kind: ExternalToolKind) -> &'static str {
    match kind {
        ExternalToolKind::Editor => "外部编辑器",
        ExternalToolKind::Terminal => "外部终端",
        ExternalToolKind::DiffTool => "外部对比工具",
        ExternalToolKind::MergeTool => "外部合并工具",
    }
}

fn default_slot(defaults: &ExternalToolDefaults, kind: ExternalToolKind) -> Option<&str> {
    match kind {
        ExternalToolKind::Editor => defaults.editor.as_deref(),
        ExternalToolKind::Terminal => defaults.terminal.as_deref(),
        ExternalToolKind::DiffTool => defaults.diff_tool.as_deref(),
        ExternalToolKind::MergeTool => defaults.merge_tool.as_deref(),
    }
    .map(str::trim)
    .filter(|id| !id.is_empty())
}

fn default_slot_mut(defaults: &mut ExternalToolDefaults, kind: ExternalToolKind) -> &mut Option<String> {
    match kind {
        ExternalToolKind::Editor => &mut defaults.editor,
        ExternalToolKind::Terminal => &mut defaults.terminal,
        ExternalToolKind::DiffTool => &mut defaults.diff_tool,
        ExternalToolKind::MergeTool => &mut defaults.merge_tool,
    }
}

fn legacy_tool_name(entry: &ExternalToolEntry, kind: ExternalToolKind) -> String {
    let from_preset = entry
        .preset_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .and_then(presets::preset_display_name);
    let from_exe = || {
        Path::new(entry.executable.trim())
            .file_stem()
            .and_then(|stem| stem.to_str())
            .map(str::to_string)
            .filter(|stem| !stem.is_empty())
    };
    from_preset
        .or_else(from_exe)
        .unwrap_or_else(|| kind_label(kind).to_string())
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_TOOL_NAME_LEN / 4)
        .collect()
}

/// R11：旧单槽位配置迁移为 `tools + defaults`（加载、保存与启动时调用，幂等）。
///
/// - `tools` 为空且旧槽位有可执行文件时，每个槽位迁移为一个工具（`legacy-<类别>`）并设为该类别全局默认；
/// - 返回值的旧槽位一律清空，保存时即写入新结构。
pub fn migrate_legacy_config(mut config: ExternalToolsConfig) -> ExternalToolsConfig {
    let legacy = [
        (ExternalToolKind::Editor, std::mem::take(&mut config.editor)),
        (ExternalToolKind::Terminal, std::mem::take(&mut config.terminal)),
        (ExternalToolKind::DiffTool, std::mem::take(&mut config.diff_tool)),
        (ExternalToolKind::MergeTool, std::mem::take(&mut config.merge_tool)),
    ];
    if !config.tools.is_empty() {
        upgrade_jetbrains_column_args(&mut config);
        return config;
    }
    for (kind, entry) in legacy {
        if entry.executable.trim().is_empty() {
            continue;
        }
        let id = LEGACY_TOOL_IDS
            .iter()
            .find(|(candidate, _)| *candidate == kind)
            .map(|(_, id)| (*id).to_string())
            .unwrap_or_default();
        let name = legacy_tool_name(&entry, kind);
        config.tools.push(ConfiguredExternalTool {
            id: id.clone(),
            kind,
            preset_id: entry.preset_id,
            name,
            executable: entry.executable,
            args: entry.args,
            version: None,
        });
        *default_slot_mut(&mut config.defaults, kind) = Some(id);
    }
    upgrade_jetbrains_column_args(&mut config);
    config
}

/// JetBrains `--column` 从 0 起算：仍是旧默认参数（`--column {col}`）的 JetBrains 编辑器升级为
/// `--column {col0}`；用户改过的参数保持原样。
fn upgrade_jetbrains_column_args(config: &mut ExternalToolsConfig) {
    for tool in &mut config.tools {
        let is_jetbrains = tool
            .preset_id
            .as_deref()
            .is_some_and(|id| id.starts_with("jetbrains-"));
        if tool.kind == ExternalToolKind::Editor
            && is_jetbrains
            && tool.args.iter().map(String::as_str).eq(jetbrains::LEGACY_EDITOR_ARGS.iter().copied())
        {
            tool.args = jetbrains::EDITOR_ARGS.iter().map(|arg| (*arg).to_string()).collect();
        }
    }
}

/// R11：解析本次启动使用的工具：`toolId` → 仓库默认 → 全局默认 → 该类别首个工具。
///
/// 显式 `toolId` 不存在或类别不符时直接报错（不静默换用其他工具）；
/// 默认项悬空或类别不符时回落到下一级。
fn resolve_launch_tool<'a>(
    config: &'a ExternalToolsConfig,
    kind: ExternalToolKind,
    tool_id: Option<&str>,
    repo_keys: &[String],
) -> Result<&'a ConfiguredExternalTool, AppError> {
    let find = |id: &str| {
        config
            .tools
            .iter()
            .find(|tool| tool.id == id && tool.kind == kind)
    };
    if let Some(id) = tool_id.map(str::trim).filter(|id| !id.is_empty()) {
        return find(id).ok_or_else(|| {
            AppError::new(
                "external_tool_unconfigured",
                format!(
                    "所选{}已不存在，请在「设置 → 外部工具」中重新选择。",
                    kind_label(kind)
                ),
            )
        });
    }
    let repo_default = repo_keys
        .iter()
        .filter_map(|key| config.repo_defaults.get(key))
        .filter_map(|defaults| default_slot(defaults, kind))
        .find_map(find);
    let chosen = repo_default
        .or_else(|| default_slot(&config.defaults, kind).and_then(find))
        .or_else(|| config.tools.iter().find(|tool| tool.kind == kind));
    chosen.ok_or_else(|| {
        AppError::new(
            "external_tool_unconfigured",
            format!(
                "尚未配置{}，请在「设置 → 外部工具」中添加。",
                kind_label(kind)
            ),
        )
    })
}

/// 校验并规范化外部工具配置（保存至 `state.json` 前调用）。
///
/// 旧单槽位输入先迁移为 `tools + defaults`，返回值的旧槽位为空（写入新结构）。
pub fn validate_external_tools_config(
    config: ExternalToolsConfig,
) -> Result<ExternalToolsConfig, AppError> {
    let config = migrate_legacy_config(config);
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
    // 默认项必须指向已配置且类别一致的工具；空字符串视为未指定。
    let check_defaults = |defaults: ExternalToolDefaults| -> Result<ExternalToolDefaults, AppError> {
        let defaults = normalize_defaults(defaults);
        let ok = [
            (ExternalToolKind::Editor, &defaults.editor),
            (ExternalToolKind::Terminal, &defaults.terminal),
            (ExternalToolKind::DiffTool, &defaults.diff_tool),
            (ExternalToolKind::MergeTool, &defaults.merge_tool),
        ]
        .into_iter()
        .all(|(kind, id)| {
            id.as_ref()
                .is_none_or(|id| tools.iter().any(|tool| &tool.id == id && tool.kind == kind))
        });
        if ok {
            Ok(defaults)
        } else {
            Err(invalid_config())
        }
    };
    let defaults = check_defaults(config.defaults)?;
    let mut repo_defaults = std::collections::BTreeMap::new();
    for (repo, entry) in config.repo_defaults {
        if repo.is_empty() || repo.len() > MAX_PATH_LEN || repo.chars().any(char::is_control) {
            return Err(invalid_config());
        }
        let entry = check_defaults(entry)?;
        if entry != ExternalToolDefaults::default() {
            repo_defaults.insert(repo, entry);
        }
    }
    Ok(ExternalToolsConfig {
        tools,
        defaults,
        repo_defaults,
        ..ExternalToolsConfig::default()
    })
}

fn normalize_defaults(defaults: ExternalToolDefaults) -> ExternalToolDefaults {
    let clean = |value: Option<String>| {
        value
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
    };
    ExternalToolDefaults {
        editor: clean(defaults.editor),
        terminal: clean(defaults.terminal),
        diff_tool: clean(defaults.diff_tool),
        merge_tool: clean(defaults.merge_tool),
    }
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
    if cfg!(target_os = "linux") {
        return Ok(preserve_snap_current(&path, canonical));
    }
    Ok(canonical)
}

/// snap 启动器保留 `/snap/<name>/current/...`：规范化后的路径含 revision，
/// snap 刷新、旧 revision 被清理后会失效。仅在规范化结果仍位于同一 snap 下、
/// 且原路径不含 `..` 时保留原路径，其余情况返回规范化路径。
fn preserve_snap_current(path: &Path, canonical: PathBuf) -> PathBuf {
    use std::path::Component;
    let components: Vec<Component> = path.components().collect();
    match components.as_slice() {
        [Component::RootDir, Component::Normal(snap), Component::Normal(name), Component::Normal(current), rest @ ..]
            if *snap == "snap"
                && *current == "current"
                && !rest.is_empty()
                && rest.iter().all(|part| matches!(part, Component::Normal(_)))
                && canonical.starts_with(Path::new("/snap").join(name)) =>
        {
            path.to_path_buf()
        }
        _ => canonical,
    }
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
                        "不允许的参数占位符 {token}；仅支持 {{repo}}、{{dir}}、{{file}}、{{line}}、{{col}}、{{local}}、{{remote}}、{{base}}、{{merged}}。"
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
    /// 启动目录：文件 → 所在目录，目录 → 自身，缺省 → 仓库根。
    dir: String,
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
            ExternalToolKind::Terminal => vec!["{dir}".to_string()],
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
        && default_template.iter().any(|arg| is_file_locator_arg(arg))
    {
        let mut filtered = Vec::new();
        let mut idx = 0;
        while idx < default_template.len() {
            let arg = &default_template[idx];
            if is_file_locator_arg(arg) {
                // 若前一项是专门配合文件定位的开关（如 --goto / -g / --line / --column / /Edit），一并移除。
                if filtered.last().is_some_and(|prev: &String| {
                    matches!(
                        prev.as_str(),
                        "--goto" | "-g" | "--line" | "--column" | "/Edit"
                    )
                }) {
                    filtered.pop();
                }
                idx += 1;
                continue;
            }
            filtered.push(arg.clone());
            idx += 1;
        }
        // 裁剪后不再携带任何占位符（如 `emacsclient -n`）时补上仓库路径，保证仍能打开仓库。
        if !filtered.iter().any(|arg| arg.contains('{')) {
            filtered.push("{repo}".to_string());
        }
        filtered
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
    // `{col0}`：从 0 起算的列号（JetBrains `--column`），由 1 起算的 `{col}` 换算。
    let col0 = values
        .col
        .as_deref()
        .and_then(|col| col.parse::<u32>().ok())
        .map_or(0, |col| col.saturating_sub(1))
        .to_string();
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
            "{dir}" => values.dir.as_str(),
            "{file}" => values.file.as_deref().ok_or_else(|| {
                AppError::new(
                    "external_tool_missing_context",
                    "当前操作缺少文件路径上下文，无法展开 {file} 占位符。",
                )
            })?,
            "{line}" => values.line.as_deref().unwrap_or("1"),
            "{col}" => values.col.as_deref().unwrap_or("1"),
            "{col0}" => col0.as_str(),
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
    let (existing, exact) = resolve_existing_inside(root, relative)?;
    if exact {
        Ok((existing, true))
    } else {
        Ok((root.join(safe_relative(relative)?), false))
    }
}

/// R14：`{dir}` 启动目录。文件 → 所在目录，目录 → 自身，路径已不存在 → 最近的已存在上级，
/// 缺省 → 仓库根；结果始终位于仓库内部。
fn launch_dir(root: &Path, relative: Option<&str>) -> Result<PathBuf, AppError> {
    let Some(relative) = relative else {
        return Ok(root.to_path_buf());
    };
    let (existing, _) = resolve_existing_inside(root, relative)?;
    if existing.is_dir() {
        return Ok(existing);
    }
    match existing.parent() {
        Some(parent) if parent.starts_with(root) => Ok(parent.to_path_buf()),
        _ => Ok(root.to_path_buf()),
    }
}

/// 返回仓库内最近的已存在路径（规范化）与是否精确命中；拒绝悬空符号链接与越界路径。
fn resolve_existing_inside(root: &Path, relative: &str) -> Result<(PathBuf, bool), AppError> {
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
    Ok((resolved, exact))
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

/// 在后台线程等待子进程退出并回收，避免 Unix 僵尸进程；不影响工具本身的生命周期。
fn reap_in_background(mut child: std::process::Child) {
    let _ = std::thread::Builder::new()
        .name("twiglane-ext-reaper".into())
        .spawn(move || {
            let _ = child.wait();
        });
}

/// 在本地仓库以纯参数数组安全启动外部工具。
pub async fn open_external_tool(
    backend: &Backend,
    temps: &ExternalDiffTemps,
    request: ExternalToolLaunchRequest,
) -> Result<ExternalToolLaunchResult, AppError> {
    let root = local_repo_root(&request.repo_path)?;
    let config = migrate_legacy_config(backend.store.snapshot().external_tools);
    let repo_keys = [repo_key(&root), request.repo_path.trim().to_string()];
    let tool = resolve_launch_tool(&config, request.kind, request.tool_id.as_deref(), &repo_keys)?;
    if tool.executable.trim().is_empty() {
        return Err(AppError::new(
            "external_tool_unconfigured",
            "尚未配置该外部工具，请在「设置 → 外部工具」中选择可执行文件。",
        ));
    }
    let executable = validate_executable_path(&tool.executable)?;
    let template = tool.args.clone();

    let relative = request
        .relative_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let mut values = PlaceholderValues {
        repo: root.display().to_string(),
        dir: launch_dir(&root, relative)?.display().to_string(),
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

    let expanded_args = expand_args(request.kind, &template, &values)?;
    // 终端在所选目录启动；其余工具仍以仓库根为工作目录。
    let working_dir = if request.kind == ExternalToolKind::Terminal {
        PathBuf::from(&values.dir)
    } else {
        root.clone()
    };
    let child = Command::new(&executable)
        .args(&expanded_args)
        .current_dir(&working_dir)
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
    reap_in_background(child);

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
    fn snap_current_paths_survive_revision_refresh() {
        let raw = Path::new("/snap/phpstorm/current/bin/phpstorm.sh");
        let resolved = PathBuf::from("/snap/phpstorm/412/bin/phpstorm.sh");
        assert_eq!(preserve_snap_current(raw, resolved.clone()), raw.to_path_buf());
        // 规范化结果离开同一 snap、带 `..`、或非 current 路径时一律用规范化路径
        let escaped = PathBuf::from("/usr/bin/evil");
        assert_eq!(preserve_snap_current(raw, escaped.clone()), escaped);
        let dotted = Path::new("/snap/phpstorm/current/../412/bin/phpstorm.sh");
        assert_eq!(preserve_snap_current(dotted, resolved.clone()), resolved);
        let pinned = Path::new("/snap/phpstorm/412/bin/phpstorm.sh");
        assert_eq!(preserve_snap_current(pinned, resolved.clone()), resolved);
        let other = Path::new("/opt/phpstorm/current/bin/phpstorm.sh");
        assert_eq!(preserve_snap_current(other, resolved.clone()), resolved);
        let prefix = Path::new("/snap/php/current/bin/phpstorm.sh");
        assert_eq!(preserve_snap_current(prefix, resolved.clone()), resolved);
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
        // 旧单槽位输入保存为新结构
        assert_eq!(valid.editor, ExternalToolEntry::default());
        assert_eq!(valid.tools.len(), 1);
        assert_eq!(valid.tools[0].preset_id.as_deref(), Some("custom"));
        assert_eq!(valid.defaults.editor.as_deref(), Some("legacy-editor"));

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

    fn tool(id: &str, kind: ExternalToolKind, executable: &str, args: &[&str]) -> ConfiguredExternalTool {
        ConfiguredExternalTool {
            id: id.into(),
            kind,
            preset_id: None,
            name: id.into(),
            executable: executable.into(),
            args: args.iter().map(|arg| (*arg).to_string()).collect(),
            version: None,
        }
    }

    fn values(file: Option<&str>) -> PlaceholderValues {
        PlaceholderValues {
            repo: "/repo".into(),
            dir: "/repo/sub".into(),
            file: file.map(str::to_string),
            line: Some("7".into()),
            col: Some("3".into()),
            local: None,
            remote: None,
            base: None,
            merged: None,
        }
    }

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| (*arg).to_string()).collect()
    }

    #[test]
    fn jetbrains_editor_column_args_upgrade_only_when_untouched() {
        let jb = |id: &str, kind: ExternalToolKind, args: &[&str]| ConfiguredExternalTool {
            id: id.into(),
            kind,
            preset_id: Some(if kind == ExternalToolKind::DiffTool { "jetbrains-idea-diff" } else { "jetbrains-idea" }.into()),
            name: "IntelliJ IDEA".into(),
            executable: "/opt/idea/bin/idea".into(),
            args: strings(args),
            version: None,
        };
        let custom = ["{repo}", "--line", "{line}", "--column", "{col}", "{file}", "--wait"];
        let config = ExternalToolsConfig {
            tools: vec![
                jb("old", ExternalToolKind::Editor, jetbrains::LEGACY_EDITOR_ARGS),
                jb("custom", ExternalToolKind::Editor, &custom),
                jb("diff", ExternalToolKind::DiffTool, jetbrains::DIFF_ARGS),
            ],
            ..Default::default()
        };
        let migrated = migrate_legacy_config(config);
        assert_eq!(migrated.tools[0].args, strings(jetbrains::EDITOR_ARGS));
        assert_eq!(migrated.tools[1].args, strings(&custom));
        assert_eq!(migrated.tools[2].args, strings(jetbrains::DIFF_ARGS));
        // 幂等
        assert_eq!(migrate_legacy_config(migrated.clone()).tools, migrated.tools);
        // `{col0}` 由 1 起算的列号换算，缺省为 0；仅打开仓库时与 `--column` 一起裁掉。
        let args = strings(&["--column", "{col0}", "x{col0}"]);
        let mut first = values(Some("/repo/a.rs"));
        first.col = Some("1".into());
        assert_eq!(expand_args(ExternalToolKind::Editor, &args, &first).unwrap(), strings(&["--column", "0", "x0"]));
        first.col = None;
        assert_eq!(expand_args(ExternalToolKind::Editor, &args, &first).unwrap(), strings(&["--column", "0", "x0"]));
        assert_eq!(
            expand_args(ExternalToolKind::Editor, &strings(&["{repo}", "--column", "{col0}"]), &values(None)).unwrap(),
            strings(&["/repo"])
        );
    }

    #[test]
    fn legacy_slots_migrate_to_tools_and_defaults() {
        let legacy = ExternalToolsConfig {
            editor: ExternalToolEntry {
                preset_id: Some("vscode".into()),
                executable: "/opt/code/code".into(),
                args: strings(&["{repo}"]),
            },
            terminal: ExternalToolEntry {
                preset_id: Some("nvim".into()),
                executable: "/usr/bin/nvim".into(),
                args: Vec::new(),
            },
            diff_tool: ExternalToolEntry {
                preset_id: None,
                executable: "/usr/local/bin/my-diff".into(),
                args: strings(&["{local}", "{remote}"]),
            },
            // 只有参数、没有可执行文件的槽位视为未配置
            merge_tool: ExternalToolEntry {
                preset_id: None,
                executable: "  ".into(),
                args: strings(&["{merged}"]),
            },
            ..Default::default()
        };
        let migrated = migrate_legacy_config(legacy);
        assert_eq!(migrated.editor, ExternalToolEntry::default());
        assert_eq!(migrated.terminal, ExternalToolEntry::default());
        assert_eq!(migrated.diff_tool, ExternalToolEntry::default());
        assert_eq!(migrated.merge_tool, ExternalToolEntry::default());
        let summary: Vec<(&str, ExternalToolKind, &str, Option<&str>)> = migrated
            .tools
            .iter()
            .map(|tool| (tool.id.as_str(), tool.kind, tool.name.as_str(), tool.preset_id.as_deref()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("legacy-editor", ExternalToolKind::Editor, "Visual Studio Code", Some("vscode")),
                ("legacy-terminal", ExternalToolKind::Terminal, "Neovim", Some("nvim")),
                ("legacy-diff-tool", ExternalToolKind::DiffTool, "my-diff", None),
            ]
        );
        assert_eq!(migrated.tools[0].args, strings(&["{repo}"]));
        assert_eq!(migrated.defaults.editor.as_deref(), Some("legacy-editor"));
        assert_eq!(migrated.defaults.terminal.as_deref(), Some("legacy-terminal"));
        assert_eq!(migrated.defaults.diff_tool.as_deref(), Some("legacy-diff-tool"));
        assert_eq!(migrated.defaults.merge_tool, None);
        // 幂等
        assert_eq!(migrate_legacy_config(migrated.clone()), migrated);

        // 已有新结构时旧槽位只被清空，不再迁移
        let mixed = migrate_legacy_config(ExternalToolsConfig {
            editor: ExternalToolEntry {
                preset_id: None,
                executable: "/old/editor".into(),
                args: Vec::new(),
            },
            tools: vec![tool("zed", ExternalToolKind::Editor, "/usr/bin/zed", &[])],
            ..Default::default()
        });
        assert_eq!(mixed.tools.len(), 1);
        assert_eq!(mixed.tools[0].id, "zed");
        assert_eq!(mixed.editor, ExternalToolEntry::default());
        assert_eq!(mixed.defaults, ExternalToolDefaults::default());
    }

    #[test]
    fn validation_saves_new_structure_and_checks_default_kinds() {
        let node = find_node_executable().display().to_string();
        let saved = validate_external_tools_config(ExternalToolsConfig {
            tools: vec![
                tool("ed", ExternalToolKind::Editor, &node, &["{file}"]),
                tool("term", ExternalToolKind::Terminal, &node, &["{dir}"]),
            ],
            defaults: ExternalToolDefaults {
                editor: Some(" ed ".into()),
                terminal: Some(String::new()),
                ..Default::default()
            },
            repo_defaults: [
                (
                    "/repo/a".to_string(),
                    ExternalToolDefaults {
                        terminal: Some("term".into()),
                        ..Default::default()
                    },
                ),
                (
                    "/repo/empty".to_string(),
                    ExternalToolDefaults {
                        editor: Some("  ".into()),
                        ..Default::default()
                    },
                ),
            ]
            .into_iter()
            .collect(),
            ..Default::default()
        })
        .expect("valid multi-tool config");
        assert_eq!(saved.defaults.editor.as_deref(), Some("ed"));
        assert_eq!(saved.defaults.terminal, None);
        assert_eq!(saved.repo_defaults.len(), 1);
        assert_eq!(saved.repo_defaults["/repo/a"].terminal.as_deref(), Some("term"));

        // 默认项类别不符 / 悬空 / 重复 id 均拒绝
        let wrong_kind = validate_external_tools_config(ExternalToolsConfig {
            tools: vec![tool("ed", ExternalToolKind::Editor, &node, &[])],
            defaults: ExternalToolDefaults {
                terminal: Some("ed".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(wrong_kind.code, "external_tool_invalid_config");
        let dangling = validate_external_tools_config(ExternalToolsConfig {
            tools: vec![tool("ed", ExternalToolKind::Editor, &node, &[])],
            repo_defaults: [(
                "/repo".to_string(),
                ExternalToolDefaults {
                    editor: Some("gone".into()),
                    ..Default::default()
                },
            )]
            .into_iter()
            .collect(),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(dangling.code, "external_tool_invalid_config");
        let duplicate = validate_external_tools_config(ExternalToolsConfig {
            tools: vec![
                tool("ed", ExternalToolKind::Editor, &node, &[]),
                tool("ed", ExternalToolKind::Terminal, &node, &[]),
            ],
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(duplicate.code, "external_tool_invalid_config");
        // 新结构同样拒绝脚本 / 非法占位符
        let bad = validate_external_tools_config(ExternalToolsConfig {
            tools: vec![tool("ed", ExternalToolKind::Editor, &node, &["{cwd}"])],
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(bad.code, "external_tool_invalid_placeholder");
    }

    #[test]
    fn launch_tool_resolution_prefers_tool_id_then_repo_then_global() {
        let config = ExternalToolsConfig {
            tools: vec![
                tool("first", ExternalToolKind::Editor, "/a", &[]),
                tool("global", ExternalToolKind::Editor, "/b", &[]),
                tool("repo", ExternalToolKind::Editor, "/c", &[]),
                tool("picked", ExternalToolKind::Editor, "/d", &[]),
                tool("term", ExternalToolKind::Terminal, "/e", &[]),
            ],
            defaults: ExternalToolDefaults {
                editor: Some("global".into()),
                ..Default::default()
            },
            repo_defaults: [
                (
                    "/repo/x".to_string(),
                    ExternalToolDefaults {
                        editor: Some("repo".into()),
                        ..Default::default()
                    },
                ),
                (
                    "/repo/dangling".to_string(),
                    ExternalToolDefaults {
                        editor: Some("term".into()),
                        ..Default::default()
                    },
                ),
            ]
            .into_iter()
            .collect(),
            ..Default::default()
        };
        let keys = |key: &str| vec![key.to_string()];
        let pick = |tool_id: Option<&str>, repo: &str| {
            resolve_launch_tool(&config, ExternalToolKind::Editor, tool_id, &keys(repo))
                .map(|tool| tool.id.clone())
        };
        assert_eq!(pick(Some("picked"), "/repo/x").unwrap(), "picked");
        assert_eq!(pick(None, "/repo/x").unwrap(), "repo");
        assert_eq!(pick(Some("  "), "/repo/x").unwrap(), "repo");
        assert_eq!(pick(None, "/repo/other").unwrap(), "global");
        // 仓库默认指向其他类别的工具时回落到全局默认
        assert_eq!(pick(None, "/repo/dangling").unwrap(), "global");
        // 显式指定不存在或类别不符的工具时报错，不静默换用
        assert_eq!(pick(Some("missing"), "/repo/x").unwrap_err().code, "external_tool_unconfigured");
        assert_eq!(pick(Some("term"), "/repo/x").unwrap_err().code, "external_tool_unconfigured");
        // 无默认时取该类别首个工具；类别无工具时未配置
        let no_defaults = ExternalToolsConfig {
            tools: config.tools.clone(),
            ..Default::default()
        };
        assert_eq!(
            resolve_launch_tool(&no_defaults, ExternalToolKind::Editor, None, &[]).unwrap().id,
            "first"
        );
        assert_eq!(
            resolve_launch_tool(&no_defaults, ExternalToolKind::DiffTool, None, &[])
                .unwrap_err()
                .code,
            "external_tool_unconfigured"
        );
    }

    #[test]
    fn expands_dir_and_trims_file_arguments_for_new_presets() {
        let jb = strings(jetbrains::EDITOR_ARGS);
        assert_eq!(
            expand_args(ExternalToolKind::Editor, &jb, &values(Some("/repo/a.rs"))).unwrap(),
            strings(&["/repo", "--line", "7", "--column", "2", "/repo/a.rs"])
        );
        assert_eq!(
            expand_args(ExternalToolKind::Editor, &jb, &values(None)).unwrap(),
            strings(&["/repo"])
        );
        let emacs = strings(&["-n", "+{line}:{col}", "{file}"]);
        assert_eq!(
            expand_args(ExternalToolKind::Editor, &emacs, &values(None)).unwrap(),
            strings(&["-n", "/repo"])
        );
        let vs = strings(&["/Edit", "{file}"]);
        assert_eq!(
            expand_args(ExternalToolKind::Editor, &vs, &values(None)).unwrap(),
            strings(&["/repo"])
        );
        assert_eq!(
            expand_args(ExternalToolKind::Editor, &vs, &values(Some("/repo/a.cs"))).unwrap(),
            strings(&["/Edit", "/repo/a.cs"])
        );
        let npp = strings(&["-openFoldersAsWorkspace", "-n{line}", "-c{col}", "{file}"]);
        assert_eq!(
            expand_args(ExternalToolKind::Editor, &npp, &values(Some("/repo/a.txt"))).unwrap(),
            strings(&["-openFoldersAsWorkspace", "-n7", "-c3", "/repo/a.txt"])
        );
        // 打开仓库：以文件夹工作区打开，而不是逐个打开目录下全部文件
        assert_eq!(
            expand_args(ExternalToolKind::Editor, &npp, &values(None)).unwrap(),
            strings(&["-openFoldersAsWorkspace", "/repo"])
        );
        // {dir}：终端预设与缺省模板
        assert_eq!(
            expand_args(ExternalToolKind::Terminal, &strings(&["--cd={dir}"]), &values(None)).unwrap(),
            strings(&["--cd=/repo/sub"])
        );
        assert_eq!(
            expand_args(ExternalToolKind::Terminal, &[], &values(None)).unwrap(),
            strings(&["/repo/sub"])
        );
        // 旧自定义参数中的 {repo} 语义不变
        assert_eq!(
            expand_args(ExternalToolKind::Terminal, &strings(&["-d", "{repo}"]), &values(None)).unwrap(),
            strings(&["-d", "/repo"])
        );
        validate_placeholders_in_arg("--working-directory={dir}").unwrap();
        // JetBrains diff / merge 子命令
        let mut diff_values = values(None);
        diff_values.local = Some("/t/l".into());
        diff_values.remote = Some("/t/r".into());
        diff_values.base = Some("/t/b".into());
        diff_values.merged = Some("/repo/m".into());
        assert_eq!(
            expand_args(ExternalToolKind::DiffTool, &strings(jetbrains::DIFF_ARGS), &diff_values).unwrap(),
            strings(&["diff", "/t/l", "/t/r"])
        );
        assert_eq!(
            expand_args(ExternalToolKind::MergeTool, &strings(jetbrains::MERGE_ARGS), &diff_values).unwrap(),
            strings(&["merge", "/t/l", "/t/r", "/t/b", "/repo/m"])
        );
    }

    #[test]
    fn launch_dir_resolves_file_parent_directory_and_missing_paths() {
        let fixture = crate::test_support::git_fixture("external-tools-dir");
        let repo = fixture.repo("repo");
        fs::create_dir_all(repo.join("src").join("deep")).unwrap();
        fs::write(repo.join("src").join("main.rs"), "fn main() {}\n").unwrap();
        let root = canonical_existing(&repo).unwrap();
        assert_eq!(launch_dir(&root, None).unwrap(), root);
        assert_eq!(launch_dir(&root, Some("src/main.rs")).unwrap(), root.join("src"));
        assert_eq!(launch_dir(&root, Some("src/deep")).unwrap(), root.join("src").join("deep"));
        assert_eq!(launch_dir(&root, Some("src/gone/file.txt")).unwrap(), root.join("src"));
        assert_eq!(launch_dir(&root, Some("top.txt")).unwrap(), root);
        assert_eq!(launch_dir(&root, Some("../escape")).unwrap_err().code, "invalid_path");
    }

    #[test]
    fn detection_skips_fallback_presets_and_requires_markers() {
        let tmp = crate::test_support::TempDir::new("ext-detect-specs");
        let node = find_node_executable();
        let missing = tmp.path().join("missing-app");
        let specs = vec![
            presets::ToolProbeSpec {
                kind: ExternalToolKind::Editor,
                preset_id: "emacsclient",
                name: "Emacs (emacsclient)",
                path_names: &[],
                // canonicalize / 可执行检查失败的候选被跳过，继续尝试后续候选
                known_paths: vec![tmp.path().join("nope.exe"), node.clone()],
                default_args: &["{file}"],
                script_shims: &[],
                requires_any: Vec::new(),
                unless_preset: None,
            },
            presets::ToolProbeSpec {
                kind: ExternalToolKind::Editor,
                preset_id: "emacs",
                name: "Emacs",
                path_names: &[],
                known_paths: vec![node.clone()],
                default_args: &["{file}"],
                script_shims: &[],
                requires_any: Vec::new(),
                unless_preset: Some("emacsclient"),
            },
            presets::ToolProbeSpec {
                kind: ExternalToolKind::Terminal,
                preset_id: "iterm2",
                name: "iTerm2",
                path_names: &[],
                known_paths: vec![node.clone()],
                default_args: &["{dir}"],
                script_shims: &[],
                requires_any: vec![missing],
                unless_preset: None,
            },
        ];
        let found = detect_from_specs(specs, &[]);
        let ids: Vec<&str> = found.iter().map(|tool| tool.preset_id.as_str()).collect();
        assert_eq!(ids, vec!["emacsclient"]);
        assert_eq!(found[0].executable, node.display().to_string());
    }

    #[cfg(windows)]
    #[test]
    fn path_cmd_shim_resolves_real_executable_without_running_it() {
        let tmp = crate::test_support::TempDir::new("ext-shim-probe");
        let install = tmp.path().join("Microsoft VS Code");
        let bin = install.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let marker = tmp.path().join("ran.txt");
        fs::write(
            bin.join("code.cmd"),
            format!("@echo off\r\necho ran > \"{}\"\r\n", marker.display()),
        )
        .unwrap();
        fs::copy(find_node_executable(), install.join("Code.exe")).unwrap();
        let spec = presets::ToolProbeSpec {
            kind: ExternalToolKind::Editor,
            preset_id: "vscode",
            name: "Visual Studio Code",
            path_names: &["Code.exe"],
            known_paths: Vec::new(),
            default_args: &["{repo}"],
            script_shims: &[("code.cmd", "Code.exe")],
            requires_any: Vec::new(),
            unless_preset: None,
        };
        let found = probe_spec(&spec, std::slice::from_ref(&bin)).expect("shim resolved");
        assert_eq!(found, dunce::canonicalize(install.join("Code.exe")).unwrap());
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn launches_selected_tool_and_terminal_in_dir() {
        let fixture = crate::test_support::git_fixture("external-tools-multi");
        let repo = fixture.repo("multi repo");
        run_git_ok(&repo, &["init", "-b", "main"]);
        fs::create_dir_all(repo.join("pkg").join("inner")).unwrap();
        fs::write(repo.join("pkg").join("inner").join("lib.txt"), "x\n").unwrap();

        let node = find_node_executable().display().to_string();
        let script = fixture.path().join("double.js");
        fs::write(
            &script,
            r#"
const fs = require("node:fs");
fs.writeFileSync(process.argv[2], JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(3) }));
"#,
        )
        .unwrap();
        let report = |name: &str| fixture.path().join(name);
        let script_s = script.display().to_string();
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let config = validate_external_tools_config(ExternalToolsConfig {
            tools: vec![
                tool(
                    "ed-global",
                    ExternalToolKind::Editor,
                    &node,
                    &[&script_s, &report("global.json").display().to_string(), "{repo}"],
                ),
                tool(
                    "ed-repo",
                    ExternalToolKind::Editor,
                    &node,
                    &[&script_s, &report("repo.json").display().to_string(), "{repo}"],
                ),
                tool(
                    "ed-picked",
                    ExternalToolKind::Editor,
                    &node,
                    &[&script_s, &report("picked.json").display().to_string(), "{repo}"],
                ),
                tool(
                    "term",
                    ExternalToolKind::Terminal,
                    &node,
                    &[&script_s, &report("term.json").display().to_string(), "{dir}"],
                ),
            ],
            defaults: ExternalToolDefaults {
                editor: Some("ed-global".into()),
                ..Default::default()
            },
            repo_defaults: [(
                repo_key(&root),
                ExternalToolDefaults {
                    editor: Some("ed-repo".into()),
                    ..Default::default()
                },
            )]
            .into_iter()
            .collect(),
            ..Default::default()
        })
        .unwrap();
        backend.store.set_external_tools(config).unwrap();
        let temps = ExternalDiffTemps::default();
        let request = |kind: ExternalToolKind, tool_id: Option<&str>, rel: Option<&str>| ExternalToolLaunchRequest {
            kind,
            repo_path: repo_key(&root),
            tool_id: tool_id.map(str::to_string),
            relative_path: rel.map(str::to_string),
            original_path: None,
            line: None,
            col: None,
            staged: None,
            old_rev: None,
            new_rev: None,
        };

        // 仓库默认优先于全局默认
        let launched = open_external_tool(&backend, &temps, request(ExternalToolKind::Editor, None, None))
            .await
            .unwrap();
        assert_eq!(launched.launched_args.last().unwrap(), &root.display().to_string());
        wait_for_file(&report("repo.json"));
        assert!(!report("global.json").exists());

        // 显式 toolId 优先
        open_external_tool(&backend, &temps, request(ExternalToolKind::Editor, Some("ed-picked"), None))
            .await
            .unwrap();
        wait_for_file(&report("picked.json"));

        // 终端：{dir} 为文件所在目录，工作目录同为该目录
        let pkg_inner = root.join("pkg").join("inner");
        let term = open_external_tool(
            &backend,
            &temps,
            request(ExternalToolKind::Terminal, None, Some("pkg/inner/lib.txt")),
        )
        .await
        .unwrap();
        assert_eq!(term.launched_args.last().unwrap(), &pkg_inner.display().to_string());
        let term_json: serde_json::Value = serde_json::from_str(&wait_for_file(&report("term.json"))).unwrap();
        assert_eq!(
            dunce::canonicalize(term_json["cwd"].as_str().unwrap()).unwrap(),
            pkg_inner
        );
        assert_eq!(
            term_json["args"].as_array().unwrap().last().unwrap().as_str().unwrap(),
            pkg_inner.display().to_string()
        );

        // 未配置类别
        let err = open_external_tool(&backend, &temps, request(ExternalToolKind::MergeTool, None, Some("x")))
            .await
            .unwrap_err();
        assert_eq!(err.code, "external_tool_unconfigured");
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
    /// 真机验证（手动运行）：只读探测本机外部工具并打印结果；设置 `TWIGLANE_REAL_LAUNCH=1` 时，
    /// 再用探测到的推荐 JetBrains IDE 经正式启动路径打开一个演示仓库与文件的指定行列、对比两个版本。
    /// `cargo test --lib real_host_jetbrains -- --ignored --nocapture`
    #[tokio::test]
    #[ignore = "真机验证：依赖本机安装的 JetBrains IDE，会打开 IDE 窗口"]
    async fn real_host_jetbrains_detect_and_launch() {
        let detected = detect_external_tools();
        for tool in &detected {
            println!(
                "[detect] {:?} preset={} name={} version={:?} build={:?} recommended={} exe={} args={:?}",
                tool.kind,
                tool.preset_id,
                tool.name,
                tool.version,
                tool.build_number,
                tool.recommended,
                tool.executable,
                tool.default_args
            );
        }
        if env::var_os("TWIGLANE_REAL_LAUNCH").is_none() {
            return;
        }
        let pick = |kind: ExternalToolKind| {
            detected
                .iter()
                .filter(|tool| tool.kind == kind && tool.build_number.is_some())
                .max_by_key(|tool| (tool.preset_id.starts_with("jetbrains-idea"), tool.recommended))
                .cloned()
        };
        let editor = pick(ExternalToolKind::Editor).expect("没有探测到 JetBrains 编辑器");
        let diff = pick(ExternalToolKind::DiffTool).expect("没有探测到 JetBrains 对比工具");
        println!("[launch] editor={} diff={}", editor.executable, diff.executable);

        // IDE 会在打开后继续使用项目目录：放在固定的临时目录里，测试结束不删除。
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        // `TWIGLANE_REAL_REPO` 可复用已信任过的演示目录，避免 IDE 再次弹出「信任项目」。
        let repo = env::var_os("TWIGLANE_REAL_REPO").map(PathBuf::from).unwrap_or_else(|| {
            env::temp_dir().join("twiglane-jetbrains-real").join(format!("demo-{stamp}"))
        });
        let reuse = repo.join(".git").exists();
        fs::create_dir_all(repo.join("src")).unwrap();
        let body: String = (1..=30).map(|n| format!("// line {n}\n")).collect();
        if !reuse {
            run_git_ok(&repo, &["init", "-b", "main"]);
            fs::write(repo.join("src").join("Main.java"), &body).unwrap();
            run_git_ok(&repo, &["add", "--", "src/Main.java"]);
            run_git_ok(&repo, &["commit", "-m", "init"]);
        }
        fs::write(repo.join("src").join("Main.java"), body.replace("// line 12", "// line 12 changed")).unwrap();

        let fixture = crate::test_support::git_fixture("external-tools-real");
        let backend = fixture.backend();
        let configured = |kind: ExternalToolKind, id: &str, found: &DetectedExternalTool| ConfiguredExternalTool {
            id: id.into(),
            kind,
            preset_id: Some(found.preset_id.clone()),
            name: found.name.clone(),
            executable: found.executable.clone(),
            args: found.default_args.clone(),
            version: found.version.clone(),
        };
        let config = validate_external_tools_config(ExternalToolsConfig {
            tools: vec![
                configured(ExternalToolKind::Editor, "jb-editor", &editor),
                configured(ExternalToolKind::DiffTool, "jb-diff", &diff),
            ],
            defaults: ExternalToolDefaults {
                editor: Some("jb-editor".into()),
                diff_tool: Some("jb-diff".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap();
        backend.store.set_external_tools(config).unwrap();
        let temps = ExternalDiffTemps::default();
        let request = |kind: ExternalToolKind, rel: Option<&str>, line: Option<u32>, col: Option<u32>| ExternalToolLaunchRequest {
            kind,
            repo_path: repo_key(&repo),
            tool_id: None,
            relative_path: rel.map(str::to_string),
            original_path: None,
            line,
            col,
            staged: None,
            old_rev: None,
            new_rev: None,
        };

        let project = open_external_tool(&backend, &temps, request(ExternalToolKind::Editor, None, None, None))
            .await
            .unwrap();
        println!("[launch] 打开项目：{} {:?}", project.executable, project.launched_args);
        std::thread::sleep(std::time::Duration::from_secs(20));
        let file = open_external_tool(
            &backend,
            &temps,
            request(ExternalToolKind::Editor, Some("src/Main.java"), Some(12), Some(5)),
        )
        .await
        .unwrap();
        println!("[launch] 打开文件到第 12 行第 5 列：{} {:?}", file.executable, file.launched_args);
        std::thread::sleep(std::time::Duration::from_secs(8));
        let compared = open_external_tool(&backend, &temps, request(ExternalToolKind::DiffTool, Some("src/Main.java"), None, None))
            .await
            .unwrap();
        println!("[launch] 对比（暂存区 ↔ 工作区）：{} {:?}", compared.executable, compared.launched_args);
        // 对比用的只读临时文件要在 IDE 读到之后才可清理。
        std::thread::sleep(std::time::Duration::from_secs(15));
        std::mem::forget(temps);
    }
}
