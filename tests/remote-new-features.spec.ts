import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
);

const port = vi.hoisted(() => ({
  targets: vi.fn(),
  open: vi.fn(),
  cancelOpen: vi.fn(),
  reconnect: vi.fn(),
  cancelReconnect: vi.fn(),
  close: vi.fn(),
  status: vi.fn(),
  diff: vi.fn(),
  write: vi.fn(),
  recover: vi.fn(),
  call: vi.fn(),
  events: vi.fn(),
  cancelReads: vi.fn(),
}));

const review = vi.hoisted(() => ({
  begin: vi.fn(),
  accept: vi.fn(),
  end: vi.fn(),
  returnReview: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));
vi.mock("../src/lib/remote-worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/remote-worktree")>();
  return { ...actual, remoteWorktreePort: port, remoteReviewPort: review };
});

import {
  api,
  remoteHasCapability,
  remoteHasFeature,
  remoteRepositoryState,
  resetBackgroundFetchRounds,
} from "../src/lib/api";
import {
  REMOTE_AGENT_FEATURES,
  REMOTE_READ_OPS,
  REMOTE_WRITE_OPS,
  remoteRepositoryKey,
} from "../src/lib/remote-worktree";
import {
  DEFAULT_CONTEXT_LINES,
  DIFF_CONTEXT_CHOICES,
  clearDiffFilterRules,
  diffPrefs,
  hasCustomDiffFilters,
  parseStoredDiffPrefs,
  resetDiffPrefs,
  setContextLines,
} from "../src/lib/diff-prefs.svelte";
import {
  COMMANDS,
  commandAvailable,
  commandById,
  commandReason,
  paletteItems,
  type CommandState,
} from "../src/lib/commands";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  LATE_DEFAULT_COMMAND_IDS,
  effectiveBinding,
  loadShortcutOverrides,
  resetAllShortcutBindings,
} from "../src/lib/shortcut-bindings.svelte";
import type { AutolinkRule, DiffLineSelection } from "../src/lib/types";

const hostA = {
  targetId: "host-a",
  targetRevision: "a".repeat(64),
  name: "构建主机 A",
  host: "build-alias",
  effectiveHost: "builder-a.example",
  user: "dev",
  port: 22,
  authMethod: "key",
  defaultPath: "/srv/repo",
};

const keyA = remoteRepositoryKey(hostA.targetId, "/srv/repo");
const oidA = "a".repeat(40);
const oidB = "b".repeat(40);
const snapHash = "c".repeat(64);

function snapshot(extra: Record<string, unknown> = {}) {
  return {
    repo: "repo-a",
    root: "/srv/repo",
    host: "build-a",
    head: oidA,
    branch: "feature",
    generation: "g1",
    files: [{ path: "src/app.ts", xy: " M" }],
    ...extra,
  };
}

function encodeDiffPage(text: string, extra: Record<string, unknown> = {}) {
  const bytes = new TextEncoder().encode(text);
  return {
    data: btoa(String.fromCharCode(...bytes)),
    nextCursor: null,
    snapshot: snapHash,
    hunksStageable: true,
    stageableHunks: [0],
    ...extra,
  };
}

function baseCommandState(overrides: Partial<CommandState> = {}): CommandState {
  return {
    hasRepo: true,
    workspaceView: "history",
    taskModal: null,
    sidebarHidden: false,
    writeLocked: false,
    writing: false,
    reading: false,
    switchingBlocked: false,
    upstreamMissing: false,
    stagedCount: 0,
    stageTargets: [],
    unstageTargets: [],
    draft: "",
    theme: "dark",
    recentRepos: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetDiffPrefs();
  resetAllShortcutBindings();
  resetBackgroundFetchRounds();
  port.targets.mockResolvedValue([hostA]);
  port.close.mockResolvedValue(undefined);
  port.cancelReads.mockResolvedValue(undefined);
});

afterEach(async () => {
  await api.closeRemoteRepository(keyA).catch(() => undefined);
  resetDiffPrefs();
  resetAllShortcutBindings();
});

