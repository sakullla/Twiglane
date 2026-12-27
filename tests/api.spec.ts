// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 返回类型放宽成 unknown：新增的 cliora 用例会按真实命令的返回值准备一次性响应。
const invoke = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
);

vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  // 远端打开带进度通道；这里只需要一个可构造的占位。
  Channel: class {
    constructor(public onmessage?: unknown) {}
  },
}));

import { api } from "../src/lib/api";
import { remoteRepositoryKey } from "../src/lib/remote-worktree";
import { beginClioraReview, clioraReview, resetClioraReview, selectClioraSource } from "../src/lib/cliora-review.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

const REVIEW = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";

const SESSION = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";

const OID = "b".repeat(40);

describe("Tauri 命令参数", () => {
  beforeEach(() => {
    invoke.mockClear();
  });

  it("批量会话只传令牌；远端写入结果不明时待核对，确定拒绝不挡后续写入", async () => {
    await runSteps([
      ["项目同步只传版本令牌，不允许从界面直接指定快进目标", async () => {
        const session = await api.projectBatchSession("/repo");
        invoke.mockResolvedValueOnce({ token: "preview", generation: 5, targetOid: "a".repeat(40) });
        const plan = await session.preview(false, 68);
        expect(invoke).toHaveBeenLastCalledWith("batch_sync_preview", { path: "/repo", fetch: false, requestId: 68 });
        await session.apply(false, plan, 69);
        expect(invoke).toHaveBeenLastCalledWith("batch_sync_apply", {
          path: "/repo", fetch: false, requestId: 69, token: "preview", generation: 5,
        });
        await session.close();
        expect(invoke).toHaveBeenCalledTimes(2);
      }],
      ["项目 SSH 使用独立短连接，不替换已打开仓库，旧组件不触发写入", async () => {
        const path = remoteRepositoryKey("remote", "/repo");
        const target = { targetId: "remote", targetRevision: "rev" };
        const opened = { kind: "open", sessionId: "temporary", projectHostId: "project-host",
          snapshot: { root: "/repo", repo: "repo", generation: "gen" } };
        invoke.mockResolvedValueOnce([target]).mockResolvedValueOnce(opened);
        const old = await api.projectBatchSession(path, "project-host");
        await expect(Promise.resolve().then(() => old.preview(true, 1))).rejects.toMatchObject({ code: "remote_unsupported" });
        await old.close();
        expect(invoke.mock.calls.some(([op]) => op === "remote_worktree_call")).toBe(false);
        invoke.mockResolvedValueOnce([target]).mockResolvedValueOnce({ ...opened, capabilities: ["batchSyncPreview", "batchSyncApply"] });
        const session = await api.projectBatchSession(path, "project-host");
        invoke.mockResolvedValueOnce({ repo: "repo", batchSyncPreview: { token: "abc" } });
        const plan = await session.preview(true, 2);
        invoke.mockResolvedValueOnce({ state: "unknown", message: "no receipt" });
        await expect(session.apply(true, plan, 3)).rejects.toMatchObject({ code: "write_pending" });
        expect(invoke).toHaveBeenLastCalledWith("remote_worktree_call", { request: {
          sessionId: "temporary", op: "batchSyncApply", generation: "gen", fields: { fetch: true, previewToken: "abc" },
        } });
        await expect(session.apply(true, plan, 4)).rejects.toMatchObject({ code: "write_pending" });
        await session.close();
        await expect(session.apply(true, plan, 5)).rejects.toMatchObject({ code: "target_changed" });
        expect(api.remoteRepositoryState(path)).toBeNull();
        invoke.mockResolvedValueOnce([target]).mockResolvedValueOnce({ ...opened, capabilities: ["batchSyncPreview", "batchSyncApply"] });
        const next = await api.projectBatchSession(path, "project-host");
        invoke.mockRejectedValueOnce({ code: "network", message: "断线" });
        await expect(next.apply(true, plan, 6)).rejects.toMatchObject({ code: "write_pending" });
        await next.close();
      }],
      ["远端标签写入的预写拒绝码确定未生效：清掉待确认，后续写入不被挡住；拉取部分失败仍待核对", async () => {
        const target = {
          targetId: "host-tag", targetRevision: "b".repeat(64), name: "构建主机 T", host: "tag-alias",
          effectiveHost: "builder-t.example", user: "dev", port: 22, authMethod: "key", defaultPath: "/srv/tags",
        };
        const key = remoteRepositoryKey(target.targetId, "/srv/tags");
        const head = "d".repeat(40);
        const snapshot = { repo: "repo-t", root: "/srv/tags", host: "build-t", head, branch: "main", generation: "g1", files: [] };
        const calls: Array<Record<string, unknown>> = [];
        const responses: unknown[] = [];
        invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
          switch (command) {
            case "remote_worktree_targets":
              return [target];
            case "remote_worktree_open":
              return { kind: "open", sessionId: "session-t", hostName: target.name, pendingWrite: null, snapshot };
            case "remote_worktree_call": {
              calls.push(args?.request as Record<string, unknown>);
              const next = responses.shift();
              if (next instanceof Error || (next && typeof next === "object" && "code" in next)) throw next;
              return next;
            }
            default:
              return null;
          }
        });
        try {
          const repository = await api.openRepository(key, 1);
          const generation = repository.generation;
          responses.push({ code: "tag_changed", message: "这个标签在别处已被修改，未移动。" });
          await expect(api.tagMove(key, "v1", "e".repeat(40), head, null, false, generation, 2))
            .rejects.toMatchObject({ code: "tag_changed" });
          expect(calls.at(-1)).toMatchObject({ op: "tagMove", fields: { name: "v1", expectedOid: "e".repeat(40), target: head } });

          for (const code of ["tag_message_required", "tag_move_failed"]) {
            responses.push({ code, message: "未移动标签。" });
            await expect(api.tagMove(key, "v1", "e".repeat(40), head, null, true, generation, 3))
              .rejects.toMatchObject({ code });
          }

          for (const code of ["lease_rejected", "force_rejected"]) {
            responses.push({ code, message: "没有覆盖远程标签。" });
            await expect(api.tagPushForce(key, "origin", "v1", "f".repeat(40), generation, 4))
              .rejects.toMatchObject({ code });
            expect(calls.at(-1)).toMatchObject({ op: "tagPushForce", fields: { remote: "origin", name: "v1", expectedRemoteOid: "f".repeat(40) } });
          }

          responses.push({ code: "tag_remote_failed", message: "无法读取远程标签，没有拉取。" });
          await expect(api.tagFetch(key, "origin", ["v1"], generation, 5)).rejects.toMatchObject({ code: "tag_remote_failed" });
          expect(calls.at(-1)).toMatchObject({ op: "tagFetch", fields: { remote: "origin", names: ["v1"] } });

          // 拉取可能已写入部分批次：不是确定未生效，转为待核对，后续写入被挡住。
          responses.push({ code: "tag_fetch_failed", message: "没有拉取远程标签。" });
          await expect(api.tagFetch(key, "origin", null, generation, 6)).rejects.toMatchObject({ code: "write_pending" });
          const sent = calls.length;
          await expect(api.tagMove(key, "v1", "e".repeat(40), head, null, false, generation, 7))
            .rejects.toMatchObject({ code: "write_pending" });
          expect(calls.length).toBe(sent);
        } finally {
          await api.closeRepository().catch(() => undefined);
          invoke.mockReset();
          invoke.mockImplementation(async () => ({ ok: true }));
        }
      }],
    ]);
  }, 3 * STEP_TIMEOUT);

  it("读取类命令名与 camelCase 参数和 Rust 侧一致，读取失败不当成空结果", async () => {
    await runSteps([
      ["worktree 总览只传最近路径与请求号，不触发任何写入或 fetch", async () => {
        const paths = ["C:/work/app", "C:/work/app-feature"];
        await api.worktreeOverview(paths, 77);
        expect(invoke).toHaveBeenLastCalledWith("worktree_overview", { paths, requestId: 77 });
        expect(invoke).toHaveBeenCalledTimes(1);
      }],
      ["文档读取保留来源快照、分页版本与逐请求资源取消", async () => {
        const source = { revision: "index", path: "docs/中文 guide.md", snapshot: "a".repeat(64) };
        await api.repositoryDocument("/repo", source, 8, 501);
        expect(invoke).toHaveBeenLastCalledWith("repository_document", {
          path: "/repo", source, generation: 8, requestId: 501,
          mode: "document", offset: 0, limit: undefined, expectedVersion: null,
        });
        await api.repositoryDocument("/repo", source, 8, 502, "source", 400, 100, "blob-version");
        expect(invoke).toHaveBeenLastCalledWith("repository_document", {
          path: "/repo", source, generation: 8, requestId: 502,
          mode: "source", offset: 400, limit: 100, expectedVersion: "blob-version",
        });
        await api.documentResource("/repo", source, 8, 503);
        expect(invoke).toHaveBeenLastCalledWith("document_resource", { path: "/repo", source, generation: 8, requestId: 503 });
        await api.openDocumentUrl("https://example.com/doc#标题");
        expect(invoke).toHaveBeenLastCalledWith("open_document_url", { url: "https://example.com/doc#标题" });
        await api.documentRemoteImage("https://example.com/image.png", 504);
        expect(invoke).toHaveBeenLastCalledWith("document_remote_image", { url: "https://example.com/image.png", requestId: 504 });
        await api.cancelDocumentResources(504);
        expect(invoke).toHaveBeenLastCalledWith("cancel_document_resources", { requestId: 504 });
      }],
      ["仓库操作使用 requestId，匹配 command 的 camelCase", async () => {
        await api.addRepository("/repo", 4);
        await api.createRepository("/repo", 5);
        await api.openRepository("/repo", 6);
        await api.refreshStatus("/repo", 8, 7);
        await api.loadDiff("/repo", "a b.txt", false, 8, 9);
        await api.cloneRepository("https://example.com/app.git", "/parent", "app", 10);
        await api.fetchRemote("/repo", 8, 11);
        await api.commitAndPush("/repo", "note", 8, 12);
        await api.deleteBranch("/repo", "topic", false, 8, 13);

        expect(invoke).toHaveBeenNthCalledWith(1, "add_repository", { path: "/repo", requestId: 4 });
        expect(invoke).toHaveBeenNthCalledWith(2, "create_repository", { path: "/repo", requestId: 5 });
        expect(invoke).toHaveBeenNthCalledWith(3, "open_repository", { path: "/repo", requestId: 6 });
        expect(invoke).toHaveBeenNthCalledWith(4, "refresh_status", {
          path: "/repo",
          generation: 8,
          requestId: 7,
        });
        expect(invoke).toHaveBeenNthCalledWith(5, "load_diff", {
          path: "/repo",
          relative: "a b.txt",
          original: null,
          staged: false,
          generation: 8,
          requestId: 9,
          offset: 0,
          limit: 0,
        });
        expect(invoke).toHaveBeenNthCalledWith(6, "clone_repository", {
          url: "https://example.com/app.git",
          parent: "/parent",
          name: "app",
          credential: null,
          requestId: 10,
        });
        expect(invoke).toHaveBeenNthCalledWith(7, "fetch_remote", {
          path: "/repo",
          generation: 8,
          requestId: 11,
        });
        expect(invoke).toHaveBeenNthCalledWith(8, "commit_and_push", {
          path: "/repo",
          message: "note",
          generation: 8,
          requestId: 12,
        });
        expect(invoke).toHaveBeenNthCalledWith(9, "delete_branch", {
          path: "/repo",
          name: "topic",
          confirmUnmerged: false,
          generation: 8,
          requestId: 13,
        });
        for (const call of invoke.mock.calls) {
          expect(call[1]).not.toHaveProperty("request_id");
        }
      }],
      ["目录与文本页命令按 camelCase 传参，和 Rust 侧参数名一致", async () => {
        await api.repositoryDirectory("/repo", "src/lib", true, 8, 60);
        await api.repositoryFileContent("/repo", "src/main.ts", 500, 200, 8, 61);

        expect(invoke).toHaveBeenNthCalledWith(1, "repository_directory", {
          path: "/repo",
          relative: "src/lib",
          includeIgnored: true,
          generation: 8,
          requestId: 60,
        });
        expect(invoke).toHaveBeenNthCalledWith(2, "repository_file_content", {
          path: "/repo",
          relative: "src/main.ts",
          offset: 500,
          limit: 200,
          generation: 8,
          requestId: 61,
        });
      }],
      ["路径与内容搜索命令按 camelCase 传参，scope 用 kind 判别", async () => {    await api.repositoryPathSearch("/repo", "main", "src", true, 50, 8, 70);
        await api.repositoryContentSearch(
          "/repo",
          "needle",
          { kind: "directory", path: "src/lib" },
          false,
          undefined,
          8,
          71,
        );
        await api.repositoryContentSearch("/repo", "needle", { kind: "changed" }, false, 20, 8, 72);

        expect(invoke).toHaveBeenNthCalledWith(1, "repository_path_search", {
          path: "/repo",
          query: "main",
          directory: "src",
          includeIgnored: true,
          limit: 50,
          generation: 8,
          requestId: 70,
        });
        expect(invoke).toHaveBeenNthCalledWith(2, "repository_content_search", {
          path: "/repo",
          query: "needle",
          scope: { kind: "directory", path: "src/lib" },
          includeIgnored: false,
          limit: undefined,
          generation: 8,
          requestId: 71,
        });
        expect(invoke).toHaveBeenNthCalledWith(3, "repository_content_search", {
          path: "/repo",
          query: "needle",
          scope: { kind: "changed" },
          includeIgnored: false,
          limit: 20,
          generation: 8,
          requestId: 72,
        });
      }],
      ["标签区间本机走 IPC，参数名为 camelCase，无 base 时传 null", async () => {
        const head = "a".repeat(40);
        const base = "b".repeat(40);
        await api.tagRange("/repo", head, base, 100, 8, 31);
        expect(invoke).toHaveBeenLastCalledWith("tag_range", {
          path: "/repo", headOid: head, baseOid: base, offset: 100, generation: 8, requestId: 31,
        });
        await api.tagRange("/repo", head, null, 0, 8, 32);
        expect(invoke).toHaveBeenLastCalledWith("tag_range", {
          path: "/repo", headOid: head, baseOid: null, offset: 0, generation: 8, requestId: 32,
        });
      }],
      ["远程标签查询不带 generation：它不受本地状态校验", async () => {
        await api.tagRemoteState("/repo", "origin");
        expect(invoke).toHaveBeenCalledWith("tag_remote_state", { path: "/repo", remote: "origin" });
      }],
      ["任务读取、单文件净差异与快照 token 都按 camelCase 传参", async () => {
        const baseline = "a".repeat(40);
        const head = "b".repeat(40);
        await api.taskReview("/repo", baseline, 8, 80);
        await api.loadTaskDiff("/repo", baseline, head, "src/a.ts", 8, 81);
        await api.loadTaskDiff("/repo", baseline, head, "new name.ts", 8, 82, null, 400, 200, 1_000_000, true);
        await api.taskReviewToken("/repo", baseline, head, "src/a.ts", 8, 83);

        expect(invoke).toHaveBeenNthCalledWith(1, "task_review", {
          path: "/repo",
          baseline,
          generation: 8,
          requestId: 80,
          includeCommits: false,
        });
        // 单文件读取必须带完整起点与 HEAD：旧响应无法贴到新范围上。
        expect(invoke).toHaveBeenNthCalledWith(2, "load_task_diff", {
          path: "/repo",
          baseline,
          head,
          relative: "src/a.ts",
          original: null,
          generation: 8,
          requestId: 81,
          offset: 0,
          limit: 0,
        });
        expect(invoke).toHaveBeenNthCalledWith(3, "load_task_diff", {
          path: "/repo",
          baseline,
          head,
          relative: "new name.ts",
          original: null,
          generation: 8,
          requestId: 82,
          offset: 400,
          limit: 200,
          context: 1_000_000,
          asText: true,
        });
        expect(invoke).toHaveBeenNthCalledWith(4, "task_review_token", {
          path: "/repo",
          baseline,
          head,
          relative: "src/a.ts",
          generation: 8,
          requestId: 83,
        });
        for (const call of invoke.mock.calls) expect(call[1]).not.toHaveProperty("request_id");
      }],
      ["读取失败与空任务分开：错误原样抛出，空任务只来自完整成功响应", async () => {
        invoke.mockRejectedValueOnce({ code: "task_baseline_not_ancestor", message: "起点不是祖先。" });
        await expect(api.taskReview("/repo", "deadbeef", 8, 90)).rejects.toMatchObject({
          code: "task_baseline_not_ancestor",
        });
        invoke.mockResolvedValueOnce({
          generation: 9,
          worktree: "/repo",
          baselineRef: "main~2",
          baselineOid: "a".repeat(40),
          headOid: "b".repeat(40),
          branch: { name: "main", detached: false },
          commits: [],
          commitCount: 0,
          commitsTruncated: false,
          files: [],
          filesTotal: 0,
          filesTruncated: false,
          additions: 0,
          deletions: 0,
          dirty: false,
          untrackedFiles: 0,
          conflicted: false,
          empty: true,
          rangeVersion: "v",
          message: "读取成功：起点之后没有提交，也没有未提交改动。",
        });
        const task = await api.taskReview("/repo", "main~2", 9, 91);
        expect(task.empty).toBe(true);
        expect(invoke).toHaveBeenLastCalledWith("task_review", {
          path: "/repo",
          baseline: "main~2",
          generation: 9,
          requestId: 91,
          includeCommits: false,
        });
      }],
    ]);
  }, 9 * STEP_TIMEOUT);

  it("文档来源绑定仓库根，越仓来源必须报错而不是静默改读", async () => {
    const source = { revision: "index", path: "docs/a.md", snapshot: "a".repeat(64), repository: "C:/repo/one" };
    await api.repositoryDocument("C:/repo/one", source, 3, 601);
    expect(invoke).toHaveBeenLastCalledWith("repository_document", {
      path: "C:/repo/one", source, generation: 3, requestId: 601,
      mode: "document", offset: 0, limit: undefined, expectedVersion: null,
    });
    // 切仓后旧来源 + 新仓库根：后端返回 document_repository，前端不得吞掉错误再读别处。
    invoke.mockRejectedValueOnce({
      code: "document_repository",
      message: "该文档来源属于另一个仓库，未读取当前仓库中的同名文件。",
    });
    await expect(api.repositoryDocument("C:/repo/two", source, 3, 602)).rejects.toMatchObject({
      code: "document_repository",
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    // 后端会把仓库根写回来源；后续分页与资源读取原样复用该来源时参数不变。
    const rebound = { ...source, repository: "C:/repo/two" };
    await api.repositoryDocument("C:/repo/two", rebound, 3, 603, "source", 20, 5, "blob-tip");
    expect(invoke).toHaveBeenLastCalledWith("repository_document", {
      path: "C:/repo/two", source: rebound, generation: 3, requestId: 603,
      mode: "source", offset: 20, limit: 5, expectedVersion: "blob-tip",
    });
    await api.documentResource("C:/repo/two", rebound, 3, 604);
    expect(invoke).toHaveBeenLastCalledWith("document_resource", {
      path: "C:/repo/two", source: rebound, generation: 3, requestId: 604,
    });
  });

  it("写入类命令名与 camelCase 参数和 Rust 侧一致", async () => {
    await runSteps([
      ["右键菜单与分支管理新增的命令按 camelCase 传参，Rust 侧参数名一致", async () => {
        await api.loadDiff("/repo", "a.ts", true, 8, 40, null, 0, 0, 1_000_000);
        await api.createBranchFrom("/repo", "hotfix", "main", true, 8, 41);
        await api.renameBranch("/repo", "old", "new", 8, 42);
        await api.revealPath("/repo", "src/a.ts");
        await api.openPath("/repo", "src/a.ts");
        await api.ignorePath("/repo", "*.log", false, 8, 43);

        expect(invoke).toHaveBeenNthCalledWith(1, "load_diff", {
          path: "/repo",
          relative: "a.ts",
          original: null,
          staged: true,
          generation: 8,
          requestId: 40,
          offset: 0,
          limit: 0,
          context: 1_000_000,
        });
        expect(invoke).toHaveBeenNthCalledWith(2, "create_branch_from", {
          path: "/repo",
          name: "hotfix",
          start: "main",
          checkout: true,
          generation: 8,
          requestId: 41,
        });
        expect(invoke).toHaveBeenNthCalledWith(3, "rename_branch", { path: "/repo", old: "old", new: "new", generation: 8, requestId: 42 });
        expect(invoke).toHaveBeenNthCalledWith(4, "reveal_path", { path: "/repo", relative: "src/a.ts" });
        expect(invoke).toHaveBeenNthCalledWith(5, "open_path", { path: "/repo", relative: "src/a.ts" });
        expect(invoke).toHaveBeenNthCalledWith(6, "ignore_path", {
          path: "/repo",
          pattern: "*.log",
          local: false,
          generation: 8,
          requestId: 43,
        });
      }],
      ["暂存、放弃、推送与储藏恢复按 camelCase 传参，强制推送只带预览的期望值", async () => {
        const line = { hunkIndex: 1, line: 2 } as never;
        const credential = { username: "dev", password: "secret" } as never;
        const writes: [label: string, call: () => Promise<unknown>, command: string, args: Record<string, unknown>][] = [
          ["暂存", () => api.stageFiles("/repo", ["a.ts"], 8, 1), "stage_files", { path: "/repo", paths: ["a.ts"], generation: 8, requestId: 1 }],
          ["取消暂存", () => api.unstageFiles("/repo", ["a.ts"], 8, 2), "unstage_files", { path: "/repo", paths: ["a.ts"], generation: 8, requestId: 2 }],
          ["按块放弃", () => api.discardHunks("/repo", "a.ts", false, [0, 2], "snap", 8, 3), "discard_hunks",
            { path: "/repo", relative: "a.ts", original: null, staged: false, hunks: [0, 2], snapshot: "snap", generation: 8, requestId: 3 }],
          ["按行放弃", () => api.discardLines("/repo", "a.ts", false, [line], "snap", 8, 4), "discard_lines",
            { path: "/repo", relative: "a.ts", original: null, staged: false, lines: [line], snapshot: "snap", generation: 8, requestId: 4 }],
          ["恢复储藏文件", () => api.stashRestoreFile("/repo", "stash", "a.ts", true, 8, 10), "stash_restore_file",
            { path: "/repo", oid: "stash", relative: "a.ts", untracked: true, generation: 8, requestId: 10 }],
          ["推送", () => api.pushBranch("/repo", 8, 5), "push_branch", { path: "/repo", generation: 8, requestId: 5 }],
          ["强制推送预览", () => api.forcePushPreview("/repo", 8, 6), "force_push_preview", { path: "/repo", generation: 8, requestId: 6 }],
          ["强制推送", () => api.forcePushWithLease("/repo", "remote", "head", 8, 7), "force_push_with_lease",
            { path: "/repo", expectedOid: "remote", expectedHead: "head", generation: 8, requestId: 7 }],
          ["带凭据强制推送", () => api.forcePushWithLease("/repo", "remote", "head", 8, 9, credential), "force_push_with_lease",
            { path: "/repo", expectedOid: "remote", expectedHead: "head", generation: 8, requestId: 9, credential }],
        ];
        for (const [label, call, command, args] of writes) {
          await call();
          expect(invoke.mock.lastCall, label).toEqual([command, args]);
        }
      }],
      ["视图与拉取设置按 camelCase 传参", async () => {
        const settings: [label: string, call: () => Promise<unknown>, command: string, args: Record<string, unknown>][] = [
          ["文件视图", () => api.setFilesView(false), "set_files_view", { filesView: false }],
          ["标签视图", () => api.setTagsView(true), "set_tags_view", { tagsView: true }],
          ["标题栏导航", () => api.setTitlebarNavigation(true), "set_titlebar_navigation", { titlebarNavigation: true }],
          ["拉取方式", () => api.setPullIntegration("rebase"), "set_pull_integration", { pullIntegration: "rebase" }],
          ["分支分组", () => api.setBranchGroups(false), "set_branch_groups", { branchGroups: false }],
        ];
        for (const [label, call, command, args] of settings) {
          await call();
          expect(invoke.mock.lastCall, label).toEqual([command, args]);
        }
      }],
      ["文件操作命令按 camelCase 传参，删除带 generation、requestId 与显式落点", async () => {
        await api.repositoryCreateEntry("/repo", "src/new.ts", "file", 8, 80);
        await api.repositoryCreateEntry("/repo", "src/newdir", "directory", 8, 81);
        await api.repositoryCopyEntry("/repo", "src/a.ts", "src/a-副本.ts", 8, 82);
        await api.repositoryMoveEntry("/repo", "src/a.ts", "src/lib/a.ts", 8, 83);
        await api.repositoryDeleteEntry("/repo", "src/old", 8, 84);
        await api.repositoryDeleteEntries("/repo", ["src/old", "src/gone"], true, 8, 85);

        expect(invoke).toHaveBeenNthCalledWith(1, "repository_create_entry", {
          path: "/repo",
          relative: "src/new.ts",
          kind: "file",
          generation: 8,
          requestId: 80,
        });
        expect(invoke).toHaveBeenNthCalledWith(2, "repository_create_entry", {
          path: "/repo",
          relative: "src/newdir",
          kind: "directory",
          generation: 8,
          requestId: 81,
        });
        // 复制与移动都只传源、目标与写入上下文，不发明后端没有的参数。
        expect(invoke).toHaveBeenNthCalledWith(3, "repository_copy_entry", {
          path: "/repo",
          source: "src/a.ts",
          target: "src/a-副本.ts",
          generation: 8,
          requestId: 82,
        });
        expect(invoke).toHaveBeenNthCalledWith(4, "repository_move_entry", {
          path: "/repo",
          source: "src/a.ts",
          target: "src/lib/a.ts",
          generation: 8,
          requestId: 83,
        });
        expect(invoke).toHaveBeenNthCalledWith(5, "repository_delete_entry", {
          path: "/repo",
          relative: "src/old",
          generation: 8,
          requestId: 84,
        });
        // 删除命令用数组收相对路径，并显式带上永久标记；没有绝对路径或额外参数。
        expect(invoke).toHaveBeenNthCalledWith(6, "repository_delete_entries", {
          path: "/repo",
          relatives: ["src/old", "src/gone"],
          permanent: true,
          generation: 8,
          requestId: 85,
        });
      }],
      ["历史和临时保存使用 requestId", async () => {
        await api.historyPage("/repo", "needle", 100, 8, 20);
        await api.commitDetail("/repo", "abc123", null, 8, 21);
        await api.commitFileDiff("/repo", "abc123", "def456", "old/name.txt", 8, 22, 0, 0);
        await api.fileHistory("/repo", "old/name.txt", 0, 8, 23);
        await api.stashState("/repo", false, 8, 24);
        await api.saveStash("/repo", true, "wip", 8, 25);
        await api.applyStash("/repo", "abc123", 8, 26);
        await api.deleteStash("/repo", "abc123", true, 8, 27);
        await api.mergePreview("/repo", "feature", "main", 8, 28);
        await api.startMerge("/repo", "feature", "main", "ff-only", 8, 29);
        await api.mergeSession("/repo", 8, 30);
        await api.conflictView("/repo", "my file.txt", 8, 31);
        await api.resolveConflict("/repo", "my file.txt", "text", "final\n", 8, 32);
        await api.completeMerge("/repo", "合并", 8, 33);
        await api.abortMerge("/repo", false, 8, 34);
        await api.undoCommit("/repo", "abc123", false, 8, 35);
        await api.discardChanges("/repo", ["my file.txt"], false, 8, 36);

        expect(invoke).toHaveBeenNthCalledWith(1, "history_page", {
          path: "/repo",
          query: "needle",
          offset: 100,
          generation: 8,
          requestId: 20,
        });
        expect(invoke).toHaveBeenNthCalledWith(2, "commit_detail", {
          path: "/repo",
          oid: "abc123",
          parent: null,
          generation: 8,
          requestId: 21,
        });
        expect(invoke).toHaveBeenNthCalledWith(3, "commit_file_diff", {
          path: "/repo",
          oid: "abc123",
          parent: "def456",
          relative: "old/name.txt",
          generation: 8,
          requestId: 22,
          offset: 0,
          limit: 0,
        });
        expect(invoke).toHaveBeenNthCalledWith(4, "file_history", {
          path: "/repo",
          relative: "old/name.txt",
          offset: 0,
          generation: 8,
          requestId: 23,
        });
        expect(invoke).toHaveBeenNthCalledWith(5, "stash_state", {
          path: "/repo",
          includeUntracked: false,
          generation: 8,
          requestId: 24,
        });
        expect(invoke).toHaveBeenNthCalledWith(6, "save_stash", {
          path: "/repo",
          includeUntracked: true,
          message: "wip",
          generation: 8,
          requestId: 25,
        });
        expect(invoke).toHaveBeenNthCalledWith(7, "apply_stash", {
          path: "/repo",
          oid: "abc123",
          generation: 8,
          requestId: 26,
        });
        expect(invoke).toHaveBeenNthCalledWith(8, "delete_stash", {
          path: "/repo",
          oid: "abc123",
          confirm: true,
          generation: 8,
          requestId: 27,
        });
        expect(invoke).toHaveBeenNthCalledWith(9, "merge_preview", {
          path: "/repo",
          source: "feature",
          target: "main",
          generation: 8,
          requestId: 28,
        });
        expect(invoke).toHaveBeenNthCalledWith(10, "start_merge", {
          path: "/repo",
          source: "feature",
          target: "main",
          mode: "ff-only",
          generation: 8,
          requestId: 29,
        });
        expect(invoke).toHaveBeenNthCalledWith(11, "merge_session", {
          path: "/repo",
          generation: 8,
          requestId: 30,
        });
        expect(invoke).toHaveBeenNthCalledWith(12, "conflict_view", {
          path: "/repo",
          relative: "my file.txt",
          generation: 8,
          requestId: 31,
        });
        expect(invoke).toHaveBeenNthCalledWith(13, "resolve_conflict", {
          path: "/repo",
          relative: "my file.txt",
          choice: "text",
          content: "final\n",
          generation: 8,
          requestId: 32,
        });
        expect(invoke).toHaveBeenNthCalledWith(14, "complete_merge", {
          path: "/repo",
          message: "合并",
          generation: 8,
          requestId: 33,
        });
        expect(invoke).toHaveBeenNthCalledWith(15, "abort_merge", {
          path: "/repo",
          confirm: false,
          generation: 8,
          requestId: 34,
        });
        expect(invoke).toHaveBeenNthCalledWith(16, "undo_commit", {
          path: "/repo",
          expectedHead: "abc123",
          confirm: false,
          generation: 8,
          requestId: 35,
        });
        expect(invoke).toHaveBeenNthCalledWith(17, "discard_changes", {
          path: "/repo",
          paths: ["my file.txt"],
          confirm: false,
          generation: 8,
          requestId: 36,
        });
        for (const call of invoke.mock.calls) {
          expect(call[1]).not.toHaveProperty("request_id");
        }
      }],
      ["历史筛选、拣选和检出使用 camelCase，空筛选不额外传字段", async () => {
        await api.historyPage("/repo", "needle", 0, 8, 50, {
          scope: "all",
          author: "Ada",
          since: 10,
          until: 20,
          path: "docs",
        });
        await api.fileHistory("/repo", "docs/a.txt", 0, 8, 51, { author: "Ada", query: "fix" });
        await api.cherryPickCommits("/repo", ["aaa", "bbb"], 8, 52);
        await api.checkoutCommit("/repo", "abc", 8, 53);
        expect(invoke).toHaveBeenNthCalledWith(1, "history_page", {
          path: "/repo",
          query: "needle",
          offset: 0,
          generation: 8,
          requestId: 50,
          scope: "all",
          author: "Ada",
          since: 10,
          until: 20,
          pathFilter: "docs",
        });
        expect(invoke).toHaveBeenNthCalledWith(2, "file_history", {
          path: "/repo",
          relative: "docs/a.txt",
          offset: 0,
          generation: 8,
          requestId: 51,
          author: "Ada",
          query: "fix",
        });
        expect(invoke).toHaveBeenNthCalledWith(3, "cherry_pick_commits", {
          path: "/repo",
          oids: ["aaa", "bbb"],
          generation: 8,
          requestId: 52,
        });
        expect(invoke).toHaveBeenNthCalledWith(4, "checkout_commit", {
          path: "/repo",
          oid: "abc",
          generation: 8,
          requestId: 53,
        });
      }],
      ["还原预览与确认都按 camelCase 传 expectedHead，目标顺序原样保留", async () => {
        await api.revertCommits("/repo", ["bbb", "aaa"], "head", false, 8, 60);
        await api.revertCommits("/repo", ["bbb", "aaa"], "head", true, 8, 61);
        expect(invoke).toHaveBeenNthCalledWith(1, "revert_commits", {
          path: "/repo",
          oids: ["bbb", "aaa"],
          expectedHead: "head",
          confirm: false,
          generation: 8,
          requestId: 60,
        });
        expect(invoke).toHaveBeenNthCalledWith(2, "revert_commits", {
          path: "/repo",
          oids: ["bbb", "aaa"],
          expectedHead: "head",
          confirm: true,
          generation: 8,
          requestId: 61,
        });
        for (const call of invoke.mock.calls) {
          expect(call[1]).not.toHaveProperty("expected_head");
        }
      }],
      ["修订预览与确认按 camelCase 传完整说明、暂存令牌与纳入暂存选择", async () => {
        const token = "f".repeat(64);
        await api.amendCommit("/repo", "head", null, false, null, false, 8, 70);
        await api.amendCommit("/repo", "head", "新的说明\n\n正文", true, token, true, 8, 71);
        expect(invoke).toHaveBeenNthCalledWith(1, "amend_commit", {
          path: "/repo",
          expectedHead: "head",
          message: null,
          includeStaged: false,
          stagedToken: null,
          confirm: false,
          generation: 8,
          requestId: 70,
        });
        expect(invoke).toHaveBeenNthCalledWith(2, "amend_commit", {
          path: "/repo",
          expectedHead: "head",
          message: "新的说明\n\n正文",
          includeStaged: true,
          stagedToken: token,
          confirm: true,
          generation: 8,
          requestId: 71,
        });
        for (const call of invoke.mock.calls) {
          expect(call[1]).not.toHaveProperty("expected_head");
          expect(call[1]).not.toHaveProperty("include_staged");
          expect(call[1]).not.toHaveProperty("staged_token");
        }
      }],
      ["行身份与参数都用 camelCase，和 Rust 侧 stage_lines 一致", async () => {
        const lines = [
          { hunkIndex: 0, kind: "add" as const, oldNo: null, newNo: 3 },
          { hunkIndex: 1, kind: "del" as const, oldNo: 9, newNo: null },
        ];
        await api.stageLines("/repo", "src/a.ts", false, lines, "snap", 8, 50, "old a.ts");
        expect(invoke).toHaveBeenCalledWith("stage_lines", {
          path: "/repo",
          relative: "src/a.ts",
          original: "old a.ts",
          staged: false,
          lines,
          snapshot: "snap",
          generation: 8,
          requestId: 50,
        });
        await api.stageLines("/repo", "src/a.ts", true, lines, "snap", 8, 51);
        expect(invoke).toHaveBeenLastCalledWith("stage_lines", {
          path: "/repo",
          relative: "src/a.ts",
          original: null,
          staged: true,
          lines,
          snapshot: "snap",
          generation: 8,
          requestId: 51,
        });
        for (const call of invoke.mock.calls) expect(call[1]).not.toHaveProperty("request_id");
      }],
      ["链接解析、回执与返回事件按 camelCase 传参", async () => {
        await api.clioraReviewRequest("twiglane://review?v=1");
        await api.clioraReviewReceipt(REVIEW, SESSION, true);
        await api.clioraReviewReceipt(REVIEW, SESSION, false, "not_a_worktree");
        await api.clioraReviewReturn(REVIEW, SESSION, "committed", OID);

        expect(invoke).toHaveBeenNthCalledWith(1, "cliora_review_request", { url: "twiglane://review?v=1" });
        expect(invoke).toHaveBeenNthCalledWith(2, "cliora_review_receipt", {
          reviewId: REVIEW,
          sessionId: SESSION,
          accepted: true,
          reason: null,
        });
        expect(invoke).toHaveBeenNthCalledWith(3, "cliora_review_receipt", {
          reviewId: REVIEW,
          sessionId: SESSION,
          accepted: false,
          reason: "not_a_worktree",
        });
        expect(invoke).toHaveBeenNthCalledWith(4, "cliora_review_return", {
          reviewId: REVIEW,
          sessionId: SESSION,
          outcome: "committed",
          headOid: OID,
        });
        for (const call of invoke.mock.calls) {
          expect(call[1]).not.toHaveProperty("request_id");
        }
      }],
      ["准备 feedback-v1 交接把整批意见原样交给原生，不带 request_id 也不自行生成标识", async () => {
        const request = {
          reviewId: REVIEW,
          sessionId: SESSION,
          resultRevision: 2,
          worktreePath: "/work/team/demo",
          rangeVersion: "range-7",
          baselineOid: OID,
          headOid: OID,
          comments: [
            {
              id: "33333333-3333-4333-8333-000000000001",
              path: "src/lib/api.ts",
              hunkIndex: 0,
              kind: "add" as const,
              oldNo: null,
              newNo: 12,
              body: "这里要保留上一份结果。",
            },
          ],
        };
        const prepared = {
          feedbackId: "8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1",
          digest: "a".repeat(64),
          commentCount: 1,
          url: "cliora://review-feedback?v=1&feedbackId=8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1",
        };
        invoke.mockResolvedValueOnce(prepared);
        await expect(api.prepareReviewFeedback(request)).resolves.toEqual(prepared);
        expect(invoke).toHaveBeenLastCalledWith("prepare_review_feedback", { request });
        for (const call of invoke.mock.calls) {
          expect(call[1]).not.toHaveProperty("request_id");
        }
      }],
      ["业务项目删除、深链预览与在 Cliora 打开按结构化参数调用", async () => {
        await api.workspaceDelete("ws-1");
        expect(invoke).toHaveBeenLastCalledWith("workspace_delete", { id: "ws-1" });
        await api.workspacePreviewLink("twiglane://workspace?v=2&file=%2Fwork%2Fshared.dev-workspace.json&repository=22222222-2222-4222-8222-222222222222");
        expect(invoke).toHaveBeenLastCalledWith("workspace_preview_link", {
          url: "twiglane://workspace?v=2&file=%2Fwork%2Fshared.dev-workspace.json&repository=22222222-2222-4222-8222-222222222222",
        });
        // 来源仓库直达：成员仓库 ID 与清单路径一起跨进程传递，缺一不可。
        await api.workspaceOpenInCliora("/work/shared.dev-workspace.json", "22222222-2222-4222-8222-222222222222");
        expect(invoke).toHaveBeenLastCalledWith("workspace_open_in_cliora", { path: "/work/shared.dev-workspace.json", repositoryId: "22222222-2222-4222-8222-222222222222" });
      }],
      ["R1–R4：reset、squash 合并、精细 stash、提交模板与提交选项按 camelCase 传参", async () => {
        await api.resetPreview("/repo", "abc123", 4, 1);
        expect(invoke).toHaveBeenLastCalledWith("reset_preview", {
          path: "/repo", target: "abc123", generation: 4, requestId: 1,
        });

        await api.resetBranch("/repo", "abc123", "hard", "main", "def456", true, 4, 2);
        expect(invoke).toHaveBeenLastCalledWith("reset_branch", {
          path: "/repo",
          target: "abc123",
          mode: "hard",
          expectedBranch: "main",
          expectedHead: "def456",
          confirmDirtyHard: true,
          generation: 4,
          requestId: 2,
        });

        invoke.mockResolvedValueOnce({ squashed: true, squashMessage: "Squashed", headOid: "def456" });
        await api.startMerge("/repo", "feature", "main", "squash", 4, 3);
        expect(invoke).toHaveBeenLastCalledWith("start_merge", {
          path: "/repo", source: "feature", target: "main", mode: "squash", generation: 4, requestId: 3,
        });

        await api.stashState("/repo", false, 4, 4, { stagedOnly: true, paths: ["src/a.ts"] });
        expect(invoke).toHaveBeenLastCalledWith("stash_state", {
          path: "/repo", includeUntracked: false, generation: 4, requestId: 4, stagedOnly: true, paths: ["src/a.ts"],
        });

        await api.saveStash("/repo", false, "wip", 4, 5, { keepIndex: true, paths: ["src/a.ts"] });
        expect(invoke).toHaveBeenLastCalledWith("save_stash", {
          path: "/repo", includeUntracked: false, message: "wip", generation: 4, requestId: 5, keepIndex: true, paths: ["src/a.ts"],
        });

        await api.stashBranch("/repo", "deadbeef", "feat/from-stash", 4, 6);
        expect(invoke).toHaveBeenLastCalledWith("stash_branch", {
          path: "/repo", oid: "deadbeef", branchName: "feat/from-stash", generation: 4, requestId: 6,
        });

        await api.commitTemplate("/repo", 4, 7);
        expect(invoke).toHaveBeenLastCalledWith("commit_template", { path: "/repo", generation: 4, requestId: 7 });

        // 默认提交选项不改变既有 wire 形状。
        invoke.mockResolvedValueOnce({ oid: "a".repeat(40) });
        await api.commitChanges("/repo", "msg", 4, 8, { signoff: false, gpgSign: "default", allowEmpty: false, noVerify: false });
        expect(invoke).toHaveBeenLastCalledWith("commit_changes", { path: "/repo", message: "msg", generation: 4, requestId: 8 });

        // 非默认提交选项随 options 字段传出。
        const opts = { signoff: true, gpgSign: "sign" as const, allowEmpty: true, noVerify: true };
        invoke.mockResolvedValueOnce({ oid: "a".repeat(40) });
        await api.commitChanges("/repo", "msg", 4, 9, opts);
        expect(invoke).toHaveBeenLastCalledWith("commit_changes", {
          path: "/repo", message: "msg", generation: 4, requestId: 9, options: opts,
        });
        invoke.mockResolvedValueOnce({ committed: true, oid: "a".repeat(40) });
        await api.commitAndPush("/repo", "msg", 4, 10, opts);
        expect(invoke).toHaveBeenLastCalledWith("commit_and_push", {
          path: "/repo", message: "msg", generation: 4, requestId: 10, options: opts,
        });
      }],
      ["R5–R8、R11–R12：历史深度检索/行历史、Tag/Worktree、Patch、Git 配置、Markdown 保存与活动日志按 camelCase 传参", async () => {
        await api.historyPage("/repo", "fix", 0, 5, 11, {
          pickaxe: "render",
          pickaxeRegex: true,
          grepRegex: true,
          caseSensitive: true,
          firstParent: true,
          noMerges: true,
        });
        expect(invoke).toHaveBeenLastCalledWith("history_page", {
          path: "/repo",
          query: "fix",
          offset: 0,
          generation: 5,
          requestId: 11,
          pickaxe: "render",
          pickaxeRegex: true,
          grepRegex: true,
          caseSensitive: true,
          firstParent: true,
          noMerges: true,
        });

        await api.lineHistory("/repo", "src/App.svelte", 10, 25, "HEAD", 50, 5, 12);
        expect(invoke).toHaveBeenLastCalledWith("line_history", {
          path: "/repo", filePath: "src/App.svelte", startLine: 10, endLine: 25, rev: "HEAD", limit: 50, generation: 5, requestId: 12,
        });

        await api.resolveRevision("/repo", "v1.0.0", 5, 13);
        expect(invoke).toHaveBeenLastCalledWith("resolve_revision", { path: "/repo", rev: "v1.0.0", generation: 5, requestId: 13 });

        await api.compareFileDiff("/repo", "a".repeat(40), "b".repeat(40), "bin.dat", 5, 14, 0, 100, 3, true);
        expect(invoke).toHaveBeenLastCalledWith("compare_file_diff", {
          path: "/repo", base: "a".repeat(40), head: "b".repeat(40), relative: "bin.dat", generation: 5, requestId: 14, offset: 0, limit: 100, context: 3, asText: true,
        });

        const cred = { username: "u", password: "p", remember: false };
        await api.createTag("/repo", "v2.0", "HEAD", "release", 5, 15, true);
        expect(invoke).toHaveBeenLastCalledWith("create_tag", {
          path: "/repo", name: "v2.0", target: "HEAD", message: "release", generation: 5, requestId: 15, sign: true,
        });
        await api.pushTag("/repo", "origin", "v2.0", 5, 16, cred);
        expect(invoke).toHaveBeenLastCalledWith("push_tag", {
          path: "/repo", remote: "origin", name: "v2.0", generation: 5, requestId: 16, credential: cred,
        });
        await api.deleteRemoteTag("/repo", "origin", "v2.0", true, true, 5, 17, cred);
        expect(invoke).toHaveBeenLastCalledWith("delete_remote_tag", {
          path: "/repo", remote: "origin", name: "v2.0", deleteLocal: true, confirm: true, generation: 5, requestId: 17, credential: cred,
        });

        await api.createWorktree("/repo", null, "HEAD", "/wt", "detached-dir", 5, 18, "detach");
        expect(invoke).toHaveBeenLastCalledWith("create_worktree", {
          path: "/repo", name: null, start: "HEAD", parent: "/wt", directory: "detached-dir", generation: 5, requestId: 18, mode: "detach",
        });
        await api.worktreePrunePreview("/repo", 5, 19);
        expect(invoke).toHaveBeenLastCalledWith("worktree_prune_preview", { path: "/repo", generation: 5, requestId: 19 });
        await api.worktreePrune("/repo", 5, 20);
        expect(invoke).toHaveBeenLastCalledWith("worktree_prune", { path: "/repo", generation: 5, requestId: 20 });
        await api.lockWorktree("/repo", "/wt/a", "CI build", 5, 21);
        expect(invoke).toHaveBeenLastCalledWith("lock_worktree", { path: "/repo", targetPath: "/wt/a", reason: "CI build", generation: 5, requestId: 21 });
        await api.unlockWorktree("/repo", "/wt/a", 5, 22);
        expect(invoke).toHaveBeenLastCalledWith("unlock_worktree", { path: "/repo", targetPath: "/wt/a", generation: 5, requestId: 22 });

        await api.exportPatch("/repo", { kind: "worktree", paths: ["a.ts"], stagedOnly: true }, "/tmp/out.patch", 5, 23);
        expect(invoke).toHaveBeenLastCalledWith("export_patch", {
          path: "/repo", source: { kind: "worktree", paths: ["a.ts"], stagedOnly: true }, destPath: "/tmp/out.patch", generation: 5, requestId: 23,
        });
        await api.readPatchFile("/tmp/in.patch");
        expect(invoke).toHaveBeenLastCalledWith("read_patch_file", { filePath: "/tmp/in.patch" });
        await api.applyPatchPreview("/repo", "diff --git a/a b/a", 5, 24);
        expect(invoke).toHaveBeenLastCalledWith("apply_patch_preview", { path: "/repo", patchText: "diff --git a/a b/a", generation: 5, requestId: 24 });
        await api.applyPatch("/repo", "diff --git a/a b/a", "three-way", 5, 25);
        expect(invoke).toHaveBeenLastCalledWith("apply_patch", { path: "/repo", patchText: "diff --git a/a b/a", mode: "three-way", generation: 5, requestId: 25 });

        await api.gitConfigList(null, null, 26);
        expect(invoke).toHaveBeenLastCalledWith("git_config_list", { requestId: 26 });
        await api.gitConfigSet("/repo", "local", "user.email", "dev@example.com", 5, 27);
        expect(invoke).toHaveBeenLastCalledWith("git_config_set", {
          path: "/repo", scope: "local", key: "user.email", value: "dev@example.com", generation: 5, requestId: 27,
        });
        // 路径不存在时用户确认「仍然保存」：只在显式要求时才带 allowMissingPath
        await api.gitConfigSet("/repo", "local", "core.hooksPath", "missing-hooks", 5, 27, true);
        expect(invoke).toHaveBeenLastCalledWith("git_config_set", {
          path: "/repo", scope: "local", key: "core.hooksPath", value: "missing-hooks", allowMissingPath: true, generation: 5, requestId: 27,
        });
        await api.gitConfigSet(null, "global", "core.hooksPath", "~/hooks", null, 27, false);
        expect(invoke).toHaveBeenLastCalledWith("git_config_set", {
          scope: "global", key: "core.hooksPath", value: "~/hooks", requestId: 27,
        });
        await api.gitConfigUnset("/repo", "local", "user.email", 5, 28);
        expect(invoke).toHaveBeenLastCalledWith("git_config_unset", {
          path: "/repo", scope: "local", key: "user.email", generation: 5, requestId: 28,
        });

        await api.saveReviewMarkdown("/tmp/review.md", "# Review");
        expect(invoke).toHaveBeenLastCalledWith("save_review_markdown", { filePath: "/tmp/review.md", content: "# Review" });
        await api.gitActivityLog("/repo");
        expect(invoke).toHaveBeenLastCalledWith("git_activity_log", { path: "/repo" });
        await api.clearGitActivityLog("/repo");
        expect(invoke).toHaveBeenLastCalledWith("clear_git_activity_log", { path: "/repo" });
      }],
      ["高频体验打磨与核心短板补齐（R1–R4、R7、R8）本地 IPC 按 camelCase 传参", async () => {
        // R1: 暂存并切换分支
        await api.switchBranchWithStash("/repo", "origin/feat", "feat-local", "apply", true, 7, 101);
        expect(invoke).toHaveBeenLastCalledWith("switch_branch_with_stash", {
          path: "/repo",
          name: "origin/feat",
          trackAsName: "feat-local",
          mode: "apply",
          includeUntracked: true,
          generation: 7,
          requestId: 101,
        });

        // R2: 历史单文件恢复预览/写入与工作区对比
        await api.restoreCommitFilePreview("/repo", "a".repeat(40), "b".repeat(40), "before", "src/a.ts", 7, 102);
        expect(invoke).toHaveBeenLastCalledWith("restore_commit_file_preview", {
          path: "/repo",
          commitOid: "a".repeat(40),
          parentOid: "b".repeat(40),
          mode: "before",
          relative: "src/a.ts",
          generation: 7,
          requestId: 102,
        });

        await api.restoreCommitFile("/repo", "a".repeat(40), null, "at", "src/a.ts", 7, 103);
        expect(invoke).toHaveBeenLastCalledWith("restore_commit_file", {
          path: "/repo",
          commitOid: "a".repeat(40),
          parentOid: null,
          mode: "at",
          relative: "src/a.ts",
          generation: 7,
          requestId: 103,
        });

        await api.commitWorktreeFileDiff("/repo", "a".repeat(40), "src/a.ts", 7, 104, 10, 200, 5, true);
        expect(invoke).toHaveBeenLastCalledWith("commit_worktree_file_diff", {
          path: "/repo",
          commitOid: "a".repeat(40),
          relative: "src/a.ts",
          generation: 7,
          requestId: 104,
          offset: 10,
          limit: 200,
          context: 5,
          asText: true,
        });

        // R3: 可视化 Git Bisect
        await api.bisectState("/repo", 7, 105);
        expect(invoke).toHaveBeenLastCalledWith("bisect_state", { path: "/repo", generation: 7, requestId: 105 });

        await api.bisectStart("/repo", "HEAD", "a".repeat(40), 7, 106);
        expect(invoke).toHaveBeenLastCalledWith("bisect_start", {
          path: "/repo",
          badRev: "HEAD",
          goodRev: "a".repeat(40),
          generation: 7,
          requestId: 106,
        });

        await api.bisectMark("/repo", "skip", "b".repeat(40), 7, 107);
        expect(invoke).toHaveBeenLastCalledWith("bisect_mark", {
          path: "/repo",
          verdict: "skip",
          oid: "b".repeat(40),
          generation: 7,
          requestId: 107,
        });

        await api.bisectReset("/repo", true, 7, 108);
        expect(invoke).toHaveBeenLastCalledWith("bisect_reset", {
          path: "/repo",
          confirmDirty: true,
          generation: 7,
          requestId: 108,
        });

        // R4: 预览式清理未跟踪文件
        await api.cleanPreview("/repo", true, false, 7, 109);
        expect(invoke).toHaveBeenLastCalledWith("clean_preview", {
          path: "/repo",
          includeDirectories: true,
          includeIgnored: false,
          generation: 7,
          requestId: 109,
        });

        await api.cleanUntracked("/repo", ["tmp/a.log", "build/"], true, true, 7, 110);
        expect(invoke).toHaveBeenLastCalledWith("clean_untracked", {
          path: "/repo",
          paths: ["tmp/a.log", "build/"],
          includeDirectories: true,
          includeIgnored: true,
          generation: 7,
          requestId: 110,
        });

        // R7: 自定义快捷键持久化
        await api.setKeybindings({ "sync.pull": "Mod+Shift+J", "rail.toggle": null });
        expect(invoke).toHaveBeenLastCalledWith("set_keybindings", {
          keybindings: { "sync.pull": "Mod+Shift+J", "rail.toggle": null },
        });

        // R8: 消费本机 CLI 唤起队列
        invoke.mockResolvedValueOnce({ kind: "openPath", path: "/srv/demo" });
        await expect(api.takeCliLaunch()).resolves.toEqual({ kind: "openPath", path: "/srv/demo" });
        expect(invoke).toHaveBeenLastCalledWith("take_cli_launch", undefined);
      }],
      ["应用级设置 setTagSort 与 setHistoryMenuMode 按 camelCase 传参", async () => {
        await api.setTagSort("version");
        expect(invoke).toHaveBeenLastCalledWith("set_tag_sort", { tagSort: "version" });
        await api.setTagSort("time");
        expect(invoke).toHaveBeenLastCalledWith("set_tag_sort", { tagSort: "time" });

        await api.setHistoryMenuMode("flat");
        expect(invoke).toHaveBeenLastCalledWith("set_history_menu_mode", { historyMenuMode: "flat" });
        await api.setHistoryMenuMode("nested");
        expect(invoke).toHaveBeenLastCalledWith("set_history_menu_mode", { historyMenuMode: "nested" });

        for (const call of invoke.mock.calls) {
          expect(call[1]).not.toHaveProperty("tag_sort");
          expect(call[1]).not.toHaveProperty("history_menu_mode");
        }
      }],
      ["本地标签新命令按 camelCase 传参，可选字段只在使用时出现", async () => {
        const cred = { username: "u", password: "p", remember: false };
        await api.tagMove("/repo", "v1.0", "a".repeat(40), "HEAD~1", null, false, 5, 1);
        expect(invoke).toHaveBeenLastCalledWith("tag_move", {
          path: "/repo", name: "v1.0", expectedOid: "a".repeat(40), target: "HEAD~1", generation: 5, requestId: 1,
        });
        await api.tagMove("/repo", "v1.0", "a".repeat(40), "HEAD", "重打", true, 5, 2);
        expect(invoke).toHaveBeenLastCalledWith("tag_move", {
          path: "/repo", name: "v1.0", expectedOid: "a".repeat(40), target: "HEAD", message: "重打", sign: true, generation: 5, requestId: 2,
        });
        await api.tagPushForce("/repo", "origin", "v1.0", "b".repeat(40), 5, 3, cred);
        expect(invoke).toHaveBeenLastCalledWith("tag_push_force", {
          path: "/repo", remote: "origin", name: "v1.0", expectedRemoteOid: "b".repeat(40), generation: 5, requestId: 3, credential: cred,
        });
        // 远程没有该标签：lease 期望值为空（要求远程不存在），不带凭据时不出现 credential。
        await api.tagPushForce("/repo", "origin", "v1.0", null, 5, 4);
        expect(invoke).toHaveBeenLastCalledWith("tag_push_force", {
          path: "/repo", remote: "origin", name: "v1.0", expectedRemoteOid: null, generation: 5, requestId: 4,
        });
        await api.tagFetch("/repo", "origin", ["v1.0", "v2.0"], 5, 5);
        expect(invoke).toHaveBeenLastCalledWith("tag_fetch", {
          path: "/repo", remote: "origin", names: ["v1.0", "v2.0"], generation: 5, requestId: 5,
        });
        await api.tagFetch("/repo", "origin", null, 5, 6, cred);
        expect(invoke).toHaveBeenLastCalledWith("tag_fetch", {
          path: "/repo", remote: "origin", generation: 5, requestId: 6, credential: cred,
        });
        await api.tagVerify("/repo", ["v1.0"], 5, 7);
        expect(invoke).toHaveBeenLastCalledWith("tag_verify", { path: "/repo", names: ["v1.0"], generation: 5, requestId: 7 });
      }],
      ["变更日志导出经 Channel 回报进度，区间文件按页读取，长任务按 jobId 取消", async () => {
        const progress = vi.fn();
        await api.tagChangelogExport(
          "/repo", "c".repeat(40), "d".repeat(40),
          { grouping: "conventional", includeMerges: false, format: "markdown" },
          { kind: "file", path: "/tmp/CHANGELOG.md" }, "job-1", progress, 5, 8,
        );
        const [command, args] = invoke.mock.lastCall as [string, Record<string, unknown>];
        expect(command).toBe("tag_changelog_export");
        expect(args).toMatchObject({
          path: "/repo", base: "c".repeat(40), head: "d".repeat(40),
          options: { grouping: "conventional", includeMerges: false, format: "markdown" },
          target: { kind: "file", path: "/tmp/CHANGELOG.md" }, jobId: "job-1", generation: 5, requestId: 8,
        });
        expect(args).not.toHaveProperty("remoteSessionId");
        expect((args.onProgress as { onmessage?: unknown }).onmessage).toBe(progress);

        await api.cancelJob("job-1");
        expect(invoke).toHaveBeenLastCalledWith("cancel_job", { jobId: "job-1" });

        await api.compareFilesPage("/repo", null, "d".repeat(40), 2000, null, null, 5, 9);
        expect(invoke).toHaveBeenLastCalledWith("compare_files_page", {
          path: "/repo", base: null, head: "d".repeat(40), offset: 2000, generation: 5, requestId: 9,
        });
        await api.compareFilesPage("/repo", "c".repeat(40), "d".repeat(40), 0, 500, "job-2", 5, 10);
        expect(invoke).toHaveBeenLastCalledWith("compare_files_page", {
          path: "/repo", base: "c".repeat(40), head: "d".repeat(40), offset: 0, limit: 500, jobId: "job-2", generation: 5, requestId: 10,
        });
      }],
      ["配置全量视图、身份档案、忽略规则与放弃备份按 camelCase 传参", async () => {
        await api.gitConfigListAll(null, null, 11);
        expect(invoke).toHaveBeenLastCalledWith("git_config_list_all", { requestId: 11 });
        await api.gitConfigListAll("/repo", 5, 12);
        expect(invoke).toHaveBeenLastCalledWith("git_config_list_all", { path: "/repo", generation: 5, requestId: 12 });

        await api.identityProfilesGet();
        expect(invoke).toHaveBeenLastCalledWith("identity_profiles_get", undefined);
        const config = {
          profiles: [{ id: "work", label: "工作", userName: "Dev", userEmail: "dev@example.com", rules: [{ kind: "remoteHost" as const, pattern: "git.example.com" }] }],
          promptDismissed: ["/repo/a"],
        };
        await api.identityProfilesSet(config);
        expect(invoke).toHaveBeenLastCalledWith("identity_profiles_set", { config });
        await api.identityProfileApply("/repo", "work", 5, 13);
        expect(invoke).toHaveBeenLastCalledWith("identity_profile_apply", { path: "/repo", profileId: "work", generation: 5, requestId: 13 });

        await api.ignoreFileRead("/repo", "exclude", 5, 14);
        expect(invoke).toHaveBeenLastCalledWith("ignore_file_read", { path: "/repo", kind: "exclude", generation: 5, requestId: 14 });
        await api.ignoreFileWrite("/repo", "gitignore", "dist/\n", "f".repeat(64), 5, 15);
        expect(invoke).toHaveBeenLastCalledWith("ignore_file_write", {
          path: "/repo", kind: "gitignore", content: "dist/\n", expectedHash: "f".repeat(64), generation: 5, requestId: 15,
        });
        await api.ignoredTrackedFiles("/repo", 5, 16);
        expect(invoke).toHaveBeenLastCalledWith("ignored_tracked_files", { path: "/repo", generation: 5, requestId: 16 });
        await api.untrackPaths("/repo", ["dist/a.js"], 5, 17);
        expect(invoke).toHaveBeenLastCalledWith("untrack_paths", { path: "/repo", paths: ["dist/a.js"], generation: 5, requestId: 17 });

        await api.discardBackupsList("/repo", 5, 18);
        expect(invoke).toHaveBeenLastCalledWith("discard_backups_list", { path: "/repo", generation: 5, requestId: 18 });
        await api.discardBackupRestore("/repo", "1700000000-1", null, [], 5, 19);
        expect(invoke).toHaveBeenLastCalledWith("discard_backup_restore", { path: "/repo", id: "1700000000-1", generation: 5, requestId: 19 });
        await api.discardBackupRestore("/repo", "1700000000-1", ["a.txt"], ["a.txt"], 5, 20);
        expect(invoke).toHaveBeenLastCalledWith("discard_backup_restore", {
          path: "/repo", id: "1700000000-1", paths: ["a.txt"], overwrite: ["a.txt"], generation: 5, requestId: 20,
        });

        await api.openExternalTool({ kind: "editor", repoPath: "/repo", toolId: "idea-2026" });
        expect(invoke).toHaveBeenLastCalledWith("open_external_tool", { request: { kind: "editor", repoPath: "/repo", toolId: "idea-2026" } });

        for (const call of invoke.mock.calls) {
          expect(call[1] ?? {}).not.toHaveProperty("request_id");
        }
      }],
    ]);
  }, 19 * STEP_TIMEOUT);

  it("远端仓库键只走 bridge，不回落本机命令", async () => {
    await runSteps([
      ["标签区间在远端仓库键上走 bridge op tagRange，不回落本机命令", async () => {
        const target = {
          targetId: "host-a", targetRevision: "a".repeat(64), name: "构建主机 A", host: "build-alias",
          effectiveHost: "builder-a.example", user: "dev", port: 22, authMethod: "key", defaultPath: "/srv/repo",
        };
        const key = remoteRepositoryKey(target.targetId, "/srv/repo");
        const head = "c".repeat(40);
        const base = "d".repeat(40);
        const range = {
          generation: 99, headOid: head, baseOid: base, total: 1, offset: 0, pageSize: 100, hasMore: false,
          commits: [{ oid: head, parents: [base], summary: "发布", authorName: "dev", authorEmail: "dev@example.com", authoredAt: 1, labels: [] }],
          inCurrentBranch: true,
        };
        const calls: Array<Record<string, unknown>> = [];
        invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
          switch (command) {
            case "remote_worktree_targets":
              return [target];
            case "remote_worktree_open":
              return {
                kind: "open", sessionId: "session-a", hostName: target.name, pendingWrite: null,
                snapshot: { repo: "repo-a", root: "/srv/repo", host: "build-a", head: head, branch: "main", generation: "g1", files: [] },
              };
            case "remote_worktree_call":
              calls.push(args?.request as Record<string, unknown>);
              return { repo: "repo-a", tagRange: range };
            default:
              return null;
          }
        });
        try {
          const repository = await api.openRepository(key, 1);
          const result = await api.tagRange(key, head, base, 0, repository.generation, 2);
          expect(result).toMatchObject({ generation: repository.generation, headOid: head, baseOid: base, total: 1, inCurrentBranch: true });
          expect(calls).toHaveLength(1);
          expect(calls[0]).toMatchObject({ sessionId: "session-a", op: "tagRange", fields: { headOid: head, baseOid: base, offset: 0 } });
          expect(invoke.mock.calls.some(([command]) => command === "tag_range")).toBe(false);
        } finally {
          await api.closeRepository().catch(() => undefined);
          invoke.mockReset();
          invoke.mockImplementation(async () => ({ ok: true }));
        }
      }],
      ["R9 外部工具：本地仓库可探测/保存/启动，SSH 远端路径严格 fail-closed", async () => {
        await api.detectExternalTools();
        expect(invoke).toHaveBeenLastCalledWith("detect_external_tools", undefined);

        const cfg = {
          editor: { presetId: "vscode", executable: "/usr/bin/code", args: ["{repo}"] },
          terminal: { presetId: null, executable: "", args: [] },
          diffTool: { presetId: null, executable: "", args: [] },
          mergeTool: { presetId: null, executable: "", args: [] },
        };
        await api.setExternalTools(cfg);
        expect(invoke).toHaveBeenLastCalledWith("set_external_tools", { config: cfg });

        await api.openExternalTool({ kind: "editor", repoPath: "/repo", relativePath: "src/a.ts", line: 12 });
        expect(invoke).toHaveBeenLastCalledWith("open_external_tool", {
          request: { kind: "editor", repoPath: "/repo", relativePath: "src/a.ts", line: 12 },
        });

        const callsBefore = invoke.mock.calls.length;
        await expect(
          api.openExternalTool({ kind: "editor", repoPath: "ssh://host-a/srv/repo", relativePath: "src/a.ts" }),
        ).rejects.toMatchObject({ code: "remote_unsupported" });
        expect(invoke.mock.calls.length).toBe(callsBefore);
      }],
      ["远端仓库键走 bridge op，可选能力缺失时如实返回 remote_unsupported，不回落本机命令", async () => {
        const target = {
          targetId: "host-a", targetRevision: "a".repeat(64), name: "构建主机 A", host: "build-alias",
          effectiveHost: "builder-a.example", user: "dev", port: 22, authMethod: "key", defaultPath: "/srv/repo",
        };
        const key = remoteRepositoryKey(target.targetId, "/srv/repo");
        const head = "c".repeat(40);
        const snapshot = { repo: "repo-a", root: "/srv/repo", host: "build-a", head, branch: "main", generation: "g1", files: [] };
        const calls: Array<Record<string, unknown>> = [];
        const responses: unknown[] = [];
        invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
          switch (command) {
            case "remote_worktree_targets":
              return [target];
            case "remote_worktree_open":
              return { kind: "open", sessionId: "session-a", hostName: target.name, pendingWrite: null, snapshot };
            case "remote_worktree_call": {
              calls.push(args?.request as Record<string, unknown>);
              const next = responses.shift();
              if (next instanceof Error || (next && typeof next === "object" && "code" in next)) throw next;
              return next;
            }
            default:
              return null;
          }
        });
        try {
          const repository = await api.openRepository(key, 1);
          const report = { generation: 99, results: [{ name: "v1", tagOid: "e".repeat(40), status: "valid", note: "签名有效。" }] };
          responses.push({ repo: "repo-a", tagVerify: report });
          const verified = await api.tagVerify(key, ["v1"], repository.generation, 2);
          expect(verified).toMatchObject({ generation: repository.generation, results: report.results });
          expect(calls.at(-1)).toMatchObject({ sessionId: "session-a", op: "tagVerify", fields: { names: ["v1"] } });

          const page = { generation: 99, base: null, head, files: [], total: 0, offset: 0, hasMore: false, statsScope: "page", renameDetection: true };
          responses.push({ repo: "repo-a", compareFilesPage: page });
          const listed = await api.compareFilesPage(key, null, head, 0, 100, null, repository.generation, 3);
          expect(listed).toMatchObject({ generation: repository.generation, total: 0, statsScope: "page" });
          expect(calls.at(-1)).toMatchObject({ op: "compareFilesPage", fields: { base: null, head, offset: 0, limit: 100 }, readId: 3 });

          responses.push({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
          await expect(api.ignoreFileRead(key, "gitignore", repository.generation, 4)).rejects.toMatchObject({ code: "remote_unsupported" });
          expect(calls.at(-1)).toMatchObject({ op: "ignoreFileRead", fields: { kind: "gitignore" } });

          // 变更日志导出：桌面端按会话循环拉取 changelogChunk，前端只多带 remoteSessionId。
          const progress = vi.fn();
          await api.tagChangelogExport(key, null, head, { grouping: "time", includeMerges: true, format: "text" }, { kind: "clipboard" }, "job-r", progress, repository.generation, 5);
          const exportCall = invoke.mock.calls.find(([command]) => command === "tag_changelog_export");
          expect(exportCall?.[1]).toMatchObject({ path: key, head, jobId: "job-r", remoteSessionId: "session-a", target: { kind: "clipboard" } });

          // 远端 gitConfigSet 预写拒绝 config_path_missing：确定失败、如实透出，不归为 write_pending，后续写入不被挡住
          responses.push({ code: "config_path_missing", message: "core.hooksPath 指向的路径不存在：missing-hooks。可以确认后仍然保存。" });
          await expect(api.gitConfigSet(key, "local", "core.hooksPath", "missing-hooks", repository.generation, 6))
            .rejects.toMatchObject({ code: "config_path_missing" });
          expect(calls.at(-1)).toMatchObject({ op: "gitConfigSet", fields: { scope: "local", key: "core.hooksPath", value: "missing-hooks" } });
          expect((calls.at(-1)?.fields as Record<string, unknown>)).not.toHaveProperty("allowMissingPath");

          // 远端「仍然保存」：allowMissingPath 透传给 agent 的 gitConfigSet
          responses.push({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
          await expect(api.gitConfigSet(key, "local", "core.hooksPath", "missing-hooks", repository.generation, 6, true))
            .rejects.toMatchObject({ code: "remote_unsupported" });
          expect(calls.at(-1)).toMatchObject({
            op: "gitConfigSet", fields: { scope: "local", key: "core.hooksPath", value: "missing-hooks", allowMissingPath: true },
          });

          for (const local of ["tag_verify", "compare_files_page", "ignore_file_read", "git_config_set"]) {
            expect(invoke.mock.calls.some(([command]) => command === local)).toBe(false);
          }
        } finally {
          await api.closeRepository().catch(() => undefined);
          invoke.mockReset();
          invoke.mockImplementation(async () => ({ ok: true }));
        }
      }],
      ["远端恢复放弃备份以 backupId 发送清单 ID，不占用协议帧保留字段 id", async () => {
        const target = {
          targetId: "host-discard", targetRevision: "c".repeat(64), name: "构建主机 D", host: "discard-alias",
          effectiveHost: "builder-d.example", user: "dev", port: 22, authMethod: "key", defaultPath: "/srv/discard",
        };
        const key = remoteRepositoryKey(target.targetId, "/srv/discard");
        const snapshot = { repo: "repo-d", root: "/srv/discard", host: "build-d", head: "d".repeat(40), branch: "main", generation: "g1", files: [] };
        const calls: Array<Record<string, unknown>> = [];
        invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
          switch (command) {
            case "remote_worktree_targets":
              return [target];
            case "remote_worktree_open":
              return { kind: "open", sessionId: "session-d", hostName: target.name, pendingWrite: null, snapshot };
            case "remote_worktree_call":
              calls.push(args?.request as Record<string, unknown>);
              throw { code: "invalid_request", message: "缺少字段 backupId。" };
            default:
              return null;
          }
        });
        try {
          const repository = await api.openRepository(key, 1);
          await expect(api.discardBackupRestore(key, "1700000000-1", ["a.txt"], ["a.txt"], repository.generation, 2))
            .rejects.toMatchObject({ code: "invalid_request" });
          const request = calls.at(-1) as { op: string; fields: Record<string, unknown> };
          expect(request).toMatchObject({
            op: "discardBackupRestore",
            fields: { backupId: "1700000000-1", paths: ["a.txt"], overwrite: ["a.txt"] },
          });
          expect(request.fields).not.toHaveProperty("id");
          expect(invoke.mock.calls.some(([command]) => command === "discard_backup_restore")).toBe(false);
        } finally {
          await api.closeRepository().catch(() => undefined);
          invoke.mockReset();
          invoke.mockImplementation(async () => ({ ok: true }));
        }
      }],
    ]);
  }, 4 * STEP_TIMEOUT);
});
describe("cliora 审查接线", () => {
  beforeEach(() => {
    invoke.mockClear();
    resetClioraReview();
    beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
  });

  afterEach(() => resetClioraReview());

  it("Cliora 只记录真实写入，迟到结果归原来源", async () => {
    await runSteps([
      ["同工作树切换到另一来源后，迟到的提交不能记入新来源", async () => {
        let complete!: (value: unknown) => void;
        invoke.mockImplementationOnce(async () => new Promise((resolve) => { complete = resolve; }));
        const pending = api.commitChanges("/repo", "message", 1, 2);
        // api.ts imports Tauri lazily; wait until the actual native write has entered the mock.
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("commit_changes", { path: "/repo", message: "message", generation: 1, requestId: 2, reviewId: REVIEW }));
        beginClioraReview({ reviewId: "other-review", sessionId: "other-session", worktreePath: "/repo", baseline: null });
        complete({ oid: OID });
        await pending;
        expect(clioraReview.result).toBeNull();
        invoke.mockResolvedValueOnce({ oid: "c".repeat(40) });
        await api.commitChanges("/repo", "B message", 1, 3);
        expect(clioraReview.source?.reviewId).toBe("other-review");
        expect(clioraReview.result?.headOid).toBe("c".repeat(40));
        selectClioraSource(REVIEW);
        expect(clioraReview.result?.headOid).toBe(OID);
      }],
      ["成功拣选的提交保留给开始时的 A 来源，迟到完成不污染 B", async () => {
        let complete!: (value: unknown) => void;
        invoke.mockImplementationOnce(async () => new Promise(resolve => { complete = resolve; }));
        const pending = api.cherryPickCommits("/repo", ["a".repeat(40)], 4, 101);
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("cherry_pick_commits", expect.objectContaining({ path: "/repo", requestId: 101 })));
        beginClioraReview({ reviewId: "B", sessionId: "session-B", worktreePath: "/other", baseline: null });
        complete({ generation: 5, created: 1, headOid: OID, conflicted: false, skipped: [], note: "done", snapshot: { branch: { headOid: OID } } });
        await pending;
        expect(clioraReview.source?.reviewId).toBe("B"); expect(clioraReview.result).toBeNull();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });
        expect(invoke).toHaveBeenCalledWith("cherry_pick_commits", { path: "/repo", oids: ["a".repeat(40)], generation: 4, requestId: 101, reviewId: REVIEW });
      }],
      ["拣选全部跳过、纯冲突或失败均不制造提交结果", async () => {
        for (const outcome of [{ created: 0, headOid: null, conflicted: false, skipped: [OID] }, { created: 0, headOid: null, conflicted: true, skipped: [] }]) {
          invoke.mockResolvedValueOnce({ ...outcome, generation: 5, note: "unchanged", snapshot: { branch: { headOid: OID } } });
          await api.cherryPickCommits("/repo", [OID], 4, 102);
          expect(clioraReview.result).toBeNull();
        }
        invoke.mockRejectedValueOnce({ code: "cherry_pick_failed", message: "failed" });
        await expect(api.cherryPickCommits("/repo", [OID], 4, 103)).rejects.toMatchObject({ code: "cherry_pick_failed" });
        expect(clioraReview.result).toBeNull();
      }],
      ["拣选部分提交后冲突保留真实提交，全跳过和失败不抹去已有结果", async () => {
        invoke.mockResolvedValueOnce({ created: 1, headOid: OID, conflicted: true, skipped: [], generation: 5, snapshot: {} });
        await api.cherryPickCommits("/repo", ["a".repeat(40), "c".repeat(40)], 4, 105);
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });
        invoke.mockResolvedValueOnce({ created: 0, headOid: null, conflicted: false, skipped: [OID], generation: 5, snapshot: {} });
        await api.cherryPickCommits("/repo", [OID], 5, 106);
        expect(clioraReview.result?.headOid).toBe(OID);
        invoke.mockRejectedValueOnce({ code: "cherry_pick_failed", message: "failed" });
        await expect(api.cherryPickCommits("/repo", [OID], 5, 107)).rejects.toMatchObject({ code: "cherry_pick_failed" });
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });
      }],
      ["继续拣选完成的实际提交声明为 committed", async () => {
        invoke.mockResolvedValueOnce({ oid: OID, generation: 5, operation: "cherry-pick", summary: "continued", files: [], snapshot: {} });
        await api.completeMerge("/repo", "", 4, 104, "merge");
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });
      }],
      ["提交成功记录结果，失败和推送失败阶段都不声称成功", async () => {
        invoke.mockResolvedValueOnce({ oid: OID, generation: 5, branch: "main", summary: "s", files: [], pushed: false, snapshot: {} });
        await api.commitChanges("/repo", "note", 4, 1);
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });

        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockRejectedValueOnce({ code: "commit_failed", message: "提交失败。" });
        await expect(api.commitChanges("/repo", "note", 4, 2)).rejects.toMatchObject({ code: "commit_failed" });
        expect(clioraReview.result).toBeNull();

        // 推送失败：提交阶段已成功，仍然记录提交，但不额外声明推送。
        invoke.mockResolvedValueOnce({
          committed: true,
          pushed: false,
          retryPush: true,
          oid: OID,
          branch: "main",
          summary: "s",
          pushError: "网络中断",
          generation: 5,
          snapshot: {},
        });
        await api.commitAndPush("/repo", "note", 4, 3);
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });

        // 没提交成功的报告不记录。
        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockResolvedValueOnce({
          committed: false,
          pushed: false,
          retryPush: false,
          oid: "",
          branch: "main",
          summary: "s",
          pushError: "凭据无效",
          generation: 5,
          snapshot: {},
        });
        await api.commitAndPush("/repo", "note", 4, 4);
        expect(clioraReview.result).toBeNull();
      }],
      ["只有实际创建提交的还原记录 committed；预览、未创建和失败不记录", async () => {
        const preview = {
          generation: 5,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: OID,
          targets: [],
          created: 0,
          conflicted: false,
          note: "预览",
          snapshot: {},
        };

        // 预览（confirm=false）没有创建提交。
        invoke.mockResolvedValueOnce(preview);
        await api.revertCommits("/repo", ["a".repeat(40)], OID, false, 4, 1);
        expect(clioraReview.result).toBeNull();

        // 确认后真正创建了逆向提交。
        invoke.mockResolvedValueOnce({ ...preview, wrote: true, created: 2, note: "已创建 2 个逆向提交。" });
        await api.revertCommits("/repo", ["a".repeat(40)], OID, true, 4, 2);
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });

        // 冲突且还没有创建任何提交：不是 committed。
        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockResolvedValueOnce({
          ...preview,
          code: "revert_conflict",
          wrote: true,
          created: 0,
          conflicted: true,
          note: "还没有创建还原提交。",
        });
        await api.revertCommits("/repo", ["a".repeat(40)], OID, true, 4, 3);
        expect(clioraReview.result).toBeNull();

        // 冲突前已经创建了提交：仍是真实的本地提交结果。
        invoke.mockResolvedValueOnce({
          ...preview,
          code: "revert_conflict",
          wrote: true,
          created: 1,
          conflicted: true,
          headOid: "c".repeat(40),
        });
        await api.revertCommits("/repo", ["a".repeat(40)], OID, true, 4, 4);
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: "c".repeat(40) });

        // 失败不记录，也不保留上一次的成功结果。
        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockRejectedValueOnce({ code: "revert_failed", message: "没有完成。" });
        await expect(api.revertCommits("/repo", ["a".repeat(40)], OID, true, 4, 5)).rejects.toMatchObject({
          code: "revert_failed",
        });
        expect(clioraReview.result).toBeNull();
      }],
      ["只有实际写入的修订记录 committed；预览、未写入和失败不记录", async () => {
        const token = "f".repeat(64);
        const preview = {
          generation: 5,
          code: "ok",
          eligible: true,
          wrote: false,
          headOid: OID,
          parentOid: "c".repeat(40),
          summary: "原说明",
          message: "原说明\n\n正文",
          files: [],
          stagedPaths: [],
          stagedToken: token,
          note: "预览",
          snapshot: {},
        };

        // 预览（confirm=false）不会写入新 HEAD。
        invoke.mockResolvedValueOnce(preview);
        await api.amendCommit("/repo", OID, null, false, null, false, 4, 1);
        expect(clioraReview.result).toBeNull();

        // 确认成功、HEAD 已换成新提交才记录 committed。
        const amended = "d".repeat(40);
        invoke.mockResolvedValueOnce({ ...preview, wrote: true, headOid: amended, summary: "新说明" });
        await api.amendCommit("/repo", OID, "新说明", false, token, true, 4, 2);
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: amended });

        // 没有写入的确认结果不记录。
        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockResolvedValueOnce({ ...preview, wrote: false, note: "没有变化。" });
        await api.amendCommit("/repo", OID, "原说明", false, token, true, 4, 3);
        expect(clioraReview.result).toBeNull();

        // 失败不记录，也不保留上一次的成功结果。
        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockRejectedValueOnce({ code: "hook_rejected", message: "提交钩子拒绝。" });
        await expect(api.amendCommit("/repo", OID, "新说明", false, token, true, 4, 4)).rejects.toMatchObject({
          code: "hook_rejected",
        });
        expect(clioraReview.result).toBeNull();
      }],
      ["还原继续完成记录 committed，merge 既有 merged 回送不变", async () => {
        invoke.mockResolvedValueOnce({ oid: OID, generation: 6, operation: "revert", summary: "已继续还原。没有推送。", files: [], snapshot: {} });
        await api.completeMerge("/repo", "", 5, 6, "revert");
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });

        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockResolvedValueOnce({ oid: OID, generation: 6, operation: "merge", summary: "合并完成。", files: [], snapshot: {} });
        await api.completeMerge("/repo", "合并", 5, 7, "merge");
        expect(clioraReview.result).toMatchObject({ outcome: "merged", headOid: OID });

        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockResolvedValueOnce({ oid: OID, generation: 6, operation: "cherry-pick", summary: "继续拣选。", files: [], snapshot: {} });
        await api.completeMerge("/repo", "", 5, 8, "cherry-pick");
        expect(clioraReview.result).toMatchObject({ outcome: "committed", headOid: OID });
      }],
      ["只有快进、变基或合并提交完成才记录合入", async () => {
        const session = (extra: Record<string, unknown> = {}) => ({
          generation: 5,
          operation: "merge",
          canContinue: false,
          canAbort: true,
          source: "feature",
          target: "main",
          headOid: OID,
          conflicts: [],
          unresolved: 0,
          note: "",
          snapshot: {},
          ...extra,
        });

        invoke.mockResolvedValueOnce(session({ operation: "none", fastForwarded: true, canAbort: false }));
        await api.startMerge("/repo", "feature", null, "ff-only", 4, 1);
        expect(clioraReview.result).toMatchObject({ outcome: "merged", headOid: OID });

        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockResolvedValueOnce(session({ rebased: true }));
        await api.startMerge("/repo", "feature", null, "rebase", 4, 2);
        expect(clioraReview.result).toMatchObject({ outcome: "merged", headOid: OID });

        // 停在冲突里不是合入完成。
        resetClioraReview();
        beginClioraReview({ reviewId: REVIEW, sessionId: SESSION, worktreePath: "/repo", baseline: null });
        invoke.mockResolvedValueOnce(session({ unresolved: 2 }));
        await api.startMerge("/repo", "feature", null, "merge", 4, 3);
        expect(clioraReview.result).toBeNull();

        invoke.mockResolvedValueOnce({ oid: OID, generation: 6, operation: "merge", summary: "合并", files: [], snapshot: {} });
        await api.completeMerge("/repo", "合并", 5, 4);
        expect(clioraReview.result).toMatchObject({ outcome: "merged", headOid: OID });
      }],
      ["没有 cliora 来源时独立仓库不记录任何结果", async () => {
        resetClioraReview();
        invoke.mockResolvedValue({ oid: OID, generation: 5, branch: "main", summary: "s", files: [], pushed: false, snapshot: {} });
        await api.commitChanges("/repo", "note", 4, 1);
        expect(clioraReview.result).toBeNull();
        expect(clioraReview.source).toBeNull();
      }],
    ]);
  }, 11 * STEP_TIMEOUT);
});
