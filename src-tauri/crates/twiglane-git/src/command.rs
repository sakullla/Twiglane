use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub(crate) fn version_command(git: &Path) -> (PathBuf, Vec<OsString>) {
    (git.to_path_buf(), vec![OsString::from("--version")])
}

pub(crate) fn toplevel_command(git: &Path, path: &Path) -> (PathBuf, Vec<OsString>) {
    (
        git.to_path_buf(),
        vec![
            OsString::from("--literal-pathspecs"),
            OsString::from("-C"),
            path.as_os_str().to_os_string(),
            OsString::from("--no-optional-locks"),
            OsString::from("rev-parse"),
            OsString::from("--path-format=absolute"),
            OsString::from("--show-toplevel"),
        ],
    )
}

pub(crate) fn init_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    (
        git.to_path_buf(),
        vec![
            OsString::from("-C"),
            root.as_os_str().to_os_string(),
            OsString::from("init"),
        ],
    )
}

/// 用 `git check-ignore -z --stdin` 判定目录直接子项的忽略状态。
///
/// 待判定路径只从 stdin 以 NUL 分隔传入，Git 仅把每个路径本身与忽略规则匹配，不会枚举其后代，
/// 所以列出父目录时不会读取未展开的子目录内容。只读，不改写任何忽略规则。
/// 不能用 `repo_prefix`：`--literal-pathspecs` 会给 check-ignore 注入 pathspec magic，直接致命失败。
///
/// `--no-index`：这里只问"路径本身是否匹配排除规则"。Git 默认还会自己跳过索引里已有的路径，
/// 但那个隐式行为不该成为"已跟踪文件不会被隐藏"的唯一依据；是否已跟踪由调用方按索引快照显式复核。
pub(crate) fn ignore_check_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    (
        git.to_path_buf(),
        vec![
            OsString::from("-c"),
            OsString::from("core.quotePath=false"),
            OsString::from("-C"),
            root.as_os_str().to_os_string(),
            OsString::from("--no-optional-locks"),
            OsString::from("check-ignore"),
            OsString::from("-z"),
            OsString::from("--no-index"),
            OsString::from("--stdin"),
        ],
    )
}

/// 用 `git ls-files -z --cached` 一次读出索引里的全部已跟踪路径。
///
/// 只读、不带 pathspec、不访问工作区：调用方按 repo_key + generation 缓存一份，
/// 目录展开时只在内存里查表判断"这个直接子项是否已被跟踪"，
/// 不会每展开一层就重跑一次全仓 Git 命令。
pub(crate) fn index_paths_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    (
        git.to_path_buf(),
        vec![
            OsString::from("-c"),
            OsString::from("core.quotePath=false"),
            OsString::from("-C"),
            root.as_os_str().to_os_string(),
            OsString::from("--no-optional-locks"),
            OsString::from("ls-files"),
            OsString::from("-z"),
            OsString::from("--cached"),
        ],
    )
}

/// 路径枚举：已跟踪 + 未跟踪但未被忽略的路径（--cached --others --exclude-standard）。
///
/// 只读：不写索引、不改忽略规则、不进入 .git 内部。目录范围交给 Git 的 pathspec 前缀判断，
/// 而不是先枚举全仓再在内存里过滤，保证目录 scope 不会隐式扫描其他目录。
pub(crate) fn list_paths_command(
    git: &Path,
    root: &Path,
    directory: Option<&Path>,
) -> (PathBuf, Vec<OsString>) {
    let mut args = vec![
        OsString::from("--literal-pathspecs"),
        OsString::from("-c"),
        OsString::from("core.quotePath=false"),
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
        OsString::from("--no-optional-locks"),
        OsString::from("ls-files"),
        OsString::from("-z"),
        OsString::from("--cached"),
        OsString::from("--others"),
        OsString::from("--exclude-standard"),
    ];
    push_directory_pathspec(&mut args, directory);
    (git.to_path_buf(), args)
}

/// 只列被忽略的未跟踪路径（--others --ignored --exclude-standard）。
///
/// 与上面的枚举分开执行、由调用方合并去重：--ignored 只过滤 --others，
/// 混在一条命令里会让「已跟踪且匹配忽略规则」的路径来源不清。
pub(crate) fn list_ignored_paths_command(
    git: &Path,
    root: &Path,
    directory: Option<&Path>,
) -> (PathBuf, Vec<OsString>) {
    let mut args = vec![
        OsString::from("--literal-pathspecs"),
        OsString::from("-c"),
        OsString::from("core.quotePath=false"),
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
        OsString::from("--no-optional-locks"),
        OsString::from("ls-files"),
        OsString::from("-z"),
        OsString::from("--others"),
        OsString::from("--ignored"),
        OsString::from("--exclude-standard"),
    ];
    push_directory_pathspec(&mut args, directory);
    (git.to_path_buf(), args)
}

fn push_directory_pathspec(args: &mut Vec<OsString>, directory: Option<&Path>) {
    if let Some(directory) = directory.filter(|path| !path.as_os_str().is_empty()) {
        args.push(OsString::from("--"));
        args.push(directory.as_os_str().to_os_string());
    }
}

pub fn status_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    (
        git.to_path_buf(),
        vec![
            OsString::from("--literal-pathspecs"),
            OsString::from("-C"),
            root.as_os_str().to_os_string(),
            OsString::from("--no-optional-locks"),
            OsString::from("status"),
            OsString::from("--porcelain=v2"),
            OsString::from("--branch"),
            OsString::from("-z"),
            OsString::from("--untracked-files=all"),
        ],
    )
}

pub(crate) fn file_diff_command(
    git: &Path,
    root: &Path,
    paths: &[PathBuf],
    staged: bool,
    numstat: bool,
    untracked: bool,
) -> (PathBuf, Vec<OsString>) {
    file_diff_command_with_context(
        git,
        root,
        paths,
        staged,
        numstat,
        untracked,
        3,
        false,
        crate::model::DiffAlgorithm::Myers,
    )
}

/// 与 `file_diff_command` 相同，但上下文行数与 Diff 算法可调：「查看完整文件」用一个很大的值让 Git 输出整份文件。
#[allow(clippy::too_many_arguments)]
pub(crate) fn file_diff_command_with_context(
    git: &Path,
    root: &Path,
    paths: &[PathBuf],
    staged: bool,
    numstat: bool,
    untracked: bool,
    context: u32,
    as_text: bool,
    algorithm: crate::model::DiffAlgorithm,
) -> (PathBuf, Vec<OsString>) {
    diff_command(
        git, root, None, paths, staged, numstat, untracked, context, as_text, algorithm,
    )
}

/// 任务净差异：起点提交直接对工作区，因此同时含后续提交、暂存与未暂存改动的结果。
/// 参数与 `file_diff_command_with_context` 一致，只多一个起点提交。
#[allow(clippy::too_many_arguments)]
pub(crate) fn task_diff_command(
    git: &Path,
    root: &Path,
    baseline: &str,
    paths: &[PathBuf],
    untracked: bool,
    context: u32,
    as_text: bool,
    algorithm: crate::model::DiffAlgorithm,
) -> (PathBuf, Vec<OsString>) {
    if untracked {
        // 未跟踪文件在起点里根本没有版本：只能和空文件比，不带起点提交。
        return file_diff_command_with_context(
            git, root, paths, false, false, true, context, as_text, algorithm,
        );
    }
    diff_command(
        git,
        root,
        Some(baseline),
        paths,
        false,
        false,
        false,
        context,
        as_text,
        algorithm,
    )
}

#[allow(clippy::too_many_arguments)]
fn diff_command(
    git: &Path,
    root: &Path,
    revision: Option<&str>,
    paths: &[PathBuf],
    staged: bool,
    numstat: bool,
    untracked: bool,
    context: u32,
    as_text: bool,
    algorithm: crate::model::DiffAlgorithm,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.push(OsString::from("diff"));
    if as_text {
        // 「按文本查看」：Git 判成二进制的文件（例如夹了一个 NUL 字节的源码）也逐行输出。
        args.push(OsString::from("--text"));
    }
    if untracked {
        args.push(OsString::from("--no-index"));
    } else if staged {
        args.push(OsString::from("--cached"));
        if !numstat {
            // 暂存审阅的快照需辨别同长度的二进制变更，不能依赖缩写对象 ID。
            args.push(OsString::from("--full-index"));
        }
    }
    args.extend([
        OsString::from("--no-color"),
        OsString::from("--no-ext-diff"),
        OsString::from("--no-textconv"),
        OsString::from("--find-renames"),
    ]);
    if numstat {
        args.push(OsString::from("--numstat"));
        args.push(OsString::from("-z"));
    } else {
        if let Some(flag) = algorithm.as_git_arg() {
            args.push(OsString::from(flag));
        }
        args.push(OsString::from(format!("--unified={context}")));
    }
    // 起点提交必须放在 pathspec 之前：diff <commit> -- <path> 才是「起点对工作区」。
    if let Some(revision) = revision {
        args.push(OsString::from(revision));
    }
    if untracked {
        args.push(OsString::from("--"));
        args.push(OsString::from(null_device()));
        if let Some(path) = paths.first() {
            args.push(path.as_os_str().to_os_string());
        }
    } else {
        args.push(OsString::from("--"));
        for path in paths {
            args.push(path.as_os_str().to_os_string());
        }
    }
    (git.to_path_buf(), args)
}

/// R2：无索引两文件对比（`git diff --no-index -- <old_path> <new_path>`），用于历史提交有该文件、
/// 当前工作区也有该文件但路径未在索引中跟踪的场景（如删除后经工作区恢复或重建未跟踪文件）。
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn no_index_files_diff_command(
    git: &Path,
    root: &Path,
    old_path: &Path,
    new_path: &Path,
    context: u32,
    as_text: bool,
    algorithm: crate::model::DiffAlgorithm,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.push(OsString::from("diff"));
    if as_text {
        args.push(OsString::from("--text"));
    }
    args.extend([
        OsString::from("--no-index"),
        OsString::from("--no-color"),
        OsString::from("--no-ext-diff"),
        OsString::from("--no-textconv"),
    ]);
    if let Some(flag) = algorithm.as_git_arg() {
        args.push(OsString::from(flag));
    }
    args.extend([
        OsString::from(format!("--unified={context}")),
        OsString::from("--"),
        old_path.as_os_str().to_os_string(),
        new_path.as_os_str().to_os_string(),
    ]);
    (git.to_path_buf(), args)
}

#[allow(dead_code)]
pub(crate) fn add_command(git: &Path, root: &Path, paths: &[PathBuf]) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.push(OsString::from("add"));
    args.push(OsString::from("--"));
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// 通过 stdin（NUL 分隔）传入路径的 `git add`，彻底避开 Windows 32KB 命令行长度上限。
pub(crate) fn add_stdin_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("add"),
        OsString::from("--pathspec-from-file=-"),
        OsString::from("--pathspec-file-nul"),
    ]);
    (git.to_path_buf(), args)
}

#[allow(dead_code)]
pub(crate) fn restore_staged_command(
    git: &Path,
    root: &Path,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("restore"),
        OsString::from("--staged"),
        OsString::from("--source=HEAD"),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// 通过 stdin（NUL 分隔）传入路径的 `git restore --staged --source=HEAD`。
pub(crate) fn restore_staged_stdin_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("restore"),
        OsString::from("--staged"),
        OsString::from("--source=HEAD"),
        OsString::from("--pathspec-from-file=-"),
        OsString::from("--pathspec-file-nul"),
    ]);
    (git.to_path_buf(), args)
}

#[allow(dead_code)]
pub(crate) fn unstage_unborn_command(
    git: &Path,
    root: &Path,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("rm"),
        OsString::from("--cached"),
        OsString::from("--ignore-unmatch"),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// 通过 stdin（NUL 分隔）传入路径的 unborn 分支取消暂存 `git rm --cached`。
pub(crate) fn unstage_unborn_stdin_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("rm"),
        OsString::from("--cached"),
        OsString::from("--ignore-unmatch"),
        OsString::from("--pathspec-from-file=-"),
        OsString::from("--pathspec-file-nul"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn apply_cached_command(
    git: &Path,
    root: &Path,
    reverse: bool,
    check: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("apply"),
        OsString::from("--cached"),
        OsString::from("--whitespace=nowarn"),
    ]);
    if reverse {
        args.push(OsString::from("--reverse"));
    }
    if check {
        args.push(OsString::from("--check"));
    }
    (git.to_path_buf(), args)
}

/// 在工作区直接应用或逆向应用补丁（不带 `--cached`，无 shell）。
/// 用于未暂存已跟踪文件的按块/按行放弃修改。
pub(crate) fn apply_worktree_command(
    git: &Path,
    root: &Path,
    reverse: bool,
    check: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("apply"),
        OsString::from("--whitespace=nowarn"),
    ]);
    if reverse {
        args.push(OsString::from("--reverse"));
    }
    if check {
        args.push(OsString::from("--check"));
    }
    (git.to_path_buf(), args)
}

pub(crate) fn commit_command(git: &Path, root: &Path, message: &str) -> (PathBuf, Vec<OsString>) {
    commit_command_with_options(git, root, message, &crate::model::CommitOptions::default())
}

/// R4：带提交选项的 `git commit`（`--signoff`、`-S`/`--no-gpg-sign`、`--allow-empty`、`--no-verify`）。
pub(crate) fn commit_command_with_options(
    git: &Path,
    root: &Path,
    message: &str,
    options: &crate::model::CommitOptions,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.push(OsString::from("commit"));
    if options.signoff {
        args.push(OsString::from("--signoff"));
    }
    match options.gpg_sign {
        crate::model::CommitGpgSign::Default => {}
        crate::model::CommitGpgSign::Sign => args.push(OsString::from("-S")),
        crate::model::CommitGpgSign::NoSign => args.push(OsString::from("--no-gpg-sign")),
    }
    if options.allow_empty {
        args.push(OsString::from("--allow-empty"));
    }
    if options.no_verify {
        args.push(OsString::from("--no-verify"));
    }
    args.extend([OsString::from("-m"), OsString::from(message)]);
    (git.to_path_buf(), args)
}

/// 修订当前 HEAD。`only` 为 true 时用 `--only` 保持原提交树和当前索引不变。
/// 说明从 stdin 以 `-F -` 传入，避免 Windows 单个 `-m` 实参接近命令行上限时无法启动。
pub(crate) fn commit_amend_command(
    git: &Path,
    root: &Path,
    only: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.push(OsString::from("commit"));
    args.push(OsString::from("--amend"));
    if only {
        args.push(OsString::from("--only"));
    }
    args.extend([OsString::from("-F"), OsString::from("-")]);
    (git.to_path_buf(), args)
}

