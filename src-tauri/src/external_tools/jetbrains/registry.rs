//! R12：Windows 注册表只读探测 JetBrains 安装位置。
//!
//! 覆盖独立安装器装到自定义目录且未加入 PATH 的 IDE：
//! - `SOFTWARE\JetBrains\<产品>\<build>` 默认值（安装目录）；
//! - `SOFTWARE\Android Studio` 的 `Path`；
//! - `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*` 中发布者为 JetBrains
//!   或名称为 Android Studio 的条目的 `InstallLocation` / `DisplayIcon`。
//!
//! 读取逻辑放在 [`RegistrySource`] 之后，测试以假数据注入，不访问真实注册表。
//! 真实来源只以 `KEY_READ` 打开键，句柄由 RAII 保证关闭；从不执行任何程序。

// 非 Windows 平台没有注册表：收集逻辑只在 Windows 与测试中使用。
#![cfg_attr(not(windows), allow(dead_code))]

use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// 注册表根与视图（64 位 / 32 位重定向视图分开枚举）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RegRoot {
    LocalMachine64,
    LocalMachine32,
    CurrentUser,
}

const ROOTS: [RegRoot; 3] = [RegRoot::LocalMachine64, RegRoot::LocalMachine32, RegRoot::CurrentUser];

const JETBRAINS_KEY: &str = r"SOFTWARE\JetBrains";
const ANDROID_STUDIO_KEY: &str = r"SOFTWARE\Android Studio";
const UNINSTALL_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";

/// 每个键最多枚举的子键数，防止异常注册表拖慢探测。
pub const MAX_SUBKEYS: usize = 4096;
/// 字符串值的最大长度（UTF-16 单元）。
pub const MAX_VALUE_CHARS: usize = 4096;
/// 产出路径上限。
const MAX_PATHS: usize = 256;

/// 只读注册表来源。
pub trait RegistrySource {
    /// 列出子键名（不存在或无权限时为空）。
    fn subkeys(&self, root: RegRoot, path: &str) -> Vec<String>;
    /// 读取字符串值（`REG_SZ` / `REG_EXPAND_SZ`）；`name` 为空表示默认值。
    fn string_value(&self, root: RegRoot, path: &str, name: &str) -> Option<String>;
}

/// 从注册表来源收集 JetBrains / Android Studio 的候选路径（安装目录或启动器路径），已去重。
pub fn registry_install_paths(source: &dyn RegistrySource) -> Vec<PathBuf> {
    let mut raw = Vec::new();
    for root in ROOTS {
        for product in source.subkeys(root, JETBRAINS_KEY).into_iter().take(MAX_SUBKEYS) {
            let product_key = format!(r"{JETBRAINS_KEY}\{product}");
            // 部分安装器直接在产品键写默认值。
            raw.extend(source.string_value(root, &product_key, ""));
            for build in source.subkeys(root, &product_key).into_iter().take(MAX_SUBKEYS) {
                raw.extend(source.string_value(root, &format!(r"{product_key}\{build}"), ""));
            }
        }
        raw.extend(source.string_value(root, ANDROID_STUDIO_KEY, "Path"));
        for entry in source.subkeys(root, UNINSTALL_KEY).into_iter().take(MAX_SUBKEYS) {
            let key = format!(r"{UNINSTALL_KEY}\{entry}");
            let publisher = source.string_value(root, &key, "Publisher").unwrap_or_default();
            let display = source.string_value(root, &key, "DisplayName").unwrap_or_default();
            if !is_jetbrains_entry(&publisher, &display) {
                continue;
            }
            raw.extend(source.string_value(root, &key, "InstallLocation"));
            raw.extend(source.string_value(root, &key, "DisplayIcon"));
        }
    }
    let mut seen = HashSet::new();
    raw.iter()
        .filter_map(|value| normalize_registry_path(value))
        .filter(|path| seen.insert(path.to_string_lossy().to_ascii_lowercase()))
        .take(MAX_PATHS)
        .collect()
}

fn is_jetbrains_entry(publisher: &str, display_name: &str) -> bool {
    publisher.to_ascii_lowercase().contains("jetbrains")
        || display_name.trim_start().to_ascii_lowercase().starts_with("android studio")
}

/// 规范化注册表字符串：去引号、去 `DisplayIcon` 的 `,<图标序号>` 后缀；
/// 只接受带盘符或 UNC 的绝对路径，拒绝控制字符与未展开的环境变量。
pub fn normalize_registry_path(raw: &str) -> Option<PathBuf> {
    let mut value = raw.trim();
    if let Some((head, tail)) = value.rsplit_once(',') {
        let tail = tail.trim();
        if !tail.is_empty() && tail.trim_start_matches('-').chars().all(|c| c.is_ascii_digit()) {
            value = head.trim();
        }
    }
    let value = value.trim_matches('"').trim();
    if value.is_empty()
        || value.len() > MAX_VALUE_CHARS
        || value.chars().any(|c| c.is_control() || c == '%' || c == '"')
    {
        return None;
    }
    let bytes = value.as_bytes();
    let drive = bytes.len() > 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    if !drive && !value.starts_with(r"\\") && !Path::new(value).is_absolute() {
        return None;
    }
    Some(PathBuf::from(value.trim_end_matches(['\\', '/'])))
}

