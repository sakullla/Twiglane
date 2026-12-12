//! R12：JetBrains 全家桶（含 Android Studio）三平台只读探测与版本识别。
//!
//! - 探测根目录全部可注入（[`JbRoots`]），便于以假目录树覆盖 Windows / macOS / Linux；
//! - 从不执行任何程序或脚本：Toolbox 生成的 `.cmd` / shell 启动脚本只读取文本，
//!   提取引号内的绝对路径，且要求目标存在、可执行、文件名为已知启动器、位于 `bin` 目录，
//!   并且位于 JetBrains 目录之下或安装根目录的 `product-info.json` 与启动器产品一致；
//! - Windows 额外只读查询注册表（[`registry`]）中的安装目录，覆盖自定义目录且未加入 PATH 的安装；
//! - 版本读取安装目录 `product-info.json`（macOS 为 `Contents/Resources/product-info.json`），
//!   同产品多版本按 `buildNumber` 降序，首个标为推荐。

use std::cmp::Ordering;
use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use crate::model::{DetectedExternalTool, ExternalToolKind};

mod registry;

/// 编辑器：目录按项目打开、文件归入已打开项目（`CommandLineProcessor` 多路径语义）。
/// 无文件时由启动展开逻辑裁掉 `--line/--column` 与文件参数。
/// `--column` 从 0 起算（真机：`--column 0` 落在第 1 列），因此用 `{col0}`。
pub(super) const EDITOR_ARGS: &[&str] = &["{repo}", "--line", "{line}", "--column", "{col0}", "{file}"];
/// 修正前保存的编辑器参数（`--column {col}` 会右偏一列），加载时升级为 [`EDITOR_ARGS`]。
pub(super) const LEGACY_EDITOR_ARGS: &[&str] = &["{repo}", "--line", "{line}", "--column", "{col}", "{file}"];
pub(super) const DIFF_ARGS: &[&str] = &["diff", "{local}", "{remote}"];
pub(super) const MERGE_ARGS: &[&str] = &["merge", "{local}", "{remote}", "{base}", "{merged}"];

const MAX_PRODUCT_INFO_BYTES: u64 = 1024 * 1024;
const MAX_SCRIPT_BYTES: u64 = 64 * 1024;
const MAX_SCRIPTS: usize = 256;
const MAX_WALK_ENTRIES: usize = 20_000;
const MAX_INFO_FIELD_LEN: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JbOs {
    Windows,
    MacOs,
    Linux,
}

impl JbOs {
    pub fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::MacOs
        } else {
            Self::Linux
        }
    }
}

/// JetBrains 产品表项。启动器命名：Windows `<base>64.exe` / `<base>.exe`，
/// Linux `<base>.sh` / `<base>`，macOS `<App>.app/Contents/MacOS/<base>`。
#[derive(Debug)]
pub struct JbProduct {
    pub id: &'static str,
    pub name: &'static str,
    /// `product-info.json` 的 `productCode`。
    pub codes: &'static [&'static str],
    pub base: &'static str,
    pub mac_app_prefixes: &'static [&'static str],
    pub snap_names: &'static [&'static str],
    /// 与同启动器的兄弟产品（IDEA Ultimate / CE、PyCharm Pro / CE）区分用。
    pub community: bool,
}

pub const PRODUCTS: &[JbProduct] = &[
    JbProduct {
        id: "idea",
        name: "IntelliJ IDEA",
        codes: &["IU"],
        base: "idea",
        mac_app_prefixes: &["IntelliJ IDEA"],
        snap_names: &["intellij-idea-ultimate"],
        community: false,
    },
    JbProduct {
        id: "idea-ce",
        name: "IntelliJ IDEA CE",
        codes: &["IC", "IE"],
        base: "idea",
        mac_app_prefixes: &["IntelliJ IDEA CE", "IntelliJ IDEA Community Edition"],
        snap_names: &["intellij-idea-community"],
        community: true,
    },
    JbProduct {
        id: "webstorm",
        name: "WebStorm",
        codes: &["WS"],
        base: "webstorm",
        mac_app_prefixes: &["WebStorm"],
        snap_names: &["webstorm"],
        community: false,
    },
    JbProduct {
        id: "pycharm",
        name: "PyCharm",
        codes: &["PY"],
        base: "pycharm",
        mac_app_prefixes: &["PyCharm"],
        snap_names: &["pycharm-professional"],
        community: false,
    },
    JbProduct {
        id: "pycharm-ce",
        name: "PyCharm CE",
        codes: &["PC", "PE"],
        base: "pycharm",
        mac_app_prefixes: &["PyCharm CE", "PyCharm Community Edition"],
        snap_names: &["pycharm-community"],
        community: true,
    },
    JbProduct {
        id: "goland",
        name: "GoLand",
        codes: &["GO"],
        base: "goland",
        mac_app_prefixes: &["GoLand"],
        snap_names: &["goland"],
        community: false,
    },
    JbProduct {
        id: "clion",
        name: "CLion",
        codes: &["CL"],
        base: "clion",
        mac_app_prefixes: &["CLion"],
        snap_names: &["clion"],
        community: false,
    },
    JbProduct {
        id: "rider",
        name: "Rider",
        codes: &["RD"],
        base: "rider",
        mac_app_prefixes: &["Rider"],
        snap_names: &["rider"],
        community: false,
    },
    JbProduct {
        id: "rustrover",
        name: "RustRover",
        codes: &["RR"],
        base: "rustrover",
        mac_app_prefixes: &["RustRover"],
        snap_names: &["rustrover"],
        community: false,
    },
    JbProduct {
        id: "phpstorm",
        name: "PhpStorm",
        codes: &["PS"],
        base: "phpstorm",
        mac_app_prefixes: &["PhpStorm"],
        snap_names: &["phpstorm"],
        community: false,
    },
    JbProduct {
        id: "rubymine",
        name: "RubyMine",
        codes: &["RM"],
        base: "rubymine",
        mac_app_prefixes: &["RubyMine"],
        snap_names: &["rubymine"],
        community: false,
    },
    JbProduct {
        id: "datagrip",
        name: "DataGrip",
        codes: &["DB"],
        base: "datagrip",
        mac_app_prefixes: &["DataGrip"],
        snap_names: &["datagrip"],
        community: false,
    },
    JbProduct {
        id: "dataspell",
        name: "DataSpell",
        codes: &["DS"],
        base: "dataspell",
        mac_app_prefixes: &["DataSpell"],
        snap_names: &["dataspell"],
        community: false,
    },
    JbProduct {
        id: "android-studio",
        name: "Android Studio",
        codes: &["AI"],
        base: "studio",
        mac_app_prefixes: &["Android Studio"],
        snap_names: &["android-studio"],
        community: false,
    },
];

/// 探测根目录（可注入）。缺省值见 [`JbRoots::from_env`]。
#[derive(Debug, Clone, Default)]
pub struct JbRoots {
    /// Windows `%LOCALAPPDATA%`。
    pub local_app_data: Option<PathBuf>,
    /// Windows `%ProgramFiles%`（及 x86）。
    pub program_files: Vec<PathBuf>,
    /// 用户主目录（macOS `~/Applications`、Linux `~/.local/share/JetBrains`）。
    pub home: Option<PathBuf>,
    /// macOS 系统级应用目录（`/Applications`）。
    pub mac_app_dirs: Vec<PathBuf>,
    /// Linux `/opt`。
    pub opt_dir: Option<PathBuf>,
    /// Linux snap 根（`/snap`）。
    pub snap_dir: Option<PathBuf>,
    pub path_dirs: Vec<PathBuf>,
    /// Windows 注册表中读出的安装目录或启动器路径（见 [`registry`]），测试直接注入。
    pub registry_paths: Vec<PathBuf>,
}