/// 修订只读取 HEAD 与父提交，避免非法 UTF-8 的说明主题让整个记录无法解析。
pub(crate) fn amend_head_record_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("-1"),
        OsString::from("--format=%H%x1f%P"),
    ]);
    (git.to_path_buf(), args)
}

/// 当前 HEAD 的完整说明。`%B` 不做展示截断；调用方负责大小与 UTF-8 边界。
pub(crate) fn head_message_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("-1"),
        OsString::from("--format=%B"),
    ]);
    (git.to_path_buf(), args)
}

/// 暂存区快照：完整 raw 差异字节用于确认令牌，不截断。
pub(crate) fn cached_raw_diff_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff"),
        OsString::from("--cached"),
        OsString::from("--raw"),
        OsString::from("-z"),
        OsString::from("--full-index"),
    ]);
    (git.to_path_buf(), args)
}

/// common Git dir：同一仓库的多个工作区共用这里，agent v2 的跨进程写锁与持久回执都放在其中。
/// 桌面主窗口不直接调用它；远端 agent v2 通过共享实现使用同一命令。
#[allow(dead_code)]
pub fn common_dir_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-parse"),
        OsString::from("--git-common-dir"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn head_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("rev-parse"), OsString::from("HEAD")]);
    (git.to_path_buf(), args)
}

pub(crate) fn identity_command(git: &Path, root: &Path, variable: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("var"), OsString::from(variable)]);
    (git.to_path_buf(), args)
}

pub(crate) fn ls_files_command(git: &Path, root: &Path, relative: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("ls-files"),
        OsString::from("-z"),
        OsString::from("--"),
        relative.as_os_str().to_os_string(),
    ]);
    (git.to_path_buf(), args)
}

/// 克隆；`recurse_submodules` 为真时同时初始化并检出子模块（`--recurse-submodules`）。
pub(crate) fn clone_command_with(
    git: &Path,
    url: &str,
    destination: &Path,
    recurse_submodules: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = vec![OsString::from("clone"), OsString::from("--progress")];
    if recurse_submodules {
        args.push(OsString::from("--recurse-submodules"));
    }
    args.extend([
        OsString::from("--"),
        OsString::from(url),
        destination.as_os_str().to_os_string(),
    ]);
    (git.to_path_buf(), args)
}

/// 只读：列出顶层子模块及其状态（`-` 未初始化、` ` 已检出、`+` 指针不同、`U` 冲突）。
pub(crate) fn submodule_status_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("submodule"), OsString::from("status")]);
    (git.to_path_buf(), args)
}

/// 只读：索引里未合并的条目（`<mode> <oid> <stage>\t<path>\0`）。较旧的 Git 在子模块冲突时
/// `submodule status` 不一定给出 `U`，用它确认哪些 gitlink 仍在冲突。
pub(crate) fn unmerged_entries_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("ls-files"), OsString::from("--unmerged"), OsString::from("-z")]);
    (git.to_path_buf(), args)
}

/// 只读：子模块在超级仓库索引里记录的提交（与 `submodule status` 同格式）。
pub(crate) fn submodule_status_cached_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("submodule"), OsString::from("status"), OsString::from("--cached")]);
    (git.to_path_buf(), args)
}

/// 只读：更新前核对子模块内是否有未提交修改。`--ignore-submodules=none` 让仓库里
/// `submodule.<name>.ignore` 之类的配置不能把子模块内的修改藏起来。
pub(crate) fn submodule_dirty_command(git: &Path, root: &Path, paths: &[PathBuf]) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("status"),
        OsString::from("--porcelain=v2"),
        OsString::from("-z"),
        OsString::from("--ignore-submodules=none"),
        OsString::from("--untracked-files=no"),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// 初始化并更新所选子模块：`--checkout` 固定为检出超级仓库记录的提交，不按仓库配置
/// 走 merge/rebase/自定义命令；`--recursive` 让嵌套子模块随之就位。
pub(crate) fn submodule_update_command(git: &Path, root: &Path, paths: &[PathBuf]) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("submodule"),
        OsString::from("update"),
        OsString::from("--init"),
        OsString::from("--checkout"),
        OsString::from("--recursive"),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// 读取生效的凭据助手配置（全局与仓库级）。
pub(crate) fn credential_helper_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("config"),
        OsString::from("--get-all"),
        OsString::from("credential.helper"),
    ]);
    (git.to_path_buf(), args)
}

/// 把标准输入里的一组凭据交给凭据助手保存。
pub(crate) fn credential_approve_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("credential"), OsString::from("approve")]);
    (git.to_path_buf(), args)
}

pub(crate) fn remote_verbose_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("remote"), OsString::from("-v")]);
    (git.to_path_buf(), args)
}

pub(crate) fn remote_add_command(
    git: &Path,
    root: &Path,
    name: &str,
    url: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("remote"),
        OsString::from("add"),
        OsString::from("--"),
        OsString::from(name),
        OsString::from(url),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn remote_set_url_command(
    git: &Path,
    root: &Path,
    name: &str,
    url: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("remote"),
        OsString::from("set-url"),
        OsString::from("--"),
        OsString::from(name),
        OsString::from(url),
    ]);
    (git.to_path_buf(), args)
}

/// 重命名远程：Git 同时改写 `remote.<old>.*`、远程跟踪引用与 `branch.<b>.remote`（上游随之更新）。
pub(crate) fn remote_rename_command(git: &Path, root: &Path, old: &str, new: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend(["remote", "rename", "--", old, new].map(OsString::from));
    (git.to_path_buf(), args)
}

/// 删除远程：Git 同时删除它的跟踪引用，并清掉以它为上游的分支配置。
pub(crate) fn remote_remove_command(git: &Path, root: &Path, name: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend(["remote", "remove", "--", name].map(OsString::from));
    (git.to_path_buf(), args)
}

/// 设置推送地址（`remote.<name>.pushurl`），获取地址不变。
pub(crate) fn remote_set_push_url_command(git: &Path, root: &Path, name: &str, url: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend(["remote", "set-url", "--push", "--", name, url].map(OsString::from));
    (git.to_path_buf(), args)
}

/// 清除推送地址：之后推送回到获取地址。没有配置时 Git 以 5 退出，调用方按「本来就没有」处理。
pub(crate) fn remote_unset_push_url_command(git: &Path, root: &Path, name: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("config"),
        OsString::from("--unset-all"),
        OsString::from(format!("remote.{name}.pushurl")),
    ]);
    (git.to_path_buf(), args)
}

/// 读取每个本地分支配置的上游远程：`branch.<b>.remote`，以 NUL 分隔，键与值之间是换行。
pub(crate) fn branch_remotes_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend(["config", "-z", "--get-regexp", r"^branch\..*\.remote$"].map(OsString::from));
    (git.to_path_buf(), args)
}

pub(crate) fn fetch_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("fetch"),
        OsString::from("--prune"),
        OsString::from("--all"),
    ]);
    (git.to_path_buf(), args)
}

/// 同时覆盖 Git 新旧两个配置名，让 Git 自己规范化布尔值。
pub(crate) fn batch_skip_config_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        "config", "--null", "--bool", "--get-regexp",
        r"^remote\..*\.(skipfetchall|skipdefaultupdate)$",
    ].map(OsString::from));
    (git.to_path_buf(), args)
}

/// 项目勾选只授权获取当前仓库的远程跟踪引用。
pub(crate) fn batch_fetch_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        "fetch", "--all", "--prune", "--no-prune-tags", "--no-tags", "--no-recurse-submodules",
    ].map(OsString::from));
    (git.to_path_buf(), args)
}

/// 只允许核对过的完整 OID。显式禁止用户配置把快进改成自动储藏或 squash。
pub(crate) fn batch_fast_forward_command(
    git: &Path, root: &Path, oid: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        "merge", "--ff-only", "--no-autostash", "--no-squash",
        "--no-overwrite-ignore", "--no-edit", "--", oid,
    ].map(OsString::from));
    (git.to_path_buf(), args)
}

pub(crate) fn pull_ff_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("pull"),
        OsString::from("--ff-only"),
        OsString::from("--no-rebase"),
        OsString::from("--no-edit"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn fetch_refs_evidence_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        "for-each-ref",
        "--sort=refname",
        "--format=%(objectname)%00%(refname)",
        "refs/remotes",
        "refs/tags",
    ].map(OsString::from));
    (git.to_path_buf(), args)
}

pub(crate) fn push_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend(["push", "--porcelain"].map(OsString::from));
    (git.to_path_buf(), args)
}

/// 安全强推：唯一允许出现强推参数的命令。只带期望值的 `--force-with-lease=<远程引用>:<期望提交>`，
/// 不带 `--force`/`-f`/无值 lease，refspec 不带 `+`；远程引用在期望值之后被别人更新时 Git 拒绝覆盖。
/// 推送源是预览时已校验的完整提交标识，目的地是上游的完整远程引用名。
pub(crate) fn force_push_with_lease_command(
    git: &Path,
    root: &Path,
    remote: &str,
    remote_ref: &str,
    expected_oid: &str,
    head_oid: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--no-follow-tags"),
        OsString::from("--recurse-submodules=no"),
        OsString::from(format!("--force-with-lease={remote_ref}:{expected_oid}")),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("{head_oid}:{remote_ref}")),
    ]);
    (git.to_path_buf(), args)
}

/// 读取某个提交范围的简要提交（完整标识、作者、时间、摘要），按 `--max-count` 截断。
pub(crate) fn commit_brief_log_command(
    git: &Path,
    root: &Path,
    range: &str,
    limit: usize,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("--no-color"),
        OsString::from(format!("--max-count={limit}")),
        OsString::from("--format=%H%x1f%an%x1f%at%x1f%s%x1e"),
        OsString::from(range),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

/// 只读 `pull.rebase`：用于在分叉拉取时标注与仓库配置一致的选项，不改变任何配置。
pub(crate) fn pull_rebase_config_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend(["config", "--get", "--", "pull.rebase"].map(OsString::from));
    (git.to_path_buf(), args)
}

/// 无仓库读取配置时使用的 `--git-dir`：指向不存在的目录，Git 会按「不在仓库中」处理，
/// 只读 system 与 global（并照常遵守 `GIT_CONFIG_NOSYSTEM` / `GIT_CONFIG_GLOBAL`），
/// 不受进程当前目录是否位于某个仓库影响。
fn no_repository_git_dir() -> OsString {
    let mut arg = OsString::from("--git-dir=");
    arg.push(
        std::env::temp_dir()
            .join("twiglane-no-repository.nonexistent")
            .as_os_str(),
    );
    arg
}

fn config_read_prefix(root: Option<&Path>) -> Vec<OsString> {
    match root {
        Some(root) => repo_prefix(root, true),
        None => vec![no_repository_git_dir()],
    }
}

/// 读取白名单 Git 配置项及作用域、来源文件。调用方传入严格锚定的白名单正则（`config::config_whitelist_regex`），
/// 从源头避免输出 `credential.*` 或含凭据的远程 URL。无仓库时只读 system 与 global。
pub(crate) fn git_config_list_command(
    git: &Path,
    root: Option<&Path>,
    whitelist_regex: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = config_read_prefix(root);
    args.extend([
        OsString::from("config"),
        OsString::from("--show-scope"),
        OsString::from("--show-origin"),
        OsString::from("--null"),
        OsString::from("--get-regexp"),
        OsString::from(whitelist_regex),
    ]);
    (git.to_path_buf(), args)
}

/// R8：只读全量配置（所有作用域、来源）；结果由调用方逐项脱敏后才返回界面。
pub(crate) fn git_config_list_all_command(git: &Path, root: Option<&Path>) -> (PathBuf, Vec<OsString>) {
    let mut args = config_read_prefix(root);
    args.extend([
        OsString::from("config"),
        OsString::from("--list"),
        OsString::from("--show-scope"),
        OsString::from("--show-origin"),
        OsString::from("--null"),
    ]);
    (git.to_path_buf(), args)
}

/// 按参数数组写入白名单 Git 配置项（调用方必须先经白名单校验；使用 `--replace-all` 兼容已有重复行）。
#[allow(dead_code)]
pub(crate) fn git_config_set_command(
    git: &Path,
    root: Option<&Path>,
    global: bool,
    key: &str,
    value: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = match root {
        Some(root) => repo_prefix(root, false),
        None => Vec::new(),
    };
    args.extend([
        OsString::from("config"),
        OsString::from(if global { "--global" } else { "--local" }),
        OsString::from("--replace-all"),
        OsString::from("--"),
        OsString::from(key),
        OsString::from(value),
    ]);
    (git.to_path_buf(), args)
}

/// 按参数数组清除指定作用域下的白名单 Git 配置项。
#[allow(dead_code)]
pub(crate) fn git_config_unset_command(
    git: &Path,
    root: Option<&Path>,
    global: bool,
    key: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = match root {
        Some(root) => repo_prefix(root, false),
        None => Vec::new(),
    };
    args.extend([
        OsString::from("config"),
        OsString::from(if global { "--global" } else { "--local" }),
        OsString::from("--unset-all"),
        OsString::from("--"),
        OsString::from(key),
    ]);
    (git.to_path_buf(), args)
}

/// R10：列出被忽略规则命中、但仍被跟踪的文件（NUL 分隔，调用方流式读取）。
pub(crate) fn ignored_tracked_files_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("ls-files"),
        OsString::from("-z"),
        OsString::from("--cached"),
        OsString::from("--ignored"),
        OsString::from("--exclude-standard"),
    ]);
    (git.to_path_buf(), args)
}

/// R10：取消跟踪（只从索引移除，保留工作区文件）。路径经 stdin 以 NUL 分隔传入，避免参数过长；
/// 全局 `--literal-pathspecs` 让路径按字面匹配。不加 `-q`：Git 逐条输出 `rm '<path>'` 供核对。
pub(crate) fn untrack_paths_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("rm"),
        OsString::from("--cached"),
        OsString::from("-r"),
        OsString::from("--ignore-unmatch"),
        OsString::from("--pathspec-from-file=-"),
        OsString::from("--pathspec-file-nul"),
    ]);
    (git.to_path_buf(), args)
}

/// 只读解析 `commit.template` 路径（`--path` 自动展开 `~`）。
#[allow(dead_code)]
pub(crate) fn commit_template_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend(
        ["config", "--get", "--path", "--", "commit.template"].map(OsString::from),
    );
    (git.to_path_buf(), args)
}