/// 把注册表候选路径展开为待检查的启动器目录：
/// `…\bin\idea64.exe` → `…\bin`；安装目录 → `<dir>\bin`（目录本身名为 `bin` 时取自身）。
pub fn registry_bin_dirs(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for path in paths {
        let is_exe = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
        if is_exe {
            if let Some(parent) = path.parent() {
                out.push(parent.to_path_buf());
            }
        } else if path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("bin"))
        {
            out.push(path.clone());
        } else {
            out.push(path.join("bin"));
        }
    }
    out
}

/// 当前平台的真实注册表路径（非 Windows 为空）。
pub fn system_registry_paths() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        registry_install_paths(&win::WinRegistry)
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(windows)]
mod win {
    use super::{RegRoot, RegistrySource, MAX_SUBKEYS, MAX_VALUE_CHARS};
    use std::ptr;
    use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY, RRF_RT_REG_SZ,
    };

    pub struct WinRegistry;

    /// 只读打开的键句柄，离开作用域即关闭。
    struct OpenKey(HKEY);

    impl Drop for OpenKey {
        fn drop(&mut self) {
            // SAFETY: 句柄由 RegOpenKeyExW 成功返回且只在此处关闭一次。
            unsafe {
                RegCloseKey(self.0);
            }
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn open(root: RegRoot, path: &str) -> Option<OpenKey> {
        let (hive, view) = match root {
            RegRoot::LocalMachine64 => (HKEY_LOCAL_MACHINE, KEY_WOW64_64KEY),
            RegRoot::LocalMachine32 => (HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY),
            RegRoot::CurrentUser => (HKEY_CURRENT_USER, 0),
        };
        let path = wide(path);
        let mut key: HKEY = ptr::null_mut();
        // SAFETY: path 为以 0 结尾的 UTF-16；key 为有效输出指针；只请求 KEY_READ。
        let status = unsafe { RegOpenKeyExW(hive, path.as_ptr(), 0, KEY_READ | view, &mut key) };
        (status == ERROR_SUCCESS && !key.is_null()).then_some(OpenKey(key))
    }

    impl RegistrySource for WinRegistry {
        fn subkeys(&self, root: RegRoot, path: &str) -> Vec<String> {
            let Some(key) = open(root, path) else {
                return Vec::new();
            };
            let mut out = Vec::new();
            // 注册表键名最长 255 个字符。
            let mut buf = [0u16; 256];
            for index in 0..MAX_SUBKEYS as u32 {
                let mut len = buf.len() as u32;
                // SAFETY: buf/len 描述同一可写缓冲区；其余可选参数传空指针。
                let status = unsafe {
                    RegEnumKeyExW(
                        key.0,
                        index,
                        buf.as_mut_ptr(),
                        &mut len,
                        ptr::null(),
                        ptr::null_mut(),
                        ptr::null_mut(),
                        ptr::null_mut(),
                    )
                };
                if status == ERROR_MORE_DATA {
                    continue;
                }
                if status != ERROR_SUCCESS {
                    break;
                }
                let len = (len as usize).min(buf.len());
                out.push(String::from_utf16_lossy(&buf[..len]));
            }
            out
        }

        fn string_value(&self, root: RegRoot, path: &str, name: &str) -> Option<String> {
            let key = open(root, path)?;
            let name = wide(name);
            let mut bytes: u32 = 0;
            // SAFETY: 先以空缓冲区查询所需字节数。
            let status = unsafe {
                RegGetValueW(
                    key.0,
                    ptr::null(),
                    name.as_ptr(),
                    RRF_RT_REG_SZ,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    &mut bytes,
                )
            };
            if status != ERROR_SUCCESS || bytes == 0 || bytes as usize > (MAX_VALUE_CHARS + 1) * 2 {
                return None;
            }
            let mut buf = vec![0u16; (bytes as usize).div_ceil(2)];
            let mut size = (buf.len() * 2) as u32;
            // SAFETY: buf 为 size 字节的可写缓冲区；RRF_RT_REG_SZ 保证结果以 0 结尾。
            let status = unsafe {
                RegGetValueW(
                    key.0,
                    ptr::null(),
                    name.as_ptr(),
                    RRF_RT_REG_SZ,
                    ptr::null_mut(),
                    buf.as_mut_ptr().cast(),
                    &mut size,
                )
            };
            if status != ERROR_SUCCESS {
                return None;
            }
            let units = ((size as usize) / 2).min(buf.len());
            let end = buf[..units].iter().position(|unit| *unit == 0).unwrap_or(units);
            Some(String::from_utf16_lossy(&buf[..end]))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct FakeRegistry {
        keys: HashMap<(RegRoot, String), Vec<String>>,
        values: HashMap<(RegRoot, String, String), String>,
    }

    impl FakeRegistry {
        fn key(&mut self, root: RegRoot, path: &str, children: &[&str]) {
            self.keys.insert(
                (root, path.to_string()),
                children.iter().map(|child| (*child).to_string()).collect(),
            );
        }
        fn value(&mut self, root: RegRoot, path: &str, name: &str, data: &str) {
            self.values
                .insert((root, path.to_string(), name.to_string()), data.to_string());
        }
    }

    impl RegistrySource for FakeRegistry {
        fn subkeys(&self, root: RegRoot, path: &str) -> Vec<String> {
            self.keys.get(&(root, path.to_string())).cloned().unwrap_or_default()
        }
        fn string_value(&self, root: RegRoot, path: &str, name: &str) -> Option<String> {
            self.values
                .get(&(root, path.to_string(), name.to_string()))
                .cloned()
        }
    }

    #[test]
    fn collects_jetbrains_android_and_uninstall_entries() {
        let mut reg = FakeRegistry::default();
        reg.key(RegRoot::LocalMachine64, JETBRAINS_KEY, &["IntelliJ IDEA", "GoLand"]);
        reg.key(
            RegRoot::LocalMachine64,
            r"SOFTWARE\JetBrains\IntelliJ IDEA",
            &["263.100.5"],
        );
        reg.value(
            RegRoot::LocalMachine64,
            r"SOFTWARE\JetBrains\IntelliJ IDEA\263.100.5",
            "",
            r"D:\Tools\IDEA 2026.3",
        );
        // 32 位视图中的 GoLand 产品键直接带默认值（重复项去重）
        reg.key(RegRoot::LocalMachine32, JETBRAINS_KEY, &["GoLand"]);
        reg.value(
            RegRoot::LocalMachine32,
            r"SOFTWARE\JetBrains\GoLand",
            "",
            r"E:\go\GoLand\",
        );
        reg.value(RegRoot::LocalMachine64, ANDROID_STUDIO_KEY, "Path", r"F:\Android Studio");
        reg.key(
            RegRoot::CurrentUser,
            UNINSTALL_KEY,
            &["RustRover 2026.1", "Other App", "Android Studio"],
        );
        let rr = format!(r"{UNINSTALL_KEY}\RustRover 2026.1");
        reg.value(RegRoot::CurrentUser, &rr, "Publisher", "JetBrains s.r.o.");
        reg.value(RegRoot::CurrentUser, &rr, "InstallLocation", r"G:\rr");
        reg.value(RegRoot::CurrentUser, &rr, "DisplayIcon", r#""G:\rr\bin\rustrover64.exe",0"#);
        let other = format!(r"{UNINSTALL_KEY}\Other App");
        reg.value(RegRoot::CurrentUser, &other, "Publisher", "Someone");
        reg.value(RegRoot::CurrentUser, &other, "InstallLocation", r"H:\other");
        let studio = format!(r"{UNINSTALL_KEY}\Android Studio");
        reg.value(RegRoot::CurrentUser, &studio, "DisplayName", "Android Studio");
        reg.value(RegRoot::CurrentUser, &studio, "Publisher", "Google LLC");
        reg.value(RegRoot::CurrentUser, &studio, "InstallLocation", r"f:\android studio");

        let paths: Vec<String> = registry_install_paths(&reg)
            .iter()
            .map(|path| path.display().to_string())
            .collect();
        assert_eq!(
            paths,
            vec![
                r"D:\Tools\IDEA 2026.3",
                r"F:\Android Studio",
                r"E:\go\GoLand",
                r"G:\rr",
                r"G:\rr\bin\rustrover64.exe",
            ]
        );
    }

    #[test]
    fn normalize_rejects_relative_env_and_control_values() {
        assert_eq!(normalize_registry_path(r#""C:\JB\bin\idea64.exe",0"#), Some(PathBuf::from(r"C:\JB\bin\idea64.exe")));
        assert_eq!(normalize_registry_path(r"\\server\share\IDEA"), Some(PathBuf::from(r"\\server\share\IDEA")));
        assert_eq!(normalize_registry_path(r"C:\Program Files\A, B"), Some(PathBuf::from(r"C:\Program Files\A, B")));
        assert_eq!(normalize_registry_path(r"relative\idea"), None);
        assert_eq!(normalize_registry_path(r"%ProgramFiles%\JetBrains"), None);
        assert_eq!(normalize_registry_path("C:\\a\nb"), None);
        assert_eq!(normalize_registry_path("  "), None);
    }

    /// 依赖 Windows 路径语义（`\\` 为分隔符）。
    #[cfg(windows)]
    #[test]
    fn bin_dirs_from_install_dirs_and_launchers() {
        let paths = vec![
            PathBuf::from(r"C:\JB\IDEA"),
            PathBuf::from(r"C:\JB\IDEA\bin"),
            PathBuf::from(r"C:\JB\RR\bin\rustrover64.exe"),
        ];
        let dirs = registry_bin_dirs(&paths);
        assert_eq!(dirs[0], PathBuf::from(r"C:\JB\IDEA").join("bin"));
        assert_eq!(dirs[1], PathBuf::from(r"C:\JB\IDEA\bin"));
        assert_eq!(dirs[2], PathBuf::from(r"C:\JB\RR\bin"));
    }
}
