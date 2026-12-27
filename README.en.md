<div align="center">

<img src="public/brand-icon.png" width="96" alt="Twiglane" />

# Twiglane

**A fast Git desktop client that makes every change clear and every commit safe.**

Stage, commit, merge, resolve conflicts and browse history without memorizing Git commands. Before Twiglane writes anything, it shows what will be affected.

[Download](https://github.com/sakullla/Twiglane/releases/latest) · [中文](README.md) · [Technical reference (Chinese)](docs/reference.md) · Companion app: [Cliora](https://github.com/sakullla/cliora)

![Multi-repository workbench with Git objects, grouped changes, a commit draft and the diff](docs/screenshots/changes.png)

</div>

## Why Twiglane

- **See every change** – conflicts, unstaged and staged files are grouped. Diffs are syntax-highlighted with character-level marks, and you can switch between unified and split view. Thousands of files and very long diffs still scroll smoothly.
- **Commit precisely** – stage whole files or individual hunks, or multi-select files for batch actions. The message box warns about long summaries. If "commit and push" fails at the push step, a retry only pushes and never commits twice.
- **Painless conflicts** – compare "current" and "incoming" side by side at each conflict and take either side, keep both, or edit by hand. Trivial conflicts resolve in one click, and the whole flow works from the keyboard.
- **Safe by default** – discarding changes, undoing a commit or deleting a branch first lists the affected files or commits. Pushed commits are never rewritten, and cancelling leaves the repository untouched.
- **Built for AI coding** – with [Cliora](https://github.com/sakullla/cliora), open the full net diff of an AI session (from its starting point to now), mark files as reviewed, then report the commit or merge result back to Cliora.

## Multi-repository workbench (experimental, off by default)

The first screenshot shows the multi-repository workbench. Press `Cmd/Ctrl+K` and search for `workbench`, or open **Settings → Appearance → Experimental features** and enable **多仓工作台**. The same switch restores the classic layout.

| Task | How to do it |
| --- | --- |
| Switch repositories | Cycle with `Ctrl+Tab` or reverse with `Ctrl+Shift+Tab`. Search open tabs by path, branch or host to distinguish repositories with the same name. |
| Organize tabs | Drag a tab or focus it and press `Shift+Left/Right`. Reopen the last closed tab with `Cmd/Ctrl+Shift+T`. |
| Read a file or diff | Press `Cmd/Ctrl+Shift+M` to hide both lists temporarily. Press `Esc` to restore them. Branch and sync controls stay at the top. |
| Check a project | Use `Cmd/Ctrl+0` to enter or leave the overview. Filter by conflicts, sync status or errors, then press `i` to inspect a repository. Sorting, grouping and the remaining filters are in the **显示** (Display) menu. Batch actions appear once repositories are selected. |

[See the overview, compact layout, conflict resolution and more](docs/verification/workbench-polish/README.md)

## Screenshots

| Branch graph, commit details and diff | Incoming commits, files and potential conflicts |
| --- | --- |
| ![History](docs/screenshots/history.png) | ![Merge](docs/screenshots/merge.png) |

![Adding an inline comment to the net diff of a Cliora session](docs/screenshots/review.png)

> Screenshots use the built-in sample data and a Chinese UI. The first two views show the multi-repository workbench. The review screen uses the classic layout.

## Features

- **Changes** – inspect exactly what is staged from the menu next to the commit button, mark files reviewed, and skip to the next unread change. Grouped file lists, unified/split diffs (switch from the diff menu or command palette), hunk staging, batch actions, full-file view and binary size changes are available.
- **Commits** – summary length hints, auto-saved drafts, clear in-place messages when identity or hooks fail; amend or undo the latest unpushed commit
- **History** – branch graph; search all history by message, author, hash or path; file history; signature status in commit details; interactive rebase (reorder, squash, reword, drop); a reflog-based operation log to restore earlier states
- **Branches and tags** – quick switcher at the top; create, rename and delete branches, with optional slash grouping; push status for tags
- **Merge and conflicts** – preview before merging; per-conflict resolution with three-pane and two-side diff views; continue or abort rebase, cherry-pick and revert
- **Sync** – fetch, pull and push, with ahead/behind counts in the toolbar and one-click branch publishing; optional background fetch; preview both sides before rebasing or merging a diverged branch; preview commits before pushing; confirmed safe force push using only `--force-with-lease`; in-place HTTP(S) login on auth failure; rename, remove and set push URLs for remotes
- **Files** – full tree, repository-wide text search, Markdown reading view and lightweight text editing with a prompt to save unsaved files on exit
- **Cloning** – track and cancel clones on this computer or a supported SSH host. Reconnect to check an interrupted operation. Existing SSH repositories open directly on the host.
- **Terminal** – built-in terminal panel with tabs, split panes and file drag-and-drop; sessions keep running across views
- **Worktrees and submodules** – manage git worktrees, with instant search across hundreds of repositories; submodule status, init and update
- **SSH remote repositories** – automatic reconnect that reconciles unconfirmed writes first; staged, cancellable open progress; browse remote directories to pick a repository; blame, hunk discard and more work as they do locally
- **Create MR/PR** (off by default) – when enabled in settings, open a merge/pull request from the current branch on GitHub, GitLab or Gitea (including self-hosted). Pick a remote when several are ambiguous, confirm the target branch, title and description, then submit explicitly
- **Speed** – `⌘/Ctrl K` command palette, keyboard shortcuts, light/dark/system themes and in-app updates

## Install

Download the package for your system from [Releases](https://github.com/sakullla/Twiglane/releases/latest): `.dmg` for macOS 13+ (Apple silicon), `x64-setup.exe` for Windows 11 x64, `.AppImage` or `.deb` for Linux x64 (only the AppImage supports in-app updates).

- Git must be installed on your system; Twiglane does not bundle it. Git 2.48 or newer is recommended. If Git is missing, the app explains how to install it or lets you pick the `git` executable.
- Windows uses the system WebView2 runtime; the installer downloads it if missing.
- The macOS build is not notarized. On first launch, Control-click the app in Finder and choose Open, or run `xattr -dr com.apple.quarantine /Applications/Twiglane.app`.

Git authentication is handled by your system credential helper or SSH agent; Twiglane stores no Git tokens or private keys. Platform access tokens for the optional "Create MR/PR" feature are only saved when you explicitly enter them, one entry per provider and instance, in the system keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service). They can be deleted from the dialog and never reach the settings file, logs or the UI.

Twiglane focuses on Git itself: apart from the optional "Create MR/PR" flow it includes no platform features (review, merging, issues) and no AI chat. Verified platforms, recovery boundaries and performance methodology are documented in the [technical reference](docs/reference.md).

## Daily workflows

- Open the commit scope from the menu next to the commit button. Review staged changes by folder or path, filter to unread files, then mark each one and advance. A partially staged file counts once and contributes only its index contents. Reading positions are kept per worktree for the current session. Changed content needs another review.
- Use `Cmd/Ctrl+Shift+Left/Right` to move back and forward between Changes, History, Files and Blame. The command palette prioritizes actions for the current view.
- Open **Overview** or **Manage Project → Overview and Sync** to check hosts, paths and branches. Fetch first for fresh tracking refs. Preview incoming commits and files, then uncheck any fast-forward targets to exclude. Searching the details keeps the selected targets unchanged. Confirmation fast-forwards each included repository to its reviewed commit. Dirty, diverged or changed repositories need individual attention.
- Open **Undo and Recovery** in the menu or command palette to check an unpublished commit, recover discarded files, or inspect the reflog. Discarding lines or hunks affects only the selection and backs up the entire file. Use the matching notification to restore it. Later edits require an overwrite decision. Backups last up to seven days, with at most 50 operations and 200 MiB per operation. Nonregular files, files beyond the limit and expired backups cannot be recovered here. Older SSH agents may need an upgrade.

## Create MR/PR (off by default)

Open "Settings → Merge requests" and turn on "Create MR/PR" to get a "Create MR/PR for the current branch…" entry at the bottom of the branch popover. While the feature is off the entry is hidden and no platform token is read and no platform request is made.

- **Source and target** – the source branch is always the current branch and Twiglane never pushes for you. The upstream remote is used when present; a single remote is used when its remote-tracking branch proves the same branch exists; otherwise you pick a remote first, and nothing is sent to any instance before that choice.
- Fetch first to refresh remote-tracking refs. Preview the net changes from the merge base to the pushed source. Switching targets clears generated text. Manual drafts are kept in memory per worktree, platform, remote and branch pair. Clear a draft manually, create the request successfully, or quit the application to remove it.
- **Explicit submit** – after confirming the target branch, title and description you click "Create MR/PR". Duplicate submits are blocked while the request is in flight, and nothing is retried automatically.
- **Tokens** – a missing token, or a keychain failure, creates nothing and opens no web page. Tokens are per instance and can be configured, replaced or deleted in the dialog.
- **Honest results** – only a link returned and verified by the platform is shown as created. When the platform is proven not to support the create API, Twiglane opens the new-request page instead (GitLab only pre-fills the source branch; target, title and description are completed there). If the request was sent but no complete response arrived, the dialog says the result is unknown and asks you to check the platform; ordinary failures (auth, permission, rate limit, validation, conflict) keep your input so you can decide whether to submit again.
- **No local Git writes** – creating never changes branches, upstreams, the index or the worktree.

Verification scope: these behaviours are covered by controllable local tests (mock HTTP, a keychain double and frontend behaviour tests). Real GitHub Enterprise, older GitLab/Gitea instances, the system keychain on all three operating systems and the default browser have no hands-on record here, so they are not claimed as verified. See the [technical reference (Chinese)](docs/reference.md).

## Build from source

Requires Node.js 26, Rust, system Git and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
npm ci
npm run tauri dev
npm run preview:ui      # mocked UI preview at http://127.0.0.1:1430
npm run check && npm test
cargo test --workspace --manifest-path src-tauri/Cargo.toml
npm run tauri build
```

The [verification notes](docs/verification/workbench-polish/README.md) describe how to reproduce these screenshots with `npm run preview:ui`.

## Contributing

Issues and pull requests are welcome. Commits use `feat:` / `fix:` prefixes; include screenshots for UI changes.