impl JbRoots {
    pub fn from_env(os: JbOs) -> Self {
        let path_dirs: Vec<PathBuf> = env::var_os("PATH")
            .map(|value| env::split_paths(&value).collect())
            .unwrap_or_default();
        let home = dirs::home_dir();
        match os {
            JbOs::Windows => Self {
                local_app_data: env::var_os("LOCALAPPDATA").map(PathBuf::from),
                program_files: ["ProgramFiles", "ProgramFiles(x86)"]
                    .iter()
                    .filter_map(|key| env::var_os(key).map(PathBuf::from))
                    .collect(),
                home,
                path_dirs,
                registry_paths: registry::system_registry_paths(),
                ..Self::default()
            },
            JbOs::MacOs => Self {
                home,
                mac_app_dirs: vec![PathBuf::from("/Applications")],
                path_dirs,
                ..Self::default()
            },
            JbOs::Linux => Self {
                home,
                opt_dir: Some(PathBuf::from("/opt")),
                snap_dir: Some(PathBuf::from("/snap")),
                path_dirs,
                ..Self::default()
            },
        }
    }
}

/// 一个已识别的安装。
#[derive(Debug, Clone)]
struct JbInstall {
    product: &'static JbProduct,
    executable: PathBuf,
    display_name: String,
    version: Option<String>,
    build_number: Option<String>,
    /// 安装根目录读到了有效的 product-info.json。
    has_product_info: bool,
}

#[derive(Debug, Default)]
struct ProductInfo {
    name: Option<String>,
    version: Option<String>,
    build_number: Option<String>,
    product_code: Option<String>,
}

/// 预设标识（编辑器 / Diff / Merge）对应的产品名，用于迁移旧配置时取友好名。
pub(super) fn preset_product_name(preset_id: &str) -> Option<&'static str> {
    let rest = preset_id.strip_prefix("jetbrains-")?;
    let id = rest
        .strip_suffix("-diff")
        .or_else(|| rest.strip_suffix("-merge"))
        .unwrap_or(rest);
    PRODUCTS.iter().find(|product| product.id == id).map(|product| product.name)
}

/// 只读探测当前平台的 JetBrains 安装。
pub fn detect_jetbrains_tools() -> Vec<DetectedExternalTool> {
    let os = JbOs::current();
    detect_jetbrains(os, &JbRoots::from_env(os))
}

/// 在给定根目录下只读探测 JetBrains 安装，展开为编辑器 / Diff / Merge 三类预设。
pub fn detect_jetbrains(os: JbOs, roots: &JbRoots) -> Vec<DetectedExternalTool> {
    let installs = sort_and_dedupe(collect_installs(os, roots));
    let mut out = Vec::with_capacity(installs.len() * 3);
    for (kind, suffix, args) in [
        (ExternalToolKind::Editor, "", EDITOR_ARGS),
        (ExternalToolKind::DiffTool, "-diff", DIFF_ARGS),
        (ExternalToolKind::MergeTool, "-merge", MERGE_ARGS),
    ] {
        let mut seen_products = HashSet::new();
        for install in &installs {
            let recommended = seen_products.insert(install.product.id);
            out.push(DetectedExternalTool {
                kind,
                preset_id: format!("jetbrains-{}{suffix}", install.product.id),
                name: install.display_name.clone(),
                executable: install.executable.display().to_string(),
                default_args: args.iter().map(|arg| (*arg).to_string()).collect(),
                version: install.version.clone(),
                build_number: install.build_number.clone(),
                recommended,
            });
        }
    }
    out
}

fn collect_installs(os: JbOs, roots: &JbRoots) -> Vec<JbInstall> {
    let mut installs = Vec::new();
    match os {
        JbOs::Windows => {
            let mut bin_dirs = Vec::new();
            if let Some(local) = &roots.local_app_data {
                for dir in child_dirs(&local.join("Programs")) {
                    bin_dirs.push(dir.join("bin"));
                }
            }
            if let Some(toolbox) = toolbox_apps_dir(os, roots) {
                bin_dirs.extend(find_named_dirs(&toolbox, "bin", 5));
            }
            for pf in &roots.program_files {
                for dir in child_dirs(&pf.join("JetBrains")) {
                    bin_dirs.push(dir.join("bin"));
                }
                bin_dirs.push(pf.join("Android").join("Android Studio").join("bin"));
            }
            bin_dirs.extend(registry::registry_bin_dirs(&roots.registry_paths));
            bin_dirs.extend(roots.path_dirs.iter().cloned());
            for dir in bin_dirs {
                installs.extend(inspect_launcher_dir(os, &dir, false));
            }
            for launcher in toolbox_script_targets(os, roots) {
                installs.extend(inspect_launcher(os, &launcher));
            }
        }
        JbOs::MacOs => {
            let mut app_dirs = roots.mac_app_dirs.clone();
            if let Some(home) = &roots.home {
                app_dirs.push(home.join("Applications"));
                app_dirs.push(home.join("Applications").join("JetBrains Toolbox"));
            }
            let mut bundles = Vec::new();
            for dir in &app_dirs {
                bundles.extend(find_app_bundles(dir, 1));
            }
            if let Some(toolbox) = toolbox_apps_dir(os, roots) {
                bundles.extend(find_app_bundles(&toolbox, 4));
            }
            for bundle in bundles {
                installs.extend(inspect_app_bundle(&bundle));
            }
        }
        JbOs::Linux => {
            let mut bin_dirs = Vec::new();
            if let Some(toolbox) = toolbox_apps_dir(os, roots) {
                bin_dirs.extend(find_named_dirs(&toolbox, "bin", 5));
            }
            if let Some(opt) = &roots.opt_dir {
                bin_dirs.extend(find_named_dirs(opt, "bin", 3));
            }
            for dir in bin_dirs {
                installs.extend(inspect_launcher_dir(os, &dir, false));
            }
            // PATH 中常见 Toolbox scripts 目录与 /usr/local/bin 下同名的命令行启动脚本：
            // Toolbox scripts 只经文本解析使用；其余 PATH 命中须能在安装根目录读到
            // product-info.json（符号链接会先解析到真实安装目录），否则丢弃，避免无版本的重复条目。
            let toolbox_scripts = toolbox_root(os, roots)
                .map(|root| root.join("scripts"))
                .and_then(|dir| dunce::canonicalize(dir).ok());
            for dir in &roots.path_dirs {
                let canonical = dunce::canonicalize(dir).ok();
                if canonical.is_some() && canonical == toolbox_scripts {
                    continue;
                }
                installs.extend(inspect_launcher_dir(os, dir, true));
            }
            if let Some(snap) = &roots.snap_dir {
                installs.extend(inspect_snaps(snap));
            }
            for launcher in toolbox_script_targets(os, roots) {
                installs.extend(inspect_launcher(os, &launcher));
            }
        }
    }
    installs
}

