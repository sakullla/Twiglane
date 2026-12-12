//! R6/R7：区间文件列表分页与部分统计。
//!
//! 基于 `stream.rs`：流式 `git diff-tree -z -r --name-status` 跳过 `offset` 条、收集 `limit` 条、
//! 其余只计数得到 `total`（不存储）；统计（行数、二进制大小）只针对当前页。
//!
//! 重命名探测：先以 `--no-renames` 流式计数（同时收集这一页）；改动文件数超过
//! [`RENAME_DETECTION_MAX_FILES`] 时自动降级为不探测重命名（`rename_detection = false`，界面注明），
//! 否则改用 `--find-renames -l1000` 重新取页。判定只取决于 `(base, head)`，各页一致；
//! `total` 与判定按 `(root, base, head)` 缓存，后续页取够即停、不再全量计数。
//! 旧 `compare_files` 保持不变。

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use crate::error::AppError;
use crate::git::command::EMPTY_TREE_OID;
use crate::git::ops::{git_failure, repo_key, require_git, run_git, Backend};
use crate::git::patch::{apply_commit_numstat, numstat_map, parse_numstat_list};
use crate::git::runner::ProcessOutput;
use crate::git::schedule::{internal_request_id, JobKind, LongReadGuard};
use crate::git::stream::{
    read_prefix, repo_root, resolve_commit, run_git_streaming, JobHandle, StreamOptions,
};
use crate::model::{CommitFileChange, CompareFilesPage};

/// 每页默认条数。
pub const DEFAULT_PAGE_LIMIT: u32 = 2_000;
/// 每页条数上限（远端单页响应须控制在 4 MiB 内）。
pub const MAX_PAGE_LIMIT: u32 = 5_000;
/// 改动文件数超过这个值时不再做重命名探测（超大区间自动降级）。
pub const RENAME_DETECTION_MAX_FILES: u64 = 20_000;
/// 单次 `git diff --numstat` 的路径参数预算（字节）：远低于 Windows 32 767 字符的命令行上限。
const NUMSTAT_ARGS_BUDGET: usize = 12_000;
/// 缓存的区间数。
const PAGE_CACHE_ENTRIES: usize = 16;

#[derive(Clone)]
struct RangeSummary {
    root: PathBuf,
    base: String,
    head: String,
    total: u64,
    rename_detection: bool,
}

static PAGE_CACHE: LazyLock<Mutex<VecDeque<RangeSummary>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

fn cached_summary(root: &Path, base: &str, head: &str) -> Option<(u64, bool)> {
    let mut cache = PAGE_CACHE.lock().unwrap_or_else(|error| error.into_inner());
    let index = cache
        .iter()
        .position(|entry| entry.root == root && entry.base == base && entry.head == head)?;
    let entry = cache.remove(index)?;
    let found = (entry.total, entry.rename_detection);
    cache.push_back(entry);
    Some(found)
}

fn remember_summary(root: &Path, base: &str, head: &str, total: u64, rename_detection: bool) {
    let mut cache = PAGE_CACHE.lock().unwrap_or_else(|error| error.into_inner());
    cache.retain(|entry| !(entry.root == root && entry.base == base && entry.head == head));
    while cache.len() >= PAGE_CACHE_ENTRIES {
        cache.pop_front();
    }
    cache.push_back(RangeSummary {
        root: root.to_path_buf(),
        base: base.to_string(),
        head: head.to_string(),
        total,
        rename_detection,
    });
}

#[cfg(test)]
fn forget_summaries() {
    PAGE_CACHE
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clear();
}

/// `diff-tree -z --name-status` 的流式解析：状态码与路径各占一条 NUL 记录，重命名 / 复制有两个路径。
#[derive(Default)]
struct NameStatusParser {
    code: Option<char>,
    original: Option<String>,
}

fn status_name(kind: char) -> &'static str {
    match kind {
        'A' => "added",
        'M' => "modified",
        'D' => "deleted",
        'R' => "renamed",
        'C' => "copied",
        'T' => "typeChanged",
        _ => "unknown",
    }
}

fn name_status_error() -> AppError {
    AppError::new(
        "history_failed",
        "区间文件清单包含无法安全显示的内容，未修改仓库。",
    )
}

