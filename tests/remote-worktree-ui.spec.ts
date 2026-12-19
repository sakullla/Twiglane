// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * 主窗口验收（T6）：远端仓库在主窗口和本机仓库共用同一套 DTO 与同一批 API 方法。
 * 这里顶替的是两处边界——Tauri 命令（本机）与远端端口（SSH）——然后断言：
 * 打开/刷新/分页差异/暂存/提交都返回同一套 DTO；仓库键隔离两台主机的同名路径；
 * 迟到的响应、断线只读与待确认写入都不会回退到本机 Git。
 */

const invoke = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
);

const port = vi.hoisted(() => ({
  targets: vi.fn(),
  open: vi.fn(),
  cancelOpen: vi.fn(),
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
const tauriListeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, callback: (event: { payload: unknown }) => void) => {
    tauriListeners.set(name, callback);
    return () => {
      if (tauriListeners.get(name) === callback) tauriListeners.delete(name);
    };
  }),
}));
vi.mock("../src/lib/remote-worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/remote-worktree")>();
  return { ...actual, remoteWorktreePort: port, remoteReviewPort: review };
});

import { api, listenEvent, openRemoteRepository, remoteHasCapability, remoteHasFeature, remoteRepositoryState, resetBackgroundFetchRounds } from "../src/lib/api";
import {
  REMOTE_READ_OPS,
  REMOTE_TERMINAL_OPS,
  REMOTE_WRITE_OPS,
  type RemoteEventBatch,
  normalizeRemotePath,
  parseRemotePatch,
  parseRemoteRepositoryKey,
  remoteRepositoryKey,
  repositoryEndpoint,
} from "../src/lib/remote-worktree";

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
const hostB = { ...hostA, targetId: "host-b", targetRevision: "b".repeat(64), name: "构建主机 B" };

const keyA = remoteRepositoryKey(hostA.targetId, "/srv/repo");
const keyB = remoteRepositoryKey(hostB.targetId, "/srv/repo");

function snapshot(extra: Record<string, unknown> = {}) {
  return {
    repo: "repo-a",
    root: "/srv/repo",
    host: "build-a",
    head: "a".repeat(40),
    branch: "feature",
    generation: "g1",
    files: [
      { path: "small.txt", xy: " M" },
      { path: "staged.txt", xy: "M " },
      { path: "new.txt", xy: "??" },
    ],
    ...extra,
  };
}

function opened(sessionId = "session-a", snap: unknown = snapshot(), pendingWrite: unknown = null) {
  return { kind: "open", sessionId, snapshot: snap, pendingWrite };
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function page(text: string | Uint8Array, nextCursor: string | null = null) {
  const bytes = typeof text === "string" ? bytesOf(text) : text;
  return { data: btoa(String.fromCharCode(...bytes)), nextCursor };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function openHost(target = hostA, key = keyA, sessionId = "session-a", snap: unknown = snapshot()) {
  port.open.mockResolvedValueOnce({ ...opened(sessionId, snap), hostName: target.name });
  return api.openRepository(key, 1);
}

it("uses the old provisioning request on reconnect and sends replacement only when explicit", async () => {
  const id = "90246be1-b60b-4a6b-8069-bab76060e3f1";
  const pending = { kind: "provision_pending", operationId: id, message: "上次操作待核对" };
  const location = { kind: "ssh" as const, hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/new" };
  port.open.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending)
    .mockResolvedValueOnce({ kind: "install_required", version: "0.3.40", size: 1, confirmationId: "offer" });
  const provision = { kind: "create" as const };
  expect(await api.openRemoteRepository(location, { provision })).toEqual(pending);
  expect(await api.openRemoteRepository(location, { provision })).toEqual(pending);
  for (const [request] of port.open.mock.calls) expect(request).not.toHaveProperty("replacePendingProvision");
  expect(await api.openRemoteRepository(location, { provision, replacePendingProvision: id })).toMatchObject({ kind: "install_required" });
  expect(port.open.mock.lastCall?.[0]).toMatchObject({ path: location.path, provision, replacePendingProvision: id });
});

it.each([undefined, "https://git.example:8443/tools/gitlab"])("keeps PR credentials on the desktop for SSH (explicit GitLab instance: %s)", async (gitlabInstanceUrl) => {
  const repository = await openHost();
  const generation = repository.generation;
  const expected = {
    provider: gitlabInstanceUrl ? "gitlab" : "gitea",
    host: "git.example",
    repository: "owner/project",
    repositoryWeb: `${gitlabInstanceUrl ?? "https://git.example"}/owner/project`,
    sourceBranch: "feature",
    ...(gitlabInstanceUrl && { gitlabInstance: { url: gitlabInstanceUrl, remoteFingerprint: "a".repeat(64) } }),
  };
  const ready = { ...expected, status: "ready", remote: "origin", choices: [], providerLabel: gitlabInstanceUrl ? "GitLab" : "Gitea", targetBranch: "main", defaultBranch: "main" };
  invoke.mockResolvedValueOnce(ready);
  const prepared = await api.prepareChangeRequest(keyA, null, generation, 1, gitlabInstanceUrl);
  expect(invoke).toHaveBeenLastCalledWith("remote_change_request", {
    request: { sessionId: "session-a", generation: "g1", action: "prepare", remote: null, ...(gitlabInstanceUrl && { gitlabInstanceUrl }) },
  });
  await api.setChangeRequestToken(keyA, "origin", "test-only-token", generation, 2, prepared);
  expect(invoke).toHaveBeenLastCalledWith("remote_change_request", {
    request: { sessionId: "session-a", generation: "g1", action: "token", remote: "origin", expected, credential: { operation: "set", token: "test-only-token" } },
  });
  await api.createChangeRequest(keyA, "origin", "main", "Deploy", "", generation, 3, prepared);
  expect(invoke).toHaveBeenLastCalledWith("remote_change_request", {
    request: { sessionId: "session-a", generation: "g1", action: "create", remote: "origin", expected, targetBranch: "main", title: "Deploy", body: "" },
  });
  expect(port.call).not.toHaveBeenCalled();
});

it("closes a late native open result without replacing the newer SSH worktree", async () => {
  const late = deferred<ReturnType<typeof opened>>();
  port.open.mockImplementationOnce(() => late.promise)
    .mockResolvedValueOnce(opened("session-b", snapshot({ repo: "repo-b" })));
  const first = openRemoteRepository({
    kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo",
  });
  const second = await openRemoteRepository({
    kind: "ssh", hostId: hostB.targetId, hostRevision: hostB.targetRevision, path: "/srv/repo",
  });
  expect(second).toMatchObject({ kind: "opened", key: keyB });
  late.resolve(opened("late-a"));
  await expect(first).rejects.toMatchObject({ code: "cancelled" });
  expect(port.close).toHaveBeenCalledWith("late-a");
  expect(remoteRepositoryState(keyA)).toBeNull();
  expect(remoteRepositoryState(keyB)).toMatchObject({ connected: true });
});

it.each(["recent", "project", "linked"])("forwards SSH progress and cancels the exact %s shortcut without replacing its anchor", async (route) => {
  await openHost();
  const path = "/srv/other";
  const key = remoteRepositoryKey(hostA.targetId, path);
  port.call.mockResolvedValueOnce({ repo: "repo-a", worktrees: { items: [{ path, missing: false }] } });
  port.cancelOpen.mockResolvedValue(undefined);
  const started = deferred<void>();
  const reply = deferred<ReturnType<typeof opened>>();
  const progress = { phase: "installing", sentBytes: 1, totalBytes: 10 };
  let lateProgress!: () => void;
  port.open.mockImplementationOnce((_request, notify) => {
    notify(progress);
    lateProgress = () => notify({ phase: "opening" });
    started.resolve();
    return reply.promise;
  });
  const controller = new AbortController();
  const feedback = { signal: controller.signal, onProgress: vi.fn(), onAdopting: vi.fn() };
  const opening = route === "recent" ? api.openRepository(key, 2, feedback)
    : route === "project" ? api.openRemoteProjectRepository(key, "project-host", feedback)
    : api.openLinkedWorktree(keyA, path, feedback);
  await started.promise;
  const request = port.open.mock.lastCall![0];
  expect(request).toMatchObject({ path, targetId: hostA.targetId, targetRevision: hostA.targetRevision, allowInstall: false });
  if (route === "project") expect(request.projectHostId).toBe("project-host");
  expect(feedback.onProgress).toHaveBeenCalledExactlyOnceWith(progress);
  controller.abort();
  lateProgress();
  expect(port.cancelOpen).toHaveBeenCalledExactlyOnceWith(request.requestId);
  expect(feedback.onProgress).toHaveBeenCalledTimes(1);
  reply.resolve(opened("late-session", snapshot({ repo: "late", root: path })));
  await expect(opening).rejects.toMatchObject({ code: "cancelled" });
  expect(port.close).toHaveBeenCalledWith("late-session");
  expect(feedback.onAdopting).not.toHaveBeenCalled();
  expect(remoteRepositoryState(keyA)).toMatchObject({ connected: true, connectionId: "session-a" });
});

it("cancelling during SSH host lookup keeps a newer shortcut selected", async () => {
  const preflight = deferred<typeof hostA[]>();
  const controller = new AbortController();
  port.targets.mockReturnValueOnce(preflight.promise);
  const first = api.openRepository(keyA, 1, { signal: controller.signal });
  controller.abort();
  await openHost(hostB, keyB, "selected", snapshot({ repo: "repo-b" }));
  preflight.resolve([hostA, hostB]);
  await expect(first).rejects.toMatchObject({ code: "cancelled" });
  expect(port.open).toHaveBeenCalledTimes(1);
  expect(remoteRepositoryState(keyB)).toMatchObject({ connected: true, connectionId: "selected" });
});

it("keeps an SSH clone receipt when connection cancellation races with provisioning", async () => {
  const controller = new AbortController();
  port.cancelOpen.mockResolvedValueOnce(undefined);
  const operationId = "90246be1-b60b-4a6b-8069-bab76060e3f1";
  const reply = { kind: "provision_pending" as const, operationId, message: "结果待核对" };
  const task = vi.fn();
  port.open.mockImplementationOnce(async () => {
    controller.abort();
    return reply;
  });
  const location = { kind: "ssh" as const, hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv" };
  const provision = { kind: "clone" as const, url: "https://git.example/r.git", name: "r" };
  await expect(openRemoteRepository(location, {
    signal: controller.signal, provision, onCloneTask: task,
  })).resolves.toEqual(reply);
  expect(task).toHaveBeenCalledWith("remote:" + port.open.mock.calls[0][0].requestId);
  port.open.mockResolvedValueOnce(reply);
  await expect(openRemoteRepository(location, {
    provision, checkPendingProvision: operationId, keepBackground: () => true,
  })).resolves.toEqual(reply);
  expect(port.open.mock.lastCall?.[0]).toMatchObject({ checkPendingProvision: operationId });
  expect(port.open.mock.lastCall?.[0]).not.toHaveProperty("replacePendingProvision");
});

it.each([
  { code: "clone_open", message: "克隆已完成，请直接打开 /srv/r。" },
  { code: "cancelled", message: "已取消克隆，请检查残留目录 /srv/r。" },
])("preserves SSH clone $code details when cancellation races with a reply", async (failure) => {
  const controller = new AbortController();
  port.cancelOpen.mockResolvedValueOnce(undefined);
  port.open.mockImplementationOnce(async () => {
    controller.abort();
    throw failure;
  });
  await expect(openRemoteRepository({
    kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv",
  }, {
    signal: controller.signal,
    provision: { kind: "clone", url: "https://git.example/r.git", name: "r" },
  })).rejects.toMatchObject(failure);
});

it("finishes an SSH clone in the background without replacing a newer worktree", async () => {
  await openHost();
  const clone = deferred<ReturnType<typeof opened>>();
  let continueInBackground = false;
  port.open.mockImplementationOnce(() => clone.promise)
    .mockResolvedValueOnce(opened("session-b", snapshot({ repo: "repo-b" })));
  const pending = openRemoteRepository({
    kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv",
  }, {
    provision: { kind: "clone", url: "https://git.example/project.git", name: "project" },
    keepBackground: () => continueInBackground,
  });
  continueInBackground = true;
  expect(remoteRepositoryState(keyA)).toMatchObject({ connected: true });
  await openHost(hostB, keyB, "session-b", snapshot({ repo: "repo-b" }));
  port.close.mockClear();

  clone.resolve(opened("cloned", snapshot({ root: "/srv/project" })));
  const clonedKey = remoteRepositoryKey(hostA.targetId, "/srv/project");
  await expect(pending).resolves.toMatchObject({ kind: "background", key: clonedKey, path: "/srv/project" });
  expect(port.close).toHaveBeenCalledExactlyOnceWith("cloned");
  expect(remoteRepositoryState(clonedKey)).toBeNull();
  expect(remoteRepositoryState(keyB)).toMatchObject({ connected: true });
});

it("keeps the current SSH worktree if a new review cannot be accepted", async () => {
  await openHost();
  port.open.mockResolvedValueOnce(opened("session-b", snapshot({ repo: "repo-b" })));
  review.accept.mockRejectedValueOnce({ code: "target_changed", message: "invalid review" });
  await expect(openRemoteRepository({
    kind: "ssh", hostId: hostB.targetId, hostRevision: hostB.targetRevision, path: "/srv/repo",
  }, { reviewId: "review-b" })).rejects.toMatchObject({ code: "target_changed" });
  expect(port.close).toHaveBeenCalledWith("session-b");
  expect(port.close).not.toHaveBeenCalledWith("session-a");
  expect(remoteRepositoryState(keyA)).toMatchObject({ connected: true });
});

it("loads a Cliora task range, exact-HEAD diff and review token over its SSH session", async () => {
  const baseline = "b".repeat(40);
  const head = "a".repeat(40);
  const session = await openRemoteRepository({
    kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo",
  }, { reviewId: "review-a", baseline });
  if (session.kind !== "opened") throw new Error("fixture did not open");
  const generation = session.repository.generation;
  port.call.mockResolvedValueOnce({ review: { baselineOid: baseline } });
  await expect(api.taskReview(keyA, baseline, generation, 1)).rejects.toMatchObject({ code: "remote_protocol" });
  port.call.mockImplementation(async (request) => request.op === "taskReview"
    ? { review: {
      worktree: "/srv/repo", baselineOid: baseline, headOid: head, rangeVersion: "range",
      files: [], commits: [], branch: { name: "feature" },
    } }
    : { token: { baselineOid: baseline, path: "small.txt", token: "proof" } });
  port.diff.mockResolvedValue(page("diff --git a/small.txt b/small.txt\n--- a/small.txt\n+++ b/small.txt\n@@ -1 +1 @@\n-old\n+new\n"));
  await expect(api.taskReview(keyA, baseline, generation, 1)).resolves.toMatchObject({
    worktree: keyA, generation, baselineOid: baseline, headOid: head,
  });
  expect(port.call).toHaveBeenCalledWith(expect.objectContaining({
    op: "taskReview", fields: { baseline, includeCommits: false },
  }));
  await api.loadTaskDiff(keyA, baseline, head, "small.txt", generation, 2, null);
  expect(port.diff).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: "session-a", head, view: "task", path: "small.txt", originalKnown: true,
  }));
  await expect(api.taskReviewToken(keyA, baseline, head, "small.txt", generation, 3))
    .resolves.toMatchObject({ token: "proof", generation });
  expect(invoke).not.toHaveBeenCalledWith("task_review", expect.anything());
});

beforeEach(() => {
  invoke.mockClear();
  for (const fn of Object.values(port)) fn.mockReset();
  for (const fn of Object.values(review)) fn.mockReset();
  port.targets.mockResolvedValue([hostA, hostB]);
  port.open.mockResolvedValue(opened());
  port.close.mockResolvedValue(undefined);
  port.status.mockResolvedValue(snapshot());
  port.diff.mockResolvedValue(page(""));
  port.write.mockResolvedValue({ state: "unknown", operationId: "x", message: "未准备" });
  port.recover.mockResolvedValue({ state: "unknown", operationId: "x", message: "未准备" });
  review.accept.mockResolvedValue(undefined);
  review.end.mockResolvedValue(undefined);
  review.returnReview.mockResolvedValue(undefined);
});

afterEach(async () => {
  await api.closeRepository().catch(() => undefined);
});

