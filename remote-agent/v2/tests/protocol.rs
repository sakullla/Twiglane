//! v2 协议的黑盒回归：真实 Git 仓库 + 真实进程，只通过标准输入输出对话。
//!
//! 这些用例覆盖 T1 的验收：打开一次拿到完整状态摘要、差异按当前文件和游标续页、
//! stage/unstage/按块写入/commit 在真实仓库上成功并留下可查询回执，以及陈旧状态、
//! 跨进程写锁和未知结果都不会被当成成功。

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tempfile::TempDir;

/// 单条回答的最长等待。agent 卡住（比如请求永远不回答）时用例必须失败而不是挂死。
const REPLY_TIMEOUT: Duration = Duration::from_secs(30);

struct Agent {
    child: Child,
    stdin: ChildStdin,
    /// 输出由独立线程切成行送进来：阻塞读换成 `recv_timeout`，因此「agent 不再回答」
    /// 会变成有时限的失败，而不是把整条用例挂死（溢出 panic 之类正是这种表现）。
    lines: mpsc::Receiver<String>,
}

impl Agent {
    fn start(state_home: &Path, config: &Path) -> Self {
        Self::start_with(state_home, config, &[])
    }

    /// 带额外环境变量的启动：终端用例固定 `SHELL`，降级用例显式关掉 watch。
    fn start_with(state_home: &Path, config: &Path, extra: &[(&str, &str)]) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_twiglane-agent-v2"));
        command.arg("--stdio");
        for (key, value) in extra {
            command.env(key, value);
        }
        let mut child = command
            .env("XDG_STATE_HOME", state_home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", config)
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("agent 进程应能启动");
        let stdin = child.stdin.take().expect("stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
        let (sender, lines) = mpsc::channel::<String>();
        std::thread::spawn(move || loop {
            let mut line = String::new();
            match stdout.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if sender.send(line).is_err() {
                        break;
                    }
                }
            }
        });
        Self {
            child,
            stdin,
            lines,
        }
    }

    /// 只发请求、不等回答：验证取消这类「提问时请求还在途」的行为需要它。
    fn send(&mut self, id: &str, op: &str, fields: Value) {
        let mut body = fields;
        let object = body.as_object_mut().expect("字段必须是对象");
        object.insert("v".into(), json!(2));
        object.insert("id".into(), json!(id));
        object.insert("op".into(), json!(op));
        let frame = body.to_string();
        self.stdin.write_all(frame.as_bytes()).expect("写请求");
        self.stdin.write_all(b"\n").expect("写换行");
        self.stdin.flush().expect("刷新请求");
    }

    /// 读到指定 id 的响应；通道是多路的，其他 id 的响应被丢弃。
    fn read_id(&mut self, id: &str) -> Value {
        loop {
            let value = self.next_line();
            assert_eq!(value["v"], json!(2), "响应必须声明 v2");
            if value["id"] == json!(id) {
                return value;
            }
        }
    }

    /// 读一行并解析：响应或事件都可能是下一行（终端与变化通知会和响应交错）。
    ///
    /// 超过 `REPLY_TIMEOUT` 没有新行就失败：agent 不回答比回答错误更难诊断，
    /// 不允许把它表现成「用例一直跑」。
    fn next_line(&mut self) -> Value {
        let line = match self.lines.recv_timeout(REPLY_TIMEOUT) {
            Ok(line) => line,
            Err(mpsc::RecvTimeoutError::Timeout) => panic!(
                "agent 在 {} 秒内没有回答也没有关闭输出",
                REPLY_TIMEOUT.as_secs()
            ),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                panic!("agent 在回答之前关闭了输出")
            }
        };
        serde_json::from_str(&line).expect("通道里的每一行都必须是 JSON")
    }

    /// 读下一条事件帧（不带 `id` 的帧）：变化通知与终端输出都走这条路。
    fn read_event(&mut self, kind: &str) -> Value {
        loop {
            let value = self.next_line();
            assert_eq!(value["v"], json!(2), "事件必须声明 v2");
            if value["event"] == json!(kind) {
                return value;
            }
        }
    }

    /// 发一条请求并读到同一 id 的响应。
    fn call(&mut self, id: &str, op: &str, fields: Value) -> Value {
        self.send(id, op, fields);
        self.read_id(id)
    }

    fn ok(&mut self, id: &str, op: &str, fields: Value) -> Value {
        let response = self.call(id, op, fields);
        assert_eq!(response["ok"], json!(true), "{op} 应成功：{response}");
        response["result"].clone()
    }

    fn error_code(&mut self, id: &str, op: &str, fields: Value) -> String {
        let response = self.call(id, op, fields);
        assert_eq!(response["ok"], json!(false), "{op} 应失败：{response}");
        response["error"]["code"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    }
}

impl Drop for Agent {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn write_config(dir: &Path) -> PathBuf {
    let path = dir.join("gitconfig");
    std::fs::write(&path, "[init]\n\tdefaultBranch = main\n").unwrap();
    path
}

fn git(dir: &Path, config: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", config)
        .env("GIT_AUTHOR_NAME", "Twiglane Test")
        .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
        .env("GIT_COMMITTER_NAME", "Twiglane Test")
        .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
        .output()
        .expect("git 应能运行");
    assert!(
        output.status.success(),
        "git {args:?} 失败：{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).to_string()
}

struct Fixture {
    root: TempDir,
    state: PathBuf,
    config: PathBuf,
    repo: PathBuf,
}

impl Fixture {
    fn new(label: &str) -> Self {
        let root = TempDir::new().unwrap();
        // macOS 的 /var 是 /private/var 的符号链接；仓库键用规范路径，夹具也统一用它。
        let base = dunce::canonicalize(root.path()).unwrap();
        let state = base.join(format!("state-{label}"));
        std::fs::create_dir_all(&state).unwrap();
        let config = write_config(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        Self {
            root,
            state,
            config,
            repo,
        }
    }

    fn agent(&self) -> Agent {
        Agent::start(&self.state, &self.config)
    }

    fn init(&self) {
        git(&self.repo, &self.config, &["init", "-b", "main"]);
    }

    fn commit_all(&self, message: &str) {
        git(&self.repo, &self.config, &["add", "-A"]);
        git(&self.repo, &self.config, &["commit", "-m", message]);
    }

    fn write(&self, name: &str, body: &str) {
        let path = self.repo.join(name);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, body).unwrap();
    }

    fn repo_str(&self) -> String {
        self.repo.to_string_lossy().into_owned()
    }
}

fn open(agent: &mut Agent, repo: &str) -> Value {
    agent.ok("open-1", "open", json!({ "path": repo }))
}

#[test]
fn remote_file_copy_pages_keep_one_file_version() {
    use base64::Engine;

    let fixture = Fixture::new("file-copy");
    fixture.init();
    let name = "资源 中文.bin";
    let mut content = vec![0x7f; 1024 * 1024];
    content.extend_from_slice(&[0, 1, 255]);
    std::fs::write(fixture.repo.join(name), &content).unwrap();
    fixture.commit_all("init");
    let mut agent = Agent::start_with(&fixture.state, &fixture.config, &[("TWIGLANE_AGENT_DISABLE_WATCH", "1")]);
    let repo = fixture.repo_str();
    let opened = open(&mut agent, &repo);
    let generation = &opened["generation"];
    let first = agent.ok("copy-first", "fileCopy", json!({ "repo":repo, "relative":name, "generation":generation }));
    assert_eq!(first["offset"], 0);
    assert_eq!(first["size"], content.len());
    let decode = |reply: &Value| base64::engine::general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap();
    assert_eq!(decode(&first), content[..1024 * 1024]);
    let more = json!({ "repo":repo, "relative":name, "generation":generation, "offset":1024 * 1024, "version":first["version"] });
    let last = agent.ok("copy-last", "fileCopy", more.clone());
    assert_eq!(decode(&last), [0, 1, 255]);
    content.push(2);
    std::fs::write(fixture.repo.join(name), &content).unwrap();
    assert_eq!(agent.error_code("copy-changed", "fileCopy", more), "file_changed");
    for relative in ["../secret.bin", ".git/config"] {
        assert_eq!(agent.error_code("copy-outside", "fileCopy", json!({ "repo":repo, "relative":relative, "generation":generation })), "invalid_path");
    }
}

#[test]
fn ignore_rules_write_to_the_selected_repository_target_and_replay_once() {
    let fixture = Fixture::new("ignore-rules");
    fixture.init();
    fixture.write("readme.txt", "base\n");
    fixture.commit_all("init");
    fixture.write("shared.tmp", "on the worktree\n");
    fixture.write("local.tmp", "on the worktree\n");
    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    let opened = open(&mut agent, &repo);
    let base = json!({ "repo":repo, "operationId":"op-ignore-shared", "stateToken":opened["stateToken"], "pattern":"/shared.tmp", "local":false });
    let shared = agent.ok("ignore-shared", "ignorePath", base.clone());
    assert_eq!(shared["receipt"]["state"], "completed");
    assert!(shared["ignore"]["note"].is_string());
    let replay = agent.ok("ignore-replay", "ignorePath", base);
    assert_eq!(replay["receipt"], shared["receipt"]);
    let local = agent.ok("ignore-local", "ignorePath", json!({
        "repo":repo, "operationId":"op-ignore-local", "stateToken":token_of(&shared), "pattern":"/local.tmp", "local":true,
    }));
    assert_eq!(local["receipt"]["state"], "completed");
    assert_eq!(std::fs::read_to_string(fixture.repo.join(".gitignore")).unwrap(), "/shared.tmp\n");
    let exclude = std::fs::read_to_string(fixture.repo.join(".git/info/exclude")).unwrap();
    assert_eq!(exclude.lines().filter(|line| *line == "/local.tmp").count(), 1);
    assert!(!exclude.contains("/shared.tmp"));
    let snapshot = agent.ok("ignore-status", "status", json!({ "repo":repo }));
    let files = snapshot["snapshot"]["files"].as_array().unwrap();
    assert!(files.iter().all(|file| file["path"] != "shared.tmp" && file["path"] != "local.tmp"));
}

#[cfg(unix)]
#[test]
fn remote_file_copy_accepts_only_links_to_ordinary_repository_files() {
    use base64::Engine;
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new("file-copy-links");
    fixture.init();
    fixture.write("docs/note.txt", "remote bytes\n");
    fixture.commit_all("init");
    let outside = fixture.repo.with_file_name("outside.txt");
    std::fs::write(&outside, "outside\n").unwrap();
    for (target, name) in [
        (Path::new("docs/note.txt"), "note-link.txt"),
        (Path::new("docs"), "directory-link"),
        (outside.as_path(), "outside-link.txt"),
        (Path::new(".git/config"), "metadata-link.txt"),
        (Path::new("missing.txt"), "broken-link.txt"),
    ] {
        symlink(target, fixture.repo.join(name)).unwrap();
    }
    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    let opened = open(&mut agent, &repo);
    let fields = |relative| json!({ "repo":repo, "relative":relative, "generation":opened["generation"] });
    for relative in ["note-link.txt", "directory-link/note.txt"] {
        let result = agent.ok("copy-internal-link", "fileCopy", fields(relative));
        let data = base64::engine::general_purpose::STANDARD.decode(result["data"].as_str().unwrap()).unwrap();
        assert_eq!(data, b"remote bytes\n");
    }
    for relative in ["outside-link.txt", "metadata-link.txt"] {
        assert_eq!(agent.error_code("copy-disallowed-link", "fileCopy", fields(relative)), "invalid_path");
    }
    assert_eq!(agent.error_code("copy-broken-link", "fileCopy", fields("broken-link.txt")), "path_missing");
}

#[test]
fn project_discovery_finds_real_worktrees_and_reuses_member_identity() {
    let fixture = Fixture::new("project-discovery");
    fixture.init();
    fixture.write("readme.txt", "base\n");
    fixture.commit_all("init");
    let linked = fixture.repo.with_file_name("附属 项目");
    git(&fixture.repo, &fixture.config, &["worktree", "add", "-b", "linked", linked.to_str().unwrap()]);
    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    open(&mut agent, &repo);
    let host_repo = "15151515-1515-4515-8515-151515151515";
    let scanned = agent.ok("project-scan", "projectCandidates", json!({
        "repo":repo, "root":fixture.repo.parent().unwrap(), "known":[[repo,host_repo]],
    }));
    assert_eq!(scanned["repo"], repo);
    assert_eq!(scanned["discovery"]["partial"], false);
    let candidates = scanned["discovery"]["candidates"].as_array().unwrap();
    assert_eq!(candidates.len(), 2);
    assert!(candidates.iter().all(|candidate| candidate["repositoryId"] == host_repo && candidate["error"].is_null()));
    assert_eq!(candidates[0]["commonDirectory"], candidates[1]["commonDirectory"]);
    let invalid = agent.error_code("project-relative", "projectCandidates", json!({
        "repo":repo, "paths":["relative/path"], "known":[],
    }));
    assert_eq!(invalid, "invalid_path");
}

#[test]
fn pre_open_create_and_clone_recover_through_the_same_worktree_identity() {
    let fixture = Fixture::new("pre-open-provision");
    let base = base_of(&fixture);
    fixture.init();
    fixture.write("readme.txt", "cloned from the selected host\n");
    fixture.commit_all("seed");
    let source_head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let create_path = base.join("新建 repo");
    let create = json!({"operationId":provision_id(),"path":create_path,"operation":{"kind":"create"}});
    let clone = json!({"operationId":provision_id(),"path":base,"operation":{"kind":"clone","url":fixture.repo,"name":"克隆 repo"}});

    for (request, name) in [(create, "新建 repo"), (clone, "克隆 repo")] {
        let proof = {
            let mut first = fixture.agent();
            first.ok("write-before-open", "provisionRepository", request.clone())
        };
        let target = base.join(name);
        assert_eq!(proof["operationId"], request["operationId"]);
        assert_eq!(proof["state"], "completed");
        assert!(target.join(".git").is_dir());
        let mut reconnected = fixture.agent();
        let recovered = reconnected.ok("reconcile-provision", "provisionRepository", request.clone());
        assert_eq!(recovered["path"], proof["path"]);
        assert_eq!(recovered["worktreeIdentity"], proof["worktreeIdentity"]);
        let opened = reconnected.ok("open-provisioned", "open", json!({
            "path": recovered["path"], "worktreeIdentity": recovered["worktreeIdentity"],
        }));
        assert_eq!(opened["worktreeIdentity"], recovered["worktreeIdentity"]);
        assert_eq!(reconnected.error_code("reject-provision-after-open", "provisionRepository", request), "provision_session");
        if name == "克隆 repo" {
            assert_eq!(git(&target, &fixture.config, &["rev-parse", "HEAD"]), source_head);
            assert_eq!(std::fs::read(target.join("readme.txt")).unwrap(), b"cloned from the selected host\n");
        } else {
            assert!(opened["snapshot"]["branch"]["unborn"].as_bool().unwrap());
        }
    }
}

#[test]
fn pre_open_provision_refuses_to_reopen_a_replacement_as_its_result() {
    let fixture = Fixture::new("provision-replacement");
    let root = base_of(&fixture);
    let target = root.join("target");
    let request = json!({"operationId":provision_id(),"path":target,"operation":{"kind":"create"}});
    {
        let mut agent = fixture.agent();
        agent.ok("initial-create", "provisionRepository", request.clone());
    }
    std::fs::rename(&target, root.join("original")).unwrap();
    std::fs::create_dir(&target).unwrap();
    git(&target, &fixture.config, &["init", "-b", "other"]);
    let mut agent = fixture.agent();
    let failure = agent.ok("changed-provision-result", "provisionRepository", request);
    assert_eq!(failure["state"], "failed");
    assert_eq!(failure["code"], "target_changed");
    assert_eq!(git(&target, &fixture.config, &["symbolic-ref", "--short", "HEAD"]).trim(), "other");
}

fn provision_id() -> String {
    let mut random = [0; 16];
    getrandom::fill(&mut random).unwrap();
    format!("{:032x}", u128::from_le_bytes(random))
}

#[test]
fn pre_open_clone_control_follows_the_original_process_and_checks_identity() {
    use sha2::{Digest, Sha256};
    let fixture = Fixture::new("clone-control");
    let parent = base_of(&fixture);
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/repo.git", listener.local_addr().unwrap());
    let operation = provision_id();
    let fingerprint = format!("{:x}", Sha256::digest(json!(["clone", parent, url, "target"]).to_string().as_bytes()));
    let binding = json!({"operationId":operation,"fingerprint":fingerprint});
    let mut owner = fixture.agent();
    let mut reconnect = fixture.agent();
    let hello = reconnect.ok("hello", "hello", json!({}));
    for op in ["cloneStatus", "cancelClone"] {
        assert!(hello["capabilities"].as_array().unwrap().contains(&json!(op)));
    }
    assert_eq!(reconnect.error_code("not-started", "cloneStatus", binding.clone()), "operation_pending");
    assert!(!parent.join("target").exists());
    owner.send("clone", "provisionRepository", json!({
        "path":parent, "operationId":operation,
        "operation":{"kind":"clone","url":url,"name":"target"},
    }));
    let deadline = Instant::now() + Duration::from_secs(15);
    // 只接收，不发送响应，使真实 Git 在途时可从另一连接查询和取消。
    let (mut peer, _) = loop {
        match listener.accept() {
            Ok(peer) => break peer,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                std::thread::sleep(Duration::from_millis(20)),
            Err(e) => panic!("克隆没有连接测试服务：{e}，{:?}", owner.lines.try_recv()),
        }
    };
    let running = reconnect.ok("running", "cloneStatus", binding.clone());
    assert_eq!(running["state"], "running");
    assert!(!running.to_string().contains("http://"));
    assert_eq!(reconnect.error_code("other-target", "cancelClone",
        json!({"operationId":operation,"fingerprint":"0".repeat(64)})), "target_changed");
    assert_eq!(reconnect.ok("cancel", "cancelClone", binding.clone())["state"], "running");
    let result = owner.read_id("clone");
    assert_eq!(result["result"]["code"], "cancelled", "{result}");
    let after = fixture.agent().ok("check", "cloneStatus", binding.clone());
    assert_eq!(after["code"], "cancelled");
    assert_eq!(reconnect.ok("cancel-again", "cancelClone", binding), after);
    assert!(after["message"].as_str().unwrap().contains("target"));
    peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let mut received = Vec::new();
    if let Err(error) = std::io::Read::read_to_end(&mut peer, &mut received) {
        assert_eq!(error.kind(), std::io::ErrorKind::ConnectionReset, "{error}");
    }
}

#[test]
fn pre_open_old_operations_never_replay_but_new_intents_can_reuse_vacated_paths() {
    let fixture = Fixture::new("provision-vacant");
    let base = base_of(&fixture);
    fixture.init();
    fixture.write("readme.txt", "seed\n");
    fixture.commit_all("seed");
    for (name, operation, path) in [
        ("created", json!({"kind":"create"}), base.join("created")),
        ("cloned", json!({"kind":"clone","url":fixture.repo,"name":"cloned"}), base.clone()),
    ] {
        let target = base.join(name);
        let request = json!({"operationId":provision_id(),"path":path,"operation":operation});
        let proof = fixture.agent().ok("initial", "provisionRepository", request.clone());
        assert_eq!(proof["state"], "completed");
        let mut changed_request = request.clone();
        changed_request["path"] = json!(base.join("different-target"));
        assert_eq!(
            fixture.agent().error_code("changed-request", "provisionRepository", changed_request),
            "target_changed",
        );
        assert!(!base.join("different-target").exists());
        std::fs::rename(&target, base.join(format!("{name}-moved"))).unwrap();

        let mut reconnect = fixture.agent();
        let old = reconnect.ok("retry", "provisionRepository", request.clone());
        assert_eq!(old["state"], "failed");
        assert_eq!(old["code"], "target_changed");
        assert!(!target.exists(), "recovery must never recreate the old result");

        let mut deliberate = request.clone();
        deliberate["operationId"] = json!(provision_id());
        let new = reconnect.ok("new-operation", "provisionRepository", deliberate);
        assert_eq!(new["state"], "completed");
        assert_ne!(new["worktreeIdentity"], proof["worktreeIdentity"]);
        assert!(target.join(".git").is_dir());
        let old = reconnect.ok("retry-after-new", "provisionRepository", request);
        assert_eq!(old["code"], "target_changed");
        assert!(base.join(format!("{name}-moved")).join(".git").is_dir());
    }
}

#[cfg(unix)]
#[test]
fn pre_open_provision_never_writes_a_directory_replaced_during_git_provisioning() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new("provision-race");
    let base = base_of(&fixture);
    fixture.init();
    fixture.write("readme.txt", "seed\n");
    fixture.commit_all("seed");
    let wrapper_dir = base.join("bin");
    std::fs::create_dir(&wrapper_dir).unwrap();
    let git_path = std::env::var_os("PATH").unwrap();
    let real_git = std::env::split_paths(&git_path)
        .map(|path| path.join("git"))
        .find(|path| path.is_file())
        .unwrap();
    let path = std::env::join_paths(std::iter::once(wrapper_dir.clone()).chain(std::env::split_paths(&git_path))).unwrap();
    let wrapper = wrapper_dir.join("git");
    std::fs::write(&wrapper, r#"#!/bin/sh
set -u
replace_target() {
    mv "$RACE_TARGET" "$RACE_TARGET-moved" || exit 80
    mkdir "$RACE_TARGET" || exit 81
    printf 'replacement contents\n' > "$RACE_TARGET/keep"
}
case "$RACE_PHASE $*" in
    preflight*--show-toplevel*)
        "$REAL_GIT" "$@"
        result=$?
        replace_target
        exit "$result"
        ;;
    spawn*" init")
        replace_target
        ;;
    clone*"clone --progress -- "*)
        replace_target
        ;;
esac
exec "$REAL_GIT" "$@"
"#).unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();

    for phase in ["preflight", "spawn", "clone"] {
        let target = base.join(phase);
        std::fs::create_dir(&target).unwrap();
        let mut agent = Agent::start_with(&fixture.state, &fixture.config, &[
            ("PATH", path.to_str().unwrap()),
            ("REAL_GIT", real_git.to_str().unwrap()),
            ("RACE_TARGET", target.to_str().unwrap()),
            ("RACE_PHASE", phase),
        ]);
        let request = if phase == "clone" {
            json!({"operationId":provision_id(),"path":base,"operation":{"kind":"clone","url":fixture.repo,"name":"clone"}})
        } else {
            json!({"operationId":provision_id(),"path":target,"operation":{"kind":"create"}})
        };
        assert_eq!(agent.error_code("selected-create", "provisionRepository", request.clone()), "operation_pending", "{phase}");
        assert_eq!(std::fs::read_to_string(target.join("keep")).unwrap(), "replacement contents\n", "{phase}");
        assert!(!target.join(".git").exists(), "{phase}: the replacement must not be initialized");
        let mut reconnect = fixture.agent();
        assert_eq!(reconnect.error_code("same-operation", "provisionRepository", request.clone()), "operation_pending", "{phase}");
        assert!(!target.join(".git").exists(), "{phase}: the original request must not be repeated");

        if phase == "clone" {
            std::fs::rename(&target, base.join("checked-replacement")).unwrap();
        }
        let mut deliberate = request.clone();
        deliberate["operationId"] = json!(provision_id());
        let fresh = reconnect.ok("explicit-new-operation", "provisionRepository", deliberate);
        assert_eq!(fresh["state"], "completed", "{phase}");
        assert!(target.join(".git").is_dir());
        assert_eq!(reconnect.error_code("preserved-old-receipt", "provisionRepository", request), "operation_pending", "{phase}");
    }
}

fn pty_fixture_profile(response: &Value) -> String {
    let profiles = response["profiles"].as_array().unwrap();
    let profile = if cfg!(windows) {
        profiles.iter().find(|profile| profile["id"] == "cmd")
    } else {
        profiles.first()
    };
    profile.expect("可用的测试终端")["id"].as_str().unwrap().into()
}

fn pty_fixture_echo(marker: &str) -> String {
    // Split the marker in the command so an input echo cannot satisfy the test.
    let (first, rest) = marker.split_at(1);
    if cfg!(windows) {
        format!("echo {first}^{rest}\r")
    } else {
        format!("printf '%s%s\\n' {first} {rest}\n")
    }
}

fn pty_fixture_ready(agent: &mut Agent, repo: &str, session: &str) {
    if !cfg!(windows) {
        return;
    }
    // A WebView answers ConPTY cursor position queries through xterm. The
    // headless protocol fixture must answer before waiting for the cmd prompt.
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut answered = 0;
    loop {
        let snapshot = agent.ok(
            "pty-ready-attach", "terminalAttach", json!({ "repo": repo, "sessionId": session }),
        );
        let output = snapshot["terminal"]["output"].as_str().unwrap();
        let queries = output.matches("\u{1b}[6n").count();
        while answered < queries {
            agent.ok("pty-ready-cursor", "terminalInput", json!({
                "repo": repo, "sessionId": session, "data": "\u{1b}[1;1R",
            }));
            answered += 1;
        }
        if output.contains('>') {
            return;
        }
        assert!(Instant::now() < deadline, "ConPTY 没有显示 cmd 提示符：{output:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn handshake_reports_v2_capabilities_and_rejects_v1_frames() {
    let fixture = Fixture::new("handshake");
    let mut agent = fixture.agent();

    let hello = agent.ok("hello-1", "hello", json!({ "client": "test" }));
    assert_eq!(hello["protocol"], json!(2));
    assert_eq!(hello["agent"], json!("twiglane-agent/2"));
    assert_eq!(hello["generation"], json!("numeric"));
    assert_eq!(hello["stateToken"], json!("opaque"));
    assert_eq!(hello["journalIdentity"].as_str().unwrap().len(), 64);
    let capabilities = hello["capabilities"].as_array().unwrap();
    for expected in [
        "open",
        "status",
        "diff",
        "stage",
        "unstage",
        "patch",
        "commit",
        "receipt",
        "taskReview",
        "reviewIdentity",
    ] {
        assert!(
            capabilities.contains(&json!(expected)),
            "capabilities 缺少 {expected}"
        );
    }

    // v1 帧在 v2 通道上必须被明确拒绝，而不是被当成 v2 执行。
    let raw = "{\"v\":1,\"id\":\"v1\",\"op\":\"hello\"}\n";
    agent
        .stdin
        .write_all(raw.as_bytes())
        .expect("写 v1 帧");
    agent.stdin.flush().unwrap();
    let rejected = agent.next_line();
    assert_eq!(rejected["ok"], json!(false));
    assert_eq!(rejected["error"]["code"], json!("unsupported_protocol"));
}

#[test]
fn journal_identity_survives_concurrent_start_and_forwarded_environment_changes() {
    let fixture = Fixture::new("journal-identity");
    let mut first = fixture.agent();
    let mut second = fixture.agent();
    first.send("first", "hello", json!({}));
    second.send("second", "hello", json!({}));
    let first_reply = first.read_id("first");
    let second_reply = second.read_id("second");
    assert_eq!(first_reply["ok"], true);
    assert_eq!(second_reply["ok"], true);
    let identity = &first_reply["result"]["journalIdentity"];
    assert_eq!(identity.as_str().unwrap().len(), 64);
    assert_eq!(second_reply["result"]["journalIdentity"], *identity);
    drop(first);
    drop(second);

    let mut reopened = fixture.agent();
    assert_eq!(reopened.ok("reconnect", "hello", json!({}))["journalIdentity"], *identity);
    let forwarded = Fixture::new("forwarded-state");
    let decoy_profile = forwarded.state.to_str().unwrap();
    let mut redirected = Agent::start_with(&forwarded.state, &forwarded.config, &[
        ("HOME", decoy_profile),
        ("USERPROFILE", decoy_profile),
        ("LOCALAPPDATA", decoy_profile),
        ("APPDATA", decoy_profile),
        ("HOMEPATH", decoy_profile),
        ("USER", "twiglane-test-forwarded-user"),
    ]);
    assert_eq!(redirected.ok("forwarded", "hello", json!({}))["journalIdentity"], *identity);
    assert!(!forwarded.state.join("twiglane").join("agent").join("v2")
        .join("journal").join("journal-identity").exists());
}

#[test]
fn open_returns_the_full_snapshot_and_diff_pages_by_cursor() {
    let fixture = Fixture::new("open-diff");
    fixture.init();
    fixture.write("note.txt", "one\ntwo\nthree\n");
    fixture.commit_all("init");
    fixture.write("note.txt", "one\ntwo\nthree\nfour\nfive\n");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    assert_eq!(opened["repo"], json!(fixture.repo_str()));
    assert!(opened["generation"].as_u64().unwrap() >= 1);
    assert_eq!(opened["stateToken"].as_str().unwrap().len(), 64);
    assert_eq!(opened["snapshot"]["branch"]["name"], json!("main"));
    let files = opened["snapshot"]["files"].as_array().unwrap();
    assert!(files.iter().any(|file| file["path"] == json!("note.txt")));
    // 打开一次就带完整状态摘要：行统计随快照一起返回，不再逐文件补读。
    let note = files
        .iter()
        .find(|file| file["path"] == json!("note.txt"))
        .unwrap();
    assert_eq!(note["unstagedLines"]["additions"], json!(2));
    // T3 起远端真的推送变化事件，watch 可用时必须如实报告（不可用时才是 true）。
    assert_eq!(opened["watchDegraded"], json!(false));

    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();
    let first = agent.ok(
        "diff-1",
        "diff",
        json!({
            "repo": repo,
            "path": "note.txt",
            "view": "unstaged",
            "offset": 0,
            "limit": 1,
            "stateToken": token,
        }),
    );
    assert_eq!(first["diff"]["generation"], opened["generation"]);
    assert_eq!(first["diff"]["lines"].as_array().unwrap().len(), 1);
    assert!(first["diff"]["totalLines"].as_u64().unwrap() > 1);
    let cursor = first["nextCursor"].as_str().expect("应给出续页游标").to_string();

    let second = agent.ok(
        "diff-2",
        "diff",
        json!({
            "repo": repo,
            "path": "note.txt",
            "view": "unstaged",
            "offset": first["diff"]["lines"].as_array().unwrap().len() as u64,
            "limit": 1,
            "cursor": cursor,
            "stateToken": token,
        }),
    );
    assert_eq!(second["diff"]["offset"], json!(1));

    // 游标绑定选择：换一个文件再续页必须被拒绝，而不是把上一页接到新文件。
    fixture.write("other.txt", "x\n");
    let mismatch = agent.error_code(
        "diff-3",
        "diff",
        json!({
            "repo": repo,
            "path": "other.txt",
            "view": "unstaged",
            "offset": 1,
            "limit": 1,
            "cursor": first["nextCursor"],
            "stateToken": token,
        }),
    );
    assert_eq!(mismatch, "cursor_expired");
    let _ = fixture.root.path();
}

#[test]
fn destructive_previews_use_real_git_evidence_without_writing() {
    let fixture = Fixture::new("git-previews");
    fixture.init();
    fixture.write("note.txt", "first\n");
    fixture.commit_all("first");
    fixture.write("note.txt", "second\n");
    fixture.commit_all("second");
    fixture.write("note.txt", "uncommitted\n");
    let repo = fixture.repo_str();
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    let discard = agent.ok("discard-preview", "discardPreview", json!({
        "repo":repo,"paths":["note.txt"],"confirm":true
    }));
    assert_eq!(discard["discard"]["wrote"], false);
    assert_eq!(discard["discard"]["files"][0]["path"], "note.txt");
    let amend = agent.ok("amend-preview", "amendCommitPreview", json!({
        "repo":repo,"expectedHead":head,"message":"new summary","includeStaged":true,"confirm":true
    }));
    assert_eq!(amend["amend"]["wrote"], false);
    assert_eq!(amend["amend"]["stagedToken"].as_str().unwrap().len(), 64);
    let undo = agent.ok("undo-preview", "undoCommitPreview", json!({
        "repo":repo,"expectedHead":head,"confirm":true
    }));
    assert_eq!(undo["undo"]["wrote"], false);
    let revert = agent.ok("revert-preview", "revertPreview", json!({
        "repo":repo,"expectedHead":head,"oids":[head],"confirm":true
    }));
    assert_eq!(revert["revert"]["wrote"], false);

    let after = agent.ok("same-state", "status", json!({"repo":repo}));
    assert_eq!(after["stateToken"], opened["stateToken"]);
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]), head);
    assert_eq!(std::fs::read_to_string(fixture.repo.join("note.txt")).unwrap(), "uncommitted\n");
}

#[cfg(unix)]
#[test]
fn linked_worktree_removal_checks_the_confirmed_target_and_preserves_refs() {
    let fixture = Fixture::new("linked-target");
    fixture.init();
    fixture.write("note.txt", "first\n");
    fixture.commit_all("initial");
    let sibling = fixture.root.path().join("sibling");
    git(&fixture.repo, &fixture.config, &["worktree", "add", "-b", "topic", sibling.to_str().unwrap()]);
    let target = dunce::canonicalize(&sibling).unwrap().to_string_lossy().into_owned();
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);
    let state_token = &opened["stateToken"];
    let preview = |agent: &mut Agent, id: &str| {
        agent.ok(id, "worktreeRemovalPreview", json!({"repo":repo,"target":target}))["preview"].clone()
    };
    let before = preview(&mut agent, "preview-clean");
    assert_eq!(before["branch"], "topic");
    assert_eq!(before["target"], target);
    assert_eq!(agent.error_code("reject-self", "worktreeRemovalPreview", json!({"repo":repo,"target":repo})), "not_worktree");
    std::fs::write(sibling.join("note.txt"), "deeply valuable\n").unwrap();
    let request = |token: &Value, operation_id: &str, force: bool| json!({
        "repo":repo,"operationId":operation_id,"stateToken":state_token,
        "target":target,"targetToken":token,"force":force,
    });
    assert_eq!(agent.error_code("stale-target", "worktreeRemoveTarget", request(&before["token"], "op-stale-wt", true)), "stale_worktree");
    assert!(sibling.exists());
    let after = preview(&mut agent, "preview-dirty");
    assert_eq!(agent.error_code("dirty-target", "worktreeRemoveTarget", request(&after["token"], "op-dirty-wt", false)), "worktree_dirty");
    let removed = agent.ok("force-target", "worktreeRemoveTarget", request(&after["token"], "op-force-wt", true));
    assert_eq!(removed["receipt"]["state"], "completed");
    assert_eq!(removed["removedWorktree"], target);
    assert!(!sibling.exists());
    assert!(fixture.repo.join("note.txt").is_file());
    assert_eq!(
        git(&fixture.repo, &fixture.config, &["rev-parse", "topic"]).trim(),
        before["head"].as_str().unwrap()
    );
}

#[test]
fn stage_and_commit_write_real_git_state_and_leave_queryable_receipts() {
    let fixture = Fixture::new("write");
    fixture.init();
    fixture.write("note.txt", "one\n");
    fixture.commit_all("init");
    fixture.write("note.txt", "one\ntwo\n");
    fixture.write("added.txt", "new\n");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();

    let staged = agent.ok(
        "stage-1",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-stage-0001",
            "stateToken": token,
            "paths": ["note.txt", "added.txt"],
        }),
    );
    // 写入一次返回新的状态快照，客户端不必再串行补读。
    let files = staged["snapshot"]["files"].as_array().unwrap();
    assert!(files
        .iter()
        .any(|file| file["path"] == json!("note.txt") && file["staged"] == json!("modified")));
    assert_eq!(staged["receipt"]["state"], json!("completed"));
    assert_eq!(staged["receipt"]["op"], json!("stage"));
    let new_token = staged["stateToken"].as_str().unwrap().to_string();
    assert_ne!(new_token, token, "写入后令牌必须变化");

    // 真实 Git 状态：两个文件都进了索引。
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]);
    assert!(cached.contains("note.txt"));
    assert!(cached.contains("added.txt"));

    // 同一个操作 ID 重放只返回原回执，不会再次执行。
    let replayed = agent.ok(
        "stage-2",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-stage-0001",
            "stateToken": token,
            "paths": ["note.txt", "added.txt"],
        }),
    );
    assert_eq!(replayed["replayed"], json!(true));

    let receipt = agent.ok(
        "receipt-1",
        "receipt",
        json!({ "repo": repo, "operationId": "op-stage-0001" }),
    );
    assert_eq!(receipt["receipt"]["state"], json!("completed"));

    let committed = agent.ok(
        "commit-1",
        "commit",
        json!({
            "repo": repo,
            "operationId": "op-commit-0001",
            "stateToken": new_token,
            "message": "feat: 提交两个文件",
        }),
    );
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    assert_eq!(committed["commit"]["oid"], json!(head.trim()));
    assert_eq!(committed["receipt"]["head"], json!(head.trim()));
    assert_eq!(committed["commit"]["branch"], json!("main"));

    // 未记录的写入必须是 unknown，不能伪造成功。
    let unknown = agent.ok(
        "receipt-2",
        "receipt",
        json!({ "repo": repo, "operationId": "op-missing-9999" }),
    );
    assert_eq!(unknown["state"], json!("unknown"));
    assert_eq!(unknown["reason"], json!("not_recorded"));

    // 回执落在 common Git dir 内，与仓库身份绑定，重启后仍然可读。
    let receipts = fixture
        .repo
        .join(".git")
        .join("twiglane-agent-v2")
        .join("receipts");
    assert!(receipts.join("op-commit-0001.json").is_file());
    let restarted = {
        let mut second = fixture.agent();
        let opened = open(&mut second, &fixture.repo_str());
        let receipt = second.ok(
            "receipt-3",
            "receipt",
            json!({ "repo": fixture.repo_str(), "operationId": "op-commit-0001" }),
        );
        assert_eq!(receipt["receipt"]["state"], json!("completed"));
        opened
    };
    assert_eq!(restarted["snapshot"]["files"].as_array().unwrap().len(), 0);
}

#[test]
fn stale_state_token_is_rejected_without_writing_the_index() {
    let fixture = Fixture::new("stale");
    fixture.init();
    fixture.write("note.txt", "one\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let stale_token = opened["stateToken"].as_str().unwrap().to_string();

    // 读取之后工作树又变了：令牌不再匹配。
    fixture.write("note.txt", "one\ntwo\n");
    let code = agent.error_code(
        "stage-1",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-stale-0001",
            "stateToken": stale_token,
            "paths": ["note.txt"],
        }),
    );
    assert_eq!(code, "state_mismatch");
    // 暂存区没有被改动：文件仍然只在工作树一侧有变化。
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]);
    assert!(cached.trim().is_empty());
    // 失败也留下回执，后续查询得到明确失败而不是未知。
    let receipt = agent.ok(
        "receipt-1",
        "receipt",
        json!({ "repo": repo, "operationId": "op-stale-0001" }),
    );
    assert_eq!(receipt["receipt"]["state"], json!("failed"));
    assert_eq!(receipt["receipt"]["reason"], json!("state_mismatch"));
}

#[test]
fn stale_repository_state_distinguishes_file_edit_conflicts() {
    let fixture = Fixture::new("stale-edit");
    fixture.init();
    fixture.write("note.txt", "base\n");
    fixture.write("other.txt", "base\n");
    fixture.commit_all("init");

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);
    let snapshot = agent.ok(
        "edit-snapshot",
        "editSnapshot",
        json!({ "repo": repo, "relative": "note.txt" }),
    );
    fixture.write("other.txt", "changed elsewhere\n");
    for (operation, expected, contents) in [
        ("op-edit-elsewhere", "state_mismatch", "base\n"),
        ("op-edit-conflict", "edit_conflict", "external change\n"),
    ] {
        if expected == "edit_conflict" {
            fixture.write("note.txt", contents);
        }
        let code = agent.error_code(
            operation,
            "editSave",
            json!({
                "repo": repo,
                "operationId": operation,
                "stateToken": opened["stateToken"],
                "path": "note.txt",
                "expectedDigest": snapshot["edit"]["digest"],
                "content": "user draft\n",
            }),
        );
        assert_eq!(code, expected);
        let receipt = agent.ok(
            "edit-receipt",
            "receipt",
            json!({ "repo": repo, "operationId": operation }),
        );
        assert_eq!(receipt["receipt"]["state"], json!("failed"));
        assert_eq!(receipt["receipt"]["reason"], json!(expected));
        assert_eq!(
            std::fs::read_to_string(fixture.repo.join("note.txt")).unwrap(),
            contents
        );
    }
}

#[test]
fn patch_stages_only_the_selected_hunk_and_unstage_restores_the_index() {
    let fixture = Fixture::new("patch");
    fixture.init();
    let mut body = String::new();
    for index in 1..=30 {
        body.push_str(&format!("line {index}\n"));
    }
    fixture.write("big.txt", &body);
    fixture.commit_all("init");
    let mut body = String::new();
    for index in 1..=30 {
        if index == 2 {
            body.push_str("line 2 changed\n");
        } else if index == 26 {
            body.push_str("line 26 changed\n");
        } else {
            body.push_str(&format!("line {index}\n"));
        }
    }
    fixture.write("big.txt", &body);

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();

    let diff = agent.ok(
        "diff-1",
        "diff",
        json!({
            "repo": repo,
            "path": "big.txt",
            "view": "unstaged",
            "offset": 0,
            "limit": 500,
            "stateToken": token,
        }),
    );
    let hunks = diff["diff"]["hunks"].as_array().unwrap();
    assert!(hunks.len() >= 2, "示例文件应产生两个独立的块：{diff}");
    let first_hunk = hunks[0]["index"].as_u64().unwrap();
    let snapshot = diff["diff"]["snapshot"].as_str().unwrap().to_string();

    let staged = agent.ok(
        "patch-1",
        "patch",
        json!({
            "repo": repo,
            "operationId": "op-patch-0001",
            "stateToken": token,
            "path": "big.txt",
            "staged": false,
            "snapshot": snapshot,
            "hunks": [first_hunk],
        }),
    );
    assert_eq!(staged["receipt"]["state"], json!("completed"));
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached"]);
    assert!(cached.contains("line 2 changed"), "第一块应已暂存：{cached}");
    assert!(
        !cached.contains("line 26 changed"),
        "第二块不应被暂存：{cached}"
    );

    let unstaged = agent.ok(
        "unstage-1",
        "unstage",
        json!({
            "repo": repo,
            "operationId": "op-unstage-0001",
            "stateToken": staged["stateToken"],
            "paths": ["big.txt"],
        }),
    );
    assert_eq!(unstaged["receipt"]["state"], json!("completed"));
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]);
    assert!(cached.trim().is_empty(), "取消暂存后索引应为空");
}

/// 按行写入：一段多行改动里只把选中的那一行放进索引，兄弟行留在工作树；
/// 取消暂存后索引回到 HEAD，工作树内容不动。
#[test]
fn patch_stages_only_the_selected_line_and_unstage_restores_the_index() {
    let fixture = Fixture::new("patch-lines");
    fixture.init();
    let mut committed = String::new();
    for index in 1..=20 {
        committed.push_str(&format!("line {index}\n"));
    }
    fixture.write("rows.txt", &committed);
    fixture.commit_all("init");
    // 同一个块里三行纯新增：一次真实的多行改动。
    let mut changed = committed.clone();
    changed.push_str("tail one\ntail two\ntail three\n");
    fixture.write("rows.txt", &changed);

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();

    let diff = agent.ok(
        "diff-1",
        "diff",
        json!({
            "repo": repo,
            "path": "rows.txt",
            "view": "unstaged",
            "offset": 0,
            "limit": 500,
            "stateToken": token,
        }),
    );
    let lines = diff["diff"]["lines"].as_array().unwrap();
    let adds: Vec<&Value> = lines.iter().filter(|line| line["kind"] == json!("add")).collect();
    assert_eq!(adds.len(), 3, "夹具应产生三行新增：{diff}");
    // 取中间那一行：两侧的兄弟行必须留在工作树，否则就不是按行写入。
    let picked = adds[1].clone();
    assert!(
        picked["text"].as_str().unwrap().contains("tail two"),
        "选中的应是中间那一行：{picked}"
    );
    let selection = json!({
        "hunkIndex": picked["hunkIndex"],
        "kind": picked["kind"],
        "oldNo": picked["oldNo"],
        "newNo": picked["newNo"],
    });
    let snapshot = diff["diff"]["snapshot"].as_str().unwrap().to_string();

    let staged = agent.ok(
        "patch-1",
        "patch",
        json!({
            "repo": repo,
            "operationId": "op-patch-line-0001",
            "stateToken": token,
            "path": "rows.txt",
            "staged": false,
            "snapshot": snapshot,
            "lines": [selection],
        }),
    );
    assert_eq!(staged["receipt"]["state"], json!("completed"));

    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached"]);
    assert!(cached.contains("+tail two"), "选中的行应已进入索引：{cached}");
    assert!(
        !cached.contains("+tail one"),
        "未选中的兄弟行不应进入索引：{cached}"
    );
    assert!(
        !cached.contains("+tail three"),
        "未选中的兄弟行不应进入索引：{cached}"
    );

    let worktree_diff = git(&fixture.repo, &fixture.config, &["diff"]);
    assert!(
        worktree_diff.contains("+tail one"),
        "未选中的行应留在工作树：{worktree_diff}"
    );
    assert!(
        worktree_diff.contains("+tail three"),
        "未选中的行应留在工作树：{worktree_diff}"
    );
    assert!(
        !worktree_diff.contains("+tail two"),
        "已暂存的行不该再出现在工作树差异里：{worktree_diff}"
    );
    let worktree = std::fs::read_to_string(fixture.repo.join("rows.txt")).unwrap();
    assert_eq!(worktree, changed, "按行暂存不应改动工作树内容");

    let unstaged = agent.ok(
        "unstage-1",
        "unstage",
        json!({
            "repo": repo,
            "operationId": "op-patch-line-unstage-0001",
            "stateToken": staged["stateToken"],
            "paths": ["rows.txt"],
        }),
    );
    assert_eq!(unstaged["receipt"]["state"], json!("completed"));
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]);
    assert!(cached.trim().is_empty(), "取消暂存后索引应为空：{cached}");
    let worktree = std::fs::read_to_string(fixture.repo.join("rows.txt")).unwrap();
    assert_eq!(worktree, changed, "取消暂存只复原索引，不碰工作树");
}

/// 崩溃窗口：进程在 registered 之后、completed 之前退出。重连后同一个操作只能查询，
/// 不能重放执行；换了请求摘要则按冲突拒绝（docs/integrations/remote-agent-v2.md 的写入顺序）。
#[test]
fn a_registered_receipt_left_by_a_crash_is_never_replayed() {
    let fixture = Fixture::new("crash");
    fixture.init();
    fixture.write("note.txt", "one\n");
    fixture.commit_all("init");
    fixture.write("note.txt", "one\ntwo\n");

    let repo = fixture.repo_str();
    let request = |token: &str| {
        json!({
            "repo": repo,
            "operationId": "op-crash-0001",
            "stateToken": token,
            "paths": ["note.txt"],
        })
    };

    // 先做一次真实写入，拿到本次请求的规范摘要：同一个操作 ID 只匹配同一份摘要。
    let (token, completed_receipt) = {
        let mut agent = fixture.agent();
        let opened = open(&mut agent, &fixture.repo_str());
        let token = opened["stateToken"].as_str().unwrap().to_string();
        let staged = agent.ok("stage-1", "stage", request(&token));
        assert_eq!(staged["receipt"]["state"], json!("completed"));
        (token, staged["receipt"].clone())
    };
    let digest = completed_receipt["requestDigest"]
        .as_str()
        .expect("回执应带请求摘要")
        .to_string();

    // 索引复原、工作树不动：模拟那次写入没有真正落地。
    git(&fixture.repo, &fixture.config, &["reset", "-q", "HEAD", "--", "note.txt"]);

    // agent 启动前，把回执改回 registered，也就是崩溃后留在盘上的现场。
    let common = git(&fixture.repo, &fixture.config, &["rev-parse", "--git-common-dir"]);
    let receipts = fixture
        .repo
        .join(common.trim())
        .join("twiglane-agent-v2")
        .join("receipts");
    std::fs::create_dir_all(&receipts).unwrap();
    let pending = json!({
        "operationId": "op-crash-0001",
        "repo": repo,
        "op": "stage",
        "requestDigest": digest,
        "state": "registered",
        "generation": completed_receipt["generation"],
        "atMs": completed_receipt["atMs"],
    });
    std::fs::write(receipts.join("op-crash-0001.json"), pending.to_string()).unwrap();

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());

    // 客户端拿原来的请求原样重发：摘要相同，结果待确认，绝不再次执行。
    let code = agent.error_code("stage-2", "stage", request(&token));
    assert_eq!(code, "operation_pending", "待确认的操作不能被重发");
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]);
    assert!(cached.trim().is_empty(), "索引不能被改动：{cached}");
    let worktree = std::fs::read_to_string(fixture.repo.join("note.txt")).unwrap();
    assert_eq!(worktree, "one\ntwo\n", "工作树不能被改动");

    // 同一个操作 ID 换一份请求：按冲突拒绝，而不是拿旧回执重放。
    let conflict = agent.error_code(
        "stage-3",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-crash-0001",
            "stateToken": opened["stateToken"],
            "paths": ["note.txt", "rows.txt"],
        }),
    );
    assert_eq!(conflict, "operation_conflict");
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]);
    assert!(cached.trim().is_empty(), "冲突拒绝也不能写索引：{cached}");

    // 待确认的回执原样留着，只能靠 receipt 查询核对；查询不会替它补一个结果。
    let receipt = agent.ok(
        "receipt-1",
        "receipt",
        json!({ "repo": repo, "operationId": "op-crash-0001" }),
    );
    assert_eq!(
        receipt["receipt"]["state"],
        json!("registered"),
        "崩溃留下的回执必须停在 registered：{receipt}"
    );
    // 只有完全没有记录的 operation ID 才是 unknown（server.rs 的 receipt 分支）；
    // 把崩溃窗口里的操作当成 unknown 就给了重发的理由，所以两者必须分开。
    let unknown = agent.ok(
        "receipt-2",
        "receipt",
        json!({ "repo": repo, "operationId": "op-crash-0002" }),
    );
    assert_eq!(unknown["state"], json!("unknown"));
    assert_eq!(unknown["reason"], json!("not_recorded"));
}

#[test]
fn a_second_process_holding_the_repo_lock_blocks_writes() {
    let fixture = Fixture::new("lock");
    fixture.init();
    fixture.write("note.txt", "one\n");
    fixture.commit_all("init");
    fixture.write("note.txt", "one\ntwo\n");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();

    // 另一个进程（这里直接放一个新鲜锁文件）正在写同一个 common Git dir。
    let lock = fixture.repo.join(".git").join("twiglane-agent-v2.lock");
    std::fs::write(&lock, b"999999\t0\n").unwrap();
    let code = agent.error_code(
        "stage-1",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-locked-0001",
            "stateToken": token,
            "paths": ["note.txt"],
        }),
    );
    assert_eq!(code, "write_locked");
    assert!(lock.exists(), "别人的锁不能被我们删掉");
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]);
    assert!(cached.trim().is_empty());

    std::fs::remove_file(&lock).unwrap();
    let staged = agent.ok(
        "stage-2",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-locked-0002",
            "stateToken": token,
            "paths": ["note.txt"],
        }),
    );
    assert_eq!(staged["receipt"]["state"], json!("completed"));
}

#[test]
fn agent_state_stays_apart_from_v1_install_and_desktop_settings() {
    let fixture = Fixture::new("isolation");
    fixture.init();
    fixture.write("note.txt", "one\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    agent.ok(
        "stage-1",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-isolation-0001",
            "stateToken": opened["stateToken"],
            "paths": ["note.txt"],
        }),
    );

    // v2 自己的设置目录：<XDG_STATE_HOME>/twiglane/agent/v2。
    let v2 = fixture.state.join("twiglane").join("agent").join("v2");
    assert!(v2.join("settings.json").is_file(), "agent 应只写自己的设置文件");
    // 不创建、也不读取 v1 的安装或记录目录。
    assert!(!fixture.state.join("twiglane").join("agent").join("v1").exists());
    // 回执跟随仓库身份，位于 common Git dir 内，而不是用户家目录。
    assert!(fixture
        .repo
        .join(".git")
        .join("twiglane-agent-v2")
        .join("receipts")
        .join("op-isolation-0001.json")
        .is_file());
}

#[test]
fn two_requests_in_flight_are_answered_by_id() {
    let fixture = Fixture::new("multiplex");
    fixture.init();
    fixture.write("a.txt", "a1\n");
    fixture.write("b.txt", "b1\n");
    fixture.commit_all("init");
    fixture.write("a.txt", "a1\na2\n");
    fixture.write("b.txt", "b1\nb2\n");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();

    // 两条差异请求同时发出：不等待第一条就写第二条，验证多路响应按 id 匹配。
    let requests = [
        ("multi-a", "a.txt"),
        ("multi-b", "b.txt"),
    ];
    for (id, path) in requests {
        let frame = json!({
            "v": 2,
            "id": id,
            "op": "diff",
            "repo": repo,
            "path": path,
            "view": "unstaged",
            "offset": 0,
            "limit": 50,
            "stateToken": token,
        });
        agent.stdin.write_all(frame.to_string().as_bytes()).unwrap();
        agent.stdin.write_all(b"\n").unwrap();
    }
    agent.stdin.flush().unwrap();

    // 两条请求同时在途时响应必须按 id 各自归还。协议文档写明「新的选择可抢占旧读取」，
    // 所以较早的那条允许以 superseded 结束；这不动摇多路复用，也不允许别的失败原因。
    let mut succeeded: Vec<(String, String)> = Vec::new();
    let mut superseded = 0;
    for _ in 0..2 {
        let value = agent.next_line();
        let id = value["id"].as_str().unwrap().to_string();
        assert!(
            id == "multi-a" || id == "multi-b",
            "响应 id 必须匹配在途请求：{value}"
        );
        if value["ok"] == json!(true) {
            succeeded.push((id, value["result"]["path"].as_str().unwrap().to_string()));
        } else {
            assert_eq!(
                value["error"]["code"], "superseded",
                "并发读取只允许被新选择抢占：{value}"
            );
            superseded += 1;
        }
    }
    assert!(!succeeded.is_empty(), "最新的一次读取必须完成");
    for (id, path) in &succeeded {
        let expected = if id == "multi-a" { "a.txt" } else { "b.txt" };
        assert_eq!(path, expected, "响应 id 与结果文件必须对应");
    }
    assert_eq!(succeeded.len() + superseded, 2);

    // 抢占只作用于并发中的旧读取：随后顺序请求同一个文件必须正常返回。
    let again = agent.ok(
        "after",
        "diff",
        json!({
            "repo": repo,
            "path": "a.txt",
            "view": "unstaged",
            "offset": 0,
            "limit": 50,
        }),
    );
    assert_eq!(again["diff"]["path"], "a.txt");
    let _ = fixture.root.path();
}

// ===== T2：历史与搜索、分支标签、同步、stash、合并与修订撤销、worktree =====

/// 写入结果里的令牌是下一次写入的预期状态；每个用例都必须沿用它，不能复用旧值。
fn token_of(result: &Value) -> String {
    result["stateToken"]
        .as_str()
        .expect("写入结果必须带 stateToken")
        .to_string()
}

fn base_of(fixture: &Fixture) -> PathBuf {
    // Git parses worktree and remote arguments as paths or URLs. Avoid the
    // Win32 verbatim prefix, which Git for Windows reads as a URL authority.
    dunce::canonicalize(fixture.root.path()).unwrap()
}

#[test]
fn a_bound_task_keeps_history_and_files_available_and_pages_the_net_diff() {
    let fixture = Fixture::new("baseline");
    fixture.init();
    fixture.write("note.txt", "base\n");
    fixture.commit_all("first commit");
    let baseline = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let baseline = baseline.trim();
    fixture.write("note.txt", "base\ncommitted\n");
    fixture.commit_all("second commit");
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let head = head.trim();
    fixture.write("note.txt", "base\ncommitted\nstaged\n");
    git(&fixture.repo, &fixture.config, &["add", "note.txt"]);
    fixture.write("note.txt", "base\ncommitted\nstaged\nworking\n");
    fixture.write("new.txt", "untracked\n");

    let mut agent = fixture.agent();
    let normal = open(&mut agent, &fixture.repo_str());
    let repo = &normal["repo"];
    assert_eq!(normal["baseline"], Value::Null);
    assert_eq!(normal["reviewFiles"], Value::Null);
    assert_eq!(
        agent.error_code("task-none", "taskReview", json!({ "repo": repo })),
        "invalid_baseline",
    );
    let opened = agent.ok(
        "open-baseline",
        "open",
        json!({
            "path": fixture.repo_str(), "baseline": baseline,
            "worktreeIdentity": normal["worktreeIdentity"],
        }),
    );
    assert_eq!(opened["baseline"], json!(baseline));
    assert_eq!(opened["worktreeIdentity"], normal["worktreeIdentity"]);
    assert_eq!(opened["reviewFiles"], json!(["new.txt", "note.txt"]));
    assert_eq!(opened["reviewFilesTruncated"], json!(false));

    let history = agent.ok("task-history", "history", json!({ "repo": repo }));
    let commits = history["page"]["commits"].as_array().unwrap();
    assert_eq!(commits.len(), 2);
    assert_eq!(commits[0]["oid"], json!(head));
    assert_eq!(commits[1]["oid"], json!(baseline));
    let detail = agent.ok(
        "task-detail",
        "commitDetail",
        json!({ "repo": repo, "oid": baseline }),
    );
    assert_eq!(detail["commit"]["commit"]["summary"], json!("first commit"));
    let content = agent.ok(
        "task-file",
        "fileContent",
        json!({ "repo": repo, "relative": "note.txt" }),
    );
    assert_eq!(
        content["content"]["lines"],
        json!(["base", "committed", "staged", "working"])
    );

    let review = agent.ok("task-snapshot", "taskReview", json!({ "repo": repo }));
    assert_eq!(review["review"]["baselineOid"], json!(baseline));
    assert_eq!(review["review"]["headOid"], json!(head));
    assert_eq!(review["review"]["commitCount"], json!(1));
    assert_eq!(review["review"]["untrackedFiles"], json!(1));
    assert_eq!(review["review"]["commits"].as_array().unwrap().len(), 1);
    let summary = agent.ok("task-summary", "taskReview", json!({
        "repo": repo, "includeCommits": false,
    }));
    assert_eq!(summary["review"]["commitCount"], json!(1));
    assert_eq!(summary["review"]["commits"], json!([]));
    assert_eq!(summary["review"]["files"], review["review"]["files"]);
    let first_token = agent.ok("task-token", "taskReviewToken", json!({
        "repo": repo, "baseline": baseline, "head": head, "path": "note.txt",
    }))["token"]["token"].clone();
    assert!(first_token.is_string());
    assert_eq!(
        agent.error_code("task-wrong-head", "diff", json!({
            "repo": repo, "view": "task", "baseline": baseline, "head": baseline, "path": "note.txt",
        })),
        "cursor_expired",
    );
    let mut pages = Vec::new();
    let mut cursor = Value::Null;
    let mut offset = 0;
    let mut first_cursor = Value::Null;
    loop {
        let mut request = json!({ "repo": repo, "view": "task", "path": "note.txt", "originalKnown": true, "offset": offset, "limit": 2 });
        if !cursor.is_null() {
            request["cursor"] = cursor;
        }
        let page = agent.ok(&format!("task-page-{offset}"), "diff", request);
        assert_eq!(page["view"], json!("task"));
        assert_eq!(page["diff"]["offset"], json!(offset));
        assert!(page["diff"]["hunks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|hunk| hunk["stageable"] == json!(false)));
        let lines = page["diff"]["lines"].as_array().unwrap();
        pages.extend(lines.iter().cloned());
        cursor = page["nextCursor"].clone();
        if offset == 0 {
            first_cursor = cursor.clone();
            assert!(first_cursor.is_string());
        }
        if cursor.is_null() {
            assert_eq!(
                pages.len() as u64,
                page["diff"]["totalLines"].as_u64().unwrap()
            );
            break;
        }
        assert!(!lines.is_empty());
        offset += lines.len();
    }
    let added: Vec<_> = pages
        .iter()
        .filter(|line| line["kind"] == json!("add"))
        .map(|line| line["text"].as_str().unwrap().trim_start_matches('+'))
        .collect();
    assert_eq!(added, ["committed", "staged", "working"]);

    assert_eq!(
        agent.error_code("task-wrong-view", "diff", json!({
            "repo": repo, "view": "unstaged", "path": "note.txt", "offset": 2, "limit": 2, "cursor": first_cursor,
        })),
        "cursor_expired",
    );
    fixture.write(
        "note.txt",
        "base\ncommitted\nstaged\nchanged after first page\n",
    );
    assert_eq!(
        agent.error_code("task-stale-page", "diff", json!({
            "repo": repo, "view": "task", "path": "note.txt", "offset": 2, "limit": 2, "cursor": first_cursor,
        })),
        "cursor_expired",
    );
    let refreshed = agent.ok("task-status", "status", json!({ "repo": repo }));
    assert_eq!(refreshed["baseline"], json!(baseline));
    assert_eq!(refreshed["reviewFiles"], opened["reviewFiles"]);
    let changed = agent.ok("task-token-updated", "taskReviewToken", json!({
        "repo": repo, "baseline": baseline, "head": head, "path": "note.txt",
    }));
    assert!(changed["token"]["token"].is_string());
    assert_ne!(changed["token"]["token"], first_token);
}

#[test]
fn review_binding_rejects_bad_baselines_and_a_different_worktree() {
    let fixture = Fixture::new("baseline-binding");
    fixture.init();
    fixture.write("note.txt", "base\n");
    fixture.commit_all("first commit");
    let path = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &path);
    let identity = &opened["worktreeIdentity"];
    assert_eq!(identity.as_str().unwrap().len(), 64);
    let reported = agent.ok(
        "identity",
        "reviewIdentity",
        json!({ "repo": opened["repo"] }),
    );
    assert_eq!(reported["worktreeIdentity"], *identity);
    assert_eq!(reported["worktreePath"], opened["worktreePath"]);

    for (id, baseline, expected) in [
        ("invalid", json!("HEAD"), "invalid_baseline"),
        ("bad-shape", json!(1), "invalid_baseline"),
        ("missing", json!("0".repeat(40)), "task_baseline_missing"),
    ] {
        assert_eq!(
            agent.error_code(id, "open", json!({ "path": path, "baseline": baseline })),
            expected
        );
    }
    let tree = git(
        &fixture.repo,
        &fixture.config,
        &["rev-parse", "HEAD^{tree}"],
    );
    let unrelated = git(
        &fixture.repo,
        &fixture.config,
        &["commit-tree", tree.trim(), "-m", "unrelated"],
    );
    assert_eq!(
        agent.error_code(
            "unrelated",
            "open",
            json!({ "path": path, "baseline": unrelated.trim() })
        ),
        "task_baseline_not_ancestor",
    );
    let baseline = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    agent.ok(
        "bind-before-switch",
        "open",
        json!({ "path": path, "baseline": baseline.trim() }),
    );
    git(
        &fixture.repo,
        &fixture.config,
        &["update-ref", "refs/heads/unrelated", unrelated.trim()],
    );
    git(&fixture.repo, &fixture.config, &["switch", "unrelated"]);
    let switched = agent.ok("switched", "status", json!({ "repo": opened["repo"] }));
    assert_eq!(
        switched["snapshot"]["branch"]["headOid"],
        json!(unrelated.trim())
    );
    assert_eq!(switched["reviewFiles"], Value::Null);
    assert_eq!(
        switched["reviewError"]["code"],
        json!("task_baseline_not_ancestor")
    );
    let history = agent.ok(
        "switched-history",
        "history",
        json!({ "repo": opened["repo"] }),
    );
    assert_eq!(
        history["page"]["commits"][0]["oid"],
        json!(unrelated.trim())
    );

    let linked = fixture.repo.parent().unwrap().join("联动 worktree 🐚");
    git(
        &fixture.repo,
        &fixture.config,
        &["worktree", "add", "--detach", linked.to_str().unwrap()],
    );
    assert_eq!(
        agent.error_code(
            "different-tree",
            "open",
            json!({ "path": linked, "worktreeIdentity": identity })
        ),
        "target_changed",
    );
    let linked_open = agent.ok("linked-open", "open", json!({ "path": linked }));
    assert_ne!(linked_open["worktreeIdentity"], *identity);
    assert!(linked_open["worktreePath"]
        .as_str()
        .unwrap()
        .ends_with("/联动 worktree 🐚"));
    let mut restarted = fixture.agent();
    let reopened = restarted.ok(
        "reopened",
        "open",
        json!({
            "path": linked, "worktreeIdentity": linked_open["worktreeIdentity"],
        }),
    );
    assert_eq!(
        reopened["worktreeIdentity"],
        linked_open["worktreeIdentity"]
    );
}

#[test]
#[cfg(unix)]
fn requests_reject_replacing_an_open_worktree_at_the_same_path() {
    for with_baseline in [false, true] {
        let fixture = Fixture::new("original-identity");
        fixture.init();
        fixture.write("note.txt", "original working tree\n");
        fixture.commit_all("original history");
        let replacement = Fixture::new("replacement-identity");
        replacement.init();
        replacement.write("note.txt", "replacement working tree\n");
        replacement.commit_all("replacement history");

        let mut agent = fixture.agent();
        let opened = open(&mut agent, &fixture.repo_str());
        let repo = &opened["repo"];
        if with_baseline {
            let head = &opened["snapshot"]["branch"]["headOid"];
            agent.ok(
                "bound-open",
                "open",
                json!({ "path": fixture.repo_str(), "baseline": head,
                    "worktreeIdentity": opened["worktreeIdentity"] }),
            );
        }
        std::fs::rename(&fixture.repo, fixture.repo.with_file_name("moved")).unwrap();
        std::fs::rename(&replacement.repo, &fixture.repo).unwrap();

        for (op, request) in [
            ("status", json!({ "repo": repo })),
            ("history", json!({ "repo": repo })),
            ("fileContent", json!({ "repo": repo, "relative": "note.txt" })),
            ("receipt", json!({ "repo": repo, "operationId": "old-action" })),
        ] {
            assert_eq!(agent.error_code("replacement", op, request), "target_changed");
        }
        let cancelled = agent.ok("cancel-after-move", "cancel", json!({ "targetId": "old-request" }));
        assert_eq!(cancelled["cancelled"], json!(false));
        let closed = agent.ok(
            "close-after-move",
            "terminalClose",
            json!({ "repo": repo, "sessionId": "already-closed" }),
        );
        assert_eq!(closed["closed"], json!(true));

        agent.ok("direct-reopen", "open", json!({ "path": fixture.repo_str() }));
        let current = agent.ok("current-file", "fileContent", json!({ "repo": repo, "relative": "note.txt" }));
        assert_eq!(current["content"]["lines"], json!(["replacement working tree"]));
    }
}

#[test]
fn requests_verify_git_identity_when_the_worktree_root_stays_in_place() {
    let fixture = Fixture::new("original-gitdir");
    fixture.init();
    fixture.write("note.txt", "original\n");
    fixture.commit_all("original");
    let replacement = Fixture::new("replacement-gitdir");
    replacement.init();
    replacement.write("note.txt", "replacement\n");
    replacement.commit_all("replacement");

    let linked = fixture.repo.with_file_name("linked");
    let linked_path = linked.to_str().unwrap();
    git(
        &fixture.repo,
        &fixture.config,
        &["worktree", "add", "--detach", linked_path],
    );
    let mut agent = fixture.agent();
    let opened = open(&mut agent, linked_path);
    let repo = &opened["repo"];
    std::fs::write(
        linked.join(".git"),
        format!("gitdir: {}\n", replacement.repo.join(".git").display()),
    )
    .unwrap();

    assert_eq!(
        agent.error_code("redirected-history", "history", json!({ "repo": repo })),
        "target_changed",
    );
    assert_eq!(
        agent.error_code("redirected-content", "fileContent", json!({ "repo": repo, "relative": "note.txt" })),
        "target_changed",
    );
}

#[test]
fn requests_reject_retargeting_the_common_git_directory() {
    let fixture = Fixture::new("original-common-dir");
    fixture.init();
    fixture.write("note.txt", "same content\n");
    fixture.commit_all("same commit");

    let replacement = Fixture::new("replacement-common-dir");
    git(
        &replacement.repo,
        &replacement.config,
        &["clone", "--no-hardlinks", &fixture.repo_str(), "."],
    );
    git(
        &replacement.repo,
        &replacement.config,
        &["branch", "replacement-only"],
    );
    let linked = fixture.repo.with_file_name("linked");
    let linked_path = linked.to_str().unwrap();
    git(
        &fixture.repo,
        &fixture.config,
        &["worktree", "add", "--detach", linked_path],
    );
    let mut agent = fixture.agent();
    let opened = open(&mut agent, linked_path);
    let linked_git_dir = git(&linked, &fixture.config, &["rev-parse", "--absolute-git-dir"]);
    let commondir = Path::new(linked_git_dir.trim_end_matches(['\r', '\n'])).join("commondir");
    let replacement_git_dir = replacement.repo.join(".git");
    std::fs::write(
        commondir,
        format!("{}\n", replacement_git_dir.display()),
    )
    .unwrap();

    let current_refs = git(
        &linked,
        &fixture.config,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    );
    assert!(current_refs.lines().any(|name| name == "replacement-only"));
    assert_eq!(
        agent.error_code("retargeted-read", "branchList", json!({ "repo": opened["repo"] })),
        "target_changed",
    );
    assert_eq!(
        agent.error_code(
            "retargeted-write",
            "branchCreate",
            json!({
                "repo": opened["repo"],
                "operationId": "op-retargeted-write",
                "stateToken": opened["stateToken"],
                "name": "must-not-create",
                "start": "main",
            }),
        ),
        "target_changed",
    );
    for repo in [&fixture.repo, &replacement.repo] {
        assert!(
            git(repo, &fixture.config, &["branch", "--list", "must-not-create"]).is_empty()
        );
    }
}

#[test]
#[cfg(unix)]
fn opens_a_worktree_whose_common_git_directory_ends_in_a_space() {
    let fixture = Fixture::new("common-dir-space");
    let metadata = fixture.repo.with_file_name("git metadata ");
    git(
        &fixture.repo,
        &fixture.config,
        &["init", "-b", "main", "--separate-git-dir", metadata.to_str().unwrap()],
    );
    fixture.write("note.txt", "visible content\n");
    fixture.commit_all("separate git directory");
    let reported = git(&fixture.repo, &fixture.config, &["rev-parse", "--git-common-dir"]);
    assert!(reported.ends_with("git metadata \n"));

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let history = agent.ok("space-history", "history", json!({ "repo": opened["repo"] }));
    assert_eq!(history["page"]["commits"][0]["summary"], json!("separate git directory"));
    let content = agent.ok(
        "space-file",
        "fileContent",
        json!({ "repo": opened["repo"], "relative": "note.txt" }),
    );
    assert_eq!(content["content"]["lines"], json!(["visible content"]));
}

#[test]
#[cfg(unix)]
fn task_diff_cursors_round_trip_with_a_long_path() {
    let fixture = Fixture::new("long-diff-path");
    fixture.init();
    // macOS 上还要为临时目录前缀留出空间，测试路径仍须长过游标的字节上限。
    let depth = if cfg!(target_os = "macos") { 4 } else { 14 };
    let directory = vec!["a".repeat(218); depth].join("/");
    let path = format!("{directory}/note.txt");
    assert!(path.len() > 256);
    fixture.write(&path, "old\n");
    fixture.commit_all("base");
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    fixture.write(&path, "one\ntwo\nthree\n");

    let mut agent = fixture.agent();
    let opened = agent.ok(
        "long-open",
        "open",
        json!({ "path": fixture.repo_str(), "baseline": head.trim() }),
    );
    let mut request = json!({ "repo": opened["repo"], "path": path, "view": "task", "limit": 1 });
    let first = agent.ok("long-first", "diff", request.clone());
    let cursor = first["nextCursor"].as_str().expect("next page cursor");
    assert!(cursor.len() <= 256);
    request["offset"] = json!(1);
    request["cursor"] = json!(cursor);
    let second = agent.ok("long-next", "diff", request.clone());
    assert_eq!(second["diff"]["offset"], json!(1));
    assert_eq!(second["diff"]["lines"].as_array().unwrap().len(), 1);
    request["context"] = json!(0);
    assert_eq!(agent.error_code("changed-query", "diff", request.clone()), "cursor_expired");
    request["cursor"] = json!("x".repeat(257));
    assert_eq!(agent.error_code("oversized-cursor", "diff", request), "cursor_expired");
}

#[test]
fn history_search_file_history_and_commit_diff_page_the_selected_range() {
    let fixture = Fixture::new("history");
    fixture.init();
    fixture.write("note.txt", "one\n");
    fixture.commit_all("alpha one");
    fixture.write("note.txt", "one\ntwo\n");
    fixture.commit_all("beta two");
    fixture.write("note.txt", "one\ntwo\nthree\n");
    fixture.commit_all("gamma three");
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let page = agent.ok("history-1", "history", json!({ "repo": repo }))["page"].clone();
    assert_eq!(page["state"], json!("ok"));
    assert_eq!(page["offset"], json!(0));
    assert_eq!(page["scope"], json!("current"));
    assert_eq!(page["commits"].as_array().unwrap().len(), 3);
    assert_eq!(page["commits"][0]["summary"], json!("gamma three"));
    assert_eq!(page["hasMore"], json!(false));
    assert!(page["pageSize"].as_u64().unwrap() >= 3);
    assert_eq!(page["head"], opened["snapshot"]["branch"]["name"]);

    let search = agent.ok(
        "history-2",
        "history",
        json!({ "repo": repo, "query": "beta" }),
    )["page"]
        .clone();
    assert_eq!(search["commits"].as_array().unwrap().len(), 1);
    assert_eq!(search["commits"][0]["summary"], json!("beta two"));

    let missing = agent.ok(
        "history-3",
        "history",
        json!({ "repo": repo, "query": "no-such-commit" }),
    )["page"]
        .clone();
    assert_eq!(missing["state"], json!("no_match"));

    let oldest = page["commits"][2]["oid"].as_str().unwrap().to_string();
    let newest = page["commits"][0]["oid"].as_str().unwrap().to_string();
    let file_page = agent.ok(
        "file-history-1",
        "fileHistory",
        json!({ "repo": repo, "path": "note.txt" }),
    )["page"]
        .clone();
    assert_eq!(file_page["path"], json!("note.txt"));
    assert_eq!(file_page["state"], json!("ok"));
    assert_eq!(file_page["commits"].as_array().unwrap().len(), 3);

    let detail = agent.ok(
        "detail-1",
        "commitDetail",
        json!({ "repo": repo, "oid": oldest }),
    )["commit"]
        .clone();
    assert_eq!(detail["commit"]["summary"], json!("alpha one"));
    assert!(detail["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["path"] == json!("note.txt")));

    // 提交里的文件差异按页读取：limit=1 只回一行，同时报出总行数。
    let diff = agent.ok(
        "commit-diff-1",
        "commitDiff",
        json!({ "repo": repo, "oid": newest, "path": "note.txt", "limit": 1 }),
    )["diff"]
        .clone();
    assert_eq!(diff["lines"].as_array().unwrap().len(), 1);
    assert!(diff["totalLines"].as_u64().unwrap() > 1);

    let compare = agent.ok(
        "compare-1",
        "compare",
        json!({ "repo": repo, "base": oldest, "head": newest }),
    )["compare"]
        .clone();
    assert_eq!(compare["head"], json!(newest));
    assert!(compare["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["path"] == json!("note.txt")));
}

#[test]
fn branch_and_tag_writes_return_the_shared_state_and_replay_receipts() {
    let fixture = Fixture::new("branches");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let created = agent.ok(
        "branch-create",
        "branchCreate",
        json!({
            "repo": repo,
            "operationId": "op-branch-create-1",
            "stateToken": opened["stateToken"],
            "name": "feature",
            "start": "main",
        }),
    );
    assert_eq!(created["receipt"]["state"], json!("completed"));
    assert_eq!(created["receipt"]["op"], json!("branchCreate"));
    assert!(created["branches"]["branches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|branch| branch["name"] == json!("feature")));

    // 同一个操作 ID + 同一个请求摘要：直接重放完成结果，不新建第二次。
    let replay = agent.ok(
        "branch-create-replay",
        "branchCreate",
        json!({
            "repo": repo,
            "operationId": "op-branch-create-1",
            "stateToken": opened["stateToken"],
            "name": "feature",
            "start": "main",
        }),
    );
    assert_eq!(replay["replayed"], json!(true));

    let token = token_of(&created);
    let switched = agent.ok(
        "branch-switch",
        "branchSwitch",
        json!({
            "repo": repo,
            "operationId": "op-branch-switch-1",
            "stateToken": token,
            "name": "feature",
        }),
    );
    assert_eq!(switched["branches"]["snapshot"]["branch"]["name"], json!("feature"));

    let token = token_of(&switched);
    let renamed = agent.ok(
        "branch-rename",
        "branchRename",
        json!({
            "repo": repo,
            "operationId": "op-branch-rename-1",
            "stateToken": token,
            "old": "feature",
            "new": "feature-2",
        }),
    );
    assert!(renamed["branches"]["branches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|branch| branch["name"] == json!("feature-2")));

    let token = token_of(&renamed);
    let back = agent.ok(
        "branch-switch-back",
        "branchSwitch",
        json!({
            "repo": repo,
            "operationId": "op-branch-switch-2",
            "stateToken": token,
            "name": "main",
        }),
    );

    let token = token_of(&back);
    let deleted = agent.ok(
        "branch-delete",
        "branchDelete",
        json!({
            "repo": repo,
            "operationId": "op-branch-delete-1",
            "stateToken": token,
            "name": "feature-2",
        }),
    );
    assert_eq!(deleted["receipt"]["state"], json!("completed"));
    assert!(!deleted["branches"]["branches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|branch| branch["name"] == json!("feature-2")));

    let token = token_of(&deleted);
    let tagged = agent.ok(
        "tag-create",
        "tagCreate",
        json!({
            "repo": repo,
            "operationId": "op-tag-create-1",
            "stateToken": token,
            "name": "v1",
            "target": "HEAD",
            "message": "first release",
        }),
    );
    assert!(tagged["tags"]["tags"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tag| tag["name"] == json!("v1")));

    let token = token_of(&tagged);
    let untagged = agent.ok(
        "tag-delete",
        "tagDelete",
        json!({
            "repo": repo,
            "operationId": "op-tag-delete-1",
            "stateToken": token,
            "name": "v1",
            "confirm": true,
        }),
    );
    assert!(untagged["tags"]["tags"].as_array().unwrap().is_empty());

    // 每个写入都留下可查询的回执，并按 operationId 回答。
    let receipt = agent.ok(
        "receipt-tag",
        "receipt",
        json!({ "repo": repo, "operationId": "op-tag-delete-1" }),
    );
    assert_eq!(receipt["receipt"]["state"], json!("completed"));
    assert_eq!(receipt["operationId"], json!("op-tag-delete-1"));
}

#[test]
fn batch_sync_preview_and_apply_use_receipts_and_only_fast_forward() {
    let fixture = Fixture::new("batch-sync");
    fixture.init();
    fixture.write("before", "a");
    fixture.commit_all("base");
    let repo = fixture.repo_str();
    let base = base_of(&fixture);
    let upstream = base.join("other");
    git(&base, &fixture.config, &["clone", &repo, "other"]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", upstream.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["fetch", "origin"]);
    git(&fixture.repo, &fixture.config, &["branch", "--set-upstream-to=origin/main"]);
    std::fs::write(upstream.join("incoming"), "next").unwrap();
    git(&upstream, &fixture.config, &["add", "."]);
    git(&upstream, &fixture.config, &["commit", "-m", "incoming"]);
    let mut agent = fixture.agent();
    let mut state = open(&mut agent, &repo);
    for (index, fetch) in [true, false].into_iter().enumerate() {
        let plan = agent.ok(&format!("plan-{index}"), "batchSyncPreview", json!({
            "repo": repo, "fetch": fetch
        }))["batchSyncPreview"].clone();
        assert!(plan["token"].is_string(), "{plan}");
        assert!(!fixture.repo.join("incoming").exists());
        if !fetch {
            assert_eq!(plan["files"][0]["path"], "incoming");
        }
        state = agent.ok(&format!("batch-{index}"), "batchSyncApply", json!({
            "repo": repo, "operationId": format!("op-batch-sync-{index}"),
            "stateToken": token_of(&state), "fetch": fetch, "previewToken": plan["token"]
        }));
        assert_eq!(state["receipt"]["state"], "completed");
    }
    assert_eq!(std::fs::read_to_string(fixture.repo.join("incoming")).unwrap(), "next");
}

#[test]
fn fetch_push_and_pull_run_real_git_on_the_remote_side() {
    let fixture = Fixture::new("sync");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    let bare = base.join("remote.git");
    git(&base, &fixture.config, &["init", "--bare", "remote.git"]);
    let bare_str = bare.to_string_lossy().into_owned();
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", &bare_str]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);

    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let remote_state = agent.ok(
        "remote-state",
        "remoteState",
        json!({ "repo": repo }),
    )["remote"]
        .clone();
    assert!(remote_state["remotes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|remote| remote["name"] == json!("origin")));

    // 提交由别人造成：先按 status 重新取令牌，再推送。远端 HEAD 必须真的前进。
    fixture.write("pushed.txt", "pushed\n");
    fixture.commit_all("pushed from agent");
    let state = agent.ok("status-1", "status", json!({ "repo": repo }));
    let token = state["stateToken"].as_str().unwrap().to_string();
    let pushed = agent.ok(
        "push",
        "push",
        json!({ "repo": repo, "operationId": "op-push-0001", "stateToken": token }),
    );
    assert_eq!(pushed["receipt"]["state"], json!("completed"));
    let local_head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let remote_head = git(
        &base,
        &fixture.config,
        &["--git-dir", "remote.git", "rev-parse", "main"],
    );
    assert_eq!(local_head.trim(), remote_head.trim());

    // 别人往远端推了一个新提交，agent 在自己的工作树里把它拉下来。
    let other = base.join("other");
    git(&base, &fixture.config, &["clone", &bare_str, "other"]);
    std::fs::write(other.join("from-remote.txt"), "remote\n").unwrap();
    git(&other, &fixture.config, &["add", "-A"]);
    git(&other, &fixture.config, &["commit", "-m", "from other"]);
    git(&other, &fixture.config, &["push", "origin", "main"]);

    let token = token_of(&pushed);
    let fetched = agent.ok(
        "fetch",
        "fetch",
        json!({ "repo": repo, "operationId": "op-fetch-0001", "stateToken": token }),
    );
    assert_eq!(fetched["receipt"]["state"], json!("completed"));
    let token = token_of(&fetched);
    let pulled = agent.ok(
        "pull",
        "pull",
        json!({ "repo": repo, "operationId": "op-pull-0001", "stateToken": token }),
    );
    assert_eq!(pulled["receipt"]["state"], json!("completed"));
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("from-remote.txt"))
            .unwrap()
            .trim(),
        "remote"
    );
}

#[test]
fn publish_with_an_empty_remote_uses_the_only_configured_destination() {
    let fixture = Fixture::new("default-publish");
    fixture.init();
    fixture.write("a.txt", "initial\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    git(&base, &fixture.config, &["init", "--bare", "only.git"]);
    let bare = base.join("only.git");
    git(&fixture.repo, &fixture.config, &["remote", "add", "only", bare.to_str().unwrap()]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let result = agent.ok("publish-default", "publishBranch", json!({
        "repo": repo, "operationId": "op-default-publish", "stateToken": state["stateToken"], "remote": "",
    }));
    assert_eq!(result["receipt"]["state"], "completed");
    assert_eq!(result["snapshot"]["branch"]["upstream"], "only/main");
    assert_eq!(
        git(&bare, &fixture.config, &["rev-parse", "refs/heads/main"]),
        git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]),
    );
}

fn diverged_origin(fixture: &Fixture) -> PathBuf {
    fixture.init();
    fixture.write("a.txt", "initial\n");
    fixture.commit_all("base");
    let base = base_of(fixture);
    let origin = base.join("origin.git");
    git(&base, &fixture.config, &["init", "--bare", "origin.git"]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);

    let other = base.join("other");
    git(&base, &fixture.config, &["clone", "-b", "main", origin.to_str().unwrap(), "other"]);
    std::fs::write(other.join("upstream.txt"), "upstream commit\n").unwrap();
    git(&other, &fixture.config, &["add", "upstream.txt"]);
    git(&other, &fixture.config, &["commit", "-m", "upstream commit"]);
    git(&other, &fixture.config, &["push", "origin", "main"]);
    fixture.write("local.txt", "local commit\n");
    fixture.commit_all("local commit");
    origin
}

#[test]
fn force_push_with_lease_refuses_unseen_remote_commits_and_overwrites_after_refresh() {
    let fixture = Fixture::new("force-lease");
    let origin = diverged_origin(&fixture);
    let upstream = git(&origin, &fixture.config, &["rev-parse", "refs/heads/main"]).trim().to_string();
    let local = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    let stale_tracking = git(&fixture.repo, &fixture.config, &["rev-parse", "refs/remotes/origin/main"]).trim().to_string();
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);

    // 本地跟踪记录还没看到别人推的提交：预览以它为期望值，Git 拒绝覆盖。
    let preview = agent.ok("force-preview", "forcePushPreview", json!({ "repo": repo }));
    assert_eq!(preview["preview"]["expectedOid"], json!(stale_tracking));
    assert_eq!(preview["preview"]["headOid"], json!(local));
    assert_eq!(preview["preview"]["pushing"][0]["summary"], json!("local commit"));
    let code = agent.error_code("force-stale", "forcePushWithLease", json!({
        "repo": repo, "operationId": "op-force-stale", "stateToken": state["stateToken"],
        "expectedOid": stale_tracking,
    }));
    assert_eq!(code, "lease_rejected");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/main"]).trim(), upstream, "远程提交保留");
    let failed = agent.ok("force-receipt", "receipt", json!({ "repo": repo, "operationId": "op-force-stale" }));
    assert_eq!(failed["receipt"]["state"], "failed");

    // 获取后重新预览：将被覆盖的是别人的提交，确认后远程指向本地提交。
    let latest = agent.ok("force-status", "status", json!({ "repo": repo }));
    let fetched = agent.ok("force-fetch", "fetch", json!({
        "repo": repo, "operationId": "op-force-fetch", "stateToken": latest["stateToken"],
    }));
    let preview = agent.ok("force-preview-2", "forcePushPreview", json!({ "repo": repo }));
    assert_eq!(preview["preview"]["expectedOid"], json!(upstream));
    assert_eq!(preview["preview"]["overwritten"][0]["summary"], json!("upstream commit"));
    assert_eq!(preview["preview"]["headOid"], json!(local));
    // 预览时的本地 HEAD 不是当前 HEAD（预览后本地提交已变）：以 stale_preview 拒绝，不推送。
    let code = agent.error_code("force-head-moved", "forcePushWithLease", json!({
        "repo": repo, "operationId": "op-force-head", "stateToken": fetched["stateToken"],
        "expectedOid": upstream, "expectedHead": stale_tracking,
    }));
    assert_eq!(code, "stale_preview");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/main"]).trim(), upstream, "远程保持原样");
    let latest = agent.ok("force-status-2", "status", json!({ "repo": repo }));
    let pushed = agent.ok("force-push", "forcePushWithLease", json!({
        "repo": repo, "operationId": "op-force-ok", "stateToken": latest["stateToken"],
        "expectedOid": upstream, "expectedHead": local,
    }));
    assert_eq!(pushed["receipt"]["state"], "completed");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/main"]).trim(), local);
}

#[test]
fn reflog_lists_previews_and_restores_with_reset_keep() {
    let fixture = Fixture::new("reflog");
    fixture.init();
    fixture.write("a.txt", "one\n");
    fixture.commit_all("one");
    fixture.write("a.txt", "one\ntwo\n");
    fixture.commit_all("two");
    let lost = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    git(&fixture.repo, &fixture.config, &["reset", "--hard", "HEAD~1"]);
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);

    let list = agent.ok("reflog-list", "reflogList", json!({ "repo": repo }));
    let entries = list["reflog"]["entries"].as_array().unwrap();
    assert_eq!(entries[0]["action"], json!("reset"));
    assert_eq!(entries[0]["oid"], json!(head));
    assert!(entries.iter().any(|entry| entry["oid"] == json!(lost) && entry["action"] == json!("commit")));
    assert_eq!(list["reflog"]["branch"], json!("main"));

    let preview = agent.ok("reflog-preview", "reflogRestorePreview", json!({ "repo": repo, "target": lost }));
    assert_eq!(preview["preview"]["canRestore"], json!(true));
    assert_eq!(preview["preview"]["recovered"][0]["summary"], json!("two"));
    assert_eq!(preview["preview"]["dropped"].as_array().unwrap().len(), 0);

    // 已跟踪文件有未提交改动：整体拒绝，回执登记失败，文件原样保留。
    fixture.write("a.txt", "local\n");
    let state = agent.ok("reflog-status", "status", json!({ "repo": repo }));
    let code = agent.error_code("reflog-dirty", "reflogRestore", json!({
        "repo": repo, "operationId": "op-reflog-dirty", "stateToken": state["stateToken"],
        "target": lost, "expectedHead": head,
    }));
    assert_eq!(code, "reflog_dirty");
    let failed = agent.ok("reflog-receipt", "receipt", json!({ "repo": repo, "operationId": "op-reflog-dirty" }));
    assert_eq!(failed["receipt"]["state"], "failed");
    assert_eq!(std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(), "local\n");

    git(&fixture.repo, &fixture.config, &["checkout", "--", "a.txt"]);
    let state = agent.ok("reflog-status-2", "status", json!({ "repo": repo }));
    let restored = agent.ok("reflog-restore", "reflogRestore", json!({
        "repo": repo, "operationId": "op-reflog-ok", "stateToken": state["stateToken"],
        "target": lost, "expectedHead": head,
    }));
    assert_eq!(restored["receipt"]["state"], "completed");
    assert_eq!(restored["reflog"]["headOid"], json!(lost));
    assert_eq!(restored["reflog"]["previousHead"], json!(head));
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim(), lost);
    assert_eq!(std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(), "one\ntwo\n");
}

#[test]
fn interactive_rebase_plans_rewrites_and_continues_through_the_agent_editor_helper() {
    let fixture = Fixture::new("interactive-rebase");
    fixture.init();
    fixture.write("base.txt", "base\n");
    fixture.commit_all("base");
    let base = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    fixture.write("a.txt", "one\n");
    fixture.commit_all("c1");
    let c1 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    fixture.write("a.txt", "two\n");
    fixture.commit_all("c2");
    let c2 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    fixture.write("b.txt", "b\n");
    fixture.commit_all("c3");
    let c3 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);

    let plan = agent.ok("irebase-plan", "interactiveRebasePlan", json!({ "repo": repo, "base": base }));
    let commits: Vec<&str> = plan["plan"]["commits"].as_array().unwrap().iter().map(|c| c["oid"].as_str().unwrap()).collect();
    assert_eq!(commits, [c1.as_str(), c2.as_str(), c3.as_str()]);
    assert_eq!(plan["plan"]["published"], json!(false));
    assert_eq!(plan["plan"]["headOid"], json!(c3));

    // 调整顺序 + 改说明 + 丢弃：c2 先于 c1 应用会冲突，继续时仍按计划写入新说明（助手是 agent 自己）。
    let state = agent.ok("irebase-status", "status", json!({ "repo": repo }));
    let started = agent.ok("irebase-start", "interactiveRebaseStart", json!({
        "repo": repo, "operationId": "op-irebase", "stateToken": state["stateToken"],
        "base": base, "expectedHead": c3, "allowPublished": false,
        "steps": [
            { "oid": c3, "action": "pick" },
            { "oid": c2, "action": "reword", "message": "two renamed" },
            { "oid": c1, "action": "drop" },
        ],
    }));
    assert_eq!(started["receipt"]["state"], "completed");
    assert_eq!(started["rebase"]["completed"], json!(false), "{started}");
    assert!(fixture.repo.join(".git").join("twiglane-rebase").join("plan.json").exists());

    fixture.write("a.txt", "two\n");
    git(&fixture.repo, &fixture.config, &["add", "--", "a.txt"]);
    let state = agent.ok("irebase-status-2", "status", json!({ "repo": repo }));
    let done = agent.ok("irebase-continue", "mergeComplete", json!({
        "repo": repo, "operationId": "op-irebase-continue", "stateToken": state["stateToken"], "message": "",
    }));
    assert_eq!(done["receipt"]["state"], "completed", "{done}");
    let log = git(&fixture.repo, &fixture.config, &["log", "--format=%s", &format!("{base}..HEAD")]);
    assert_eq!(log.lines().collect::<Vec<_>>(), ["two renamed", "c3"]);
    assert!(!fixture.repo.join(".git").join("twiglane-rebase").exists());

    // 进行中操作之外的拒绝：已跟踪改动。
    fixture.write("b.txt", "dirty\n");
    let code = agent.error_code("irebase-dirty", "interactiveRebasePlan", json!({ "repo": repo, "base": base }));
    assert_eq!(code, "rebase_dirty");

    // 助手模式由同一个二进制提供：缺计划目录时以失败退出（Git 随即放弃变基），不当成未知参数。
    let helper = Command::new(env!("CARGO_BIN_EXE_twiglane-agent-v2"))
        .args(["--twiglane-rebase-editor", "todo", "missing-todo"])
        .env_remove("TWIGLANE_REBASE_PLAN")
        .output()
        .unwrap();
    assert_eq!(helper.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&helper.stderr).contains("rebase editor"));
}

#[test]
fn submodules_are_listed_and_updated_with_receipts_and_dirty_refusal() {
    let fixture = Fixture::new("submodule");
    // 夹具的子模块地址是本机路径：只在测试的全局配置里放开 file 协议。
    let mut config = std::fs::read_to_string(&fixture.config).unwrap();
    config.push_str("[protocol \"file\"]\n\tallow = always\n");
    std::fs::write(&fixture.config, config).unwrap();
    let lib = fixture.repo.parent().unwrap().join("lib");
    std::fs::create_dir_all(&lib).unwrap();
    git(&lib, &fixture.config, &["init", "-b", "main"]);
    std::fs::write(lib.join("a.txt"), "one\n").unwrap();
    git(&lib, &fixture.config, &["add", "-A"]);
    git(&lib, &fixture.config, &["commit", "-m", "one"]);
    let c1 = git(&lib, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    fixture.init();
    fixture.write("readme.txt", "super\n");
    fixture.commit_all("base");
    git(&fixture.repo, &fixture.config, &["submodule", "add", "--", lib.to_str().unwrap(), "libs/lib"]);
    fixture.commit_all("add lib");
    git(&fixture.repo, &fixture.config, &["submodule", "deinit", "-f", "--", "libs/lib"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);

    let list = agent.ok("sub-list", "submoduleList", json!({ "repo": repo }));
    let entries = list["submodules"]["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["path"], json!("libs/lib"));
    assert_eq!(entries[0]["state"], json!("uninitialized"));
    assert_eq!(entries[0]["oid"], json!(c1));

    let state = agent.ok("sub-status", "status", json!({ "repo": repo }));
    let updated = agent.ok("sub-update", "submoduleUpdate", json!({
        "repo": repo, "operationId": "op-sub-update", "stateToken": state["stateToken"], "paths": ["libs/lib"],
    }));
    assert_eq!(updated["receipt"]["state"], "completed");
    assert_eq!(std::fs::read_to_string(fixture.repo.join("libs/lib/a.txt")).unwrap(), "one\n");
    let list = agent.ok("sub-list-2", "submoduleList", json!({ "repo": repo }));
    assert_eq!(list["submodules"]["entries"][0]["state"], json!("checkedOut"));
    assert!(list["submodules"]["entries"][0].get("recordedOid").is_none());

    // 子模块里检出别的提交：oid 是当前检出的提交，recordedOid 是仓库记录、更新会检出的提交。
    let sub = fixture.repo.join("libs/lib");
    std::fs::write(sub.join("b.txt"), "two\n").unwrap();
    git(&sub, &fixture.config, &["add", "-A"]);
    git(&sub, &fixture.config, &["commit", "-m", "two"]);
    let c2 = git(&sub, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    let list = agent.ok("sub-list-3", "submoduleList", json!({ "repo": repo }));
    let moved = &list["submodules"]["entries"][0];
    assert_eq!(moved["state"], json!("pointerChanged"));
    assert_eq!(moved["oid"], json!(c2));
    assert_eq!(moved["recordedOid"], json!(c1));

    // 子模块内有未提交修改：整体拒绝，回执登记失败，文件原样保留。
    std::fs::write(fixture.repo.join("libs/lib/a.txt"), "local\n").unwrap();
    let state = agent.ok("sub-status-2", "status", json!({ "repo": repo }));
    let files = state["snapshot"]["files"].as_array().unwrap();
    let row = files.iter().find(|file| file["path"] == json!("libs/lib")).expect("gitlink row");
    assert_eq!(row["submodule"]["modified"], json!(true));
    let code = agent.error_code("sub-dirty", "submoduleUpdate", json!({
        "repo": repo, "operationId": "op-sub-dirty", "stateToken": state["stateToken"], "paths": ["libs/lib"],
    }));
    assert_eq!(code, "submodule_dirty");
    let failed = agent.ok("sub-receipt", "receipt", json!({ "repo": repo, "operationId": "op-sub-dirty" }));
    assert_eq!(failed["receipt"]["state"], "failed");
    assert_eq!(std::fs::read_to_string(fixture.repo.join("libs/lib/a.txt")).unwrap(), "local\n");
}

#[test]
fn pull_config_hint_reads_pull_rebase_without_changing_it() {
    let fixture = Fixture::new("pull-hint");
    fixture.init();
    fixture.write("readme.txt", "base\n");
    fixture.commit_all("init");
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);

    let unset = agent.ok("hint-unset", "pullConfigHint", json!({ "repo": repo }));
    assert_eq!(unset["integration"], Value::Null);

    git(&fixture.repo, &fixture.config, &["config", "pull.rebase", "true"]);
    let rebase = agent.ok("hint-rebase", "pullConfigHint", json!({ "repo": repo }));
    assert_eq!(rebase["integration"], json!("rebase"));

    git(&fixture.repo, &fixture.config, &["config", "pull.rebase", "false"]);
    let merge = agent.ok("hint-merge", "pullConfigHint", json!({ "repo": repo }));
    assert_eq!(merge["integration"], json!("merge"));
    assert_eq!(
        git(&fixture.repo, &fixture.config, &["config", "--get", "pull.rebase"]).trim(),
        "false",
        "只读，不改配置"
    );
}

#[test]
fn remote_management_renames_sets_push_url_and_removes_after_preview() {
    let fixture = Fixture::new("remote-manage");
    fixture.init();
    fixture.write("a.txt", "base\n");
    fixture.commit_all("base");
    let base = base_of(&fixture);
    let origin = base.join("origin.git");
    let mirror = base.join("mirror.git");
    git(&base, &fixture.config, &["init", "--bare", "origin.git"]);
    git(&base, &fixture.config, &["init", "--bare", "mirror.git"]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);

    let renamed = agent.ok("remote-rename", "remoteRename", json!({
        "repo": repo, "operationId": "op-remote-rename", "stateToken": state["stateToken"],
        "old": "origin", "new": "upstream",
    }));
    assert_eq!(renamed["receipt"]["state"], "completed");
    assert_eq!(git(&fixture.repo, &fixture.config, &["config", "branch.main.remote"]).trim(), "upstream", "上游随之更新");

    let pushed = agent.ok("remote-push-url", "remoteSetPushUrl", json!({
        "repo": repo, "operationId": "op-remote-push-url", "stateToken": renamed["stateToken"],
        "name": "upstream", "url": mirror.to_str().unwrap(),
    }));
    assert_eq!(pushed["receipt"]["state"], "completed");
    let listed = git(&fixture.repo, &fixture.config, &["remote", "-v"]);
    assert!(listed.contains(&format!("{} (push)", mirror.to_str().unwrap())), "{listed}");
    let cleared = agent.ok("remote-push-clear", "remoteSetPushUrl", json!({
        "repo": repo, "operationId": "op-remote-push-clear", "stateToken": pushed["stateToken"],
        "name": "upstream",
    }));
    assert_eq!(cleared["receipt"]["state"], "completed");
    assert!(!git(&fixture.repo, &fixture.config, &["remote", "-v"]).contains("mirror.git"));

    let preview = agent.ok("remote-remove-preview", "remoteRemovePreview", json!({ "repo": repo, "name": "upstream" }));
    assert_eq!(preview["preview"]["branches"], json!(["main"]));
    let code = agent.error_code("remote-remove-stale", "remoteRemove", json!({
        "repo": repo, "operationId": "op-remote-remove-stale", "stateToken": cleared["stateToken"],
        "name": "upstream", "expectedBranches": [],
    }));
    assert_eq!(code, "remote_branches_changed");
    assert_eq!(git(&fixture.repo, &fixture.config, &["remote"]).trim(), "upstream", "清单不一致时不删");
    let latest = agent.ok("remote-status", "status", json!({ "repo": repo }));
    let removed = agent.ok("remote-remove", "remoteRemove", json!({
        "repo": repo, "operationId": "op-remote-remove", "stateToken": latest["stateToken"],
        "name": "upstream", "expectedBranches": ["main"],
    }));
    assert_eq!(removed["receipt"]["state"], "completed");
    assert_eq!(git(&fixture.repo, &fixture.config, &["remote"]).trim(), "");
}

#[test]
fn background_fetch_reports_the_remote_check_time() {
    let fixture = Fixture::new("background-fetch");
    diverged_origin(&fixture);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let fetched = agent.ok("bg-fetch", "fetch", json!({
        "repo": repo, "operationId": "op-bg-fetch", "stateToken": state["stateToken"],
        "background": true,
    }));
    assert_eq!(fetched["receipt"]["state"], "completed");
    assert!(fetched["snapshot"]["branch"]["remoteCheckedAtMs"].as_u64().is_some(), "{fetched}");
    assert_eq!(fetched["snapshot"]["branch"]["liveRemoteChecked"], json!(true));
    assert_eq!(fetched["snapshot"]["branch"]["behind"], json!(1));
    let status = agent.ok("bg-status", "status", json!({ "repo": repo }));
    assert!(status["snapshot"]["branch"]["remoteCheckedAtMs"].as_u64().is_some(), "状态读取同样带上核对时间");
}

#[test]
fn a_configured_push_can_update_one_ref_and_fail_another() {
    let fixture = Fixture::new("push-partial");
    let origin = diverged_origin(&fixture);
    let upstream_main = git(&origin, &fixture.config, &["rev-parse", "refs/heads/main"]);
    git(&fixture.repo, &fixture.config, &["switch", "-c", "topic", "HEAD^"]);
    git(&fixture.repo, &fixture.config, &["push", "origin", "topic"]);
    fixture.write("topic.txt", "topic commit\n");
    fixture.commit_all("topic commit");
    let local_topic = git(&fixture.repo, &fixture.config, &["rev-parse", "refs/heads/topic"]);
    git(&fixture.repo, &fixture.config, &["switch", "main"]);
    for mapping in ["refs/heads/main:refs/heads/main", "refs/heads/topic:refs/heads/topic"] {
        git(&fixture.repo, &fixture.config, &["config", "--add", "remote.origin.push", mapping]);
    }

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let fields = json!({
        "repo": repo, "operationId": "op-push-partial", "stateToken": state["stateToken"],
    });
    let result = agent.ok("push-partial", "push", fields.clone());
    assert_eq!(result["receipt"]["state"], "partial");
    assert_eq!(result["receipt"]["phase"], "refs_pushed");
    assert_eq!(result["receipt"]["reason"], "push_rejected");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/main"]), upstream_main);
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/topic"]), local_topic);
    let replay = agent.ok("replay-push-partial", "push", fields);
    assert_eq!(replay["receipt"], result["receipt"]);
    assert_eq!(replay["replayed"], true);

    let latest = agent.ok("state-after-partial", "status", json!({"repo": repo}));
    let code = agent.error_code("try-remaining", "push", json!({
        "repo": repo, "operationId": "op-push-rejected", "stateToken": latest["stateToken"],
    }));
    assert_eq!(code, "push_rejected");
    let failed = agent.ok("read-rejected", "receipt", json!({
        "repo": repo, "operationId": "op-push-rejected",
    }));
    assert_eq!(failed["receipt"]["state"], "failed");
    assert!(failed["receipt"]["phase"].is_null());
}

#[test]
fn a_divergent_pull_keeps_its_fetch_effect_without_advancing_the_checkout() {
    let fixture = Fixture::new("pull-partial");
    let origin = diverged_origin(&fixture);
    let local_head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let upstream = git(&origin, &fixture.config, &["rev-parse", "refs/heads/main"]);
    let old_tracking = git(&fixture.repo, &fixture.config, &["rev-parse", "refs/remotes/origin/main"]);
    assert_ne!(old_tracking, upstream);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let fields = json!({
        "repo": repo, "operationId": "op-divergent-pull", "stateToken": state["stateToken"],
    });
    let result = agent.ok("pull-diverged", "pull", fields.clone());
    assert_eq!(result["receipt"]["state"], "partial");
    assert_eq!(result["receipt"]["phase"], "fetched");
    assert_eq!(result["receipt"]["reason"], "diverged");
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]), local_head);
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "refs/remotes/origin/main"]), upstream);
    assert!(!fixture.repo.join("upstream.txt").exists());
    let replay = agent.ok("replay-pull", "pull", fields);
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["receipt"], result["receipt"]);
}

#[test]
fn a_dirty_pull_keeps_fetched_refs_and_the_users_worktree_bytes() {
    let fixture = Fixture::new("pull-dirty-partial");
    fixture.init();
    fixture.write("shared.txt", "base\n");
    fixture.commit_all("base");
    let base = base_of(&fixture);
    let origin = base.join("origin.git");
    git(&base, &fixture.config, &["init", "--bare", "origin.git"]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    let before = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let other = base.join("other");
    git(&base, &fixture.config, &["clone", "-b", "main", origin.to_str().unwrap(), "other"]);
    std::fs::write(other.join("shared.txt"), "upstream bytes\n").unwrap();
    git(&other, &fixture.config, &["commit", "-am", "upstream change"]);
    git(&other, &fixture.config, &["push", "origin", "main"]);
    let upstream = git(&other, &fixture.config, &["rev-parse", "HEAD"]);
    fixture.write("shared.txt", "user bytes\n");
    assert_ne!(before, upstream);
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "refs/remotes/origin/main"]), before);

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let fields = json!({
        "repo": repo, "operationId": "op-dirty-pull", "stateToken": state["stateToken"],
    });
    let result = agent.ok("pull-dirty", "pull", fields.clone());
    assert_eq!(result["receipt"]["state"], "partial");
    assert_eq!(result["receipt"]["phase"], "fetched");
    assert_eq!(result["receipt"]["reason"], "local_changes");
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]), before);
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "refs/remotes/origin/main"]), upstream);
    assert_eq!(std::fs::read(fixture.repo.join("shared.txt")).unwrap(), b"user bytes\n");
    let replay = agent.ok("replay-dirty-pull", "pull", fields);
    assert_eq!(replay["receipt"], result["receipt"]);
    assert_eq!(replay["replayed"], true);
}

#[test]
fn a_failed_pull_can_clear_fetch_head_without_changing_tracking_refs() {
    let fixture = Fixture::new("pull-missing-upstream");
    fixture.init();
    fixture.write("shared.txt", "unchanged\n");
    fixture.commit_all("base");
    let base = base_of(&fixture);
    let origin = base.join("origin.git");
    git(&base, &fixture.config, &["init", "--bare", "origin.git"]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    git(&fixture.repo, &fixture.config, &["fetch", "origin", "main"]);
    let fetch_head = fixture.repo.join(".git/FETCH_HEAD");
    let before = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let tracking = git(&fixture.repo, &fixture.config, &["rev-parse", "refs/remotes/origin/main"]);
    assert!(!std::fs::read(&fetch_head).unwrap().is_empty());
    let missing = base.join("missing.git");
    git(&fixture.repo, &fixture.config, &["remote", "set-url", "origin", missing.to_str().unwrap()]);

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let fields = json!({
        "repo": repo, "operationId": "op-pull-missing", "stateToken": state["stateToken"],
    });
    assert_eq!(agent.error_code("pull-missing", "pull", fields.clone()), "network");
    let result = agent.ok("read-failed-pull", "receipt", json!({
        "repo": repo, "operationId": "op-pull-missing",
    }));
    assert_eq!(result["receipt"]["state"], "failed");
    assert_eq!(result["receipt"]["reason"], "network");
    assert!(std::fs::read(&fetch_head).unwrap().is_empty());
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]), before);
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "refs/remotes/origin/main"]), tracking);
    assert_eq!(std::fs::read(fixture.repo.join("shared.txt")).unwrap(), b"unchanged\n");
    assert_eq!(agent.error_code("replay-failed-pull", "pull", fields), "network");

    // An unreadable previous fetch record still leaves the outcome uncertain.
    std::fs::write(&fetch_head, b"invalid previous fetch record\n").unwrap();
    let state = agent.ok("status-with-invalid-fetch-head", "status", json!({"repo": repo}));
    let error = agent.error_code("pull-unverified", "pull", json!({
        "repo": repo, "operationId": "op-pull-unverified", "stateToken": state["stateToken"],
    }));
    assert_eq!(error, "operation_pending");
    let result = agent.ok("read-unverified-pull", "receipt", json!({
        "repo": repo, "operationId": "op-pull-unverified",
    }));
    assert_eq!(result["receipt"]["state"], "pending");
    assert_eq!(result["receipt"]["reason"], "pull_unverified");
}

#[test]
fn resumed_pushes_use_each_original_commit_and_effective_push_destination() {
    let fixture = Fixture::new("resume-push");
    fixture.init();
    fixture.write("a.txt", "initial\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    for remote in ["origin", "fork", "wrong"] {
        let bare = base.join(format!("{remote}.git"));
        git(&base, &fixture.config, &["init", "--bare", bare.to_str().unwrap()]);
        git(&fixture.repo, &fixture.config, &["remote", "add", remote, bare.to_str().unwrap()]);
    }
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    git(&fixture.repo, &fixture.config, &["config", "branch.main.pushRemote", "fork"]);
    let initial = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);
    let commit = |agent: &mut Agent, name: &str, id: &str| {
        fixture.write(name, "new\n");
        git(&fixture.repo, &fixture.config, &["add", "--", name]);
        let state = agent.ok("state-for-commit", "status", json!({"repo": repo}));
        let result = agent.ok("intent-commit", "commit", json!({
            "repo": repo, "operationId": id, "stateToken": state["stateToken"],
            "message": "commit for push", "recordPushIntent": true,
        }));
        let receipt = &result["receipt"];
        assert_eq!(receipt["state"], "completed");
        assert_eq!(receipt["pushDestination"].as_str().unwrap().len(), 64);
        assert!(!receipt.to_string().contains(".git"));
        receipt["head"].as_str().unwrap().to_owned()
    };
    let first = commit(&mut agent, "main.txt", "op-intent-main");
    git(&fixture.repo, &fixture.config, &["switch", "-c", "topic", initial.trim()]);
    let second = commit(&mut agent, "topic.txt", "op-intent-topic");

    let resume = |agent: &mut Agent, id: &str, commit: &str| {
        let state = agent.ok("state-for-resume", "status", json!({"repo": repo}));
        agent.call("resume-intent", "resumePush", json!({
            "repo": repo, "operationId": id, "stateToken": state["stateToken"],
            "commitOperationId": commit,
        }))
    };
    let wrong_branch = resume(&mut agent, "op-resume-main-on-topic", "op-intent-main");
    assert_eq!(wrong_branch["error"]["code"], "push_intent_changed");
    git(&fixture.repo, &fixture.config, &["switch", "main"]);
    let fork = base.join("fork.git");
    let wrong = base.join("wrong.git");
    git(&fixture.repo, &fixture.config, &["remote", "set-url", "--push", "fork", wrong.to_str().unwrap()]);
    let wrong_target = resume(&mut agent, "op-resume-changed", "op-intent-main");
    assert_eq!(wrong_target["error"]["code"], "push_target_changed");
    assert!(git(&wrong, &fixture.config, &["for-each-ref", "refs/heads"]).is_empty());
    git(&fixture.repo, &fixture.config, &["remote", "set-url", "--push", "fork", fork.to_str().unwrap()]);
    let pushed = resume(&mut agent, "op-resume-main", "op-intent-main");
    assert_eq!(pushed["result"]["receipt"]["state"], "completed", "{pushed}");
    assert_eq!(git(&fork, &fixture.config, &["rev-parse", "refs/heads/main"]).trim(), first);
    let origin = base.join("origin.git");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/main"]), initial);
    git(&fixture.repo, &fixture.config, &["switch", "topic"]);
    let pushed = resume(&mut agent, "op-resume-topic", "op-intent-topic");
    assert_eq!(pushed["result"]["receipt"]["state"], "completed", "{pushed}");
    assert_eq!(pushed["result"]["snapshot"]["branch"]["upstream"], "origin/topic");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/topic"]).trim(), second);
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-list", "--count", "HEAD"]).trim(), "2");
}

fn saved_first_publish_intent(fixture: &Fixture) -> (PathBuf, String) {
    fixture.init();
    fixture.write("a.txt", "initial\n");
    fixture.commit_all("init");
    let base = base_of(fixture);
    let origin = base.join("origin.git");
    git(&base, &fixture.config, &["init", "--bare", "origin.git"]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", origin.to_str().unwrap()]);
    let head = record_first_publish_intent(fixture);
    (origin, head)
}

fn record_first_publish_intent(fixture: &Fixture) -> String {
    git(&fixture.repo, &fixture.config, &["switch", "-c", "topic"]);
    fixture.write("topic.txt", "publish this commit\n");
    git(&fixture.repo, &fixture.config, &["add", "topic.txt"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let committed = agent.ok("commit-for-publish", "commit", json!({
        "repo": repo, "operationId": "op-first-publish", "stateToken": state["stateToken"],
        "recordPushIntent": true, "message": "commit to publish",
    }));
    assert_eq!(committed["receipt"]["state"], "completed");
    assert!(committed["receipt"]["pushDestination"].is_string());
    committed["receipt"]["head"].as_str().unwrap().to_owned()
}

#[test]
fn first_publish_sets_upstream_config_in_a_single_branch_clone() {
    let mut fixture = Fixture::new("publish-narrow-fetch");
    fixture.init();
    fixture.write("a.txt", "seed\n");
    fixture.commit_all("seed");
    let base = base_of(&fixture);
    let origin = base.join("origin.git");
    git(&base, &fixture.config, &["init", "--bare", "origin.git"]);
    git(&fixture.repo, &fixture.config, &["push", origin.to_str().unwrap(), "main"]);
    git(&base, &fixture.config, &[
        "clone", "--single-branch", "--branch", "main", origin.to_str().unwrap(), "single",
    ]);
    fixture.repo = base.join("single");
    let fetch = git(&fixture.repo, &fixture.config, &["config", "--get-all", "remote.origin.fetch"]);
    assert_eq!(fetch.trim(), "+refs/heads/main:refs/remotes/origin/main");
    let planned = record_first_publish_intent(&fixture);

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let result = agent.ok("publish-with-narrow-fetch", "resumePush", json!({
        "repo": repo, "operationId": "op-publish-narrow", "stateToken": state["stateToken"],
        "commitOperationId": "op-first-publish",
    }));
    assert_eq!(result["receipt"]["state"], "completed");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/topic"]).trim(), planned);
    assert_eq!(git(&fixture.repo, &fixture.config, &["config", "--get-all", "branch.topic.remote"]).trim(), "origin");
    assert_eq!(git(&fixture.repo, &fixture.config, &["config", "--get-all", "branch.topic.merge"]).trim(), "refs/heads/topic");
    assert_eq!(git(&fixture.repo, &fixture.config, &["config", "--get-all", "remote.origin.fetch"]), fetch);
    assert!(git(&fixture.repo, &fixture.config, &["for-each-ref", "refs/remotes/origin/topic"]).is_empty());
    assert!(!fixture.repo.join(".git/config.lock").exists());
}

#[test]
fn first_publish_leaves_an_independent_upstream_configuration_untouched() {
    let fixture = Fixture::new("publish-independent-tracking");
    let (origin, planned) = saved_first_publish_intent(&fixture);
    git(&fixture.repo, &fixture.config, &[
        "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main",
    ]);
    git(&fixture.repo, &fixture.config, &["config", "branch.topic.remote", "origin"]);
    git(&fixture.repo, &fixture.config, &["config", "branch.topic.merge", "refs/heads/private"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let result = agent.ok("publish-with-new-tracking", "resumePush", json!({
        "repo": repo, "operationId": "op-publish-keep-config", "stateToken": state["stateToken"],
        "commitOperationId": "op-first-publish",
    }));
    assert_eq!(result["receipt"]["state"], "partial");
    assert_eq!(result["receipt"]["phase"], "pushed");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/topic"]).trim(), planned);
    assert_eq!(git(&fixture.repo, &fixture.config, &["config", "--get-all", "branch.topic.remote"]).trim(), "origin");
    assert_eq!(git(&fixture.repo, &fixture.config, &["config", "--get-all", "branch.topic.merge"]).trim(), "refs/heads/private");
    assert!(!fixture.repo.join(".git/config.lock").exists());
}

#[test]
fn first_publish_keeps_the_pushed_effect_when_upstream_config_is_locked() {
    let fixture = Fixture::new("publish-locked-config");
    let (origin, planned) = saved_first_publish_intent(&fixture);
    let lock = fixture.repo.join(".git/config.lock");
    std::fs::write(&lock, b"external config lock").unwrap();
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let fields = json!({
        "repo": repo, "operationId": "op-publish-tracking-lock", "stateToken": state["stateToken"],
        "commitOperationId": "op-first-publish",
    });
    let result = agent.ok("publish-with-lock", "resumePush", fields.clone());
    assert_eq!(result["receipt"]["state"], "partial");
    assert_eq!(result["receipt"]["phase"], "pushed");
    assert_eq!(result["receipt"]["reason"], "push_tracking_unfinished");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/topic"]).trim(), planned);
    let upstream = git(&fixture.repo, &fixture.config, &["for-each-ref", "--format=%(upstream:short)", "refs/heads/topic"]);
    assert!(upstream.trim().is_empty());
    std::fs::remove_file(&lock).unwrap();
    let replay = agent.ok("publish-receipt-replay", "resumePush", fields);
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["receipt"], result["receipt"]);
    let state = agent.ok("read-before-tracking", "status", json!({"repo": repo}));
    let tracking = agent.ok("only-set-tracking", "setUpstream", json!({
        "repo": repo, "operationId": "op-set-tracking-after-push", "stateToken": state["stateToken"], "upstream": "origin/topic",
    }));
    assert_eq!(tracking["branches"]["snapshot"]["branch"]["upstream"], "origin/topic");
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/topic"]).trim(), planned);
}

#[cfg(unix)]
#[test]
fn first_publish_pins_the_commit_even_if_the_branch_advances_during_planning() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new("publish-moving-branch");
    let (origin, planned) = saved_first_publish_intent(&fixture);
    let tree = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD^{tree}"]);
    let later = git(&fixture.repo, &fixture.config, &[
        "commit-tree", tree.trim(), "-p", &planned, "-m", "later commit",
    ]);
    let base = base_of(&fixture);
    let marker = base.join("advance-publish-source");
    let executable = base.join("git-with-moving-branch");
    std::fs::write(&executable, r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = get-url ] && [ -f "$TWIGLANE_TEST_ADVANCE" ]; then
    git -C "$TWIGLANE_TEST_REPO" update-ref refs/heads/topic "$TWIGLANE_TEST_LATER" "$TWIGLANE_TEST_PLANNED" || exit $?
    rm -- "$TWIGLANE_TEST_ADVANCE" || exit $?
    break
  fi
done
exec git "$@"
"#).unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    let settings = fixture.state.join("twiglane/agent/v2/settings.json");
    let mut data: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    data["gitExecutable"] = json!(executable);
    std::fs::write(settings, data.to_string()).unwrap();
    let repo = fixture.repo_str();
    let extra = [
        ("TWIGLANE_TEST_ADVANCE", marker.to_str().unwrap()),
        ("TWIGLANE_TEST_REPO", repo.as_str()),
        ("TWIGLANE_TEST_LATER", later.trim()),
        ("TWIGLANE_TEST_PLANNED", planned.as_str()),
    ];
    let mut agent = Agent::start_with(&fixture.state, &fixture.config, &extra);
    let state = open(&mut agent, &repo);
    std::fs::write(&marker, b"armed").unwrap();
    let fields = json!({
        "repo": repo, "operationId": "op-publish-moving-branch", "stateToken": state["stateToken"],
        "commitOperationId": "op-first-publish",
    });
    let result = agent.ok("publish-moving-branch", "resumePush", fields.clone());
    assert_eq!(result["receipt"]["state"], "partial");
    assert_eq!(result["receipt"]["phase"], "pushed");
    assert!(!marker.exists(), "the branch must advance during destination resolution");
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]), later);
    assert_eq!(git(&origin, &fixture.config, &["rev-parse", "refs/heads/topic"]).trim(), planned);
    let replay = agent.ok("replay-moving-branch", "resumePush", fields);
    assert_eq!(replay["receipt"], result["receipt"]);
}

#[test]
fn failed_upstream_association_keeps_the_completed_fetch_phase() {
    let fixture = Fixture::new("associate-partial");
    fixture.init();
    fixture.write("a.txt", "initial\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    let bare = base.join("origin.git");
    git(&base, &fixture.config, &["init", "--bare", bare.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", bare.to_str().unwrap()]);
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    git(&bare, &fixture.config, &["fetch", fixture.repo.to_str().unwrap(), "refs/heads/main:refs/heads/available"]);
    git(&fixture.repo, &fixture.config, &["switch", "-c", "missing"]);
    assert!(git(&fixture.repo, &fixture.config, &["for-each-ref", "refs/remotes/origin"]).is_empty());
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let fields = json!({
        "repo": repo, "operationId": "op-associate-partial", "stateToken": state["stateToken"], "remote": "",
    });
    let result = agent.ok("associate-partial", "associateUpstream", fields.clone());
    assert_eq!(result["receipt"]["state"], "partial");
    assert_eq!(result["receipt"]["phase"], "fetched");
    assert_eq!(result["receipt"]["reason"], "upstream_missing");
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "refs/remotes/origin/available"]), head);
    let replay = agent.ok("associate-replay", "associateUpstream", fields);
    assert_eq!(replay["receipt"], result["receipt"]);
    assert_eq!(replay["replayed"], true);
}

#[cfg(unix)]
#[test]
fn a_successful_push_stays_completed_when_the_git_status_readback_fails() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new("push-readback");
    fixture.init();
    fixture.write("a.txt", "initial\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    let bare = base.join("origin.git");
    git(&base, &fixture.config, &["init", "--bare", bare.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", bare.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    fixture.write("b.txt", "new commit\n");
    fixture.commit_all("push with readback failure");
    let marker = base.join("fail-after-push");
    let executable = base.join("git-with-failing-status");
    std::fs::write(&executable, r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = status ] && [ -f "$TWIGLANE_TEST_FAIL_STATUS" ]; then
    echo 'injected status failure after the successful push' >&2
    exit 1
  fi
  if [ "$arg" = push ]; then
    git "$@" || exit $?
    touch "$TWIGLANE_TEST_FAIL_STATUS"
    exit 0
  fi
done
exec git "$@"
"#).unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    let repo = fixture.repo_str();
    {
        let mut agent = fixture.agent();
        open(&mut agent, &repo);
    }
    let settings = fixture.state.join("twiglane/agent/v2/settings.json");
    let mut data: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    data["gitExecutable"] = json!(executable);
    std::fs::write(settings, data.to_string()).unwrap();
    let extra = [("TWIGLANE_TEST_FAIL_STATUS", marker.to_str().unwrap())];
    let (fields, receipt) = {
        let mut agent = Agent::start_with(&fixture.state, &fixture.config, &extra);
        let state = open(&mut agent, &repo);
        let fields = json!({
            "repo": repo, "operationId": "op-push-readback", "stateToken": state["stateToken"],
        });
        let result = agent.ok("push-readback", "push", fields.clone());
        assert_eq!(result["receipt"]["state"], "completed");
        assert_eq!(result["receipt"]["readbackError"], "status_failed");
        assert!(marker.exists());
        (fields, result["receipt"].clone())
    };
    assert_eq!(
        git(&bare, &fixture.config, &["rev-parse", "refs/heads/main"]),
        git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]),
    );
    std::fs::remove_file(&marker).unwrap();
    let mut agent = Agent::start_with(&fixture.state, &fixture.config, &extra);
    open(&mut agent, &repo);
    let saved = agent.ok("read-push-receipt", "receipt", json!({"repo": repo, "operationId": "op-push-readback"}));
    assert_eq!(saved["receipt"], receipt);
    let replay = agent.ok("replay-push", "push", fields);
    assert_eq!(replay["replayed"], true);
    assert!(!marker.exists());
}

#[test]
fn stash_save_apply_and_delete_round_trip_through_the_agent() {
    let fixture = Fixture::new("stash");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    // 外部改动会改变状态令牌，写入前必须重新读取。
    fixture.write("a.txt", "a\nchange\n");
    let state = agent.ok("status-save", "status", json!({ "repo": repo }));
    let saved = agent.ok(
        "stash-save",
        "stashSave",
        json!({
            "repo": repo,
            "operationId": "op-stash-save-1",
            "stateToken": state["stateToken"],
            "includeUntracked": true,
            "message": "wip",
        }),
    );
    assert_eq!(saved["receipt"]["state"], json!("completed"));
    let records = saved["stash"]["state"]["records"].as_array().unwrap();
    assert_eq!(records.len(), 1);
    let oid = records[0]["oid"].as_str().unwrap().to_string();
    // 保存后工作树干净，改动确实进了 stash。
    assert!(saved["stash"]["state"]["snapshot"]["files"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(),
        "a\n"
    );

    let token = token_of(&saved);
    let applied = agent.ok(
        "stash-apply",
        "stashApply",
        json!({ "repo": repo, "operationId": "op-stash-apply-1", "stateToken": token, "oid": oid }),
    );
    assert!(applied["stash"]["snapshot"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["path"] == json!("a.txt")));

    let token = token_of(&applied);
    let deleted = agent.ok(
        "stash-delete",
        "stashDelete",
        json!({
            "repo": repo,
            "operationId": "op-stash-delete-1",
            "stateToken": token,
            "oid": oid,
            "confirm": true,
        }),
    );
    assert!(deleted["stash"]["records"].as_array().unwrap().is_empty());
}

#[test]
fn merge_conflict_blocks_completion_until_the_conflict_is_resolved() {
    let fixture = Fixture::new("merge");
    fixture.init();
    fixture.write("a.txt", "base\n");
    fixture.commit_all("base");
    git(&fixture.repo, &fixture.config, &["checkout", "-b", "side"]);
    fixture.write("a.txt", "side\n");
    fixture.commit_all("side");
    git(&fixture.repo, &fixture.config, &["checkout", "main"]);
    fixture.write("a.txt", "main\n");
    fixture.commit_all("main");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let preview = agent.ok(
        "merge-preview",
        "mergePreview",
        json!({ "repo": repo, "source": "side" }),
    )["preview"]
        .clone();
    assert_eq!(preview["source"], json!("side"));
    assert_eq!(preview["canStart"], json!(true));

    let started = agent.ok(
        "merge-start",
        "mergeStart",
        json!({
            "repo": repo,
            "operationId": "op-merge-start-1",
            "stateToken": opened["stateToken"],
            "source": "side",
        }),
    );
    assert_eq!(started["merge"]["operation"], json!("merge"));
    assert!(started["receipt"]["reviewOutcome"].is_null());
    assert_eq!(started["merge"]["unresolved"], json!(1));
    assert_eq!(started["merge"]["conflicts"][0]["path"], json!("a.txt"));
    assert_eq!(started["merge"]["canContinue"], json!(false));

    // 还有未解决冲突时不允许完成合并。
    let blocked = agent.call(
        "merge-complete-early",
        "mergeComplete",
        json!({
            "repo": repo,
            "operationId": "op-merge-complete-early",
            "stateToken": token_of(&started),
            "message": "merge side",
        }),
    );
    assert_eq!(blocked["ok"], json!(false), "冲突未解决时不应完成合并");

    let view = agent.ok(
        "conflict-view",
        "conflictView",
        json!({ "repo": repo, "path": "a.txt" }),
    )["conflict"]
        .clone();
    assert!(view["ours"]["text"]
        .as_str()
        .unwrap_or_default()
        .contains("main"));
    assert!(view["theirs"]["text"]
        .as_str()
        .unwrap_or_default()
        .contains("side"));

    let resolved = agent.ok(
        "resolve",
        "resolveConflict",
        json!({
            "repo": repo,
            "operationId": "op-resolve-1",
            "stateToken": token_of(&started),
            "path": "a.txt",
            "choice": "ours",
        }),
    );
    assert_eq!(resolved["merge"]["unresolved"], json!(0));
    assert_eq!(resolved["merge"]["canContinue"], json!(true));

    let completed = agent.ok(
        "merge-complete",
        "mergeComplete",
        json!({
            "repo": repo,
            "operationId": "op-merge-complete-1",
            "stateToken": token_of(&resolved),
            "message": "merge side",
        }),
    );
    assert_eq!(completed["merge"]["operation"], json!("merge"));
    assert_eq!(completed["receipt"]["reviewOutcome"], json!("merged"));
    let recovered = agent.ok("merge-receipt", "receipt", json!({
        "repo":repo, "operationId":"op-merge-complete-1",
    }));
    assert_eq!(recovered["receipt"]["reviewOutcome"], json!("merged"));
    assert_eq!(recovered["receipt"]["head"], completed["merge"]["oid"]);
    assert!(!completed["merge"]["oid"].as_str().unwrap().is_empty());
    assert!(completed["merge"]["snapshot"]["files"]
        .as_array()
        .unwrap()
        .is_empty());

    // 合并提交是真实写入：HEAD 前进到合并结果，工作树干净。
    assert_eq!(
        git(&fixture.repo, &fixture.config, &["rev-list", "--count", "HEAD"]).trim(),
        "4"
    );
}

#[test]
fn cherry_pick_undo_and_revert_write_real_commits() {
    let fixture = Fixture::new("pick");
    fixture.init();
    fixture.write("a.txt", "1\n");
    fixture.commit_all("one");
    fixture.write("a.txt", "1\n2\n");
    fixture.commit_all("two");
    let second = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();
    git(&fixture.repo, &fixture.config, &["checkout", "-b", "topic"]);
    fixture.write("b.txt", "b\n");
    fixture.commit_all("topic work");
    let topic = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();
    git(&fixture.repo, &fixture.config, &["checkout", "main"]);
    // 修订撤销需要且仅需要一个远程来核对传播范围：给夹具一个真实的裸仓库 origin。
    let base = base_of(&fixture);
    let bare = base.join("remote.git");
    let bare_str = bare.to_string_lossy().into_owned();
    git(&base, &fixture.config, &["init", "--bare", "remote.git"]);
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", &bare_str]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let picked = agent.ok(
        "cherry-pick",
        "cherryPick",
        json!({
            "repo": repo,
            "operationId": "op-cherry-pick-1",
            "stateToken": opened["stateToken"],
            "oids": [topic],
        }),
    );
    assert_eq!(picked["cherryPick"]["created"], json!(1));
    let picked_head = picked["cherryPick"]["headOid"].as_str().unwrap().to_string();
    assert_ne!(picked_head, second);

    let undone = agent.ok(
        "undo-pick",
        "undoCommit",
        json!({
            "repo": repo,
            "operationId": "op-undo-pick-1",
            "stateToken": token_of(&picked),
            "expectedHead": picked_head,
            "confirm": true,
        }),
    );
    assert_eq!(undone["undo"]["wrote"], json!(true));
    assert_eq!(
        git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim(),
        second
    );

    // 撤销把改动留在暂存区；先让工作树回到已提交状态，再演示还原一个已推送的提交。
    git(&fixture.repo, &fixture.config, &["reset", "--hard", "HEAD"]);
    let state = agent.ok("status-before-revert", "status", json!({ "repo": repo }));
    let reverted = agent.ok(
        "revert",
        "revert",
        json!({
            "repo": repo,
            "operationId": "op-revert-1",
            "stateToken": state["stateToken"],
            "oids": [second],
            "expectedHead": second,
            "confirm": true,
        }),
    );
    assert_eq!(reverted["revert"]["wrote"], json!(true));
    assert_eq!(reverted["revert"]["created"], json!(1));
    // 还原第二个提交之后，a.txt 回到第一个提交的内容。
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(),
        "1\n"
    );
}

#[cfg(unix)]
#[test]
fn a_failing_hook_keeps_the_receipt_failed_and_is_never_reenacted() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new("hook");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let hook = fixture.repo.join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    fixture.write("b.txt", "b\n");
    let state = agent.ok("status-hook", "status", json!({ "repo": repo }));
    let staged = agent.ok(
        "stage",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-hook-stage-1",
            "stateToken": state["stateToken"],
            "paths": ["b.txt"],
        }),
    );
    let token = token_of(&staged);

    let failed = agent.call(
        "commit-hook",
        "commit",
        json!({
            "repo": repo,
            "operationId": "op-hook-commit-1",
            "stateToken": token,
            "message": "should be rejected by hook",
        }),
    );
    assert_eq!(failed["ok"], json!(false), "钩子失败时提交必须失败");
    let code = failed["error"]["code"].as_str().unwrap().to_string();
    assert!(!code.is_empty());

    let receipt = agent.ok(
        "receipt-hook",
        "receipt",
        json!({ "repo": repo, "operationId": "op-hook-commit-1" }),
    );
    assert_eq!(receipt["receipt"]["state"], json!("failed"));
    assert_eq!(receipt["receipt"]["reason"], json!(code));

    // 同一个操作 ID 重试只会回到原失败原因，绝不重新执行写入。
    let retried = agent.call(
        "commit-hook-retry",
        "commit",
        json!({
            "repo": repo,
            "operationId": "op-hook-commit-1",
            "stateToken": token,
            "message": "should be rejected by hook",
        }),
    );
    assert_eq!(retried["ok"], json!(false));
    assert_eq!(retried["error"]["code"], json!(code));
    assert_eq!(
        git(&fixture.repo, &fixture.config, &["rev-list", "--count", "HEAD"]).trim(),
        "1"
    );

    // 去掉钩子后用新的操作 ID 才能继续；失败尝试可能刷新了索引统计，先重读状态。
    std::fs::remove_file(&hook).unwrap();
    let state = agent.ok("status-after-hook", "status", json!({ "repo": repo }));
    let committed = agent.ok(
        "commit-after-hook",
        "commit",
        json!({
            "repo": repo,
            "operationId": "op-hook-commit-2",
            "stateToken": state["stateToken"],
            "message": "no hook now",
        }),
    );
    assert_eq!(committed["receipt"]["state"], json!("completed"));
}

#[test]
fn an_index_lock_is_reported_without_touching_the_repository() {
    let fixture = Fixture::new("index-lock");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    fixture.write("a.txt", "a\nchange\n");
    let state = agent.ok("status-lock", "status", json!({ "repo": repo }));
    let lock = fixture.repo.join(".git/index.lock");
    std::fs::write(&lock, b"").unwrap();
    let code = agent.error_code(
        "stash-save",
        "stashSave",
        json!({
            "repo": repo,
            "operationId": "op-index-lock-1",
            "stateToken": state["stateToken"],
            "includeUntracked": true,
            "message": "wip",
        }),
    );
    assert_eq!(code, "index_lock");
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(),
        "a\nchange\n"
    );
    std::fs::remove_file(&lock).unwrap();

    // 锁清掉之后同一个仓库照常可用。
    let state = agent.ok("stash-state", "stashState", json!({ "repo": repo }));
    assert!(state["stash"]["records"].as_array().unwrap().is_empty());
}

#[test]
fn a_checkout_after_commit_cannot_turn_an_unrelated_head_into_a_push_receipt() {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new("commit-moved-head");
    fixture.init();
    fixture.write("a.txt", "initial\n");
    fixture.commit_all("init");
    let repo = fixture.repo_str();
    let branch = git(&fixture.repo, &fixture.config, &["branch", "--show-current"]);
    let branch = branch.trim();
    let initial = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]);
    git(&fixture.repo, &fixture.config, &["branch", "other"]);
    fixture.write("b.txt", "staged\n");
    git(&fixture.repo, &fixture.config, &["add", "--", "b.txt"]);
    let hook = fixture.repo.join(".git/hooks/post-commit");
    std::fs::write(&hook, "#!/bin/sh\ngit switch other\n").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut agent = fixture.agent();
    let state = open(&mut agent, &repo);
    let request = json!({
        "repo": repo,
        "operationId": "op-commit-moved-head",
        "stateToken": state["stateToken"],
        "message": "commit on original branch",
    });
    let reply = agent.call("commit-moved-head", "commit", request.clone());
    assert_eq!(reply["error"]["code"], json!("operation_pending"));
    let receipt = agent.ok("receipt-moved-head", "receipt", json!({
        "repo": repo, "operationId": "op-commit-moved-head",
    }));
    assert_eq!(receipt["receipt"]["state"], json!("pending"));
    let repeated = agent.call("repeat-moved-head", "commit", request);
    assert_eq!(repeated["error"]["code"], json!("operation_pending"));
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]), initial);
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-list", "--count", branch]).trim(), "2");
}

#[test]
fn an_unreadable_receipt_blocks_a_repeat_write() {
    let fixture = Fixture::new("corrupt-receipt");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let receipts = fixture.repo.join(".git/twiglane-agent-v2/receipts");
    std::fs::create_dir_all(&receipts).unwrap();
    let corrupt = receipts.join("op-corrupt-0001.json");
    std::fs::write(&corrupt, b"{ not a receipt").unwrap();

    fixture.write("b.txt", "b\n");
    let code = agent.error_code(
        "stage-corrupt",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-corrupt-0001",
            "stateToken": opened["stateToken"],
            "paths": ["b.txt"],
        }),
    );
    assert_eq!(code, "receipt_unreadable");
    // 回执文件不能被覆盖，仓库也不能被写。
    assert_eq!(std::fs::read(&corrupt).unwrap(), b"{ not a receipt");
    let status = git(&fixture.repo, &fixture.config, &["status", "--porcelain"]);
    assert!(status.contains("b.txt"));
    assert!(!status.lines().any(|line| line.starts_with("A ")));

    let query = agent.call(
        "receipt-corrupt",
        "receipt",
        json!({ "repo": repo, "operationId": "op-corrupt-0001" }),
    );
    assert_eq!(query["ok"], json!(false));
    assert_eq!(query["error"]["code"], json!("receipt_unreadable"));
}

#[test]
fn receipts_survive_reconnect_and_registered_ones_stay_pending() {
    let fixture = Fixture::new("reconnect");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let repo = fixture.repo_str();

    let head = {
        let mut agent = fixture.agent();
        open(&mut agent, &repo);
        fixture.write("b.txt", "b\n");
        let state = agent.ok("status-before-stage", "status", json!({ "repo": repo }));
        let staged = agent.ok(
            "stage",
            "stage",
            json!({
                "repo": repo,
                "operationId": "op-reconnect-0001",
                "stateToken": state["stateToken"],
                "paths": ["b.txt"],
            }),
        );
        assert_eq!(staged["receipt"]["state"], json!("completed"));
        staged["receipt"]["head"].as_str().unwrap().to_string()
    };

    // 新进程、同一 Git 目录：回执仍然可查，且能核对到当时的 HEAD。
    let mut second = fixture.agent();
    open(&mut second, &repo);
    let receipt = second.ok(
        "receipt-after-restart",
        "receipt",
        json!({ "repo": repo, "operationId": "op-reconnect-0001" }),
    );
    assert_eq!(receipt["receipt"]["state"], json!("completed"));
    assert_eq!(receipt["receipt"]["head"], json!(head));

    // 人为留下一条 registered 回执：重连后只能查询，同一操作 ID 不能再写。
    let receipts = fixture.repo.join(".git/twiglane-agent-v2/receipts");
    let pending = receipts.join("op-pending-0001.json");
    let body = serde_json::json!({
        "operationId": "op-pending-0001",
        "repo": repo,
        "op": "stage",
        "requestDigest": "not-the-same-request",
        "state": "registered",
        "generation": 1,
        "atMs": 1,
    });
    std::fs::write(&pending, serde_json::to_vec(&body).unwrap()).unwrap();
    let query = second.ok(
        "receipt-pending",
        "receipt",
        json!({ "repo": repo, "operationId": "op-pending-0001" }),
    );
    assert_eq!(query["receipt"]["state"], json!("registered"));

    let token = second.ok("status-1", "status", json!({ "repo": repo }))["stateToken"]
        .as_str()
        .unwrap()
        .to_string();
    let code = second.error_code(
        "stage-pending",
        "stage",
        json!({
            "repo": repo,
            "operationId": "op-pending-0001",
            "stateToken": token,
            "paths": ["b.txt"],
        }),
    );
    assert_eq!(code, "operation_conflict");
}

#[test]
fn linked_worktrees_are_listed_and_removable_from_the_agent() {
    let fixture = Fixture::new("worktree");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    let linked = base.join("linked");
    let linked_str = linked.to_string_lossy().into_owned();
    git(
        &fixture.repo,
        &fixture.config,
        &["worktree", "add", &linked_str, "-b", "linked-branch"],
    );

    let mut agent = fixture.agent();
    let opened_main = open(&mut agent, &fixture.repo_str());
    let overview = agent.ok(
        "worktrees",
        "worktrees",
        json!({ "repo": fixture.repo_str(), "paths": [fixture.repo_str()] }),
    )["worktrees"]
        .clone();
    let items = overview["items"].as_array().unwrap();
    assert!(items.iter().any(|item| item["path"] == json!(linked_str)));

    // 附属工作区自己的会话才能删除它；主工作区始终拒绝。
    let mut second = fixture.agent();
    let opened_linked = open(&mut second, &linked_str);
    let removed = second.ok(
        "worktree-remove",
        "worktreeRemove",
        json!({
            "repo": linked_str,
            "operationId": "op-worktree-remove-1",
            "stateToken": opened_linked["stateToken"],
            "force": true,
        }),
    );
    assert_eq!(removed["receipt"]["state"], json!("completed"));
    assert!(!linked.exists());
    let receipt = second.ok(
        "removed-worktree-receipt",
        "receipt",
        json!({ "repo": linked_str, "operationId": "op-worktree-remove-1" }),
    );
    assert_eq!(receipt["receipt"], removed["receipt"]);

    let refused = agent.error_code(
        "worktree-remove-main",
        "worktreeRemove",
        json!({
            "repo": fixture.repo_str(),
            "operationId": "op-worktree-remove-2",
            "stateToken": opened_main["stateToken"],
            "force": true,
        }),
    );
    assert_eq!(refused, "not_worktree");
}

#[test]
fn cancel_reports_unknown_targets_and_leaves_the_repository_usable() {
    let fixture = Fixture::new("cancel");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let unknown = agent.ok("cancel-1", "cancel", json!({ "targetId": "never-issued" }));
    assert_eq!(unknown["cancelled"], json!(false));

    // 取消一个已经结束的请求只是标记失败：仓库仍可读。
    let history = agent.ok("history-1", "history", json!({ "repo": repo }));
    assert!(!history["page"]["commits"].as_array().unwrap().is_empty());
    let late = agent.ok("cancel-2", "cancel", json!({ "targetId": "history-1" }));
    assert_eq!(late["cancelled"], json!(false));
    let again = agent.ok("history-2", "history", json!({ "repo": repo }));
    assert_eq!(again["page"]["state"], json!("ok"));
}

#[test]
fn every_advertised_capability_has_a_handler() {
    let fixture = Fixture::new("capabilities");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let hello = agent.ok("hello-1", "hello", json!({ "client": "test" }));
    let capabilities = hello["capabilities"].as_array().unwrap().clone();
    // 能力面不能多报：每个声明过的 op 都必须有分派分支，缺字段时应答 invalid_request 一类错误，
    // 而不是 unsupported_op。
    for (index, capability) in capabilities.iter().enumerate() {
        let op = capability.as_str().expect("能力名必须是字符串");
        let response = agent.call(
            &format!("cap-{index}"),
            op,
            json!({ "repo": opened["repo"] }),
        );
        if response["ok"] == json!(true) {
            // 少数读取（如 status）可以只靠仓库标识完成，这同样说明有分派分支。
            continue;
        }
        assert_ne!(
            response["error"]["code"],
            json!("unsupported_op"),
            "{op} 已声明为能力但未实现"
        );
    }
    assert!(capabilities.contains(&json!("worktreeRemove")));
}

#[test]
fn the_window_read_entries_track_branches_tags_and_commit_membership() {
    let fixture = Fixture::new("read-parity");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    let bare = base.join("remote.git");
    git(&base, &fixture.config, &["init", "--bare", "remote.git"]);
    let bare_str = bare.to_string_lossy().into_owned();
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", &bare_str]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    // feature 推上去后从远端删掉：本地仍配置上游，跟踪信息必须是 gone。
    git(&fixture.repo, &fixture.config, &["checkout", "-b", "feature"]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "feature"]);
    git(&fixture.repo, &fixture.config, &["checkout", "main"]);
    git(&fixture.repo, &fixture.config, &["push", "origin", "--delete", "feature"]);
    fixture.write("b.txt", "b\n");
    fixture.commit_all("local ahead");
    git(&fixture.repo, &fixture.config, &["fetch", "--prune", "origin"]);

    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let tracking = agent.ok("tracking-1", "branchTracking", json!({ "repo": repo }))["branchTracking"]
        .clone();
    let branches = tracking["branches"].as_array().unwrap();
    let main = branches
        .iter()
        .find(|item| item["name"] == json!("main"))
        .expect("main 必须在跟踪信息里");
    assert_eq!(main["upstream"], json!("origin/main"));
    assert_eq!(main["ahead"], json!(1), "本地比 origin/main 多一个提交");
    assert_eq!(main["behind"], json!(0));
    assert_eq!(main["gone"], json!(false));
    let feature = branches
        .iter()
        .find(|item| item["name"] == json!("feature"))
        .expect("feature 必须在跟踪信息里");
    assert_eq!(feature["gone"], json!(true), "远程分支已删除，跟踪引用是 gone");

    let state = agent.ok("branch-state-1", "branchState", json!({ "repo": repo }))["branchState"]
        .clone();
    assert_eq!(state["snapshot"]["branch"]["name"], json!("main"));
    assert!(state["branches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["name"] == json!("feature")));

    // 远端标签是 ls-remote 的结果，与本地标签分开读。
    git(&fixture.repo, &fixture.config, &["tag", "v-parity"]);
    git(&fixture.repo, &fixture.config, &["push", "origin", "v-parity"]);
    let remote_tags = agent.ok(
        "tag-remote-1",
        "tagRemoteState",
        json!({ "repo": repo, "remote": "origin" }),
    )["tagRemoteState"]
        .clone();
    assert!(remote_tags
        .as_array()
        .unwrap()
        .iter()
        .any(|tag| tag["name"] == json!("v-parity")));

    // 含该提交的分支：当前分支命中，远端跟踪分支也算一条。
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();
    let membership = agent.ok(
        "commit-branches-1",
        "commitBranches",
        json!({ "repo": repo, "oid": head }),
    )["commitBranches"]
        .clone();
    assert_eq!(membership["current"], json!("main"));
    let containing = membership["branches"].as_array().unwrap();
    assert!(containing
        .iter()
        .any(|item| item["name"] == json!("main") && item["current"] == json!(true)));
    assert_eq!(membership["total"], json!(1), "只有 main 还指向这个新提交：{membership}");

    // 更早的提交同时被 main 与 feature 包含：清单不能只看当前分支。
    let first = git(
        &fixture.repo,
        &fixture.config,
        &["rev-list", "--max-parents=0", "HEAD"],
    )
    .trim()
    .to_string();
    let older = agent.ok(
        "commit-branches-2",
        "commitBranches",
        json!({ "repo": repo, "oid": first }),
    )["commitBranches"]
        .clone();
    let older_branches = older["branches"].as_array().unwrap();
    assert!(older_branches
        .iter()
        .any(|item| item["name"] == json!("main")));
    assert!(
        older_branches
            .iter()
            .any(|item| item["name"] == json!("feature")),
        "更早的提交也被 feature 包含：{older}"
    );

    let diff = agent.ok(
        "compare-file-1",
        "compareFileDiff",
        json!({ "repo": repo, "base": first, "head": head, "path": "b.txt" }),
    )["compareFileDiff"]
        .clone();
    assert_eq!(diff["path"], json!("b.txt"));
    assert!(
        diff["lines"].as_array().unwrap().iter().any(|line| {
            line["kind"] == json!("add") && line["text"].as_str().unwrap_or_default().contains("b")
        }),
        "新增行必须来自真实差异：{diff}"
    );

    // 空 base 表示与空树比较：历史多选的最早提交没有父提交。
    let from_empty = agent.ok(
        "compare-file-2",
        "compareFileDiff",
        json!({ "repo": repo, "base": "", "head": head, "path": "a.txt" }),
    )["compareFileDiff"]
        .clone();
    assert!(from_empty["lines"]
        .as_array()
        .unwrap()
        .iter()
        .any(|line| line["kind"] == json!("add")));
}

#[test]
fn upstream_and_remote_branch_writes_go_through_shared_sync() {
    let fixture = Fixture::new("upstream");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    let bare = base.join("remote.git");
    git(&base, &fixture.config, &["init", "--bare", "remote.git"]);
    let bare_str = bare.to_string_lossy().into_owned();
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", &bare_str]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    // work 已推到远端，但刻意清掉本地上游配置：这正是「关联上游」要处理的状态。
    git(&fixture.repo, &fixture.config, &["checkout", "-b", "work"]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "work"]);
    git(&fixture.repo, &fixture.config, &["branch", "--unset-upstream"]);
    // 别人往远端推一条新分支：fetchBranches 之后本地应出现 origin/distant。
    let other = base.join("other");
    git(&base, &fixture.config, &["clone", &bare_str, "other"]);
    git(&other, &fixture.config, &["checkout", "-b", "distant"]);
    std::fs::write(other.join("d.txt"), "d\n").unwrap();
    git(&other, &fixture.config, &["add", "-A"]);
    git(&other, &fixture.config, &["commit", "-m", "distant"]);
    git(&other, &fixture.config, &["push", "origin", "distant"]);

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let fetched = agent.ok(
        "fetch-branches-1",
        "fetchBranches",
        json!({
            "repo": repo,
            "operationId": "op-fetch-branches-1",
            "stateToken": opened["stateToken"],
        }),
    );
    assert_eq!(fetched["receipt"]["state"], json!("completed"));
    assert!(
        fetched["branches"]["branches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["name"] == json!("origin/distant")),
        "fetch 之后必须能看到远端跟踪分支：{fetched}"
    );

    // 关联上游：桌面端会带空远程名，由共享实现按现有远程决定。
    let associated = agent.ok(
        "associate-1",
        "associateUpstream",
        json!({
            "repo": repo,
            "operationId": "op-associate-upstream-1",
            "stateToken": token_of(&fetched),
            "remote": "",
        }),
    );
    assert_eq!(associated["receipt"]["state"], json!("completed"));
    assert_eq!(associated["snapshot"]["branch"]["upstream"], json!("origin/work"));

    // 改成另一条已有的远程分支：branch.<name>.merge 必须真的被改写。
    let switched = agent.ok(
        "set-upstream-1",
        "setUpstream",
        json!({
            "repo": repo,
            "operationId": "op-set-upstream-1",
            "stateToken": token_of(&associated),
            "upstream": "origin/main",
        }),
    );
    assert_eq!(
        switched["branches"]["snapshot"]["branch"]["upstream"],
        json!("origin/main")
    );
    let merge_ref = git(
        &fixture.repo,
        &fixture.config,
        &["config", "--get", "branch.work.merge"],
    );
    assert_eq!(merge_ref.trim(), "refs/heads/main");

    // 删除远端分支：远端真的少了一条，本地跟踪引用同步消失。
    let deleted = agent.ok(
        "delete-remote-1",
        "deleteRemoteBranch",
        json!({
            "repo": repo,
            "operationId": "op-delete-remote-branch-1",
            "stateToken": token_of(&switched),
            "remote": "origin",
            "name": "distant",
            "confirm": true,
        }),
    );
    assert_eq!(deleted["receipt"]["state"], json!("completed"));
    let remote_heads = git(
        &base,
        &fixture.config,
        &["--git-dir", "remote.git", "branch", "--list"],
    );
    assert!(
        !remote_heads.contains("distant"),
        "远端分支应已删除：{remote_heads}"
    );
    assert!(!deleted["branches"]["branches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["name"] == json!("origin/distant")));
}

#[test]
fn cancel_stops_an_in_flight_fetch_and_leaves_the_result_unknown() {
    let fixture = Fixture::new("cancel-fetch");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    // 本机就能构造的「在途远程命令」：ext:: 传输先建标记文件再挂住 30 秒，
    // 不依赖弱网或外部主机，慢远端的行为是确定性的。
    let script = base.join("slow-remote.sh");
    let marker = base.join("remote-started");
    let body = format!(
        "#!/bin/sh\ntouch \"{}\"\nsleep 30\n",
        marker.to_string_lossy().replace('\\', "/")
    );
    std::fs::write(&script, body).unwrap();
    git(
        &fixture.repo,
        &fixture.config,
        &["config", "protocol.ext.allow", "always"],
    );
    let script = script.to_string_lossy().replace('\\', "/").replace('%', "%%").replace(' ', "% ");
    let url = format!("ext::sh {script}");
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", &url]);

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    agent.send(
        "fetch-slow",
        "fetch",
        json!({
            "repo": repo,
            "operationId": "op-fetch-slow-1",
            "stateToken": opened["stateToken"],
        }),
    );
    // 等到远程命令真的启动：只有这时取消才证明「能中止在途传输」。
    let mut started = false;
    for _ in 0..300 {
        if marker.exists() {
            started = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(started, "远程命令没有启动，用例无法证明取消生效");

    let cancelled = agent.ok("cancel-fetch", "cancel", json!({ "targetId": "fetch-slow" }));
    assert_eq!(cancelled["cancelled"], json!(true));
    assert_eq!(
        cancelled["remoteStopped"],
        json!(true),
        "访问远程的请求必须同时停掉共享 sync 层的远程命令"
    );

    let response = agent.read_id("fetch-slow");
    assert_eq!(response["ok"], json!(false));
    assert_eq!(response["error"]["code"], json!("cancelled"));

    // 结果未知：回执是 pending，不是 failed；同一个 operationId 不能重发。
    let receipt = agent.ok(
        "receipt-slow",
        "receipt",
        json!({ "repo": repo, "operationId": "op-fetch-slow-1" }),
    );
    assert_eq!(receipt["receipt"]["state"], json!("pending"));
    assert_eq!(receipt["receipt"]["reason"], json!("cancelled"));
    let again = agent.error_code(
        "fetch-slow-again",
        "fetch",
        json!({
            "repo": repo,
            "operationId": "op-fetch-slow-1",
            "stateToken": opened["stateToken"],
        }),
    );
    assert_eq!(again, "operation_pending");

    // 取消之后仓库仍然可用：读取照常，工作树没被动过。
    let status = agent.ok("status-after-cancel", "status", json!({ "repo": repo }));
    assert_eq!(status["snapshot"]["branch"]["name"], json!("main"));
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(),
        "a\n"
    );
}

#[test]
fn worktree_remove_rejects_fields_it_does_not_understand() {
    let fixture = Fixture::new("worktree-fields");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    let linked = base.join("linked");
    let linked_str = linked.to_string_lossy().into_owned();
    git(
        &fixture.repo,
        &fixture.config,
        &["worktree", "add", &linked_str, "-b", "linked-branch"],
    );
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &linked_str);
    // 多带一个 path 说明调用方按本地命令的形状在调用：必须拒绝，而不是按当前工作树删除。
    let code = agent.error_code(
        "worktree-remove-extra",
        "worktreeRemove",
        json!({
            "repo": linked_str.clone(),
            "operationId": "op-worktree-remove-extra",
            "stateToken": opened["stateToken"],
            "force": true,
            "path": linked_str,
        }),
    );
    assert_eq!(code, "invalid_request");
    assert!(linked.exists(), "被拒绝的请求不能删掉工作区");
}

/// 共享行为清单：`tests/fixtures/remote-parity/scenarios.json` 是本地与远端共用的场景表，
/// 这里直接用它里面的期望值驱动真实 Git，改期望只改那一份。
#[test]
fn shared_parity_scenarios_drive_the_remote_agent() {
    let raw: Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/remote-parity/scenarios.json"
    ))
    .expect("共享场景清单必须是合法 JSON");
    let list = raw["scenarios"].as_array().expect("scenarios 必须是数组").clone();
    let find = |id: &str| {
        list.iter()
            .find(|scenario| scenario["id"] == json!(id))
            .unwrap_or_else(|| panic!("共享场景清单缺少 {id}"))
            .clone()
    };

    // 场景一：冲突合并必须挡住完成，直到冲突被显式解决。
    let scenario = find("merge-conflict-resolve");
    let expect = &scenario["expect"];
    let conflict_path = expect["conflictPath"].as_str().unwrap().to_string();
    let resolved_content = expect["resolvedContent"].as_str().unwrap().to_string();
    let blocked_before = expect["blockedBeforeResolve"].as_bool().unwrap();
    let increment = expect["commitCountIncrement"].as_u64().unwrap();

    let fixture = Fixture::new("parity-merge");
    fixture.init();
    fixture.write("a.txt", "base\n");
    fixture.commit_all("base");
    git(&fixture.repo, &fixture.config, &["checkout", "-b", "side"]);
    fixture.write("a.txt", "side\n");
    fixture.commit_all("side");
    git(&fixture.repo, &fixture.config, &["checkout", "main"]);
    fixture.write("a.txt", "main\n");
    fixture.commit_all("main");
    let before: u64 = git(&fixture.repo, &fixture.config, &["rev-list", "--count", "HEAD"])
        .trim()
        .parse()
        .unwrap();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let started = agent.ok(
        "parity-merge-start",
        "mergeStart",
        json!({
            "repo": repo,
            "operationId": "op-parity-merge-start",
            "stateToken": opened["stateToken"],
            "source": "side",
        }),
    );
    assert_eq!(started["merge"]["conflicts"][0]["path"], json!(conflict_path));
    assert_eq!(started["merge"]["canContinue"], json!(false));
    let blocked = agent.call(
        "parity-merge-complete-early",
        "mergeComplete",
        json!({
            "repo": repo,
            "operationId": "op-parity-merge-complete-early",
            "stateToken": token_of(&started),
            "message": "merge side",
        }),
    );
    assert_eq!(
        blocked["ok"],
        json!(!blocked_before),
        "冲突未解决时不应完成合并：{blocked}"
    );
    let resolved = agent.ok(
        "parity-resolve",
        "resolveConflict",
        json!({
            "repo": repo,
            "operationId": "op-parity-resolve",
            "stateToken": token_of(&started),
            "path": conflict_path.clone(),
            "choice": "ours",
        }),
    );
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join(&conflict_path))
            .unwrap()
            .trim(),
        resolved_content,
        "冲突解决后的文件内容必须是被选中的那一侧"
    );
    let completed = agent.ok(
        "parity-merge-complete",
        "mergeComplete",
        json!({
            "repo": repo,
            "operationId": "op-parity-merge-complete",
            "stateToken": token_of(&resolved),
            "message": "merge side",
        }),
    );
    assert!(!completed["merge"]["oid"].as_str().unwrap().is_empty());
    let after: u64 = git(&fixture.repo, &fixture.config, &["rev-list", "--count", "HEAD"])
        .trim()
        .parse()
        .unwrap();
    assert_eq!(after, before + increment, "合并必须真的产生一个提交");

    // 场景二：stash 保存、应用、删除往返不丢改动。
    let scenario = find("stash-round-trip");
    let expect = &scenario["expect"];
    let message = expect["message"].as_str().unwrap().to_string();
    let changed_file = expect["changedFile"].as_str().unwrap().to_string();
    let restored_line = expect["restoredLine"].as_str().unwrap().to_string();
    let records_after_delete = expect["recordsAfterDelete"].as_u64().unwrap();

    let fixture = Fixture::new("parity-stash");
    fixture.init();
    fixture.write(&changed_file, "a\n");
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    fixture.write(&changed_file, "a\nchange\n");
    let state = agent.ok("parity-status", "status", json!({ "repo": repo }));
    let saved = agent.ok(
        "parity-stash-save",
        "stashSave",
        json!({
            "repo": repo,
            "operationId": "op-parity-stash-save",
            "stateToken": state["stateToken"],
            "includeUntracked": true,
            "message": message,
        }),
    );
    let records = saved["stash"]["state"]["records"].as_array().unwrap();
    assert_eq!(records.len(), 1, "保存后应有一条 stash 记录");
    let oid = records[0]["oid"].as_str().unwrap().to_string();
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join(&changed_file)).unwrap(),
        "a\n",
        "stash 保存后工作树必须回到已提交内容"
    );
    let applied = agent.ok(
        "parity-stash-apply",
        "stashApply",
        json!({
            "repo": repo,
            "operationId": "op-parity-stash-apply",
            "stateToken": token_of(&saved),
            "oid": oid,
        }),
    );
    assert!(
        std::fs::read_to_string(fixture.repo.join(&changed_file))
            .unwrap()
            .contains(&restored_line),
        "应用 stash 后改动必须回到工作树"
    );
    assert!(applied["stash"]["snapshot"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["path"] == json!(changed_file)));
    let removed = agent.ok(
        "parity-stash-delete",
        "stashDelete",
        json!({
            "repo": repo,
            "operationId": "op-parity-stash-delete",
            "stateToken": token_of(&applied),
            "oid": oid,
            "confirm": true,
        }),
    );
    assert_eq!(
        removed["stash"]["records"].as_array().unwrap().len() as u64,
        records_after_delete
    );

    // 场景三：附属工作区可列出并只由自己删除，主工作区始终拒绝。
    let scenario = find("worktree-add-remove");
    let expect = &scenario["expect"];
    let linked_branch = expect["linkedBranch"].as_str().unwrap().to_string();
    let listed_count = expect["listedCount"].as_u64().unwrap();
    let refusal = expect["mainRefusalCode"].as_str().unwrap().to_string();

    let fixture = Fixture::new("parity-worktree");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    let linked = base.join("parity-linked");
    let linked_str = linked.to_string_lossy().into_owned();
    git(
        &fixture.repo,
        &fixture.config,
        &["worktree", "add", &linked_str, "-b", &linked_branch],
    );
    let mut main_agent = fixture.agent();
    let opened_main = open(&mut main_agent, &fixture.repo_str());
    let overview = main_agent.ok(
        "parity-worktrees",
        "worktrees",
        json!({ "repo": fixture.repo_str(), "paths": [fixture.repo_str()] }),
    )["worktrees"]
        .clone();
    assert_eq!(
        overview["items"].as_array().unwrap().len() as u64,
        listed_count,
        "两棵工作树都要出现在同一份总览里"
    );
    assert!(overview["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["path"] == json!(linked_str.clone())));

    let mut linked_agent = fixture.agent();
    let opened_linked = open(&mut linked_agent, &linked_str);
    let removed_worktree = linked_agent.ok(
        "parity-worktree-remove",
        "worktreeRemove",
        json!({
            "repo": linked_str.clone(),
            "operationId": "op-parity-worktree-remove",
            "stateToken": opened_linked["stateToken"],
            "force": true,
        }),
    );
    assert_eq!(removed_worktree["receipt"]["state"], json!("completed"));
    assert!(!linked.exists(), "附属工作区应被真的删除");

    let refused = main_agent.error_code(
        "parity-worktree-remove-main",
        "worktreeRemove",
        json!({
            "repo": fixture.repo_str(),
            "operationId": "op-parity-worktree-remove-main",
            "stateToken": opened_main["stateToken"],
            "force": true,
        }),
    );
    assert_eq!(refused, refusal, "主工作区不能删除自己");

    // 场景四：文件树、正文分页与保存回执（T3）。
    let scenario = find("file-tree-edit-version");
    let expect = &scenario["expect"];
    let file_name = expect["fileName"].as_str().unwrap().to_string();
    let page_lines = expect["pageLines"].as_u64().unwrap() as usize;
    let first_line = expect["firstLine"].as_str().unwrap().to_string();
    let saved_line = expect["savedLine"].as_str().unwrap().to_string();
    let stale_code = expect["staleSaveCode"].as_str().unwrap().to_string();
    let receipt_state = expect["receiptState"].as_str().unwrap().to_string();

    let fixture = Fixture::new("parity-io");
    fixture.init();
    fixture.write(&file_name, "alpha\nsecond\n");
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();

    let tree = agent.ok(
        "parity-io-dir",
        "directory",
        json!({ "repo": repo, "relative": "" }),
    );
    // directory 只列一层：仓库根下应当出现该文件的顶层目录。
    let top = file_name.split('/').next().unwrap_or_default().to_string();
    assert!(tree["directory"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["name"] == json!(top)));

    let page = agent.ok(
        "parity-io-page",
        "fileContent",
        json!({ "repo": repo, "relative": file_name, "offset": 0, "limit": page_lines }),
    );
    assert_eq!(
        page["content"]["lines"].as_array().unwrap().len(),
        page_lines,
        "每页行数必须按 limit 生效"
    );
    assert_eq!(page["content"]["lines"][0], json!(first_line));
    assert_eq!(page["content"]["hasMore"], json!(true));

    let snapshot = agent.ok(
        "parity-io-snapshot",
        "editSnapshot",
        json!({ "repo": repo, "relative": file_name }),
    );
    let digest = snapshot["edit"]["digest"].as_str().unwrap().to_string();
    let stale = agent.error_code(
        "parity-io-stale",
        "editSave",
        json!({
            "repo": repo,
            "operationId": "op-parity-io-stale",
            "stateToken": token,
            "path": file_name,
            "expectedDigest": "0".repeat(64),
            "content": "nope\n",
        }),
    );
    assert_eq!(stale, stale_code);
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join(&file_name)).unwrap(),
        "alpha\nsecond\n",
        "版本不符时不能覆盖文件"
    );
    let saved = agent.ok(
        "parity-io-save",
        "editSave",
        json!({
            "repo": repo,
            "operationId": "op-parity-io-save",
            "stateToken": token,
            "path": file_name,
            "expectedDigest": digest,
            "content": format!("{first_line}\n{saved_line}\n"),
        }),
    );
    assert_eq!(saved["receipt"]["state"], json!(receipt_state));
    assert!(std::fs::read_to_string(fixture.repo.join(&file_name))
        .unwrap()
        .contains(&saved_line));

    // 场景五：远端 PTY 往返（T3）。
    let scenario = find("remote-pty-round-trip");
    let expect = &scenario["expect"];
    let echoed = expect["echoed"].as_str().unwrap().to_string();
    let resize_rows = expect["resizeRows"].as_u64().unwrap();
    let unknown_code = expect["unknownCode"].as_str().unwrap().to_string();

    let mut agent = Agent::start_with(&fixture.state, &fixture.config, &[("SHELL", "/bin/sh")]);
    open(&mut agent, &repo);
    let profiles = agent.ok("parity-pty-profiles", "terminalProfiles", json!({ "repo": repo }));
    assert!(!profiles["profiles"].as_array().unwrap().is_empty());
    let profile = pty_fixture_profile(&profiles);
    let created = agent.ok(
        "parity-pty-create",
        "terminalCreate",
        json!({ "repo": repo, "profile": profile }),
    );
    let session = created["terminal"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    pty_fixture_ready(&mut agent, &repo, &session);
    agent.ok(
        "parity-pty-input",
        "terminalInput",
        json!({ "repo": repo, "sessionId": session, "data": pty_fixture_echo(&echoed) }),
    );
    let mut replayed = false;
    for _ in 0..100 {
        let attached = agent.ok(
            "parity-pty-attach",
            "terminalAttach",
            json!({ "repo": repo, "sessionId": session }),
        );
        if attached["terminal"]["output"]
            .as_str()
            .unwrap()
            .contains(&echoed)
        {
            replayed = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(replayed, "PTY 重放必须包含刚输入命令的输出");
    let resized = agent.ok(
        "parity-pty-resize",
        "terminalResize",
        json!({ "repo": repo, "sessionId": session, "rows": resize_rows, "cols": 100 }),
    );
    assert_eq!(resized["rows"], json!(resize_rows));
    let closed = agent.ok(
        "parity-pty-close",
        "terminalClose",
        json!({ "repo": repo, "sessionId": session }),
    );
    assert_eq!(closed["closed"], json!(true));
    let unknown = agent.error_code(
        "parity-pty-attach-closed",
        "terminalAttach",
        json!({ "repo": repo, "sessionId": session }),
    );
    assert_eq!(unknown, unknown_code);
}

// ---------- T3：文件树、正文、搜索、文档与保存回执 ----------

/// 文件树 / 正文 / 路径搜索 / 全文搜索必须返回与桌面同名的 DTO，
/// 并且按当前文件与当前页读取，二进制内容不冒充文本。
#[test]
fn file_tree_content_and_search_reuse_the_local_dtos() {
    let fixture = Fixture::new("io-read");
    fixture.init();
    fixture.write("notes/a.txt", "alpha\nneedle here\nthird\n");
    fixture.write("notes/b.txt", "beta\n");
    std::fs::create_dir_all(fixture.repo.join("assets")).unwrap();
    std::fs::write(fixture.repo.join("assets/logo.png"), [0x89, b'P', b'N', b'G', 0, 1, 2]).unwrap();
    fixture.commit_all("init");
    fixture.write("notes/a.txt", "alpha\nneedle here\nthird\nfourth\n");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let tree = agent.ok("io-dir", "directory", json!({ "repo": repo, "relative": "" }));
    let entries = tree["directory"]["entries"].as_array().unwrap();
    assert!(entries
        .iter()
        .any(|entry| entry["name"] == json!("notes") && entry["kind"] == json!("directory")));
    assert_eq!(tree["directory"]["generation"], opened["generation"]);

    let first = agent.ok(
        "io-file",
        "fileContent",
        json!({ "repo": repo, "relative": "notes/a.txt", "offset": 0, "limit": 2 }),
    );
    assert_eq!(first["content"]["kind"], json!("text"));
    assert_eq!(first["content"]["lines"], json!(["alpha", "needle here"]));
    assert_eq!(first["content"]["hasMore"], json!(true));
    assert!(
        first["content"]["version"].as_str().is_some(),
        "正文必须带内容版本：{first}"
    );
    let next = first["content"]["nextOffset"].as_u64().unwrap();
    assert_eq!(next, 2);

    let second = agent.ok(
        "io-file-2",
        "fileContent",
        json!({ "repo": repo, "relative": "notes/a.txt", "offset": next, "limit": 2 }),
    );
    assert_eq!(second["content"]["lines"], json!(["third", "fourth"]));
    assert_eq!(second["content"]["hasMore"], json!(false));

    // 二进制文件不进文本页：类型必须明确，而不是给一段替换字符。
    let png = agent.ok(
        "io-png",
        "fileContent",
        json!({ "repo": repo, "relative": "assets/logo.png" }),
    );
    assert_ne!(png["content"]["kind"], json!("text"));
    assert!(png["content"]["lines"].as_array().unwrap().is_empty());

    let paths = agent.ok("io-path", "pathSearch", json!({ "repo": repo, "query": "b.txt" }));
    assert!(paths["search"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["path"] == json!("notes/b.txt")));

    let text = agent.ok(
        "io-text",
        "contentSearch",
        json!({ "repo": repo, "query": "needle", "scope": { "kind": "repository" } }),
    );
    assert!(
        text["search"]["matches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|hit| hit["path"] == json!("notes/a.txt") && hit["line"] == json!(2)),
        "全文搜索必须给出行号：{text}"
    );

    // 审阅令牌只对当前内容给出 token，并带上内容版本。
    let review = agent.ok(
        "io-review",
        "reviewToken",
        json!({ "repo": repo, "relative": "notes/a.txt" }),
    );
    assert_eq!(review["token"]["state"], json!("current"));
    assert!(review["token"]["contentVersion"].as_str().is_some());
}

/// 1x1 透明 PNG：资源预览必须真的能识别成图片，而不是「二进制」。
const ONE_PIXEL_PNG: [u8; 67] = [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
];

/// 资源预览、Markdown 来源与文档内嵌资源：同一份 `git::preview`/`git::document` 实现，
/// 版本不符按 stale 拒绝，外链只放行 http(s)。
#[test]
fn previews_and_markdown_sources_reuse_the_local_dtos() {
    let fixture = Fixture::new("io-document");
    fixture.init();
    fixture.write("README.md", "# Title\n\n![logo](assets/logo.png)\n");
    std::fs::create_dir_all(fixture.repo.join("assets")).unwrap();
    std::fs::write(fixture.repo.join("assets/logo.png"), ONE_PIXEL_PNG).unwrap();
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let preview = agent.ok(
        "io-preview",
        "filePreview",
        json!({
            "repo": repo,
            "source": { "revision": "HEAD", "path": "assets/logo.png" },
        }),
    );
    assert_eq!(preview["preview"]["kind"], json!("image"));
    assert!(preview["preview"]["dataUrl"]
        .as_str()
        .unwrap()
        .starts_with("data:image/png"));

    let document = agent.ok(
        "io-doc",
        "document",
        json!({
            "repo": repo,
            "source": { "revision": "HEAD", "path": "README.md" },
            "mode": "document",
        }),
    );
    assert_eq!(document["document"]["kind"], json!("text"));
    let version = document["document"]["version"].as_str().unwrap().to_string();
    assert!(document["document"]["text"]
        .as_str()
        .unwrap()
        .contains("Title"));

    // 预期版本不符：必须拒绝，而不是把另一份内容当成这一份。
    let stale = agent.error_code(
        "io-doc-stale",
        "document",
        json!({
            "repo": repo,
            "source": { "revision": "HEAD", "path": "README.md" },
            "mode": "source",
            "expectedVersion": "0".repeat(64),
        }),
    );
    assert_eq!(stale, "stale");

    // 源码模式按页读取，仍然带同一个版本。
    let source = agent.ok(
        "io-doc-source",
        "document",
        json!({
            "repo": repo,
            "source": { "revision": "HEAD", "path": "README.md" },
            "mode": "source",
            "expectedVersion": version,
            "limit": 1,
        }),
    );
    assert_eq!(source["document"]["kind"], json!("text"));
    assert_eq!(source["document"]["lines"].as_array().unwrap().len(), 1);

    // 文档内嵌资源走同一份资源预览 DTO。
    let resource = agent.ok(
        "io-doc-resource",
        "documentResource",
        json!({
            "repo": repo,
            "source": { "revision": "HEAD", "path": "assets/logo.png" },
        }),
    );
    assert_eq!(resource["resource"]["kind"], json!("image"));

    // 外链图片只接受 http(s)：本机路径与其它协议一律拒绝。
    let refused = agent.error_code(
        "io-remote-image",
        "documentRemoteImage",
        json!({ "repo": repo, "url": "file:///etc/passwd" }),
    );
    assert_eq!(refused, "document_url");
}

/// 保存必须带预期内容版本：版本不符时一个字都不写；吻合时留 completed 回执，
/// 同一 operationId 重放只回原回执。
#[test]
fn a_large_file_preview_requires_the_file_reply_budget() {
    let fixture = Fixture::new("io-large-bitmap");
    fixture.init();
    let width = 1024_u32;
    let height = 1024_u32;
    let pixels = width * height * 3;
    let size = 54 + pixels;
    let mut bmp = vec![0; size as usize];
    bmp[..2].copy_from_slice(b"BM");
    bmp[2..6].copy_from_slice(&size.to_le_bytes());
    bmp[10..14].copy_from_slice(&54_u32.to_le_bytes());
    bmp[14..18].copy_from_slice(&40_u32.to_le_bytes());
    bmp[18..22].copy_from_slice(&width.to_le_bytes());
    bmp[22..26].copy_from_slice(&height.to_le_bytes());
    bmp[26..28].copy_from_slice(&1_u16.to_le_bytes());
    bmp[28..30].copy_from_slice(&24_u16.to_le_bytes());
    bmp[34..38].copy_from_slice(&pixels.to_le_bytes());
    std::fs::write(fixture.repo.join("large.bmp"), bmp).unwrap();

    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    open(&mut agent, &repo);
    let mut fields = json!({ "repo": repo, "source": { "revision": "worktree", "path": "large.bmp" } });
    assert_eq!(agent.error_code("large-old", "filePreview", fields.clone()), "result_too_large");
    fields["largeFileResponse"] = json!(true);
    let result = agent.ok("large-new", "filePreview", fields);
    assert_eq!(result["preview"]["kind"], json!("image"));
    let data = result["preview"]["dataUrl"].as_str().unwrap();
    assert!(data.starts_with("data:image/bmp;base64,"));
    assert!(data.len() > 4 * 1024 * 1024);
}

#[test]
#[cfg(unix)]
fn file_edit_preserves_bom_crlf_and_unix_permissions() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new("edit-unix-format");
    fixture.init();
    let target = fixture.repo.join("note.txt");
    std::fs::write(&target, b"\xef\xbb\xbfalpha\r\nbeta\r\n").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o640)).unwrap();
    fixture.commit_all("init");
    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    let opened = open(&mut agent, &repo);
    let edit = agent.ok("unix-read", "editSnapshot", json!({"repo": repo, "relative": "note.txt"}));
    assert_eq!(edit["edit"]["bom"], json!(true));
    assert_eq!(edit["edit"]["lineEnding"], json!("crlf"));
    let saved = agent.ok("unix-save", "editSave", json!({
        "repo": repo, "stateToken": opened["stateToken"], "operationId": "op-unix-edit-format",
        "path": "note.txt", "expectedDigest": edit["edit"]["digest"], "content": "alpha\nupdated\n",
    }));
    assert_eq!(saved["receipt"]["state"], json!("completed"));
    assert_eq!(std::fs::read(&target).unwrap(), b"\xef\xbb\xbfalpha\r\nupdated\r\n");
    assert_eq!(std::fs::metadata(target).unwrap().permissions().mode() & 0o777, 0o640);
}

#[test]
#[cfg(unix)]
fn file_effects_survive_failed_status_refreshes_with_pending_receipts() {
    use std::os::unix::fs::PermissionsExt;

    for op in ["createEntry", "editSave"] {
        let fixture = Fixture::new("pending-file-post-write");
        fixture.init();
        if op == "editSave" {
            fixture.write("note.txt", "original\n");
            fixture.commit_all("init");
        }
        let marker = fixture.root.path().join("fail-post-write-status");
        std::fs::write(&marker, b"enabled").unwrap();
        let watch = fixture.repo.join("note.txt");
        let executable = fixture.root.path().join("git-with-failing-status");
        std::fs::write(&executable, r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = status ] && [ -f "$TWIGLANE_TEST_FAIL_STATUS" ] && [ -f "$TWIGLANE_TEST_FILE" ]; then
    if [ "$TWIGLANE_TEST_WRITE" = createEntry ] || grep -qx 'draft' "$TWIGLANE_TEST_FILE"; then
      echo 'injected failure after the file mutation' >&2
      exit 1
    fi
  fi
done
exec git "$@"
"#).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        let settings = fixture.state.join("twiglane/agent/v2/settings.json");
        {
            let mut agent = fixture.agent();
            open(&mut agent, &fixture.repo_str());
        }
        let mut data: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
        data["gitExecutable"] = json!(executable);
        std::fs::write(settings, data.to_string()).unwrap();
        let extra = [
            ("TWIGLANE_TEST_FAIL_STATUS", marker.to_str().unwrap()),
            ("TWIGLANE_TEST_FILE", watch.to_str().unwrap()),
            ("TWIGLANE_TEST_WRITE", op),
        ];
        let repo = fixture.repo_str();
        let operation_id = "op-file-post-write";
        let fields = {
            let mut agent = Agent::start_with(&fixture.state, &fixture.config, &extra);
            let opened = open(&mut agent, &repo);
            let mut fields = json!({
                "repo": repo, "operationId": operation_id, "stateToken": opened["stateToken"], "path": "note.txt",
            });
            if op == "editSave" {
                let edit = agent.ok("post-edit", "editSnapshot", json!({"repo": repo, "relative": "note.txt"}));
                fields["expectedDigest"] = edit["edit"]["digest"].clone();
                fields["content"] = json!("draft\n");
            } else {
                fields["kind"] = json!("file");
            }
            assert_eq!(agent.error_code("post-write", op, fields.clone()), "operation_pending");
            assert_eq!(std::fs::read(&watch).unwrap(), if op == "editSave" { b"draft\n".as_slice() } else { b"".as_slice() });
            fields
        };
        std::fs::remove_file(&marker).unwrap();
        let mut reconnected = Agent::start_with(&fixture.state, &fixture.config, &extra);
        open(&mut reconnected, &repo);
        let receipt = reconnected.ok("read-pending", "receipt", json!({"repo": repo, "operationId": operation_id}));
        assert_eq!(receipt["receipt"]["state"], json!("pending"));
        assert_eq!(receipt["receipt"]["reason"], json!("status_failed"));
        assert_eq!(reconnected.error_code("replay-pending", op, fields), "operation_pending");
    }
}

#[test]
fn saving_a_file_requires_the_expected_content_version() {
    let fixture = Fixture::new("io-save");
    fixture.init();
    fixture.write("notes/a.txt", "alpha\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();

    let snapshot = agent.ok(
        "io-edit",
        "editSnapshot",
        json!({ "repo": repo, "relative": "notes/a.txt" }),
    );
    assert_eq!(snapshot["edit"]["editable"], json!(true));
    let digest = snapshot["edit"]["digest"].as_str().unwrap().to_string();

    let stale = agent.error_code(
        "io-save-stale",
        "editSave",
        json!({
            "repo": repo,
            "operationId": "op-io-save-stale",
            "stateToken": token,
            "path": "notes/a.txt",
            "expectedDigest": "0".repeat(64),
            "content": "overwritten\n",
        }),
    );
    assert_eq!(stale, "edit_conflict");
    let rejected = agent.ok("read-conflict", "receipt", json!({"repo": repo, "operationId": "op-io-save-stale"}));
    assert_eq!(rejected["receipt"]["state"], json!("failed"));
    assert_eq!(rejected["receipt"]["reason"], json!("edit_conflict"));
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("notes/a.txt")).unwrap(),
        "alpha\n",
        "版本不符时不能覆盖原文件"
    );

    let saved = agent.ok(
        "io-save",
        "editSave",
        json!({
            "repo": repo,
            "operationId": "op-io-save-0001",
            "stateToken": token,
            "path": "notes/a.txt",
            "expectedDigest": digest,
            "content": "alpha\nsaved\n",
        }),
    );
    assert_eq!(saved["receipt"]["state"], json!("completed"));
    assert_eq!(saved["receipt"]["branch"], opened["snapshot"]["branch"]["name"]);
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("notes/a.txt")).unwrap(),
        "alpha\nsaved\n"
    );
    let new_digest = saved["edit"]["digest"].as_str().unwrap().to_string();
    assert_ne!(new_digest, digest, "保存后必须给出新的内容版本");
    // 回执可核实：同一个操作 ID 再查一次仍是 completed，并带新的 HEAD 解释。
    let receipt = agent.ok(
        "io-save-receipt",
        "receipt",
        json!({ "repo": repo, "operationId": "op-io-save-0001" }),
    );
    assert_eq!(receipt["receipt"]["state"], json!("completed"));
    assert_eq!(receipt["receipt"]["op"], json!("editSave"));

    let replay = agent.ok(
        "io-save-replay",
        "editSave",
        json!({
            "repo": repo,
            "operationId": "op-io-save-0001",
            // 重放必须逐字段相同（含 stateToken）：摘要不同就是另一个请求。
            "stateToken": token,
            "path": "notes/a.txt",
            "expectedDigest": digest,
            "content": "alpha\nsaved\n",
        }),
    );
    assert_eq!(replay["replayed"], json!(true));
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("notes/a.txt")).unwrap(),
        "alpha\nsaved\n",
        "重放不能再写一次"
    );
}

/// 目录与文件的创建、复制、移动、删除都走同一套写入顺序，并各自留下回执。
#[test]
fn folder_writes_create_copy_move_and_delete_leave_receipts() {
    let mut fixture = Fixture::new("io-folder");
    let named_repo = fixture.repo.with_file_name("repo 中文");
    std::fs::rename(&fixture.repo, &named_repo).unwrap();
    fixture.repo = named_repo;
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    let incoming = if cfg!(windows) { repo.replace('\\', "/") } else { repo.clone() };
    open(&mut agent, &incoming);
    let token = agent.ok("io-folder-open", "status", json!({ "repo": repo }))["stateToken"]
        .as_str()
        .unwrap()
        .to_string();

    let directory = agent.ok(
        "io-mkdir",
        "createEntry",
        json!({
            "repo": repo,
            "operationId": "op-io-mkdir-0001",
            "stateToken": token,
            "path": "docs",
            "kind": "directory",
        }),
    );
    assert!(fixture.repo.join("docs").is_dir());
    assert_eq!(directory["receipt"]["state"], json!("completed"));

    let created = agent.ok(
        "io-mkfile",
        "createEntry",
        json!({
            "repo": repo,
            "operationId": "op-io-mkfile-0001",
            "stateToken": token_of(&directory),
            "path": "docs/note.md",
            "kind": "file",
        }),
    );
    assert!(fixture.repo.join("docs/note.md").exists());
    assert!(created["snapshot"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["path"] == json!("docs/note.md")));

    let moved = agent.ok(
        "io-move",
        "moveEntry",
        json!({
            "repo": repo,
            "operationId": "op-io-move-0001",
            "stateToken": token_of(&created),
            "source": "docs/note.md",
            "target": "docs/moved.md",
        }),
    );
    assert!(!fixture.repo.join("docs/note.md").exists());
    assert!(fixture.repo.join("docs/moved.md").exists());

    let copied = agent.ok(
        "io-copy",
        "copyEntry",
        json!({
            "repo": repo,
            "operationId": "op-io-copy-0001",
            "stateToken": token_of(&moved),
            "source": "docs/moved.md",
            "target": "docs/copy.md",
        }),
    );
    assert!(fixture.repo.join("docs/copy.md").exists());

    // 显式永久删除：没有回收站时不谎报，也不隐式切换模式。
    let deleted = agent.ok(
        "io-delete",
        "deleteEntries",
        json!({
            "repo": repo,
            "operationId": "op-io-delete-0001",
            "stateToken": token_of(&copied),
            "relatives": ["docs/copy.md"],
            "permanent": true,
        }),
    );
    assert!(!fixture.repo.join("docs/copy.md").exists());
    assert_eq!(deleted["delete"]["deleted"], json!(["docs/copy.md"]));
    assert_eq!(deleted["receipt"]["state"], json!("completed"));
}

/// 路径越界必须被共享的路径校验挡住，不能因为走远端就放过 `..`。
#[test]
fn file_writes_stay_inside_the_worktree() {
    let fixture = Fixture::new("io-boundary");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let token = opened["stateToken"].as_str().unwrap().to_string();
    let code = agent.error_code(
        "io-escape",
        "editSave",
        json!({
            "repo": repo,
            "operationId": "op-io-escape-0001",
            "stateToken": token,
            "path": "../outside.txt",
            "expectedDigest": "0".repeat(64),
            "content": "x\n",
        }),
    );
    assert!(
        !code.is_empty(),
        "越界路径必须被拒绝，而不是写入工作树之外"
    );
    assert!(!fixture.root.path().join("outside.txt").exists());
}

// ---------- T3：远端变化事件 ----------

/// 变化事件带仓库键与单调序号，突发写入被合并，游标能对齐且不补发历史。
#[test]
fn change_events_carry_repo_and_merge_bursts() {
    let fixture = Fixture::new("io-events");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    assert_eq!(
        opened["watchDegraded"],
        json!(false),
        "本机夹具应能 watch：{opened}"
    );

    for index in 0..5 {
        fixture.write(&format!("burst-{index}.txt"), "x\n");
        std::thread::sleep(Duration::from_millis(10));
    }

    // 通知帧必须自己到达：不靠任何轮询请求，并且带仓库与序号。
    let frame = agent.read_event("change");
    assert_eq!(frame["repo"], json!(repo));
    let first_seq = frame["seq"].as_u64().expect("事件必须带序号");
    assert!(first_seq >= 1);

    let cursor = agent.ok("io-ev-cursor", "events", json!({ "repo": repo, "after": 0 }));
    assert_eq!(cursor["watchDegraded"], json!(false));
    let events = cursor["events"].as_array().unwrap();
    assert!(!events.is_empty(), "游标必须能读到已发生的失效事件");
    assert!(
        events.len() < 5,
        "一次突发写入必须被合并，实际 {} 条",
        events.len()
    );
    assert!(events
        .iter()
        .any(|event| event["seq"] == json!(first_seq)));
    for pair in events.windows(2) {
        assert!(
            pair[1]["seq"].as_u64().unwrap() > pair[0]["seq"].as_u64().unwrap(),
            "事件序号必须严格递增"
        );
    }

    let watermark = cursor["seq"].as_u64().unwrap();
    let drained = agent.ok(
        "io-ev-drained",
        "events",
        json!({ "repo": repo, "after": watermark }),
    );
    assert_eq!(drained["events"], json!([]));
    assert_eq!(drained["seq"], json!(watermark));
    // 未来的序号不补发历史：只说明当前水位。
    let ahead = agent.ok(
        "io-ev-ahead",
        "events",
        json!({ "repo": repo, "after": watermark + 10 }),
    );
    assert_eq!(ahead["events"], json!([]));
}

#[cfg(target_os = "linux")]
#[test]
fn repository_reads_do_not_invalidate_the_event_cursor() {
    let fixture = Fixture::new("read-watch");
    fixture.init();
    fixture.write("note.txt", "tracked\n");
    fixture.commit_all("initial");
    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    assert_eq!(open(&mut agent, &repo)["watchDegraded"], false);

    std::thread::sleep(Duration::from_millis(250));
    let start = agent.ok("cursor-before-reads", "events", json!({"repo":repo,"after":0}));
    let seq = start["seq"].as_u64().unwrap();
    agent.ok("status-read", "status", json!({"repo":repo}));
    agent.ok("file-read", "fileContent", json!({"repo":repo,"relative":"note.txt"}));
    std::thread::sleep(Duration::from_millis(1200));
    let result = agent.ok("cursor-after-reads", "events", json!({"repo":repo,"after":seq}));
    assert_eq!(result["seq"], seq, "reads produced worktree invalidations: {result}");
    assert_eq!(result["events"], json!([]));
}

/// watch 不可用时如实降级：没有事件，只有显式刷新能拿到新状态。
#[test]
fn watch_unavailable_degrades_to_explicit_refresh_only() {
    let fixture = Fixture::new("io-events-degraded");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let mut agent =
        Agent::start_with(&fixture.state, &fixture.config, &[("TWIGLANE_AGENT_DISABLE_WATCH", "1")]);
    let opened = open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    assert_eq!(opened["watchDegraded"], json!(true));

    fixture.write("after.txt", "x\n");
    std::thread::sleep(Duration::from_millis(200));
    let cursor = agent.ok("io-deg-cursor", "events", json!({ "repo": repo, "after": 0 }));
    assert_eq!(cursor["watchDegraded"], json!(true));
    assert_eq!(cursor["events"], json!([]));
    assert_eq!(cursor["seq"], json!(0));

    // 降级时唯一的状态路径是显式刷新：它仍然要看到新文件。
    let state = agent.ok("io-deg-status", "status", json!({ "repo": repo }));
    assert!(state["snapshot"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["path"] == json!("after.txt")));
}

// ---------- T3：远端 PTY 会话 ----------

/// 创建 → 输入 → 输出帧（有界、带序号）→ 附着重放 → resize → 退出 → 重启 → 关闭。
#[test]
fn remote_pty_supports_create_attach_input_resize_restart_and_close() {
    let fixture = Fixture::new("io-pty");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let mut agent = Agent::start_with(&fixture.state, &fixture.config, &[("SHELL", "/bin/sh")]);
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let profiles = agent.ok("pty-profiles", "terminalProfiles", json!({ "repo": repo }));
    let profile = pty_fixture_profile(&profiles);
    let created = agent.ok(
        "pty-create",
        "terminalCreate",
        json!({ "repo": repo, "profile": profile }),
    );
    let session = created["terminal"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(created["terminal"]["running"], json!(true));
    assert_eq!(created["terminal"]["repoPath"], json!(repo));
    pty_fixture_ready(&mut agent, &repo, &session);

    // 输入后读输出帧：每帧都带仓库、会话与单调序号，并且有大小上限。
    agent.send(
        "pty-input",
        "terminalInput",
        json!({ "repo": repo, "sessionId": session, "data": pty_fixture_echo("parity-pty") }),
    );
    let mut seen = String::new();
    let mut largest = 0;
    let mut last_seq = 0;
    let mut frames = 0;
    loop {
        let value = agent.next_line();
        if value["event"] == json!("terminalOutput") {
            assert_eq!(value["repo"], json!(repo));
            assert_eq!(value["sessionId"], json!(session));
            let seq = value["seq"].as_u64().expect("输出帧必须带序号");
            assert!(seq >= last_seq, "输出序号必须单调不倒退");
            last_seq = seq;
            let data = value["data"].as_str().unwrap_or_default();
            largest = largest.max(data.len());
            seen.push_str(data);
            if seen.contains("parity-pty") {
                break;
            }
        }
        frames += 1;
        assert!(frames < 2000, "输出帧过多，可能没有合并且没有边界");
    }
    assert!(largest <= 64 * 1024, "单帧输出必须有界，实际 {largest}");

    let attached = agent.ok(
        "pty-attach",
        "terminalAttach",
        json!({ "repo": repo, "sessionId": session }),
    );
    assert!(attached["terminal"]["output"]
        .as_str()
        .unwrap()
        .contains("parity-pty"));
    assert_eq!(attached["terminal"]["replayTruncated"], json!(false));
    assert!(attached["terminal"]["seq"].as_u64().unwrap() >= 1);
    assert!(attached["terminal"]["output"].as_str().unwrap().len() <= 512 * 1024);

    let resized = agent.ok(
        "pty-resize",
        "terminalResize",
        json!({ "repo": repo, "sessionId": session, "rows": 30, "cols": 100 }),
    );
    assert_eq!(resized["rows"], json!(30));

    // 大量输出：帧仍然有界，且一个字节都不丢。
    let bulk_command = if cfg!(windows) {
        "for /l %i in (0,1,2999) do @echo line%i\r"
    } else {
        "i=0; while [ $i -lt 3000 ]; do echo line$i; i=$((i+1)); done\n"
    };
    agent.send(
        "pty-bulk",
        "terminalInput",
        json!({
            "repo": repo,
            "sessionId": session,
            "data": bulk_command,
        }),
    );
    let mut bulk = String::new();
    let mut largest = 0;
    let mut guard = 0;
    loop {
        let value = agent.next_line();
        if value["event"] == json!("terminalOutput") {
            let data = value["data"].as_str().unwrap_or_default();
            largest = largest.max(data.len());
            bulk.push_str(data);
            // 命令本身不含最后一行的字面内容。
            if bulk.contains("line2999") {
                break;
            }
        }
        guard += 1;
        assert!(guard < 5000, "大量输出时的帧数没有收敛");
    }
    assert!(largest <= 64 * 1024, "大量输出时单帧仍须有界");
    assert!(bulk.contains("line2999"), "终端输出不能静默丢字节");

    // 退出后会话保留输出但报告为已结束。
    agent.send(
        "pty-exit",
        "terminalInput",
        json!({ "repo": repo, "sessionId": session, "data": if cfg!(windows) { "exit\r" } else { "exit\n" } }),
    );
    let mut exited = false;
    for _ in 0..100 {
        let list = agent.ok("pty-list", "terminalList", json!({ "repo": repo }));
        let entry = list["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["sessionId"] == json!(session))
            .cloned()
            .expect("会话在退出后仍保留");
        if entry["running"] == json!(false) {
            exited = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(exited, "shell 退出后会话必须报告为已结束");

    let restarted = agent.ok(
        "pty-restart",
        "terminalRestart",
        json!({ "repo": repo, "sessionId": session }),
    );
    let replacement = restarted["terminal"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(replacement, session, "重启必须得到新的会话 id");
    assert_eq!(restarted["terminal"]["running"], json!(true));
    assert_eq!(restarted["terminal"]["output"], json!(""));

    let closed = agent.ok(
        "pty-close",
        "terminalClose",
        json!({ "repo": repo, "sessionId": replacement }),
    );
    assert_eq!(closed["closed"], json!(true));
    let gone = agent.error_code(
        "pty-attach-closed",
        "terminalAttach",
        json!({ "repo": repo, "sessionId": replacement }),
    );
    assert_eq!(gone, "terminal_unknown");
}

/// 断线后重连：旧 PTY 已经不存在，必须明确报未知，绝不假装还活着。
#[test]
fn a_reconnected_agent_reports_previous_pty_sessions_as_unknown() {
    let fixture = Fixture::new("io-pty-reconnect");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let repo = fixture.repo_str();

    let session = {
        let mut agent =
            Agent::start_with(&fixture.state, &fixture.config, &[("SHELL", "/bin/sh")]);
        open(&mut agent, &repo);
        let created = agent.ok("re-create", "terminalCreate", json!({ "repo": repo }));
        created["terminal"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string()
        // agent 在这里被终止：等同于连接断开。
    };

    let mut agent = Agent::start_with(&fixture.state, &fixture.config, &[("SHELL", "/bin/sh")]);
    open(&mut agent, &repo);
    let code = agent.error_code(
        "re-attach",
        "terminalAttach",
        json!({ "repo": repo, "sessionId": session }),
    );
    assert_eq!(code, "terminal_unknown", "重连不得假装原 PTY 仍存活");
}

/// 任何 op 都不接受执行字段：普通 RPC 不能执行程序，终端只接受 PTY 输入。
#[test]
fn every_op_rejects_execution_fields() {
    let fixture = Fixture::new("io-exec");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let cases = [
        ("status", json!({ "repo": repo, "command": "sh -c id" })),
        ("open", json!({ "path": repo, "program": "/bin/sh" })),
        (
            "terminalInput",
            json!({ "repo": repo, "sessionId": "nope", "data": "x", "args": ["-l"] }),
        ),
        ("terminalCreate", json!({ "repo": repo, "shell": "/bin/zsh" })),
    ];
    for (index, (op, fields)) in cases.iter().enumerate() {
        let code = agent.error_code(&format!("exec-{index}"), op, fields.clone());
        assert_eq!(code, "invalid_request", "{op} 带执行字段必须被拒绝");
    }
    // 终端输入本身仍然可用（这里只验证它没被执行字段检查误伤）。
    let missing = agent.error_code(
        "exec-terminal-ok",
        "terminalInput",
        json!({ "repo": repo, "sessionId": "nope", "data": "x" }),
    );
    assert_eq!(missing, "terminal_unknown");
}

/// 单帧上限是硬边界：超过就整条拒绝，不执行也不截断。
#[test]
fn an_oversized_request_is_rejected_without_execution() {
    let fixture = Fixture::new("io-huge");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();
    let huge = "x".repeat(9 * 1024 * 1024);
    let frame = json!({
        "v": 2,
        "id": "huge-1",
        "op": "commit",
        "repo": repo,
        "operationId": "op-huge-0001",
        "stateToken": "0".repeat(64),
        "message": huge,
    })
    .to_string();
    agent.stdin.write_all(frame.as_bytes()).unwrap();
    agent.stdin.write_all(b"\n").unwrap();
    agent.stdin.flush().unwrap();
    // 超限行在解析前就被拒绝，按占位符 `0` 找到响应，跳过仓库事件。
    let response = agent.read_id("0");
    assert_eq!(response["ok"], json!(false));
    assert_eq!(response["error"]["code"], json!("request_too_large"));
    assert_eq!(response["id"], json!("0"));

    // 读取侧的围栏必须只丢掉这一行：后面的正常请求照常执行。
    // 超限行和紧随其后的请求写在同一次写入里，覆盖「换行处恢复切行」这条路径。
    let follow = json!({ "v": 2, "id": "after-huge", "op": "status", "repo": repo }).to_string();
    let mut burst = Vec::with_capacity(frame.len() + follow.len() + 2);
    burst.extend_from_slice(frame.as_bytes());
    burst.push(b'\n');
    burst.extend_from_slice(follow.as_bytes());
    burst.push(b'\n');
    agent.stdin.write_all(&burst).unwrap();
    agent.stdin.flush().unwrap();
    let mut rejected = 0;
    let mut answered = false;
    for _ in 0..8 {
        let value = agent.next_line();
        if value["error"]["code"] == json!("request_too_large") {
            rejected += 1;
        }
        if value["id"] == json!("after-huge") && value["ok"] == json!(true) {
            answered = true;
        }
        if rejected >= 1 && answered {
            break;
        }
    }
    assert_eq!(rejected, 1, "超限行只应产生一条拒绝");
    assert!(answered, "超限行之后的正常请求必须照常执行");
}

/// 游标是客户端给的整数：`u64::MAX` 只能得到「没有可补发的事件」，不能让进程算崩。
///
/// 旧实现在 `after + 1` 处溢出：调试构建直接 panic，release 的 `panic = "abort"` 会让
/// 整个 agent 退出，一次越界游标就能断开所有人的连接。
#[test]
fn an_out_of_range_event_cursor_is_answered_without_panicking() {
    let fixture = Fixture::new("io-cursor-max");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let mut agent = fixture.agent();
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    // 先制造一条真实事件：让游标查询真的走到「有保留事件」的分支，而不是空窗口。
    // watch 的首次投递有延迟，这里轮询水位而不是赌一个固定睡眠。
    let mut first = Value::Null;
    for index in 0..40 {
        fixture.write(&format!("b-{index}.txt"), "b\n");
        std::thread::sleep(Duration::from_millis(50));
        let reply = agent.ok("cursor-0", "events", json!({ "repo": repo, "after": 0 }));
        if reply["seq"].as_u64().unwrap() >= 1 {
            first = reply;
            break;
        }
    }
    assert!(
        first["seq"].as_u64().unwrap() >= 1,
        "应至少记录一条变化事件"
    );
    assert_eq!(first["resync"], json!(false));
    assert!(
        !first["events"].as_array().unwrap().is_empty(),
        "游标应读到失效事件"
    );

    for (id, after) in [
        ("cursor-max", u64::MAX),
        ("cursor-max-minus-one", u64::MAX - 1),
    ] {
        let reply = agent.ok(id, "events", json!({ "repo": repo, "after": after }));
        // 游标跑到水位之前等于一代无效序号：只能整体重读，不能补发。
        assert_eq!(reply["resync"], json!(true), "after={after} 应回 resync");
        assert_eq!(reply["events"], json!([]), "after={after} 不应补发历史");
        assert_eq!(reply["seq"], first["seq"], "水位不该被游标查询改动");
    }

    // 进程仍然活着：后续请求照常可用（abort 会让这里读不到回答）。
    let state = agent.ok("cursor-max-status", "status", json!({ "repo": repo }));
    assert!(state["snapshot"]["files"].is_array());
}

/// 关闭是跨仓库可达的破坏性操作：用另一个仓库的 `repo` 关不掉这里的 shell。
#[test]
fn terminal_close_cannot_reach_a_session_from_another_repository() {
    let fixture = Fixture::new("io-pty-cross");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");

    let repo_a = fixture.repo_str();
    let base = base_of(&fixture);
    let other = base.join("repo-b");
    std::fs::create_dir_all(&other).unwrap();
    git(&other, &fixture.config, &["init", "-b", "main"]);
    let repo_b = other.to_string_lossy().into_owned();
    assert_ne!(repo_a, repo_b);

    let mut agent = Agent::start_with(&fixture.state, &fixture.config, &[("SHELL", "/bin/sh")]);
    open(&mut agent, &repo_a);
    let session = agent.ok("cross-create", "terminalCreate", json!({ "repo": repo_a }))["terminal"]
        ["sessionId"]
        .as_str()
        .expect("创建会话应返回 id")
        .to_string();

    // 切到另一个仓库：A 的会话不该再从 B 的视角被操作。
    open(&mut agent, &repo_b);
    let refused = agent.error_code(
        "cross-close",
        "terminalClose",
        json!({ "repo": repo_b, "sessionId": session }),
    );
    assert_eq!(refused, "unknown_repo", "跨仓库关闭必须被拒绝");
    for (op, fields) in [
        (
            "terminalAttach",
            json!({ "repo": repo_b, "sessionId": session }),
        ),
        (
            "terminalInput",
            json!({ "repo": repo_b, "sessionId": session, "data": "echo hijack\n" }),
        ),
        (
            "terminalResize",
            json!({ "repo": repo_b, "sessionId": session, "rows": 20, "cols": 60 }),
        ),
        (
            "terminalRestart",
            json!({ "repo": repo_b, "sessionId": session }),
        ),
    ] {
        assert_eq!(
            agent.error_code("cross-op", op, fields),
            "unknown_repo",
            "{op} 不得跨仓库命中会话"
        );
    }

    // 回到 A：误用之后会话仍然存活，输入与输出都还在。
    open(&mut agent, &repo_a);
    let attached = agent.ok(
        "cross-attach-a",
        "terminalAttach",
        json!({ "repo": repo_a, "sessionId": session }),
    );
    assert_eq!(
        attached["terminal"]["running"],
        json!(true),
        "会话不能被跨仓库关掉"
    );
    let input = agent.ok(
        "cross-input-a",
        "terminalInput",
        json!({ "repo": repo_a, "sessionId": session, "data": "echo still-alive\n" }),
    );
    assert_eq!(input["accepted"], json!(true));

    // A 自己仍然关得掉：拒绝针对的是归属，不是关闭本身。
    let closed = agent.ok(
        "cross-close-a",
        "terminalClose",
        json!({ "repo": repo_a, "sessionId": session }),
    );
    assert_eq!(closed["closed"], json!(true));
}

/// 目录下（递归）所有文件内容是否出现某段文本。
fn files_contain(dir: &Path, needle: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let path = entry.path();
        if path.is_dir() {
            files_contain(&path, needle)
        } else {
            std::fs::read(&path)
                .is_ok_and(|bytes| String::from_utf8_lossy(&bytes).contains(needle))
        }
    })
}

#[test]
fn sync_writes_accept_a_one_shot_credential_and_never_journal_it() {
    use base64::Engine;
    let fixture = Fixture::new("sync-credential");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let base = base_of(&fixture);
    git(&base, &fixture.config, &["init", "--bare", "remote.git"]);
    let bare = base.join("remote.git");
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", bare.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);

    // 一个总是回 401 的 HTTP 远程。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        use std::io::Read;
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let mut buffer = [0u8; 4096];
            let _ = stream.read(&mut buffer);
            let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"t\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    });
    let secret = "agent-s3cret-pass";
    let token = base64::engine::general_purpose::STANDARD.encode(format!("alice:{secret}"));
    let host = format!("127.0.0.1:{port}");
    let credential = json!({
        "username": "alice", "password": secret, "remember": false,
        "target": { "scheme": "http", "host": host },
    });

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    // 握手声明可选特性 syncCredential：桌面端据此决定是否转发凭据、是否弹出就地登录。
    let hello = agent.ok("hello-cred", "hello", json!({ "client": "test" }));
    assert!(hello["features"].as_array().unwrap().contains(&json!("syncCredential")), "{hello}");
    assert!(!hello["capabilities"].as_array().unwrap().contains(&json!("syncCredential")), "特性不是 op");
    open(&mut agent, &repo);

    // HTTP 远程拒绝：错误带认证目标，失败回执里没有凭据。
    let http_url = format!("http://{host}/remote.git");
    git(&fixture.repo, &fixture.config, &["remote", "add", "web", &http_url]);
    let state = agent.ok("status-web", "status", json!({ "repo": repo }));
    let response = agent.call("push-web", "pushToRemote", json!({
        "repo": repo, "operationId": "op-web-push-01", "stateToken": state["stateToken"],
        "remote": "web", "credential": credential,
    }));
    assert_eq!(response["ok"], json!(false), "{response}");
    assert_eq!(response["error"]["code"], json!("auth"), "{response}");
    assert_eq!(response["error"]["authTarget"], json!({ "scheme": "http", "host": host }));
    let receipt = agent.ok("receipt-web", "receipt", json!({ "repo": repo, "operationId": "op-web-push-01" }));
    assert_eq!(receipt["receipt"]["state"], json!("failed"));

    // 本机远程：带着凭据的推送照常完成；同一操作 ID 换一组凭据重放仍是同一个请求。
    fixture.write("b.txt", "b\n");
    fixture.commit_all("second");
    let state = agent.ok("status-2", "status", json!({ "repo": repo }));
    let fields = json!({
        "repo": repo, "operationId": "op-cred-push-01", "stateToken": state["stateToken"],
        "credential": credential,
    });
    let pushed = agent.ok("push-cred", "push", fields.clone());
    assert_eq!(pushed["receipt"]["state"], json!("completed"));
    assert_eq!(
        git(&bare, &fixture.config, &["rev-parse", "refs/heads/main"]),
        git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]),
    );
    let mut other = fields;
    other["credential"]["password"] = json!("another-pass");
    let replay = agent.ok("push-replay", "push", other);
    assert_eq!(replay["replayed"], json!(true));

    // 格式不对的凭据：明确拒绝。
    let state = agent.ok("status-3", "status", json!({ "repo": repo }));
    let code = agent.error_code("push-bad", "push", json!({
        "repo": repo, "operationId": "op-cred-push-02", "stateToken": state["stateToken"],
        "credential": { "username": 1 },
    }));
    assert_eq!(code, "credential_invalid");

    let journal = fixture.repo.join(".git").join("twiglane-agent-v2");
    assert!(files_contain(&journal, "op-cred-push-01"), "回执已落盘");
    for needle in [secret, "another-pass", token.as_str()] {
        assert!(!files_contain(&journal, needle), "回执不含凭据：{needle}");
        assert!(!files_contain(&fixture.state, needle), "agent 状态不含凭据：{needle}");
        assert!(!files_contain(&fixture.repo.join(".git"), needle), "仓库配置不含凭据：{needle}");
    }
}

/// SSH 远端补齐的只读能力：逐行追溯、展开上下文、临时保存预览都走共享实现，不写仓库。
#[test]
fn blame_context_and_stash_preview_are_read_only_agent_capabilities() {
    let fixture = Fixture::new("parity-read");
    fixture.init();
    let mut body = String::new();
    for index in 1..=30 {
        body.push_str(&format!("line {index}\n"));
    }
    fixture.write("big.txt", &body);
    fixture.commit_all("init");
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    fixture.write("big.txt", &body.replace("line 2\n", "line 2 changed\n").replace("line 28\n", "line 28 changed\n"));
    fixture.write("wip.txt", "stashed\n");
    git(&fixture.repo, &fixture.config, &["stash", "push", "--include-untracked", "-m", "wip"]);
    let stash = git(&fixture.repo, &fixture.config, &["rev-parse", "stash@{0}"]).trim().to_string();
    fixture.write("big.txt", &body.replace("line 2\n", "line 2 again\n"));
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    let hello = agent.ok("hello-parity", "hello", json!({ "client": "test" }));
    let capabilities = hello["capabilities"].as_array().unwrap();
    for op in [
        "fileBlame", "blameView", "discardHunks", "discardLines", "diffContextLines", "stashDetail",
        "stashFileDiff", "stashPop", "worktreeCreate", "worktreeBranchPlan", "worktreeRemoveWithBranches",
    ] {
        assert!(capabilities.contains(&json!(op)), "capabilities 缺少 {op}");
    }

    let blame = agent.ok("blame", "fileBlame", json!({ "repo": repo, "path": "big.txt" }));
    assert_eq!(blame["blame"]["path"], json!("big.txt"));
    assert_eq!(blame["blame"]["lines"], json!(30));
    let view = agent.ok("blame-view", "blameView", json!({
        "repo": repo, "path": "big.txt", "revision": head, "options": { "ignoreWhitespace": true },
    }));
    assert_eq!(view["blame"]["revision"], json!(head));
    assert_eq!(view["blame"]["text"][1], json!("line 2"));
    assert_eq!(view["blame"]["blame"]["commits"][0]["oid"], json!(head));
    assert_eq!(
        agent.error_code("blame-bad-rev", "blameView", json!({ "repo": repo, "path": "big.txt", "revision": "HEAD" })),
        "invalid_revision"
    );

    let context = agent.ok("context", "diffContextLines", json!({
        "repo": repo, "path": "big.txt", "staged": false, "startLine": 10, "count": 3,
    }));
    assert_eq!(context["context"]["lines"], json!(["line 10", "line 11", "line 12"]));
    assert_eq!(context["context"]["startLine"], json!(10));

    let detail = agent.ok("stash-detail", "stashDetail", json!({ "repo": repo, "oid": stash }));
    let files = detail["stash"]["files"].as_array().unwrap();
    assert!(files.iter().any(|file| file["path"] == json!("big.txt")), "{detail}");
    assert!(files.iter().any(|file| file["path"] == json!("wip.txt") && file["untracked"] == json!(true)), "{detail}");
    let diff = agent.ok("stash-diff", "stashFileDiff", json!({
        "repo": repo, "oid": stash, "path": "big.txt", "untracked": false,
    }));
    let text: Vec<&str> = diff["diff"]["lines"].as_array().unwrap().iter().filter_map(|line| line["text"].as_str()).collect();
    assert!(text.iter().any(|line| line.contains("line 28 changed")), "{diff}");
    let untracked = agent.ok("stash-diff-u", "stashFileDiff", json!({
        "repo": repo, "oid": stash, "path": "wip.txt", "untracked": true,
    }));
    assert_eq!(untracked["diff"]["path"], json!("wip.txt"));

    // 只读：状态令牌与工作树都不变，临时保存记录仍在。
    let after = agent.ok("status-after", "status", json!({ "repo": repo }));
    assert_eq!(after["stateToken"], opened["stateToken"]);
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "stash@{0}"]).trim(), stash);
}

/// 按块/按行放弃与恢复并删除：写入带回执，快照令牌过期时整体拒绝且回执登记失败。
#[test]
fn discard_hunks_lines_and_stash_pop_write_with_receipts() {
    let fixture = Fixture::new("parity-write");
    fixture.init();
    let mut body = String::new();
    for index in 1..=30 {
        body.push_str(&format!("line {index}\n"));
    }
    fixture.write("big.txt", &body);
    fixture.write("rows.txt", "a\n");
    fixture.commit_all("init");
    fixture.write("big.txt", &body.replace("line 2\n", "line 2 changed\n").replace("line 26\n", "line 26 changed\n"));
    fixture.write("rows.txt", "a\none\ntwo\n");
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);
    let token = opened["stateToken"].clone();

    let diff = agent.ok("diff-big", "diff", json!({
        "repo": repo, "path": "big.txt", "view": "unstaged", "offset": 0, "limit": 500, "stateToken": token,
    }));
    let snapshot = diff["diff"]["snapshot"].clone();
    let first = diff["diff"]["hunks"][0]["index"].clone();
    // 令牌不对：整体拒绝，文件原样，回执登记失败。
    let code = agent.error_code("discard-stale", "discardHunks", json!({
        "repo": repo, "operationId": "op-discard-stale", "stateToken": token,
        "path": "big.txt", "staged": false, "snapshot": "0".repeat(64), "hunks": [first],
    }));
    assert_ne!(code, "unsupported_op");
    let failed = agent.ok("discard-stale-receipt", "receipt", json!({ "repo": repo, "operationId": "op-discard-stale" }));
    assert_eq!(failed["receipt"]["state"], json!("failed"));
    assert!(std::fs::read_to_string(fixture.repo.join("big.txt")).unwrap().contains("line 2 changed"));

    let discarded = agent.ok("discard-hunk", "discardHunks", json!({
        "repo": repo, "operationId": "op-discard-hunk", "stateToken": token,
        "path": "big.txt", "staged": false, "snapshot": snapshot, "hunks": [first],
    }));
    assert_eq!(discarded["receipt"]["state"], json!("completed"));
    assert_eq!(discarded["receipt"]["op"], json!("discardHunks"));
    assert!(discarded["snapshot"]["backupId"].is_string());
    let text = std::fs::read_to_string(fixture.repo.join("big.txt")).unwrap();
    assert!(!text.contains("line 2 changed") && text.contains("line 26 changed"), "只放弃第一块：{text}");

    let rows = agent.ok("diff-rows", "diff", json!({
        "repo": repo, "path": "rows.txt", "view": "unstaged", "offset": 0, "limit": 500, "stateToken": discarded["stateToken"],
    }));
    let picked = rows["diff"]["lines"].as_array().unwrap().iter()
        .find(|line| line["kind"] == json!("add") && line["text"].as_str().is_some_and(|text| text.contains("one")))
        .cloned()
        .expect("新增行");
    let lines = agent.ok("discard-line", "discardLines", json!({
        "repo": repo, "operationId": "op-discard-line", "stateToken": discarded["stateToken"],
        "path": "rows.txt", "staged": false, "snapshot": rows["diff"]["snapshot"],
        "lines": [{ "hunkIndex": picked["hunkIndex"], "kind": picked["kind"], "oldNo": picked["oldNo"], "newNo": picked["newNo"] }],
    }));
    assert_eq!(lines["receipt"]["state"], json!("completed"));
    assert!(lines["snapshot"]["backupId"].is_string());
    assert_ne!(lines["snapshot"]["backupId"], discarded["snapshot"]["backupId"]);
    assert_eq!(std::fs::read_to_string(fixture.repo.join("rows.txt")).unwrap(), "a\ntwo\n");

    // 恢复并删除：无冲突时恢复内容并删掉这条记录。
    git(&fixture.repo, &fixture.config, &["stash", "push", "-m", "wip"]);
    let stash = git(&fixture.repo, &fixture.config, &["rev-parse", "stash@{0}"]).trim().to_string();
    let state = agent.ok("status-stash", "status", json!({ "repo": repo }));
    let popped = agent.ok("stash-pop", "stashPop", json!({
        "repo": repo, "operationId": "op-stash-pop", "stateToken": state["stateToken"], "oid": stash,
    }));
    assert_eq!(popped["receipt"]["state"], json!("completed"));
    assert_eq!(popped["receipt"]["op"], json!("stashPop"));
    assert_eq!(popped["stash"]["kept"], json!(false));
    assert!(std::fs::read_to_string(fixture.repo.join("big.txt")).unwrap().contains("line 26 changed"));
    assert!(git(&fixture.repo, &fixture.config, &["stash", "list"]).trim().is_empty());
}

/// 新建工作区与「删除工作区并删分支」：由所属仓库的会话执行，删除核对预览令牌，
/// 顺序与本机相同（先远程分支、再 git branch -d），回执完整。
#[cfg(unix)]
#[test]
fn worktrees_are_created_and_removed_with_their_branches_through_the_agent() {
    let fixture = Fixture::new("parity-worktree");
    fixture.init();
    fixture.write("note.txt", "first\n");
    fixture.commit_all("initial");
    let base = base_of(&fixture);
    git(&base, &fixture.config, &["init", "--bare", "remote.git"]);
    let bare = base.join("remote.git").to_string_lossy().into_owned();
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", &bare]);
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    let parent = base.to_string_lossy().into_owned();
    let created = agent.ok("wt-create", "worktreeCreate", json!({
        "repo": repo, "operationId": "op-wt-create", "stateToken": opened["stateToken"],
        "name": "topic", "start": "main", "parent": parent, "directory": "repo-topic",
    }));
    assert_eq!(created["receipt"]["state"], json!("completed"));
    assert_eq!(created["receipt"]["op"], json!("worktreeCreate"));
    assert_eq!(created["worktree"]["branch"], json!("topic"));
    let target = created["worktree"]["path"].as_str().unwrap().to_string();
    assert!(Path::new(&target).join("note.txt").is_file());
    // 目标已存在：拒绝，不覆盖。
    let code = agent.error_code("wt-exists", "worktreeCreate", json!({
        "repo": repo, "operationId": "op-wt-exists", "stateToken": created["stateToken"],
        "name": "other", "start": "main", "parent": parent, "directory": "repo-topic",
    }));
    assert_eq!(code, "worktree_destination");

    git(Path::new(&target), &fixture.config, &["push", "-u", "origin", "topic"]);
    let plan = agent.ok("wt-plan", "worktreeBranchPlan", json!({ "repo": repo, "target": target }));
    assert_eq!(plan["target"], json!(target));
    assert_eq!(plan["plan"]["branch"], json!("topic"));
    assert_eq!(plan["plan"]["remoteBranch"], json!("origin/topic"));
    assert_eq!(plan["plan"]["branchMerged"], json!(true));
    assert_eq!(agent.error_code("wt-plan-self", "worktreeBranchPlan", json!({ "repo": repo, "target": repo })), "not_worktree");

    let preview = agent.ok("wt-preview", "worktreeRemovalPreview", json!({ "repo": repo, "target": target }))["preview"].clone();
    let state = agent.ok("wt-status", "status", json!({ "repo": repo }));
    let request = |token: &Value, operation_id: &str| json!({
        "repo": repo, "operationId": operation_id, "stateToken": state["stateToken"],
        "target": target, "targetToken": token, "force": false, "deleteBranch": true, "deleteRemote": true,
    });
    assert_eq!(
        agent.error_code("wt-remove-stale", "worktreeRemoveWithBranches", request(&json!("0".repeat(64)), "op-wt-stale")),
        "stale_worktree"
    );
    assert!(Path::new(&target).exists());
    let removed = agent.ok("wt-remove", "worktreeRemoveWithBranches", request(&preview["token"], "op-wt-remove"));
    assert_eq!(removed["receipt"]["state"], json!("completed"));
    assert_eq!(removed["receipt"]["op"], json!("worktreeRemoveWithBranches"));
    assert_eq!(removed["removal"]["removedWorktree"], json!(target));
    assert_eq!(removed["removal"]["branchDeleted"], json!(true), "{removed}");
    assert_eq!(removed["removal"]["remoteDeleted"], json!(true), "{removed}");
    assert!(removed["removal"].get("recent").is_none(), "最近列表由桌面维护");
    assert!(!Path::new(&target).exists());
    assert!(git(&fixture.repo, &fixture.config, &["branch", "--list", "topic"]).trim().is_empty());
    assert!(git(&base.join("remote.git"), &fixture.config, &["branch", "--list", "topic"]).trim().is_empty());
}

/// agent 线上的路径统一用 `/` 分隔。
fn wire(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) { text.replace('\\', "/") } else { text.into_owned() }
}

/// 目录树的只读指纹：名字、类型、长度与修改时间。浏览前后必须完全一致。
fn tree_fingerprint(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(reader) = std::fs::read_dir(&dir) else { continue };
        for item in reader.flatten() {
            let path = item.path();
            let meta = std::fs::symlink_metadata(&path).unwrap();
            out.push(format!("{}|{}|{}|{:?}", path.display(), meta.is_dir(), meta.len(), meta.modified().ok()));
            if meta.is_dir() {
                stack.push(path);
            }
        }
    }
    out.sort();
    out
}

#[test]
fn list_directory_browses_without_a_repository_session_and_never_writes() {
    let fixture = Fixture::new("browse");
    let base = base_of(&fixture);
    let home = base.join("home");
    std::fs::create_dir_all(home.join("projects/app")).unwrap();
    git(&home.join("projects/app"), &fixture.config, &["init", "-b", "main"]);
    std::fs::create_dir_all(home.join("projects/linked")).unwrap();
    std::fs::write(home.join("projects/linked/.git"), "gitdir: /elsewhere\n").unwrap();
    std::fs::create_dir_all(home.join("projects/plain")).unwrap();
    std::fs::create_dir_all(home.join("projects/.secret")).unwrap();
    std::fs::write(home.join("projects/notes.txt"), "x").unwrap();
    std::fs::create_dir_all(home.join("Documents")).unwrap();
    let home_str = home.to_string_lossy().into_owned();
    let mut agent = Agent::start_with(&fixture.state, &fixture.config, &[("HOME", &home_str), ("USERPROFILE", &home_str)]);

    let hello = agent.ok("hello", "hello", json!({}));
    assert!(hello["capabilities"].as_array().unwrap().contains(&json!("listDirectory")));
    let before = tree_fingerprint(&home);

    // 空路径（或缺省）返回主目录；没有打开任何仓库也能用。
    let listed = agent.ok("ls-home", "listDirectory", json!({}));
    assert_eq!(listed["path"], json!(wire(&home)));
    assert_eq!(listed["home"], json!(wire(&home)));
    assert_eq!(listed["parent"], json!(wire(&base)));
    let names: Vec<&str> = listed["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["Documents", "projects"]);
    assert_eq!(agent.ok("ls-empty", "listDirectory", json!({ "path": "" }))["path"], json!(wire(&home)));

    let projects = home.join("projects");
    let listed = agent.ok("ls-projects", "listDirectory", json!({ "path": format!("{}/", projects.display()) }));
    assert_eq!(listed["path"], json!(wire(&projects)), "结尾分隔符被规整掉");
    assert_eq!(listed["isRepository"], json!(false));
    assert_eq!(listed["truncated"], json!(false));
    assert_eq!(listed["hiddenCount"], json!(1));
    let entries = listed["entries"].as_array().unwrap();
    let entry = |name: &str| entries.iter().find(|e| e["name"] == json!(name)).cloned().unwrap_or_else(|| panic!("缺少 {name}: {listed}"));
    // 目录在前，文件在后；仓库标记覆盖 .git 目录与 .git 文件两种形态。
    assert_eq!(entries.last().unwrap()["name"], json!("notes.txt"));
    assert_eq!(entry("app"), json!({ "name": "app", "isDir": true, "isRepository": true, "readable": true }));
    assert_eq!(entry("linked")["isRepository"], json!(true));
    assert_eq!(entry("plain")["isRepository"], json!(false));
    assert_eq!(entry("notes.txt")["isDir"], json!(false));
    assert!(entries.iter().all(|e| e["name"] != json!(".secret")), "默认隐藏点开头条目");
    let shown = agent.ok("ls-hidden", "listDirectory", json!({ "path": projects.to_string_lossy(), "showHidden": true }));
    assert!(shown["entries"].as_array().unwrap().iter().any(|e| e["name"] == json!(".secret")));
    assert_eq!(shown["hiddenCount"], json!(0));
    let app = agent.ok("ls-app", "listDirectory", json!({ "path": projects.join("app").to_string_lossy() }));
    assert_eq!(app["isRepository"], json!(true));

    // 只收绝对路径，`.`/`..` 段与相对路径都拒绝；不存在与非目录给出明确原因。
    assert_eq!(agent.error_code("ls-rel", "listDirectory", json!({ "path": "projects" })), "invalid_path");
    assert_eq!(
        agent.error_code("ls-dotdot", "listDirectory", json!({ "path": format!("{}/../etc", projects.display()) })),
        "invalid_path"
    );
    assert_eq!(
        agent.error_code("ls-missing", "listDirectory", json!({ "path": home.join("missing").to_string_lossy() })),
        "path_not_found"
    );
    assert_eq!(
        agent.error_code("ls-file", "listDirectory", json!({ "path": projects.join("notes.txt").to_string_lossy() })),
        "not_a_directory"
    );
    assert_eq!(
        agent.error_code("ls-exec", "listDirectory", json!({ "path": home_str, "command": "ls" })),
        "invalid_request"
    );

    assert_eq!(tree_fingerprint(&home), before, "浏览不得写远端");
    // 浏览不建立仓库会话：仓库 op 仍要求先 open。
    assert_ne!(
        agent.call("status-none", "status", json!({ "repo": projects.join("app").to_string_lossy() }))["ok"],
        json!(true)
    );
}

#[test]
fn list_directory_caps_entries_and_marks_truncation() {
    let fixture = Fixture::new("browse-cap");
    let base = base_of(&fixture);
    let big = base.join("big");
    std::fs::create_dir_all(&big).unwrap();
    for index in 0..2005 {
        let prefix = if index % 2 == 0 { 'f' } else { 'F' };
        std::fs::write(big.join(format!("{prefix}{index:05}")), "").unwrap();
    }
    std::fs::create_dir_all(big.join("zz-dir")).unwrap();
    let mut agent = fixture.agent();
    let listed = agent.ok("ls-big", "listDirectory", json!({ "path": big.to_string_lossy() }));
    let entries = listed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2000);
    assert_eq!(listed["truncated"], json!(true));
    assert_eq!(listed["limit"], json!(2000));
    assert_eq!(entries[0]["name"], json!("zz-dir"), "排序先于截断，目录总在前面");
    assert_eq!(entries[1]["name"], json!("f00000"));
    assert_eq!(entries[2]["name"], json!("F00001"));
    assert_eq!(entries[1999]["name"], json!("f01998"));
}

#[cfg(unix)]
#[test]
fn list_directory_preserves_symlink_targets_and_skips_unusable_names() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new("browse-names");
    let root = base_of(&fixture).join("browse");
    std::fs::create_dir_all(root.join("target/.git")).unwrap();
    symlink("target", root.join("linked-repo")).unwrap();
    symlink("missing", root.join("broken-link")).unwrap();
    std::fs::create_dir(root.join("bad\\name")).unwrap();
    std::fs::create_dir(root.join("bad\nname")).unwrap();

    let listed = fixture.agent().ok("ls-names", "listDirectory", json!({ "path": wire(&root) }));
    let entries = listed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0], json!({ "name": "linked-repo", "isDir": true, "isRepository": true, "readable": true }));
    assert_eq!(entries[1]["name"], "target");
    assert_eq!(entries[2]["name"], "broken-link");
    assert_eq!(entries[2]["isDir"], false);
}

#[cfg(unix)]
#[test]
fn list_directory_reports_unreadable_directories_with_a_reason() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new("browse-perm");
    let base = base_of(&fixture);
    let root = base.join("perm");
    let locked = root.join("locked");
    std::fs::create_dir_all(&locked).unwrap();
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    // root 用户无视权限位：这时无法构造无权限目录，只核对能正常列出。
    let effective = std::fs::read_dir(&locked).is_err();
    let mut agent = fixture.agent();
    let listed = agent.ok("ls-root", "listDirectory", json!({ "path": root.to_string_lossy() }));
    let entry = listed["entries"][0].clone();
    assert_eq!(entry["name"], json!("locked"));
    if effective {
        assert_eq!(entry["readable"], json!(false));
        assert_eq!(entry["isRepository"], json!(false));
        assert!(entry["reason"].as_str().is_some_and(|reason| !reason.is_empty()));
        let response = agent.call("ls-locked", "listDirectory", json!({ "path": locked.to_string_lossy() }));
        assert_eq!(response["ok"], json!(false));
        assert_eq!(response["error"]["code"], json!("permission_denied"));
        assert!(response["error"]["message"].as_str().unwrap().contains("没有权限"));
    }
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn hello_declares_core_git_enhancement_capabilities_and_features() {
    let fixture = Fixture::new("enhancements-hello");
    let mut agent = fixture.agent();
    let hello = agent.ok("hello", "hello", json!({ "client": "test" }));
    let caps: Vec<&str> = hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    for expected_op in [
        "resetPreview",
        "resetBranch",
        "stashBranch",
        "commitTemplate",
        "lineHistory",
        "resolveRevision",
        "deleteRemoteTag",
        "worktreePrunePreview",
        "worktreePrune",
        "lockWorktree",
        "unlockWorktree",
        "exportPatch",
        "applyPatchPreview",
        "applyPatch",
        "gitConfigList",
        "gitConfigSet",
        "gitConfigUnset",
        "gitActivityLog",
        "clearGitActivityLog",
    ] {
        assert!(caps.contains(&expected_op), "missing capability {expected_op}");
    }
    let features: Vec<&str> = hello["features"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    for expected_feature in [
        "syncCredential",
        "mergeSquash",
        "stashOptions",
        "commitOptions",
        "historyAdvanced",
        "tagSignAuth",
        "worktreeModes",
        "activityLog",
    ] {
        assert!(
            features.contains(&expected_feature),
            "missing feature {expected_feature}"
        );
    }
}

#[test]
fn remote_agent_supports_r1_reset_r2_squash_r3_stash_options_and_r4_commit_options() {
    let fixture = Fixture::new("enhancements-r1-r4");
    fixture.init();
    fixture.write("a.txt", "v1\n");
    fixture.commit_all("first");
    let first_oid = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();
    fixture.write("a.txt", "v2\n");
    fixture.commit_all("second");
    let second_oid = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();

    // 分支用于测试 R2 Squash 合并
    git(&fixture.repo, &fixture.config, &["checkout", "-b", "feat"]);
    fixture.write("feat.txt", "feature line\n");
    fixture.commit_all("feat commit");
    git(&fixture.repo, &fixture.config, &["checkout", "main"]);

    // R4 commit.template
    let template_file = fixture.repo.join(".gitmessage");
    std::fs::write(&template_file, "feat: template header\n").unwrap();
    git(
        &fixture.repo,
        &fixture.config,
        &["config", "--local", "commit.template", ".gitmessage"],
    );

    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    let opened = open(&mut agent, &repo);
    let mut token = opened["stateToken"].as_str().unwrap().to_string();

    // R4: commitTemplate 读取
    let tpl = agent.ok("tpl", "commitTemplate", json!({ "repo": repo }));
    assert_eq!(tpl["template"]["configured"], json!(true));
    assert_eq!(
        tpl["template"]["content"],
        json!("feat: template header\n")
    );

    // R2: mergeStart with mode: "squash"
    let squashed = agent.ok(
        "squash",
        "mergeStart",
        json!({
            "repo": repo,
            "operationId": "op-squash-1",
            "stateToken": token,
            "source": "feat",
            "mode": "squash",
        }),
    );
    assert_eq!(squashed["merge"]["squashed"], json!(true));
    assert!(squashed["receipt"]["reviewOutcome"].is_null());
    token = token_of(&squashed);

    // R4: commit with options (signoff)
    let committed = agent.ok(
        "commit-signoff",
        "commit",
        json!({
            "repo": repo,
            "operationId": "op-commit-signoff-1",
            "stateToken": token,
            "message": "feat: squash feat",
            "options": { "signoff": true },
        }),
    );
    let commit_oid = committed["commit"]["oid"].as_str().unwrap().to_string();
    let msg = git(&fixture.repo, &fixture.config, &["log", "-1", "--format=%B"]);
    assert!(msg.contains("Signed-off-by:"), "{msg}");
    token = token_of(&committed);

    // R4: commit with allowEmpty
    let empty_commit = agent.ok(
        "commit-empty",
        "commit",
        json!({
            "repo": repo,
            "operationId": "op-commit-empty-1",
            "stateToken": token,
            "message": "chore: empty marker",
            "options": { "allowEmpty": true },
        }),
    );
    let head_before_reset = empty_commit["commit"]["oid"].as_str().unwrap().to_string();
    assert_ne!(head_before_reset, commit_oid);

    // R1: resetPreview & dirty --hard guard & resetBranch
    let preview = agent.ok(
        "reset-preview",
        "resetPreview",
        json!({ "repo": repo, "target": first_oid }),
    );
    assert_eq!(preview["preview"]["canReset"], json!(true));
    assert_eq!(preview["preview"]["target"], json!(first_oid));

    // 制造脏工作区测试 --hard 二次确认拦截
    fixture.write("a.txt", "dirty\n");
    let status = agent.ok("status-dirty", "status", json!({ "repo": repo }));
    token = status["stateToken"].as_str().unwrap().to_string();
    let blocked_hard = agent.call(
        "reset-hard-unconfirmed",
        "resetBranch",
        json!({
            "repo": repo,
            "operationId": "op-reset-hard-blocked",
            "stateToken": token,
            "target": second_oid,
            "mode": "hard",
            "expectedBranch": "main",
            "expectedHead": head_before_reset,
            "confirmDirtyHard": false,
        }),
    );
    assert_eq!(blocked_hard["ok"], json!(false));
    assert_eq!(
        blocked_hard["error"]["code"],
        json!("dirty_hard_confirmation_required")
    );

    // 确认后执行 hard reset
    let reset_done = agent.ok(
        "reset-hard-confirmed",
        "resetBranch",
        json!({
            "repo": repo,
            "operationId": "op-reset-hard-ok",
            "stateToken": token,
            "target": second_oid,
            "mode": "hard",
            "expectedBranch": "main",
            "expectedHead": head_before_reset,
            "confirmDirtyHard": true,
        }),
    );
    assert_eq!(reset_done["reset"]["headOid"], json!(second_oid));

    // R3: 局部路径 Stash + stashBranch
    fixture.write("a.txt", "modified-a\n");
    fixture.write("keep.txt", "keep-untracked\n");
    let st = agent.ok("status-stash", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();
    let stash_preview = agent.ok(
        "stash-state-paths",
        "stashState",
        json!({
            "repo": repo,
            "includeUntracked": false,
            "paths": ["a.txt"],
        }),
    );
    assert_eq!(stash_preview["stash"]["preview"]["trackedCount"], json!(1));
    assert_eq!(stash_preview["stash"]["preview"]["trackedPaths"], json!(["a.txt"]));
    let stashed = agent.ok(
        "stash-save-paths",
        "stashSave",
        json!({
            "repo": repo,
            "operationId": "op-stash-paths-1",
            "stateToken": token,
            "includeUntracked": false,
            "paths": ["a.txt"],
            "message": "partial a",
        }),
    );
    let stash_oid = stashed["stash"]["state"]["records"][0]["oid"]
        .as_str()
        .unwrap()
        .to_string();
    token = token_of(&stashed);
    let branched = agent.ok(
        "stash-branch",
        "stashBranch",
        json!({
            "repo": repo,
            "operationId": "op-stash-branch-1",
            "stateToken": token,
            "oid": stash_oid,
            "branchName": "from-stash",
        }),
    );
    assert_eq!(branched["stash"]["branch"], json!("from-stash"));
    assert_eq!(
        git(&fixture.repo, &fixture.config, &["branch", "--show-current"]).trim(),
        "from-stash"
    );
}

#[test]
fn remote_agent_supports_r5_history_r6_tags_worktree_r7_patch_r8_config_and_r12_activity() {
    let fixture = Fixture::new("enhancements-r5-r12");
    fixture.init();
    fixture.write("code.txt", "alpha\nbeta\ngamma\n");
    fixture.commit_all("add alpha");
    let c1 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();
    fixture.write("code.txt", "alpha\nBETA_NEEDLE\ngamma\n");
    fixture.commit_all("change beta");
    let c2 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();

    // 裸远程用于测试 R6 deleteRemoteTag
    let base = base_of(&fixture);
    let bare = base.join("origin.git");
    git(&base, &fixture.config, &["init", "--bare", bare.to_str().unwrap()]);
    git(
        &fixture.repo,
        &fixture.config,
        &["remote", "add", "origin", bare.to_str().unwrap()],
    );
    git(&fixture.repo, &fixture.config, &["push", "-u", "origin", "main"]);
    git(&fixture.repo, &fixture.config, &["tag", "v1.0.0", &c2]);
    git(
        &fixture.repo,
        &fixture.config,
        &["push", "origin", "refs/tags/v1.0.0"],
    );

    let mut agent = fixture.agent();
    let repo = fixture.repo_str();
    let opened = open(&mut agent, &repo);
    let mut token = opened["stateToken"].as_str().unwrap().to_string();

    // R5: history Pickaxe + resolveRevision + lineHistory + compareFileDiff asText
    let hist = agent.ok(
        "hist-pickaxe",
        "history",
        json!({
            "repo": repo,
            "pickaxe": "BETA_NEEDLE",
            "caseSensitive": true,
            "firstParent": true,
            "noMerges": true,
        }),
    );
    let commits = hist["page"]["commits"].as_array().unwrap();
    assert_eq!(commits.len(), 1);
    assert_eq!(commits[0]["oid"], json!(c2));

    let resolved = agent.ok(
        "resolve-rev",
        "resolveRevision",
        json!({ "repo": repo, "rev": &c1[..7] }),
    );
    assert_eq!(resolved["revision"]["oid"], json!(c1));

    let line_hist = agent.ok(
        "line-hist",
        "lineHistory",
        json!({ "repo": repo, "path": "code.txt", "startLine": 2, "endLine": 2 }),
    );
    assert!(!line_hist["lineHistory"]["entries"]
        .as_array()
        .unwrap()
        .is_empty());

    let cmp = agent.ok(
        "cmp-text",
        "compareFileDiff",
        json!({ "repo": repo, "base": c1, "head": c2, "path": "code.txt", "asText": true }),
    );
    assert!(cmp["compareFileDiff"]["text"]
        .as_str()
        .unwrap()
        .contains("BETA_NEEDLE"));

    // R6: deleteRemoteTag
    let del_tag = agent.ok(
        "del-remote-tag",
        "deleteRemoteTag",
        json!({
            "repo": repo,
            "operationId": "op-del-rtag-1",
            "stateToken": token,
            "remote": "origin",
            "name": "v1.0.0",
            "deleteLocal": false,
            "confirm": true,
        }),
    );
    assert_eq!(del_tag["receipt"]["state"], json!("completed"));
    assert!(git(&bare, &fixture.config, &["tag", "-l", "v1.0.0"])
        .trim()
        .is_empty());
    token = token_of(&del_tag);

    // R6: worktreeCreate(detach) + lockWorktree + unlockWorktree + worktreePrunePreview + worktreePrune
    let wt_parent = base.join("wt-parent");
    std::fs::create_dir_all(&wt_parent).unwrap();
    let created_wt = agent.ok(
        "wt-detach",
        "worktreeCreate",
        json!({
            "repo": repo,
            "operationId": "op-wt-detach-1",
            "stateToken": token,
            "mode": "detach",
            "start": c1,
            "parent": wt_parent.to_string_lossy(),
            "directory": "detached-wt",
        }),
    );
    let wt_path = created_wt["worktree"]["path"].as_str().unwrap().to_string();
    token = token_of(&created_wt);

    let locked = agent.ok(
        "wt-lock",
        "lockWorktree",
        json!({
            "repo": repo,
            "operationId": "op-wt-lock-1",
            "stateToken": token,
            "targetPath": wt_path,
            "reason": "keep safe",
        }),
    );
    assert_eq!(locked["lock"]["locked"], json!(true));
    assert_eq!(locked["lock"]["reason"], json!("keep safe"));
    token = token_of(&locked);

    let unlocked = agent.ok(
        "wt-unlock",
        "unlockWorktree",
        json!({
            "repo": repo,
            "operationId": "op-wt-unlock-1",
            "stateToken": token,
            "targetPath": wt_path,
        }),
    );
    assert_eq!(unlocked["lock"]["locked"], json!(false));
    token = token_of(&unlocked);

    // 删除目录使工作区失效，验证 prune preview & prune
    std::fs::remove_dir_all(&wt_path).unwrap();
    let prune_preview = agent.ok(
        "wt-prune-preview",
        "worktreePrunePreview",
        json!({ "repo": repo }),
    );
    assert!(!prune_preview["preview"]["entries"]
        .as_array()
        .unwrap()
        .is_empty());
    let pruned = agent.ok(
        "wt-prune",
        "worktreePrune",
        json!({
            "repo": repo,
            "operationId": "op-wt-prune-1",
            "stateToken": token,
        }),
    );
    assert!(!pruned["prune"]["pruned"].as_array().unwrap().is_empty());

    // R7: exportPatch（含 stagedOnly: true 区分暂存与未暂存）+ applyPatchPreview（含路径穿越拦截与 >4KiB 大补丁）+ applyPatch
    fixture.write("code.txt", "alpha\nSTAGED_ONLY_LINE\ngamma\n");
    git(&fixture.repo, &fixture.config, &["add", "--", "code.txt"]);
    fixture.write("code.txt", "alpha\nSTAGED_ONLY_LINE\nUNSTAGED_EXTRA\ngamma\n");
    let exported_staged = agent.ok(
        "export-patch-staged",
        "exportPatch",
        json!({
            "repo": repo,
            "source": { "kind": "worktree", "paths": ["code.txt"], "stagedOnly": true },
        }),
    );
    let staged_patch_text = exported_staged["patch"]["patchText"].as_str().unwrap();
    assert!(staged_patch_text.contains("+STAGED_ONLY_LINE"), "{staged_patch_text}");
    assert!(!staged_patch_text.contains("UNSTAGED_EXTRA"), "{staged_patch_text}");
    git(&fixture.repo, &fixture.config, &["reset", "--hard", "HEAD"]);

    let big_line = "x".repeat(5000);
    fixture.write("code.txt", &format!("alpha\n{big_line}\ngamma\n"));
    let exported = agent.ok(
        "export-patch",
        "exportPatch",
        json!({
            "repo": repo,
            "source": { "kind": "worktree", "paths": ["code.txt"], "stagedOnly": false },
        }),
    );
    let patch_text = exported["patch"]["patchText"].as_str().unwrap().to_string();
    assert!(patch_text.len() > 4096, "exercises raw_text_field > MAX_FIELD");

    // 路径穿越必须被拦截
    assert_eq!(
        agent.error_code(
            "patch-traversal",
            "applyPatchPreview",
            json!({
                "repo": repo,
                "patchText": "diff --git a/../evil.txt b/../evil.txt\n--- a/../evil.txt\n+++ b/../evil.txt\n@@ -0,0 +1 @@\n+x\n",
            })
        ),
        "patch_path_traversal"
    );

    // 还原工作区后再预检并应用刚才导出的大补丁
    git(&fixture.repo, &fixture.config, &["checkout", "--", "code.txt"]);
    let st = agent.ok("st-patch", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();
    let patch_preview = agent.ok(
        "patch-preview",
        "applyPatchPreview",
        json!({ "repo": repo, "patchText": patch_text }),
    );
    assert_eq!(patch_preview["preview"]["canApplyClean"], json!(true));
    let applied = agent.ok(
        "patch-apply",
        "applyPatch",
        json!({
            "repo": repo,
            "operationId": "op-apply-patch-1",
            "stateToken": token,
            "patchText": patch_text,
            "mode": "worktree",
        }),
    );
    assert_eq!(applied["patch"]["hasConflicts"], json!(false));
    assert!(std::fs::read_to_string(fixture.repo.join("code.txt"))
        .unwrap()
        .contains(&big_line));
    token = token_of(&applied);

    // R8: gitConfigList / gitConfigSet / gitConfigUnset + 非白名单拒绝
    assert_eq!(
        agent.error_code(
            "cfg-forbidden",
            "gitConfigSet",
            json!({
                "repo": repo,
                "operationId": "op-cfg-bad-1",
                "stateToken": token,
                "scope": "local",
                "key": "credential.helper",
                "value": "store",
            })
        ),
        "config_key_forbidden"
    );
    let set_cfg = agent.ok(
        "cfg-set",
        "gitConfigSet",
        json!({
            "repo": repo,
            "operationId": "op-cfg-set-1",
            "stateToken": token,
            "scope": "local",
            "key": "user.name",
            "value": "Remote Tester",
        }),
    );
    let user_name = set_cfg["config"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["key"] == json!("user.name"))
        .unwrap();
    assert_eq!(user_name["localValue"], json!("Remote Tester"));
    assert_eq!(user_name["source"], json!("local"));
    token = token_of(&set_cfg);

    let listed_cfg = agent.ok("cfg-list", "gitConfigList", json!({ "repo": repo }));
    assert_eq!(listed_cfg["config"]["hasRepo"], json!(true));

    let unset_cfg = agent.ok(
        "cfg-unset",
        "gitConfigUnset",
        json!({
            "repo": repo,
            "operationId": "op-cfg-unset-1",
            "stateToken": token,
            "scope": "local",
            "key": "user.name",
        }),
    );
    let after_unset = unset_cfg["config"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["key"] == json!("user.name"))
        .unwrap();
    assert!(after_unset["localValue"].is_null());

    // R12: gitActivityLog & clearGitActivityLog (source == "remote")
    let log = agent.ok("act-log", "gitActivityLog", json!({ "repo": repo }));
    let entries = log["entries"].as_array().unwrap();
    assert!(!entries.is_empty());
    assert_eq!(entries[0]["source"], json!("remote"));
    let cleared = agent.ok("act-clear", "clearGitActivityLog", json!({ "repo": repo }));
    assert_eq!(cleared["cleared"], json!(true));
    let log_after = agent.ok("act-log-empty", "gitActivityLog", json!({ "repo": repo }));
    assert!(log_after["entries"].as_array().unwrap().is_empty());
}

#[test]
fn git_ux_enhancements_r1_to_r4_and_r6_full_remote_parity_with_receipts() {
    let fixture = Fixture::new("git-ux-r1-r4-r6");
    fixture.init();
    fixture.write("a.txt", "v1\n");
    fixture.write(".gitignore", "*.log\n");
    fixture.commit_all("c1");
    let c1 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();

    fixture.write("a.txt", "v2\n");
    fixture.write("added.txt", "created in c2\n");
    fixture.commit_all("c2");
    let c2 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();

    fixture.write("a.txt", "v3\n");
    fixture.commit_all("c3");
    let c3 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"])
        .trim()
        .to_string();

    // 分支 other 位于 c1，与 main(c3) 上的 a.txt 内容不同，可用于测试 R1 keep 与 apply 冲突。
    git(&fixture.repo, &fixture.config, &["branch", "other", &c1]);

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();

    // 验证握手声明全部 R1–R4 新能力。
    let hello = agent.ok("hello-ux", "hello", json!({ "client": "test" }));
    let caps: Vec<&str> = hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for cap in [
        "branchSwitchWithStash",
        "restoreCommitFilePreview",
        "restoreCommitFile",
        "commitWorktreeFileDiff",
        "bisectState",
        "bisectStart",
        "bisectMark",
        "bisectReset",
        "cleanPreview",
        "cleanUntracked",
    ] {
        assert!(caps.contains(&cap), "缺少远端能力 {cap}");
    }

    let _state = open(&mut agent, &repo);
    let mut token: String;

    // R1: 脏工作区暂存并切换（keep）+ R6: stashState 返回 parentOid
    fixture.write("a.txt", "dirty-on-main\n");
    let st = agent.ok("st-r1-1", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();
    let switched_keep = agent.ok(
        "r1-keep",
        "branchSwitchWithStash",
        json!({
            "repo": repo,
            "operationId": "op-r1-switch-keep-1",
            "stateToken": token,
            "name": "other",
            "mode": "keep",
            "includeUntracked": false,
        }),
    );
    assert_eq!(switched_keep["receipt"]["state"], json!("completed"));
    assert_eq!(switched_keep["switchWithStash"]["kept"], json!(true));
    assert_eq!(switched_keep["switchWithStash"]["applied"], json!(false));
    assert_eq!(switched_keep["switchWithStash"]["conflicted"], json!(false));
    assert_eq!(
        switched_keep["switchWithStash"]["snapshot"]["branch"]["name"],
        json!("other")
    );
    let stash_oid = switched_keep["switchWithStash"]["stashOid"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(!stash_oid.is_empty());

    // R6: 验证 stashState 带回首个父提交 parentOid（等于创建储藏时的 main/c3）
    let stashes = agent.ok("r6-stash-state", "stashState", json!({ "repo": repo }));
    let records = stashes["stash"]["records"].as_array().unwrap();
    let rec = records
        .iter()
        .find(|r| r["oid"] == json!(stash_oid))
        .expect("刚创建的储藏应出现在列表");
    assert_eq!(rec["parentOid"], json!(c3));

    // R1: apply 冲突场景 —— 在 other(v1) 改写 a.txt 为 conflict-other，切到 main(v3) 并 apply 应冲突且保留储藏
    fixture.write("a.txt", "conflict-other\n");
    let st = agent.ok("st-r1-2", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();
    let switched_apply = agent.ok(
        "r1-apply-conflict",
        "branchSwitchWithStash",
        json!({
            "repo": repo,
            "operationId": "op-r1-switch-apply-1",
            "stateToken": token,
            "name": "main",
            "mode": "apply",
            "includeUntracked": false,
        }),
    );
    assert_eq!(switched_apply["receipt"]["state"], json!("completed"));
    assert_eq!(switched_apply["switchWithStash"]["kept"], json!(true));
    assert_eq!(switched_apply["switchWithStash"]["conflicted"], json!(true));
    assert!(switched_apply["switchWithStash"]["conflictPaths"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p == &json!("a.txt")));
    let apply_stash_oid = switched_apply["switchWithStash"]["stashOid"]
        .as_str()
        .unwrap()
        .to_string();
    // 冲突时原储藏保留
    let stashes_after = agent.ok("r1-stash-kept", "stashState", json!({ "repo": repo }));
    assert!(stashes_after["stash"]["records"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["oid"] == json!(apply_stash_oid)));

    // 冲突未解决时再次 switchWithStash 必须被 switch_blocked_operation 拦截并登记 failed 回执
    token = token_of(&switched_apply);
    let blocked_code = agent.error_code(
        "r1-blocked",
        "branchSwitchWithStash",
        json!({
            "repo": repo,
            "operationId": "op-r1-blocked-1",
            "stateToken": token,
            "name": "other",
            "mode": "keep",
            "includeUntracked": false,
        }),
    );
    assert_eq!(blocked_code, "switch_blocked_operation");
    let blocked_receipt = agent.ok(
        "r1-blocked-rcpt",
        "receipt",
        json!({ "repo": repo, "operationId": "op-r1-blocked-1" }),
    );
    assert_eq!(blocked_receipt["receipt"]["state"], json!("failed"));

    // 清理冲突恢复干净工作区
    git(&fixture.repo, &fixture.config, &["reset", "--hard", "HEAD"]);

    // R2: commitWorktreeFileDiff、restoreCommitFilePreview、restoreCommitFile（含 at/before/delete/首提交拒绝）
    let wt_diff = agent.ok(
        "r2-diff",
        "commitWorktreeFileDiff",
        json!({ "repo": repo, "commitOid": c1, "path": "a.txt" }),
    );
    assert!(wt_diff["diff"]["lines"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["text"] == json!("-v1")));

    // 超过 200 行的差异：省略 limit 与显式 limit: 0 均按不分页（上限 DIFF_VIEW_LINE_LIMIT）完整返回，
    // 不应被截断到 200 行或夹紧为 1 行；offset 越界返回 invalid_request。
    let big_body: String = (1..=260).map(|i| format!("line-{i}\n")).collect();
    fixture.write("a.txt", &big_body);
    let wt_diff_omitted = agent.ok(
        "r2-diff-omitted-limit",
        "commitWorktreeFileDiff",
        json!({ "repo": repo, "commitOid": c1, "path": "a.txt" }),
    );
    let omitted_len = wt_diff_omitted["diff"]["lines"].as_array().unwrap().len();
    assert!(
        omitted_len > 250,
        "省略 limit 应返回完整差异（>250 行），实际 {omitted_len}"
    );
    let wt_diff_zero = agent.ok(
        "r2-diff-zero-limit",
        "commitWorktreeFileDiff",
        json!({ "repo": repo, "commitOid": c1, "path": "a.txt", "limit": 0 }),
    );
    let zero_len = wt_diff_zero["diff"]["lines"].as_array().unwrap().len();
    assert_eq!(
        zero_len, omitted_len,
        "显式 limit: 0 应与省略 limit 一致，不应被夹紧为 1 行"
    );
    assert_eq!(
        agent.error_code(
            "r2-diff-offset-overflow",
            "commitWorktreeFileDiff",
            json!({
                "repo": repo,
                "commitOid": c1,
                "path": "a.txt",
                "offset": u64::from(u32::MAX) + 1,
            })
        ),
        "invalid_request"
    );
    git(&fixture.repo, &fixture.config, &["checkout", "--", "a.txt"]);
    let st = agent.ok("st-r2-after-diff", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();

    // 首个提交选择 before 应返回 restore_no_parent
    assert_eq!(
        agent.error_code(
            "r2-no-parent",
            "restoreCommitFilePreview",
            json!({
                "repo": repo,
                "commitOid": c1,
                "mode": "before",
                "path": "a.txt",
            })
        ),
        "restore_no_parent"
    );

    // 恢复 a.txt 到 c1 版本（仅写工作区，不写索引与 HEAD）
    let rest_prev = agent.ok(
        "r2-prev-at",
        "restoreCommitFilePreview",
        json!({
            "repo": repo,
            "commitOid": c1,
            "mode": "at",
            "path": "a.txt",
        }),
    );
    assert_eq!(rest_prev["preview"]["action"], json!("write"));
    let restored = agent.ok(
        "r2-restore-at",
        "restoreCommitFile",
        json!({
            "repo": repo,
            "operationId": "op-r2-restore-at-1",
            "stateToken": token,
            "commitOid": c1,
            "mode": "at",
            "path": "a.txt",
        }),
    );
    assert_eq!(restored["receipt"]["state"], json!("completed"));
    assert_eq!(restored["restore"]["action"], json!("write"));
    assert_eq!(
        std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(),
        "v1\n"
    );
    // 索引保持干净（仅工作区改动）
    assert!(git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"])
        .trim()
        .is_empty());
    token = token_of(&restored);

    // 对 c2 新增的 added.txt 执行 mode: "before" -> 删除工作区文件但不写索引
    let del_prev = agent.ok(
        "r2-prev-before",
        "restoreCommitFilePreview",
        json!({
            "repo": repo,
            "commitOid": c2,
            "parentOid": c1,
            "mode": "before",
            "path": "added.txt",
        }),
    );
    assert_eq!(del_prev["preview"]["action"], json!("delete"));
    let deleted = agent.ok(
        "r2-restore-before",
        "restoreCommitFile",
        json!({
            "repo": repo,
            "operationId": "op-r2-restore-before-1",
            "stateToken": token,
            "commitOid": c2,
            "parentOid": c1,
            "mode": "before",
            "path": "added.txt",
        }),
    );
    assert_eq!(deleted["receipt"]["state"], json!("completed"));
    assert_eq!(deleted["restore"]["action"], json!("delete"));
    assert!(!fixture.repo.join("added.txt").exists());
    assert!(git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"])
        .trim()
        .is_empty());

    // 还原工作区以便测试 R3
    git(&fixture.repo, &fixture.config, &["checkout", "--", "a.txt", "added.txt"]);

    // R3: bisectState / bisectStart / bisectMark / bisectReset + 脏工作区拒绝 + 外部终端接管
    let b_idle = agent.ok("r3-idle", "bisectState", json!({ "repo": repo }));
    assert_eq!(b_idle["bisect"]["active"], json!(false));

    fixture.write("a.txt", "dirty-before-bisect\n");
    let st = agent.ok("st-r3-dirty", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();
    assert_eq!(
        agent.error_code(
            "r3-start-dirty",
            "bisectStart",
            json!({
                "repo": repo,
                "operationId": "op-r3-start-dirty-1",
                "stateToken": token,
                "badRev": c3,
                "goodRev": c1,
            })
        ),
        "bisect_dirty"
    );
    git(&fixture.repo, &fixture.config, &["checkout", "--", "a.txt"]);
    let st = agent.ok("st-r3-clean", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();

    let b_start = agent.ok(
        "r3-start",
        "bisectStart",
        json!({
            "repo": repo,
            "operationId": "op-r3-start-1",
            "stateToken": token,
            "badRev": c3,
            "goodRev": c1,
        }),
    );
    assert_eq!(b_start["receipt"]["state"], json!("completed"));
    assert_eq!(b_start["bisect"]["bisectState"]["active"], json!(true));
    assert_eq!(b_start["bisect"]["bisectState"]["currentOid"], json!(c2));
    token = token_of(&b_start);

    let b_mark = agent.ok(
        "r3-mark",
        "bisectMark",
        json!({
            "repo": repo,
            "operationId": "op-r3-mark-1",
            "stateToken": token,
            "verdict": "good",
        }),
    );
    assert_eq!(b_mark["receipt"]["state"], json!("completed"));
    assert_eq!(b_mark["bisect"]["bisectState"]["culpritOid"], json!(c3));
    token = token_of(&b_mark);

    let b_reset = agent.ok(
        "r3-reset",
        "bisectReset",
        json!({
            "repo": repo,
            "operationId": "op-r3-reset-1",
            "stateToken": token,
            "confirmDirty": false,
        }),
    );
    assert_eq!(b_reset["receipt"]["state"], json!("completed"));
    assert_eq!(b_reset["bisect"]["bisectState"]["active"], json!(false));
    assert_eq!(b_reset["bisect"]["snapshot"]["branch"]["name"], json!("main"));

    // 模拟外部终端启动 bisect -> bisectState 自动接管并能通过 bisectReset 退出
    git(&fixture.repo, &fixture.config, &["bisect", "start", &c3, &c1]);
    let ext_state = agent.ok("r3-ext-state", "bisectState", json!({ "repo": repo }));
    assert_eq!(ext_state["bisect"]["active"], json!(true));
    assert_eq!(ext_state["bisect"]["badOid"], json!(c3));
    let st = agent.ok("st-r3-ext", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();
    let ext_reset = agent.ok(
        "r3-ext-reset",
        "bisectReset",
        json!({
            "repo": repo,
            "operationId": "op-r3-ext-reset-1",
            "stateToken": token,
            "confirmDirty": false,
        }),
    );
    assert_eq!(ext_reset["receipt"]["state"], json!("completed"));
    assert_eq!(ext_reset["bisect"]["bisectState"]["active"], json!(false));

    // R4: cleanPreview（目录/忽略区分）+ cleanUntracked（精确清理 + 跳过嵌套 Git 仓库）
    fixture.write("drop.txt", "drop\n");
    fixture.write("keep.txt", "keep\n");
    fixture.write("app.log", "ignored\n");
    std::fs::create_dir_all(fixture.repo.join("scratch")).unwrap();
    fixture.write("scratch/tmp.txt", "dir-file\n");
    // 嵌套 Git 仓库：绝不得被清理
    let nested = fixture.repo.join("nested-sub");
    std::fs::create_dir_all(&nested).unwrap();
    git(&nested, &fixture.config, &["init", "-b", "main"]);
    std::fs::write(nested.join("inner.txt"), "safe\n").unwrap();

    let clean_prev = agent.ok(
        "r4-preview",
        "cleanPreview",
        json!({
            "repo": repo,
            "includeDirectories": true,
            "includeIgnored": true,
        }),
    );
    let clean_entries = clean_prev["preview"]["entries"].as_array().unwrap();
    assert!(clean_entries
        .iter()
        .any(|e| e["path"] == json!("drop.txt") && e["ignored"] == json!(false)));
    assert!(clean_entries
        .iter()
        .any(|e| e["path"] == json!("app.log") && e["ignored"] == json!(true)));
    assert!(clean_entries
        .iter()
        .any(|e| e["path"] == json!("scratch") && e["isDir"] == json!(true)));
    assert!(!clean_entries
        .iter()
        .any(|e| e["path"] == json!("nested-sub")));

    let st = agent.ok("st-r4", "status", json!({ "repo": repo }));
    token = st["stateToken"].as_str().unwrap().to_string();
    let cleaned = agent.ok(
        "r4-clean",
        "cleanUntracked",
        json!({
            "repo": repo,
            "operationId": "op-r4-clean-1",
            "stateToken": token,
            "paths": ["drop.txt", "app.log", "scratch", "nested-sub"],
            "includeDirectories": true,
            "includeIgnored": true,
        }),
    );
    assert_eq!(cleaned["receipt"]["state"], json!("completed"));
    assert!(!fixture.repo.join("drop.txt").exists());
    assert!(!fixture.repo.join("app.log").exists());
    assert!(!fixture.repo.join("scratch").exists());
    assert!(fixture.repo.join("keep.txt").exists(), "未勾选文件必须保留");
    assert!(fixture.repo.join("a.txt").exists(), "已跟踪文件必须保留");
    assert!(nested.join("inner.txt").exists(), "嵌套 Git 仓库必须跳过");
}

#[test]
fn tag_range_reads_the_commits_between_tags_and_lists_kind_metadata() {
    let fixture = Fixture::new("tag-range");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("initial");
    let base = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    git(&fixture.repo, &fixture.config, &["tag", "v1"]);
    fixture.write("b.txt", "b\n");
    fixture.commit_all("second");
    fixture.write("c.txt", "c\n");
    fixture.commit_all("third");
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    git(&fixture.repo, &fixture.config, &["tag", "-a", "v2", "-m", "Release two", "-m", "notes\nmore"]);

    let mut agent = fixture.agent();
    let hello = agent.ok("hello", "hello", json!({ "client": "test" }));
    assert!(hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|op| op == "tagRange"));
    open(&mut agent, &fixture.repo_str());
    let repo = fixture.repo_str();

    let tags = agent.ok("tags-1", "tagState", json!({ "repo": repo }))["tags"]["tags"].clone();
    let find = |name: &str| {
        tags.as_array()
            .unwrap()
            .iter()
            .find(|tag| tag["name"] == json!(name))
            .unwrap()
            .clone()
    };
    let v1 = find("v1");
    assert_eq!(v1["annotated"], json!(false));
    assert_eq!(v1["message"], json!(""));
    assert_eq!(v1["commitSubject"], json!("initial"));
    let v2 = find("v2");
    assert_eq!(v2["annotated"], json!(true));
    assert_eq!(v2["message"], json!("Release two"));
    assert_eq!(v2["body"], json!("notes\nmore"));
    assert_eq!(v2["tagger"], json!("Twiglane Test"));
    assert_eq!(v2["commitSubject"], json!("third"));

    let range = agent.ok(
        "range-1",
        "tagRange",
        json!({ "repo": repo, "headOid": head, "baseOid": base, "offset": 0 }),
    )["tagRange"]
        .clone();
    assert_eq!(range["total"], json!(2));
    assert_eq!(range["pageSize"], json!(100));
    assert_eq!(range["hasMore"], json!(false));
    assert_eq!(range["headOid"], json!(head));
    assert_eq!(range["baseOid"], json!(base));
    assert_eq!(range["inCurrentBranch"], json!(true));
    let summaries: Vec<&str> = range["commits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|commit| commit["summary"].as_str().unwrap())
        .collect();
    assert_eq!(summaries, ["third", "second"]);

    // 第一个标签没有起点：baseOid 为 null 或缺省都从仓库起点算。
    let rooted = agent.ok(
        "range-2",
        "tagRange",
        json!({ "repo": repo, "headOid": base, "baseOid": null }),
    )["tagRange"]
        .clone();
    assert_eq!(rooted["total"], json!(1));
    assert_eq!(rooted["baseOid"], json!(null));
    let rooted = agent.ok("range-3", "tagRange", json!({ "repo": repo, "headOid": head }))["tagRange"]
        .clone();
    assert_eq!(rooted["total"], json!(3));

    assert_eq!(
        agent.error_code("range-4", "tagRange", json!({ "repo": repo, "headOid": "HEAD" })),
        "invalid_revision"
    );
    assert_eq!(
        agent.error_code(
            "range-5",
            "tagRange",
            json!({ "repo": repo, "headOid": head, "baseOid": "--all" })
        ),
        "invalid_revision"
    );
    assert_eq!(
        agent.error_code("range-6", "tagRange", json!({ "repo": repo })),
        "invalid_request"
    );
}

/* ------------------------------------------------------------------ *
 * 标签、区间、配置、忽略规则与放弃备份补强（R2、R3、R5、R6、R8、R10、R17）：远端齐平黑盒验证
 * ------------------------------------------------------------------ */

/// 带标准输入的 git：fast-import 等需要把数据流写进去。
fn git_stdin(dir: &Path, config: &Path, args: &[&str], input: &[u8]) -> String {
    let mut child = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", config)
        .env("GIT_AUTHOR_NAME", "Twiglane Test")
        .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
        .env("GIT_COMMITTER_NAME", "Twiglane Test")
        .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("git 应能运行");
    child.stdin.take().unwrap().write_all(input).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "git {args:?} 失败：{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).to_string()
}

/// 用 fast-import 在 `main` 上快速追加 `count` 个线性提交（每个提交改同一个文件），并检出结果。
fn fast_import_commits(fixture: &Fixture, count: usize) {
    let mut stream = Vec::with_capacity(count * 160);
    for index in 0..count {
        let message = format!("feat: change {index}\n");
        let content = format!("line {index}\n");
        stream.extend_from_slice(b"commit refs/heads/main\n");
        stream.extend_from_slice(
            format!("committer Twiglane Test <twiglane-test@example.com> {} +0000\n", 1_700_000_000 + index).as_bytes(),
        );
        stream.extend_from_slice(format!("data {}\n{message}", message.len()).as_bytes());
        stream.extend_from_slice(format!("M 644 inline counter.txt\ndata {}\n{content}\n", content.len()).as_bytes());
    }
    git_stdin(&fixture.repo, &fixture.config, &["fast-import", "--quiet"], &stream);
    git(&fixture.repo, &fixture.config, &["reset", "--hard", "-q", "main"]);
}

/// 写入前重新取一次令牌：测试里用 git 命令行直接改仓库后，旧令牌按设计会被拒绝。
fn fresh_token(agent: &mut Agent, repo: &str) -> Value {
    agent.ok("fresh-status", "status", json!({ "repo": repo }))["stateToken"].clone()
}

fn rev(fixture: &Fixture, revision: &str) -> String {
    git(&fixture.repo, &fixture.config, &["rev-parse", revision]).trim().to_string()
}

fn tag_entry(tags: &Value, name: &str) -> Value {
    tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tag| tag["name"] == json!(name))
        .unwrap_or_else(|| panic!("标签列表应包含 {name}：{tags}"))
        .clone()
}

#[test]
fn hello_declares_the_tag_config_ignore_and_discard_backup_capabilities() {
    let fixture = Fixture::new("t14-hello");
    let mut agent = fixture.agent();
    let hello = agent.ok("hello", "hello", json!({ "client": "test" }));
    let caps: Vec<&str> = hello["capabilities"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    for expected in [
        "tagMove",
        "tagPushForce",
        "tagFetch",
        "tagVerify",
        "changelogChunk",
        "compareFilesPage",
        "gitConfigListAll",
        "ignoreFileRead",
        "ignoreFileWrite",
        "ignoredTrackedFiles",
        "untrackPaths",
        "discardBackupsList",
        "discardBackupRestore",
    ] {
        assert!(caps.contains(&expected), "missing capability {expected}");
    }
    let features: Vec<&str> = hello["features"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert!(features.contains(&"discardBackup"), "missing feature discardBackup：{features:?}");
}

#[test]
fn tag_move_keeps_the_kind_checks_the_expected_object_and_leaves_a_receipt() {
    let fixture = Fixture::new("t14-tag-move");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("first");
    let first = rev(&fixture, "HEAD");
    git(&fixture.repo, &fixture.config, &["tag", "light"]);
    git(&fixture.repo, &fixture.config, &["tag", "-a", "notes", "-m", "Release notes", "-m", "kept body"]);
    fixture.write("a.txt", "b\n");
    fixture.commit_all("second");
    let second = rev(&fixture, "HEAD");
    let notes_object = rev(&fixture, "refs/tags/notes");
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    // 轻量标签移动后仍是轻量标签。
    let moved = agent.ok("tag-move-light", "tagMove", json!({
        "repo": repo, "operationId": "op-tag-move-light", "stateToken": opened["stateToken"],
        "name": "light", "expectedOid": first, "target": second,
    }));
    assert_eq!(moved["receipt"]["state"], "completed");
    assert_eq!(moved["receipt"]["op"], "tagMove");
    let light = tag_entry(&moved["tags"], "light");
    assert_eq!(light["targetOid"], json!(second));
    assert_eq!(light["annotated"], json!(false));
    assert_eq!(git(&fixture.repo, &fixture.config, &["cat-file", "-t", "refs/tags/light"]).trim(), "commit");

    // 同一 operationId 重放完成结果，不再移动第二次。
    let replay = agent.ok("tag-move-replay", "tagMove", json!({
        "repo": repo, "operationId": "op-tag-move-light", "stateToken": opened["stateToken"],
        "name": "light", "expectedOid": first, "target": second,
    }));
    assert_eq!(replay["replayed"], json!(true));

    // 附注标签不给新说明：重打为附注并沿用原说明。
    let annotated = agent.ok("tag-move-notes", "tagMove", json!({
        "repo": repo, "operationId": "op-tag-move-notes", "stateToken": token_of(&moved),
        "name": "notes", "expectedOid": notes_object, "target": second,
    }));
    let notes = tag_entry(&annotated["tags"], "notes");
    assert_eq!(notes["annotated"], json!(true));
    assert_eq!(notes["targetOid"], json!(second));
    assert_eq!(notes["message"], json!("Release notes"));
    assert_eq!(notes["body"], json!("kept body"));
    assert_ne!(notes["objectOid"], json!(notes_object), "重打后标签对象是新的");

    // 别处已改动标签：以界面看到的旧值作为期望时拒绝，标签保持别处的新指向。
    git(&fixture.repo, &fixture.config, &["tag", "-f", "light", &first]);
    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("tag-move-stale", "tagMove", json!({
        "repo": repo, "operationId": "op-tag-move-stale", "stateToken": token,
        "name": "light", "expectedOid": second, "target": second,
    }));
    assert_eq!(code, "tag_changed");
    assert_eq!(rev(&fixture, "refs/tags/light"), first);
    let failed = agent.ok("tag-move-receipt", "receipt", json!({ "repo": repo, "operationId": "op-tag-move-stale" }));
    assert_eq!(failed["receipt"]["state"], "failed");

    // 目标不是有效提交：不移动。
    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("tag-move-target", "tagMove", json!({
        "repo": repo, "operationId": "op-tag-move-target", "stateToken": token,
        "name": "light", "expectedOid": first, "target": "no-such-revision",
    }));
    assert_eq!(code, "tag_target");
    assert_eq!(rev(&fixture, "refs/tags/light"), first);
}

/// 本地 main 已推到 `origin.git`；返回裸仓库路径。
fn tag_origin(fixture: &Fixture) -> PathBuf {
    let base = base_of(fixture);
    git(&base, &fixture.config, &["init", "--bare", "origin.git"]);
    let origin = base.join("origin.git");
    git(&fixture.repo, &fixture.config, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["push", "-q", "origin", "main"]);
    origin
}

fn origin_ref(fixture: &Fixture, origin: &Path, reference: &str) -> Option<String> {
    let output = Command::new("git")
        .arg("--git-dir")
        .arg(origin)
        .args(["rev-parse", "--verify", "--quiet", reference])
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", &fixture.config)
        .output()
        .unwrap();
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[test]
fn tag_push_force_overwrites_only_under_a_matching_lease() {
    let fixture = Fixture::new("t14-tag-push-force");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("first");
    let first = rev(&fixture, "HEAD");
    fixture.write("a.txt", "b\n");
    fixture.commit_all("second");
    let second = rev(&fixture, "HEAD");
    let origin = tag_origin(&fixture);
    git(&fixture.repo, &fixture.config, &["tag", "v1", &first]);
    git(&fixture.repo, &fixture.config, &["push", "-q", "origin", "refs/tags/v1"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    let moved = agent.ok("push-force-move", "tagMove", json!({
        "repo": repo, "operationId": "op-push-force-move", "stateToken": opened["stateToken"],
        "name": "v1", "expectedOid": first, "target": second,
    }));
    // 期望值与远程一致：覆盖远程标签。
    let pushed = agent.ok("push-force-ok", "tagPushForce", json!({
        "repo": repo, "operationId": "op-push-force-ok", "stateToken": token_of(&moved),
        "remote": "origin", "name": "v1", "expectedRemoteOid": first,
    }));
    assert_eq!(pushed["receipt"]["state"], "completed");
    assert_eq!(pushed["receipt"]["op"], "tagPushForce");
    assert_eq!(origin_ref(&fixture, &origin, "refs/tags/v1").as_deref(), Some(second.as_str()));

    // 别人把远程标签改回去了：界面仍以看到的 second 为期望值，lease 拒绝，远程保持别人的值。
    git(&base_of(&fixture), &fixture.config, &["--git-dir", origin.to_str().unwrap(), "update-ref", "refs/tags/v1", &first]);
    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("push-force-stale", "tagPushForce", json!({
        "repo": repo, "operationId": "op-push-force-stale", "stateToken": token,
        "remote": "origin", "name": "v1", "expectedRemoteOid": second,
    }));
    assert_eq!(code, "lease_rejected");
    assert_eq!(origin_ref(&fixture, &origin, "refs/tags/v1").as_deref(), Some(first.as_str()));
    let failed = agent.ok("push-force-receipt", "receipt", json!({ "repo": repo, "operationId": "op-push-force-stale" }));
    assert_eq!(failed["receipt"]["state"], "failed");

    // 没有期望值表示「远程不应有此标签」：远程不存在时创建，已存在时拒绝。
    git(&fixture.repo, &fixture.config, &["tag", "v2", &second]);
    let token = fresh_token(&mut agent, &repo);
    let created = agent.ok("push-force-new", "tagPushForce", json!({
        "repo": repo, "operationId": "op-push-force-new", "stateToken": token,
        "remote": "origin", "name": "v2",
    }));
    assert_eq!(created["receipt"]["state"], "completed");
    assert_eq!(origin_ref(&fixture, &origin, "refs/tags/v2").as_deref(), Some(second.as_str()));
    git(&fixture.repo, &fixture.config, &["tag", "-f", "v2", &first]);
    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("push-force-exists", "tagPushForce", json!({
        "repo": repo, "operationId": "op-push-force-exists", "stateToken": token,
        "remote": "origin", "name": "v2",
    }));
    assert_eq!(code, "lease_rejected");
    assert_eq!(origin_ref(&fixture, &origin, "refs/tags/v2").as_deref(), Some(second.as_str()));

    // 本地没有的标签不推送。
    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("push-force-missing", "tagPushForce", json!({
        "repo": repo, "operationId": "op-push-force-missing", "stateToken": token,
        "remote": "origin", "name": "ghost", "expectedRemoteOid": first,
    }));
    assert_eq!(code, "tag_missing");
}

#[test]
fn tag_fetch_pulls_single_and_all_tags_without_clobbering_local_ones() {
    let fixture = Fixture::new("t14-tag-fetch");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("first");
    let first = rev(&fixture, "HEAD");
    fixture.write("a.txt", "b\n");
    fixture.commit_all("second");
    let second = rev(&fixture, "HEAD");
    let origin = tag_origin(&fixture);
    let origin_dir = origin.to_str().unwrap().to_string();
    let base = base_of(&fixture);
    for (name, oid) in [("r1", &first), ("r2", &second), ("same", &first), ("clash", &second)] {
        git(&base, &fixture.config, &["--git-dir", &origin_dir, "update-ref", &format!("refs/tags/{name}"), oid]);
    }
    git(&fixture.repo, &fixture.config, &["tag", "same", &first]);
    git(&fixture.repo, &fixture.config, &["tag", "clash", &first]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    // 单个 / 批量：远程没有的名称报告 missing，其余拉取。
    let single = agent.ok("tag-fetch-single", "tagFetch", json!({
        "repo": repo, "operationId": "op-tag-fetch-single", "stateToken": opened["stateToken"],
        "remote": "origin", "names": ["r1", "nope"],
    }));
    assert_eq!(single["receipt"]["state"], "completed");
    let result = &single["tagFetch"];
    assert_eq!(result["all"], json!(false));
    assert_eq!(result["fetched"], json!(["r1"]));
    let issues = result["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 1, "{result}");
    assert_eq!(issues[0]["name"], "nope");
    assert_eq!(issues[0]["reason"], "missing");
    assert_eq!(rev(&fixture, "refs/tags/r1"), first);
    assert!(Command::new("git").current_dir(&fixture.repo).args(["rev-parse", "--verify", "--quiet", "refs/tags/r2"])
        .env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_CONFIG_GLOBAL", &fixture.config)
        .status().map(|status| !status.success()).unwrap(), "单个拉取不应带上其他标签");

    // 全部：只报告变化；本地同名不同指向的标签报告冲突且不覆盖。
    let all = agent.ok("tag-fetch-all", "tagFetch", json!({
        "repo": repo, "operationId": "op-tag-fetch-all", "stateToken": token_of(&single),
        "remote": "origin",
    }));
    let result = &all["tagFetch"];
    assert_eq!(result["all"], json!(true));
    assert_eq!(result["fetched"], json!(["r2"]));
    let issues = result["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 1, "{result}");
    assert_eq!(issues[0]["name"], "clash");
    assert_eq!(issues[0]["reason"], "conflict");
    assert_eq!(issues[0]["localOid"], json!(first));
    assert_eq!(issues[0]["remoteOid"], json!(second));
    assert_eq!(rev(&fixture, "refs/tags/clash"), first, "冲突标签保持本地指向");
    assert_eq!(rev(&fixture, "refs/tags/r2"), second);
    assert!(tag_entry(&result["state"], "r2")["targetOid"] == json!(second));

    // 无效名称在执行前拒绝。
    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("tag-fetch-invalid", "tagFetch", json!({
        "repo": repo, "operationId": "op-tag-fetch-invalid", "stateToken": token,
        "remote": "origin", "names": ["bad..name"],
    }));
    assert_eq!(code, "tag_invalid");
}

#[test]
fn tag_verify_classifies_unsigned_missing_and_ssh_signed_tags() {
    let fixture = Fixture::new("t14-tag-verify");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("first");
    let base = base_of(&fixture);
    let keys = base.join("keys");
    std::fs::create_dir_all(&keys).unwrap();
    let key = keys.join("signer");
    let keygen = Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", "signer@example.com", "-f"])
        .arg(&key)
        .status()
        .expect("需要 ssh-keygen 生成测试签名密钥");
    assert!(keygen.success());
    let public = keys.join("signer.pub");
    let allowed = keys.join("allowed_signers");
    std::fs::write(&allowed, format!("signer@example.com {}", std::fs::read_to_string(&public).unwrap())).unwrap();
    git(&fixture.repo, &fixture.config, &["config", "gpg.format", "ssh"]);
    git(&fixture.repo, &fixture.config, &["config", "user.signingkey", public.to_str().unwrap()]);
    git(&fixture.repo, &fixture.config, &["tag", "light"]);
    git(&fixture.repo, &fixture.config, &["tag", "-a", "plain", "-m", "plain"]);
    git(&fixture.repo, &fixture.config, &["tag", "-s", "signed", "-m", "signed release"]);
    let signed_object = rev(&fixture, "refs/tags/signed");
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);

    let verify = |agent: &mut Agent, id: &str| {
        let report = agent.ok(id, "tagVerify", json!({ "repo": repo, "names": ["light", "plain", "signed", "ghost", "light"] }));
        report["tagVerify"]["results"].as_array().unwrap().clone()
    };
    let results = verify(&mut agent, "verify-1");
    assert_eq!(results.len(), 4, "重复名称只验证一次：{results:?}");
    let by_name = |results: &[Value], name: &str| results.iter().find(|item| item["name"] == json!(name)).unwrap().clone();
    assert_eq!(by_name(&results, "light")["status"], "unsigned");
    assert_eq!(by_name(&results, "plain")["status"], "unsigned");
    let ghost = by_name(&results, "ghost");
    assert_eq!(ghost["status"], "unverifiable");
    assert_eq!(ghost["reason"], "tag_missing");
    let signed = by_name(&results, "signed");
    assert_eq!(signed["status"], "unverifiable", "{signed}");
    assert_eq!(signed["reason"], "no_allowed_signers");
    assert_eq!(signed["format"], "ssh");
    assert_eq!(signed["tagOid"], json!(signed_object));

    // 配置 allowedSignersFile 后签名有效，带签名者。
    git(&fixture.repo, &fixture.config, &["config", "gpg.ssh.allowedSignersFile", allowed.to_str().unwrap()]);
    let results = verify(&mut agent, "verify-2");
    let signed = by_name(&results, "signed");
    assert_eq!(signed["status"], "valid", "{signed}");
    assert_eq!(signed["signer"], "signer@example.com");
    assert_eq!(signed["format"], "ssh");

    // 名称无效在执行前拒绝；只读请求不改变仓库状态。
    assert_eq!(agent.error_code("verify-bad", "tagVerify", json!({ "repo": repo, "names": ["-x"] })), "tag_invalid");
}

/// 一次分块拉取的测量：游标、耗时与本块里 agent 启动的 git 子命令。
struct ChunkProbe {
    cursor: u64,
    commits: usize,
    elapsed: Duration,
    git_calls: Vec<String>,
}

/// 新追加的 GIT_TRACE 行里 `trace: built-in: git ...` 的子命令（去掉前缀）。
fn traced_git_calls(trace: &Path, seen: &mut usize) -> Vec<String> {
    let text = std::fs::read_to_string(trace).unwrap_or_default();
    let fresh = text.get(*seen..).unwrap_or_default().to_string();
    *seen = text.len();
    fresh
        .lines()
        .filter_map(|line| line.split_once("trace: built-in: git ").map(|(_, rest)| rest.to_string()))
        .collect()
}

/// 按桌面端的方式循环拉取变更日志分块（首块用引用名，之后用首块固定下来的 oid），逐块记录测量值。
fn pull_changelog_chunks(agent: &mut Agent, repo: &str, head: &str, trace: &Path) -> (Vec<Value>, Vec<ChunkProbe>, Value) {
    let mut seen = std::fs::read_to_string(trace).map(|text| text.len()).unwrap_or(0);
    let mut commits = Vec::new();
    let mut probes = Vec::new();
    let mut cursor = 0u64;
    let mut head_ref = head.to_string();
    let mut first: Option<Value> = None;
    for index in 0.. {
        assert!(index < 10_000, "分块不应无限循环");
        let started = Instant::now();
        let chunk = agent.ok(&format!("chunk-{index}"), "changelogChunk", json!({
            "repo": repo, "head": head_ref, "cursor": cursor,
        }))["changelogChunk"]
            .clone();
        let elapsed = started.elapsed();
        assert_eq!(chunk["cursor"], json!(cursor), "块的游标必须等于请求的游标");
        let items = chunk["commits"].as_array().unwrap().clone();
        assert!(items.len() <= 2000, "每块不超过 2000 条");
        if let Some(first) = &first {
            assert_eq!(chunk["headOid"], first["headOid"], "分块之间端点固定");
            assert_eq!(chunk["total"], first["total"], "分块之间总数一致");
        } else {
            head_ref = chunk["headOid"].as_str().unwrap().to_string();
            first = Some(chunk.clone());
        }
        probes.push(ChunkProbe { cursor, commits: items.len(), elapsed, git_calls: traced_git_calls(trace, &mut seen) });
        commits.extend(items);
        match chunk["nextCursor"].as_u64() {
            Some(next) => {
                assert_eq!(next, cursor + probes.last().unwrap().commits as u64, "nextCursor 紧接本块");
                cursor = next;
            }
            None => break,
        }
    }
    (commits, probes, first.unwrap())
}

fn report_chunk_probes(label: &str, total: u64, probes: &[ChunkProbe]) {
    eprintln!("[{label}] changelogChunk total={total} chunks={}", probes.len());
    for (index, probe) in probes.iter().enumerate() {
        let counts = probe.git_calls.iter().filter(|call| call.starts_with("rev-list") && call.contains("--count")).count();
        let logs: Vec<&str> = probe
            .git_calls
            .iter()
            .filter(|call| call.starts_with("log"))
            .filter_map(|call| call.split_whitespace().find(|arg| arg.starts_with("--skip=")))
            .collect();
        let commands: Vec<&str> =
            probe.git_calls.iter().filter_map(|call| call.split_whitespace().next()).collect();
        eprintln!(
            "[{label}] chunk#{index} cursor={} commits={} elapsed_ms={:.1} git_calls={} rev_list_count={} log_skip={:?} commands={:?}",
            probe.cursor,
            probe.commits,
            probe.elapsed.as_secs_f64() * 1000.0,
            probe.git_calls.len(),
            counts,
            logs,
            commands,
        );
    }
}

/// 本块里完整列出区间的 `rev-list`（不含 `--count`）次数。
fn range_listings(probe: &ChunkProbe) -> usize {
    probe.git_calls.iter().filter(|call| call.starts_with("rev-list") && !call.contains("--count")).count()
}

/// 分块线性化的结构断言：任何一块都不再 `rev-list --count` 全区间、不再 `log --skip` 定位；
/// 区间只在 `listed_at` 列出的那些块里完整列出一次，其余块命中 agent 的 spool、只为本块取元数据。
fn assert_chunks_are_linear(label: &str, probes: &[ChunkProbe], listed_at: &[usize]) {
    for (index, probe) in probes.iter().enumerate() {
        let calls = &probe.git_calls;
        assert!(
            !calls.iter().any(|call| call.starts_with("rev-list") && call.contains("--count")),
            "[{label}] chunk#{index} 不应再对全区间 rev-list --count：{calls:?}"
        );
        assert!(
            !calls.iter().any(|call| call.contains("--skip=")),
            "[{label}] chunk#{index} 不应再用 log --skip 定位游标：{calls:?}"
        );
        let expected = usize::from(listed_at.contains(&index));
        assert_eq!(range_listings(probe), expected, "[{label}] chunk#{index} 列出区间的次数：{calls:?}");
        if probe.commits > 0 {
            assert!(
                calls.iter().any(|call| call.starts_with("log") && call.contains("--stdin")),
                "[{label}] chunk#{index} 应只为本块的 oid 取元数据：{calls:?}"
            );
        }
    }
}

fn changelog_trace_agent(fixture: &Fixture) -> (Agent, PathBuf) {
    let trace = base_of(fixture).join("git-trace.log");
    let trace_text = trace.to_str().unwrap().to_string();
    let agent = Agent::start_with(
        &fixture.state,
        &fixture.config,
        &[("TWIGLANE_AGENT_DISABLE_WATCH", "1"), ("GIT_TRACE", trace_text.as_str())],
    );
    (agent, trace)
}

fn chunk_oids(commits: &[Value]) -> Vec<String> {
    commits.iter().map(|commit| commit["oid"].as_str().unwrap().to_string()).collect()
}

#[test]
fn changelog_chunks_are_contiguous_across_three_chunks_and_report_their_cost() {
    let fixture = Fixture::new("t14-changelog");
    fixture.init();
    fast_import_commits(&fixture, 4_500);
    let (mut agent, trace) = changelog_trace_agent(&fixture);
    let repo = fixture.repo_str();
    open(&mut agent, &repo);

    let (commits, probes, first) = pull_changelog_chunks(&mut agent, &repo, "main", &trace);
    report_chunk_probes("4500", 4_500, &probes);
    // 线性化：只有首块列出区间，之后每块的成本与游标位置无关。
    assert_chunks_are_linear("4500", &probes, &[0]);
    assert_eq!(first["total"], json!(4_500));
    assert_eq!(first["headOid"], json!(rev(&fixture, "main")));
    assert_eq!(first["baseOid"], json!(null));
    assert_eq!(probes.iter().map(|probe| probe.commits).collect::<Vec<_>>(), [2_000, 2_000, 500]);
    // 连续性：拼接后的 oid 序列与 git 自己列出的区间完全一致，无重复无遗漏。
    let expected: Vec<String> = git(&fixture.repo, &fixture.config, &["rev-list", "--no-merges", "main"])
        .lines()
        .map(str::to_string)
        .collect();
    let actual: Vec<String> = commits.iter().map(|commit| commit["oid"].as_str().unwrap().to_string()).collect();
    assert_eq!(actual, expected);
    assert_eq!(commits[0]["subject"], "feat: change 4499");
    assert_eq!(commits[0]["author"], "Twiglane Test");
    assert!(commits[0]["date"].as_str().unwrap().starts_with("20"));

    // 指定起点与较小的 limit：只取区间内的提交，limit 生效。
    let base = rev(&fixture, "main~10");
    let chunk = agent.ok("chunk-base", "changelogChunk", json!({
        "repo": repo, "base": base, "head": "main", "cursor": 0, "limit": 4,
    }))["changelogChunk"]
        .clone();
    assert_eq!(chunk["total"], json!(10));
    assert_eq!(chunk["baseOid"], json!(base));
    assert_eq!(chunk["commits"].as_array().unwrap().len(), 4);
    assert_eq!(chunk["nextCursor"], json!(4));
    let tail = agent.ok("chunk-base-tail", "changelogChunk", json!({
        "repo": repo, "base": base, "head": chunk["headOid"], "cursor": 8, "limit": 4,
    }))["changelogChunk"]
        .clone();
    assert_eq!(tail["commits"].as_array().unwrap().len(), 2);
    assert_eq!(tail["nextCursor"], json!(null));
    assert_eq!(tail["commits"][1]["oid"], json!(rev(&fixture, "main~9")));

    // 游标越过末尾：空块、没有下一块。
    let past = agent.ok("chunk-past", "changelogChunk", json!({
        "repo": repo, "head": first["headOid"], "cursor": 9_999,
    }))["changelogChunk"]
        .clone();
    assert!(past["commits"].as_array().unwrap().is_empty());
    assert_eq!(past["nextCursor"], json!(null));

    assert_eq!(
        agent.error_code("chunk-bad", "changelogChunk", json!({ "repo": repo, "head": "--all" })),
        "invalid_revision"
    );
}

/// 规模测量（不进常规测试）：`cargo test --manifest-path remote-agent/v2/Cargo.toml --release
/// changelog_chunk_cost_grows -- --ignored --nocapture`。逐块输出耗时与 git 调用。改用 spool 之前每块都
/// 重新 `rev-list --count` 全区间并 `--skip` 到游标，总耗时近似随提交数平方增长（10 万提交约 46.9 s）；
/// 现在断言只有首块列出区间，并打印首块之后前、后各五块的平均耗时，用来确认各块耗时基本持平。
/// 耗时只打印不断言，避免机器负载造成误报。
#[test]
#[ignore]
fn changelog_chunk_cost_grows_with_the_cursor_at_scale() {
    for count in [20_000usize, 100_000] {
        let fixture = Fixture::new("t14-changelog-scale");
        fixture.init();
        fast_import_commits(&fixture, count);
        let (mut agent, trace) = changelog_trace_agent(&fixture);
        let repo = fixture.repo_str();
        open(&mut agent, &repo);
        let started = Instant::now();
        let (commits, probes, _) = pull_changelog_chunks(&mut agent, &repo, "main", &trace);
        let total = started.elapsed();
        assert_eq!(commits.len(), count);
        report_chunk_probes(&count.to_string(), count as u64, &probes);
        assert_chunks_are_linear(&count.to_string(), &probes, &[0]);
        let mean_ms = |probes: &[ChunkProbe]| {
            probes.iter().map(|probe| probe.elapsed.as_secs_f64() * 1000.0).sum::<f64>() / probes.len().max(1) as f64
        };
        let rest = &probes[1..];
        let window = rest.len().min(5);
        eprintln!(
            "[{count}] all chunks elapsed_ms={:.1} first_ms={:.1} early_mean_ms={:.1} late_mean_ms={:.1}",
            total.as_secs_f64() * 1000.0,
            probes[0].elapsed.as_secs_f64() * 1000.0,
            mean_ms(&rest[..window]),
            mean_ms(&rest[rest.len() - window..]),
        );
    }
}

/// 按指定方式拉取一次完整导出：`pin_oid` 为真时与新桌面端一样从第二块起传首块固定的 oid，
/// 为假时模拟只会反复传引用名的旧桌面端。从 `start` 游标开始，最多拉 `max_chunks` 块。
#[allow(clippy::too_many_arguments)]
fn pull_chunks_as(
    agent: &mut Agent,
    repo: &str,
    head: &str,
    pin_oid: bool,
    include_merges: bool,
    limit: u64,
    start: u64,
    max_chunks: usize,
    trace: &Path,
    tag: &str,
) -> (Vec<Value>, Vec<ChunkProbe>, Value) {
    let mut seen = std::fs::read_to_string(trace).map(|text| text.len()).unwrap_or(0);
    let mut commits = Vec::new();
    let mut probes = Vec::new();
    let mut cursor = start;
    let mut head_ref = head.to_string();
    let mut first: Option<Value> = None;
    for index in 0..max_chunks {
        let started = Instant::now();
        let chunk = agent.ok(&format!("{tag}-{index}"), "changelogChunk", json!({
            "repo": repo, "head": head_ref, "cursor": cursor, "limit": limit, "includeMerges": include_merges,
        }))["changelogChunk"]
            .clone();
        let elapsed = started.elapsed();
        assert_eq!(chunk["cursor"], json!(cursor), "[{tag}] 块的游标必须等于请求的游标");
        let items = chunk["commits"].as_array().unwrap().clone();
        assert!(items.len() as u64 <= limit, "[{tag}] limit 生效");
        match &first {
            Some(first) => {
                assert_eq!(chunk["headOid"], first["headOid"], "[{tag}] 分块之间端点固定");
                assert_eq!(chunk["total"], first["total"], "[{tag}] 分块之间总数一致");
            }
            None => {
                if pin_oid {
                    head_ref = chunk["headOid"].as_str().unwrap().to_string();
                }
                first = Some(chunk.clone());
            }
        }
        probes.push(ChunkProbe { cursor, commits: items.len(), elapsed, git_calls: traced_git_calls(trace, &mut seen) });
        commits.extend(items);
        match chunk["nextCursor"].as_u64() {
            Some(next) => {
                assert_eq!(next, cursor + probes.last().unwrap().commits as u64, "[{tag}] nextCursor 紧接本块");
                cursor = next;
            }
            None => break,
        }
    }
    (commits, probes, first.unwrap())
}

/// 分块线性化之后的协议齐平：新旧桌面端的拉取方式、中途放弃再重来、同一游标重试、
/// spool 缺失（导出已结束或 agent 重启）、含与不含合并提交交替进行、导出中途分支前移，
/// 结果都与 `git rev-list` 逐条一致，且任何一块都不再 `rev-list --count` / `log --skip`。
#[test]
fn changelog_chunks_stay_exact_when_the_agent_spool_is_reused_rebuilt_or_keyed_apart() {
    let fixture = Fixture::new("t14-changelog-spool");
    fixture.init();
    fast_import_commits(&fixture, 30);
    // 一个合并提交：含与不含合并提交是两个不同的区间。
    git(&fixture.repo, &fixture.config, &["checkout", "-q", "-b", "side", "main~3"]);
    fixture.write("side.txt", "side\n");
    fixture.commit_all("feat: side work");
    git(&fixture.repo, &fixture.config, &["checkout", "-q", "main"]);
    git(&fixture.repo, &fixture.config, &["merge", "--no-ff", "-q", "-m", "merge side", "side"]);
    let list = |args: &[&str]| -> Vec<String> {
        git(&fixture.repo, &fixture.config, args).lines().map(str::to_string).collect()
    };
    let no_merges = list(&["rev-list", "--no-merges", "main"]);
    let with_merges = list(&["rev-list", "main"]);
    assert_eq!(no_merges.len(), 31);
    assert_eq!(with_merges.len(), 32);
    let head_oid = rev(&fixture, "main");

    let (mut agent, trace) = changelog_trace_agent(&fixture);
    let repo = fixture.repo_str();
    open(&mut agent, &repo);

    // 新桌面端：第二块起传 oid。只有首块列出区间，结果与本地顺序一致。
    let (commits, probes, first) = pull_chunks_as(&mut agent, &repo, "main", true, false, 7, 0, 100, &trace, "new");
    report_chunk_probes("spool-new", 31, &probes);
    assert_eq!(first["total"], json!(31));
    assert_eq!(first["headOid"], json!(head_oid));
    assert_eq!(probes.len(), 5);
    assert_eq!(chunk_oids(&commits), no_merges);
    assert_chunks_are_linear("spool-new", &probes, &[0]);

    // 旧桌面端：每块都传引用名。上一轮最后一块已释放 spool，所以首块重新列出一次，
    // 之后每块先 rev-parse 引用名再命中同一个 spool。
    let (commits, probes, _) = pull_chunks_as(&mut agent, &repo, "main", false, false, 7, 0, 100, &trace, "old");
    report_chunk_probes("spool-old", 31, &probes);
    assert_eq!(chunk_oids(&commits), no_merges);
    assert_chunks_are_linear("spool-old", &probes, &[0]);

    // 含合并提交与不含合并提交交替推进：各自只在自己的首块列出一次，互不串用。
    let mut seen = std::fs::read_to_string(&trace).unwrap().len();
    let mut cursors = [Some(0u64), Some(0u64)];
    let mut merged: [Vec<Value>; 2] = [Vec::new(), Vec::new()];
    let mut listings = [Vec::new(), Vec::new()];
    let mut step = 0;
    while cursors.iter().any(Option::is_some) {
        for (slot, include_merges) in [(0usize, true), (1usize, false)] {
            let Some(cursor) = cursors[slot] else { continue };
            let head = if cursor == 0 { json!("main") } else { json!(head_oid) };
            let chunk = agent.ok(&format!("mix-{step}"), "changelogChunk", json!({
                "repo": repo, "head": head, "cursor": cursor, "limit": 6, "includeMerges": include_merges,
            }))["changelogChunk"]
                .clone();
            step += 1;
            let calls = traced_git_calls(&trace, &mut seen);
            let probe = ChunkProbe { cursor, commits: 0, elapsed: Duration::ZERO, git_calls: calls };
            assert!(!probe.git_calls.iter().any(|call| call.contains("--skip=") || call.contains("--count")), "{:?}", probe.git_calls);
            listings[slot].push(range_listings(&probe));
            merged[slot].extend(chunk["commits"].as_array().unwrap().iter().cloned());
            cursors[slot] = chunk["nextCursor"].as_u64();
            assert_eq!(chunk["total"], json!(if include_merges { 32 } else { 31 }));
        }
    }
    assert_eq!(chunk_oids(&merged[0]), with_merges, "含合并提交的导出");
    assert_eq!(chunk_oids(&merged[1]), no_merges, "不含合并提交的导出");
    assert!(merged[0].iter().any(|commit| commit["subject"] == "merge side"));
    for (slot, counts) in listings.iter().enumerate() {
        assert_eq!(counts[0], 1, "slot {slot} 首块列出区间：{counts:?}");
        assert!(counts[1..].iter().all(|count| *count == 0), "slot {slot} 之后都命中 spool：{counts:?}");
    }

    // 中途放弃（桌面端取消不通知 agent）再重新导出：留下的 spool 被直接复用，结果不变。
    let (partial, probes, _) = pull_chunks_as(&mut agent, &repo, "main", true, false, 7, 0, 2, &trace, "abandon");
    assert_eq!(chunk_oids(&partial), no_merges[..14]);
    assert_chunks_are_linear("spool-abandon", &probes, &[0]);
    // 同一游标重试两次：内容完全一致。
    let (retry_a, _, _) = pull_chunks_as(&mut agent, &repo, &head_oid, true, false, 7, 7, 1, &trace, "retry-a");
    let (retry_b, probes, _) = pull_chunks_as(&mut agent, &repo, &head_oid, true, false, 7, 7, 1, &trace, "retry-b");
    assert_eq!(retry_a, retry_b);
    assert_eq!(chunk_oids(&retry_b), no_merges[7..14]);
    assert_chunks_are_linear("spool-retry", &probes, &[]);
    let (commits, probes, _) = pull_chunks_as(&mut agent, &repo, "main", true, false, 7, 0, 100, &trace, "restart");
    assert_eq!(chunk_oids(&commits), no_merges);
    assert_chunks_are_linear("spool-restart", &probes, &[]);

    // spool 已释放（上一轮发出了最后一块）时从中间游标续拉：重新列出一次，内容与总数不变。
    let (tail, probes, middle) = pull_chunks_as(&mut agent, &repo, &head_oid, true, false, 7, 14, 1, &trace, "rebuild");
    assert_eq!(middle["total"], json!(31));
    assert_eq!(middle["nextCursor"], json!(21));
    assert_eq!(chunk_oids(&tail), no_merges[14..21]);
    assert_chunks_are_linear("spool-rebuild", &probes, &[0]);

    // agent 重启（新进程没有任何 spool）后接着拉，同时分支已前移：端点是 oid，区间不变。
    drop(agent);
    fixture.write("later.txt", "later\n");
    fixture.commit_all("feat: after the export started");
    let (mut agent, trace) = changelog_trace_agent(&fixture);
    open(&mut agent, &repo);
    let (rest, probes, resumed) = pull_chunks_as(&mut agent, &repo, &head_oid, true, false, 7, 21, 100, &trace, "resume");
    assert_eq!(resumed["total"], json!(31));
    assert_eq!(resumed["headOid"], json!(head_oid));
    assert_eq!(chunk_oids(&rest), no_merges[21..]);
    assert_chunks_are_linear("spool-resume", &probes, &[0]);
    // 按引用名重新开始的导出看到前移后的分支：另一个区间、另一个 spool。
    let (fresh, probes, fresh_first) = pull_chunks_as(&mut agent, &repo, "main", true, false, 7, 0, 100, &trace, "moved");
    assert_eq!(fresh_first["total"], json!(32));
    assert_eq!(fresh_first["headOid"], json!(rev(&fixture, "main")));
    assert_eq!(chunk_oids(&fresh), list(&["rev-list", "--no-merges", "main"]));
    assert_chunks_are_linear("spool-moved", &probes, &[0]);
}

#[test]
fn compare_files_page_pages_the_range_with_page_scoped_stats() {
    let fixture = Fixture::new("t14-compare-page");
    fixture.init();
    let moved_body: String = (0..20).map(|line| format!("stable line {line}\n")).collect();
    fixture.write("old.txt", &moved_body);
    fixture.commit_all("base");
    let base = rev(&fixture, "HEAD");
    git(&fixture.repo, &fixture.config, &["mv", "old.txt", "renamed.txt"]);
    for index in 0..250 {
        fixture.write(&format!("files/f{index:03}.txt"), &format!("one\ntwo {index}\n"));
    }
    fixture.commit_all("many files");
    let head = rev(&fixture, "HEAD");
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);

    let mut paths: Vec<String> = Vec::new();
    let mut offset = 0u64;
    let mut pages = 0;
    loop {
        let page = agent.ok(&format!("page-{pages}"), "compareFilesPage", json!({
            "repo": repo, "base": base, "head": head, "offset": offset, "limit": 100,
        }))["compareFilesPage"]
            .clone();
        pages += 1;
        assert_eq!(page["total"], json!(251));
        assert_eq!(page["offset"], json!(offset));
        assert_eq!(page["statsScope"], "page");
        assert_eq!(page["renameDetection"], json!(true));
        let files = page["files"].as_array().unwrap();
        assert!(files.len() <= 100);
        for file in files {
            if file["path"] == "renamed.txt" {
                assert_eq!(file["status"], "renamed", "{file}");
                assert_eq!(file["originalPath"], "old.txt");
            } else {
                assert_eq!(file["additions"], json!(2), "当前页带行数统计：{file}");
            }
            paths.push(file["path"].as_str().unwrap().to_string());
        }
        offset += files.len() as u64;
        if page["hasMore"] != json!(true) {
            break;
        }
    }
    assert_eq!(pages, 3);
    let unique: std::collections::BTreeSet<&String> = paths.iter().collect();
    assert_eq!(unique.len(), 251, "分页之间无重复无遗漏");
    assert!(paths.contains(&"renamed.txt".to_string()));
    assert!(!paths.contains(&"old.txt".to_string()));

    // 没有起点：与空树比较，列出 head 的全部文件。
    let rooted = agent.ok("page-root", "compareFilesPage", json!({ "repo": repo, "head": head, "limit": 10 }))["compareFilesPage"].clone();
    assert_eq!(rooted["total"], json!(251));
    assert_eq!(rooted["files"].as_array().unwrap().len(), 10);
    assert_eq!(rooted["hasMore"], json!(true));

    assert_eq!(
        agent.error_code("page-bad", "compareFilesPage", json!({ "repo": repo, "head": "--all" })),
        "invalid_revision"
    );
}

#[test]
fn git_config_list_all_redacts_secrets_and_reports_scope_and_origin() {
    let fixture = Fixture::new("t14-config-all");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.commit_all("init");
    let local = |args: &[&str]| {
        git(&fixture.repo, &fixture.config, &[&["config", "--local"], args].concat());
    };
    local(&["user.name", "Visible Name"]);
    local(&["credential.helper", "store-helper-marker"]);
    local(&["http.extraHeader", "AUTHORIZATION: basic c2VjcmV0aGVhZGVy"]);
    local(&["remote.origin.url", "https://alice:ghp_supersecretvalue@example.com/x.git"]);
    local(&["custom.apiToken", "tok-abc123"]);
    local(&["custom.password", "hunter2pass"]);
    local(&["app.clientSecret", "s3cr3tvalue"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);

    let response = agent.ok("config-all", "gitConfigListAll", json!({ "repo": repo }));
    let all = &response["configAll"];
    assert_eq!(all["hasRepo"], json!(true));
    let wire = response.to_string();
    for secret in ["store-helper-marker", "c2VjcmV0aGVhZGVy", "ghp_supersecretvalue", "tok-abc123", "hunter2pass", "s3cr3tvalue"] {
        assert!(!wire.contains(secret), "{secret} 不应出现在应答中：{wire}");
    }
    let entries = all["entries"].as_array().unwrap();
    let entry = |key: &str| {
        entries
            .iter()
            .find(|item| item["key"].as_str().is_some_and(|value| value.eq_ignore_ascii_case(key)))
            .unwrap_or_else(|| panic!("全部配置应包含 {key}：{entries:?}"))
            .clone()
    };
    for key in ["credential.helper", "http.extraheader", "custom.apitoken", "custom.password", "app.clientsecret"] {
        let item = entry(key);
        assert_eq!(item["value"], "••••", "{key}");
        assert_eq!(item["redacted"], json!(true), "{key}");
        assert_eq!(item["scope"], "local", "{key}");
    }
    let url = entry("remote.origin.url");
    assert_eq!(url["redacted"], json!(true));
    assert!(url["value"].as_str().unwrap().contains("example.com"), "{url}");
    let name = entry("user.name");
    assert_eq!(name["value"], "Visible Name");
    assert_eq!(name["redacted"], json!(false));
    assert_eq!(name["editable"], json!(true));
    assert_eq!(name["scope"], "local");
    assert!(name["origin"].as_str().unwrap().contains("config"), "{name}");
    let global = entry("init.defaultbranch");
    assert_eq!(global["scope"], "global");
    assert_eq!(global["value"], "main");
}

#[test]
fn ignore_files_detect_conflicts_and_ignored_tracked_files_can_be_untracked() {
    let fixture = Fixture::new("t14-ignore-files");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.write("logs/app.log", "tracked log\n");
    fixture.commit_all("init");
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    let read = agent.ok("ignore-read", "ignoreFileRead", json!({ "repo": repo, "kind": "gitignore" }))["ignoreFile"].clone();
    assert_eq!(read["exists"], json!(false));
    assert_eq!(read["hash"], "");
    assert_eq!(read["path"], ".gitignore");

    let written = agent.ok("ignore-write", "ignoreFileWrite", json!({
        "repo": repo, "operationId": "op-ignore-write-1", "stateToken": opened["stateToken"],
        "kind": "gitignore", "content": "*.log\n", "expectedHash": read["hash"],
    }));
    assert_eq!(written["receipt"]["state"], "completed");
    assert_eq!(written["receipt"]["op"], "ignoreFileWrite");
    let file = &written["ignoreFile"]["file"];
    assert_eq!(file["exists"], json!(true));
    assert_eq!(file["content"], "*.log\n");
    let saved_hash = file["hash"].as_str().unwrap().to_string();
    assert_eq!(saved_hash.len(), 64);
    assert_eq!(std::fs::read_to_string(fixture.repo.join(".gitignore")).unwrap(), "*.log\n");

    // 读取后文件被别处修改：带旧哈希保存被拒绝，别处的内容保留。
    std::fs::write(fixture.repo.join(".gitignore"), "*.log\n# edited elsewhere\n").unwrap();
    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("ignore-write-stale", "ignoreFileWrite", json!({
        "repo": repo, "operationId": "op-ignore-write-2", "stateToken": token,
        "kind": "gitignore", "content": "*.tmp\n", "expectedHash": saved_hash,
    }));
    assert_eq!(code, "file_changed");
    assert_eq!(std::fs::read_to_string(fixture.repo.join(".gitignore")).unwrap(), "*.log\n# edited elsewhere\n");
    let reread = agent.ok("ignore-reread", "ignoreFileRead", json!({ "repo": repo, "kind": "gitignore" }))["ignoreFile"].clone();
    assert_ne!(reread["hash"], json!(saved_hash));
    assert_eq!(reread["content"], "*.log\n# edited elsewhere\n");

    // .git/info/exclude 同样带哈希保存。
    let exclude = agent.ok("exclude-read", "ignoreFileRead", json!({ "repo": repo, "kind": "exclude" }))["ignoreFile"].clone();
    assert_eq!(exclude["path"], ".git/info/exclude");
    let new_exclude = format!("{}/local-only/\n", exclude["content"].as_str().unwrap());
    let token = fresh_token(&mut agent, &repo);
    let saved = agent.ok("exclude-write", "ignoreFileWrite", json!({
        "repo": repo, "operationId": "op-exclude-write", "stateToken": token,
        "kind": "exclude", "content": new_exclude, "expectedHash": exclude["hash"],
    }));
    assert_eq!(saved["ignoreFile"]["file"]["kind"], "exclude");
    assert_eq!(std::fs::read_to_string(fixture.repo.join(".git/info/exclude")).unwrap(), new_exclude);

    // 被忽略规则命中但仍被跟踪的文件，可取消跟踪而保留工作区文件。
    let listed = agent.ok("ignored-tracked", "ignoredTrackedFiles", json!({ "repo": repo }))["ignoredTracked"].clone();
    assert_eq!(listed["paths"], json!(["logs/app.log"]));
    assert_eq!(listed["total"], json!(1));
    assert_eq!(listed["truncated"], json!(false));
    let token = fresh_token(&mut agent, &repo);
    let untracked = agent.ok("untrack", "untrackPaths", json!({
        "repo": repo, "operationId": "op-untrack-1", "stateToken": token, "paths": ["logs/app.log"],
    }));
    assert_eq!(untracked["receipt"]["state"], "completed");
    assert_eq!(untracked["receipt"]["op"], "untrackPaths");
    assert_eq!(untracked["untrack"]["untracked"], json!(["logs/app.log"]));
    assert_eq!(std::fs::read_to_string(fixture.repo.join("logs/app.log")).unwrap(), "tracked log\n");
    assert!(git(&fixture.repo, &fixture.config, &["ls-files", "--", "logs"]).trim().is_empty());
    assert_eq!(git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-status"]).trim(), "D\tlogs/app.log");
    let listed = agent.ok("ignored-tracked-2", "ignoredTrackedFiles", json!({ "repo": repo }))["ignoredTracked"].clone();
    assert_eq!(listed["total"], json!(0));

    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("untrack-outside", "untrackPaths", json!({
        "repo": repo, "operationId": "op-untrack-outside", "stateToken": token, "paths": ["../outside.txt"],
    }));
    assert_eq!(code, "invalid_path");
}

#[test]
fn discard_backups_are_listed_and_restored_with_conflict_confirmation() {
    let fixture = Fixture::new("t14-discard-backup");
    fixture.init();
    fixture.write("a.txt", "a\n");
    fixture.write("b.txt", "b\n");
    fixture.commit_all("init");
    fixture.write("a.txt", "changed\n");
    fixture.write("new.txt", "untracked\n");
    fixture.write("b.txt", "staged\n");
    git(&fixture.repo, &fixture.config, &["add", "b.txt"]);
    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    let discarded = agent.ok("discard-1", "discard", json!({
        "repo": repo, "operationId": "op-discard-1", "stateToken": opened["stateToken"],
        "paths": ["a.txt", "new.txt", "b.txt"], "confirm": true,
    }));
    let backup_id = discarded["discard"]["backupId"].as_str().expect("放弃后应留下备份 ID").to_string();
    assert_eq!(std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(), "a\n");
    assert!(!fixture.repo.join("new.txt").exists());
    assert!(git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]).trim().is_empty());

    let list = agent.ok("backups-1", "discardBackupsList", json!({ "repo": repo }))["discardBackups"].clone();
    let backups = list["backups"].as_array().unwrap();
    assert_eq!(backups.len(), 1);
    assert_eq!(backups[0]["id"], json!(backup_id));
    let files = backups[0]["files"].as_array().unwrap();
    let file = |path: &str| files.iter().find(|item| item["path"] == json!(path)).unwrap_or_else(|| panic!("{path} 应在备份中：{files:?}")).clone();
    assert_eq!(file("new.txt")["untracked"], json!(true));
    assert_eq!(file("a.txt")["hasWorktree"], json!(true));
    assert_eq!(file("b.txt")["hasIndex"], json!(true));
    assert!(backups[0]["expiresAt"].as_i64().unwrap() > backups[0]["createdAt"].as_i64().unwrap());

    // 旧载荷把备份 ID 放在 `id`：那是帧标识，agent 按缺少 backupId 拒绝，不写入。
    let response = agent.call("restore-legacy", "discardBackupRestore", json!({
        "repo": repo, "operationId": "op-restore-legacy", "stateToken": token_of(&discarded),
    }));
    assert_eq!(response["ok"], json!(false), "{response}");
    assert_eq!(response["error"]["code"], "invalid_request");
    assert!(response["error"]["message"].as_str().unwrap().contains("backupId"), "{response}");
    assert_eq!(std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(), "a\n");

    // 整条恢复：工作区、未跟踪文件与索引都回到放弃前。
    let restored = agent.ok("restore-1", "discardBackupRestore", json!({
        "repo": repo, "operationId": "op-restore-1", "stateToken": token_of(&discarded), "backupId": backup_id,
    }));
    assert_eq!(restored["receipt"]["state"], "completed");
    assert_eq!(restored["receipt"]["op"], "discardBackupRestore");
    let result = &restored["discardRestore"];
    assert!(result["conflicts"].as_array().unwrap().is_empty(), "{result}");
    let mut names: Vec<&str> = result["restored"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    names.sort();
    assert_eq!(names, ["a.txt", "b.txt", "new.txt"]);
    assert_eq!(std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(), "changed\n");
    assert_eq!(std::fs::read_to_string(fixture.repo.join("new.txt")).unwrap(), "untracked\n");
    assert_eq!(git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]).trim(), "b.txt");
    assert_eq!(git(&fixture.repo, &fixture.config, &["show", ":b.txt"]), "staged\n");

    // 放弃后文件又被改动：恢复报告冲突、整批不写；确认覆盖后才写入。
    let token = fresh_token(&mut agent, &repo);
    let second = agent.ok("discard-2", "discard", json!({
        "repo": repo, "operationId": "op-discard-2", "stateToken": token, "paths": ["a.txt"], "confirm": true,
    }));
    let second_id = second["discard"]["backupId"].as_str().unwrap().to_string();
    std::fs::write(fixture.repo.join("a.txt"), "edited after discard\n").unwrap();
    let token = fresh_token(&mut agent, &repo);
    let blocked = agent.ok("restore-conflict", "discardBackupRestore", json!({
        "repo": repo, "operationId": "op-restore-conflict", "stateToken": token, "backupId": second_id,
    }));
    let result = &blocked["discardRestore"];
    assert!(result["restored"].as_array().unwrap().is_empty(), "{result}");
    assert_eq!(result["conflicts"], json!([{ "path": "a.txt", "reason": "modified" }]));
    assert_eq!(std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(), "edited after discard\n");
    let token = fresh_token(&mut agent, &repo);
    let overwritten = agent.ok("restore-overwrite", "discardBackupRestore", json!({
        "repo": repo, "operationId": "op-restore-overwrite", "stateToken": token, "backupId": second_id,
        "paths": ["a.txt"], "overwrite": ["a.txt"],
    }));
    assert_eq!(overwritten["discardRestore"]["restored"], json!(["a.txt"]));
    assert_eq!(std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(), "changed\n");

    // 列表新的在前；不存在的备份不写入。
    let list = agent.ok("backups-2", "discardBackupsList", json!({ "repo": repo }))["discardBackups"].clone();
    let ids: Vec<&str> = list["backups"].as_array().unwrap().iter().map(|item| item["id"].as_str().unwrap()).collect();
    assert_eq!(ids, [second_id.as_str(), backup_id.as_str()]);
    let token = fresh_token(&mut agent, &repo);
    let code = agent.error_code("restore-missing", "discardBackupRestore", json!({
        "repo": repo, "operationId": "op-restore-missing", "stateToken": token, "backupId": "no-such-backup",
    }));
    assert_eq!(code, "discard_backup_missing");
}

#[test]
fn single_repo_ux_capabilities_and_diff_options_patch_sync() {
    let fixture = Fixture::new("single-repo-ux-diff-options");
    fixture.init();
    let mut base_lines: Vec<String> = (1..=35).map(|i| format!("line-{i:02}")).collect();
    fixture.write("app.txt", &format!("{}\n", base_lines.join("\n")));
    fixture.commit_all("init");
    let c1 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();

    base_lines[3] = "line-04-v2".to_string();
    fixture.write("app.txt", &format!("{}\n", base_lines.join("\n")));
    fixture.commit_all("v2");
    let c2 = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();

    // 在工作区同时改动两处远距离行
    base_lines[3] = "line-04-wip".to_string();
    base_lines[28] = "line-29-wip".to_string();
    fixture.write("app.txt", &format!("{}\n", base_lines.join("\n")));

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let hello = agent.ok("ux-hello", "hello", json!({}));
    let caps = hello["capabilities"].as_array().unwrap();
    for cap in ["stashCount", "stashRestoreFilePreview", "stashRestoreFile"] {
        assert!(caps.iter().any(|c| c == cap), "hello 缺少能力 {cap}: {hello}");
    }
    let features = hello["features"].as_array().unwrap();
    for feat in ["diff_options", "stash_export_patch", "history_multi_branches"] {
        assert!(features.iter().any(|f| f == feat), "hello 缺少特性 {feat}: {hello}");
    }

    let opened = open(&mut agent, &repo);
    // 1) diff 支持 diffAlgorithm + context=6 且块仍可暂存
    let diff = agent.ok("ux-diff-hist", "diff", json!({
        "repo": repo,
        "path": "app.txt",
        "view": "unstaged",
        "context": 6,
        "diffAlgorithm": "histogram",
    }));
    let hunks = diff["diff"]["hunks"].as_array().unwrap();
    assert_eq!(hunks.len(), 2);
    assert!(hunks.iter().all(|h| h["stageable"] == json!(true)));
    let snapshot = diff["diff"]["snapshot"].as_str().unwrap().to_string();

    // 非法 diffAlgorithm 被拒绝
    let bad_alg = agent.error_code("ux-diff-bad-alg", "diff", json!({
        "repo": repo,
        "path": "app.txt",
        "view": "unstaged",
        "diffAlgorithm": "--evil",
    }));
    assert_eq!(bad_alg, "invalid_request");

    // 2) patch 在 histogram + context=6 下按块暂存第 0 块成功
    let staged = agent.ok("ux-patch-stage", "patch", json!({
        "repo": repo,
        "operationId": "op-ux-patch-stage",
        "stateToken": opened["stateToken"],
        "path": "app.txt",
        "staged": false,
        "hunks": [0],
        "snapshot": snapshot,
        "context": 6,
        "diffAlgorithm": "histogram",
    }));
    assert_eq!(staged["receipt"]["state"], "completed");
    let cached = git(&fixture.repo, &fixture.config, &["diff", "--cached", "--", "app.txt"]);
    assert!(cached.contains("line-04-wip"));
    assert!(!cached.contains("line-29-wip"));

    // 3) 外部变动后旧 snapshot 被 stale_patch 拒绝
    let diff2 = agent.ok("ux-diff-2", "diff", json!({
        "repo": repo,
        "path": "app.txt",
        "view": "unstaged",
        "context": 6,
        "diffAlgorithm": "patience",
    }));
    let stale_snap = diff2["diff"]["snapshot"].as_str().unwrap().to_string();
    base_lines[28] = "line-29-external".to_string();
    fixture.write("app.txt", &format!("{}\n", base_lines.join("\n")));
    let token = fresh_token(&mut agent, &repo);
    let stale_code = agent.error_code("ux-discard-stale", "discardHunks", json!({
        "repo": repo,
        "operationId": "op-ux-discard-stale",
        "stateToken": token,
        "path": "app.txt",
        "staged": false,
        "hunks": [0],
        "snapshot": stale_snap,
        "context": 6,
        "diffAlgorithm": "patience",
    }));
    assert_eq!(stale_code, "stale_patch");

    // 4) 新快照下在 patience + context=6 按块放弃成功
    let fresh = agent.ok("ux-diff-fresh", "diff", json!({
        "repo": repo,
        "path": "app.txt",
        "view": "unstaged",
        "context": 6,
        "diffAlgorithm": "patience",
    }));
    let fresh_snap = fresh["diff"]["snapshot"].as_str().unwrap().to_string();
    let token = fresh_token(&mut agent, &repo);
    let discarded = agent.ok("ux-discard-ok", "discardHunks", json!({
        "repo": repo,
        "operationId": "op-ux-discard-ok",
        "stateToken": token,
        "path": "app.txt",
        "staged": false,
        "hunks": [0],
        "snapshot": fresh_snap,
        "context": 6,
        "diffAlgorithm": "patience",
    }));
    assert_eq!(discarded["receipt"]["state"], "completed");
    let wt_after = std::fs::read_to_string(fixture.repo.join("app.txt")).unwrap();
    assert!(wt_after.contains("line-29\n"));
    assert!(!wt_after.contains("line-29-external"));

    // 5) 完整文件模式下 patch 被 full_file_patch_unsupported 拒绝
    let full = agent.ok("ux-diff-full", "diff", json!({
        "repo": repo,
        "path": "app.txt",
        "view": "staged",
        "context": 1_000_000,
        "diffAlgorithm": "histogram",
    }));
    assert!(full["diff"]["hunks"]
        .as_array()
        .unwrap()
        .iter()
        .all(|h| h["stageable"] == json!(false)));
    let token = fresh_token(&mut agent, &repo);
    let full_err = agent.error_code("ux-patch-full", "patch", json!({
        "repo": repo,
        "operationId": "op-ux-patch-full",
        "stateToken": token,
        "path": "app.txt",
        "staged": true,
        "hunks": [0],
        "snapshot": full["diff"]["snapshot"],
        "context": 1_000_000,
        "diffAlgorithm": "histogram",
    }));
    assert_eq!(full_err, "full_file_patch_unsupported");

    // 6) commitDiff / compareFileDiff / commitWorktreeFileDiff 均支持 diffAlgorithm + context
    let cdiff = agent.ok("ux-commit-diff", "commitDiff", json!({
        "repo": repo,
        "oid": c2,
        "path": "app.txt",
        "context": 6,
        "diffAlgorithm": "minimal",
    }));
    assert!(cdiff["diff"]["lines"].as_array().unwrap().iter().any(|l| l["text"].as_str().unwrap_or("").contains("line-04-v2")));

    let cmp = agent.ok("ux-compare-diff", "compareFileDiff", json!({
        "repo": repo,
        "base": c1,
        "head": c2,
        "path": "app.txt",
        "context": 6,
        "diffAlgorithm": "histogram",
    }));
    assert!(cmp["compareFileDiff"]["lines"].as_array().unwrap().iter().any(|l| l["text"].as_str().unwrap_or("").contains("line-04-v2")));

    let cwt = agent.ok("ux-cwt-diff", "commitWorktreeFileDiff", json!({
        "repo": repo,
        "commitOid": c1,
        "path": "app.txt",
        "context": 6,
        "diffAlgorithm": "patience",
    }));
    assert!(cwt["diff"]["lines"].as_array().unwrap().iter().any(|l| l["text"].as_str().unwrap_or("").contains("line-04-wip")));
}

#[test]
fn stash_count_single_file_restore_and_export_patch_protocol() {
    let fixture = Fixture::new("single-repo-ux-stash");
    fixture.init();
    fixture.write("a.txt", "base-a\n");
    fixture.write("b.txt", "base-b\n");
    fixture.commit_all("init");
    let head = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    let opened = open(&mut agent, &repo);

    // 初始计数 0
    let c0 = agent.ok("st-count-0", "stashCount", json!({ "repo": repo }));
    assert_eq!(c0["stashCount"]["count"], json!(0));

    // 保存含已跟踪与未跟踪文件的储藏
    fixture.write("a.txt", "stashed-a\n");
    fixture.write("b.txt", "stashed-b\n");
    fixture.write("extra.txt", "untracked-note\n");
    let token = fresh_token(&mut agent, &repo);
    let saved = agent.ok("st-save", "stashSave", json!({
        "repo": repo,
        "operationId": "op-st-save",
        "stateToken": token,
        "includeUntracked": true,
        "message": "wip stash",
    }));
    let stash_oid = saved["stash"]["oid"].as_str().unwrap().to_string();

    // 计数为 1
    let c1 = agent.ok("st-count-1", "stashCount", json!({ "repo": repo }));
    assert_eq!(c1["stashCount"]["count"], json!(1));
    assert_eq!(c1["stashCount"]["records"][0]["oid"], json!(stash_oid));

    // stashFileDiff 支持 context / asText / diffAlgorithm
    let sdiff = agent.ok("st-fdiff", "stashFileDiff", json!({
        "repo": repo,
        "oid": stash_oid,
        "path": "a.txt",
        "untracked": false,
        "context": 6,
        "asText": false,
        "diffAlgorithm": "histogram",
    }));
    assert!(sdiff["diff"]["lines"].as_array().unwrap().iter().any(|l| l["text"].as_str().unwrap_or("").contains("stashed-a")));

    // 导出储藏补丁：含已跟踪 + 未跟踪，返回 untrackedCount=1 且可干净预检应用
    let exported = agent.ok("st-export", "exportPatch", json!({
        "repo": repo,
        "source": { "kind": "stash", "oid": stash_oid },
    }));
    assert_eq!(exported["patch"]["fileCount"], json!(3));
    assert_eq!(exported["patch"]["untrackedCount"], json!(1));
    let patch_text = exported["patch"]["patchText"].as_str().unwrap().to_string();
    assert!(patch_text.contains("stashed-a"));
    assert!(patch_text.contains("untracked-note"));
    let apply_prev = agent.ok("st-apply-prev", "applyPatchPreview", json!({
        "repo": repo,
        "patchText": patch_text,
    }));
    assert_eq!(apply_prev["preview"]["canApplyClean"], json!(true));

    // 单文件恢复预览 & 执行（仅恢复 a.txt，保留 b.txt、原储藏、索引与 HEAD）
    fixture.write("a.txt", "local-dirty\n");
    let prev = agent.ok("st-restore-prev", "stashRestoreFilePreview", json!({
        "repo": repo,
        "oid": stash_oid,
        "path": "a.txt",
        "untracked": false,
    }));
    assert_eq!(prev["preview"]["action"], json!("write"));
    assert_eq!(prev["preview"]["worktreeDirty"], json!(true));
    assert_eq!(prev["preview"]["willOverwriteWorktree"], json!(true));

    let token = fresh_token(&mut agent, &repo);
    let restored = agent.ok("st-restore-a", "stashRestoreFile", json!({
        "repo": repo,
        "operationId": "op-st-restore-a",
        "stateToken": token,
        "oid": stash_oid,
        "path": "a.txt",
        "untracked": false,
    }));
    assert_eq!(restored["receipt"]["state"], "completed");
    assert_eq!(restored["receipt"]["op"], "stashRestoreFile");
    assert_eq!(restored["restore"]["action"], json!("write"));
    assert_eq!(std::fs::read_to_string(fixture.repo.join("a.txt")).unwrap(), "stashed-a\n");
    assert_eq!(std::fs::read_to_string(fixture.repo.join("b.txt")).unwrap(), "base-b\n");
    assert_eq!(git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim(), head);
    assert!(git(&fixture.repo, &fixture.config, &["diff", "--cached", "--name-only"]).trim().is_empty());

    // 恢复储藏中的未跟踪文件 extra.txt
    let token = fresh_token(&mut agent, &repo);
    let restored_u = agent.ok("st-restore-u", "stashRestoreFile", json!({
        "repo": repo,
        "operationId": "op-st-restore-u",
        "stateToken": token,
        "oid": stash_oid,
        "path": "extra.txt",
        "untracked": true,
    }));
    assert_eq!(restored_u["receipt"]["state"], "completed");
    assert_eq!(std::fs::read_to_string(fixture.repo.join("extra.txt")).unwrap(), "untracked-note\n");

    // 原储藏仍然保留
    let c_still = agent.ok("st-count-still", "stashCount", json!({ "repo": repo }));
    assert_eq!(c_still["stashCount"]["count"], json!(1));

    // 进行中操作期间拒绝恢复
    std::fs::write(fixture.repo.join(".git/MERGE_HEAD"), format!("{head}\n")).unwrap();
    let token = fresh_token(&mut agent, &repo);
    let blocked = agent.error_code("st-restore-blocked", "stashRestoreFile", json!({
        "repo": repo,
        "operationId": "op-st-restore-blocked",
        "stateToken": token,
        "oid": stash_oid,
        "path": "b.txt",
        "untracked": false,
    }));
    assert_eq!(blocked, "git_operation_active");
    std::fs::remove_file(fixture.repo.join(".git/MERGE_HEAD")).unwrap();

    // 删除储藏后计数归 0
    let _ = opened;
    let token = fresh_token(&mut agent, &repo);
    agent.ok("st-del", "stashDelete", json!({
        "repo": repo,
        "operationId": "op-st-del",
        "stateToken": token,
        "oid": stash_oid,
        "confirm": true,
    }));
    let c_end = agent.ok("st-count-end", "stashCount", json!({ "repo": repo }));
    assert_eq!(c_end["stashCount"]["count"], json!(0));
}

#[test]
fn history_multi_branch_union_and_injection_guards_protocol() {
    let fixture = Fixture::new("single-repo-ux-multi-branch");
    fixture.init();
    fixture.write("base.txt", "base\n");
    fixture.commit_all("base commit");
    let main_branch = git(&fixture.repo, &fixture.config, &["rev-parse", "--abbrev-ref", "HEAD"])
        .trim()
        .to_string();

    git(&fixture.repo, &fixture.config, &["checkout", "-b", "feat-a"]);
    fixture.write("a.txt", "a\n");
    fixture.commit_all("commit-a");

    git(&fixture.repo, &fixture.config, &["checkout", &main_branch]);
    git(&fixture.repo, &fixture.config, &["checkout", "-b", "feat-b"]);
    fixture.write("b.txt", "b\n");
    fixture.commit_all("commit-b");
    let feat_b_oid = git(&fixture.repo, &fixture.config, &["rev-parse", "HEAD"]).trim().to_string();
    git(&fixture.repo, &fixture.config, &["update-ref", "refs/remotes/origin/feat-b", &feat_b_oid]);

    git(&fixture.repo, &fixture.config, &["checkout", &main_branch]);
    git(&fixture.repo, &fixture.config, &["checkout", "-b", "feat-c"]);
    fixture.write("c.txt", "c\n");
    fixture.commit_all("commit-c");

    let repo = fixture.repo_str();
    let mut agent = fixture.agent();
    open(&mut agent, &repo);

    let page = agent.ok("mb-union", "history", json!({
        "repo": repo,
        "branches": ["feat-a", "origin/feat-b"],
    }));
    let summaries: Vec<&str> = page["page"]["commits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["summary"].as_str().unwrap())
        .collect();
    assert!(summaries.contains(&"base commit"));
    assert!(summaries.contains(&"commit-a"));
    assert!(summaries.contains(&"commit-b"));
    assert!(!summaries.contains(&"commit-c"));

    // 选项注入、超上限与不存在分支全部返回 invalid_branch_scope
    let inj = agent.error_code("mb-inj", "history", json!({
        "repo": repo,
        "branches": ["--all"],
    }));
    assert_eq!(inj, "invalid_branch_scope");

    let too_many: Vec<String> = (0..33).map(|i| format!("br-{i}")).collect();
    let overflow = agent.error_code("mb-overflow", "history", json!({
        "repo": repo,
        "branches": too_many,
    }));
    assert_eq!(overflow, "invalid_branch_scope");

    let missing = agent.error_code("mb-missing", "history", json!({
        "repo": repo,
        "branches": ["feat-a", "ghost-branch"],
    }));
    assert_eq!(missing, "invalid_branch_scope");
}