fn toolbox_root(os: JbOs, roots: &JbRoots) -> Option<PathBuf> {
    match os {
        JbOs::Windows => roots
            .local_app_data
            .as_ref()
            .map(|local| local.join("JetBrains").join("Toolbox")),
        JbOs::MacOs => roots.home.as_ref().map(|home| {
            home.join("Library")
                .join("Application Support")
                .join("JetBrains")
                .join("Toolbox")
        }),
        JbOs::Linux => roots.home.as_ref().map(|home| {
            home.join(".local")
                .join("share")
                .join("JetBrains")
                .join("Toolbox")
        }),
    }
}

fn toolbox_apps_dir(os: JbOs, roots: &JbRoots) -> Option<PathBuf> {
    toolbox_root(os, roots).map(|root| root.join("apps"))
}

/// 允许 Toolbox 脚本指向的 JetBrains 目录（已规范化）。
fn jetbrains_dirs(os: JbOs, roots: &JbRoots) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(toolbox) = toolbox_root(os, roots) {
        dirs.push(toolbox);
    }
    if os == JbOs::Windows {
        if let Some(local) = &roots.local_app_data {
            dirs.push(local.join("Programs"));
        }
        for pf in &roots.program_files {
            dirs.push(pf.join("JetBrains"));
            dirs.push(pf.join("Android").join("Android Studio"));
        }
    }
    if os == JbOs::Linux {
        if let Some(opt) = &roots.opt_dir {
            dirs.push(opt.clone());
        }
    }
    dirs.into_iter()
        .filter_map(|dir| dunce::canonicalize(dir).ok())
        .collect()
}

/// Toolbox 启动脚本：只读文本，提取引号内的绝对路径；目标必须存在、可执行、
/// 是已知启动器、位于 `bin` 目录且在 JetBrains 目录之下，否则丢弃。从不执行脚本。
fn toolbox_script_targets(os: JbOs, roots: &JbRoots) -> Vec<PathBuf> {
    let Some(scripts) = toolbox_root(os, roots).map(|root| root.join("scripts")) else {
        return Vec::new();
    };
    let allowed = jetbrains_dirs(os, roots);
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(&scripts) else {
        return out;
    };
    for entry in entries.flatten().take(MAX_SCRIPTS) {
        let path = entry.path();
        if os == JbOs::Windows && !has_extension(&path, "cmd") {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_SCRIPT_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        for candidate in parse_script_paths(os, &text) {
            if let Some(target) = accept_script_target(os, &candidate, &allowed) {
                out.push(target);
            }
        }
    }
    out
}

/// 提取脚本文本中引号内的绝对路径（Windows 仅取以 `.exe` 结尾者）。
pub(super) fn parse_script_paths(os: JbOs, text: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for quote in ['"', '\''] {
        let mut parts = text.split(quote);
        // 引号内片段为奇数下标。
        parts.next();
        while let Some(inner) = parts.next() {
            let inner = inner.trim();
            let accepted = match os {
                JbOs::Windows => {
                    let bytes = inner.as_bytes();
                    inner.len() > 7
                        && inner.to_ascii_lowercase().ends_with(".exe")
                        && ((bytes.len() > 2
                            && bytes[0].is_ascii_alphabetic()
                            && bytes[1] == b':'
                            && matches!(bytes[2], b'\\' | b'/'))
                            || inner.starts_with("\\\\"))
                }
                // 宿主为 Windows 的假目录树测试中绝对路径带盘符，故同时接受宿主意义上的绝对路径。
                JbOs::MacOs | JbOs::Linux => {
                    (inner.starts_with('/') && inner.len() > 1) || Path::new(inner).is_absolute()
                }
            };
            if accepted && !inner.contains(['\n', '\r', '\0', '%', '$']) {
                out.push(PathBuf::from(inner));
            }
            parts.next();
        }
    }
    out
}

/// 接受条件：已知启动器、可执行、位于 `bin` 目录；并且位于 JetBrains 目录之下，
/// 或（Toolbox 安装位置被改到其他目录时）安装根目录的 product-info.json 可解析且
/// productCode 对应的产品与启动器一致。
fn accept_script_target(os: JbOs, candidate: &Path, allowed: &[PathBuf]) -> Option<PathBuf> {
    if !is_known_launcher(os, candidate) || !launcher_ok(os, candidate) {
        return None;
    }
    let canonical = dunce::canonicalize(candidate).ok()?;
    let in_bin = canonical
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|name| name == "bin");
    if !in_bin {
        return None;
    }
    if allowed.iter().any(|dir| canonical.starts_with(dir)) || product_info_matches_launcher(os, &canonical) {
        return Some(canonical);
    }
    None
}

/// `<install>/bin/<launcher>` 的 `<install>/product-info.json` 存在且 productCode 与启动器产品一致。
fn product_info_matches_launcher(os: JbOs, launcher: &Path) -> bool {
    let Some(name) = launcher.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let Some(root) = launcher.parent().and_then(Path::parent) else {
        return false;
    };
    let info = read_product_info(&root.join("product-info.json"));
    info.product_code
        .as_deref()
        .and_then(product_by_code)
        .is_some_and(|product| launcher_matches(os, product.base, name))
}

fn launcher_matches(os: JbOs, base: &str, file_name: &str) -> bool {
    launcher_names(os, base).iter().any(|candidate| match os {
        JbOs::Windows => candidate.eq_ignore_ascii_case(file_name),
        _ => candidate == file_name,
    })
}

fn has_extension(path: &Path, ext: &str) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case(ext))
}

fn launcher_names(os: JbOs, base: &str) -> Vec<String> {
    match os {
        JbOs::Windows => vec![format!("{base}64.exe"), format!("{base}.exe")],
        JbOs::Linux => vec![format!("{base}.sh"), base.to_string()],
        JbOs::MacOs => vec![base.to_string()],
    }
}

fn is_known_launcher(os: JbOs, path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    PRODUCTS
        .iter()
        .any(|product| launcher_matches(os, product.base, name))
}