/// 上游分支与本地分支不同名时（例如 feature 跟踪 origin/develop），`push.default=simple` 会拒绝推送。
/// 这里只对这一次调用改用 `upstream` 模式，把当前分支推到它跟踪的那条远程分支；不改用户配置，也不强推。
pub(crate) fn push_to_upstream_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("-c"),
        OsString::from("push.default=upstream"),
        OsString::from("push"),
        OsString::from("--porcelain"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn publish_command(
    git: &Path,
    root: &Path,
    remote: &str,
    branch: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--set-upstream"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(branch),
    ]);
    (git.to_path_buf(), args)
}

/// 把本地分支推送为远程上的（可能不同名的）新分支并建立跟踪：不强推。
pub(crate) fn publish_as_command(
    git: &Path,
    root: &Path,
    remote: &str,
    branch: &str,
    remote_branch: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--set-upstream"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("refs/heads/{branch}:refs/heads/{remote_branch}")),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn push_urls_command(git: &Path, root: &Path, remote: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend(["remote", "get-url", "--push", "--all", "--", remote].map(OsString::from));
    (git.to_path_buf(), args)
}

pub(crate) fn config_values_command(git: &Path, root: &Path, key: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend(["config", "--null", "--get-all", "--", key].map(OsString::from));
    (git.to_path_buf(), args)
}

pub(crate) fn set_config_in_file_command(
    git: &Path,
    root: &Path,
    file: &Path,
    key: &str,
    value: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("config"),
        OsString::from("--no-includes"),
        OsString::from("--file"),
        file.as_os_str().to_os_string(),
        OsString::from("--"),
        OsString::from(key),
        OsString::from(value),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn push_continuation_command(
    git: &Path,
    root: &Path,
    remote: &str,
    oid: &str,
    destination: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("-c"),
        OsString::from(format!("remote.{remote}.mirror=false")),
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--no-follow-tags"),
        OsString::from("--recurse-submodules=no"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("{oid}:{destination}")),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn set_upstream_to_command(
    git: &Path,
    root: &Path,
    upstream: &str,
    branch: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("branch"),
        OsString::from(format!("--set-upstream-to={upstream}")),
        OsString::from("--"),
        OsString::from(branch),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn delete_remote_branch_command(
    git: &Path,
    root: &Path,
    remote: &str,
    branch: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--delete"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("refs/heads/{branch}")),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn branch_list_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    let format = "%(refname)\u{1f}%(upstream:short)\u{1f}%(worktreepath)\u{1f}%(HEAD)\u{1f}%(objectname)\u{1f}%(symref:short)".to_string();
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from("--format"),
        OsString::from(format),
        OsString::from("refs/heads"),
        OsString::from("refs/remotes"),
    ]);
    (git.to_path_buf(), args)
}

/// 列出已完整合入 `base`（完整引用名，例如 `refs/heads/main`）的本地和远程跟踪分支。
pub(crate) fn merged_branches_command(git: &Path, root: &Path, base: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from("--format"),
        OsString::from("%(refname)"),
        OsString::from("--merged"),
        OsString::from(base),
        OsString::from("refs/heads"),
        OsString::from("refs/remotes"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn check_branch_command(git: &Path, root: &Path, name: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("check-ref-format"),
        OsString::from("--branch"),
        OsString::from(name),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn create_branch_command(git: &Path, root: &Path, name: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("branch"),
        OsString::from("--"),
        OsString::from(name),
    ]);
    (git.to_path_buf(), args)
}

/// 从指定起点创建分支：`git branch --no-track -- <name> <start>`（起点已由调用方核对过）。
pub(crate) fn create_branch_at_command(
    git: &Path,
    root: &Path,
    name: &str,
    start: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("branch"),
        OsString::from("--no-track"),
        OsString::from("--"),
        OsString::from(name),
        OsString::from(start),
    ]);
    (git.to_path_buf(), args)
}

/// 新建分支并检出到新的附属工作区：`git worktree add -b <name> -- <path> <start>`。
/// 不带 `--force`：目标已存在、分支已存在或已被其他工作区检出时由 Git 拒绝。
pub(crate) fn worktree_add_command(
    git: &Path,
    root: &Path,
    name: &str,
    target: &Path,
    start: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("worktree"),
        OsString::from("add"),
        OsString::from("-b"),
        OsString::from(name),
        OsString::from("--"),
        target.as_os_str().to_os_string(),
        OsString::from(start),
    ]);
    (git.to_path_buf(), args)
}

/// R6：基于已有本地分支检出到新附属工作区：`git worktree add -- <path> <branch>`。
#[allow(dead_code)]
pub(crate) fn worktree_add_existing_command(
    git: &Path,
    root: &Path,
    target: &Path,
    branch: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("worktree"),
        OsString::from("add"),
        OsString::from("--"),
        target.as_os_str().to_os_string(),
        OsString::from(branch),
    ]);
    (git.to_path_buf(), args)
}

/// R6：以游离 HEAD 模式基于指定提交创建附属工作区：`git worktree add --detach -- <path> <commit>`。
#[allow(dead_code)]
pub(crate) fn worktree_add_detach_command(
    git: &Path,
    root: &Path,
    target: &Path,
    commit: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("worktree"),
        OsString::from("add"),
        OsString::from("--detach"),
        OsString::from("--"),
        target.as_os_str().to_os_string(),
        OsString::from(commit),
    ]);
    (git.to_path_buf(), args)
}

/// R6：预览或执行失效工作区元数据清理：`git worktree prune [--dry-run] --verbose`。
#[allow(dead_code)]
pub(crate) fn worktree_prune_command(
    git: &Path,
    root: &Path,
    dry_run: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, dry_run);
    args.extend([OsString::from("worktree"), OsString::from("prune")]);
    if dry_run {
        args.push(OsString::from("--dry-run"));
    }
    args.push(OsString::from("--verbose"));
    (git.to_path_buf(), args)
}

/// R6：锁定附属工作区并可选附带原因：`git worktree lock [--reason <reason>] -- <path>`。
#[allow(dead_code)]
pub(crate) fn worktree_lock_command(
    git: &Path,
    root: &Path,
    target: &Path,
    reason: Option<&str>,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("worktree"), OsString::from("lock")]);
    if let Some(reason) = reason.map(str::trim).filter(|text| !text.is_empty()) {
        args.push(OsString::from("--reason"));
        args.push(OsString::from(reason));
    }
    args.push(OsString::from("--"));
    args.push(target.as_os_str().to_os_string());
    (git.to_path_buf(), args)
}

/// R6：解锁附属工作区：`git worktree unlock -- <path>`。
#[allow(dead_code)]
pub(crate) fn worktree_unlock_command(
    git: &Path,
    root: &Path,
    target: &Path,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("worktree"),
        OsString::from("unlock"),
        OsString::from("--"),
        target.as_os_str().to_os_string(),
    ]);
    (git.to_path_buf(), args)
}

/// 重命名本地分支：`git branch -m -- <old> <new>`（不加 -M，目标已存在时由 Git 拒绝）。
pub(crate) fn rename_branch_command(
    git: &Path,
    root: &Path,
    old: &str,
    new: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("branch"),
        OsString::from("-m"),
        OsString::from("--"),
        OsString::from(old),
        OsString::from(new),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn switch_command(git: &Path, root: &Path, name: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("switch"),
        OsString::from("--"),
        OsString::from(name),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn switch_track_command(
    git: &Path,
    root: &Path,
    remote_branch: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("switch"),
        OsString::from("--track"),
        OsString::from("--"),
        OsString::from(remote_branch),
    ]);
    (git.to_path_buf(), args)
}

/// 以指定名称新建跟踪远程分支的本地分支并切换：`git switch -c <local> --track <remote/branch>`。
pub(crate) fn switch_track_as_command(
    git: &Path,
    root: &Path,
    local: &str,
    remote_branch: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("switch"),
        OsString::from("--track"),
        OsString::from("-c"),
        OsString::from(local),
        OsString::from(remote_branch),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn delete_branch_command(
    git: &Path,
    root: &Path,
    name: &str,
    force: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("branch"),
        OsString::from(if force { "-D" } else { "-d" }),
        OsString::from("--"),
        OsString::from(name),
    ]);
    (git.to_path_buf(), args)
}

/// 一次读出全部本地分支相对上游的领先/落后：`for-each-ref` 只走一遍引用，几百个分支也只起一个进程。
/// 字段：引用名、上游短名、`ahead N, behind M` / `gone`、上游所在远程名、上游在远程上的引用名。
pub(crate) fn branch_tracking_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    let format = "%(refname)\u{1f}%(upstream:short)\u{1f}%(upstream:track,nobracket)\u{1f}%(upstream:remotename)\u{1f}%(upstream:remoteref)\u{1f}%(push:remotename)".to_string();
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from("--format"),
        OsString::from(format),
        OsString::from("refs/heads"),
    ]);
    (git.to_path_buf(), args)
}

/// 不切换分支地快进一个本地分支：`git fetch -- <remote> <remoteref>:refs/heads/<name>`。
/// refspec 不带 `+`，不能快进时由 Git 拒绝，本地分支保持原样。
pub(crate) fn fetch_into_branch_command(
    git: &Path,
    root: &Path,
    remote: &str,
    remote_ref: &str,
    name: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("fetch"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("{remote_ref}:refs/heads/{name}")),
    ]);
    (git.to_path_buf(), args)
}

/// 不切换分支地推送一个本地分支到它的上游：`git push -- <remote> refs/heads/<name>:<remoteref>`，不强推。
pub(crate) fn push_branch_to_command(
    git: &Path,
    root: &Path,
    remote: &str,
    name: &str,
    remote_ref: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("refs/heads/{name}:{remote_ref}")),
    ]);
    (git.to_path_buf(), args)
}

/// 标签列表字段（以 `\u{1f}` 分隔，每条记录以 NUL 结尾，正文可能多行）：
/// 名称、对象类型、对象、解引用对象、打标签人、打标签时间、创建时间、标题、
/// 目标提交标题（轻量/附注两种取法）、目标提交作者（两种）、目标提交时间（两种）、是否签名（有签名为 `1`）、正文。
/// 正文放最后，按字段数切分时即使正文里含分隔符也不会错位。
pub(crate) const TAG_LIST_FIELDS: usize = 15;

pub(crate) fn tag_list_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    let format = [
        "%(refname:short)",
        "%(objecttype)",
        "%(objectname)",
        "%(*objectname)",
        "%(taggername)",
        "%(taggerdate:unix)",
        "%(creatordate:unix)",
        "%(subject)",
        "%(*subject)",
        "%(authorname)",
        "%(*authorname)",
        "%(committerdate:unix)",
        "%(*committerdate:unix)",
        // 只需要知道有没有签名：输出标记而不是整段签名块，长列表不必搬运数百字节的 PGP/SSH 签名。
        "%(if)%(contents:signature)%(then)1%(end)",
        "%(contents:body)",
    ]
    .join("\u{1f}")
        + "%00";
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from("--sort=-version:refname"),
        OsString::from("--format"),
        OsString::from(format),
        OsString::from("refs/tags"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn check_tag_command(git: &Path, root: &Path, name: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("check-ref-format"),
        OsString::from(format!("refs/tags/{name}")),
    ]);
    (git.to_path_buf(), args)
}

#[allow(dead_code)]
pub(crate) fn create_tag_command(
    git: &Path,
    root: &Path,
    name: &str,
    target: &str,
    message: &str,
) -> (PathBuf, Vec<OsString>) {
    create_tag_command_with_sign(git, root, name, target, message, false)
}

/// R6：创建轻量、附注（`-a`）或签名（`-s`）标签。
pub(crate) fn create_tag_command_with_sign(
    git: &Path,
    root: &Path,
    name: &str,
    target: &str,
    message: &str,
    sign: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.push(OsString::from("tag"));
    if sign {
        args.extend([
            OsString::from("-s"),
            OsString::from("-m"),
            OsString::from(message),
        ]);
    } else if !message.trim().is_empty() {
        args.extend([
            OsString::from("-a"),
            OsString::from("-m"),
            OsString::from(message),
        ]);
    }
    args.extend([
        OsString::from("--"),
        OsString::from(name),
        OsString::from(target),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn delete_tag_command(git: &Path, root: &Path, name: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("tag"),
        OsString::from("-d"),
        OsString::from("--"),
        OsString::from(name),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn push_tag_command(
    git: &Path,
    root: &Path,
    remote: &str,
    name: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("refs/tags/{name}")),
    ]);
    (git.to_path_buf(), args)
}

/// R6：受保护删除远程标签：`git push --porcelain --delete -- <remote> refs/tags/<name>`。
#[allow(dead_code)]
pub(crate) fn delete_remote_tag_command(
    git: &Path,
    root: &Path,
    remote: &str,
    name: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--delete"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("refs/tags/{name}")),
    ]);
    (git.to_path_buf(), args)
}

fn repo_prefix(root: &Path, optional_locks: bool) -> Vec<OsString> {
    let mut args = vec![
        OsString::from("-c"),
        OsString::from("core.quotePath=false"),
        OsString::from("--literal-pathspecs"),
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
    ];
    if optional_locks {
        args.push(OsString::from("--no-optional-locks"));
    }
    args
}

fn null_device() -> &'static str {
    if cfg!(windows) {
        "NUL"
    } else {
        "/dev/null"
    }
}

pub(crate) const HISTORY_PAGE_SIZE: u32 = 100;
const EMPTY_TREE_SHA1: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256: &str = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

/// 与 `oid` 同一对象格式的空树。`oid` 是同一仓库里的完整提交标识：SHA-1 为 40 位，SHA-256 为 64 位。
/// 两种格式的空树标识不同，用错时 Git 会报告找不到对象。
pub(crate) fn empty_tree_for(oid: &str) -> &'static str {
    if oid.len() == EMPTY_TREE_SHA256.len() {
        EMPTY_TREE_SHA256
    } else {
        EMPTY_TREE_SHA1
    }
}

pub(crate) fn is_empty_tree(oid: &str) -> bool {
    oid == EMPTY_TREE_SHA1 || oid == EMPTY_TREE_SHA256
}

fn history_format() -> OsString {
    OsString::from("--pretty=format:%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e")
}