describe("远端能力与特性白名单与 Rust 协议对齐（R7）", () => {
  it("REMOTE_READ_OPS / REMOTE_WRITE_OPS / REMOTE_AGENT_FEATURES 与 Rust 声明逐项一致", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const bridgeSource = readFileSync(resolve(process.cwd(), "src-tauri/src/remote_worktree.rs"), "utf8");
    const serverSource = readFileSync(resolve(process.cwd(), "remote-agent/v2/src/server.rs"), "utf8");

    const declared = (source: string, name: string): string[] => {
      const marker = `const ${name}: &[&str] = &[`;
      const start = source.indexOf(marker);
      expect(start, `缺少 ${name}`).toBeGreaterThanOrEqual(0);
      const end = source.indexOf("];", start);
      const block = source.slice(start + marker.length, end);
      return [...block.matchAll(/"([A-Za-z0-9_]+)"/g)].map((match) => match[1]);
    };

    expect([...REMOTE_READ_OPS]).toEqual(declared(bridgeSource, "BRIDGE_READ_OPS"));
    expect([...REMOTE_WRITE_OPS]).toEqual(declared(bridgeSource, "BRIDGE_WRITE_OPS"));
    expect([...REMOTE_AGENT_FEATURES]).toEqual(declared(serverSource, "AGENT_FEATURES"));

    expect(REMOTE_READ_OPS).toContain("stashCount");
    expect(REMOTE_READ_OPS).toContain("stashRestoreFilePreview");
    expect(REMOTE_WRITE_OPS).toContain("stashRestoreFile");
    expect(REMOTE_AGENT_FEATURES).toContain("diff_options");
    expect(REMOTE_AGENT_FEATURES).toContain("stash_export_patch");
    expect(REMOTE_AGENT_FEATURES).toContain("history_multi_branches");
  });

  it("旧版远端缺失新能力与特性时清晰返回 false，新版与本地仓库返回 true", async () => {
    port.open.mockResolvedValueOnce({
      kind: "open",
      sessionId: "session-legacy",
      snapshot: snapshot(),
      pendingWrite: null,
      hostName: hostA.name,
      capabilities: ["open", "status", "diff", "stashState"],
      features: ["syncCredential"],
    });
    await api.openRepository(keyA, 1);

    expect(remoteHasCapability(keyA, "stashCount")).toBe(false);
    expect(remoteHasCapability(keyA, "stashRestoreFilePreview")).toBe(false);
    expect(remoteHasCapability(keyA, "stashRestoreFile")).toBe(false);
    expect(remoteHasFeature(keyA, "diff_options")).toBe(false);
    expect(remoteHasFeature(keyA, "stash_export_patch")).toBe(false);
    expect(remoteHasFeature(keyA, "history_multi_branches")).toBe(false);

    // 本地仓库恒为 true
    expect(remoteHasCapability("/local/repo", "stashCount")).toBe(true);
    expect(remoteHasCapability("/local/repo", "stashRestoreFile")).toBe(true);
    expect(remoteHasFeature("/local/repo", "diff_options")).toBe(true);
    expect(remoteHasFeature("/local/repo", "stash_export_patch")).toBe(true);
    expect(remoteHasFeature("/local/repo", "history_multi_branches")).toBe(true);

    // 切到新版远端会话
    await api.closeRemoteRepository(keyA);
    port.open.mockResolvedValueOnce({
      kind: "open",
      sessionId: "session-new",
      snapshot: snapshot(),
      pendingWrite: null,
      hostName: hostA.name,
      capabilities: ["open", "status", "diff", "stashCount", "stashRestoreFilePreview", "stashRestoreFile"],
      features: ["syncCredential", "diff_options", "stash_export_patch", "history_multi_branches"],
    });
    await api.openRepository(keyA, 2);

    expect(remoteHasCapability(keyA, "stashCount")).toBe(true);
    expect(remoteHasCapability(keyA, "stashRestoreFilePreview")).toBe(true);
    expect(remoteHasCapability(keyA, "stashRestoreFile")).toBe(true);
    expect(remoteHasFeature(keyA, "diff_options")).toBe(true);
    expect(remoteHasFeature(keyA, "stash_export_patch")).toBe(true);
    expect(remoteHasFeature(keyA, "history_multi_branches")).toBe(true);
  });
});