/// 启动器文件检查：必须为普通文件；Windows 布局必须是 `.exe`；Unix 主机上要求可执行位。
fn launcher_ok(os: JbOs, path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if os == JbOs::Windows && !has_extension(path, "exe") {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

/// 在目录中查找全部已知启动器：每个启动器基名取首个命中
/// （Windows：`<base>64.exe` 优先于 `<base>.exe`；Linux：`<base>.sh` 优先于 `<base>`）。
/// `require_info` 为真时（PATH 命中）只接受安装根目录带 product-info.json 的启动器。
fn inspect_launcher_dir(os: JbOs, dir: &Path, require_info: bool) -> Vec<JbInstall> {
    let mut out = Vec::new();
    if !dir.is_dir() {
        return out;
    }
    let mut seen_bases = HashSet::new();
    for product in PRODUCTS {
        if !seen_bases.insert(product.base) {
            continue;
        }
        for name in launcher_names(os, product.base) {
            let candidate = dir.join(&name);
            if !launcher_ok(os, &candidate) {
                continue;
            }
            if let Some(install) = inspect_launcher(os, &candidate) {
                if !require_info || install.has_product_info {
                    out.push(install);
                }
                break;
            }
        }
    }
    out
}

/// 由启动器路径识别产品与版本：`<install>/bin/<launcher>` + `<install>/product-info.json`。
fn inspect_launcher(os: JbOs, launcher: &Path) -> Option<JbInstall> {
    if !launcher_ok(os, launcher) {
        return None;
    }
    let canonical = dunce::canonicalize(launcher).ok()?;
    let name = canonical.file_name()?.to_str()?.to_string();
    let install_root = canonical.parent()?.parent()?.to_path_buf();
    let info = read_product_info(&install_root.join("product-info.json"));
    let product = identify(os, &name, &info, &install_root)?;
    Some(make_install(product, canonical, info))
}

fn inspect_app_bundle(bundle: &Path) -> Option<JbInstall> {
    let app_name = bundle.file_stem()?.to_str()?.to_string();
    let contents = bundle.join("Contents");
    let info = read_product_info(&contents.join("Resources").join("product-info.json"));
    let by_code = info.product_code.as_deref().and_then(product_by_code);
    let product = by_code.or_else(|| {
        // 名称前缀最长者优先（「IntelliJ IDEA CE」优先于「IntelliJ IDEA」）。
        PRODUCTS
            .iter()
            .flat_map(|product| product.mac_app_prefixes.iter().map(move |prefix| (product, *prefix)))
            .filter(|(_, prefix)| app_name.starts_with(prefix))
            .max_by_key(|(_, prefix)| prefix.len())
            .map(|(product, _)| product)
    })?;
    let launcher = contents.join("MacOS").join(product.base);
    if !launcher_ok(JbOs::MacOs, &launcher) {
        return None;
    }
    let canonical = dunce::canonicalize(&launcher).ok()?;
    Some(make_install(product, canonical, info))
}

/// snap 启动器保留 `/snap/<name>/current/...` 形式；规范化后的 `/snap/<name>/<revision>/...`
/// 会在 snap 刷新、旧 revision 被清理后失效。只用 canonicalize 确认目标存在。
fn inspect_snaps(snap_root: &Path) -> Vec<JbInstall> {
    let mut out = Vec::new();
    for product in PRODUCTS {
        for snap in product.snap_names {
            if !snap_root.join("bin").join(snap).exists() {
                continue;
            }
            let current = snap_root.join(snap).join("current");
            for name in launcher_names(JbOs::Linux, product.base) {
                let launcher = current.join("bin").join(&name);
                if !launcher_ok(JbOs::Linux, &launcher) {
                    continue;
                }
                if dunce::canonicalize(&launcher).is_ok() {
                    let info = read_product_info(&current.join("product-info.json"));
                    out.push(make_install(product, launcher, info));
                    break;
                }
            }
        }
    }
    out
}

fn product_by_code(code: &str) -> Option<&'static JbProduct> {
    PRODUCTS
        .iter()
        .find(|product| product.codes.iter().any(|candidate| candidate.eq_ignore_ascii_case(code)))
}

fn identify(
    os: JbOs,
    launcher_name: &str,
    info: &ProductInfo,
    install_root: &Path,
) -> Option<&'static JbProduct> {
    let owners: Vec<&'static JbProduct> = PRODUCTS
        .iter()
        .filter(|product| {
            launcher_matches(os, product.base, launcher_name)
        })
        .collect();
    if owners.is_empty() {
        return None;
    }
    if let Some(product) = info.product_code.as_deref().and_then(product_by_code) {
        if owners.iter().any(|owner| owner.base == product.base) {
            return Some(product);
        }
    }
    let community = looks_like_community(install_root);
    owners
        .iter()
        .find(|product| product.community == community)
        .or_else(|| owners.first())
        .copied()
}

/// 无 product-info 时按目录名区分社区版（Toolbox 旧布局 `IDEA-C` / `PyCharm-C`，新布局 `*-community*`）。
fn looks_like_community(path: &Path) -> bool {
    // 只看安装目录末尾几级，避免用户主目录等上层路径名误判。
    path.components().rev().take(4).any(|component| {
        let lower = component.as_os_str().to_string_lossy().to_ascii_lowercase();
        lower.contains("community")
            || lower == "idea-c"
            || lower == "pycharm-c"
            || lower.ends_with(" ce")
            || lower.ends_with("-ce")
            || lower.starts_with("ideaic")
            || lower.starts_with("idea-ic")
            || lower.starts_with("pycharm-community")
    })
}

fn make_install(product: &'static JbProduct, executable: PathBuf, info: ProductInfo) -> JbInstall {
    let base_name = info
        .name
        .clone()
        .filter(|name| !product.community || is_community_name(name))
        .unwrap_or_else(|| product.name.to_string());
    let display_name = match &info.version {
        Some(version) if !base_name.ends_with(version.as_str()) => format!("{base_name} {version}"),
        _ => base_name,
    };
    let has_product_info = info.product_code.is_some() || info.build_number.is_some();
    JbInstall {
        product,
        executable,
        display_name,
        version: info.version,
        build_number: info.build_number,
        has_product_info,
    }
}

fn is_community_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("community") || lower.split_whitespace().any(|word| word == "ce")
}

fn read_product_info(path: &Path) -> ProductInfo {
    let Ok(meta) = fs::metadata(path) else {
        return ProductInfo::default();
    };
    if !meta.is_file() || meta.len() > MAX_PRODUCT_INFO_BYTES {
        return ProductInfo::default();
    }
    let Ok(bytes) = fs::read(path) else {
        return ProductInfo::default();
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return ProductInfo::default();
    };
    let field = |key: &str| {
        value
            .get(key)
            .and_then(|raw| raw.as_str())
            .map(str::trim)
            .filter(|raw| {
                !raw.is_empty() && raw.len() <= MAX_INFO_FIELD_LEN && !raw.chars().any(char::is_control)
            })
            .map(str::to_string)
    };
    // Android Studio 的 `version` 是内部构建号（`AI-262.10968…`），面向用户的版本在
    // `dataDirectoryName`（`AndroidStudio2026.2.2`）末尾；`version` 不以数字开头时改用后者。
    let data_dir_version = field("dataDirectoryName").and_then(|dir| {
        let at = dir.find(|c: char| c.is_ascii_digit())?;
        let tail = &dir[at..];
        tail.chars().all(|c| c.is_ascii_digit() || c == '.').then(|| tail.to_string())
    });
    let version = match field("version") {
        Some(version) if version.starts_with(|c: char| c.is_ascii_digit()) => Some(version),
        other => data_dir_version.or(other),
    };
    ProductInfo {
        name: field("name"),
        version,
        build_number: field("buildNumber"),
        product_code: field("productCode"),
    }
}

/// `243.21565.193` → `[243, 21565, 193]`；容忍 `IU-243.1` 前缀与非数字段（视为 0）。
fn build_key(build: &str) -> Vec<u64> {
    let trimmed = build
        .split_once('-')
        .filter(|(prefix, _)| prefix.chars().all(|c| c.is_ascii_alphabetic()))
        .map_or(build, |(_, rest)| rest);
    trimmed
        .split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0))
        .collect()
}

fn compare_builds(a: &Option<String>, b: &Option<String>) -> Ordering {
    match (a, b) {
        (Some(a), Some(b)) => build_key(a).cmp(&build_key(b)),
        (Some(_), None) => Ordering::Greater,
        (None, Some(_)) => Ordering::Less,
        (None, None) => Ordering::Equal,
    }
}