/// 历史读取范围。默认是当前 HEAD，不再带 `--all`。
#[derive(Clone, Debug, Default)]
pub(crate) struct HistoryLog {
    pub scope_all: bool,
    pub revision: Option<String>,
    /// R6：多分支叠加查询的已校验完整引用列表（在 `--` 之前展开为独立参数）。
    pub revisions: Vec<String>,
    pub author: Option<String>,
    pub grep: Option<String>,
    /// R5 Pickaxe 代码改动检索模式（配合 `pickaxe_regex` 选择 `-S` 或 `-G`）。
    pub pickaxe: Option<String>,
    /// 为 true 时使用 `-G<regex>`，否则使用 `-S<string>`。
    pub pickaxe_regex: bool,
    /// 为 true 时提交说明检索使用 `--extended-regexp`，否则使用 `--fixed-strings`。
    pub grep_regex: bool,
    /// 为 true 时区分大小写（省略 `-i`）。
    pub case_sensitive: bool,
    /// 仅主线第一父提交（`--first-parent`）。
    pub first_parent: bool,
    /// 隐藏合并提交（`--no-merges`）。
    pub no_merges: bool,
    pub path: Option<PathBuf>,
    pub follow: bool,
    pub skip: Option<u32>,
    pub max_count: Option<u32>,
    pub hits_only: bool,
    /// 与 `--follow` 一起用，列出该提交里当时的路径。调用方据此翻到下一页。
    pub name_status: bool,
    /// 「未推送」范围在没有上游时用：排除所有远程跟踪分支上已有的提交（`--not --remotes`）。
    pub exclude_remotes: bool,
}

pub(crate) fn history_log_command(git: &Path, root: &Path, log: &HistoryLog) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.push(OsString::from("log"));
    args.push(OsString::from("--date=unix"));
    if log.hits_only && log.name_status {
        // 记录分隔符放在提交前面，后面的 -z --name-status 才能跟在同一条记录上。
        args.push(OsString::from("--pretty=format:%x1e%H%x1f%at"));
    } else if log.hits_only {
        args.push(OsString::from("--pretty=format:%H%x1f%at%x1e"));
    } else {
        args.push(history_format());
    }
    if !log.case_sensitive
        && (log.author.is_some() || log.grep.is_some() || log.pickaxe.is_some())
    {
        args.push(OsString::from("-i"));
    }
    if log.author.is_some() || log.grep.is_some() {
        if log.grep_regex {
            args.push(OsString::from("--extended-regexp"));
        } else {
            args.push(OsString::from("--fixed-strings"));
        }
    }
    if let Some(author) = &log.author {
        args.push(OsString::from(format!("--author={author}")));
    }
    if let Some(grep) = &log.grep {
        args.push(OsString::from(format!("--grep={grep}")));
    }
    if let Some(pickaxe) = &log.pickaxe {
        if log.pickaxe_regex {
            args.push(OsString::from(format!("-G{pickaxe}")));
        } else {
            args.push(OsString::from(format!("-S{pickaxe}")));
        }
    }
    if log.first_parent {
        args.push(OsString::from("--first-parent"));
    }
    if log.no_merges {
        args.push(OsString::from("--no-merges"));
    }
    if log.follow {
        args.push(OsString::from("--follow"));
    }
    if log.name_status {
        args.push(OsString::from("-z"));
        args.push(OsString::from("--name-status"));
    }
    if log.scope_all {
        args.push(OsString::from("--all"));
    } else if !log.revisions.is_empty() {
        for rev in &log.revisions {
            args.push(OsString::from(rev));
        }
    } else if let Some(revision) = &log.revision {
        args.push(OsString::from(revision));
    }
    if log.exclude_remotes && !log.scope_all {
        args.push(OsString::from("--not"));
        args.push(OsString::from("--remotes"));
    }
    // Git 先执行 --skip，再在真正显示提交时用 --follow 改路径。两者同时出现会跳过
    // 重命名提交，旧路径上的更早提交就消失了。
    if let Some(skip) = log.skip.filter(|_| !log.follow) {
        args.push(OsString::from(format!("--skip={skip}")));
    }
    if let Some(max_count) = log.max_count {
        args.push(OsString::from(format!("--max-count={max_count}")));
    }
    args.push(OsString::from("--"));
    if let Some(path) = &log.path {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// R5 行历史自定义提交头标记（与 diff 行正交，避免被文件内容伪造）。
#[allow(dead_code)]
pub(crate) const LINE_HISTORY_MARKER: &str = "TWIGLANE_LH";

/// R5：`git log -L <start>,<end>:<file>` 选区行历史命令构造器。
#[allow(dead_code)]
pub(crate) fn line_history_command(
    git: &Path,
    root: &Path,
    relative: &Path,
    start_line: u32,
    end_line: u32,
    rev: Option<&str>,
    max_count: u32,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("--date=unix"),
        OsString::from(format!(
            "--pretty=format:%x1e{LINE_HISTORY_MARKER}%x1f%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e"
        )),
        OsString::from(format!("--max-count={max_count}")),
    ]);
    if let Some(rev) = rev {
        args.push(OsString::from(rev));
    }
    let posix_path = relative.to_string_lossy().replace('\\', "/");
    args.push(OsString::from("-L"));
    args.push(OsString::from(format!("{start_line},{end_line}:{posix_path}")));
    (git.to_path_buf(), args)
}

pub(crate) fn show_current_branch_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("branch"), OsString::from("--show-current")]);
    (git.to_path_buf(), args)
}

pub(crate) fn local_branch_names_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from("--format=%(refname:short)"),
        OsString::from("refs/heads"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn verify_local_branch_command(
    git: &Path,
    root: &Path,
    name: &str,
) -> (PathBuf, Vec<OsString>) {
    verify_branch_ref_command(git, root, &format!("refs/heads/{name}"))
}

/// R6：校验完整分支引用（调用方保证以 `refs/heads/` 或 `refs/remotes/` 开头，绝不以 `-` 开头）。
pub(crate) fn verify_branch_ref_command(
    git: &Path,
    root: &Path,
    full_ref: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-parse"),
        OsString::from("--verify"),
        OsString::from("--quiet"),
        OsString::from(full_ref),
    ]);
    (git.to_path_buf(), args)
}

/// 先输出 HEAD，再输出上游。在没有可解析的上游时，Git 仍保留先输出的 HEAD。
pub(crate) fn unpushed_tips_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-parse"),
        OsString::from("--revs-only"),
        OsString::from("--no-flags"),
        OsString::from("HEAD^{commit}"),
        OsString::from("@{upstream}"),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn history_details_command(
    git: &Path,
    root: &Path,
    oids: &[String],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("--no-walk"),
        OsString::from("--date=unix"),
        history_format(),
    ]);
    for oid in oids {
        args.push(OsString::from(oid));
    }
    args.push(OsString::from("--"));
    (git.to_path_buf(), args)
}

/// 区间内的提交数：有起点时 `<base>..<head>`，否则 `<head>` 可达的全部提交（只用于已校验的提交标识）。
pub(crate) fn rev_list_count_command(
    git: &Path,
    root: &Path,
    base: Option<&str>,
    head: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("rev-list"), OsString::from("--count")]);
    match base {
        Some(base) => args.push(OsString::from(format!("{base}..{head}"))),
        None => args.push(OsString::from(head)),
    }
    args.push(OsString::from("--"));
    (git.to_path_buf(), args)
}

pub(crate) fn ancestor_command(
    git: &Path,
    root: &Path,
    ancestor: &str,
    descendant: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("merge-base"),
        OsString::from("--is-ancestor"),
        OsString::from(ancestor),
        OsString::from(descendant),
    ]);
    (git.to_path_buf(), args)
}

/// 两个提交之间新增了多少提交（`from..to`，只用于已校验的提交标识）。
pub(crate) fn commits_between_count_command(
    git: &Path,
    root: &Path,
    from: &str,
    to: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-list"),
        OsString::from("--count"),
        OsString::from(format!("{from}..{to}")),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn cherry_pick_range_command(
    git: &Path,
    root: &Path,
    oids: &[String],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.push(OsString::from("cherry-pick"));
    for oid in oids {
        args.push(OsString::from(oid));
    }
    (git.to_path_buf(), args)
}

pub(crate) fn detach_at_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("switch"),
        OsString::from("--detach"),
        OsString::from("--"),
        OsString::from(oid),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn commit_header_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("-1"),
        OsString::from("--date=unix"),
        history_format(),
        OsString::from(oid),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn commit_detail_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("-1"),
        OsString::from("--pretty=format:%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e%x00%B"),
        OsString::from(oid),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

/// 读取提交对象原文，只用来判断头部是否带签名（`gpgsig`/`gpgsig-sha256`）。
/// `%G?` 在未配置 `gpg.ssh.allowedSignersFile` 时对已签名提交也返回 `N`，不能单靠它区分“未签名”。
pub(crate) fn commit_object_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("cat-file"),
        OsString::from("commit"),
        OsString::from(oid),
    ]);
    (git.to_path_buf(), args)
}

/// 让 Git 校验提交签名：结果码、签名者、密钥与指纹，以 0x1f 分隔。
pub(crate) fn commit_signature_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("-1"),
        OsString::from("--no-walk"),
        OsString::from("--pretty=format:%G?%x1f%GS%x1f%GK%x1f%GF"),
        OsString::from(oid),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn any_commit_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-list"),
        OsString::from("-n"),
        OsString::from("1"),
        OsString::from("--all"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn ref_labels_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from(
            "--format=%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)%09%(refname)%09%(HEAD)",
        ),
        OsString::from("HEAD"),
        OsString::from("refs/heads"),
        OsString::from("refs/remotes"),
        OsString::from("refs/tags"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn diff_tree_command(
    git: &Path,
    root: &Path,
    parent: Option<&str>,
    commit: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff-tree"),
        OsString::from("-z"),
        OsString::from("--no-commit-id"),
        OsString::from("--name-status"),
        OsString::from("--find-renames"),
        OsString::from("-r"),
    ]);
    if let Some(parent) = parent {
        args.push(OsString::from(parent));
        args.push(OsString::from(commit));
    } else {
        args.push(OsString::from("--root"));
        args.push(OsString::from(commit));
    }
    (git.to_path_buf(), args)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn commit_diff_command(
    git: &Path,
    root: &Path,
    parent: &str,
    commit: &str,
    paths: &[PathBuf],
    context: u32,
    as_text: bool,
    algorithm: crate::model::DiffAlgorithm,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.push(OsString::from("diff"));
    if as_text {
        args.push(OsString::from("--text"));
    }
    args.extend([
        OsString::from("--no-color"),
        OsString::from("--no-ext-diff"),
        OsString::from("--no-textconv"),
        OsString::from("--find-renames"),
    ]);
    if let Some(flag) = algorithm.as_git_arg() {
        args.push(OsString::from(flag));
    }
    args.extend([
        OsString::from(format!("--unified={context}")),
        OsString::from(parent),
        OsString::from(commit),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

pub(crate) fn commit_numstat_command(
    git: &Path,
    root: &Path,
    parent: &str,
    commit: &str,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff"),
        OsString::from("--numstat"),
        OsString::from("-z"),
        OsString::from(parent),
        OsString::from(commit),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

pub(crate) fn stash_list_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("stash"),
        OsString::from("list"),
        OsString::from("--format=%H%x1f%ct%x1f%P%x1f%gs"),
    ]);
    (git.to_path_buf(), args)
}

fn stash_prefix(root: &Path) -> Vec<OsString> {
    // stash push -u removes untracked files with pathspec magic. Global
    // --literal-pathspecs records them but leaves the worktree copy in place.
    vec![
        OsString::from("-c"),
        OsString::from("core.quotePath=false"),
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
    ]
}

#[allow(dead_code)]
pub(crate) fn stash_push_command(
    git: &Path,
    root: &Path,
    include_untracked: bool,
    message: Option<&str>,
) -> (PathBuf, Vec<OsString>) {
    stash_push_options_command(git, root, include_untracked, false, false, message, &[])
}

/// R3：支持局部路径（`:(literal)` 前缀防 pathspec magic）、`--staged` 与 `--keep-index` 的 `git stash push`。
pub(crate) fn stash_push_options_command(
    git: &Path,
    root: &Path,
    include_untracked: bool,
    staged_only: bool,
    keep_index: bool,
    message: Option<&str>,
    paths: &[String],
) -> (PathBuf, Vec<OsString>) {
    let mut args = stash_prefix(root);
    args.extend([OsString::from("stash"), OsString::from("push")]);
    if staged_only {
        args.push(OsString::from("--staged"));
    } else {
        if include_untracked {
            args.push(OsString::from("--include-untracked"));
        }
        if keep_index {
            args.push(OsString::from("--keep-index"));
        }
    }
    if let Some(message) = message {
        args.push(OsString::from("-m"));
        args.push(OsString::from(message));
    }
    if !paths.is_empty() {
        args.push(OsString::from("--"));
        for path in paths {
            let normalized = path.replace('\\', "/");
            args.push(OsString::from(format!(":(literal){normalized}")));
        }
    }
    (git.to_path_buf(), args)
}

/// R3：从指定 `stash@{index}` 创建并切换到新分支：`git stash branch <branch> <stash_ref>`。
#[allow(dead_code)]
pub(crate) fn stash_branch_command(
    git: &Path,
    root: &Path,
    branch_name: &str,
    stash_ref: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = stash_prefix(root);
    args.extend([
        OsString::from("stash"),
        OsString::from("branch"),
        OsString::from(branch_name),
        OsString::from(stash_ref),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn stash_apply_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = stash_prefix(root);
    args.extend([
        OsString::from("stash"),
        OsString::from("apply"),
        OsString::from(oid),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn stash_drop_command(git: &Path, root: &Path, stash_ref: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = stash_prefix(root);
    args.extend([
        OsString::from("stash"),
        OsString::from("drop"),
        OsString::from(stash_ref),
    ]);
    (git.to_path_buf(), args)
}

/// 工作区或暂存区全部文件的 `--numstat -z`。重命名记录是 `added\tdeleted\t\0old\0new\0`。
pub(crate) fn numstat_command(git: &Path, root: &Path, staged: bool) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.push(OsString::from("diff"));
    if staged {
        args.push(OsString::from("--cached"));
    }
    args.extend([
        OsString::from("--numstat"),
        OsString::from("-z"),
        OsString::from("--find-renames"),
    ]);
    (git.to_path_buf(), args)
}

/// 任务净状态的文件队列：起点提交对工作区的名称与状态（含重命名检测）。
pub(crate) fn task_name_status_command(
    git: &Path,
    root: &Path,
    baseline: &str,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff"),
        OsString::from("-z"),
        OsString::from("--name-status"),
        OsString::from("--find-renames"),
        OsString::from(baseline),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// 与 `task_name_status_command` 同一范围的增删行数：二进制记作两个 `-`。
pub(crate) fn task_numstat_command(
    git: &Path,
    root: &Path,
    baseline: &str,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff"),
        OsString::from("--numstat"),
        OsString::from("-z"),
        OsString::from("--find-renames"),
        OsString::from(baseline),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// 单条路径的状态：任务快照只关心这一条路径的两侧状态、未跟踪与冲突。
pub(crate) fn path_status_command(git: &Path, root: &Path, relative: &Path) -> (PathBuf, Vec<OsString>) {
    let (program, mut args) = status_command(git, root);
    args.push(OsString::from("--"));
    args.push(relative.as_os_str().to_os_string());
    (program, args)
}

/// 某个提交（或树）里一条路径的条目：任务快照用它给出起点侧的内容版本。
pub(crate) fn ls_tree_entry_command(
    git: &Path,
    root: &Path,
    tree: &str,
    relative: &Path,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("ls-tree"),
        OsString::from("-z"),
        OsString::from("--full-tree"),
        OsString::from(tree),
        OsString::from("--"),
    ]);
    args.push(relative.as_os_str().to_os_string());
    (git.to_path_buf(), args)
}

/// 工作区文件的内容版本：只算对象 id，不加 `-w`，因此不写对象库。只读通道用。
pub(crate) fn read_object_hash_command(
    git: &Path,
    root: &Path,
    relative: &Path,
) -> (PathBuf, Vec<OsString>) {
    let mut args = vec![
        OsString::from("--literal-pathspecs"),
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
        OsString::from("--no-optional-locks"),
        OsString::from("hash-object"),
        OsString::from("--"),
    ];
    args.push(relative.as_os_str().to_os_string());
    (git.to_path_buf(), args)
}

pub(super) fn task_scope_command(git: &Path, root: &Path, arguments: &[&str]) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend(arguments.iter().map(OsString::from));
    (git.to_path_buf(), args)
}

pub(crate) fn rev_parse_command(git: &Path, root: &Path, revision: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-parse"),
        OsString::from("--verify"),
        OsString::from(revision),
    ]);
    (git.to_path_buf(), args)
}

/// 仓库的提交缩写长度：`rev-parse --short` 按 core.abbrev 取值，未设置时由 Git 按对象数自动放长（最少 7 位），
/// 与 `git log --oneline` 的显示一致。只读，不写入仓库。
pub(crate) fn abbrev_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-parse"),
        OsString::from("--short"),
        OsString::from("--verify"),
        OsString::from("--quiet"),
        OsString::from("HEAD"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn ignored_files_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("ls-files"),
        OsString::from("-z"),
        OsString::from("-o"),
        OsString::from("-i"),
        OsString::from("--exclude-standard"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn merge_no_commit_command(git: &Path, root: &Path, branch: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("merge"),
        OsString::from("--no-commit"),
        OsString::from("--no-ff"),
        OsString::from("--no-edit"),
        OsString::from("--"),
        OsString::from(branch),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn merge_ff_only_command(git: &Path, root: &Path, branch: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("merge"),
        OsString::from("--ff-only"),
        OsString::from("--no-edit"),
        OsString::from("--"),
        OsString::from(branch),
    ]);
    (git.to_path_buf(), args)
}

/// R2：压缩合并（Squash Merge）：将来源分支的净改动汇总到当前分支暂存区，不自动创建提交。
pub(crate) fn merge_squash_command(git: &Path, root: &Path, branch: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("merge"),
        OsString::from("--squash"),
        OsString::from("--"),
        OsString::from(branch),
    ]);
    (git.to_path_buf(), args)
}

/// R2：安全中止冲突中的 Squash 合并：`git reset --merge HEAD`。
pub(crate) fn reset_merge_head_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("reset"),
        OsString::from("--merge"),
        OsString::from("HEAD"),
    ]);
    (git.to_path_buf(), args)
}