describe("本地与远端新 IPC 路由、参数透传与预写拒绝码（R2 / R4 / R5 / R6 / R7）", () => {
  it("本地 IPC 正确以 camelCase 透传新增命令与参数，且 setRepoAutolinks 放行 ssh:// 键", async () => {
    const rules: AutolinkRule[] = [
      { id: "gh", pattern: "#", urlTemplate: "https://github.com/org/repo/issues/{num}", enabled: true },
    ];
    invoke.mockResolvedValueOnce(undefined);
    await api.setDiffAlgorithm("histogram");
    expect(invoke).toHaveBeenLastCalledWith("set_diff_algorithm", { diffAlgorithm: "histogram" });

    invoke.mockResolvedValueOnce(rules);
    await expect(api.setRepoAutolinks("C:/repo/demo", rules)).resolves.toEqual(rules);
    expect(invoke).toHaveBeenLastCalledWith("set_repo_autolinks", { repoKey: "C:/repo/demo", rules });

    // 自动链接仅存本机 state.json，ssh:// 远端仓库键也必须直达 set_repo_autolinks 而非被远端拦截。
    invoke.mockResolvedValueOnce(rules);
    await expect(api.setRepoAutolinks(keyA, rules)).resolves.toEqual(rules);
    expect(invoke).toHaveBeenLastCalledWith("set_repo_autolinks", { repoKey: keyA, rules });

    invoke.mockResolvedValueOnce({ generation: 3, count: 2, records: [] });
    await api.stashCount("/local/repo", 3, 10);
    expect(invoke).toHaveBeenLastCalledWith("stash_count", { path: "/local/repo", generation: 3, requestId: 10 });

    invoke.mockResolvedValueOnce({ generation: 3, stashOid: oidA, path: "a.ts", untracked: true, action: "write" });
    await api.stashRestoreFilePreview("/local/repo", oidA, "a.ts", true, 3, 11);
    expect(invoke).toHaveBeenLastCalledWith("stash_restore_file_preview", {
      path: "/local/repo",
      oid: oidA,
      relative: "a.ts",
      untracked: true,
      generation: 3,
      requestId: 11,
    });

    invoke.mockResolvedValueOnce({ generation: 4, stashOid: oidA, path: "a.ts", untracked: false, action: "write" });
    await api.stashRestoreFile("/local/repo", oidA, "a.ts", false, 3, 12);
    expect(invoke).toHaveBeenLastCalledWith("stash_restore_file", {
      path: "/local/repo",
      oid: oidA,
      relative: "a.ts",
      untracked: false,
      generation: 3,
      requestId: 12,
    });

    // 6 个差异读取入口均透传 context/asText/diffAlgorithm（默认 myers 省略）
    await api.loadDiff("/local/repo", "a.ts", false, 3, 13, null, 0, 0, 6, true, "patience");
    expect(invoke).toHaveBeenLastCalledWith("load_diff", {
      path: "/local/repo",
      relative: "a.ts",
      original: null,
      staged: false,
      generation: 3,
      requestId: 13,
      offset: 0,
      limit: 0,
      context: 6,
      asText: true,
      diffAlgorithm: "patience",
    });

    await api.loadDiff("/local/repo", "a.ts", false, 3, 14, null, 0, 0, 3, false, "myers");
    expect(invoke.mock.lastCall?.[1]).not.toHaveProperty("diffAlgorithm");

    await api.loadTaskDiff("/local/repo", oidA, oidB, "a.ts", 3, 15, null, 0, 0, 15, false, "histogram");
    expect(invoke).toHaveBeenLastCalledWith(
      "load_task_diff",
      expect.objectContaining({ context: 15, diffAlgorithm: "histogram" }),
    );

    await api.commitFileDiff("/local/repo", oidA, null, "a.ts", 3, 16, 0, 0, 1, false, "minimal");
    expect(invoke).toHaveBeenLastCalledWith(
      "commit_file_diff",
      expect.objectContaining({ context: 1, diffAlgorithm: "minimal" }),
    );

    await api.compareFileDiff("/local/repo", oidA, oidB, "a.ts", 3, 17, 0, 0, 6, true, "histogram");
    expect(invoke).toHaveBeenLastCalledWith(
      "compare_file_diff",
      expect.objectContaining({ context: 6, asText: true, diffAlgorithm: "histogram" }),
    );

    await api.stashFileDiff("/local/repo", oidA, "a.ts", false, 3, 18, null, 0, 0, 6, true, "patience");
    expect(invoke).toHaveBeenLastCalledWith("stash_file_diff", {
      path: "/local/repo",
      oid: oidA,
      relative: "a.ts",
      original: null,
      untracked: false,
      generation: 3,
      requestId: 18,
      offset: 0,
      limit: 0,
      context: 6,
      asText: true,
      diffAlgorithm: "patience",
    });

    await api.commitWorktreeFileDiff("/local/repo", oidA, "a.ts", 3, 19, 0, 0, 6, false, "minimal");
    expect(invoke).toHaveBeenLastCalledWith(
      "commit_worktree_file_diff",
      expect.objectContaining({ context: 6, diffAlgorithm: "minimal" }),
    );

    // 4 个补丁写入入口均透传 context 与 diffAlgorithm
    const lineSel: DiffLineSelection[] = [{ hunkIndex: 0, kind: "add", oldNo: null, newNo: 2 }];
    await api.stageHunks("/local/repo", "a.ts", false, [0], snapHash, 3, 20, null, 6, "histogram");
    expect(invoke).toHaveBeenLastCalledWith(
      "stage_hunks",
      expect.objectContaining({ context: 6, diffAlgorithm: "histogram" }),
    );

    await api.stageLines("/local/repo", "a.ts", true, lineSel, snapHash, 3, 21, null, 1, "patience");
    expect(invoke).toHaveBeenLastCalledWith(
      "stage_lines",
      expect.objectContaining({ context: 1, diffAlgorithm: "patience" }),
    );

    await api.discardHunks("/local/repo", "a.ts", false, [0], snapHash, 3, 22, null, 15, "minimal");
    expect(invoke).toHaveBeenLastCalledWith(
      "discard_hunks",
      expect.objectContaining({ context: 15, diffAlgorithm: "minimal" }),
    );

    await api.discardLines("/local/repo", "a.ts", false, lineSel, snapHash, 3, 23, null, 6, "histogram");
    expect(invoke).toHaveBeenLastCalledWith(
      "discard_lines",
      expect.objectContaining({ context: 6, diffAlgorithm: "histogram" }),
    );

    // R4 exportPatch stash 来源 + R6 historyPage branches
    await api.exportPatch("/local/repo", { kind: "stash", oid: oidA }, null, 3, 24);
    expect(invoke).toHaveBeenLastCalledWith("export_patch", {
      path: "/local/repo",
      source: { kind: "stash", oid: oidA },
      generation: 3,
      requestId: 24,
    });

    await api.historyPage("/local/repo", "", 0, 3, 25, { branches: ["main", "origin/feature"] });
    expect(invoke).toHaveBeenLastCalledWith(
      "history_page",
      expect.objectContaining({ branches: ["main", "origin/feature"] }),
    );
  });

  it("远端路由完整转发新 op、新特性参数与按算法隔离的差异缓存，且不落回本机 Git", async () => {
    port.open.mockResolvedValueOnce({
      kind: "open",
      sessionId: "session-v2",
      snapshot: snapshot(),
      pendingWrite: null,
      hostName: hostA.name,
      capabilities: ["open", "status", "diff", "patch", "stashCount", "stashRestoreFilePreview", "stashRestoreFile"],
      features: ["diff_options", "stash_export_patch", "history_multi_branches"],
    });
    const repo = await api.openRepository(keyA, 1);
    let gen = repo.generation;

    // 1. 远端 loadDiff 按 diffAlgorithm 透传并隔离缓存（切换算法必须重读）
    const diffText = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n";
    port.diff
      .mockResolvedValueOnce(encodeDiffPage(diffText))
      .mockResolvedValueOnce(encodeDiffPage(diffText));

    await api.loadDiff(keyA, "src/app.ts", false, gen, 10, null, 0, 0, 6, false, "myers");
    await api.loadDiff(keyA, "src/app.ts", false, gen, 11, null, 0, 0, 6, false, "histogram");
    expect(port.diff).toHaveBeenCalledTimes(2);
    expect(port.diff.mock.calls[0][0]).not.toHaveProperty("diffAlgorithm");
    expect(port.diff.mock.calls[1][0]).toMatchObject({ context: 6, diffAlgorithm: "histogram" });

    // 2. 远端 commitFileDiff / compareFileDiff / stashFileDiff / commitWorktreeFileDiff 透传 diffAlgorithm/context/asText
    port.call
      .mockResolvedValueOnce({ repo: "repo-a", diff: { path: "src/app.ts" } })
      .mockResolvedValueOnce({ repo: "repo-a", compareFileDiff: { path: "src/app.ts" } })
      .mockResolvedValueOnce({ repo: "repo-a", diff: { path: "src/app.ts" } })
      .mockResolvedValueOnce({ repo: "repo-a", diff: { path: "src/app.ts" } });

    await api.commitFileDiff(keyA, oidA, null, "src/app.ts", gen, 12, 0, 0, 6, false, "patience");
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "commitDiff",
        fields: expect.objectContaining({ context: 6, diffAlgorithm: "patience" }),
      }),
    );

    await api.compareFileDiff(keyA, oidA, oidB, "src/app.ts", gen, 13, 0, 0, 1, true, "minimal");
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "compareFileDiff",
        fields: expect.objectContaining({ context: 1, asText: true, diffAlgorithm: "minimal" }),
      }),
    );

    await api.stashFileDiff(keyA, oidA, "src/app.ts", false, gen, 14, null, 0, 0, 15, true, "histogram");
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "stashFileDiff",
        fields: expect.objectContaining({ oid: oidA, path: "src/app.ts", untracked: false, context: 15, asText: true, diffAlgorithm: "histogram" }),
      }),
    );

    await api.commitWorktreeFileDiff(keyA, oidA, "src/app.ts", gen, 15, 0, 0, 6, false, "histogram");
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "commitWorktreeFileDiff",
        fields: expect.objectContaining({ commitOid: oidA, path: "src/app.ts", context: 6, diffAlgorithm: "histogram" }),
      }),
    );

    // 3. 远端 stashCount & stashRestoreFilePreview & stashRestoreFile
    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      stashCount: { generation: 99, count: 2, records: [{ oid: oidA, message: "wip", committedAt: 1 }] },
    });
    const counted = await api.stashCount(keyA, gen, 16);
    expect(counted).toMatchObject({ generation: gen, count: 2 });
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({ op: "stashCount", readId: 16 }));

    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      preview: {
        generation: 99,
        stashOid: oidA,
        path: "src/app.ts",
        untracked: false,
        action: "write",
        worktreeExists: true,
        worktreeDirty: true,
        stagedDirty: false,
        willOverwriteWorktree: true,
        note: "将覆盖工作区文件",
      },
    });
    const preview = await api.stashRestoreFilePreview(keyA, oidA, "src/app.ts", false, gen, 17);
    expect(preview).toMatchObject({ generation: gen, stashOid: oidA, willOverwriteWorktree: true });
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "stashRestoreFilePreview",
        readId: 17,
        fields: { oid: oidA, path: "src/app.ts", untracked: false },
      }),
    );

    const snap2 = snapshot({ generation: "g2" });
    port.call.mockResolvedValueOnce({
      state: "completed",
      operationId: "op-stash-restore",
      snapshot: snap2,
      restore: {
        generation: 99,
        stashOid: oidA,
        path: "src/app.ts",
        untracked: false,
        action: "write",
        note: "已恢复",
        snapshot: {},
      },
    });
    const restored = await api.stashRestoreFile(keyA, oidA, "src/app.ts", false, gen, 18);
    expect(restored.generation).toBeGreaterThan(gen);
    gen = restored.generation;
    expect(restored.snapshot.generation).toBe(gen);
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "stashRestoreFile",
        fields: { oid: oidA, path: "src/app.ts", untracked: false },
      }),
    );

    // 4. 远端 patch / discardHunks / discardLines 透传 context & diffAlgorithm
    const snap3 = snapshot({ generation: "g3" });
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "op-patch", snapshot: snap3 });
    const stagedSnap = await api.stageHunks(keyA, "src/app.ts", false, [0], snapHash, gen, 19, null, 6, "histogram");
    gen = stagedSnap.generation;
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "patch",
        fields: expect.objectContaining({ context: 6, diffAlgorithm: "histogram" }),
      }),
    );

    const snap4 = snapshot({ generation: "g4" });
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "op-disc", snapshot: snap4 });
    const discSnap = await api.discardLines(
      keyA,
      "src/app.ts",
      false,
      [{ hunkIndex: 0, kind: "add", oldNo: null, newNo: 2 }],
      snapHash,
      gen,
      20,
      null,
      15,
      "patience",
    );
    gen = discSnap.generation;
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "discardLines",
        fields: expect.objectContaining({ context: 15, diffAlgorithm: "patience" }),
      }),
    );

    // 5. 远端 exportPatch stash 来源 + historyPage 多分支
    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      patch: { generation: 99, patchText: "diff", byteLen: 4, fileCount: 2, untrackedCount: 1, note: "ok" },
    });
    const exported = await api.exportPatch(keyA, { kind: "stash", oid: oidA }, null, gen, 21);
    expect(exported).toMatchObject({ generation: gen, fileCount: 2, untrackedCount: 1 });
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "exportPatch", fields: { source: { kind: "stash", oid: oidA } } }),
    );

    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      page: { generation: 99, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok", commits: [], scope: "branches", branches: ["main", "origin/dev"], head: oidA },
    });
    await api.historyPage(keyA, "", 0, gen, 22, { branches: ["main", "origin/dev"] });
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "history",
        readId: 22,
        fields: expect.objectContaining({ branches: ["main", "origin/dev"] }),
      }),
    );

    expect(invoke).not.toHaveBeenCalled();
  });

  it("新增写前拒绝码清掉 pending，不卡死在 write_pending；非明确错误保留待确认", async () => {
    port.open.mockResolvedValueOnce({
      kind: "open",
      sessionId: "session-definitive",
      snapshot: snapshot(),
      pendingWrite: null,
      hostName: hostA.name,
      capabilities: ["open", "status", "patch", "discardHunks", "stashRestoreFile"],
      features: ["diff_options"],
    });
    const repo = await api.openRepository(keyA, 1);
    const gen = repo.generation;

    for (const code of [
      "full_file_patch_unsupported",
      "stash_missing",
      "file_missing",
      "invalid_oid",
      "not_text",
      "truncated_diff",
      "discard_staged_unsupported",
      "discard_untracked_unsupported",
      "remote_unsupported",
    ]) {
      port.call.mockRejectedValueOnce({ code, message: `拒绝：${code}` });
      await expect(api.stashRestoreFile(keyA, oidA, "src/app.ts", false, gen, 30)).rejects.toMatchObject({ code });
      expect(remoteRepositoryState(keyA)?.pending, code).toBe(false);
    }

    // 非预写拒绝错误（如写入中途未知失败）进入待确认态
    port.call.mockResolvedValueOnce({ state: "unknown", operationId: "op-unk", message: "连接中断" });
    await expect(api.stashRestoreFile(keyA, oidA, "src/app.ts", false, gen, 31)).rejects.toMatchObject({
      code: "write_pending",
    });
    expect(remoteRepositoryState(keyA)?.pending).toBe(true);
  });
});

