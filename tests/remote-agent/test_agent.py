"""Black-box JSONL tests against disposable Git worktrees and separate processes."""
import base64
import concurrent.futures
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path

AGENT = Path(__file__).resolve().parents[2] / "remote-agent" / "agent"
REPLY_TIMEOUT = 30


class Client:
    def __init__(self, env):
        self.process = subprocess.Popen([str(AGENT), "--stdio"], env=env, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE)
        self.seq = 0

    def send(self, op, **fields):
        self.seq += 1
        message = {"id": str(self.seq), "op": op, "v": 1, **fields}
        self.process.stdin.write(json.dumps(message).encode() + b"\n")
        self.process.stdin.flush()
        return message["id"]

    def receive(self):
        # agent 不再回答时结束它，让步骤失败而不是一直等待。
        watchdog = threading.Timer(REPLY_TIMEOUT, self.process.kill)
        watchdog.start()
        try:
            return json.loads(self.process.stdout.readline())
        finally:
            watchdog.cancel()

    def call(self, op, **fields):
        request_id = self.send(op, **fields)
        response = self.receive()
        assert response["id"] == request_id
        return response

    def result(self, op, **fields):
        reply = self.call(op, **fields)
        assert reply["ok"], reply
        return reply["result"]

    def close(self):
        self.process.stdin.close()
        self.process.wait(timeout=10)
        self.process.stdout.close()