/// `target..source` 上待带入的提交（最新在前），格式与历史列表一致。
pub(crate) fn merge_incoming_log_command(
    git: &Path,
    root: &Path,
    target: &str,
    source: &str,
    limit: u32,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("--date=unix"),
        history_format(),
        OsString::from(format!("--max-count={limit}")),
        OsString::from(format!("{target}..{source}")),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

/// 输出 `<只在 target 的提交数>\t<只在 source 的提交数>`。
pub(crate) fn merge_divergence_command(
    git: &Path,
    root: &Path,
    target: &str,
    source: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-list"),
        OsString::from("--left-right"),
        OsString::from("--count"),
        OsString::from(format!("{target}...{source}")),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

/// 两个分支的共同祖先（只取一个）。
pub(crate) fn merge_base_command(
    git: &Path,
    root: &Path,
    target: &str,
    source: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("merge-base"),
        OsString::from(target),
        OsString::from(source),
    ]);
    (git.to_path_buf(), args)
}

/// 包含某个提交的本地与远程分支。
pub(crate) fn branches_containing_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from(format!("--contains={oid}")),
        OsString::from("--format=%(refname)"),
        OsString::from("refs/heads"),
        OsString::from("refs/remotes"),
    ]);
    (git.to_path_buf(), args)
}

/// 把当前分支推送到指定远程的同名分支；不强推，不改上游。
pub(crate) fn push_to_remote_command(
    git: &Path,
    root: &Path,
    remote: &str,
    branch: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("push"),
        OsString::from("--porcelain"),
        OsString::from("--"),
        OsString::from(remote),
        OsString::from(format!("refs/heads/{branch}:refs/heads/{branch}")),
    ]);
    (git.to_path_buf(), args)
}

/// 来源相对共同祖先改了哪些文件（即合并会带入的文件）。
pub(crate) fn merge_incoming_files_command(
    git: &Path,
    root: &Path,
    target: &str,
    source: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff"),
        OsString::from("--name-status"),
        OsString::from("-z"),
        OsString::from("--find-renames"),
        OsString::from(format!("{target}...{source}")),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

/// 不碰工作区与索引的试合并（Git 2.38+）：退出码 0 无冲突、1 有冲突，其余视为无法预测。
pub(crate) fn merge_tree_command(
    git: &Path,
    root: &Path,
    target: &str,
    source: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("merge-tree"),
        OsString::from("--write-tree"),
        OsString::from("--name-only"),
        OsString::from("--no-messages"),
        OsString::from("-z"),
        OsString::from(target),
        OsString::from(source),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn merge_abort_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("merge"), OsString::from("--abort")]);
    (git.to_path_buf(), args)
}

/// 沿用变基或拣选已经准备好的说明，不打开编辑器，也不改写说明。
pub(crate) fn commit_no_edit_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("commit"), OsString::from("--no-edit")]);
    (git.to_path_buf(), args)
}

/// 非交互变基。不传 `--interactive`，也不提供逐条挑选、压缩或跳过。
pub(crate) fn rebase_command(git: &Path, root: &Path, base: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("rebase"),
        OsString::from("--"),
        OsString::from(base),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn rebase_continue_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("rebase"), OsString::from("--continue")]);
    (git.to_path_buf(), args)
}

pub(crate) fn rebase_abort_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("rebase"), OsString::from("--abort")]);
    (git.to_path_buf(), args)
}

/// 交互式变基：唯一带 `-i` 的序列命令。待办清单与提交说明由本程序的编辑器助手按确认过的计划写入（见
/// `rebase_editor`）。关掉 autosquash/autostash，并在 Git 支持时关掉 update-refs 与 rebase-merges
/// （`rebase.rebaseMerges=true` 会生成 label/reset 指令，与确认的计划不符），只改写当前分支。
/// `base` 由调用方校验为完整提交标识。不跳过、不推送。
pub(crate) fn interactive_rebase_command(
    git: &Path,
    root: &Path,
    base: &str,
    no_update_refs: bool,
    no_rebase_merges: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("rebase"),
        OsString::from("--interactive"),
        OsString::from("--no-autosquash"),
        OsString::from("--no-autostash"),
    ]);
    if no_update_refs {
        args.push(OsString::from("--no-update-refs"));
    }
    if no_rebase_merges {
        args.push(OsString::from("--no-rebase-merges"));
    }
    args.push(OsString::from(base));
    (git.to_path_buf(), args)
}

/// 交互式变基计划的提交：`%H \x1f %P \x1f %an \x1f %at \x1f %B \x1e`，由新到旧。只读。
pub(crate) fn interactive_rebase_log_command(
    git: &Path,
    root: &Path,
    range: &str,
    limit: usize,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("--no-color"),
        OsString::from("--topo-order"),
        OsString::from(format!("--max-count={limit}")),
        OsString::from("--format=%H%x1f%P%x1f%an%x1f%at%x1f%B%x1e"),
        OsString::from(range),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

/// 各远程上与当前分支同名的远程跟踪引用（`refs/remotes/*/<branch>`）。只读，用于查本地推送记录。
pub(crate) fn remote_branch_refs_command(git: &Path, root: &Path, branch: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from("--format=%(refname)"),
        OsString::from(format!("refs/remotes/*/{branch}")),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn cherry_pick_continue_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("cherry-pick"), OsString::from("--continue")]);
    (git.to_path_buf(), args)
}

pub(crate) fn cherry_pick_abort_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("cherry-pick"), OsString::from("--abort")]);
    (git.to_path_buf(), args)
}

/// 多提交还原按参数顺序（调用方已按由新到旧排好）生成逆向提交。
/// `--no-edit` 沿用 Git 生成的 `Revert "..."` 说明，不打开编辑器；不跳过、不推送。
pub(crate) fn revert_command(git: &Path, root: &Path, oids: &[String]) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("revert"), OsString::from("--no-edit")]);
    for oid in oids {
        args.push(OsString::from(oid));
    }
    (git.to_path_buf(), args)
}

pub(crate) fn revert_continue_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("revert"), OsString::from("--continue")]);
    (git.to_path_buf(), args)
}

pub(crate) fn revert_abort_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("revert"), OsString::from("--abort")]);
    (git.to_path_buf(), args)
}

pub(crate) fn unmerged_index_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("ls-files"),
        OsString::from("-u"),
        OsString::from("-z"),
    ]);
    (git.to_path_buf(), args)
}

/// 批量查对象类型与大小：对象名逐行从 stdin 写入，输出与输入逐行对应。
pub(crate) fn batch_check_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("cat-file"),
        OsString::from("--batch-check=%(objecttype) %(objectsize)"),
    ]);
    (git.to_path_buf(), args)
}

/// 大批同一版本的大小一次遍历目录，避免逐个 `<tree>:<path>` 重复解压、查找树。
pub(crate) fn tree_sizes_command(git: &Path, root: &Path, tree: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("ls-tree"),
        OsString::from("-r"),
        OsString::from("-z"),
        OsString::from("--format=%(objecttype) %(objectsize)%x09%(path)"),
        OsString::from(tree),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn cat_blob_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("cat-file"),
        OsString::from("blob"),
        OsString::from(oid),
    ]);
    (git.to_path_buf(), args)
}

#[allow(dead_code)]
pub(crate) fn cat_file_size_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("cat-file"),
        OsString::from("-s"),
        OsString::from(oid),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn git_path_command(git: &Path, root: &Path, name: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-parse"),
        OsString::from("--git-path"),
        OsString::from(name),
    ]);
    (git.to_path_buf(), args)
}

/// 在主仓库里删除一个附属工作区。路径是规范化后的绝对路径，不会被当成选项。
/// `force` 时加一个 `--force`：丢弃其中未提交的改动；锁定的工作区仍然拒绝。
pub(crate) fn worktree_remove_command(
    git: &Path,
    anchor: &Path,
    common_git_dir: Option<&Path>,
    target: &Path,
    force: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(anchor, false);
    if let Some(directory) = common_git_dir {
        let mut option = OsString::from("--git-dir=");
        option.push(directory);
        args.push(option);
    }
    args.extend([OsString::from("worktree"), OsString::from("remove")]);
    if force {
        args.push(OsString::from("--force"));
    }
    args.push(OsString::from("--"));
    args.push(target.as_os_str().to_os_string());
    (git.to_path_buf(), args)
}

/// 枚举主仓库及其附属工作区：`--porcelain` 直接给出路径、HEAD、分支、锁定与可清理状态。
/// 只读：不 prune、不改写任何工作区元数据。
pub(crate) fn worktree_list_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("worktree"),
        OsString::from("list"),
        OsString::from("--porcelain"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn git_paths_command(git: &Path, root: &Path, names: &[&str]) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.push(OsString::from("rev-parse"));
    for name in names {
        args.extend([OsString::from("--git-path"), OsString::from(name)]);
    }
    (git.to_path_buf(), args)
}

pub(crate) fn head_record_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("-1"),
        OsString::from("--format=%H%x1f%P%x1f%s"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn remote_names_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("remote")]);
    (git.to_path_buf(), args)
}

pub(crate) fn fetch_one_command(git: &Path, root: &Path, remote: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("fetch"),
        OsString::from("--prune"),
        OsString::from("--tags"),
        OsString::from("--"),
        OsString::from(remote),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn ls_remote_tags_command(git: &Path, root: &Path, remote: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("ls-remote"),
        OsString::from("--tags"),
        OsString::from("--"),
        OsString::from(remote),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn remote_tracking_command(git: &Path, root: &Path, remote: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from("--format=%(refname)"),
        OsString::from(format!("refs/remotes/{remote}")),
    ]);
    (git.to_path_buf(), args)
}