/// 按可执行路径去重；产品按产品表顺序，同产品按 buildNumber 降序。
fn sort_and_dedupe(installs: Vec<JbInstall>) -> Vec<JbInstall> {
    let mut seen = HashSet::new();
    let mut unique: Vec<JbInstall> = installs
        .into_iter()
        .filter(|install| seen.insert(install.executable.clone()))
        .collect();
    let order = |product: &JbProduct| {
        PRODUCTS
            .iter()
            .position(|candidate| candidate.id == product.id)
            .unwrap_or(usize::MAX)
    };
    unique.sort_by(|a, b| {
        order(a.product)
            .cmp(&order(b.product))
            .then_with(|| compare_builds(&b.build_number, &a.build_number))
            .then_with(|| a.executable.cmp(&b.executable))
    });
    unique
}

fn child_dirs(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect();
    out.sort();
    out
}

/// 有界广度遍历：收集名为 `name` 的目录（不再深入），不跟随符号链接。
fn find_named_dirs(root: &Path, name: &str, max_depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut queue = vec![(root.to_path_buf(), 0usize)];
    let mut visited = 0usize;
    while let Some((dir, depth)) = queue.pop() {
        if depth >= max_depth {
            continue;
        }
        for child in child_dirs(&dir) {
            visited += 1;
            if visited > MAX_WALK_ENTRIES {
                return out;
            }
            if child.file_name().is_some_and(|value| value == name) {
                out.push(child);
            } else {
                queue.push((child, depth + 1));
            }
        }
    }
    out.sort();
    out
}