describe("差异上下文偏好（diff-prefs.svelte.ts）", () => {
  it("支持 1/3/6/15 档位持久化、容错回退、自定义状态感知与恢复默认", () => {
    expect(DIFF_CONTEXT_CHOICES).toEqual([1, 3, 6, 15]);
    expect(DEFAULT_CONTEXT_LINES).toBe(3);
    expect(diffPrefs.contextLines).toBe(3);
    expect(hasCustomDiffFilters(diffPrefs)).toBe(false);

    setContextLines(6);
    expect(diffPrefs.contextLines).toBe(6);
    expect(hasCustomDiffFilters(diffPrefs)).toBe(true);
    expect(parseStoredDiffPrefs(localStorage.getItem("twiglane.diffPrefs")).contextLines).toBe(6);

    setContextLines(15);
    expect(parseStoredDiffPrefs(localStorage.getItem("twiglane.diffPrefs")).contextLines).toBe(15);

    setContextLines(1);
    expect(parseStoredDiffPrefs(localStorage.getItem("twiglane.diffPrefs")).contextLines).toBe(1);

    // 恢复默认一并重置 contextLines
    clearDiffFilterRules();
    expect(diffPrefs.contextLines).toBe(3);
    expect(hasCustomDiffFilters(diffPrefs)).toBe(false);

    // 非法存储值安全回退默认 3
    expect(parseStoredDiffPrefs('{"version":2,"contextLines":99}').contextLines).toBe(3);
    expect(parseStoredDiffPrefs('{"version":2,"contextLines":"6"}').contextLines).toBe(3);
    expect(parseStoredDiffPrefs('{"version":2,"contextLines":0}').contextLines).toBe(3);
  });
});