impl NameStatusParser {
    fn feed(&mut self, record: &[u8]) -> Result<Option<CommitFileChange>, AppError> {
        let Some(kind) = self.code else {
            if record.is_empty() {
                return Ok(None);
            }
            let code = std::str::from_utf8(record).map_err(|_| name_status_error())?;
            self.code = Some(code.chars().next().unwrap_or('?'));
            return Ok(None);
        };
        let path = String::from_utf8(record.to_vec()).map_err(|_| name_status_error())?;
        if matches!(kind, 'R' | 'C') && self.original.is_none() {
            self.original = Some(path);
            return Ok(None);
        }
        self.code = None;
        Ok(Some(CommitFileChange {
            path,
            original_path: self.original.take(),
            status: status_name(kind).to_string(),
            additions: None,
            deletions: None,
            binary: false,
            old_size: None,
            new_size: None,
        }))
    }

    fn incomplete(&self) -> bool {
        self.code.is_some()
    }
}

fn rename_args(rename_detection: bool) -> Vec<OsString> {
    if rename_detection {
        vec![OsString::from("--find-renames"), OsString::from("-l1000")]
    } else {
        vec![OsString::from("--no-renames")]
    }
}

fn range_failure(stderr: Vec<u8>, exit_code: i32) -> AppError {
    let text = String::from_utf8_lossy(&stderr).to_ascii_lowercase();
    if text.contains("bad object")
        || text.contains("unknown revision")
        || text.contains("not a valid object name")
        || text.contains("not a tree object")
    {
        return AppError::new(
            "commit_missing",
            "找不到区间端点对应的提交，可能已被移动或清理，请重新选择。",
        );
    }
    git_failure(
        "history_failed",
        &ProcessOutput {
            exit_code,
            stdout: Vec::new(),
            stderr,
            stdout_truncated: false,
        },
        "无法读取区间内的文件，未修改仓库。",
    )
}

struct PassResult {
    files: Vec<CommitFileChange>,
    /// 读到的条目数；提前停止时只是下界。
    seen: u64,
    stopped: bool,
}

/// 一次流式 diff-tree：跳过 `offset`、收集 `limit`、其余只计数；`stop_after_page` 时取够即停。
#[allow(clippy::too_many_arguments)]
async fn list_pass(
    backend: &Backend,
    lane: &LongReadGuard<'_>,
    job: &JobHandle,
    root: &Path,
    git: &Path,
    base: &str,
    head: &str,
    rename_detection: bool,
    offset: u64,
    limit: u64,
    stop_after_page: bool,
) -> Result<PassResult, AppError> {
    let mut args = read_prefix(root);
    args.extend([
        OsString::from("diff-tree"),
        OsString::from("-z"),
        OsString::from("-r"),
        OsString::from("--no-commit-id"),
        OsString::from("--name-status"),
    ]);
    args.extend(rename_args(rename_detection));
    args.push(OsString::from(base));
    args.push(OsString::from(head));
    let mut parser = NameStatusParser::default();
    let mut files = Vec::new();
    let mut seen = 0_u64;
    let mut failure = None;
    let end = offset.saturating_add(limit);
    let output = run_git_streaming(
        backend,
        lane,
        job,
        root,
        git,
        args,
        &StreamOptions::delimited(0),
        |record| match parser.feed(record) {
            Ok(Some(file)) => {
                if seen >= offset && seen < end {
                    files.push(file);
                }
                seen += 1;
                if stop_after_page && seen >= end {
                    ControlFlow::Break(())
                } else {
                    ControlFlow::Continue(())
                }
            }
            Ok(None) => ControlFlow::Continue(()),
            Err(error) => {
                failure = Some(error);
                ControlFlow::Break(())
            }
        },
    )
    .await?;
    if let Some(error) = failure {
        return Err(error);
    }
    if !output.succeeded() {
        return Err(range_failure(output.stderr, output.exit_code));
    }
    if !output.stopped && parser.incomplete() {
        return Err(name_status_error());
    }
    Ok(PassResult {
        files,
        seen,
        stopped: output.stopped,
    })
}