/// MR 草稿：来源远程跟踪分支相对目标多出的非合并提交，标题与正文用 0x1f 分隔、
/// 每条以 0x1e 结束。两端都是完整的 refs/remotes/... 引用，不会被当成选项。
pub(crate) fn change_request_log_command(
    git: &Path,
    root: &Path,
    target_ref: &str,
    source_ref: &str,
    limit: usize,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("log"),
        OsString::from("--no-merges"),
        OsString::from("--no-color"),
        OsString::from(format!("--max-count={limit}")),
        OsString::from("--format=%s%x1f%b%x1e"),
        OsString::from(format!("{target_ref}..{source_ref}")),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn verify_ref_command(git: &Path, root: &Path, reference: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend(["show-ref", "--verify", "--quiet", "--", reference].map(OsString::from));
    (git.to_path_buf(), args)
}

pub(crate) fn push_reflog_command(git: &Path, root: &Path, refname: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("reflog"),
        OsString::from("show"),
        OsString::from("--format=%H%x1f%gs"),
        OsString::from(refname),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn branch_contains_command(git: &Path, root: &Path, oid: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("branch"),
        OsString::from("-r"),
        OsString::from("--contains"),
        OsString::from(oid),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn cached_diff_quiet_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff"),
        OsString::from("--cached"),
        OsString::from("--quiet"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn reset_soft_command(git: &Path, root: &Path, parent: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("reset"),
        OsString::from("--soft"),
        OsString::from(parent),
    ]);
    (git.to_path_buf(), args)
}

/// HEAD 的操作记录（reflog），最新的在前。`--date=unix` 让 `%gd` 带出记录时间：`HEAD@{<秒>}`。
/// 只读，不写入仓库。
pub(crate) fn reflog_list_command(git: &Path, root: &Path, limit: usize) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("reflog"),
        OsString::from("show"),
        OsString::from("--no-color"),
        OsString::from("--date=unix"),
        OsString::from(format!("--max-count={limit}")),
        OsString::from("--format=%H%x1f%gd%x1f%gs%x1f%s%x1e"),
        OsString::from("HEAD"),
        OsString::from("--"),
    ]);
    (git.to_path_buf(), args)
}

/// 操作记录恢复：只用 `reset --keep`，不使用 `--hard`/`--mixed`。
/// `--keep` 遇到会被覆盖的本地改动时整体拒绝，不丢任何未提交内容。`target` 由调用方校验为完整提交标识。
pub(crate) fn reset_keep_command(git: &Path, root: &Path, target: &str) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("reset"),
        OsString::from("--keep"),
        OsString::from(target),
    ]);
    (git.to_path_buf(), args)
}

/// R1：受保护任意提交重置（`--soft` / `--mixed` / `--hard`）。
/// 与 `reset_soft_command`（撤销最近提交）及 `reset_keep_command`（操作记录恢复）严格独立。
#[allow(dead_code)]
pub(crate) fn reset_branch_command(
    git: &Path,
    root: &Path,
    mode: crate::model::ResetMode,
    target: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("reset"),
        OsString::from(mode.as_flag()),
        OsString::from(target),
    ]);
    (git.to_path_buf(), args)
}

/// R7：导出工作区或暂存区未提交改动为标准 Unified Diff 补丁（含 `--binary`）。
#[allow(dead_code)]
pub(crate) fn export_worktree_patch_command(
    git: &Path,
    root: &Path,
    staged_only: bool,
    has_head: bool,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff"),
        OsString::from("--binary"),
        OsString::from("--no-color"),
        OsString::from("--no-ext-diff"),
        OsString::from("--no-textconv"),
    ]);
    if staged_only {
        args.push(OsString::from("--cached"));
    } else if has_head {
        args.push(OsString::from("HEAD"));
    } else {
        args.push(OsString::from("--cached"));
    }
    if !paths.is_empty() {
        args.push(OsString::from("--"));
        for path in paths {
            args.push(path.as_os_str().to_os_string());
        }
    }
    (git.to_path_buf(), args)
}

/// R4：导出任意两个树/提交之间的完整二进制补丁（供储藏 `parent1..oid` 与 `空树..parent3` 拼接）。
#[allow(dead_code)]
pub(crate) fn export_tree_diff_patch_command(
    git: &Path,
    root: &Path,
    base: &str,
    head: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("diff"),
        OsString::from("--binary"),
        OsString::from("--no-color"),
        OsString::from("--no-ext-diff"),
        OsString::from("--no-textconv"),
        OsString::from("--find-renames"),
        OsString::from(base),
        OsString::from(head),
    ]);
    (git.to_path_buf(), args)
}

/// R7：导出单个提交为标准 mailbox/format-patch 格式补丁（stdout 输出，含 `--binary`）。
#[allow(dead_code)]
pub(crate) fn format_patch_single_command(
    git: &Path,
    root: &Path,
    oid: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("format-patch"),
        OsString::from("-1"),
        OsString::from("--stdout"),
        OsString::from("--binary"),
        OsString::from(oid),
    ]);
    (git.to_path_buf(), args)
}

/// R7：只读统计补丁涉及的文件清单与增删行数（stdin 传入补丁文本）。
#[allow(dead_code)]
pub(crate) fn apply_patch_numstat_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("apply"),
        OsString::from("--numstat"),
        OsString::from("-z"),
    ]);
    (git.to_path_buf(), args)
}

/// R7：预检或应用补丁（工作区、`--index` 或 `--3way`，stdin 传入补丁文本）。
#[allow(dead_code)]
pub(crate) fn apply_patch_command(
    git: &Path,
    root: &Path,
    mode: crate::model::PatchApplyMode,
    check: bool,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, check);
    args.extend([
        OsString::from("apply"),
        OsString::from("--whitespace=nowarn"),
    ]);
    if check {
        args.push(OsString::from("--check"));
    }
    match mode {
        crate::model::PatchApplyMode::Worktree => {}
        crate::model::PatchApplyMode::Index => args.push(OsString::from("--index")),
        crate::model::PatchApplyMode::ThreeWay => args.push(OsString::from("--3way")),
    }
    (git.to_path_buf(), args)
}

pub(crate) fn checkout_index_stage_command(
    git: &Path,
    root: &Path,
    stage: &str,
    path: &Path,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("checkout-index"),
        OsString::from("-f"),
        OsString::from(format!("--stage={stage}")),
        OsString::from("--"),
        path.as_os_str().to_os_string(),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn hash_object_command(git: &Path, root: &Path, path: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("hash-object"),
        OsString::from("-w"),
        OsString::from("--"),
        path.as_os_str().to_os_string(),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn update_index_info_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("update-index"),
        OsString::from("--index-info"),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn checkout_side_command(
    git: &Path,
    root: &Path,
    side: &str,
    path: &Path,
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("checkout"),
        OsString::from(side),
        OsString::from("--"),
        path.as_os_str().to_os_string(),
    ]);
    (git.to_path_buf(), args)
}

pub(crate) fn remove_path_command(git: &Path, root: &Path, paths: &[PathBuf]) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("rm"),
        OsString::from("-f"),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

pub(crate) fn restore_worktree_command(
    git: &Path,
    root: &Path,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("restore"),
        OsString::from("--source=HEAD"),
        OsString::from("--staged"),
        OsString::from("--worktree"),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

pub(crate) fn head_match_command(
    git: &Path,
    root: &Path,
    cached: bool,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.push(OsString::from("diff"));
    if cached {
        args.push(OsString::from("--cached"));
    }
    args.extend([
        OsString::from("--quiet"),
        OsString::from("HEAD"),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

pub(crate) fn clean_files_command(git: &Path, root: &Path, paths: &[PathBuf]) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([
        OsString::from("clean"),
        OsString::from("-f"),
        OsString::from("--"),
    ]);
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

/// R3：枚举 `refs/bisect/` 下的全部二分排查标记（bad / good-* / skip-*），兼容外部终端启动的 bisect。
#[allow(dead_code)]
pub(crate) fn bisect_refs_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("for-each-ref"),
        OsString::from("--format=%(refname)%09%(objectname)"),
        OsString::from("refs/bisect/"),
    ]);
    (git.to_path_buf(), args)
}

/// R3：只读计算剩余待测提交数与估计步数（`git rev-list --bisect-vars <bad> --not <good...>`）。
#[allow(dead_code)]
pub(crate) fn bisect_vars_command(
    git: &Path,
    root: &Path,
    bad_oid: &str,
    good_oids: &[String],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([
        OsString::from("rev-list"),
        OsString::from("--bisect-vars"),
        OsString::from(bad_oid),
        OsString::from("--not"),
    ]);
    for oid in good_oids {
        args.push(OsString::from(oid));
    }
    (git.to_path_buf(), args)
}

/// R3：启动 Git Bisect（`git bisect start <bad> <good>`），仅传递参数数组。
#[allow(dead_code)]
pub(crate) fn bisect_start_command(
    git: &Path,
    root: &Path,
    bad_oid: &str,
    good_oid: &str,
) -> (PathBuf, Vec<OsString>) {
    let mut args = stash_prefix(root);
    args.extend([
        OsString::from("bisect"),
        OsString::from("start"),
        OsString::from(bad_oid),
        OsString::from(good_oid),
    ]);
    (git.to_path_buf(), args)
}

/// R3：标记二分排查结果（`git bisect good|bad|skip [oid]`）。
#[allow(dead_code)]
pub(crate) fn bisect_mark_command(
    git: &Path,
    root: &Path,
    verdict: &str,
    oid: Option<&str>,
) -> (PathBuf, Vec<OsString>) {
    let mut args = stash_prefix(root);
    args.extend([OsString::from("bisect"), OsString::from(verdict)]);
    if let Some(oid) = oid {
        args.push(OsString::from(oid));
    }
    (git.to_path_buf(), args)
}

/// R3：结束并重置 Git Bisect，回到 `BISECT_START` 记录的原分支/提交。
#[allow(dead_code)]
pub(crate) fn bisect_reset_command(git: &Path, root: &Path) -> (PathBuf, Vec<OsString>) {
    let mut args = stash_prefix(root);
    args.extend([OsString::from("bisect"), OsString::from("reset")]);
    (git.to_path_buf(), args)
}

/// R4：只读 `git clean -n` 预览命令（绝不传 `-f` / `-ff`，天然跳过嵌套 Git 仓库）。
#[allow(dead_code)]
pub(crate) fn clean_preview_command(
    git: &Path,
    root: &Path,
    include_directories: bool,
    include_ignored: bool,
    only_ignored: bool,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, true);
    args.extend([OsString::from("clean"), OsString::from("-n")]);
    if include_directories {
        args.push(OsString::from("-d"));
    }
    if only_ignored {
        args.push(OsString::from("-X"));
    } else if include_ignored {
        args.push(OsString::from("-x"));
    }
    if !paths.is_empty() {
        args.push(OsString::from("--"));
        for path in paths {
            args.push(path.as_os_str().to_os_string());
        }
    }
    (git.to_path_buf(), args)
}

/// R4：精确路径清理未跟踪文件（单 `-f`，绝不传 `-ff` 以跳过嵌套 Git 仓库）。
#[allow(dead_code)]
pub(crate) fn clean_untracked_command(
    git: &Path,
    root: &Path,
    include_directories: bool,
    include_ignored: bool,
    paths: &[PathBuf],
) -> (PathBuf, Vec<OsString>) {
    let mut args = repo_prefix(root, false);
    args.extend([OsString::from("clean"), OsString::from("-f")]);
    if include_directories {
        args.push(OsString::from("-d"));
    }
    if include_ignored {
        args.push(OsString::from("-x"));
    }
    args.push(OsString::from("--"));
    for path in paths {
        args.push(path.as_os_str().to_os_string());
    }
    (git.to_path_buf(), args)
}