describe("远端仓库在主窗口：同一套 DTO", () => {
  it("打开返回 OpenedRepository，键是主机 + 远端路径，状态翻成 StatusSnapshot", async () => {
    const repository = await openHost();
    expect(port.targets).toHaveBeenCalledTimes(1);

    expect(port.open).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: hostA.targetId,
        targetRevision: hostA.targetRevision,
        path: "/srv/repo",
        allowInstall: false,
      }),
      expect.any(Function),
    );
    expect(repository.summary).toMatchObject({
      name: "repo",
      path: "ssh://host-a/srv/repo",
      host: "构建主机 A",
      remotePath: "/srv/repo",
    });
    expect(repository.generation).toBeGreaterThan(0);
    const files = repository.snapshot.files;
    expect(files.find((file) => file.path === "small.txt")).toMatchObject({ staged: "none", unstaged: "modified" });
    expect(files.find((file) => file.path === "staged.txt")).toMatchObject({ staged: "modified", unstaged: "none" });
    expect(files.find((file) => file.path === "new.txt")).toMatchObject({ untracked: true });
    expect(repository.snapshot.branch).toMatchObject({ name: "feature", detached: false, headOid: "a".repeat(40) });
    // 远端仓库不经过任何本机 Git 命令。
    expect(invoke).not.toHaveBeenCalled();
  });

  it("Windows 盘符路径从打开到最近记录重开都保留中文、空格和保留字符", async () => {
    const raw = "  c:\\工作 区\\仓库 #50%\\  ";
    const canonical = "C:/工作 区/仓库 #50%";
    const path = normalizeRemotePath(raw);
    if (path === null) throw new Error("应当接受 Windows 绝对路径");
    expect(path).toBe(canonical);
    const snap = snapshot({ root: canonical });
    port.open.mockResolvedValueOnce(opened("session-windows", snap));

    const outcome = await openRemoteRepository({
      kind: "ssh",
      hostId: hostA.targetId,
      hostRevision: hostA.targetRevision,
      path,
    });
    if (outcome.kind !== "opened") throw new Error("应当打开远端工作树");
    const key = "ssh://host-a?path=" + encodeURIComponent(canonical);
    expect(outcome.repository.summary).toMatchObject({ name: "仓库 #50%", path: key, remotePath: canonical });
    expect(repositoryEndpoint(key, hostA.name)).toMatchObject({ kind: "ssh", displayPath: canonical, host: hostA.name });
    expect(port.open.mock.calls[0][0]).toMatchObject({ targetId: hostA.targetId, path: canonical });
    expect(invoke).not.toHaveBeenCalled();

    await api.closeRepository();
    expect(port.close).toHaveBeenCalledWith("session-windows");
    invoke.mockClear();
    port.open.mockResolvedValueOnce(opened("session-windows-reopened", snap));
    const reopened = await api.openRepository(key, 2);
    expect(reopened.summary).toMatchObject({ path: key, remotePath: canonical });
    expect(port.open.mock.calls[1][0]).toMatchObject({ targetId: hostA.targetId, path: canonical });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("Windows 盘符根目录可往返，既有 POSIX 仓库键保持独立", () => {
    expect(normalizeRemotePath("z:\\")).toBe("Z:/");
    expect(parseRemoteRepositoryKey(remoteRepositoryKey("host-a", "z:\\"))).toEqual({ hostId: "host-a", path: "Z:/" });
    expect(normalizeRemotePath("C:repo")).toBeNull();
    expect(normalizeRemotePath("C:")).toBeNull();
    expect(normalizeRemotePath("\\\\server\\share")).toBeNull();
    expect(normalizeRemotePath("C:/invalid\0")).toBeNull();
    expect(parseRemoteRepositoryKey("ssh://host-a?path=C%ZZ")).toBeNull();

    const posix = "ssh://host-a/C:/repo";
    expect(remoteRepositoryKey("host-a", "/C:/repo")).toBe(posix);
    expect(remoteRepositoryKey("host-a", "C:/repo")).not.toBe(posix);
    expect(parseRemoteRepositoryKey(posix)).toEqual({ hostId: "host-a", path: "/C:/repo" });
  });

  it("刷新只在远端状态令牌变化时推进数值代次，旧响应不会被当成新代次", async () => {
    const repository = await openHost();
    const first = repository.generation;

    const same = await api.refreshStatus(keyA, first, 2);
    expect(same.generation).toBe(first);

    port.status.mockResolvedValueOnce(snapshot({ generation: "g2", branch: "other" }));
    const next = await api.refreshStatus(keyA, first, 3);
    expect(next.generation).toBeGreaterThan(first);
    expect(next.branch.name).toBe("other");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("分页差异解析成 DiffResponse：块、行号与增删计数都在主窗口这一侧", async () => {
    const repository = await openHost();
    const patch = [
      "diff --git a/small.txt b/small.txt",
      "--- a/small.txt",
      "+++ b/small.txt",
      "@@ -1,3 +1,4 @@",
      " one",
      "-two",
      "+two!",
      "+three",
      " four",
      "",
    ].join("\n");
    port.diff.mockResolvedValueOnce(page(patch, null));

    const pageOne = await api.loadDiff(keyA, "small.txt", false, repository.generation, 4);
    expect(pageOne.additions).toBe(2);
    expect(pageOne.deletions).toBe(1);
    expect(pageOne.totalLines).toBe(9);
    expect(pageOne.hunks).toHaveLength(1);
    expect(pageOne.hunks[0]).toMatchObject({ index: 0, header: "@@ -1,3 +1,4 @@", startLine: 3 });
    expect(pageOne.lines[3]).toMatchObject({ kind: "hunk", hunkIndex: 0 });
    expect(pageOne.lines[4]).toMatchObject({ kind: "context", text: "one", oldNo: 1, newNo: 1 });
    expect(pageOne.lines[5]).toMatchObject({ kind: "del", text: "two", oldNo: 2 });
    expect(pageOne.lines[6]).toMatchObject({ kind: "add", text: "two!", newNo: 2 });

    // 续页只切已解析结果，不再向远端要一次，块的 startLine 按页偏移重算。
    const pageTwo = await api.loadDiff(keyA, "small.txt", false, repository.generation, 5, null, 6, 10);
    expect(port.diff).toHaveBeenCalledTimes(1);
    expect(pageTwo.offset).toBe(6);
    expect(pageTwo.lines[0]).toMatchObject({ kind: "add", text: "two!" });
    expect(pageTwo.hunks[0].startLine).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("跨页被切开的 UTF-8 字符在整文件读取时重新拼回", async () => {
    const repository = await openHost();
    const text = "@@ -0,0 +1,1 @@\n+首段内容\n";
    const bytes = bytesOf(text);
    port.diff
      .mockResolvedValueOnce(page(bytes.slice(0, 2), "page-2"))
      .mockResolvedValueOnce(page(bytes.slice(2), null));

    const diff = await api.loadDiff(keyA, "small.txt", false, repository.generation, 6);
    const added = diff.lines.filter((line) => line.kind === "add").map((line) => line.text).join("");
    expect(added).toBe("首段内容");
    expect(port.diff.mock.calls[1][0]).toMatchObject({ path: "small.txt", view: "unstaged", cursor: "page-2" });
  });
});

describe("远端仓库在主窗口：写入与仓库键隔离", () => {
  it("暂存与提交复用同一个 StatusSnapshot / CommitResult，且不落回本机 Git", async () => {
    const repository = await openHost();
    const staged = snapshot({ generation: "g2" });
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "op-1", snapshot: staged });

    const afterStage = await api.stageFiles(keyA, ["small.txt", "new.txt"], repository.generation, 7);
    expect(port.call).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-a", op: "stage", fields: { paths: ["small.txt", "new.txt"] }, generation: "g1",
    });
    expect(afterStage.generation).toBeGreaterThan(repository.generation);

    port.status.mockResolvedValue(staged);
    port.write.mockResolvedValueOnce({
      state: "completed",
      operationId: "op-2",
      snapshot: snapshot({ generation: "g3", files: [], head: "b".repeat(40) }),
    });
    const commit = await api.commitChanges(keyA, "远端提交\n\n正文不进入 summary", afterStage.generation, 8);
    expect(port.write.mock.calls[0][0]).toMatchObject({ op: "commit", message: "远端提交\n\n正文不进入 summary" });
    expect(commit).toMatchObject({ oid: "b".repeat(40), branch: "feature", pushed: false, summary: "远端提交" });
    expect(commit.snapshot.files).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("uses the Git snapshot for hunk and line writes, and sends batches as arrays", async () => {
    const repo = await openHost();
    const token = "f".repeat(64);
    port.diff.mockResolvedValueOnce({
      ...page("@@ -1 +1 @@\n-old\n+new\n"),
      snapshot: token, hunksStageable: true, stageableHunks: [0],
    });
    const diff = await api.loadDiff(keyA, "small.txt", false, repo.generation, 1);
    expect(diff.snapshot).toBe(token);
    expect(diff.hunks[0].stageable).toBe(true);
    const success = { state: "completed", operationId: "patch", snapshot: snapshot({ generation: "g2" }) };
    port.call.mockResolvedValue(success);
    const staged = await api.stageHunks(keyA, "small.txt", false, [0], diff.snapshot, repo.generation, 2, "before.txt");
    const lines = [{ hunkIndex: 0, kind: "add", oldNo: null, newNo: 1 }] as const;
    await api.stageLines(keyA, "small.txt", true, [...lines], diff.snapshot, staged.generation, 3);
    await api.unstageFiles(keyA, ["small.txt", "new.txt"], staged.generation, 4);
    expect(port.call.mock.calls.map(([request]) => [request.op, request.fields])).toEqual([
      ["patch", { path: "small.txt", staged: false, hunks: [0], original: "before.txt", snapshot: token }],
      ["patch", { path: "small.txt", staged: true, lines, original: null, snapshot: token }],
      ["unstage", { paths: ["small.txt", "new.txt"] }],
    ]);
    expect(port.write).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("retains the confirmed commit after a rejected push and only pushes after reconnect", async () => {
    const repo = await openHost();
    const head = "c".repeat(40);
    const committed = snapshot({ generation: "g2", head, files: [] });
    const continuation = { head, branch: "feature", commitOperationId: "commit1" };
    port.write.mockResolvedValueOnce({
      state: "completed", operationId: "commit1", snapshot: committed, pushContinuations: [continuation],
    });
    port.call.mockResolvedValueOnce({
      state: "failed", operationId: "push1", code: "push_failed", message: "upstream rejected the push",
    });
    port.status.mockResolvedValue(committed);
    const report = await api.commitAndPush(keyA, "new commit", repo.generation, 1);
    expect(report).toMatchObject({ committed: true, pushed: false, retryPush: true, oid: head });
    expect(port.write).toHaveBeenCalledWith(expect.objectContaining({ op: "commit", pushAfter: true }));

    port.open.mockResolvedValueOnce({ ...opened("session-reopened", committed), pushContinuations: [continuation] });
    const reopened = await api.openRepository(keyA, 2);
    expect(remoteRepositoryState(keyA)?.pushContinuation).toEqual(continuation);
    await expect(api.commitAndPush(keyA, "do not repeat", reopened.generation, 3))
      .rejects.toMatchObject({ code: "push_pending" });
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "push2", snapshot: committed, pushContinuations: [],
    });
    await api.retryRemotePush(keyA, reopened.generation);
    expect(port.write).toHaveBeenCalledTimes(1);
    expect(port.call.mock.calls.map(([request]) => [request.op, request.fields])).toEqual([
      ["resumePush", { commitOperationId: "commit1" }],
      ["resumePush", { commitOperationId: "commit1" }],
    ]);
    expect(remoteRepositoryState(keyA)?.pushContinuation).toBeNull();
  });

  it("hook_rejected、hook_failed 与 signing_failed 都是确定没写入：不留待核对，可以直接重试", async () => {
    const repo = await openHost();
    for (const [index, code] of ["hook_rejected", "hook_failed", "signing_failed"].entries()) {
      port.write.mockRejectedValueOnce({ code, message: `远端拒绝：${code}` });
      await expect(api.commitChanges(keyA, "远端提交", repo.generation, 20 + index)).rejects.toMatchObject({ code });
      expect(remoteRepositoryState(keyA)?.pending, `${code} 不等于结果未知`).toBe(false);
    }
    expect(port.write).toHaveBeenCalledTimes(3);
    expect(port.recover).not.toHaveBeenCalled();
  });

  it("reconciles the original uncertain push after reconnect without repeating either stage", async () => {
    const repo = await openHost();
    const head = "c".repeat(40);
    const committed = snapshot({ generation: "g2", head, files: [] });
    const continuation = { head, branch: "feature", commitOperationId: "commit1" };
    port.write.mockResolvedValueOnce({
      state: "completed", operationId: "commit1", snapshot: committed, pushContinuations: [continuation],
    });
    port.call.mockResolvedValueOnce({ state: "unknown", operationId: "push1", op: "resumePush", message: "连接已断开" });
    const report = await api.commitAndPush(keyA, "new commit", repo.generation, 1);
    expect(report).toMatchObject({ committed: true, pushed: false, oid: head, pushUnconfirmed: true });
    expect(remoteRepositoryState(keyA)?.pending).toBe(true);

    port.open.mockResolvedValueOnce({
      ...opened("session-reopened", committed, { operationId: "push1", op: "resumePush" }),
      pushContinuations: [continuation],
    });
    port.recover.mockResolvedValueOnce({
      state: "completed", operationId: "push1", snapshot: committed, pushContinuations: [],
    });
    await api.openRepository(keyA, 2);
    expect(port.recover).toHaveBeenCalledExactlyOnceWith("session-reopened", "push1");
    expect(port.write).toHaveBeenCalledTimes(1);
    expect(port.call).toHaveBeenCalledTimes(1);
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false, pushContinuation: null });
  });

  it("reconciles a lost commit receipt and only pushes the confirmed commit", async () => {
    const repo = await openHost();
    const head = "c".repeat(40);
    const committed = snapshot({ generation: "g2", head, files: [] });
    port.write.mockImplementationOnce(async (request) => ({
      state: "unknown", operationId: request.operationId, op: "commitAndPush", message: "连接已断开",
    }));
    await expect(api.commitAndPush(keyA, "new commit", repo.generation, 1)).rejects.toMatchObject({ code: "write_pending" });
    const pendingWrite = { operationId: port.write.mock.lastCall![0].operationId, op: "commitAndPush" };
    const continuation = { head, branch: "feature", commitOperationId: pendingWrite.operationId };
    expect(port.call).not.toHaveBeenCalled();

    port.open.mockResolvedValueOnce(opened("session-reopened", committed, pendingWrite));
    port.recover.mockResolvedValueOnce({
      state: "completed", operationId: pendingWrite.operationId, snapshot: committed, pushContinuations: [continuation],
    });
    const reopened = await api.openRepository(keyA, 2);
    expect(port.recover).toHaveBeenCalledExactlyOnceWith("session-reopened", pendingWrite.operationId);
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false, pushContinuation: continuation });
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "push1", snapshot: committed, pushContinuations: [],
    });
    await api.retryRemotePush(keyA, reopened.generation);
    expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["resumePush"]);
    expect(port.write).toHaveBeenCalledTimes(1);
  });

  it("keeps two branch continuations and switches the selected receipt with the actual HEAD", async () => {
    const main = { branch: "feature", head: "a".repeat(40), commitOperationId: "commit-main" };
    const topic = { branch: "topic", head: "b".repeat(40), commitOperationId: "commit-topic" };
    port.open.mockResolvedValueOnce({ ...opened(), pushContinuations: [main, topic] });
    const repo = await api.openRepository(keyA, 1);
    expect(remoteRepositoryState(keyA)?.pushContinuation).toEqual(main);
    port.call.mockResolvedValueOnce({
      state: "failed", operationId: "push1", code: "push_target_changed", message: "原推送目标已变化",
      pushContinuations: [main, topic],
    });
    await expect(api.retryRemotePush(keyA, repo.generation)).rejects.toMatchObject({ code: "push_target_changed" });
    expect(remoteRepositoryState(keyA)?.pushContinuation).toEqual(main);

    const topicSnapshot = snapshot({ branch: topic.branch, head: topic.head, generation: "g2" });
    port.status.mockResolvedValueOnce(topicSnapshot);
    const current = await api.refreshStatus(keyA, repo.generation, 2);
    expect(remoteRepositoryState(keyA)?.pushContinuation).toEqual(topic);
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "push2", snapshot: topicSnapshot, pushContinuations: [main],
    });
    await api.retryRemotePush(keyA, current.generation);
    expect(remoteRepositoryState(keyA)?.pushContinuation).toBeNull();
    port.status.mockResolvedValueOnce(snapshot({ generation: "g3" }));
    await api.refreshStatus(keyA, current.generation, 3);
    expect(remoteRepositoryState(keyA)?.pushContinuation).toEqual(main);
    expect(port.call.mock.calls.map(([request]) => request.fields)).toEqual([
      { commitOperationId: "commit-main" },
      { commitOperationId: "commit-topic" },
    ]);
    expect(port.write).not.toHaveBeenCalled();
  });

  it("keeps the completed fetch visible when association stops before linking upstream", async () => {
    const repo = await openHost();
    const message = "已获取远程引用，上游关联尚未确认。远程没有对应分支。";
    port.call.mockResolvedValueOnce({
      state: "partial", operationId: "associate", code: "upstream_missing", phase: "fetched", message,
    });
    port.status.mockResolvedValueOnce(snapshot({ generation: "g2" }));
    await expect(api.associateUpstream(keyA, "", repo.generation, 1)).rejects.toMatchObject({
      code: "upstream_missing", message,
    });
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false, recoveryNotice: message });
    expect(port.call).toHaveBeenCalledTimes(1);
    expect(port.status).toHaveBeenCalledTimes(1);
  });

  it("reports a completed push even when its upstream still needs to be linked", async () => {
    const repo = await openHost();
    const head = "c".repeat(40);
    const committed = snapshot({ head, generation: "g2" });
    port.write.mockResolvedValueOnce({
      state: "completed", operationId: "commit1", snapshot: committed,
      pushContinuations: [{ head, branch: "feature", commitOperationId: "commit1" }],
    });
    const warning = "原提交已推送，上游跟踪尚未确认。请从分支列表设置。";
    port.call.mockResolvedValueOnce({
      state: "partial", operationId: "push1", code: "push_tracking_unfinished", phase: "pushed",
      message: warning, pushContinuations: [],
    });
    port.status.mockResolvedValueOnce(committed);
    const result = await api.commitAndPush(keyA, "publish", repo.generation, 1);
    expect(result).toMatchObject({ committed: true, pushed: true, retryPush: false, pushError: null, summary: warning });
    expect(remoteRepositoryState(keyA)).toMatchObject({ pushContinuation: null, recoveryNotice: warning });
    await expect(api.retryRemotePush(keyA, result.generation)).rejects.toMatchObject({ code: "push_intent_changed" });
    expect(port.call).toHaveBeenCalledTimes(1);
  });

  it("shows an incomplete push after some remote refs were updated", async () => {
    const repo = await openHost();
    const message = "部分远程引用已更新。Git 拒绝了其他引用。";
    port.call.mockResolvedValueOnce({
      state: "partial", operationId: "push1", code: "push_rejected", phase: "refs_pushed", message,
    });
    port.status.mockResolvedValueOnce(snapshot({ generation: "g2" }));
    await expect(api.pushBranch(keyA, repo.generation, 1)).rejects.toMatchObject({ code: "push_rejected", message });
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false, recoveryNotice: message });
    expect(port.call).toHaveBeenCalledTimes(1);
  });

  it("bridges the safe force push as an optional preview + lease write on the SSH host", async () => {
    const repo = await openHost();
    const expectedOid = "e".repeat(40);
    const preview = {
      generation: 99, branch: "main", upstream: "origin/main", remote: "origin", remoteRef: "refs/heads/main",
      expectedOid, headOid: "a".repeat(40), overwritten: [], overwrittenTruncated: false, pushing: [], pushingTruncated: false,
    };
    port.call.mockResolvedValueOnce({ repo: "repo-a", preview });
    const read = await api.forcePushPreview(keyA, repo.generation, 1);
    expect(read).toMatchObject({ expectedOid, generation: repo.generation });
    expect(port.call.mock.calls[0][0]).toMatchObject({ sessionId: "session-a", op: "forcePushPreview" });
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "force1", snapshot: snapshot({ generation: "g2" }) });
    const expectedHead = "a".repeat(40);
    const pushed = await api.forcePushWithLease(keyA, expectedOid, expectedHead, repo.generation, 2);
    expect(port.call.mock.calls[1][0]).toMatchObject({
      sessionId: "session-a", op: "forcePushWithLease", fields: { expectedOid, expectedHead },
    });
    // 旧组件没有这项可选能力：提示更新组件，不当成协议不匹配，也不回退本机 Git。
    const latest = { generation: pushed.generation };
    port.call.mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
    await expect(api.forcePushPreview(keyA, latest.generation, 3)).rejects.toMatchObject({ code: "remote_unsupported" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("local submodule commands keep camelCase arguments and only add optional fields when used", async () => {
    await api.submoduleList("/repo", 3, 7);
    expect(invoke).toHaveBeenLastCalledWith("submodule_list", { path: "/repo", generation: 3, requestId: 7 });
    await api.submoduleUpdate("/repo", ["libs/a", "libs/b"], 3, 8);
    expect(invoke).toHaveBeenLastCalledWith("submodule_update", { path: "/repo", paths: ["libs/a", "libs/b"], generation: 3, requestId: 8 });
    const credential = { username: "u", password: "p", remember: false, target: { scheme: "https" as const, host: "h" } };
    await api.submoduleUpdate("/repo", ["libs/a"], 3, 9, credential);
    expect(invoke).toHaveBeenLastCalledWith("submodule_update", { path: "/repo", paths: ["libs/a"], generation: 3, requestId: 9, credential });
    await api.cloneRepository("https://e.com/r.git", "/parent", "r", 10, null, true);
    expect(invoke).toHaveBeenLastCalledWith("clone_repository", {
      url: "https://e.com/r.git", parent: "/parent", name: "r", credential: null, requestId: 10, recurseSubmodules: true,
    });
    await api.cloneRepository("https://e.com/r.git", "/parent", "r", 11);
    expect(invoke.mock.lastCall?.[1]).not.toHaveProperty("recurseSubmodules");
  });

  it("bridges the submodule list and update as optional SSH capabilities with one-shot credentials", async () => {
    const repo = await openHost();
    const entries = [
      { path: "libs/lib", oid: "1".repeat(40), state: "uninitialized" },
      // 指针变化：当前检出与仓库记录的提交都原样带过来。
      { path: "libs/moved", oid: "2".repeat(40), state: "pointerChanged", recordedOid: "3".repeat(40) },
    ];
    port.call.mockResolvedValueOnce({ repo: "repo-a", submodules: { generation: 99, entries } });
    const listed = await api.submoduleList(keyA, repo.generation, 1);
    expect(listed).toEqual({ generation: repo.generation, entries });
    expect(port.call.mock.calls[0][0]).toMatchObject({ sessionId: "session-a", op: "submoduleList" });

    const after = snapshot({ generation: "g2" });
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "sub1", snapshot: after, credentialNote: "凭据已保存" });
    const credential = { username: "alice", password: "pw", remember: true, target: { scheme: "https" as const, host: "git.example" } };
    const updated = await api.submoduleUpdate(keyA, ["libs/lib"], repo.generation, 2, credential);
    expect(port.call.mock.calls[1][0]).toMatchObject({
      sessionId: "session-a", op: "submoduleUpdate", fields: { paths: ["libs/lib"], credential },
    });
    expect(updated.credentialNote).toBe("凭据已保存");
    expect(updated.generation).toBeGreaterThan(repo.generation);

    // 子模块内有未提交修改：明确没有执行，不留待确认记录。
    port.call.mockResolvedValueOnce({ state: "failed", operationId: "sub2", code: "submodule_dirty", message: "子模块内有未提交的修改。请先在子模块里提交或临时保存，未更新。" });
    await expect(api.submoduleUpdate(keyA, ["libs/lib"], updated.generation, 3)).rejects.toMatchObject({ code: "submodule_dirty" });
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false });
    expect(port.call.mock.calls[2][0].fields).not.toHaveProperty("credential");

    // 旧组件没有这项可选能力：提示更新组件，不回退本机 Git。
    port.call.mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
    await expect(api.submoduleList(keyA, updated.generation, 4)).rejects.toMatchObject({ code: "remote_unsupported" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("recognises gitlink diffs on the SSH host and reports the old and new submodule commits", async () => {
    const repository = await openHost();
    const before = "1".repeat(40);
    const after = "2".repeat(40);
    port.diff.mockResolvedValueOnce(page([
      "diff --git a/libs/lib b/libs/lib",
      "index 1111111..2222222 160000",
      "--- a/libs/lib",
      "+++ b/libs/lib",
      "@@ -1 +1 @@",
      `-Subproject commit ${before}`,
      `+Subproject commit ${after}-dirty`,
      "",
    ].join("\n")));
    const diff = await api.loadDiff(keyA, "libs/lib", false, repository.generation, 4);
    expect(diff.submodule).toEqual({ oldOid: before, newOid: after, dirty: true });
    port.diff.mockResolvedValueOnce(page("diff --git a/small.txt b/small.txt\n--- a/small.txt\n+++ b/small.txt\n@@ -1 +1 @@\n-old\n+new\n"));
    const plain = await api.loadDiff(keyA, "small.txt", false, repository.generation, 5);
    expect(plain.submodule).toBeUndefined();
  });

  it("bridges blame, context expansion and stash preview reads to the SSH host", async () => {
    const repo = await openHost();
    const blame = { generation: 99, path: "a.ts", ranges: [], commits: {} };
    port.call.mockResolvedValueOnce({ repo: "repo-a", blame });
    expect(await api.fileBlame(keyA, "a.ts", repo.generation, 1)).toMatchObject({ generation: repo.generation, path: "a.ts" });
    expect(port.call.mock.calls[0][0]).toMatchObject({ sessionId: "session-a", op: "fileBlame", fields: { path: "a.ts" } });

    const head = "c".repeat(40);
    port.call.mockResolvedValueOnce({ repo: "repo-a", blame: { blame, text: ["x"], revision: head, ignoreRevsAvailable: false, options: {} } });
    const view = await api.blameView(keyA, "a.ts", head, repo.generation, 2, { ignoreWhitespace: true, detectMoves: false, ignoreRevs: false });
    expect(view.blame.generation).toBe(repo.generation);
    expect(view.text).toEqual(["x"]);
    expect(port.call.mock.calls[1][0]).toMatchObject({
      op: "blameView", fields: { path: "a.ts", revision: head, options: { ignoreWhitespace: true } },
    });
    port.call.mockResolvedValueOnce({ repo: "repo-a", blame: { blame, text: [], revision: null } });
    await api.blameView(keyA, "a.ts", null, repo.generation, 3);
    expect(port.call.mock.calls[2][0].fields).toEqual({ path: "a.ts" });

    port.call.mockResolvedValueOnce({ repo: "repo-a", context: { generation: 99, path: "a.ts", startLine: 4, lines: ["l4", "l5"], totalLines: 9 } });
    const slice = await api.diffContextLines(keyA, "a.ts", false, 4, 2, repo.generation, 4);
    expect(slice).toMatchObject({ generation: repo.generation, startLine: 4, lines: ["l4", "l5"] });
    expect(port.call.mock.calls[3][0]).toMatchObject({
      op: "diffContextLines", fields: { path: "a.ts", staged: false, startLine: 4, count: 2, original: null },
    });

    const oid = "1".repeat(40);
    port.call.mockResolvedValueOnce({ repo: "repo-a", stash: { generation: 99, oid, message: "wip", committedAt: 1, files: [] } });
    expect(await api.stashDetail(keyA, oid, repo.generation, 5)).toMatchObject({ generation: repo.generation, oid });
    expect(port.call.mock.calls[4][0]).toMatchObject({ op: "stashDetail", fields: { oid } });
    port.call.mockResolvedValueOnce({ repo: "repo-a", diff: { generation: 99, path: "a.ts", hunks: [], lines: [] } });
    expect(await api.stashFileDiff(keyA, oid, "a.ts", true, repo.generation, 6)).toMatchObject({ generation: repo.generation, path: "a.ts" });
    expect(port.call.mock.calls[5][0].fields).toEqual({ oid, path: "a.ts", untracked: true });

    // 旧组件没有这些可选能力：桥接翻成 remote_unsupported，界面提示更新组件，不回退本机 Git。
    port.call.mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
    await expect(api.fileBlame(keyA, "a.ts", repo.generation, 7)).rejects.toMatchObject({
      code: "remote_unsupported", message: expect.stringContaining("更新远端组件"),
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("bridges hunk/line discard and stash pop as SSH writes with receipts", async () => {
    const repo = await openHost();
    const after = snapshot({ generation: "g2", status: { ...repo.snapshot, backupId: "backup-hunk", backupSkipped: [] } });
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "d1", snapshot: after });
    const discarded = await api.discardHunks(keyA, "small.txt", false, [0], "snap-1", repo.generation, 1);
    expect(port.call.mock.calls[0][0]).toMatchObject({
      sessionId: "session-a", op: "discardHunks", fields: { path: "small.txt", staged: false, snapshot: "snap-1", hunks: [0] },
    });
    expect(discarded.generation).toBeGreaterThan(repo.generation);
    expect(discarded.backupId).toBe("backup-hunk");

    const lines = [{ hunk: 0, line: 1 }] as never;
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "d2", snapshot: snapshot({ generation: "g3" }) });
    const byLine = await api.discardLines(keyA, "small.txt", false, lines, "snap-2", discarded.generation, 2);
    expect(byLine.backupId).toBeUndefined();
    expect(port.call.mock.calls[1][0]).toMatchObject({ op: "discardLines", fields: { path: "small.txt", snapshot: "snap-2", lines } });

    // 快照已变：远端整体拒绝，明确没有放弃任何内容，不留待确认记录。
    port.call.mockResolvedValueOnce({ state: "failed", operationId: "d3", code: "stale_patch", message: "差异已变化，未写入。" });
    await expect(api.discardHunks(keyA, "small.txt", false, [0], "old", byLine.generation, 3)).rejects.toMatchObject({ code: "stale_patch" });
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false });

    const oid = "1".repeat(40);
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "p1", snapshot: snapshot({ generation: "g4" }),
      stash: { generation: 100, oid, kept: false, operation: "stash", conflicted: false, conflictPaths: [], canAbortMerge: false, note: "", snapshot: {} },
    });
    const popped = await api.popStash(keyA, oid, byLine.generation, 4);
    expect(port.call.mock.calls[3][0]).toMatchObject({ op: "stashPop", fields: { oid } });
    expect(popped).toMatchObject({ kept: false, conflicted: false });
    expect(popped.snapshot.generation).toBe(popped.generation);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("creates a linked worktree on the SSH host and removes one together with its branches from the anchor session", async () => {
    const repo = await openHost();
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "w1", snapshot: snapshot({ generation: "g2" }),
      worktree: { path: "/srv/repo-spike", branch: "spike", generation: 100 },
    });
    const created = await api.createWorktree(keyA, "spike", "main", "/srv", "repo-spike", repo.generation, 1);
    expect(port.call.mock.calls[0][0]).toMatchObject({
      sessionId: "session-a", op: "worktreeCreate", fields: { name: "spike", start: "main", parent: "/srv", directory: "repo-spike" },
    });
    expect(created).toMatchObject({ path: "/srv/repo-spike", branch: "spike" });

    const target = "/srv/repo-spike";
    const plan = { branch: "spike", branchMerged: true, remoteBranch: "origin/spike", remoteMerged: true, mergeBases: ["main"] };
    port.call.mockResolvedValueOnce({ repo: "repo-a", target, plan });
    expect(await api.linkedWorktreeBranchPlan(keyA, target)).toEqual(plan);
    expect(port.call.mock.calls[1][0]).toMatchObject({ op: "worktreeBranchPlan", fields: { target } });
    port.call.mockResolvedValueOnce({ repo: "repo-a", target: "/srv/other", plan });
    await expect(api.linkedWorktreeBranchPlan(keyA, target)).rejects.toMatchObject({ code: "remote_protocol" });

    const preview = { target, token: "f".repeat(64), branch: "spike", head: "a".repeat(40) };
    const removal = { branch: "spike", branchDeleted: true, remoteBranch: "origin/spike", remoteDeleted: true, removedWorktree: target };
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "w2", snapshot: snapshot({ generation: "g3" }), removal });
    const outcome = await api.removeLinkedWorktreeWithBranches(keyA, preview, false, true, true, created.generation);
    expect(port.call.mock.calls[3][0]).toMatchObject({
      op: "worktreeRemoveWithBranches",
      fields: { target, targetToken: preview.token, force: false, deleteBranch: true, deleteRemote: true },
    });
    expect(outcome.removal).toMatchObject({ branchDeleted: true, remoteDeleted: true });
    expect(outcome.snapshot.generation).toBeGreaterThan(created.generation);

    // 按工作区路径直接调用：要求在所属仓库核对，不再是“暂不支持”。
    const linkedKey = remoteRepositoryKey(hostA.targetId, target);
    await expect(api.worktreeBranchPlan(linkedKey)).rejects.toMatchObject({ message: expect.not.stringContaining("暂不支持") });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("bridges the reflog list, restore preview and reset --keep restore as optional SSH capabilities", async () => {
    const repo = await openHost();
    const head = "a".repeat(40);
    const target = "b".repeat(40);
    const reflog = {
      generation: 99, headOid: head, branch: "main", detached: false, truncated: false,
      entries: [{ index: 0, oid: head, action: "reset", message: "reset: moving to HEAD~1", at: 1, summary: "one" }],
    };
    port.call.mockResolvedValueOnce({ repo: "repo-a", reflog });
    const listed = await api.reflogList(keyA, repo.generation, 1);
    expect(listed).toMatchObject({ generation: repo.generation, entries: reflog.entries });
    expect(port.call.mock.calls[0][0]).toMatchObject({ sessionId: "session-a", op: "reflogList" });

    const preview = {
      generation: 99, target, headOid: head, branch: "main", dropped: [], droppedTruncated: false,
      recovered: [{ oid: target, summary: "two", authorName: "Ada", authoredAt: 1 }], recoveredTruncated: false,
      canRestore: true, blocker: null, note: "", localPaths: [],
    };
    port.call.mockResolvedValueOnce({ repo: "repo-a", preview });
    const previewed = await api.reflogRestorePreview(keyA, target, repo.generation, 2);
    expect(previewed).toMatchObject({ target, canRestore: true, generation: repo.generation });
    expect(port.call.mock.calls[1][0]).toMatchObject({ sessionId: "session-a", op: "reflogRestorePreview", fields: { target } });

    const after = snapshot({ head: target, generation: "g2" });
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "reflog1", snapshot: after,
      reflog: { generation: 100, previousHead: head, headOid: target, branch: "main", snapshot: {} },
    });
    const done = await api.reflogRestore(keyA, target, head, repo.generation, 3);
    expect(port.call.mock.calls[2][0]).toMatchObject({
      sessionId: "session-a", op: "reflogRestore", fields: { target, expectedHead: head },
    });
    expect(done).toMatchObject({ headOid: target, previousHead: head, branch: "main" });
    expect(done.snapshot.generation).toBe(done.generation);

    // 写锁内复查拒绝：明确没有执行，不留待确认记录。
    port.call.mockResolvedValueOnce({ state: "failed", operationId: "reflog2", code: "reflog_dirty", message: "暂存区或工作区有未提交改动。请先提交或临时保存，未恢复。" });
    await expect(api.reflogRestore(keyA, target, head, done.generation, 4)).rejects.toMatchObject({ code: "reflog_dirty" });
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false });

    // 旧组件没有这项可选能力：提示更新组件，不回退本机 Git。
    port.call.mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
    await expect(api.reflogList(keyA, done.generation, 5)).rejects.toMatchObject({ code: "remote_unsupported" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("bridges the interactive rebase plan and start as optional SSH capabilities", async () => {
    const repo = await openHost();
    const base = "0".repeat(40);
    const head = "a".repeat(40);
    const plan = {
      generation: 99, base, headOid: head, branch: "main", published: false, publishedRefs: [], note: "",
      commits: [{ oid: head, summary: "one", message: "one", authorName: "Ada", authoredAt: 1 }],
    };
    port.call.mockResolvedValueOnce({ repo: "repo-a", plan });
    const planned = await api.interactiveRebasePlan(keyA, base, repo.generation, 1);
    expect(planned).toMatchObject({ generation: repo.generation, headOid: head, commits: plan.commits });
    expect(port.call.mock.calls[0][0]).toMatchObject({ sessionId: "session-a", op: "interactiveRebasePlan", fields: { base } });

    const steps = [{ oid: head, action: "reword" as const, message: "renamed" }];
    const after = snapshot({ head: "b".repeat(40), generation: "g2" });
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "rebase1", snapshot: after,
      rebase: { generation: 100, completed: true, previousHead: head, headOid: "b".repeat(40), branch: "main", note: "done", snapshot: {} },
    });
    const done = await api.interactiveRebaseStart(keyA, base, head, steps, false, repo.generation, 2);
    expect(port.call.mock.calls[1][0]).toMatchObject({
      sessionId: "session-a", op: "interactiveRebaseStart",
      fields: { base, expectedHead: head, steps, allowPublished: false },
    });
    expect(done).toMatchObject({ completed: true, previousHead: head, branch: "main" });
    expect(done.snapshot.generation).toBe(done.generation);

    // 写锁内复查拒绝：明确没有改写，不留待确认记录。
    port.call.mockResolvedValueOnce({ state: "failed", operationId: "rebase2", code: "rebase_published", message: "这些提交已经推送到远程，需要确认后才能改写，未开始变基。" });
    await expect(api.interactiveRebaseStart(keyA, base, head, steps, false, done.generation, 3)).rejects.toMatchObject({ code: "rebase_published" });
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false });

    // 旧组件没有这项可选能力：提示更新组件，不回退本机 Git。
    port.call.mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
    await expect(api.interactiveRebasePlan(keyA, base, done.generation, 4)).rejects.toMatchObject({ code: "remote_unsupported" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reads pull.rebase on the SSH host for the diverged-pull label and degrades to null on older agents", async () => {
    const repo = await openHost();
    port.call.mockResolvedValueOnce({ repo: "repo-a", integration: "rebase" });
    expect(await api.pullConfigHint(keyA, repo.generation, 1)).toEqual({ generation: repo.generation, integration: "rebase" });
    expect(port.call.mock.calls[0][0]).toMatchObject({ sessionId: "session-a", op: "pullConfigHint" });
    port.call.mockResolvedValueOnce({ repo: "repo-a", integration: null });
    expect(await api.pullConfigHint(keyA, repo.generation, 2)).toEqual({ generation: repo.generation, integration: null });
    // 旧组件没有这项可选能力：只是少一个标注，不报错，也不回退本机 Git。
    port.call.mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
    expect(await api.pullConfigHint(keyA, repo.generation, 3)).toEqual({ generation: repo.generation, integration: null });
    // 其他读取失败照常抛出，不被吞成「没有配置」。
    port.call.mockRejectedValueOnce({ code: "git_failed", message: "读取失败。" });
    await expect(api.pullConfigHint(keyA, repo.generation, 4)).rejects.toMatchObject({ code: "git_failed" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("后台自动获取走 agent fetch，不带凭据，并透传远端的核对时间与过期标记", async () => {
    const repo = await openHost();
    const checked = {
      generation: 7,
      branch: {
        name: "feature", detached: false, unborn: false, headOid: "a".repeat(40), upstream: "origin/feature",
        ahead: 0, behind: 2, liveRemoteChecked: true, remoteCheckedAtMs: 1_700_000_000_000, remoteCheckStale: false,
      },
      files: [],
    };
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2", status: checked }) });
    const fetched = await api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
    expect(port.call.mock.calls[0][0]).toMatchObject({ sessionId: "session-a", op: "fetch", fields: { background: true } });
    expect(port.call.mock.calls[0][0].fields).not.toHaveProperty("credential");
    expect(fetched.branch).toMatchObject({ behind: 2, liveRemoteChecked: true, remoteCheckedAtMs: 1_700_000_000_000, remoteCheckStale: false });

    // 旧组件的状态缺核对字段：按未核对处理，不当成已核对。
    const { liveRemoteChecked: _live, remoteCheckedAtMs: _at, remoteCheckStale: _stale, ...legacy } = checked.branch;
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "bg2", snapshot: snapshot({ generation: "g3", status: { ...checked, branch: legacy } }) });
    const older = await api.fetchRemote(keyA, fetched.generation, 2, null, { background: true });
    expect(older.branch).toMatchObject({ liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("后台获取撞上待核对的远端写入时跳过本轮，不发请求", async () => {
    const repo = await openHost();
    const hold = deferred<unknown>();
    port.call.mockReturnValueOnce(hold.promise);
    const push = api.pushBranch(keyA, repo.generation, 1);
    await expect(api.fetchRemote(keyA, repo.generation, 2, null, { background: true })).rejects.toMatchObject({ code: "busy_skipped" });
    expect(port.call).toHaveBeenCalledTimes(1);
    hold.resolve({ state: "completed", operationId: "push1", snapshot: snapshot({ generation: "g2" }) });
    await push;
  });

  it("后台获取在途时手动暂存、提交等它结束再写入，代次随获取推进，不被 write_pending 拒绝", async () => {
    const repo = await openHost();
    const hold = deferred<unknown>();
    port.call.mockReturnValueOnce(hold.promise);
    const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
    // 在途的后台获取不算「待核对」，界面不显示重新打开提示。
    expect(remoteRepositoryState(keyA)?.pending).toBe(false);

    port.call.mockResolvedValueOnce({ state: "completed", operationId: "stage1", snapshot: snapshot({ generation: "g3" }) });
    port.write.mockResolvedValueOnce({
      state: "completed", operationId: "commit1", snapshot: snapshot({ generation: "g4", files: [], head: "b".repeat(40) }),
    });
    const staged = api.stageFiles(keyA, ["small.txt"], repo.generation, 2);
    const committed = staged.then((next) => api.commitChanges(keyA, "提交", next.generation, 3));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 获取没结束前不发出任何手动写入。
    expect(port.call).toHaveBeenCalledTimes(1);
    expect(port.write).not.toHaveBeenCalled();

    hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
    const fetched = await background;
    expect(fetched.generation).toBeGreaterThan(repo.generation);
    // 暂存拿的是获取前的代次：只隔了这一轮获取，换成获取后的代次与令牌。
    const afterStage = await staged;
    expect(port.call.mock.calls[1][0]).toMatchObject({ op: "stage", fields: { paths: ["small.txt"] }, generation: "g2" });
    await expect(committed).resolves.toMatchObject({ oid: "b".repeat(40), pushed: false });
    expect(port.write.mock.calls[0][0]).toMatchObject({ op: "commit", generation: "g3" });
    expect(afterStage.generation).toBeGreaterThan(fetched.generation);
    expect(remoteRepositoryState(keyA)?.pending).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("后台获取在途时提交并推送等待其结束后照常完成", async () => {
    const repo = await openHost();
    const head = "c".repeat(40);
    const hold = deferred<unknown>();
    port.call.mockReturnValueOnce(hold.promise);
    const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
    const committed = snapshot({ generation: "g3", head, files: [] });
    const continuation = { head, branch: "feature", commitOperationId: "commit1" };
    port.write.mockResolvedValueOnce({ state: "completed", operationId: "commit1", snapshot: committed, pushContinuations: [continuation] });
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "push1", snapshot: committed, pushContinuations: [] });
    const report = api.commitAndPush(keyA, "new commit", repo.generation, 2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(port.write).not.toHaveBeenCalled();
    hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
    await background;
    await expect(report).resolves.toMatchObject({ committed: true, pushed: true, oid: head, pushUnconfirmed: false });
    expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["fetch", "resumePush"]);
  });

  it("后台获取期间远端状态有外部变化时不换代次：拿获取前代次的暂存以 stale 拒绝、不发送", async () => {
    const repo = await openHost();
    const hold = deferred<unknown>();
    port.call.mockReturnValueOnce(hold.promise);
    const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
    const staged = api.stageFiles(keyA, ["small.txt"], repo.generation, 2);
    // 获取在途时刷新发现远端工作树被外部改动（令牌变化，代次推进）。
    port.status.mockResolvedValueOnce(snapshot({ generation: "g-external" }));
    await api.refreshStatus(keyA, repo.generation, 3);
    hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
    await background;
    await expect(staged).rejects.toMatchObject({ code: "stale" });
    expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["fetch"]);
  });

  it("后台获取在途时远端放弃修改只等待、不换代次：即使获取是唯一变化也以 stale 拒绝", async () => {
    const repo = await openHost();
    const hold = deferred<unknown>();
    port.call.mockReturnValueOnce(hold.promise);
    const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
    const discard = api.discardChanges(keyA, ["small.txt"], true, repo.generation, 2);
    hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
    await background;
    await expect(discard).rejects.toMatchObject({ code: "stale" });
    expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["fetch"]);
  });

  it("远端不换代次名单（解决冲突、应用临时保存、还原、修订提交）：以获取前代次发送仍以 stale 拒绝、不发送", async () => {
    const send: Array<[string, (generation: number, requestId: number) => Promise<unknown>]> = [
      ["resolveConflict", (generation, id) => api.resolveConflict(keyA, "a.txt", "ours", null, generation, id)],
      ["stashApply", (generation, id) => api.applyStash(keyA, "f".repeat(40), generation, id)],
      ["revert", (generation, id) => api.revertCommits(keyA, ["f".repeat(40)], "e".repeat(40), true, generation, id)],
      ["amendCommit", (generation, id) => api.amendCommit(keyA, "e".repeat(40), "msg", false, null, true, generation, id)],
    ];
    let id = 10;
    for (const [op, run] of send) {
      await api.closeRepository().catch(() => undefined);
      resetBackgroundFetchRounds();
      port.call.mockReset();
      const repo = await openHost();
      // 获取在途时发起：等获取结束，但不把获取前的代次换成获取后的代次。
      const hold = deferred<unknown>();
      port.call.mockReturnValueOnce(hold.promise);
      const background = api.fetchRemote(keyA, repo.generation, id++, null, { background: true });
      const during = run(repo.generation, id++);
      hold.resolve({ state: "completed", operationId: `bg-${op}`, snapshot: snapshot({ generation: "g2" }) });
      const fetched = await background;
      await expect(during, `${op} 在获取期间`).rejects.toMatchObject({ code: "stale" });
      // 获取已经结束后再拿获取前的代次发起：同样不换代次。
      await expect(run(repo.generation, id++), `${op} 在获取之后`).rejects.toMatchObject({ code: "stale" });
      expect(port.call.mock.calls.map(([request]) => request.op), op).toEqual(["fetch"]);
      expect(remoteRepositoryState(keyA)?.pending, op).toBe(false);
      // 对照：拿获取后的代次照常发送。
      port.call.mockResolvedValueOnce({ state: "failed", operationId: `w-${op}`, code: "nothing", message: "x" });
      await run(fetched.generation, id++).catch(() => undefined);
      expect(port.call.mock.calls.at(-1)?.[0], op).toMatchObject({ op });
    }
  });

  describe("后台获取自身写入的远程跟踪引用（agent change 事件）", () => {
    const owned = { event: "change", kind: "git", paths: [".git/refs/remotes/origin/feature", ".git/logs/refs/remotes/origin/feature"] };

    /** 打开带事件流的远端仓库；deliver 推送一批事件并等它被处理。 */
    async function openWithEvents() {
      let next = deferred<RemoteEventBatch>();
      port.events.mockImplementation(() => next.promise);
      port.open.mockResolvedValueOnce({ ...opened(), hostName: hostA.name, events: true });
      const repo = await api.openRepository(keyA, 1);
      const deliver = async (events: Record<string, unknown>[]) => {
        const current = next;
        next = deferred<RemoteEventBatch>();
        current.resolve({ events: events.map((event) => ({ repo: "repo-a", ...event })), overflow: false, disconnected: false });
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      return { repo, deliver };
    }

    /** 后台获取完成后收到 events，再用获取前代次提交并推送。 */
    async function commitAndPushAfterFetch(events: Record<string, unknown>[], before?: () => void) {
      const { repo, deliver } = await openWithEvents();
      const changes: unknown[] = [];
      const stop = await listenEvent("repo-changed", (payload) => changes.push(payload));
      const head = "c".repeat(40);
      const hold = deferred<unknown>();
      port.call.mockReturnValueOnce(hold.promise);
      const background = api.fetchRemote(keyA, repo.generation, 1, null, { background: true });
      hold.resolve({ state: "completed", operationId: "bg1", snapshot: snapshot({ generation: "g2" }) });
      await background;
      before?.();
      await deliver(events);
      const committed = snapshot({ generation: "g3", head, files: [] });
      port.write.mockResolvedValueOnce({
        state: "completed", operationId: "commit1", snapshot: committed,
        pushContinuations: [{ head, branch: "feature", commitOperationId: "commit1" }],
      });
      port.call.mockResolvedValueOnce({ state: "completed", operationId: "push1", snapshot: committed, pushContinuations: [] });
      const report = api.commitAndPush(keyA, "new commit", repo.generation, 2);
      stop();
      return { report, changes };
    }

    it("获取带来远程更新后同时发起的提交并推送照常完成，不发 repo-changed", async () => {
      const { report, changes } = await commitAndPushAfterFetch([{ ...owned, seq: 1 }]);
      await expect(report).resolves.toMatchObject({ committed: true, pushed: true, pushUnconfirmed: false });
      expect(changes).toEqual([]);
      expect(port.write.mock.calls[0][0]).toMatchObject({ op: "commit", generation: "g2" });
    });

    it("事件里有工作区或其他 Git 路径、路径清单可能被截断、或不在获取回合内时仍是外部变更", async () => {
      const cases: Array<[string, Record<string, unknown>, (() => void)?]> = [
        ["工作区路径", { ...owned, kind: "mixed", paths: [...owned.paths, "src/a.txt"] }],
        ["packed-refs", { ...owned, paths: [...owned.paths, ".git/packed-refs"] }],
        ["本地分支", { ...owned, paths: [".git/refs/heads/feature"] }],
        ["工作树外的路径", { ...owned, paths: [...owned.paths, ""] }],
        ["清单列满", { ...owned, paths: Array.from({ length: 16 }, (_, i) => `.git/refs/remotes/origin/b${i}`) }],
        ["回合结束太久", owned, () => {
          const now = Date.now();
          vi.spyOn(Date, "now").mockReturnValue(now + 10_000);
        }],
      ];
      for (const [label, event, before] of cases) {
        await api.closeRepository().catch(() => undefined);
        resetBackgroundFetchRounds();
        port.write.mockReset();
        const { report, changes } = await commitAndPushAfterFetch([{ ...event, seq: 1 }], before);
        vi.restoreAllMocks();
        await expect(report, label).rejects.toMatchObject({ code: "stale" });
        expect(changes, label).toHaveLength(1);
        expect(port.write, label).not.toHaveBeenCalled();
      }
    });
  });

  it("后台获取回「未知」时按操作 ID 查回执：确认未生效即清除待核对，后续写入照常", async () => {
    const repo = await openHost();
    port.call.mockResolvedValueOnce({ state: "unknown", operationId: "bg1", op: "fetch", message: "连接抖动" });
    port.recover.mockResolvedValueOnce({ state: "failed", operationId: "bg1", code: "fetch_failed", message: "获取没有执行。" });
    await expect(api.fetchRemote(keyA, repo.generation, 1, null, { background: true }))
      .rejects.toMatchObject({ code: "fetch_failed" });
    expect(port.recover).toHaveBeenCalledWith("session-a", "bg1");
    expect(remoteRepositoryState(keyA)?.pending).toBe(false);
    port.call.mockResolvedValueOnce({ state: "completed", operationId: "stage1", snapshot: snapshot({ generation: "g2" }) });
    const staged = await api.stageFiles(keyA, ["small.txt"], repo.generation, 2);

    // 回执确认已完成：这一轮算成功，状态随之推进。
    port.call.mockResolvedValueOnce({ state: "unknown", operationId: "bg2", op: "fetch", message: "连接抖动" });
    port.recover.mockResolvedValueOnce({ state: "completed", operationId: "bg2", snapshot: snapshot({ generation: "g3" }) });
    const fetched = await api.fetchRemote(keyA, staged.generation, 3, null, { background: true });
    expect(fetched.generation).toBeGreaterThan(staged.generation);
    expect(port.recover).toHaveBeenLastCalledWith("session-a", "bg2");
    expect(remoteRepositoryState(keyA)?.pending).toBe(false);
  });

  it("后台获取连回执都拿不到时保留待核对并以 write_pending 报出（同步按钮标注），不静默", async () => {
    const repo = await openHost();
    port.call.mockRejectedValueOnce({ code: "remote_io", message: "broken pipe" });
    await expect(api.fetchRemote(keyA, repo.generation, 1, null, { background: true }))
      .rejects.toMatchObject({ code: "write_pending", message: expect.stringContaining("后台获取的结果没有确认") });
    expect(remoteRepositoryState(keyA)?.pending).toBe(true);
    expect(port.recover).not.toHaveBeenCalled();
  });

  it("远程重命名、删除预览与删除、推送地址经 agent 可选能力执行", async () => {
    const repo = await openHost();
    const remoteState = (remotes: unknown[]) => ({ repo: "repo-a", remote: { generation: 9, remotes, snapshot: {} } });
    port.call
      .mockResolvedValueOnce({ state: "completed", operationId: "r1", snapshot: snapshot({ generation: "g2" }) })
      .mockResolvedValueOnce(remoteState([{ name: "upstream", fetchUrl: "git@a:x.git", pushUrl: null }]));
    const renamed = await api.renameRemote(keyA, "origin", "upstream", repo.generation, 1);
    expect(port.call.mock.calls[0][0]).toMatchObject({ op: "remoteRename", fields: { old: "origin", new: "upstream" } });
    expect(renamed.remotes.map((remote) => remote.name)).toEqual(["upstream"]);

    port.call.mockResolvedValueOnce({ repo: "repo-a", preview: { generation: 3, name: "upstream", branches: ["main", "side"] } });
    const preview = await api.removeRemotePreview(keyA, "upstream", renamed.generation, 2);
    expect(port.call.mock.calls[2][0]).toMatchObject({ op: "remoteRemovePreview", fields: { name: "upstream" } });
    expect(preview).toEqual({ generation: renamed.generation, name: "upstream", branches: ["main", "side"] });

    port.call
      .mockResolvedValueOnce({ state: "completed", operationId: "r2", snapshot: snapshot({ generation: "g3" }) })
      .mockResolvedValueOnce(remoteState([{ name: "upstream", fetchUrl: "git@a:x.git", pushUrl: "git@b:x.git" }]));
    const pushed = await api.setRemotePushUrl(keyA, "upstream", "git@b:x.git", renamed.generation, 3);
    expect(port.call.mock.calls[3][0]).toMatchObject({ op: "remoteSetPushUrl", fields: { name: "upstream", url: "git@b:x.git" } });

    port.call
      .mockResolvedValueOnce({ state: "completed", operationId: "r3", snapshot: snapshot({ generation: "g4" }) })
      .mockResolvedValueOnce(remoteState([{ name: "upstream", fetchUrl: "git@a:x.git", pushUrl: null }]));
    const cleared = await api.setRemotePushUrl(keyA, "upstream", null, pushed.generation, 4);
    expect(port.call.mock.calls[5][0].fields).toEqual({ name: "upstream" });

    port.call
      .mockResolvedValueOnce({ state: "completed", operationId: "r4", snapshot: snapshot({ generation: "g5" }) })
      .mockResolvedValueOnce(remoteState([]));
    const removed = await api.removeRemote(keyA, "upstream", ["main", "side"], cleared.generation, 5);
    expect(port.call.mock.calls[7][0]).toMatchObject({ op: "remoteRemove", fields: { name: "upstream", expectedBranches: ["main", "side"] } });
    expect(removed.remotes).toEqual([]);

    // 旧组件没有这些可选能力：提示更新组件，不回退本机 Git。
    port.call.mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。" });
    await expect(api.removeRemotePreview(keyA, "upstream", removed.generation, 6)).rejects.toMatchObject({ code: "remote_unsupported" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("asks to update the remote component when an older agent does not know the incoming history scope", async () => {
    const repo = await openHost();
    // 旧组件把 incoming 当成分支名：回 branch_missing。
    port.call.mockRejectedValueOnce({ code: "branch_missing", message: "没有这个分支，未读取历史，仓库没有改动。" });
    const failure = await api.historyPage(keyA, "", 0, repo.generation, 1, { scope: "incoming" }).catch((error) => error);
    expect(failure).toMatchObject({ code: "remote_unsupported" });
    expect(failure.message).toContain("更新远端组件");
    expect(port.call.mock.calls[0][0]).toMatchObject({ op: "history", fields: { scope: "incoming" } });
    // 普通分支范围的 branch_missing 照常传出。
    port.call.mockRejectedValueOnce({ code: "branch_missing", message: "没有这个分支。" });
    await expect(api.historyPage(keyA, "", 0, repo.generation, 2, { scope: "branch:gone" })).rejects.toMatchObject({ code: "branch_missing" });
  });

  it("keeps linked-worktree actions on the active SSH host and checks the deletion preview", async () => {
    const repo = await openHost();
    const target = "/srv/other";
    const preview = { target, token: "f".repeat(64), branch: "topic", head: "a".repeat(40) };
    port.call.mockResolvedValueOnce({ repo: "repo-a", preview });
    expect(await api.previewLinkedWorktreeRemoval(keyA, target, repo.generation)).toEqual(preview);
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "remove", snapshot: snapshot({ generation: "g2" }),
    });
    await api.removeLinkedWorktree(keyA, preview, false, repo.generation);
    expect(port.call.mock.calls[1][0]).toMatchObject({
      sessionId: "session-a", op: "worktreeRemoveTarget", fields: { target, targetToken: preview.token, force: false },
    });
    port.call.mockResolvedValueOnce({ repo: "repo-a", worktrees: { items: [{ path: target, missing: false }] } });
    port.open.mockResolvedValueOnce(opened("sibling", snapshot({ repo: "repo-sibling", root: target })));
    const sibling = await api.openLinkedWorktree(keyA, target);
    expect(sibling.summary.path).toBe(remoteRepositoryKey(hostA.targetId, target));
    expect(port.open.mock.lastCall?.[0]).toMatchObject({ targetId: hostA.targetId, targetRevision: hostA.targetRevision, path: target });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps case-sensitive Windows worktrees distinct during preview and opening", async () => {
    const repo = await openHost();
    const target = "C:/repo/topic";
    const other = "C:/repo/Topic";
    port.call.mockResolvedValueOnce({
      repo: "repo-a", preview: { target: other, token: "f".repeat(64) },
    });
    await expect(api.previewLinkedWorktreeRemoval(keyA, target, repo.generation))
      .rejects.toMatchObject({ code: "remote_protocol" });

    port.call.mockResolvedValueOnce({ repo: "repo-a", worktrees: { items: [
      { path: other, missing: false },
      { path: "c:\\repo\\topic", missing: false },
    ] } });
    port.open.mockResolvedValueOnce(opened("sibling", snapshot({ repo: "repo-sibling", root: target })));
    const sibling = await api.openLinkedWorktree(keyA, target);
    expect(sibling.summary.path).toBe(remoteRepositoryKey(hostA.targetId, target));
    expect(port.open.mock.lastCall?.[0]).toMatchObject({ path: "c:\\repo\\topic" });
  });

  it("rereads a linked-worktree preview when the anchor watcher advances the generation", async () => {
    const repo = await openHost();
    const target = "/srv/other";
    const preview = { target, token: "f".repeat(64), branch: "topic", head: "a".repeat(40) };
    const first = deferred<{ repo: string; preview: typeof preview }>();
    port.call.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ repo: "repo-a", preview });
    const pending = api.previewLinkedWorktreeRemoval(keyA, target, repo.generation);
    port.status.mockResolvedValueOnce(snapshot({ generation: "g2" }));
    await api.refreshStatus(keyA, repo.generation, 2);
    first.resolve({ repo: "repo-a", preview });
    await expect(pending).resolves.toEqual(preview);
    expect(port.call.mock.calls.map(([request]) => [request.op, request.fields])).toEqual([
      ["worktreeRemovalPreview", { target }],
      ["worktreeRemovalPreview", { target }],
    ]);
  });

  it("两台主机的同名工作树路径是不同的仓库,切换后旧会话不再接受写入", async () => {
    await openHost(hostA, keyA, "session-a");
    await openHost(hostB, keyB, "session-b");

    expect(keyA).not.toBe(keyB);
    expect(port.close).toHaveBeenCalledWith("session-a");
    expect(remoteRepositoryState(keyA)).toBeNull();
    expect(remoteRepositoryState(keyB)).toMatchObject({ host: "构建主机 B", path: "/srv/repo" });

    await expect(api.refreshStatus(keyA, 1, 9)).rejects.toMatchObject({ code: "remote_disconnected" });
    await expect(api.stageFiles(keyA, ["small.txt"], 1, 10)).rejects.toMatchObject({ code: "remote_disconnected" });
  });

  it("迟到的差异响应无法写到另一个仓库上", async () => {
    const repository = await openHost(hostA, keyA, "session-a");
    const lateDiff = deferred<{ data: string; nextCursor: string | null }>();
    port.diff.mockReturnValueOnce(lateDiff.promise);

    const pending = api.loadDiff(keyA, "small.txt", false, repository.generation, 11);
    await openHost(hostB, keyB, "session-b");
    lateDiff.resolve(page("+old host\n"));

    await expect(pending).rejects.toMatchObject({ code: "remote_disconnected" });
  });

  it("断线后只读：状态读取失败即停止发送写入，已读内容不被改写", async () => {
    const repository = await openHost();
    port.status.mockRejectedValueOnce({ code: "remote_disconnected", message: "SSH 已断开" });

    await expect(api.refreshStatus(keyA, repository.generation, 12)).rejects.toMatchObject({
      code: "remote_disconnected",
    });
    expect(remoteRepositoryState(keyA)).toMatchObject({ connected: false });

    port.write.mockClear();
    await expect(api.stageFiles(keyA, ["small.txt"], repository.generation, 13)).rejects.toMatchObject({
      code: "remote_disconnected",
    });
    await expect(api.loadDiff(keyA, "small.txt", false, repository.generation, 14)).rejects.toMatchObject({
      code: "remote_disconnected",
    });
    // 断线不会发出写入，也不会改用本机 Git。
    expect(port.write).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("待确认写入在打开时只核对回执，不重发原操作", async () => {
    const pendingWrite = { op: "commit", operationId: "5d751ed7-c132-4ae8-b48f-b801db4db2ba" };
    const recovered = snapshot({ generation: "g9", files: [], head: "c".repeat(40) });
    port.open.mockResolvedValueOnce(opened("session-a", snapshot(), pendingWrite));
    port.recover.mockResolvedValueOnce({ state: "completed", operationId: pendingWrite.operationId, snapshot: recovered });

    const repository = await api.openRepository(keyA, 1);
    expect(port.recover).toHaveBeenCalledWith("session-a", pendingWrite.operationId);
    expect(port.write).not.toHaveBeenCalled();
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: false });
    expect(repository.snapshot.files).toEqual([]);
    expect(repository.snapshot.branch.headOid).toBe("c".repeat(40));
  });

  it("回执仍未知时保持待确认并禁用写入", async () => {
    const pendingWrite = { op: "stage", operationId: "6d751ed7-c132-4ae8-b48f-b801db4db2ba" };
    port.open.mockResolvedValueOnce(opened("session-a", snapshot(), pendingWrite));
    port.recover.mockResolvedValueOnce({ state: "unknown", operationId: pendingWrite.operationId, message: "远端没有足够证据" });

    const repository = await api.openRepository(keyA, 1);
    expect(remoteRepositoryState(keyA)).toMatchObject({ pending: true });
    await expect(api.stageFiles(keyA, ["small.txt"], repository.generation, 15)).rejects.toMatchObject({
      code: "write_pending",
    });
    expect(port.write).not.toHaveBeenCalled();
  });
});

describe("远端仓库在主窗口：安装确认与审查来源", () => {
  it("安装需要显式确认；未确认不发起传输", async () => {
    port.open.mockResolvedValueOnce({ kind: "install_required", version: "v2", size: 2048, confirmationId: "offer-1" });

    const offer = await openRemoteRepository({
      kind: "ssh",
      hostId: hostA.targetId,
      hostRevision: hostA.targetRevision,
      path: "/srv/repo",
    });
    expect(offer).toMatchObject({ kind: "install_required", version: "v2", size: 2048, confirmationId: "offer-1" });
    expect(port.open.mock.calls[0][0]).toMatchObject({ allowInstall: false });
    expect(port.open.mock.calls[0][0].installConfirmation).toBeUndefined();

    port.open.mockResolvedValueOnce(opened("session-installed"));
    const installed = await openRemoteRepository(
      { kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo" },
      { allowInstall: true, installConfirmation: "offer-1" },
    );
    expect(installed.kind).toBe("opened");
    expect(port.open.mock.calls[1][0]).toMatchObject({ allowInstall: true, installConfirmation: "offer-1" });
  });

  it("打开后接受审查来源，返回结果走远程审查通道而不是本机仓库", async () => {
    port.open.mockResolvedValueOnce(opened("session-review"));
    const outcome = await openRemoteRepository(
      { kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo" },
      { reviewId: "review-1" },
    );
    expect(outcome.kind).toBe("opened");
    expect(review.accept).toHaveBeenCalledWith("review-1", "session-review");
    expect(remoteRepositoryState(keyA)).toMatchObject({ reviewId: "review-1" });

    await api.remoteReturnReview(keyA);
    expect(review.returnReview).toHaveBeenCalledWith("review-1", "session-review");
    expect(keyA).toBe("ssh://host-a/srv/repo");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("本机路径仍走原生命令：分派只看仓库键，不改本机行为", async () => {
    invoke.mockResolvedValueOnce({ generation: 7, branch: {}, files: [] });
    const snapshotLocal = await api.refreshStatus("C:/work/demo", 7, 16);
    expect(invoke).toHaveBeenLastCalledWith("refresh_status", { path: "C:/work/demo", generation: 7, requestId: 16 });
    expect(snapshotLocal.generation).toBe(7);
    expect(port.status).not.toHaveBeenCalled();
  });
});


describe("远端仓库在主窗口：审查基线、草稿与新建/克隆的边界", () => {
  it("审查来源的基线随打开请求原样发送，没有基线时不带这个字段", async () => {
    const baseline = "d".repeat(40);
    port.open.mockResolvedValueOnce(opened("session-review"));
    const outcome = await openRemoteRepository(
      { kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo" },
      { reviewId: "review-1", baseline },
    );
    expect(outcome.kind).toBe("opened");
    // 后端按 baseline 相等判定这条打开是不是那条审查：前端必须原样回传。
    expect(port.open.mock.calls[0][0]).toMatchObject({ reviewId: "review-1", baseline });

    port.open.mockResolvedValueOnce(opened("session-plain"));
    await openRemoteRepository(
      { kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo" },
      { reviewId: "review-2", baseline: null },
    );
    expect(port.open.mock.calls[1][0].baseline).toBeUndefined();
  });

  it("从已核验的远端会话保存草稿和审阅进度，并在重新打开时用持久状态恢复", async () => {
    await openHost(hostA, keyA, "session-a");
    await api.saveDraft(keyA, "远端草稿正文");
    const reviewProgress = { changes: { "small.txt": "f".repeat(64) } };
    await api.saveRemoteReviewProgress(keyA, reviewProgress);
    expect(port.call.mock.calls.map(([request]) => request)).toEqual([
      { sessionId: "session-a", op: "desktopSaveRemoteDraft", fields: { message: "远端草稿正文" } },
      { sessionId: "session-a", op: "desktopSaveReviewProgress", fields: { progress: reviewProgress } },
    ]);
    expect(invoke).not.toHaveBeenCalled();

    const other = await openHost(hostB, keyB, "session-b");
    expect(other.draft).toBe("");
    expect(other.remoteReviewProgress).toBeUndefined();
    expect(remoteRepositoryState(keyA)).toBeNull();

    port.open.mockResolvedValueOnce({
      ...opened("session-a2"), preferences: { draft: "远端草稿正文", reviewProgress },
    });
    const reopened = await api.openRepository(keyA, 2);
    expect(reopened.draft).toBe("远端草稿正文");
    expect(reopened.remoteReviewProgress).toEqual(reviewProgress);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("no longer exposes the changes-view review token; remote task tokens stay on the task bridge", async () => {
    await openHost();
    // 改动视图没有审阅标记：前端不再有 repositoryReviewToken，也不会向远端发 reviewToken。
    expect("repositoryReviewToken" in api).toBe(false);
    expect(typeof api.taskReviewToken).toBe("function");
    expect(port.call.mock.calls.some(([request]) => request.op === "reviewToken")).toBe(false);
  });

  it("keeps the SSH clone action bound to the requested host when installation is confirmed", async () => {
    const location = { kind: "ssh" as const, hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv" };
    const provision = { kind: "clone" as const, url: "https://git.example/repo.git", name: "复制 repo" };
    port.open
      .mockResolvedValueOnce({ kind: "install_required", version: "test", size: 1, confirmationId: "signed-offer" })
      .mockResolvedValueOnce(opened("clone-session", snapshot({ root: "/srv/复制 repo" })));
    expect(await openRemoteRepository(location, { provision })).toMatchObject({ kind: "install_required" });
    expect(await openRemoteRepository(location, { provision, allowInstall: true, installConfirmation: "signed-offer" }))
      .toMatchObject({ kind: "opened", path: "/srv/复制 repo" });
    expect(port.open.mock.calls.map(([request]) => request)).toEqual([
      expect.objectContaining({ targetId: hostA.targetId, targetRevision: hostA.targetRevision, path: "/srv", allowInstall: false, provision }),
      expect.objectContaining({ targetId: hostA.targetId, targetRevision: hostA.targetRevision, path: "/srv", allowInstall: true, installConfirmation: "signed-offer", provision }),
    ]);
  });

  it("restores the recent list with host-isolated SSH keys", async () => {
    invoke.mockResolvedValueOnce({
      recent: [{ name: "local", path: "/srv/repo", openedAtMs: 1 }],
      remoteRecent: [
        { name: "A", targetId: hostA.targetId, host: hostA.name, path: "/srv/repo", openedAtMs: 3, projectHostId: "verified-account-a" },
        { name: "B", targetId: hostB.targetId, host: hostB.name, path: "/srv/repo", openedAtMs: 2 },
      ],
    });
    const settings = await api.getSettings();
    expect(settings.recent.map((repo) => repo.path)).toEqual([keyA, keyB, "/srv/repo"]);
    expect(settings.recent[0].projectHostId).toBe("verified-account-a");
  });

  it("recovers an older completed commit without clearing a newer saved SSH draft", async () => {
    port.open.mockResolvedValueOnce({
      ...opened("session-a", snapshot(), { operationId: "previous", op: "commit" }),
      preferences: { draft: "A newer draft" },
    });
    port.recover.mockResolvedValueOnce({
      state: "completed", operationId: "previous", snapshot: snapshot(), draftCleared: false,
    });
    const repository = await api.openRepository(keyA, 1);
    expect(repository.draft).toBe("A newer draft");
    expect(remoteRepositoryState(keyA)?.pending).toBe(false);
    expect(port.write).not.toHaveBeenCalled();
  });

  it("新建仓库失败时远端会话不连坐结束，成功后才结束", async () => {
    await openHost(hostA, keyA, "session-a");
    // 目录不可用：没有切换发生，当前远端仓库必须原样留着。
    invoke.mockRejectedValueOnce({ code: "path_missing", message: "父目录不存在。" });
    await expect(api.createRepository("C:/work/new", 20)).rejects.toMatchObject({ code: "path_missing" });
    expect(port.close).not.toHaveBeenCalled();
    expect(review.end).not.toHaveBeenCalled();
    expect(remoteRepositoryState(keyA)).toMatchObject({ key: keyA, connected: true });

    // 成功即确认要切换：这时才结束远端会话。
    invoke.mockResolvedValueOnce({});
    await api.createRepository("C:/work/new", 21);
    expect(port.close).toHaveBeenCalledWith("session-a");
    expect(remoteRepositoryState(keyA)).toBeNull();
  });

  it("克隆失败不动当前远端会话，成功也不替外壳决定切换", async () => {
    await openHost(hostA, keyA, "session-a");
    invoke.mockRejectedValueOnce({ code: "auth", message: "认证失败。" });
    await expect(
      api.cloneRepository("https://example.invalid/r.git", "C:/work", "r", 22, null),
    ).rejects.toMatchObject({ code: "auth" });
    // 失败时用户还在原远端仓库：连接与审查来源都保留，Cliora 不会收到提前的 cancelled。
    expect(port.close).not.toHaveBeenCalled();
    expect(review.end).not.toHaveBeenCalled();
    expect(remoteRepositoryState(keyA)).not.toBeNull();

    // 成功后仍可能点「在后台继续」：api 不结束会话，等外壳确认切换时再结束。
    invoke.mockResolvedValueOnce({ path: "C:/work/r", opened: { summary: { name: "r", path: "C:/work/r" } } });
    await api.cloneRepository("https://example.invalid/r.git", "C:/work", "r", 23, null);
    expect(port.close).not.toHaveBeenCalled();
    expect(remoteRepositoryState(keyA)).not.toBeNull();

    await api.closeRemoteRepository(keyA);
    expect(port.close).toHaveBeenCalledWith("session-a");
    expect(remoteRepositoryState(keyA)).toBeNull();
  });

  it("切到本机仓库失败时当前远端会话仍是可用的那个", async () => {
    await openHost(hostA, keyA, "session-a");
    invoke.mockRejectedValueOnce({ code: "path_missing", message: "仓库目录不存在。" });
    await expect(api.openRepository("C:/work/missing", 24)).rejects.toMatchObject({ code: "path_missing" });
    expect(port.close).not.toHaveBeenCalled();
    expect(remoteRepositoryState(keyA)).toMatchObject({ key: keyA, connected: true });

    invoke.mockResolvedValueOnce({ summary: { name: "demo", path: "C:/work/demo" }, generation: 4 });
    await api.openRepository("C:/work/demo", 25);
    expect(port.close).toHaveBeenCalledWith("session-a");
    expect(remoteRepositoryState(keyA)).toBeNull();
  });
});

describe("远端文件与终端", () => {
  it("Windows 文件树和搜索走同一个 SSH 响应代次", async () => {
    const root = "C:/工作区/含 空格";
    const key = remoteRepositoryKey(hostA.targetId, root);
    const repository = await openHost(hostA, key, "session-win", snapshot({ root, repo: root }));
    port.call
      .mockResolvedValueOnce({ repo: root, directory: { path: "", generation: 1, entries: [{ path: "中文.md" }] } })
      .mockResolvedValueOnce({ repo: root, search: { generation: 1, hits: [] } })
      .mockResolvedValueOnce({ repo: root, search: { generation: 1, matches: [] } });
    const { generation } = repository;
    await expect(api.repositoryDirectory(key, "", false, generation, 61)).resolves.toMatchObject({ generation });
    await api.repositoryPathSearch(key, "中文", null, false, 50, generation, 62);
    await api.repositoryContentSearch(key, "标记", { kind: "file", path: "中文.md" }, false, 30, generation, 63);
    expect(port.call.mock.calls.map(([request]) => request)).toEqual([
      { sessionId: "session-win", op: "directory", readId: 61, fields: { relative: "", includeIgnored: false } },
      { sessionId: "session-win", op: "pathSearch", readId: 62, fields: { query: "中文", directory: null, includeIgnored: false, limit: 50 } },
      { sessionId: "session-win", op: "contentSearch", readId: 63, fields: { query: "标记", scope: { kind: "file", path: "中文.md" }, includeIgnored: false, limit: 30 } },
    ]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("在 Cliora 会话中保持 Markdown 的来源绑定和图片的取消归属", async () => {
    const openedReview = await openRemoteRepository(
      { kind: "ssh", hostId: hostA.targetId, hostRevision: hostA.targetRevision, path: "/srv/repo" },
      { reviewId: "remote-review", baseline: "c".repeat(40) },
    );
    if (openedReview.kind !== "opened") throw new Error("expected review session");
    const { generation } = openedReview.repository;
    const source = { path: "doc.md", revision: "worktree" };
    port.call
      .mockResolvedValueOnce({ repo: "repo-a", document: { generation: 7, source: { ...source, repository: "repo-a" } } })
      .mockResolvedValueOnce({ repo: "repo-a", resource: { kind: "image", generation: 7 } })
      .mockResolvedValueOnce({ repo: "repo-a", image: { kind: "image", generation: 0 } });
    const doc = await api.repositoryDocument(keyA, source, generation, 70);
    expect(doc.source.repository).toBe(keyA);
    await expect(api.documentResource(keyA, { ...doc.source, path: "资产/a.png" }, generation, 71)).resolves.toMatchObject({ generation });
    await expect(api.documentResource(keyA, { ...doc.source, repository: keyB }, generation, 72)).rejects.toMatchObject({ code: "document_repository" });
    await api.documentRemoteImage("https://example.com/a.png", 73, keyA);
    expect(port.call.mock.calls.map(([request]) => request.op)).toEqual(["document", "documentResource", "documentRemoteImage"]);
    expect(port.call.mock.calls[1][0].fields.source.repository).toBe("repo-a");
    expect(invoke).not.toHaveBeenCalled();
    await api.cancelDocumentResources(73);
    expect(port.cancelReads).toHaveBeenCalledWith("session-a", 73);
  });

  it("文件保存保留版本摘要，并把已确认的编辑冲突和预期回执区分开", async () => {
    const { generation } = await openHost();
    port.call
      .mockResolvedValueOnce({ state: "failed", operationId: "first", code: "edit_conflict", message: "文件在编辑期间已变化" })
      .mockResolvedValueOnce({
        state: "completed", operationId: "second", snapshot: snapshot({ generation: "g2" }),
        edit: { path: "小.txt", text: "next\n", digest: "b".repeat(64), generation: 2 },
      });
    await expect(api.repositoryEditSave(keyA, "小.txt", "a".repeat(64), "draft", generation, 81)).rejects.toMatchObject({ code: "edit_conflict" });
    expect(remoteRepositoryState(keyA)?.pending).toBe(false);
    const saved = await api.repositoryEditSave(keyA, "小.txt", "c".repeat(64), "next\n", generation, 82);
    expect(saved).toMatchObject({ text: "next\n", digest: "b".repeat(64) });
    expect(saved.generation).toBeGreaterThan(generation);
    expect(port.call.mock.calls[1][0]).toEqual({
      sessionId: "session-a", op: "editSave", generation: "g1",
      fields: { path: "小.txt", expectedDigest: "c".repeat(64), content: "next\n" },
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("远端批量删除保留实际部分失败，重复删除不会切成永久模式", async () => {
    const { generation } = await openHost();
    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "delete", snapshot: snapshot({ generation: "g2" }),
      delete: { deleted: ["one.txt"], skipped: [], failures: [{ path: "two.txt", code: "trash_failed", message: "回收站不可用" }] },
    });
    const result = await api.repositoryDeleteEntries(keyA, ["one.txt", "two.txt"], false, generation, 85);
    expect(result.deleted).toEqual(["one.txt"]);
    expect(result.failures).toMatchObject([{ path: "two.txt", code: "trash_failed" }]);
    expect(port.call).toHaveBeenCalledOnce();
    expect(port.call.mock.calls[0][0].fields.permanent).toBe(false);
  });

  it("终端拼接分片输出并在断线后阻止旧会话落到本机终端", async () => {
    const events = deferred<RemoteEventBatch>();
    const disconnected = deferred<RemoteEventBatch>();
    port.events.mockReturnValueOnce(events.promise).mockReturnValueOnce(disconnected.promise);
    port.open.mockResolvedValue({ ...opened(), events: true });
    const repository = await api.openRepository(keyA, 90);
    const remoteTerminal = { repoPath: "repo-a", sessionId: "terminal-5-1", seq: 0, cwd: "/srv/repo", shell: "/bin/sh", running: true };
    port.call
      .mockResolvedValueOnce({ repo: "repo-a", terminal: remoteTerminal })
      .mockResolvedValueOnce({ repo: "repo-a", accepted: true });
    const term = await api.terminalCreate(repository.summary.path);
    expect(term.sessionId).not.toBe(remoteTerminal.sessionId);
    await api.terminalWrite(term.sessionId, "pwd\r");
    expect(port.call.mock.calls[1][0]).toMatchObject({
      sessionId: "session-a", op: "terminalInput", fields: { sessionId: "terminal-5-1", data: "pwd\r" },
    });
    const output = vi.fn();
    const stop = await listenEvent("terminal-output", output);
    try {
      const event = { repo: "repo-a", event: "terminalOutput", sessionId: "terminal-5-1", seq: 1, parts: 2 };
      events.resolve({
        overflow: false, disconnected: false,
        events: [
          { ...event, repo: "alternate-repo", part: 0, data: "别的仓库" },
          { ...event, part: 0, data: "远端" }, { ...event, part: 1, data: "输出" },
        ],
      });
      await vi.waitFor(() => expect(output).toHaveBeenCalledExactlyOnceWith({ sessionId: term.sessionId, seq: 1, data: "远端输出" }));
      disconnected.resolve({ events: [], overflow: false, disconnected: true });
      await vi.waitFor(() => expect(remoteRepositoryState(keyA)?.connected).toBe(false));
      await expect(api.terminalWrite(term.sessionId, "old")).rejects.toMatchObject({ code: "terminal_closed" });
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("事件 IPC 出错时保持仓库连接并允许手动读取", async () => {
    port.events.mockRejectedValueOnce("event command unavailable");
    port.open.mockResolvedValue({ ...opened(), events: true });
    port.call.mockResolvedValueOnce({ repo: "repo-a", directory: { generation: 1, entries: [] } });
    const changed = vi.fn();
    const stop = await listenEvent("repo-changed", changed);
    try {
      const { generation } = await api.openRepository(keyA, 90);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ path: keyA, generation, degraded: true }));
      expect(remoteRepositoryState(keyA)?.connected).toBe(true);
      await expect(api.repositoryDirectory(keyA, "", false, generation, 91)).resolves.toMatchObject({ entries: [] });
    } finally {
      stop();
    }
  });

  it("初始历史差异使用组件默认分页，显式下一页保留大小", async () => {
    const { generation } = await openHost();
    port.call
      .mockResolvedValueOnce({ repo: "repo-a", diff: {} })
      .mockResolvedValueOnce({ repo: "repo-a", compareFileDiff: {} });
    await api.commitFileDiff(keyA, "a".repeat(40), null, "small.txt", generation, 91);
    await api.compareFileDiff(keyA, "a".repeat(40), "b".repeat(40), "small.txt", generation, 92, 50, 100);
    expect(port.call.mock.calls[0][0].fields).not.toHaveProperty("limit");
    expect(port.call.mock.calls[1][0].fields).toMatchObject({ offset: 50, limit: 100 });
  });
});

describe("远端桥接：op 白名单与块级可暂存标记", () => {
  it("白名单与 Rust 侧的 BRIDGE_READ_OPS / BRIDGE_WRITE_OPS 逐项一致", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../src-tauri/src/remote_worktree.rs", import.meta.url), "utf8");
    const declared = (name: string): string[] => {
      const marker = `const ${name}: &[&str] = &[`;
      const start = source.indexOf(marker);
      expect(start, `缺少 ${name}`).toBeGreaterThanOrEqual(0);
      const end = source.indexOf("];", start);
      const block = source.slice(start + marker.length, end);
      return [...block.matchAll(/"([A-Za-z]+)"/g)].map((match) => match[1]);
    };
    expect([...REMOTE_READ_OPS]).toEqual(declared("BRIDGE_READ_OPS"));
    expect([...REMOTE_WRITE_OPS]).toEqual(declared("BRIDGE_WRITE_OPS"));
    expect([...REMOTE_TERMINAL_OPS]).toEqual(declared("TERMINAL_OPS"));
    // 有独立命令的 op 不经桥接，避免同一条能力出现两个入口。
    for (const op of ["open", "status", "diff", "write", "recover"]) {
      expect([...REMOTE_READ_OPS, ...REMOTE_WRITE_OPS]).not.toContain(op);
    }
  });

  it("解析器按远端载荷标记填 stageable，缺省时保持不可暂存", () => {
    const patch = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,3 @@",
      " one",
      "-two",
      "+two!",
      "+three",
      "@@ -9,1 +10,1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");

    const capable = parseRemotePatch(patch, { hunksStageable: true });
    expect(capable.hunks.map((hunk) => hunk.stageable)).toEqual([true, true]);

    const fallback = parseRemotePatch(patch);
    expect(fallback.hunks.map((hunk) => hunk.stageable)).toEqual([false, false]);
    expect(parseRemotePatch(patch, { hunksStageable: false }).hunks[0].stageable).toBe(false);
  });

  it("二进制差异即使被标成可暂存也不给按块写入", () => {
    const binary = parseRemotePatch(
      ["Binary files a/logo.png and b/logo.png differ", ""].join("\n"),
      { hunksStageable: true },
    );
    expect(binary.binary).toBe(true);
    expect(binary.hunks).toEqual([]);
  });
});

describe("后台自动获取让行（本地仓库）", () => {
  type Call = [string, Record<string, unknown> | undefined];
  let fetchHold: { resolve: (value: unknown) => void; reject: (reason: unknown) => void };
  let cancelRejects: unknown;
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    resetBackgroundFetchRounds();
    invoke.mockReset();
    cancelRejects = { code: "cancelled", message: "已取消远程操作。", generation: 6 };
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "fetch_remote" && args?.background) {
        return new Promise((resolve, reject) => {
          fetchHold = { resolve, reject };
        });
      }
      if (command === "cancel_remote") {
        // 后端取消在途的后台获取：获取以 cancelled 结束，代次已推进一格（后端确认是唯一变化才带代次）。
        if (cancelRejects) fetchHold.reject(cancelRejects);
        return undefined;
      }
      return { generation: (args?.generation as number) + 1, committed: true };
    });
  });

  afterEach(() => {
    invoke.mockReset();
    invoke.mockImplementation(async () => ({ ok: true }));
  });

  function calls(): Call[] {
    return invoke.mock.calls as Call[];
  }

  it("提交并推送：先取消后台获取再执行，代次换成获取后的值，不报「正在执行」或「状态已变化」", async () => {
    const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    const report = api.commitAndPush("/repo", "msg", 5, 2);
    await expect(background).rejects.toMatchObject({ code: "cancelled" });
    await expect(report).resolves.toMatchObject({ committed: true });
    expect(calls().map(([command]) => command)).toEqual(["fetch_remote", "cancel_remote", "commit_and_push"]);
    // 只取消后台获取：带 background，后端确认后台获取仍在途才取消，不碰用户自己的远程操作。
    expect(calls()[1][1]).toEqual({ path: "/repo", background: true });
    expect(calls()[2][1]).toMatchObject({ path: "/repo", message: "msg", generation: 6, requestId: 2 });
  });

  it("安全强推：后台获取已完成时沿用获取后的代次，lease 期望值原样带上", async () => {
    cancelRejects = null;
    const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    const pushed = api.forcePushWithLease("/repo", "e".repeat(40), "a".repeat(40), 5, 2);
    await flush();
    // 取消没能打断（例如进程已在收尾）：等获取自己结束，不并发发出强推。
    expect(calls().map(([command]) => command)).toEqual(["fetch_remote", "cancel_remote"]);
    fetchHold.resolve({ generation: 6, fetchedGeneration: 6, branch: null, files: [] });
    // 后端的 fetchedGeneration 不出现在返回给界面的状态里。
    expect(await background).not.toHaveProperty("fetchedGeneration");
    await pushed;
    expect(calls()[2]).toEqual([
      "force_push_with_lease",
      { path: "/repo", expectedOid: "e".repeat(40), expectedHead: "a".repeat(40), generation: 6, requestId: 2 },
    ]);
    // 获取结束后才到达、仍拿着获取前代次的写入同样换代次，不再取消。
    await api.stageFiles("/repo", ["a.txt"], 5, 3);
    expect(calls()[3]).toEqual(["stage_files", { path: "/repo", paths: ["a.txt"], generation: 6, requestId: 3 }]);
    expect(calls().filter(([command]) => command === "cancel_remote")).toHaveLength(1);
  });

  it("只读命令不等待也不取消；代次不是获取前那一格的写入不换代次", async () => {
    const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    await api.refreshStatus("/repo", 5, 2);
    expect(calls().map(([command]) => command)).toEqual(["fetch_remote", "refresh_status"]);
    const stale = api.stageFiles("/repo", ["a.txt"], 4, 3);
    await expect(background).rejects.toMatchObject({ code: "cancelled" });
    await stale;
    expect(calls().at(-1)).toEqual(["stage_files", { path: "/repo", paths: ["a.txt"], generation: 4, requestId: 3 }]);
  });

  it("多个手动写入同时等待时只取消一次，都换成获取后的代次", async () => {
    const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    const first = api.pushBranch("/repo", 5, 2);
    const second = api.stageFiles("/repo", ["a.txt"], 5, 3);
    await expect(background).rejects.toMatchObject({ code: "cancelled" });
    await Promise.all([first, second]);
    expect(calls().filter(([command]) => command === "cancel_remote")).toHaveLength(1);
    expect(calls().filter(([command]) => command !== "fetch_remote" && command !== "cancel_remote").map(([command, args]) => [command, args?.generation]).sort())
      .toEqual([["push_branch", 6], ["stage_files", 6]]);
  });

  it("按引用名合并：等待后台获取结束但不换代次，由代次检查拒绝后重新确认", async () => {
    const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    const merge = api.startMerge("/repo", "origin/main", null, "merge", 5, 2);
    await expect(background).rejects.toMatchObject({ code: "cancelled" });
    await merge;
    expect(calls().at(-1)?.[0]).toBe("start_merge");
    expect(calls().at(-1)?.[1]).toMatchObject({ generation: 5 });
  });

  it("后台获取本轮没有执行（跳过、代次过期）时不替调用方换代次；其他仓库不受影响", async () => {
    const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    await api.stageFiles("/other", ["a.txt"], 5, 2);
    expect(calls().map(([command]) => command)).toEqual(["fetch_remote", "stage_files"]);
    fetchHold.reject({ code: "busy_skipped", message: "跳过", generation: 9 });
    await expect(background).rejects.toMatchObject({ code: "busy_skipped" });
    await api.stageFiles("/repo", ["a.txt"], 5, 3);
    expect(calls().at(-1)?.[1]).toMatchObject({ generation: 5 });
  });

  it("获取带来远程更新时同时发起的提交并推送：获取自身的远程引用写入不发 repo-changed，推送换成获取后的代次并完成", async () => {
    cancelRejects = null;
    const changes: unknown[] = [];
    const stop = await listenEvent("repo-changed", (payload) => changes.push(payload));
    const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    const report = api.commitAndPush("/repo", "msg", 5, 2);
    await flush();
    // 获取写入了新的 origin/feature：后端监听把它归属这次获取，不推进代次、不发事件。
    fetchHold.resolve({ generation: 6, fetchedGeneration: 6, branch: { behind: 1 }, files: [] });
    await background;
    await expect(report).resolves.toMatchObject({ committed: true });
    expect(changes).toEqual([]);
    expect(calls().find(([command]) => command === "commit_and_push")?.[1]).toMatchObject({ generation: 6, requestId: 2 });
    stop();
  });

  it("获取期间外部文件变更（repo-changed）后不换代次：放弃修改与暂存按原代次发送，由后端以 stale 拒绝", async () => {
    const changes: unknown[] = [];
    const stop = await listenEvent("repo-changed", (payload) => changes.push(payload));
    const background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    // 编辑器保存文件：watcher 推进代次并发出 repo-changed。
    tauriListeners.get("repo-changed")?.({ payload: { path: "/repo", generation: 6, degraded: false } });
    expect(changes).toHaveLength(1);
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      // 后端写锁：外部变更后代次已是 7，拿 5（或换算出的 6）来的写入都过期。
      if ((command === "discard_changes" || command === "stage_files") && args?.generation !== 7) {
        throw { code: "stale", message: "仓库状态已变化，请查看刷新后的结果。", generation: 7 };
      }
      return base(command, args);
    });
    const discard = api.discardChanges("/repo", ["a.txt"], true, 5, 2);
    await expect(background).rejects.toMatchObject({ code: "cancelled" });
    await expect(discard).rejects.toMatchObject({ code: "stale" });
    expect(calls().find(([command]) => command === "discard_changes")?.[1]).toMatchObject({ generation: 5 });
    await expect(api.stageFiles("/repo", ["a.txt"], 5, 3)).rejects.toMatchObject({ code: "stale" });
    expect(calls().at(-1)).toEqual(["stage_files", { path: "/repo", paths: ["a.txt"], generation: 5, requestId: 3 }]);
    stop();
  });

  it("后端没有确认获取是唯一变化（缺 fetchedGeneration、读回代次又变了、失败不带代次）时不换代次", async () => {
    cancelRejects = null;
    let background = api.fetchRemote("/repo", 5, 1, null, { background: true });
    await flush();
    fetchHold.resolve({ generation: 7, fetchedGeneration: null, branch: null, files: [] });
    await background;
    await api.stageFiles("/repo", ["a.txt"], 5, 2);
    expect(calls().at(-1)?.[1]).toMatchObject({ generation: 5 });

    background = api.fetchRemote("/repo", 5, 3, null, { background: true });
    await flush();
    // 获取自己推进到 6，但读回状态时代次已是 7：期间有别的变化。
    fetchHold.resolve({ generation: 7, fetchedGeneration: 6, branch: null, files: [] });
    await background;
    await api.stageFiles("/repo", ["a.txt"], 5, 4);
    expect(calls().at(-1)?.[1]).toMatchObject({ generation: 5 });

    background = api.fetchRemote("/repo", 5, 5, null, { background: true });
    await flush();
    fetchHold.reject({ code: "fetch_failed", message: "获取失败" });
    await expect(background).rejects.toMatchObject({ code: "fetch_failed" });
    await api.stageFiles("/repo", ["a.txt"], 5, 6);
    expect(calls().at(-1)?.[1]).toMatchObject({ generation: 5 });
  });

  it("破坏性操作与依赖远程跟踪引用的切换/更新分支：即使获取是唯一变化也只等待、不换代次", async () => {
    const send: Array<[string, (generation: number, requestId: number) => Promise<unknown>]> = [
      ["discard_changes", (generation, id) => api.discardChanges("/repo", ["a.txt"], true, generation, id)],
      ["checkout_commit", (generation, id) => api.checkoutCommit("/repo", "f".repeat(40), generation, id)],
      ["undo_commit", (generation, id) => api.undoCommit("/repo", "f".repeat(40), true, generation, id)],
      ["switch_branch", (generation, id) => api.switchBranch("/repo", "origin/feature", generation, id)],
      ["update_branch", (generation, id) => api.updateBranch("/repo", "feature", generation, id)],
      ["resolve_conflict", (generation, id) => api.resolveConflict("/repo", "a.txt", "ours", null, generation, id)],
      ["pop_stash", (generation, id) => api.popStash("/repo", "f".repeat(40), generation, id)],
      ["apply_stash", (generation, id) => api.applyStash("/repo", "f".repeat(40), generation, id)],
      ["revert_commits", (generation, id) => api.revertCommits("/repo", ["f".repeat(40)], "e".repeat(40), true, generation, id)],
      ["amend_commit", (generation, id) => api.amendCommit("/repo", "e".repeat(40), "msg", false, null, true, generation, id)],
    ];
    let id = 10;
    for (const [command, run] of send) {
      const background = api.fetchRemote("/repo", 5, id++, null, { background: true });
      const pending = run(5, id++);
      await expect(background).rejects.toMatchObject({ code: "cancelled" });
      await pending;
      const sent = calls().filter(([name]) => name === command).at(-1);
      expect(sent?.[1], command).toMatchObject({ generation: 5 });
    }
  });
});

describe("R1–R12 SSH 远端桥接对齐、能力暴露与旧版门禁", () => {
  it("打开远端仓库后向前端暴露 capabilities 与 features，并能按项查询", async () => {
    port.open.mockResolvedValueOnce({
      ...opened("session-cap", snapshot()),
      capabilities: ["open", "status", "resetPreview", "resetBranch", "gitActivityLog"],
      features: ["syncCredential", "mergeSquash", "commitOptions", "historyAdvanced"],
    });
    const repo = await api.openRepository(keyA, 1);
    expect(remoteRepositoryState(repo.summary.path)).toMatchObject({
      capabilities: ["open", "status", "resetPreview", "resetBranch", "gitActivityLog"],
      features: ["syncCredential", "mergeSquash", "commitOptions", "historyAdvanced"],
    });
    expect(remoteHasCapability(keyA, "resetPreview")).toBe(true);
    expect(remoteHasCapability(keyA, "applyPatch")).toBe(false);
    expect(remoteHasFeature(keyA, "commitOptions")).toBe(true);
    expect(remoteHasFeature(keyA, "worktreeModes")).toBe(false);
    expect(remoteHasCapability("/local/repo", "anything")).toBe(true);
    expect(remoteHasFeature("/local/repo", "anything")).toBe(true);
  });

  it("桥接 R1–R8 与 R12 新 op 到远端端口，且不触碰本机 Git", async () => {
    const repo = await openHost();
    let gen = repo.generation;
    const snap2 = snapshot({ generation: "g2" });
    const snap3 = snapshot({ generation: "g3" });
    const snap4 = snapshot({ generation: "g4" });

    // R1 Reset preview & branch
    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      preview: {
        generation: 1, target: "b".repeat(40), targetSummary: "prev", targetAuthorName: "a", targetAuthoredAt: 1,
        headOid: "a".repeat(40), headSummary: "cur", branch: "feature", dropped: [], droppedTruncated: false,
        recovered: [], recoveredTruncated: false, stagedPaths: [], unstagedPaths: [], untrackedPaths: [],
        stagedCount: 0, unstagedCount: 0, untrackedCount: 0, hasDirtyTracked: false, canReset: true, blocker: null, note: "",
      },
    });
    await expect(api.resetPreview(keyA, "b".repeat(40), gen, 1)).resolves.toMatchObject({ generation: gen, target: "b".repeat(40) });
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({ op: "resetPreview", fields: { target: "b".repeat(40) } }));

    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "op-reset", snapshot: snap2,
      reset: { generation: 2, mode: "mixed", previousHead: "a".repeat(40), headOid: "b".repeat(40), branch: "feature", note: "ok", snapshot: {} },
    });
    const resetRes = await api.resetBranch(keyA, "b".repeat(40), "mixed", "feature", "a".repeat(40), false, gen, 2);
    gen = resetRes.generation;
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "resetBranch",
      fields: { target: "b".repeat(40), mode: "mixed", expectedBranch: "feature", expectedHead: "a".repeat(40), confirmDirtyHard: false },
    }));

    // R3 Stash options & stashBranch
    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      stash: { generation: 2, preview: { stagedOnly: true, canSave: true }, records: [], snapshot: {} },
    });
    await api.stashState(keyA, false, gen, 3, { stagedOnly: true, paths: ["small.txt"] });
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "stashState",
      fields: { includeUntracked: false, stagedOnly: true, paths: ["small.txt"] },
    }));

    port.call.mockResolvedValueOnce({
      state: "completed", operationId: "op-stash-br", snapshot: snap3,
      stash: { generation: 3, oid: "c".repeat(40), branch: "from-stash", kept: false, conflicted: false, conflictPaths: [], note: "ok", snapshot: {} },
    });
    const sb = await api.stashBranch(keyA, "c".repeat(40), "from-stash", gen, 4);
    gen = sb.generation;
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "stashBranch", fields: { oid: "c".repeat(40), branchName: "from-stash" },
    }));

    // R4 commitTemplate & commit options
    port.call.mockResolvedValueOnce({ repo: "repo-a", template: { configured: true, content: "feat: " } });
    await expect(api.commitTemplate(keyA, gen, 5)).resolves.toMatchObject({ configured: true, content: "feat: " });

    // 旧版远端对 commitOptions 返回 remote_unsupported 时必须清掉 pending，不卡死在 write_pending。
    port.write.mockRejectedValueOnce({ code: "remote_unsupported", message: "请更新远端组件" });
    await expect(
      api.commitChanges(keyA, "msg", gen, 6, { signoff: true, gpgSign: "default", allowEmpty: false, noVerify: false }),
    ).rejects.toMatchObject({ code: "remote_unsupported" });
    expect(remoteRepositoryState(keyA)?.pending).toBe(false);

    // R5 history advanced + lineHistory (with readId) + resolveRevision + compareFileDiff(asText)
    port.call.mockResolvedValueOnce({ repo: "repo-a", page: { commits: [], hasMore: false, state: "ok" } });
    await api.historyPage(keyA, "fix", 0, gen, 77, { pickaxe: "foo", pickaxeRegex: true, firstParent: true, noMerges: true });
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "history",
      readId: 77,
      fields: expect.objectContaining({ pickaxe: "foo", pickaxeRegex: true, firstParent: true, noMerges: true }),
    }));

    port.call.mockResolvedValueOnce({ repo: "repo-a", lineHistory: { path: "small.txt", startLine: 1, endLine: 5, entries: [], hasMore: false } });
    await api.lineHistory(keyA, "small.txt", 1, 5, "HEAD", 20, gen, 78);
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "lineHistory", readId: 78, fields: { path: "small.txt", startLine: 1, endLine: 5, rev: "HEAD", limit: 20 },
    }));

    port.call.mockResolvedValueOnce({ repo: "repo-a", revision: { input: "HEAD", oid: "a".repeat(40), summary: "s", authorName: "u", authoredAt: 1 } });
    await expect(api.resolveRevision(keyA, "HEAD", gen, 79)).resolves.toMatchObject({ generation: gen, oid: "a".repeat(40) });

    // R6 deleteRemoteTag + worktree prune/lock/unlock
    port.call
      .mockResolvedValueOnce({ state: "completed", operationId: "op-del-tag", snapshot: snap4, credentialNote: "saved" })
      .mockResolvedValueOnce({ repo: "repo-a", tags: { generation: 4, tags: [], snapshot: {} } });
    const tagRes = await api.deleteRemoteTag(keyA, "origin", "v1.0", false, true, gen, 80, { username: "u", password: "p", remember: true });
    gen = tagRes.generation;
    expect(tagRes.snapshot.credentialNote).toBe("saved");

    port.call.mockResolvedValueOnce({ repo: "repo-a", preview: { entries: [], note: "clean" } });
    await expect(api.worktreePrunePreview(keyA, gen, 81)).resolves.toMatchObject({ generation: gen, note: "clean" });

    // R7 exportPatch (with destPath), applyPatchPreview, applyPatch
    port.call.mockResolvedValueOnce({ repo: "repo-a", patch: { patchText: "diff", byteLen: 4, fileCount: 1, note: "ok" } });
    await api.exportPatch(keyA, { kind: "commits", oids: ["a".repeat(40)] }, "/local/out.patch", gen, 82);
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "exportPatch", fields: { source: { kind: "commits", oids: ["a".repeat(40)] }, destPath: "/local/out.patch" },
    }));

    // R8 gitConfigList + R12 gitActivityLog & clearGitActivityLog
    port.call.mockResolvedValueOnce({ repo: "repo-a", config: { hasRepo: true, entries: [] } });
    await expect(api.gitConfigList(keyA, gen, 83)).resolves.toMatchObject({ hasRepo: true, generation: gen });

    port.call.mockResolvedValueOnce({ repo: "repo-a", entries: [{ id: 1, source: "remote", kind: "read", args: ["status"] }] });
    await expect(api.gitActivityLog(keyA)).resolves.toMatchObject([{ id: 1, source: "remote" }]);
    port.call.mockResolvedValueOnce({ repo: "repo-a", cleared: true });
    await api.clearGitActivityLog(keyA);

    // R9 外部工具对 ssh:// 严格 fail-closed，不触碰本机也不走远端 bridge。
    const callCountBefore = port.call.mock.calls.length;
    await expect(api.openExternalTool({ kind: "terminal", repoPath: keyA })).rejects.toMatchObject({ code: "remote_unsupported" });
    expect(port.call.mock.calls.length).toBe(callCountBefore);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("桥接 R1–R4 新 op（暂存切换/历史恢复与对比/Bisect/预览清理）到远端端口，并校对能力门禁与预写拒绝码", async () => {
    port.open.mockResolvedValueOnce({
      ...opened("session-r1r4", snapshot()),
      capabilities: [
        "open",
        "status",
        "branchSwitchWithStash",
        "restoreCommitFilePreview",
        "restoreCommitFile",
        "commitWorktreeFileDiff",
        "bisectState",
        "bisectStart",
        "bisectMark",
        "bisectReset",
        "cleanPreview",
      ],
      features: ["syncCredential"],
    });
    const repo = await api.openRepository(keyA, 1);
    let gen = repo.generation;

    // 能力门禁查询：已声明为 true，旧版缺失（如 cleanUntracked）为 false，本地恒为 true
    expect(remoteHasCapability(keyA, "branchSwitchWithStash")).toBe(true);
    expect(remoteHasCapability(keyA, "bisectStart")).toBe(true);
    expect(remoteHasCapability(keyA, "cleanUntracked")).toBe(false);
    expect(remoteHasCapability("/local/repo", "cleanUntracked")).toBe(true);

    const oidA = "a".repeat(40);
    const oidB = "b".repeat(40);
    const snap2 = snapshot({ generation: "g2", branch: "feat-local" });
    const snap3 = snapshot({ generation: "g3" });
    const snap4 = snapshot({ generation: "g4" });
    const snap5 = snapshot({ generation: "g5" });
    const snap6 = snapshot({ generation: "g6" });
    const snap7 = snapshot({ generation: "g7" });

    // R1: switchBranchWithStash -> branchSwitchWithStash（同步顶层、snapshot 与 branchState 代次）
    port.call.mockResolvedValueOnce({
      state: "completed",
      operationId: "op-sws",
      snapshot: snap2,
      switchWithStash: {
        generation: 99,
        branchState: { generation: 99, branches: [], snapshot: {} },
        snapshot: {},
        stashOid: oidB,
        mode: "apply",
        applied: true,
        kept: true,
        conflicted: false,
        conflictPaths: [],
        note: "ok",
      },
    });
    const sws = await api.switchBranchWithStash(keyA, "origin/feat", "feat-local", "apply", true, gen, 10);
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: "session-r1r4",
        op: "branchSwitchWithStash",
        fields: { name: "origin/feat", trackAsName: "feat-local", mode: "apply", includeUntracked: true },
      }),
    );
    expect(sws.generation).toBeGreaterThan(gen);
    expect(sws.branchState.generation).toBe(sws.generation);
    expect(sws.branchState.snapshot.generation).toBe(sws.generation);
    gen = sws.generation;

    // R2: restoreCommitFilePreview / restoreCommitFile / commitWorktreeFileDiff（relative 映射为 path）
    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      preview: {
        generation: 99,
        commitOid: oidA,
        sourceOid: oidB,
        mode: "before",
        path: "small.txt",
        action: "write",
        worktreeExists: true,
        worktreeDirty: true,
        stagedDirty: false,
        willOverwriteWorktree: true,
        note: "preview",
      },
    });
    await expect(api.restoreCommitFilePreview(keyA, oidA, oidB, "before", "small.txt", gen, 11)).resolves.toMatchObject({
      generation: gen,
      path: "small.txt",
      action: "write",
    });
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "restoreCommitFilePreview",
        readId: 11,
        fields: { commitOid: oidA, parentOid: oidB, mode: "before", path: "small.txt" },
      }),
    );

    port.call.mockResolvedValueOnce({
      state: "completed",
      operationId: "op-restore",
      snapshot: snap3,
      restore: {
        generation: 99,
        commitOid: oidA,
        sourceOid: oidA,
        mode: "at",
        path: "small.txt",
        action: "write",
        note: "restored",
        snapshot: {},
      },
    });
    const restored = await api.restoreCommitFile(keyA, oidA, null, "at", "small.txt", gen, 12);
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "restoreCommitFile",
        fields: { commitOid: oidA, mode: "at", path: "small.txt" },
      }),
    );
    expect(restored.generation).toBeGreaterThan(gen);
    gen = restored.generation;

    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      path: "small.txt",
      diff: { generation: 99, path: "small.txt", staged: false, binary: false, lines: [], hunks: [], additions: 1, deletions: 0, offset: 0, totalLines: 1, complete: true, truncated: false, snapshot: "", summary: "", text: null },
      generation: 99,
    });
    await expect(api.commitWorktreeFileDiff(keyA, oidA, "small.txt", gen, 13, 0, 50, 5, true)).resolves.toMatchObject({
      generation: gen,
      path: "small.txt",
    });
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "commitWorktreeFileDiff",
        readId: 13,
        fields: { commitOid: oidA, path: "small.txt", offset: 0, limit: 50, context: 5, asText: true },
      }),
    );

    // R3: bisectState / bisectStart / bisectMark / bisectReset
    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      bisect: { active: false, generation: 99, goodOids: [], skipOids: [], statusNote: "idle" },
    });
    await expect(api.bisectState(keyA, gen, 14)).resolves.toMatchObject({ active: false, generation: gen });
    expect(port.call).toHaveBeenLastCalledWith(expect.objectContaining({ op: "bisectState", readId: 14 }));

    port.call.mockResolvedValueOnce({
      state: "completed",
      operationId: "op-bstart",
      snapshot: snap4,
      bisect: {
        generation: 99,
        bisectState: { active: true, generation: 99, badOid: oidA, goodOids: [oidB], skipOids: [], statusNote: "started" },
        snapshot: {},
        note: "started",
      },
    });
    const bStart = await api.bisectStart(keyA, oidA, oidB, gen, 15);
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "bisectStart", fields: { badRev: oidA, goodRev: oidB } }),
    );
    expect(bStart.bisectState.generation).toBe(bStart.generation);
    gen = bStart.generation;

    port.call.mockResolvedValueOnce({
      state: "completed",
      operationId: "op-bmark",
      snapshot: snap5,
      bisect: {
        generation: 99,
        bisectState: { active: true, generation: 99, badOid: oidA, goodOids: [oidB], skipOids: [oidA], statusNote: "marked" },
        snapshot: {},
        note: "marked",
      },
    });
    const bMark = await api.bisectMark(keyA, "skip", oidA, gen, 16);
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "bisectMark", fields: { verdict: "skip", oid: oidA } }),
    );
    gen = bMark.generation;

    port.call.mockResolvedValueOnce({
      state: "completed",
      operationId: "op-breset",
      snapshot: snap6,
      bisect: {
        generation: 99,
        bisectState: { active: false, generation: 99, goodOids: [], skipOids: [], statusNote: "reset" },
        snapshot: {},
        note: "reset",
      },
    });
    const bReset = await api.bisectReset(keyA, true, gen, 17);
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "bisectReset", fields: { confirmDirty: true } }),
    );
    gen = bReset.generation;

    // R4: cleanPreview / cleanUntracked
    port.call.mockResolvedValueOnce({
      repo: "repo-a",
      preview: {
        generation: 99,
        includeDirectories: true,
        includeIgnored: false,
        entries: [{ path: "new.txt", isDir: false, ignored: false }],
        totalCount: 1,
        truncated: false,
        note: "1 item",
      },
    });
    await expect(api.cleanPreview(keyA, true, false, gen, 18)).resolves.toMatchObject({
      generation: gen,
      totalCount: 1,
    });
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "cleanPreview",
        readId: 18,
        fields: { includeDirectories: true, includeIgnored: false },
      }),
    );

    port.call.mockResolvedValueOnce({
      state: "completed",
      operationId: "op-clean",
      snapshot: snap7,
      clean: { generation: 99, removedPaths: ["new.txt"], note: "cleaned", snapshot: {} },
    });
    const cleaned = await api.cleanUntracked(keyA, ["new.txt"], true, false, gen, 19);
    expect(port.call).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "cleanUntracked",
        fields: { paths: ["new.txt"], includeDirectories: true, includeIgnored: false },
      }),
    );
    gen = cleaned.generation;

    // 预写拒绝码（如 bisect_dirty / restore_no_parent / clean_empty / switch_blocked_operation）清除 pending，不卡死在 write_pending
    for (const code of ["bisect_dirty", "restore_no_parent", "clean_empty", "switch_blocked_operation"]) {
      port.call.mockRejectedValueOnce({ code, message: `预写拒绝：${code}` });
      await expect(api.cleanUntracked(keyA, ["new.txt"], false, false, gen, 20)).rejects.toMatchObject({ code });
      expect(remoteRepositoryState(keyA)?.pending, code).toBe(false);
    }

    // 远端仓库绝不落回本机 invoke
    expect(invoke).not.toHaveBeenCalled();
  });

  it("R1–R4 后台获取保护：新只读命令不等待取消，新破坏性写命令等待但不换代次", async () => {
    resetBackgroundFetchRounds();
    const fetchHold = deferred<unknown>();
    const recorded: Array<[string, Record<string, unknown> | undefined]> = [];
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      recorded.push([command, args]);
      if (command === "fetch_remote") return fetchHold.promise;
      if (command === "cancel_remote") {
        fetchHold.reject({ code: "cancelled", message: "已取消", generation: 6 });
        return undefined;
      }
      return { ok: true };
    });

    // 只读命令在后台获取在途时直接放行，不触发 cancel_remote
    const bgRead = api.fetchRemote("/repo", 5, 1, null, { background: true });
    await api.bisectState("/repo", 5, 2);
    await api.cleanPreview("/repo", false, false, 5, 3);
    await api.restoreCommitFilePreview("/repo", "a".repeat(40), null, "at", "a.txt", 5, 4);
    await api.commitWorktreeFileDiff("/repo", "a".repeat(40), "a.txt", 5, 5);
    expect(recorded.filter(([cmd]) => cmd === "cancel_remote")).toHaveLength(0);
    fetchHold.resolve({ generation: 6, fetchedGeneration: 6, branch: null, files: [] });
    await bgRead;

    // 写命令等待后台获取结束但不换代次（保持原 generation = 5）
    const writes: Array<[string, (generation: number, id: number) => Promise<unknown>]> = [
      ["switch_branch_with_stash", (g, id) => api.switchBranchWithStash("/repo", "main", null, "keep", false, g, id)],
      ["restore_commit_file", (g, id) => api.restoreCommitFile("/repo", "a".repeat(40), null, "at", "a.txt", g, id)],
      ["bisect_start", (g, id) => api.bisectStart("/repo", "HEAD", "a".repeat(40), g, id)],
      ["bisect_mark", (g, id) => api.bisectMark("/repo", "good", null, g, id)],
      ["bisect_reset", (g, id) => api.bisectReset("/repo", false, g, id)],
      ["clean_untracked", (g, id) => api.cleanUntracked("/repo", ["a.txt"], false, false, g, id)],
    ];
    let seq = 20;
    for (const [cmd, run] of writes) {
      let currentHold = deferred<unknown>();
      invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
        recorded.push([command, args]);
        if (command === "fetch_remote") return currentHold.promise;
        if (command === "cancel_remote") {
          currentHold.reject({ code: "cancelled", message: "已取消", generation: 6 });
          return undefined;
        }
        return { ok: true };
      });
      const bg = api.fetchRemote("/repo", 5, seq++, null, { background: true });
      const op = run(5, seq++);
      await expect(bg).rejects.toMatchObject({ code: "cancelled" });
      await op;
      const last = recorded.filter(([name]) => name === cmd).at(-1);
      expect(last?.[1], cmd).toMatchObject({ generation: 5 });
    }
    resetBackgroundFetchRounds();
  });
});