/// 只给当前页补行数：按路径分批限定 `git diff --numstat`，重命名的两端放在同一批。
async fn apply_page_numstat(
    backend: &Backend,
    root: &Path,
    git: &Path,
    base: &str,
    head: &str,
    rename_detection: bool,
    files: &mut [CommitFileChange],
) -> Result<(), AppError> {
    let mut stats = HashMap::new();
    let mut batch: Vec<&str> = Vec::new();
    let mut used = 0_usize;
    let mut batches: Vec<Vec<&str>> = Vec::new();
    for file in files.iter() {
        let mut paths = vec![file.path.as_str()];
        if let Some(original) = file.original_path.as_deref() {
            paths.push(original);
        }
        let cost: usize = paths.iter().map(|path| path.len() + 3).sum();
        if !batch.is_empty() && used + cost > NUMSTAT_ARGS_BUDGET {
            batches.push(std::mem::take(&mut batch));
            used = 0;
        }
        batch.extend(paths);
        used += cost;
    }
    if !batch.is_empty() {
        batches.push(batch);
    }
    for paths in batches {
        let mut args = read_prefix(root);
        args.extend([
            OsString::from("diff"),
            OsString::from("--numstat"),
            OsString::from("-z"),
            OsString::from("--no-ext-diff"),
        ]);
        args.extend(rename_args(rename_detection));
        args.extend([OsString::from(base), OsString::from(head), OsString::from("--")]);
        args.extend(paths.into_iter().map(OsString::from));
        let output = run_git(
            backend,
            &repo_key(root),
            JobKind::Read,
            internal_request_id(),
            git.to_path_buf(),
            args,
            None,
        )
        .await?
        .output;
        // 统计失败不影响清单本身：行数留空，与提交详情的处理一致。
        if output.exit_code <= 1 {
            stats.extend(numstat_map(parse_numstat_list(&output.stdout)));
        }
    }
    apply_commit_numstat(files, &stats);
    Ok(())
}

/// 当前页二进制文件的前后大小。
async fn apply_page_sizes(
    backend: &Backend,
    root: &Path,
    git: &Path,
    base: &str,
    head: &str,
    files: &mut [CommitFileChange],
) {
    use crate::git::sizes::{object_sizes, tree_name};
    let mut names = Vec::new();
    for file in files.iter().filter(|file| file.binary) {
        if base != EMPTY_TREE_OID {
            names.push(tree_name(base, file.original_path.as_deref().unwrap_or(&file.path)));
        }
        names.push(tree_name(head, &file.path));
    }
    if names.is_empty() {
        return;
    }
    let generation = backend.scheduler.current_generation(&repo_key(root));
    let found = object_sizes(backend, git, root, generation, &names).await;
    for file in files.iter_mut().filter(|file| file.binary) {
        file.old_size = found
            .get(&tree_name(base, file.original_path.as_deref().unwrap_or(&file.path)))
            .copied();
        file.new_size = found.get(&tree_name(head, &file.path)).copied();
    }
}