// cdylib 不会把仅测试调用算作可达，避免 dead_code 挡住 clippy。
#[allow(dead_code)]
pub(crate) fn assert_structured(program: &Path, args: &[OsString]) {
    let name = program
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    assert!(name == "git" || name == "git.exe", "{name}");
    assert!(!args
        .iter()
        .any(|arg| arg == "sh" || arg == "bash" || arg == "cmd" || arg == "cmd.exe"));
    assert!(!args.iter().any(|arg| arg == "-c"));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Git 参数以数组传递，路径、名称与版本不能变成选项，强推必带租约值。
    #[test]
    fn git_arguments_cannot_be_injected() {
        crate::test_support::steps![
            repo_commands_keep_paths_as_single_arguments,
            force_push_command_only_carries_a_lease_with_an_expected_value,
            remote_management_commands_separate_options_from_names,
            t2_core_git_commands_preserve_safety_invariants,
            crate::stream::tests::revisions_reject_options_and_ranges,
            crate::history::tests::revision_input_rejects_options_and_whitespace,
            history_log_defaults_to_head_and_keeps_author_out_of_grep,
            history_log_supports_pickaxe_regex_case_and_topology_flags,
            git_config_and_commit_template_commands_use_parameter_arrays,
            diff_algorithm_and_multi_branch_history_commands_are_well_formed,
            crate::blame::tests::blame_options_become_read_only_flags_before_the_path_separator,
            crate::blame::tests::blame_at_revision_puts_the_oid_before_the_path_separator,
            crate::sizes::tests::batch_omits_duplicate_and_unusable_names_without_shifting_results,
            crate::sizes::tests::large_tree_requests_do_not_include_index_names_or_arbitrary_revisions,
            crate::sizes::tests::names_with_line_breaks_are_not_requested,
            async crate::range_files::tests::pages_cover_the_range_with_page_stats_and_renames,
            crate::stream::tests::job_ids_are_short_tokens,
        ];
    }

    fn repo_commands_keep_paths_as_single_arguments() {
        let git = Path::new("/usr/bin/git");
        let root = Path::new("/tmp/demo; rm -rf");
        let (program, args) = status_command(git, root);
        assert_structured(&program, &args);
        assert_eq!(args[1], "-C");
        assert_eq!(args[2], root.as_os_str());
        assert!(args.iter().any(|arg| arg == "--untracked-files=all"));
        assert!(!args.iter().any(|arg| arg == "--untracked-files=normal"));
        let numstat_args = numstat_command(git, root, true).1;
        assert!(numstat_args.iter().any(|arg| arg == "--cached"));
        assert!(numstat_args.iter().any(|arg| arg == "--numstat"));
        assert!(numstat_args.iter().any(|arg| arg == "-z"));
        assert!(numstat_args
            .windows(2)
            .any(|pair| pair[0] == "-c" && pair[1] == "core.quotePath=false"));
        let git_path_args = git_path_command(git, root, "info/exclude").1;
        assert!(git_path_args.iter().any(|arg| arg == "--git-path"));
        assert_eq!(
            git_path_args.last().map(OsString::as_os_str),
            Some(std::ffi::OsStr::new("info/exclude"))
        );
        assert!(git_path_args
            .windows(2)
            .any(|pair| pair[0] == "-c" && pair[1] == "core.quotePath=false"));
        let (_program, init_args) = init_command(git, root);
        assert_structured(git, &init_args);
        assert_eq!(init_args[1], root.as_os_str());
        assert_eq!(init_args[2], "init");
        let relative = PathBuf::from("dir/file;name.txt");
        let (_program, diff_args) = file_diff_command(
            git,
            root,
            std::slice::from_ref(&relative),
            false,
            false,
            false,
        );
        assert_eq!(diff_args.last().unwrap(), relative.as_os_str());
        assert!(diff_args.iter().any(|arg| arg == "--"));
        assert!(diff_args
            .windows(2)
            .any(|pair| pair[0] == "-c" && pair[1] == "core.quotePath=false"));
        let destination = Path::new("/tmp/new repo");
        let (_program, clone_args) =
            clone_command_with(git, "https://example.com/acme/app.git", destination, false);
        assert_structured(git, &clone_args);
        assert_eq!(clone_args[1], "--progress");
        assert_eq!(clone_args[3], "https://example.com/acme/app.git");
        assert_eq!(clone_args[4], destination.as_os_str());
        let (_program, recurse_args) =
            clone_command_with(git, "https://example.com/acme/app.git", destination, true);
        assert_eq!(recurse_args[..4], ["clone", "--progress", "--recurse-submodules", "--"].map(OsString::from));
        assert_eq!(recurse_args.last().unwrap(), destination.as_os_str());
        let subs = [PathBuf::from("libs/one"), PathBuf::from("-x")];
        let update_args = submodule_update_command(git, root, &subs).1;
        let split = update_args.iter().position(|arg| arg == "--").unwrap();
        assert_eq!(&update_args[split + 1..], subs.map(PathBuf::into_os_string).as_slice());
        for flag in ["--init", "--checkout", "--recursive"] {
            assert!(update_args[..split].iter().any(|arg| arg == flag), "{flag}");
        }
        assert!(!update_args.iter().any(|arg| arg == "--force" || arg == "-f" || arg == "--merge" || arg == "--rebase"));
        let dirty_args = submodule_dirty_command(git, root, &[PathBuf::from("libs/one")]).1;
        assert!(dirty_args.iter().any(|arg| arg == "--ignore-submodules=none"));
        assert!(dirty_args.iter().any(|arg| arg == "--no-optional-locks"));
        let status_args = submodule_status_command(git, root).1;
        assert!(status_args.ends_with(&[OsString::from("submodule"), OsString::from("status")]));
        let upstream_args = set_upstream_to_command(git, root, "origin/main", "main").1;
        assert!(upstream_args
            .iter()
            .any(|arg| arg == "--set-upstream-to=origin/main"));
        assert!(upstream_args.iter().any(|arg| arg == "--"));
        assert_eq!(
            upstream_args.last().map(OsString::as_os_str),
            Some(std::ffi::OsStr::new("main"))
        );
        assert!(!upstream_args
            .iter()
            .any(|arg| arg == "push" || arg == "--set-upstream" || arg == "-u"));
        let merge_args = merge_no_commit_command(git, root, "feature").1;
        assert!(merge_args.iter().any(|arg| arg == "--no-commit"));
        assert!(merge_args.iter().any(|arg| arg == "--no-ff"));
        assert_eq!(
            merge_args.last().map(OsString::as_os_str),
            Some(std::ffi::OsStr::new("feature"))
        );
        let rebase_args = rebase_command(git, root, "origin/main").1;
        assert!(rebase_args.iter().any(|arg| arg == "rebase"));
        assert_eq!(
            rebase_args.last().map(OsString::as_os_str),
            Some(std::ffi::OsStr::new("origin/main"))
        );
        assert!(rebase_continue_command(git, root)
            .1
            .iter()
            .any(|arg| arg == "--continue"));
        assert!(rebase_abort_command(git, root)
            .1
            .iter()
            .any(|arg| arg == "--abort"));
        assert!(cherry_pick_abort_command(git, root)
            .1
            .iter()
            .any(|arg| arg == "--abort"));
        let revert_args = revert_command(git, root, &["aaa".to_string(), "bbb".to_string()]);
        assert_eq!(revert_args.1[revert_args.1.len() - 4], "revert");
        assert!(revert_args.1.iter().any(|arg| arg == "--no-edit"));
        assert_eq!(
            revert_args.1[revert_args.1.len() - 2],
            OsString::from("aaa")
        );
        assert_eq!(
            revert_args.1[revert_args.1.len() - 1],
            OsString::from("bbb")
        );
        assert!(revert_continue_command(git, root)
            .1
            .iter()
            .any(|arg| arg == "--continue"));
        assert!(revert_abort_command(git, root)
            .1
            .iter()
            .any(|arg| arg == "--abort"));
        let between = commits_between_count_command(git, root, "aaa", "bbb").1;
        assert!(between.iter().any(|arg| arg == "--count"));
        assert!(between.iter().any(|arg| arg == "aaa..bbb"));
        for sequencer in [
            rebase_args.clone(),
            rebase_continue_command(git, root).1,
            rebase_abort_command(git, root).1,
            cherry_pick_continue_command(git, root).1,
            cherry_pick_abort_command(git, root).1,
            revert_args.1.clone(),
            revert_continue_command(git, root).1,
            revert_abort_command(git, root).1,
            interactive_rebase_log_command(git, root, "a..b", 201).1,
        ] {
            assert!(!sequencer.iter().any(|arg| {
                let text = arg.to_string_lossy();
                text == "--interactive"
                    || text == "-i"
                    || text == "--skip"
                    || text == "--squash"
                    || text == "squash"
            }));
        }
        // 只有交互式变基命令本身被豁免 `--interactive`：它仍不得跳过、执行命令、自动压缩、自动临时保存或强推。
        for update_refs in [true, false] {
            let interactive =
                interactive_rebase_command(git, root, &"c".repeat(40), update_refs, update_refs).1;
            assert!(interactive.iter().any(|arg| arg == "--interactive"));
            assert!(interactive.iter().any(|arg| arg == "--no-autosquash"));
            assert!(interactive.iter().any(|arg| arg == "--no-autostash"));
            assert_eq!(interactive.iter().any(|arg| arg == "--no-update-refs"), update_refs);
            assert_eq!(interactive.iter().any(|arg| arg == "--no-rebase-merges"), update_refs);
            assert_eq!(interactive.last().unwrap(), &OsString::from("c".repeat(40)));
            assert!(!interactive.iter().any(|arg| {
                let text = arg.to_string_lossy();
                text == "--skip"
                    || text.starts_with("--exec")
                    || text == "-x"
                    || text == "--autosquash"
                    || text == "--autostash"
                    || text == "--root"
                    || text == "--update-refs"
                    || text == "--rebase-merges"
                    || text == "--edit-todo"
            }));
            assert_no_force(&interactive);
        }
        let reset_args = reset_soft_command(git, root, "abc123").1;
        assert!(reset_args.iter().any(|arg| arg == "--soft"));
        assert!(!reset_args
            .iter()
            .any(|arg| arg == "--hard" || arg == "--mixed"));
        // 操作记录恢复只用 --keep：同样不得出现 --hard/--mixed，也不得带强制选项。
        let keep_args = reset_keep_command(git, root, &"a".repeat(40)).1;
        assert!(keep_args.iter().any(|arg| arg == "--keep"));
        assert!(!keep_args
            .iter()
            .any(|arg| arg == "--hard" || arg == "--mixed" || arg == "--merge" || arg == "--soft"));
        assert_no_force(&keep_args);
        let reflog_args = reflog_list_command(git, root, 101).1;
        assert!(reflog_args.iter().any(|arg| arg == "reflog"));
        assert!(reflog_args.iter().any(|arg| arg == "--max-count=101"));
        assert!(!reflog_args.iter().any(|arg| arg == "expire" || arg == "delete"));
        let clean_args = clean_files_command(git, root, &[PathBuf::from("only.txt")]).1;
        assert!(clean_args.iter().any(|arg| arg == "-f"));
        assert!(!clean_args
            .iter()
            .any(|arg| arg == "-d" || arg == "-x" || arg == "-fd"));
        assert_eq!(
            clean_args.last().map(OsString::as_os_str),
            Some(std::ffi::OsStr::new("only.txt"))
        );
        for builder in [
            merge_args,
            merge_abort_command(git, root).1,
            rebase_args,
            rebase_continue_command(git, root).1,
            rebase_abort_command(git, root).1,
            cherry_pick_continue_command(git, root).1,
            cherry_pick_abort_command(git, root).1,
            reset_args,
            fetch_one_command(git, root, "origin").1,
            ls_remote_tags_command(git, root, "origin").1,
            remote_tracking_command(git, root, "origin").1,
            push_reflog_command(git, root, "refs/remotes/origin/main").1,
            head_match_command(git, root, true, &[PathBuf::from("a.txt")]).1,
            checkout_side_command(git, root, "--ours", Path::new("my file.txt")).1,
            restore_worktree_command(git, root, &[PathBuf::from("my file.txt")]).1,
            apply_worktree_command(git, root, true, true).1,
            apply_worktree_command(git, root, true, false).1,
        ] {
            assert_no_force(&builder);
            assert!(!builder.iter().any(|arg| {
                let text = arg.to_string_lossy();
                text == "sh"
                    || text == "bash"
                    || text == "cmd"
                    || text == "cmd.exe"
                    || text == "--hard"
            }));
        }
        for builder in [
            fetch_command(git, root).1,
            pull_ff_command(git, root).1,
            push_command(git, root).1,
            publish_command(git, root, "origin", "main").1,
            delete_remote_branch_command(git, root, "origin", "feature").1,
            set_upstream_to_command(git, root, "origin/main", "main").1,
        ] {
            assert_no_force(&builder);
            assert!(!builder.iter().any(|arg| {
                let text = arg.to_string_lossy();
                text == "sh" || text == "bash" || text == "cmd" || text == "cmd.exe"
            }));
        }
    }

    fn force_push_command_only_carries_a_lease_with_an_expected_value() {
        let git = Path::new("/usr/bin/git");
        let root = Path::new("/tmp/demo");
        let expected = "a".repeat(40);
        let head = "b".repeat(40);
        let args = force_push_with_lease_command(git, root, "origin", "refs/heads/feature", &expected, &head).1;
        let forced: Vec<String> = args
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .filter(|text| text.starts_with("--force") || text == "-f" || text.starts_with('+'))
            .collect();
        assert_eq!(forced, vec![format!("--force-with-lease=refs/heads/feature:{expected}")]);
        assert!(args.iter().any(|arg| arg == "--"));
        assert_eq!(
            args.last().map(|arg| arg.to_string_lossy().into_owned()),
            Some(format!("{head}:refs/heads/feature"))
        );
        for builder in [
            commit_brief_log_command(git, root, "a..b", 10).1,
            pull_rebase_config_command(git, root).1,
            push_to_upstream_command(git, root).1,
            remote_rename_command(git, root, "origin", "upstream").1,
            remote_remove_command(git, root, "origin").1,
            remote_set_push_url_command(git, root, "origin", "https://example.com/a.git").1,
            remote_unset_push_url_command(git, root, "origin").1,
            branch_remotes_command(git, root).1,
        ] {
            assert_no_force(&builder);
        }
    }

    fn remote_management_commands_separate_options_from_names() {
        let git = Path::new("/usr/bin/git");
        let root = Path::new("/tmp/demo");
        let tail = |args: Vec<OsString>, n: usize| -> Vec<String> {
            args[args.len() - n..].iter().map(|arg| arg.to_string_lossy().into_owned()).collect()
        };
        assert_eq!(tail(remote_rename_command(git, root, "a", "b").1, 5), ["remote", "rename", "--", "a", "b"]);
        assert_eq!(tail(remote_remove_command(git, root, "a").1, 4), ["remote", "remove", "--", "a"]);
        assert_eq!(
            tail(remote_set_push_url_command(git, root, "a", "u").1, 6),
            ["remote", "set-url", "--push", "--", "a", "u"]
        );
        assert_eq!(tail(remote_unset_push_url_command(git, root, "a").1, 3), ["config", "--unset-all", "remote.a.pushurl"]);
    }

    fn assert_no_force(args: &[OsString]) {
        for arg in args {
            let text = arg.to_string_lossy();
            assert_ne!(text, "--force");
            assert_ne!(text, "-f");
            assert_ne!(text, "--force-with-lease");
            assert!(!text.starts_with("--force"));
        }
    }

    fn t2_core_git_commands_preserve_safety_invariants() {
        let git = Path::new("git");
        let root = Path::new("/repo");
        let target = "0123456789abcdef0123456789abcdef01234567";

        // R1: reset_branch_command is independent and supports soft/mixed/hard;
        // reset_soft_command and reset_keep_command remain untouched.
        assert!(reset_branch_command(git, root, crate::model::ResetMode::Soft, target)
            .1
            .windows(3)
            .any(|w| w[0] == "reset" && w[1] == "--soft" && w[2] == target));
        assert!(reset_branch_command(git, root, crate::model::ResetMode::Mixed, target)
            .1
            .windows(3)
            .any(|w| w[0] == "reset" && w[1] == "--mixed" && w[2] == target));
        assert!(reset_branch_command(git, root, crate::model::ResetMode::Hard, target)
            .1
            .windows(3)
            .any(|w| w[0] == "reset" && w[1] == "--hard" && w[2] == target));

        // R2: merge --squash and reset --merge HEAD.
        let squash = merge_squash_command(git, root, "feature").1;
        assert!(squash
            .windows(4)
            .any(|w| w[0] == "merge" && w[1] == "--squash" && w[2] == "--" && w[3] == "feature"));
        let abort_squash = reset_merge_head_command(git, root).1;
        assert!(abort_squash
            .windows(3)
            .any(|w| w[0] == "reset" && w[1] == "--merge" && w[2] == "HEAD"));

        // R3: stash push with :(literal) paths, --staged, --keep-index, and stash branch.
        let partial = stash_push_options_command(
            git,
            root,
            false,
            false,
            true,
            Some("wip"),
            &["dir\\file[1].txt".to_string()],
        )
        .1;
        assert!(partial.iter().any(|a| a == "--keep-index"));
        assert!(!partial.iter().any(|a| a == "--staged"));
        assert!(partial
            .windows(2)
            .any(|w| w[0] == "--" && w[1] == ":(literal)dir/file[1].txt"));
        let staged = stash_push_options_command(git, root, true, true, true, None, &[]).1;
        assert!(staged.iter().any(|a| a == "--staged"));
        assert!(!staged.iter().any(|a| a == "--include-untracked"));
        assert!(!staged.iter().any(|a| a == "--keep-index"));
        let sb = stash_branch_command(git, root, "from-stash", "stash@{2}").1;
        assert!(sb
            .windows(4)
            .any(|w| w[0] == "stash" && w[1] == "branch" && w[2] == "from-stash" && w[3] == "stash@{2}"));

        // R4: commit_command_with_options flags.
        let opts = crate::model::CommitOptions {
            signoff: true,
            gpg_sign: crate::model::CommitGpgSign::Sign,
            allow_empty: true,
            no_verify: true,
        };
        let commit_args = commit_command_with_options(git, root, "msg", &opts).1;
        for flag in ["--signoff", "-S", "--allow-empty", "--no-verify"] {
            assert!(commit_args.iter().any(|a| a == flag), "missing {flag}");
        }
        let no_sign_opts = crate::model::CommitOptions {
            gpg_sign: crate::model::CommitGpgSign::NoSign,
            ..Default::default()
        };
        assert!(commit_command_with_options(git, root, "msg", &no_sign_opts)
            .1
            .iter()
            .any(|a| a == "--no-gpg-sign"));

        // R6: signed tag, remote tag delete, worktree modes/prune/lock/unlock.
        let signed_tag = create_tag_command_with_sign(git, root, "v1.0", "HEAD", "signed", true).1;
        assert!(signed_tag
            .windows(3)
            .any(|w| w[0] == "-s" && w[1] == "-m" && w[2] == "signed"));
        let del_remote_tag = delete_remote_tag_command(git, root, "origin", "v1.0").1;
        assert!(del_remote_tag
            .windows(5)
            .any(|w| w[0] == "push" && w[1] == "--porcelain" && w[2] == "--delete" && w[3] == "--" && w[4] == "origin"));
        assert_eq!(del_remote_tag.last().unwrap(), "refs/tags/v1.0");
        let wt_existing = worktree_add_existing_command(git, root, Path::new("/wt"), "main").1;
        assert!(wt_existing
            .windows(4)
            .any(|w| w[0] == "worktree" && w[1] == "add" && w[2] == "--" && w[3] == "/wt"));
        let wt_detach = worktree_add_detach_command(git, root, Path::new("/wt"), target).1;
        assert!(wt_detach.iter().any(|a| a == "--detach"));
        assert!(worktree_prune_command(git, root, true)
            .1
            .iter()
            .any(|a| a == "--dry-run"));
        assert!(worktree_lock_command(git, root, Path::new("/wt"), Some("hold"))
            .1
            .windows(2)
            .any(|w| w[0] == "--reason" && w[1] == "hold"));
        assert!(worktree_unlock_command(git, root, Path::new("/wt"))
            .1
            .windows(3)
            .any(|w| w[0] == "worktree" && w[1] == "unlock" && w[2] == "--"));

        // R7: patch export and apply commands.
        let exp = export_worktree_patch_command(git, root, false, true, &[PathBuf::from("a.txt")]).1;
        assert!(exp.iter().any(|a| a == "--binary"));
        assert!(exp.iter().any(|a| a == "HEAD"));
        assert_eq!(exp.last().unwrap(), "a.txt");
        let fp = format_patch_single_command(git, root, target).1;
        assert!(fp
            .windows(5)
            .any(|w| w[0] == "format-patch" && w[1] == "-1" && w[2] == "--stdout" && w[3] == "--binary" && w[4] == target));
        let apply_idx = apply_patch_command(git, root, crate::model::PatchApplyMode::Index, true).1;
        assert!(apply_idx.iter().any(|a| a == "--check"));
        assert!(apply_idx.iter().any(|a| a == "--index"));
        let apply_3w = apply_patch_command(git, root, crate::model::PatchApplyMode::ThreeWay, false).1;
        assert!(apply_3w.iter().any(|a| a == "--3way"));
        assert!(!apply_3w.iter().any(|a| a == "--check"));
    }

    pub(crate) fn history_log_defaults_to_head_and_keeps_author_out_of_grep() {
        let git = Path::new("git");
        let root = Path::new("/repo");
        let plain = history_log_command(git, root, &HistoryLog::default());
        assert!(plain.1.iter().any(|arg| arg == "log"));
        assert!(!plain.1.iter().any(|arg| arg == "--all"));
        assert!(!plain.1.iter().any(|arg| arg == "--author"));
        let filtered = HistoryLog {
            scope_all: true,
            author: Some("Ada".to_string()),
            grep: Some("needle".to_string()),
            path: Some(PathBuf::from("docs/a.txt")),
            skip: Some(10),
            max_count: Some(5),
            ..Default::default()
        };
        let args = history_log_command(git, root, &filtered).1;
        assert!(args.iter().any(|arg| arg == "--all"));
        assert!(args.iter().any(|arg| arg == "--author=Ada"));
        assert!(args.iter().any(|arg| arg == "--grep=needle"));
        assert!(args.iter().any(|arg| arg == "--fixed-strings"));
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--" && pair[1] == "docs/a.txt"));
        assert!(args.iter().any(|arg| arg == "--skip=10"));
        assert!(args.iter().any(|arg| arg == "--max-count=5"));
        let branch = HistoryLog {
            revision: Some("feature".to_string()),
            follow: true,
            skip: Some(100),
            max_count: Some(101),
            name_status: true,
            hits_only: true,
            path: Some(PathBuf::from("new.txt")),
            ..Default::default()
        };
        let branch_args = history_log_command(git, root, &branch).1;
        assert!(branch_args.iter().any(|arg| arg == "feature"));
        assert!(branch_args.iter().any(|arg| arg == "--follow"));
        assert!(branch_args.iter().any(|arg| arg == "--name-status"));
        assert!(branch_args.iter().any(|arg| arg == "-z"));
        assert!(branch_args.iter().any(|arg| arg == "--max-count=101"));
        assert!(!branch_args.iter().any(|arg| arg == "--all"));
        assert!(!branch_args
            .iter()
            .any(|arg| arg.to_string_lossy().starts_with("--skip")));
        let pick = cherry_pick_range_command(git, root, &["aaa".to_string(), "bbb".to_string()]);
        assert_eq!(
            pick.1
                .iter()
                .filter(|arg| *arg == "cherry-pick" || *arg == "aaa" || *arg == "bbb")
                .count(),
            3
        );
        assert!(!pick
            .1
            .iter()
            .any(|arg| arg == "--all" || arg == "-n" || arg == "--no-commit"));
        let detach = detach_at_command(git, root, "abc");
        assert!(detach
            .1
            .windows(2)
            .any(|pair| pair[0] == "--detach" && pair[1] == "--"));
        assert!(detach.1.iter().any(|arg| arg == "abc"));
        assert!(!detach.1.iter().any(|arg| arg == "--force" || arg == "-f"));
    }

    pub(crate) fn history_log_supports_pickaxe_regex_case_and_topology_flags() {
        let git = Path::new("git");
        let root = Path::new("/repo");
        let advanced = HistoryLog {
            grep: Some("^feat:".to_string()),
            grep_regex: true,
            case_sensitive: true,
            pickaxe: Some("fn_name".to_string()),
            pickaxe_regex: true,
            first_parent: true,
            no_merges: true,
            ..Default::default()
        };
        let args = history_log_command(git, root, &advanced).1;
        assert!(!args.iter().any(|arg| arg == "-i"));
        assert!(args.iter().any(|arg| arg == "--extended-regexp"));
        assert!(!args.iter().any(|arg| arg == "--fixed-strings"));
        assert!(args.iter().any(|arg| arg == "-Gfn_name"));
        assert!(args.iter().any(|arg| arg == "--first-parent"));
        assert!(args.iter().any(|arg| arg == "--no-merges"));

        let exact_pickaxe = HistoryLog {
            pickaxe: Some("-dashed".to_string()),
            pickaxe_regex: false,
            case_sensitive: false,
            ..Default::default()
        };
        let pickaxe_args = history_log_command(git, root, &exact_pickaxe).1;
        assert!(pickaxe_args.iter().any(|arg| arg == "-i"));
        assert!(pickaxe_args.iter().any(|arg| arg == "-S-dashed"));

        let lh = line_history_command(
            git,
            root,
            Path::new("src\\app.rs"),
            10,
            25,
            Some("deadbeef"),
            51,
        )
        .1;
        assert!(lh.iter().any(|arg| arg == "--max-count=51"));
        assert!(lh.iter().any(|arg| arg == "deadbeef"));
        assert!(lh
            .windows(2)
            .any(|pair| pair[0] == "-L" && pair[1] == "10,25:src/app.rs"));
    }

    pub(crate) fn git_config_and_commit_template_commands_use_parameter_arrays() {
        let git = Path::new("git");
        let root = Path::new("/repo");
        let global_only = git_config_list_command(git, None, "^(user\\.name)$").1;
        assert!(global_only[0].to_string_lossy().starts_with("--git-dir="));
        assert_eq!(global_only[1], "config");
        assert!(!global_only.iter().any(|arg| arg == "--global" || arg == "-C"));
        assert!(global_only.iter().any(|arg| arg == "--show-scope"));
        assert!(global_only.iter().any(|arg| arg == "--show-origin"));
        assert!(global_only.iter().any(|arg| arg == "--null"));
        assert!(global_only
            .windows(2)
            .any(|w| w[0] == "--get-regexp" && w[1] == "^(user\\.name)$"));

        let repo_list = git_config_list_command(git, Some(root), "^(user\\.name)$").1;
        assert!(repo_list.windows(2).any(|w| w[0] == "-C" && w[1] == "/repo"));
        assert!(!repo_list.iter().any(|arg| arg == "--global"));
        assert!(!repo_list.iter().any(|arg| arg.to_string_lossy().starts_with("--git-dir")));

        let all = git_config_list_all_command(git, Some(root)).1;
        assert!(all.windows(5).any(|w| w[0] == "config"
            && w[1] == "--list"
            && w[2] == "--show-scope"
            && w[3] == "--show-origin"
            && w[4] == "--null"));
        let all_global = git_config_list_all_command(git, None).1;
        assert!(all_global[0].to_string_lossy().starts_with("--git-dir="));

        let set_local = git_config_set_command(git, Some(root), false, "user.name", "Ada").1;
        assert!(set_local.windows(6).any(|w| {
            w[0] == "config"
                && w[1] == "--local"
                && w[2] == "--replace-all"
                && w[3] == "--"
                && w[4] == "user.name"
                && w[5] == "Ada"
        }));

        let unset_global = git_config_unset_command(git, None, true, "user.email").1;
        assert_eq!(
            unset_global,
            ["config", "--global", "--unset-all", "--", "user.email"]
        );

        let ignored = ignored_tracked_files_command(git, root).1;
        assert!(ignored.windows(5).any(|w| w[0] == "ls-files"
            && w[1] == "-z"
            && w[2] == "--cached"
            && w[3] == "--ignored"
            && w[4] == "--exclude-standard"));
        let untrack = untrack_paths_command(git, root).1;
        assert!(untrack.iter().any(|arg| arg == "--literal-pathspecs"));
        assert!(untrack.windows(6).any(|w| w[0] == "rm"
            && w[1] == "--cached"
            && w[2] == "-r"
            && w[3] == "--ignore-unmatch"
            && w[4] == "--pathspec-from-file=-"
            && w[5] == "--pathspec-file-nul"));
        assert!(!untrack.iter().any(|arg| arg == "--" || arg == "-f" || arg == "--force"));

        let tpl = commit_template_command(git, root).1;
        assert!(tpl
            .windows(5)
            .any(|w| w[0] == "config" && w[1] == "--get" && w[2] == "--path" && w[3] == "--" && w[4] == "commit.template"));
    }

    pub(crate) fn diff_algorithm_and_multi_branch_history_commands_are_well_formed() {
        let git = Path::new("/usr/bin/git");
        let root = Path::new("/repo");
        let paths = [PathBuf::from("a.rs")];

        let default_diff = file_diff_command_with_context(
            git,
            root,
            &paths,
            false,
            false,
            false,
            3,
            false,
            crate::model::DiffAlgorithm::Myers,
        )
        .1;
        assert!(!default_diff
            .iter()
            .any(|arg| arg.to_string_lossy().starts_with("--diff-algorithm=")));

        let hist_diff = file_diff_command_with_context(
            git,
            root,
            &paths,
            false,
            false,
            false,
            6,
            false,
            crate::model::DiffAlgorithm::Histogram,
        )
        .1;
        assert!(hist_diff.iter().any(|arg| arg == "--diff-algorithm=histogram"));
        assert!(hist_diff.iter().any(|arg| arg == "--unified=6"));

        let commit_diff = commit_diff_command(
            git,
            root,
            "1111111111111111111111111111111111111111",
            "2222222222222222222222222222222222222222",
            &paths,
            15,
            false,
            crate::model::DiffAlgorithm::Patience,
        )
        .1;
        assert!(commit_diff.iter().any(|arg| arg == "--diff-algorithm=patience"));
        assert!(commit_diff.iter().any(|arg| arg == "--unified=15"));

        let no_index = no_index_files_diff_command(
            git,
            root,
            Path::new("/tmp/a"),
            Path::new("/tmp/b"),
            1,
            false,
            crate::model::DiffAlgorithm::Minimal,
        )
        .1;
        assert!(no_index.iter().any(|arg| arg == "--diff-algorithm=minimal"));
        assert!(no_index.iter().any(|arg| arg == "--unified=1"));

        let multi = HistoryLog {
            revisions: vec![
                "refs/heads/main".to_string(),
                "refs/remotes/origin/feat".to_string(),
            ],
            ..HistoryLog::default()
        };
        let log_args = history_log_command(git, root, &multi).1;
        let sep = log_args.iter().position(|arg| arg == "--").unwrap();
        let main_pos = log_args
            .iter()
            .position(|arg| arg == "refs/heads/main")
            .unwrap();
        let feat_pos = log_args
            .iter()
            .position(|arg| arg == "refs/remotes/origin/feat")
            .unwrap();
        assert!(main_pos < sep && feat_pos < sep);
        assert!(!log_args.iter().any(|arg| arg == "--all"));

        let verify = verify_branch_ref_command(git, root, "refs/remotes/origin/main").1;
        assert!(verify
            .windows(4)
            .any(|w| w[0] == "rev-parse" && w[1] == "--verify" && w[2] == "--quiet" && w[3] == "refs/remotes/origin/main"));

        let stash_patch = export_tree_diff_patch_command(
            git,
            root,
            empty_tree_for("3333333333333333333333333333333333333333"),
            "3333333333333333333333333333333333333333",
        )
        .1;
        assert!(stash_patch.iter().any(|a| a == "--binary"));
        assert!(stash_patch.iter().any(|a| a == "--find-renames"));
        assert_eq!(stash_patch[stash_patch.len() - 2], EMPTY_TREE_SHA1);
    }
}