describe("定位 HEAD 命令与延迟默认快捷键注册（R6）", () => {
  it("注册 history.jumpHead 到命令表、默认快捷键 Alt+H 与 LATE_DEFAULT_COMMAND_IDS", () => {
    const cmd = commandById("history.jumpHead");
    expect(cmd).toBeDefined();
    expect(cmd?.title).toBe("定位到 HEAD");
    expect(DEFAULT_SHORTCUT_BINDINGS["history.jumpHead"]).toBe("Alt+H");
    expect(LATE_DEFAULT_COMMAND_IDS.has("history.jumpHead")).toBe(true);
    expect(COMMANDS.some((item) => item.id === "history.jumpHead")).toBe(true);

    // 无仓库不可用
    expect(commandAvailable(cmd!, baseCommandState({ hasRepo: false }))).toBe(false);
    expect(commandReason(cmd!, baseCommandState({ hasRepo: false }))).toBe("先打开一个仓库");

    // 空仓库 / unborn HEAD 置灰并说明原因
    expect(commandAvailable(cmd!, baseCommandState({ unbornHead: true }))).toBe(false);
    expect(commandReason(cmd!, baseCommandState({ unbornHead: true }))).toBe("当前仓库还没有提交");

    // 正常仓库可用且可在命令面板检索
    expect(commandAvailable(cmd!, baseCommandState({ unbornHead: false }))).toBe(true);
    const paletteItem = paletteItems(baseCommandState()).find((item) => item.id === "history.jumpHead");
    expect(paletteItem).toMatchObject({ id: "history.jumpHead", title: "定位到 HEAD", enabled: true });
    expect(paletteItem?.keywords).toContain("head");

    // 老用户若已占用 Alt+H，用户绑定胜出，history.jumpHead 让位为清除
    expect(loadShortcutOverrides({ "view.refresh": "Alt+H" })).toEqual({
      "view.refresh": "Alt+H",
      "history.jumpHead": null,
    });
    expect(effectiveBinding("view.refresh")).toBe("Alt+H");
    expect(effectiveBinding("history.jumpHead")).toBeNull();
  });
});