/// 有界遍历查找 `.app` 包（不进入包内）。
fn find_app_bundles(root: &Path, max_depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut queue = vec![(root.to_path_buf(), 0usize)];
    let mut visited = 0usize;
    while let Some((dir, depth)) = queue.pop() {
        if depth >= max_depth {
            continue;
        }
        for child in child_dirs(&dir) {
            visited += 1;
            if visited > MAX_WALK_ENTRIES {
                return out;
            }
            if has_extension(&child, "app") {
                out.push(child);
            } else {
                queue.push((child, depth + 1));
            }
        }
    }
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    fn make_exe(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"stub").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn product_info(dir: &Path, name: &str, version: &str, build: &str, code: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(
            dir.join("product-info.json"),
            serde_json::json!({
                "name": name,
                "version": version,
                "buildNumber": build,
                "productCode": code,
            })
            .to_string(),
        )
        .unwrap();
    }

    fn editors(tools: &[DetectedExternalTool]) -> Vec<&DetectedExternalTool> {
        tools
            .iter()
            .filter(|tool| tool.kind == ExternalToolKind::Editor)
            .collect()
    }

    fn canon(path: &Path) -> String {
        dunce::canonicalize(path).unwrap().display().to_string()
    }

    #[test]
    fn android_studio_version_comes_from_data_directory_name() {
        let tmp = TempDir::new("jb-ai-version");
        fs::write(
            tmp.path().join("product-info.json"),
            serde_json::json!({
                "name": "Android Studio",
                "version": "AI-262.10968.63.2622.16730706",
                "buildNumber": "262.10968.63.2622.16730706",
                "productCode": "AI",
                "dataDirectoryName": "AndroidStudio2026.2.2",
            })
            .to_string(),
        )
        .unwrap();
        let info = read_product_info(&tmp.path().join("product-info.json"));
        assert_eq!(info.version.as_deref(), Some("2026.2.2"));
        assert_eq!(info.build_number.as_deref(), Some("262.10968.63.2622.16730706"));

        // 正常的版本号保持不变；dataDirectoryName 不可用时保留原值。
        fs::write(
            tmp.path().join("product-info.json"),
            serde_json::json!({ "name": "DataGrip", "version": "2026.3", "dataDirectoryName": "DataGrip2026.3" }).to_string(),
        )
        .unwrap();
        assert_eq!(read_product_info(&tmp.path().join("product-info.json")).version.as_deref(), Some("2026.3"));
        fs::write(
            tmp.path().join("product-info.json"),
            serde_json::json!({ "name": "Android Studio", "version": "AI-1.2" }).to_string(),
        )
        .unwrap();
        assert_eq!(read_product_info(&tmp.path().join("product-info.json")).version.as_deref(), Some("AI-1.2"));
    }

    #[test]
    fn windows_tree_detects_products_versions_and_both_exe_names() {
        let tmp = TempDir::new("jb-win");
        let local = tmp.path().join("Local");
        let pf = tmp.path().join("ProgramFiles");
        // Programs 下的 IDEA Ultimate（idea64.exe）
        let idea = local.join("Programs").join("IntelliJ IDEA Ultimate");
        make_exe(&idea.join("bin").join("idea64.exe"));
        product_info(&idea, "IntelliJ IDEA", "2026.3", "263.100.5", "IU");
        // Toolbox 旧布局的两个 IDEA 版本（较旧版本）
        let old = local
            .join("JetBrains")
            .join("Toolbox")
            .join("apps")
            .join("IDEA-U")
            .join("ch-0")
            .join("252.1.2");
        make_exe(&old.join("bin").join("idea64.exe"));
        product_info(&old, "IntelliJ IDEA", "2025.2", "252.1.2", "IU");
        // ProgramFiles 下只有 <base>.exe 的 RustRover（命名未知时也要命中）
        let rr = pf.join("JetBrains").join("RustRover 2026.1");
        make_exe(&rr.join("bin").join("rustrover.exe"));
        product_info(&rr, "RustRover", "2026.1", "261.9.9", "RR");
        // Android Studio：无 product-info 时用产品表名
        make_exe(&pf.join("Android").join("Android Studio").join("bin").join("studio64.exe"));
        // DataGrip：version 正常；Android Studio（Programs 下）的 version 是内部构建号，改取 dataDirectoryName
        let dg = local.join("Programs").join("DataGrip");
        make_exe(&dg.join("bin").join("datagrip64.exe"));
        product_info(&dg, "DataGrip", "2026.3", "263.7307.115", "DB");
        // 社区版 IDEA，按 productCode 区分
        let ce = local.join("Programs").join("IntelliJ IDEA Community Edition");
        make_exe(&ce.join("bin").join("idea64.exe"));
        product_info(&ce, "IntelliJ IDEA Community Edition", "2026.3", "263.100.5", "IC");
        // 非 JetBrains 程序不应命中
        make_exe(&local.join("Programs").join("Other").join("bin").join("other.exe"));

        let roots = JbRoots {
            local_app_data: Some(local.clone()),
            program_files: vec![pf.clone()],
            ..JbRoots::default()
        };
        let tools = detect_jetbrains(JbOs::Windows, &roots);
        let eds = editors(&tools);
        let summary: Vec<(&str, &str, bool)> = eds
            .iter()
            .map(|tool| (tool.preset_id.as_str(), tool.name.as_str(), tool.recommended))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("jetbrains-idea", "IntelliJ IDEA 2026.3", true),
                ("jetbrains-idea", "IntelliJ IDEA 2025.2", false),
                ("jetbrains-idea-ce", "IntelliJ IDEA Community Edition 2026.3", true),
                ("jetbrains-rustrover", "RustRover 2026.1", true),
                ("jetbrains-datagrip", "DataGrip 2026.3", true),
                ("jetbrains-android-studio", "Android Studio", true),
            ]
        );
        assert_eq!(eds[0].executable, canon(&idea.join("bin").join("idea64.exe")));
        assert_eq!(eds[0].build_number.as_deref(), Some("263.100.5"));
        assert_eq!(eds[0].version.as_deref(), Some("2026.3"));
        assert_eq!(eds[3].executable, canon(&rr.join("bin").join("rustrover.exe")));
        assert_eq!(eds[0].default_args, EDITOR_ARGS);
        // 每个安装同时提供 diff / merge 预设
        assert_eq!(tools.len(), eds.len() * 3);
        let diff = tools
            .iter()
            .find(|tool| tool.kind == ExternalToolKind::DiffTool && tool.recommended)
            .unwrap();
        assert_eq!(diff.preset_id, "jetbrains-idea-diff");
        assert_eq!(diff.default_args, DIFF_ARGS);
        let merge = tools
            .iter()
            .find(|tool| tool.kind == ExternalToolKind::MergeTool)
            .unwrap();
        assert_eq!(merge.default_args, MERGE_ARGS);
    }

    #[test]
    fn windows_prefers_64_bit_launcher_and_dedupes_path_hits() {
        let tmp = TempDir::new("jb-win-64");
        let local = tmp.path().join("Local");
        let ws = local.join("Programs").join("WebStorm");
        make_exe(&ws.join("bin").join("webstorm64.exe"));
        make_exe(&ws.join("bin").join("webstorm.exe"));
        let roots = JbRoots {
            local_app_data: Some(local),
            // 同一目录经 PATH 再次命中时按可执行路径去重
            path_dirs: vec![ws.join("bin")],
            ..JbRoots::default()
        };
        let tools = detect_jetbrains(JbOs::Windows, &roots);
        let eds = editors(&tools);
        assert_eq!(eds.len(), 1);
        assert!(eds[0].executable.ends_with("webstorm64.exe"), "{}", eds[0].executable);
        assert_eq!(eds[0].name, "WebStorm");
    }

    /// Windows 布局的脚本路径须带盘符或 UNC；非 Windows 宿主的临时目录不满足，
    /// 同等断言见 Linux 语义的 `toolbox_shell_script_is_parsed_as_text_and_untrusted_targets_are_rejected`。
    #[cfg(windows)]
    #[test]
    fn toolbox_cmd_is_parsed_as_text_and_untrusted_targets_are_rejected() {
        let tmp = TempDir::new("jb-toolbox-cmd");
        let local = tmp.path().join("Local");
        let toolbox = local.join("JetBrains").join("Toolbox");
        let scripts = toolbox.join("scripts");
        fs::create_dir_all(&scripts).unwrap();
        // 合法：指向 Toolbox 目录内的 bin\goland64.exe（新布局，未被 apps 扫描覆盖的深度也可经脚本命中）
        let goland = toolbox
            .join("apps")
            .join("a")
            .join("b")
            .join("c")
            .join("d")
            .join("goland");
        make_exe(&goland.join("bin").join("goland64.exe"));
        product_info(&goland, "GoLand", "2026.2", "262.5.5", "GO");
        // 非法：JetBrains 目录之外的同名可执行
        let outside = tmp.path().join("Elsewhere").join("bin").join("clion64.exe");
        make_exe(&outside);
        // 非法：不存在的目标
        let missing = toolbox.join("apps").join("missing").join("bin").join("pycharm64.exe");
        // 非法：位于 JetBrains 目录但不是已知启动器
        let evil = toolbox.join("apps").join("evil").join("bin").join("evil.exe");
        make_exe(&evil);
        // 非法：脚本扩展名
        let bat = toolbox.join("apps").join("bat").join("bin").join("idea.bat");
        make_exe(&bat);
        let marker = tmp.path().join("executed.txt");
        let script = format!(
            "@echo off\r\necho executed > \"{}\"\r\nstart \"\" \"{}\" %*\r\nstart \"\" \"{}\" %*\r\nstart \"\" \"{}\" %*\r\nstart \"\" \"{}\" %*\r\ncall \"{}\" %*\r\n",
            marker.display(),
            goland.join("bin").join("goland64.exe").display(),
            outside.display(),
            missing.display(),
            evil.display(),
            bat.display(),
        );
        fs::write(scripts.join("goland.cmd"), &script).unwrap();
        // 非 .cmd 的脚本在 Windows 布局下忽略
        fs::write(
            scripts.join("clion.txt"),
            format!("\"{}\"", outside.display()),
        )
        .unwrap();

        let roots = JbRoots {
            local_app_data: Some(local),
            ..JbRoots::default()
        };
        let targets = toolbox_script_targets(JbOs::Windows, &roots);
        assert_eq!(targets, vec![dunce::canonicalize(goland.join("bin").join("goland64.exe")).unwrap()]);
        let tools = detect_jetbrains(JbOs::Windows, &roots);
        let eds = editors(&tools);
        assert_eq!(eds.len(), 1);
        assert_eq!(eds[0].name, "GoLand 2026.2");
        // 从不执行脚本：脚本中的 echo 副作用不存在
        assert!(!marker.exists());
    }

    #[test]
    fn parse_script_paths_only_extracts_quoted_absolute_paths() {
        let text = "@echo off\r\nstart \"\" \"C:\\JB\\bin\\idea64.exe\" %*\r\nset X=\"relative\\idea64.exe\"\r\n\"%LOCALAPPDATA%\\x\\idea64.exe\"\r\n";
        let found = parse_script_paths(JbOs::Windows, text);
        assert_eq!(found, vec![PathBuf::from("C:\\JB\\bin\\idea64.exe")]);
        let sh = "#!/bin/bash\nexec \"/home/u/.local/share/JetBrains/Toolbox/apps/idea/bin/idea.sh\" \"$@\"\n";
        let found = parse_script_paths(JbOs::Linux, sh);
        assert_eq!(
            found,
            vec![PathBuf::from("/home/u/.local/share/JetBrains/Toolbox/apps/idea/bin/idea.sh")]
        );
    }

    #[test]
    fn macos_tree_detects_app_bundles_and_community_edition() {
        let tmp = TempDir::new("jb-mac");
        let apps = tmp.path().join("Applications");
        let home = tmp.path().join("home");
        let idea = apps.join("IntelliJ IDEA.app").join("Contents");
        make_exe(&idea.join("MacOS").join("idea"));
        product_info(&idea.join("Resources"), "IntelliJ IDEA", "2026.3", "263.1.1", "IU");
        // 名称前缀最长匹配：无 product-info 也识别为 CE
        let ce = apps.join("IntelliJ IDEA CE.app").join("Contents");
        make_exe(&ce.join("MacOS").join("idea"));
        // ~/Applications/JetBrains Toolbox 下的 PyCharm
        let py = home
            .join("Applications")
            .join("JetBrains Toolbox")
            .join("PyCharm Professional Edition.app")
            .join("Contents");
        make_exe(&py.join("MacOS").join("pycharm"));
        product_info(&py.join("Resources"), "PyCharm", "2026.1", "261.2.2", "PY");
        // Android Studio
        let studio = apps.join("Android Studio.app").join("Contents");
        make_exe(&studio.join("MacOS").join("studio"));
        // 缺启动器的包被丢弃
        fs::create_dir_all(apps.join("CLion.app").join("Contents").join("MacOS")).unwrap();
        // 无关应用
        make_exe(&apps.join("Safari.app").join("Contents").join("MacOS").join("Safari"));

        let roots = JbRoots {
            home: Some(home),
            mac_app_dirs: vec![apps],
            ..JbRoots::default()
        };
        let tools = detect_jetbrains(JbOs::MacOs, &roots);
        let summary: Vec<(String, String)> = editors(&tools)
            .iter()
            .map(|tool| (tool.preset_id.clone(), tool.name.clone()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("jetbrains-idea".to_string(), "IntelliJ IDEA 2026.3".to_string()),
                ("jetbrains-idea-ce".to_string(), "IntelliJ IDEA CE".to_string()),
                ("jetbrains-pycharm".to_string(), "PyCharm 2026.1".to_string()),
                ("jetbrains-android-studio".to_string(), "Android Studio".to_string()),
            ]
        );
        assert!(editors(&tools)[0].executable.ends_with("idea"));
    }

    #[test]
    fn linux_tree_detects_toolbox_opt_scripts_and_snap() {
        let tmp = TempDir::new("jb-linux");
        let home = tmp.path().join("home");
        let opt = tmp.path().join("opt");
        let snap = tmp.path().join("snap");
        let toolbox = home
            .join(".local")
            .join("share")
            .join("JetBrains")
            .join("Toolbox");
        // Toolbox 新布局 CLion，两版本
        let clion_new = toolbox.join("apps").join("clion");
        make_exe(&clion_new.join("bin").join("clion.sh"));
        product_info(&clion_new, "CLion", "2026.3", "263.10.1", "CL");
        let clion_old = toolbox.join("apps").join("clion-2025");
        make_exe(&clion_old.join("bin").join("clion.sh"));
        product_info(&clion_old, "CLion", "2025.3", "253.99.1", "CL");
        // /opt 下的 PyCharm CE（无 productCode，按目录名区分）
        let py = opt.join("pycharm-community-2026.1");
        make_exe(&py.join("bin").join("pycharm.sh"));
        // snap 的 PhpStorm
        make_exe(&snap.join("bin").join("phpstorm"));
        let php = snap.join("phpstorm").join("current");
        make_exe(&php.join("bin").join("phpstorm.sh"));
        product_info(&php, "PhpStorm", "2026.2", "262.1.1", "PS");
        // Toolbox 脚本指向 apps 深层目录下的 Rider
        let rider = toolbox
            .join("apps")
            .join("x")
            .join("y")
            .join("z")
            .join("w")
            .join("rider");
        make_exe(&rider.join("bin").join("rider.sh"));
        fs::create_dir_all(toolbox.join("scripts")).unwrap();
        fs::write(
            toolbox.join("scripts").join("rider"),
            format!(
                "#!/bin/sh\nexec \"{}\" \"$@\"\nexec \"/usr/bin/rider.sh\"\n",
                rider.join("bin").join("rider.sh").display()
            ),
        )
        .unwrap();

        let roots = JbRoots {
            home: Some(home),
            opt_dir: Some(opt),
            snap_dir: Some(snap),
            ..JbRoots::default()
        };
        let tools = detect_jetbrains(JbOs::Linux, &roots);
        let summary: Vec<(String, String, bool)> = editors(&tools)
            .iter()
            .map(|tool| (tool.preset_id.clone(), tool.name.clone(), tool.recommended))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("jetbrains-pycharm-ce".to_string(), "PyCharm CE".to_string(), true),
                ("jetbrains-clion".to_string(), "CLion 2026.3".to_string(), true),
                ("jetbrains-clion".to_string(), "CLion 2025.3".to_string(), false),
                ("jetbrains-rider".to_string(), "Rider".to_string(), true),
                ("jetbrains-phpstorm".to_string(), "PhpStorm 2026.2".to_string(), true),
            ]
        );
        // snap 保留不含 revision 的 current 路径
        let php_tool = editors(&tools)
            .into_iter()
            .find(|tool| tool.preset_id == "jetbrains-phpstorm")
            .unwrap();
        assert_eq!(php_tool.executable, php.join("bin").join("phpstorm.sh").display().to_string());
    }

    #[test]
    fn toolbox_shell_script_is_parsed_as_text_and_untrusted_targets_are_rejected() {
        let tmp = TempDir::new("jb-toolbox-sh");
        let home = tmp.path().join("home");
        let toolbox = home.join(".local").join("share").join("JetBrains").join("Toolbox");
        let scripts = toolbox.join("scripts");
        fs::create_dir_all(&scripts).unwrap();
        // 合法：Toolbox 目录内、超出 apps 扫描深度的 GoLand
        let goland = toolbox.join("apps").join("a").join("b").join("c").join("d").join("goland");
        make_exe(&goland.join("bin").join("goland.sh"));
        product_info(&goland, "GoLand", "2026.2", "262.5.5", "GO");
        // 非法：JetBrains 目录之外、无 product-info 的同名启动器
        let outside = tmp.path().join("Elsewhere").join("bin").join("clion.sh");
        make_exe(&outside);
        // 非法：不存在的目标
        let missing = toolbox.join("apps").join("missing").join("bin").join("pycharm.sh");
        // 非法：位于 JetBrains 目录但不是已知启动器
        let evil = toolbox.join("apps").join("evil").join("bin").join("evil.sh");
        make_exe(&evil);
        // 非法：已知启动器但不在 bin 目录
        let not_bin = toolbox.join("apps").join("nb").join("tools").join("rider.sh");
        make_exe(&not_bin);
        let marker = tmp.path().join("executed.txt");
        let script = format!(
            "#!/bin/sh\necho executed > \"{}\"\nexec \"{}\" \"$@\"\nexec \"{}\"\nexec \"{}\"\nexec \"{}\"\nexec \"{}\"\n",
            marker.display(),
            goland.join("bin").join("goland.sh").display(),
            outside.display(),
            missing.display(),
            evil.display(),
            not_bin.display(),
        );
        fs::write(scripts.join("goland"), &script).unwrap();

        let roots = JbRoots {
            home: Some(home),
            ..JbRoots::default()
        };
        let targets = toolbox_script_targets(JbOs::Linux, &roots);
        assert_eq!(targets, vec![dunce::canonicalize(goland.join("bin").join("goland.sh")).unwrap()]);
        let tools = detect_jetbrains(JbOs::Linux, &roots);
        let eds = editors(&tools);
        assert_eq!(eds.len(), 1);
        assert_eq!(eds[0].name, "GoLand 2026.2");
        assert!(!marker.exists());
    }

    #[test]
    fn toolbox_script_targets_outside_jetbrains_dirs_need_matching_product_info() {
        let tmp = TempDir::new("jb-toolbox-custom");
        let home = tmp.path().join("home");
        let toolbox = home.join(".local").join("share").join("JetBrains").join("Toolbox");
        let scripts = toolbox.join("scripts");
        fs::create_dir_all(&scripts).unwrap();
        // Toolbox 安装位置被改到自定义目录：product-info 与启动器一致 → 接受
        let custom = tmp.path().join("D").join("JetBrains").join("idea");
        make_exe(&custom.join("bin").join("idea.sh"));
        product_info(&custom, "IntelliJ IDEA", "2026.3", "263.1.1", "IU");
        // productCode 与启动器不一致 → 拒绝
        let mismatch = tmp.path().join("D").join("other").join("webstorm");
        make_exe(&mismatch.join("bin").join("webstorm.sh"));
        product_info(&mismatch, "PyCharm", "2026.1", "261.1.1", "PY");
        // 未知 productCode → 拒绝
        let unknown = tmp.path().join("D").join("unknown").join("clion");
        make_exe(&unknown.join("bin").join("clion.sh"));
        product_info(&unknown, "Foo", "1", "1.1", "ZZ");
        fs::write(
            scripts.join("idea"),
            format!(
                "#!/bin/sh\nexec \"{}\" \"$@\"\nexec \"{}\"\nexec \"{}\"\n",
                custom.join("bin").join("idea.sh").display(),
                mismatch.join("bin").join("webstorm.sh").display(),
                unknown.join("bin").join("clion.sh").display(),
            ),
        )
        .unwrap();
        let roots = JbRoots {
            home: Some(home),
            ..JbRoots::default()
        };
        let targets = toolbox_script_targets(JbOs::Linux, &roots);
        assert_eq!(targets, vec![dunce::canonicalize(custom.join("bin").join("idea.sh")).unwrap()]);
        let eds: Vec<String> = editors(&detect_jetbrains(JbOs::Linux, &roots))
            .iter()
            .map(|tool| tool.name.clone())
            .collect();
        assert_eq!(eds, vec!["IntelliJ IDEA 2026.3".to_string()]);
    }

    #[test]
    fn windows_registry_paths_find_custom_install_dirs() {
        let tmp = TempDir::new("jb-win-reg");
        // 独立安装器装到自定义目录、未加入 PATH：只能经注册表命中
        let idea = tmp.path().join("Tools").join("IDEA 2026.3");
        make_exe(&idea.join("bin").join("idea64.exe"));
        product_info(&idea, "IntelliJ IDEA", "2026.3", "263.100.5", "IU");
        // Uninstall DisplayIcon 给出的启动器路径
        let rr = tmp.path().join("rr");
        make_exe(&rr.join("bin").join("rustrover64.exe"));
        product_info(&rr, "RustRover", "2026.1", "261.9.9", "RR");
        // 不存在的注册表目录被忽略
        let gone = tmp.path().join("Gone");

        let without = detect_jetbrains(JbOs::Windows, &JbRoots::default());
        assert!(without.is_empty());
        let roots = JbRoots {
            registry_paths: vec![idea.clone(), rr.join("bin").join("rustrover64.exe"), gone],
            ..JbRoots::default()
        };
        let tools = detect_jetbrains(JbOs::Windows, &roots);
        let summary: Vec<(String, String)> = editors(&tools)
            .iter()
            .map(|tool| (tool.preset_id.clone(), tool.executable.clone()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("jetbrains-idea".to_string(), canon(&idea.join("bin").join("idea64.exe"))),
                ("jetbrains-rustrover".to_string(), canon(&rr.join("bin").join("rustrover64.exe"))),
            ]
        );
    }

    #[test]
    fn launcher_dir_reports_every_product_it_contains() {
        let tmp = TempDir::new("jb-multi");
        let shared = tmp.path().join("shims").join("bin");
        make_exe(&shared.join("webstorm64.exe"));
        make_exe(&shared.join("goland64.exe"));
        make_exe(&shared.join("goland.exe"));
        let roots = JbRoots {
            path_dirs: vec![shared],
            ..JbRoots::default()
        };
        let names: Vec<String> = editors(&detect_jetbrains(JbOs::Windows, &roots))
            .iter()
            .map(|tool| tool.executable.clone())
            .collect();
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(names[0].ends_with("webstorm64.exe"));
        assert!(names[1].ends_with("goland64.exe"));
    }

    #[test]
    fn linux_path_skips_toolbox_scripts_and_launchers_without_product_info() {
        let tmp = TempDir::new("jb-linux-path");
        let home = tmp.path().join("home");
        let toolbox = home.join(".local").join("share").join("JetBrains").join("Toolbox");
        let scripts = toolbox.join("scripts");
        let idea = toolbox.join("apps").join("intellij-idea");
        make_exe(&idea.join("bin").join("idea.sh"));
        product_info(&idea, "IntelliJ IDEA", "2026.3", "263.1.1", "IU");
        // Toolbox scripts 目录中的 `idea` 是 shell 脚本（只经文本解析）
        make_exe(&scripts.join("idea"));
        fs::write(
            scripts.join("idea"),
            format!("#!/bin/sh\nexec \"{}\" \"$@\"\n", idea.join("bin").join("idea.sh").display()),
        )
        .unwrap();
        // /usr/local/bin 下的命令行启动脚本：安装根目录没有 product-info
        let usr_bin = tmp.path().join("usr").join("local").join("bin");
        make_exe(&usr_bin.join("pycharm"));
        // PATH 中真实安装的 bin 目录（带 product-info）仍被识别
        let ws = tmp.path().join("ws");
        make_exe(&ws.join("bin").join("webstorm.sh"));
        product_info(&ws, "WebStorm", "2026.1", "261.1.1", "WS");
        let roots = JbRoots {
            home: Some(home),
            path_dirs: vec![scripts.clone(), usr_bin, ws.join("bin")],
            ..JbRoots::default()
        };
        let tools = detect_jetbrains(JbOs::Linux, &roots);
        let summary: Vec<(String, String)> = editors(&tools)
            .iter()
            .map(|tool| (tool.preset_id.clone(), tool.executable.clone()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("jetbrains-idea".to_string(), canon(&idea.join("bin").join("idea.sh"))),
                ("jetbrains-webstorm".to_string(), canon(&ws.join("bin").join("webstorm.sh"))),
            ]
        );
    }

    #[test]
    fn build_numbers_sort_numerically_descending() {
        let product = &PRODUCTS[2];
        let mk = |build: Option<&str>, path: &str| JbInstall {
            product,
            executable: PathBuf::from(path),
            display_name: String::new(),
            version: None,
            build_number: build.map(str::to_string),
            has_product_info: false,
        };
        let sorted = sort_and_dedupe(vec![
            mk(Some("243.9.1"), "a"),
            mk(None, "b"),
            mk(Some("243.10.0"), "c"),
            mk(Some("WS-251.1"), "d"),
            mk(Some("243.10.0"), "c"),
        ]);
        let order: Vec<String> = sorted
            .iter()
            .map(|install| install.executable.display().to_string())
            .collect();
        assert_eq!(order, vec!["d", "c", "a", "b"]);
    }

    #[test]
    fn preset_product_names_resolve_for_all_kinds() {
        assert_eq!(preset_product_name("jetbrains-idea"), Some("IntelliJ IDEA"));
        assert_eq!(preset_product_name("jetbrains-rider-merge"), Some("Rider"));
        assert_eq!(preset_product_name("jetbrains-unknown"), None);
        assert_eq!(preset_product_name("idea"), None);
    }
}
