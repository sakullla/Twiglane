use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "state path has no parent"))?;
    fs::create_dir_all(parent)?;
    let tmp = temp_path(path);
    let write_result = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok::<(), io::Error>(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    // 只有替换前目标确实存在、替换失败后又不见了，临时文件才是仅存的内容；
    // 首次创建（目标原本不存在）失败时照旧删除临时文件，不留下来历不明的未跟踪文件。
    let target_existed = fs::symlink_metadata(path).is_ok();
    if let Err(error) = replace_file(&tmp, path) {
        return Err(discard_failed_replacement(
            &tmp,
            path,
            target_existed,
            error,
        ));
    }
    sync_dir(parent);
    Ok(())
}

/// 流式原子写入：内容边生成边写进目标目录里的隐藏临时文件（`.name.<pid>.<seq>.tmp`），
/// `commit` 时 flush + `sync_all` 后整体替换目标；未 `commit` 就丢弃（取消、失败、panic）时
/// 删除临时文件，目标保持原样。内存占用只有一个写缓冲，与内容规模无关。
pub struct StreamingAtomicFile {
    target: PathBuf,
    tmp: PathBuf,
    writer: Option<BufWriter<File>>,
    bytes: u64,
}

const STREAMING_BUFFER_BYTES: usize = 256 * 1024;

impl StreamingAtomicFile {
    /// 在目标所在目录创建临时文件。目标的父目录必须已存在（不替调用方创建目录）。
    pub fn create(target: &Path) -> io::Result<Self> {
        let parent = target.parent().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "target path has no parent")
        })?;
        if !parent.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "target directory does not exist",
            ));
        }
        let tmp = temp_path(target);
        let file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        Ok(Self {
            target: target.to_path_buf(),
            tmp,
            writer: Some(BufWriter::with_capacity(STREAMING_BUFFER_BYTES, file)),
            bytes: 0,
        })
    }

    /// 正在写入的临时文件路径（测试与诊断用）。
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn temp_path(&self) -> &Path {
        &self.tmp
    }

    /// 已写入的字节数。
    pub fn bytes_written(&self) -> u64 {
        self.bytes
    }

    /// 落盘并替换目标。失败时临时文件的去留与 `atomic_write` 相同。
    pub fn commit(mut self) -> io::Result<()> {
        let writer = self
            .writer
            .take()
            .ok_or_else(|| io::Error::other("streaming file already closed"))?;
        let file = match writer.into_inner() {
            Ok(file) => file,
            Err(error) => {
                let _ = fs::remove_file(&self.tmp);
                return Err(error.into_error());
            }
        };
        if let Err(error) = file.sync_all() {
            drop(file);
            let _ = fs::remove_file(&self.tmp);
            return Err(error);
        }
        drop(file);
        let target_existed = fs::symlink_metadata(&self.target).is_ok();
        let tmp = std::mem::take(&mut self.tmp);
        if let Err(error) = replace_file(&tmp, &self.target) {
            return Err(discard_failed_replacement(
                &tmp,
                &self.target,
                target_existed,
                error,
            ));
        }
        if let Some(parent) = self.target.parent() {
            sync_dir(parent);
        }
        Ok(())
    }
}

impl Write for StreamingAtomicFile {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let writer = self
            .writer
            .as_mut()
            .ok_or_else(|| io::Error::other("streaming file already closed"))?;
        let written = writer.write(buf)?;
        self.bytes += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        match self.writer.as_mut() {
            Some(writer) => writer.flush(),
            None => Ok(()),
        }
    }
}

impl Drop for StreamingAtomicFile {
    fn drop(&mut self) {
        // 未 commit：先关闭句柄（Windows 不能删除打开中的文件），再删临时文件。
        // 写缓冲里剩余的内容没有意义，直接丢弃，不再 flush。
        if let Some(writer) = self.writer.take() {
            let (file, _) = writer.into_parts();
            drop(file);
            let _ = fs::remove_file(&self.tmp);
        }
    }
}

/// 替换失败后的清理。目标仍在、或目标本来就不存在时删除临时文件，原状态保持不变；
/// 目标替换前存在而现在已经不存在时，保留磁盘上可能仅存的临时文件。
fn discard_failed_replacement(
    tmp: &Path,
    target: &Path,
    target_existed: bool,
    error: io::Error,
) -> io::Error {
    match fs::symlink_metadata(target) {
        Err(missing) if target_existed && missing.kind() == io::ErrorKind::NotFound => io::Error::new(
            error.kind(),
            format!(
                "replace failed after the original file was removed; new content kept at {}: {error}",
                tmp.display()
            ),
        ),
        _ => {
            let _ = fs::remove_file(tmp);
            error
        }
    }
}

fn temp_path(path: &Path) -> PathBuf {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    parent.join(format!(".{name}.{}.{seq}.tmp", std::process::id()))
}

fn sync_dir(parent: &Path) {
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
}

#[cfg(unix)]
fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}