class AgentTests(unittest.TestCase):
    def run_steps(self, *steps):
        """依次运行同一场景的步骤。每步重建临时仓库、状态目录与 agent 进程，失败时报告步骤名。"""
        for step in steps:
            with self.subTest(step=step.__name__):
                try:
                    self.prepare()
                    step()
                finally:
                    self.doCleanups()

    def test_receipts_are_durable_and_never_replayed(self):
        """写入回执在断线、崩溃和关闭 reflog 后仍可核对，重发不会重复写入。"""
        self.run_steps(
            self.write_receipt_reconnect_and_external_changes,
            self.reflog_disabled_still_confirms_original_commit,
            self.agent_killed_after_ref_update_can_recover_without_reflog,
            self.precommit_hook_failure_leaves_original_index_and_head,
        )

    def test_concurrent_and_external_changes_stop_the_commit(self):
        """并发写入只有一个成功，校验后的外部改动不会被提交。"""
        self.run_steps(
            self.concurrent_clients_only_one_can_use_original_generation,
            self.external_add_after_validation_is_not_committed,
            self.external_branch_switch_does_not_write_either_branch,
        )

    def test_index_writes_touch_only_the_selected_entry(self):
        """同一路径既有删除又有新内容时，只写入所选的一侧。"""
        self.run_steps(
            self.file_replaced_by_directory_stages_only_selected_deletion,
            self.staged_deletion_with_recreated_file_can_be_reset_or_committed,
        )

    def test_worktrees_are_identified_exactly(self):
        """空仓库、附属工作区和特殊路径各自识别，无效目标被拒绝。"""
        self.run_steps(
            self.unborn_linked_and_invalid_worktrees,
            self.worktree_paths_with_literal_newlines,
        )

    def test_diffs_match_the_selection_and_expire(self):
        """差异与任务基线一致，越界路径被拒绝，切换选择或外部改动后旧分页失效。"""
        self.run_steps(
            self.snapshot_task_net_diff_and_literal_paths,
            self.baseline_compares_recreated_untracked_file_to_its_original_blob,
            self.new_selection_supersedes_diff_while_git_is_computing,
            self.paged_diff_invalidated_on_switch_or_external_change,
        )

    def prepare(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.env = dict(os.environ, HOME=str(self.tmp), XDG_STATE_HOME=str(self.tmp / "state"),
                        GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        self.root = self.tmp / "repo with spaces"
        self.root.mkdir()
        self.git("init", "-q")
        self.git("config", "user.name", "Twiglane Test")
        self.git("config", "user.email", "test@example.invalid")
        (self.root / "tracked").write_text("start\n")
        self.git("add", "--", "tracked")
        self.git("commit", "-qm", "initial")
        self.client = self.connect()

    def connect(self):
        client = Client(self.env)
        self.addCleanup(client.close)
        return client

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.root), *args], env=self.env).decode().strip()

    def open(self, **kwargs):
        return self.client.result("open", path=str(self.root), **kwargs)

    def meta(self, client=None):
        snapshot = (client or self.client).result("open", path=str(self.root))
        return {key: snapshot[key] for key in ("repo", "generation")}

    def unborn_linked_and_invalid_worktrees(self):
        empty = self.tmp / "empty"
        subprocess.run(["git", "init", "-q", str(empty)], check=True)
        state = self.client.result("open", path=str(empty))
        self.assertIsNone(state["head"])
        (empty / "-file").write_text("one")
        snap = self.client.result("status", repo=state["repo"])
        for op in ("stage", "unstage"):
            result = self.client.result(op, repo=snap["repo"], generation=snap["generation"],
                                        paths=["-file"], operationId=str(uuid.uuid4()))
            self.assertEqual(result["state"], "completed")
            snap = self.client.result("status", repo=snap["repo"])
        self.assertEqual(snap["files"], [{"xy": "??", "path": "-file"}])
        root_state = self.open()
        linked = self.tmp / "linked"
        self.git("worktree", "add", "-qb", "linked", str(linked))
        linked_state = self.client.result("open", path=str(linked))
        self.assertNotEqual(root_state["repo"], linked_state["repo"])
        self.assertEqual(self.client.call("status", repo=root_state["repo"])["error"]["code"], "target_changed")
        self.assertFalse(self.client.call("open", path=str(self.tmp))["ok"])
        self.assertEqual(self.client.call("status", repo=linked_state["repo"])["error"]["code"], "no_worktree")

    def worktree_paths_with_literal_newlines(self):
        renamed = self.tmp / "repo\nwith newline"
        self.root.rename(renamed)
        self.root = renamed
        state = self.open()
        self.assertEqual(state["root"], str(renamed))
        self.assertEqual(self.client.result("status", repo=state["repo"])["generation"], state["generation"])

    def snapshot_task_net_diff_and_literal_paths(self):
        initial = self.git("rev-parse", "HEAD")
        path = "file :[a]* 空.txt"
        (self.root / path).write_text("selected only\n")
        (self.root / "tracked").write_text("committed delta\n")
        self.git("commit", "-qam", "secondary")
        snap = self.open(baseline=initial)
        self.assertEqual(set(snap["reviewFiles"]), {path, "tracked"})
        for selected, expected in [(path, "selected only"), ("tracked", "committed delta")]:
            patch = self.client.result("diff", repo=snap["repo"], generation=snap["generation"],
                                       view="task", path=selected, baseline=initial)
            self.assertIn(expected, base64.b64decode(patch["data"]).decode())
        bad = self.client.call("diff", repo=snap["repo"], generation=snap["generation"],
                               view="unstaged", path="../secret")
        self.assertEqual(bad["error"]["code"], "invalid_path")
        self.assertFalse(self.client.call("open", path=str(self.root), baseline="HEAD:tracked")["ok"])

    def baseline_compares_recreated_untracked_file_to_its_original_blob(self):
        initial = self.git("rev-parse", "HEAD")
        self.git("rm", "--quiet", "tracked")
        self.git("commit", "-qm", "remove")
        (self.root / "tracked").write_text("replacement\n")
        snap = self.open(baseline=initial)
        self.assertEqual(snap["reviewFiles"], ["tracked"])
        page = self.client.result("diff", repo=snap["repo"], generation=snap["generation"],
                                  view="task", path="tracked", baseline=initial)
        patch = base64.b64decode(page["data"]).decode()
        self.assertIn("-start\n+replacement", patch)
        (self.root / "tracked").write_text("start\n")
        self.assertEqual(self.open(baseline=initial)["reviewFiles"], [])
        self.assertEqual(self.git("status", "--porcelain"), "?? tracked")

    def new_selection_supersedes_diff_while_git_is_computing(self):
        tools = self.tmp / "tools"
        tools.mkdir()
        git_path = shutil.which("git")
        marker = self.tmp / "slow-start"
        # Delay only one real Git diff process. First request must complete as
        # superseded without waiting for the blocked process or its first byte.
        wrapper = tools / "git"
        wrapper.write_text("#!/usr/bin/env python3\nimport os,sys,time\n"
                           "if '--no-index' in sys.argv and sys.argv[-1]=='large':\n"
                           f"    open({str(marker)!r},'w').close()\n    time.sleep(20)\n"
                           f"os.execv({git_path!r}, [{git_path!r}, *sys.argv[1:]])\n")
        wrapper.chmod(0o755)
        (self.root / "large").write_text("slow diff\n")
        (self.root / "small").write_text("fast diff\n")
        self.env["PATH"] = str(tools) + os.pathsep + self.env["PATH"]
        client = self.connect()
        fields = self.meta(client)
        slow = client.send("diff", **fields, path="large", view="unstaged")
        deadline = time.monotonic() + 5
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(marker.exists())
        start = time.monotonic()
        fast = client.send("diff", **fields, path="small", view="unstaged")
        first, second = client.receive(), client.receive()
        self.assertLess(time.monotonic() - start, 5)
        self.assertEqual((first["id"], first["error"]["code"]), (slow, "superseded"))
        self.assertEqual(second["id"], fast)
        self.assertIn(b"+fast diff", base64.b64decode(second["result"]["data"]))

    def paged_diff_invalidated_on_switch_or_external_change(self):
        (self.root / "large").write_text("a line of output\n" * 5000)
        (self.root / "small").write_text("tiny\n")
        current = self.meta()
        args = {**current, "view": "unstaged", "path": "large"}
        first = self.client.result("diff", **args)
        data = base64.b64decode(first["data"])
        self.assertEqual(len(data), 16384)
        second = self.client.result("diff", **args, cursor=first["nextCursor"])
        self.assertNotEqual(second["nextCursor"], first["nextCursor"])
        self.client.result("diff", **current, path="small", view="unstaged")
        self.assertEqual(self.client.call("diff", **args, cursor=second["nextCursor"])["error"]["code"], "stale_cursor")
        first = self.client.result("diff", **args)
        (self.root / "large").write_text("replacement\n")
        self.assertEqual(self.client.call("diff", **args, cursor=first["nextCursor"])["error"]["code"], "stale_state")

    def write_receipt_reconnect_and_external_changes(self):
        (self.root / "tracked").write_text("committed\n")
        (self.root / ":*[odd]").write_text("unstaged\n")
        snap = self.meta()
        for op, paths in [("stage", ["tracked", ":*[odd]"]), ("unstage", [":*[odd]"])]:
            receipt = self.client.result(op, **snap, operationId=str(uuid.uuid4()), paths=paths)
            self.assertEqual(receipt["state"], "completed")
            snap["generation"] = receipt["generation"]
        operation = str(uuid.uuid4())
        # Discard the output pipe before any reply is observed. The process
        # still receives the complete request, executes it and persists a receipt.
        detached = subprocess.Popen([str(AGENT)], env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            detached.stdin.write((json.dumps({"v": 1, "id": "open", "op": "open", "path": str(self.root)}) + "\n").encode())
            detached.stdin.flush()
            self.assertTrue(json.loads(detached.stdout.readline())["ok"])
            detached.stdout.close()
            commit = {"message": "intended", "operationId": operation, **snap}
            detached.stdin.write((json.dumps({"v": 1, "id": "lost", "op": "commit", **commit}) + "\n").encode())
            detached.stdin.close()
            detached.wait(10)
        finally:
            if detached.poll() is None:
                detached.kill()
                detached.wait()
        fresh = self.connect()
        reopened = self.meta(fresh)
        recorded = fresh.result("receipt", repo=reopened["repo"], operationId=operation)
        self.assertEqual(recorded["state"], "completed", recorded)
        self.assertEqual(recorded["head"], self.git("rev-parse", "HEAD"))
        self.assertEqual(self.git("show", "--format=", "--name-only", "HEAD"), "tracked")
        self.assertEqual(fresh.result("commit", **commit), recorded)
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "2")
        self.assertEqual(fresh.call("commit", **{**commit, "message": "different"})["error"]["code"], "operation_conflict")
        self.git("commit", "--allow-empty", "-qm", "external")
        self.assertEqual(fresh.result("receipt", repo=reopened["repo"], operationId=operation)["state"], "unknown")

    def concurrent_clients_only_one_can_use_original_generation(self):
        (self.root / "tracked").write_text("pending\n")
        self.git("add", "--", "tracked")
        other = self.connect()
        meta = self.meta()
        self.assertEqual(meta, self.meta(other))
        def commit(client):
            return client.call("commit", **meta, message="one", operationId=str(uuid.uuid4()))
        with concurrent.futures.ThreadPoolExecutor() as pool:
            results = list(pool.map(commit, [self.client, other]))
        self.assertEqual(sorted(result["ok"] for result in results), [False, True])
        self.assertEqual(next(r for r in results if not r["ok"])["error"]["code"], "stale_state")
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "2")

    def file_replaced_by_directory_stages_only_selected_deletion(self):
        target = self.root / "tracked"
        target.unlink()
        target.mkdir()
        (target / "child").write_text("leave untracked")
        meta = self.meta()
        self.assertEqual(self.client.result("stage", **meta, paths=["tracked"],
                                           operationId=str(uuid.uuid4()))["state"], "completed")
        self.assertEqual(self.git("diff", "--cached", "--name-status"), "D\ttracked")
        self.assertEqual(self.git("ls-files", "--others", "--exclude-standard"), "tracked/child")

    def staged_deletion_with_recreated_file_can_be_reset_or_committed(self):
        self.git("rm", "-q", "--", "tracked")
        (self.root / "tracked").write_text("recreated")
        status = self.open()
        self.assertEqual(status["files"], [{"path": "tracked", "xy": "D?"}])
        meta = {key: status[key] for key in ("repo", "generation")}
        self.client.result("unstage", **meta, paths=["tracked"], operationId=str(uuid.uuid4()))
        self.assertEqual(self.git("diff", "--cached", "--name-status"), "")
        self.assertEqual((self.root / "tracked").read_text(), "recreated")
        self.git("rm", "--cached", "tracked")
        meta = self.meta()
        result = self.client.result("commit", **meta, message="delete only", operationId=str(uuid.uuid4()))
        self.assertEqual(result["state"], "completed")
        self.assertEqual(self.git("ls-tree", "--name-only", "HEAD"), "")
        self.assertEqual(self.git("status", "--porcelain"), "?? tracked")

    def commit_barrier(self):
        tools = self.tmp / "gate-tools"
        tools.mkdir()
        marker = self.tmp / "git-started"
        release = self.tmp / "git-continue"
        executable = shutil.which("git")
        wrapper = tools / "git"
        wrapper.write_text("#!/usr/bin/env python3\nimport os,sys,time\nfrom pathlib import Path\n"
                           "if 'commit-tree' in sys.argv or 'commit' in sys.argv:\n"
                           f"    Path({str(marker)!r}).touch()\n"
                           f"    while not Path({str(release)!r}).exists(): time.sleep(.01)\n"
                           f"os.execv({executable!r}, [{executable!r}, *sys.argv[1:]])\n")
        wrapper.chmod(0o755)
        client = Client({**self.env, "PATH": str(tools) + os.pathsep + self.env["PATH"]})
        self.addCleanup(client.close)
        self.addCleanup(release.touch)
        (self.root / "tracked").write_text("approved")
        self.git("add", "tracked")
        meta = self.meta(client)
        client.send("commit", **meta, message="intended", operationId=str(uuid.uuid4()))
        deadline = time.monotonic() + 5
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertTrue(marker.exists())
        return client, release

    def external_add_after_validation_is_not_committed(self):
        (self.root / "outside").write_text("external")
        old_head = self.git("rev-parse", "HEAD")
        client, release = self.commit_barrier()
        self.git("add", "outside")
        release.touch()
        self.assertFalse(client.receive()["ok"])
        self.assertEqual(self.git("rev-parse", "HEAD"), old_head)
        self.assertEqual(set(self.git("diff", "--cached", "--name-only").splitlines()), {"tracked","outside"})

    def external_branch_switch_does_not_write_either_branch(self):
        original = self.git("symbolic-ref", "HEAD")
        old_head = self.git("rev-parse", "HEAD")
        self.git("branch", "other")
        client, release = self.commit_barrier()
        self.git("switch", "-q", "other")
        release.touch()
        self.assertFalse(client.receive()["ok"])
        self.assertEqual(self.git("rev-parse", "HEAD"), old_head)
        self.assertEqual(self.git("rev-parse", original), old_head)

    def agent_killed_after_ref_update_can_recover_without_reflog(self):
        self.git("config", "core.logAllRefUpdates", "false")
        shutil.rmtree(self.root / ".git" / "logs")
        started, release = self.tmp / "post-start", self.tmp / "post-stop"
        hook = self.root / ".git" / "hooks" / "post-commit"
        hook.write_text("#!/usr/bin/env python3\nimport time\nfrom pathlib import Path\n"
                        f"Path({str(started)!r}).touch()\n"
                        f"while not Path({str(release)!r}).exists(): time.sleep(.01)\n")
        hook.chmod(0o755)
        self.addCleanup(release.touch)
        (self.root / "tracked").write_text("staged")
        self.git("add", "tracked")
        meta = self.meta()
        operation = str(uuid.uuid4())
        self.client.send("commit", **meta, message="one", operationId=operation)
        deadline = time.monotonic() + 5
        while not started.exists() and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertTrue(started.exists())
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "2")
        self.client.process.kill()
        self.client.process.wait()
        release.touch()
        new_client = self.connect()
        reopened = self.meta(new_client)
        result = new_client.result("receipt", operationId=operation, repo=reopened["repo"])
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["head"], self.git("rev-parse", "HEAD"))
        self.assertEqual(new_client.result("commit", **meta, message="one", operationId=operation), result)
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "2")

    def precommit_hook_failure_leaves_original_index_and_head(self):
        hook = self.root / ".git" / "hooks" / "pre-commit"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o755)
        (self.root / "tracked").write_text("staged")
        self.git("add", "tracked")
        meta = self.meta()
        operation = str(uuid.uuid4())
        failure = self.client.call("commit", **meta, message="one", operationId=operation)
        self.assertEqual(failure["error"]["code"], "hook_failed")
        self.assertEqual(self.client.result("receipt", operationId=operation, repo=meta["repo"])["state"], "failed")
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "1")
        self.assertEqual(self.git("diff", "--cached", "--name-only"), "tracked")

    def reflog_disabled_still_confirms_original_commit(self):
        (self.root / "tracked").write_text("new\n")
        self.git("add", "--", "tracked")
        self.git("config", "core.logAllRefUpdates", "false")
        shutil.rmtree(self.root / ".git" / "logs")
        operation = str(uuid.uuid4())
        meta = self.meta()
        receipt = self.client.result("commit", **meta, operationId=operation, message="no proof")
        self.assertEqual(receipt["state"], "completed")
        retry = self.connect()
        self.meta(retry)
        self.assertEqual(retry.result("commit", **meta, operationId=operation, message="no proof")["state"], "completed")
        self.assertEqual(self.git("rev-list", "--count", "HEAD"), "2")


if __name__ == "__main__":
    unittest.main()