/// 读取 `base..head` 的一页文件清单；`base` 为空表示与空树比较。`job_id` 给出时可经 `cancel_job` 取消。
///
/// 端点先固定为 oid；结果中的 `base` / `head` 为 oid。`generation` 只用于回报当前代次：
/// 端点固定后，仓库其他变化不影响这一区间的清单。
#[allow(clippy::too_many_arguments)]
pub async fn compare_files_page(
    backend: &Backend,
    path: &str,
    base: Option<&str>,
    head: &str,
    offset: u32,
    limit: u32,
    job_id: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<CompareFilesPage, AppError> {
    let _ = generation;
    let job = JobHandle::optional(job_id)?;
    let root = repo_root(path)?;
    let limit = limit.clamp(1, MAX_PAGE_LIMIT);
    let git = require_git(backend).await?;
    let lane = backend.scheduler.long_read(request_id, job.token()).await?;
    let head_oid = resolve_commit(backend, &root, &git.path, head).await?;
    let base_oid = match base.map(str::trim).filter(|value| !value.is_empty()) {
        Some(base) => Some(resolve_commit(backend, &root, &git.path, base).await?),
        None => None,
    };
    job.check()?;
    // 没有起点时显式和空树比。
    let compare_base = base_oid.clone().unwrap_or_else(|| EMPTY_TREE_OID.to_string());
    let offset_u64 = u64::from(offset);
    let limit_u64 = u64::from(limit);
    let pass = |rename_detection: bool, stop: bool| {
        list_pass(
            backend,
            &lane,
            &job,
            &root,
            &git.path,
            &compare_base,
            &head_oid,
            rename_detection,
            offset_u64,
            limit_u64,
            stop,
        )
    };
    let (mut files, total, rename_detection) =
        match cached_summary(&root, &compare_base, &head_oid) {
            Some((total, rename_detection)) => {
                let result = pass(rename_detection, true).await?;
                (result.files, total, rename_detection)
            }
            None => {
                let plain = pass(false, false).await?;
                debug_assert!(!plain.stopped);
                if plain.seen > RENAME_DETECTION_MAX_FILES {
                    (plain.files, plain.seen, false)
                } else {
                    job.check()?;
                    let renamed = pass(true, false).await?;
                    (renamed.files, renamed.seen, true)
                }
            }
        };
    remember_summary(&root, &compare_base, &head_oid, total, rename_detection);
    job.check()?;
    drop(lane);
    apply_page_numstat(
        backend,
        &root,
        &git.path,
        &compare_base,
        &head_oid,
        rename_detection,
        &mut files,
    )
    .await?;
    apply_page_sizes(backend, &root, &git.path, &compare_base, &head_oid, &mut files).await;
    job.check()?;
    let has_more = offset_u64 + (files.len() as u64) < total;
    Ok(CompareFilesPage {
        generation: backend.scheduler.current_generation(&repo_key(&root)),
        base: base_oid,
        head: head_oid,
        files,
        total,
        offset,
        has_more,
        stats_scope: "page".to_string(),
        rename_detection,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .output()
            .unwrap();
        assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    }

    #[test]
    fn name_status_parser_handles_renames_and_split_records() {
        let mut parser = NameStatusParser::default();
        let mut out = Vec::new();
        for record in [&b"M"[..], b"a.txt", b"R087", b"old.txt", b"new.txt", b"", b"D", b"gone"] {
            if let Some(file) = parser.feed(record).unwrap() {
                out.push(file);
            }
        }
        assert!(!parser.incomplete());
        assert_eq!(out.len(), 3);
        assert_eq!((out[0].path.as_str(), out[0].status.as_str()), ("a.txt", "modified"));
        assert_eq!(out[1].path, "new.txt");
        assert_eq!(out[1].original_path.as_deref(), Some("old.txt"));
        assert_eq!(out[1].status, "renamed");
        assert_eq!((out[2].path.as_str(), out[2].status.as_str()), ("gone", "deleted"));
        assert!(parser.feed(b"A").unwrap().is_none());
        assert!(parser.incomplete());
        assert!(parser.feed(&[0xff, 0xfe]).is_err());
    }

    #[tokio::test]
    async fn pages_cover_the_range_with_page_stats_and_renames() {
        forget_summaries();
        let fixture = crate::test_support::git_fixture("range-pages");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("keep.txt"), "one\n").unwrap();
        fs::write(repo.join("rename-me.txt"), "same content for rename\nline two\nline three\n").unwrap();
        fs::write(repo.join("delete-me.txt"), "bye\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["tag", "v1"]);
        fs::write(repo.join("keep.txt"), "one\ntwo\n").unwrap();
        git(&repo, &["mv", "rename-me.txt", "renamed.txt"]);
        git(&repo, &["rm", "-q", "delete-me.txt"]);
        for index in 0..7 {
            fs::write(repo.join(format!("new-{index}.txt")), format!("{index}\n")).unwrap();
        }
        fs::write(repo.join("blob.bin"), [0_u8, 1, 2, 3, 0, 5]).unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "head"]);
        git(&repo, &["tag", "v2"]);
        let backend = fixture.backend();
        let path = repo.to_string_lossy().into_owned();
        let generation = backend.scheduler.current_generation(&repo_key(&repo));

        let mut all = Vec::new();
        let mut offset = 0;
        let mut request = 500;
        loop {
            request += 1;
            let page = compare_files_page(&backend, &path, Some("v1"), "v2", offset, 4, None, generation, request)
                .await
                .unwrap();
            assert_eq!(page.total, 11);
            assert!(page.rename_detection);
            assert_eq!(page.stats_scope, "page");
            assert_eq!(page.offset, offset);
            assert_eq!(page.head, git(&repo, &["rev-parse", "v2"]));
            assert_eq!(page.base.as_deref(), Some(git(&repo, &["rev-parse", "v1"]).as_str()));
            assert!(page.files.len() <= 4);
            offset += page.files.len() as u32;
            all.extend(page.files);
            if !page.has_more {
                break;
            }
        }
        assert_eq!(all.len(), 11);
        let renamed = all.iter().find(|file| file.path == "renamed.txt").unwrap();
        assert_eq!(renamed.status, "renamed");
        assert_eq!(renamed.original_path.as_deref(), Some("rename-me.txt"));
        assert_eq!((renamed.additions, renamed.deletions), (Some(0), Some(0)));
        let keep = all.iter().find(|file| file.path == "keep.txt").unwrap();
        assert_eq!((keep.additions, keep.deletions), (Some(1), Some(0)));
        let deleted = all.iter().find(|file| file.path == "delete-me.txt").unwrap();
        assert_eq!((deleted.status.as_str(), deleted.deletions), ("deleted", Some(1)));
        let blob = all.iter().find(|file| file.path == "blob.bin").unwrap();
        assert!(blob.binary);
        assert_eq!((blob.old_size, blob.new_size), (None, Some(6)));
        // 清单顺序与一次性 diff-tree 相同。
        let expected = git(&repo, &["diff-tree", "-r", "--name-only", "--find-renames", "v1", "v2"]);
        let expected: Vec<_> = expected.lines().collect();
        assert_eq!(all.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), expected);

        // 没有起点：与空树比较。
        let root_page = compare_files_page(&backend, &path, None, "v1", 0, 100, None, generation, 600)
            .await
            .unwrap();
        assert_eq!(root_page.total, 3);
        assert!(root_page.base.is_none());
        assert!(root_page.files.iter().all(|file| file.status == "added"));
        let keep = root_page.files.iter().find(|file| file.path == "keep.txt").unwrap();
        assert_eq!(keep.additions, Some(1));

        // 越过末尾的页为空。
        let past = compare_files_page(&backend, &path, Some("v1"), "v2", 50, 10, None, generation, 601)
            .await
            .unwrap();
        assert!(past.files.is_empty());
        assert!(!past.has_more);
        assert_eq!(past.total, 11);

        // 端点无效。
        let error = compare_files_page(&backend, &path, Some("v1"), "missing-tag", 0, 10, None, generation, 602)
            .await
            .unwrap_err();
        assert_eq!(error.code, "commit_missing");
        let error = compare_files_page(&backend, &path, Some("--output=x"), "v2", 0, 10, None, generation, 603)
            .await
            .unwrap_err();
        assert_eq!(error.code, "invalid_revision");
    }

    #[tokio::test]
    async fn cancelled_jobs_do_not_return_a_page() {
        let fixture = crate::test_support::git_fixture("range-cancel");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "base"]);
        let backend = fixture.backend();
        let path = repo.to_string_lossy().into_owned();
        // 同一 jobId 已在运行时拒绝重复启动。
        let running = JobHandle::register("range-page-dup").unwrap();
        let error = compare_files_page(&backend, &path, None, "HEAD", 0, 10, Some("range-page-dup"), 1, 700)
            .await
            .unwrap_err();
        assert_eq!(error.code, "job_running");
        drop(running);
        // 长读通道被占用时排队，取消后立即返回 cancelled。
        let holder = JobHandle::anonymous();
        let lane = backend.scheduler.long_read(701, holder.token()).await.unwrap();
        let request = compare_files_page(&backend, &path, None, "HEAD", 0, 10, Some("range-page-wait"), 1, 702);
        tokio::pin!(request);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(150), &mut request).await.is_err());
        assert!(crate::git::stream::cancel_job("range-page-wait").unwrap());
        assert_eq!(request.await.unwrap_err().code, "cancelled");
        drop(lane);
        let page = compare_files_page(&backend, &path, None, "HEAD", 0, 10, Some("range-page-wait"), 1, 703)
            .await
            .unwrap();
        assert_eq!(page.total, 0);
    }
}