#[cfg(windows)]
fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    let src: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    let ok = unsafe {
        MoveFileExW(
            src.as_ptr(),
            dst.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 原子写入要么完整替换，要么保留原文件且不留临时文件。
    #[test]
    fn atomic_writes_replace_fully_or_leave_no_trace() {
        crate::test_support::steps![
            replaces_existing_file_and_removes_temp,
            failed_replace_drops_temp_only_while_the_original_still_exists,
            streaming_file_replaces_target_only_on_commit,
            streaming_file_dropped_without_commit_leaves_no_trace,
            streaming_file_failures_leave_no_trace,
        ];
    }

    fn replaces_existing_file_and_removes_temp() {
        let dir = crate::test_support::TempDir::new("atomic");
        let path = dir.path().join("state.json");
        atomic_write(&path, b"{\"v\":1}").unwrap();
        atomic_write(&path, b"{\"v\":2}").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"{\"v\":2}");
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }

    fn failed_replace_drops_temp_only_while_the_original_still_exists() {
        let dir = crate::test_support::TempDir::new("atomic-failed-replace");
        let target = dir.path().join("note.txt");
        fs::write(&target, b"old").unwrap();
        let tmp = temp_path(&target);
        fs::write(&tmp, b"new").unwrap();
        let error = discard_failed_replacement(&tmp, &target, true, io::Error::other("denied"));
        assert_eq!(error.to_string(), "denied");
        assert!(!tmp.exists());
        assert_eq!(fs::read(&target).unwrap(), b"old");

        // 首次创建失败：目标本来就不存在，临时文件不是仅存内容，照旧删除。
        let fresh = dir.path().join(".gitignore");
        let fresh_tmp = temp_path(&fresh);
        fs::write(&fresh_tmp, b"new").unwrap();
        let error =
            discard_failed_replacement(&fresh_tmp, &fresh, false, io::Error::other("denied"));
        assert_eq!(error.to_string(), "denied");
        assert!(!fresh_tmp.exists());
        assert!(!fresh.exists());

        // 原文件已在替换中途消失：临时文件是仅存的内容，必须保留并在错误中指出。
        fs::remove_file(&target).unwrap();
        fs::write(&tmp, b"new").unwrap();
        let error = discard_failed_replacement(&tmp, &target, true, io::Error::other("denied"));
        assert_eq!(error.kind(), io::ErrorKind::Other);
        assert!(error.to_string().contains("new content kept at"), "{error}");
        assert!(error.to_string().contains(&tmp.display().to_string()));
        assert_eq!(fs::read(&tmp).unwrap(), b"new");
    }

    fn temp_leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect()
    }

    fn streaming_file_replaces_target_only_on_commit() {
        let dir = crate::test_support::TempDir::new("atomic-streaming");
        let target = dir.path().join("CHANGELOG.md");
        fs::write(&target, b"old").unwrap();
        let mut file = StreamingAtomicFile::create(&target).unwrap();
        let tmp = file.temp_path().to_path_buf();
        assert!(tmp
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(".CHANGELOG.md."));
        for index in 0..10_000 {
            writeln!(file, "- line {index}").unwrap();
        }
        // 提交前目标保持原样。
        assert_eq!(fs::read(&target).unwrap(), b"old");
        let expected = file.bytes_written();
        file.commit().unwrap();
        let content = fs::read(&target).unwrap();
        assert_eq!(content.len() as u64, expected);
        assert!(content.starts_with(b"- line 0\n"));
        assert!(content.ends_with(b"- line 9999\n"));
        assert!(!tmp.exists());
        assert!(temp_leftovers(dir.path()).is_empty());
    }

    fn streaming_file_dropped_without_commit_leaves_no_trace() {
        let dir = crate::test_support::TempDir::new("atomic-streaming-cancel");
        let existing = dir.path().join("existing.md");
        fs::write(&existing, b"keep").unwrap();
        let fresh = dir.path().join("fresh.md");
        for target in [&existing, &fresh] {
            let mut file = StreamingAtomicFile::create(target).unwrap();
            file.write_all(&vec![b'x'; 1024 * 1024]).unwrap();
            let tmp = file.temp_path().to_path_buf();
            assert!(tmp.exists());
            // 取消：未提交就丢弃。
            drop(file);
            assert!(!tmp.exists());
        }
        assert_eq!(fs::read(&existing).unwrap(), b"keep");
        assert!(!fresh.exists());
        assert!(temp_leftovers(dir.path()).is_empty());
    }

    fn streaming_file_failures_leave_no_trace() {
        let dir = crate::test_support::TempDir::new("atomic-streaming-fail");
        // 父目录不存在：不替调用方创建目录。
        assert!(StreamingAtomicFile::create(&dir.path().join("missing").join("x.md")).is_err());
        assert!(!dir.path().join("missing").exists());
        // 目标是目录：替换失败，目录保持原样、临时文件被删除。
        let blocked = dir.path().join("blocked");
        fs::create_dir(&blocked).unwrap();
        fs::write(blocked.join("inside.txt"), b"inside").unwrap();
        let mut file = StreamingAtomicFile::create(&blocked).unwrap();
        file.write_all(b"content").unwrap();
        let tmp = file.temp_path().to_path_buf();
        assert!(file.commit().is_err());
        assert!(!tmp.exists());
        assert!(blocked.is_dir());
        assert_eq!(fs::read(blocked.join("inside.txt")).unwrap(), b"inside");
        assert!(temp_leftovers(dir.path()).is_empty());
    }

}
