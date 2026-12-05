import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeError } from "../src/lib/errors";
import type { DiffLine, DiffResponse, FileChange, StatusSnapshot } from "../src/lib/types";

/* 同步就地登录（R5）的 App 级夹具：真实 api 由 vi.mock 顶替。 */
const repoPath = "C:/work/demo";

const branch = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: "a".repeat(40),
  upstream: "origin/main",
  ahead: 1,
  behind: 0,
  liveRemoteChecked: true,
  remoteCheckedAtMs: 1,
  remoteCheckStale: false,
};

function change(path: string, staged: FileChange["staged"], unstaged: FileChange["unstaged"]): FileChange {
  return { path, originalPath: null, staged, unstaged, untracked: false, unmerged: false };
}

const changes: FileChange[] = [change("src/App.svelte", "modified", "none")];
const snapshot: StatusSnapshot = { generation: 4, branch, files: changes };

const discardPreview = {
  generation: 4,
  wrote: false,
  boundary: "取消不写入。",
  snapshot,
  files: [
    {
      path: "src/App.svelte",
      originalPath: null,
      staged: "modified" as const,
      unstaged: "none" as const,
      untracked: false,
      impact: "已暂存的修改会回到当前提交。",
      recovery: "放弃后 Git 不保留这份未提交内容。",
    },
  ],
};

function diffFor(path: string, staged: boolean): DiffResponse {
  const lines: DiffLine[] = Array.from({ length: 6 }, (_, index) => ({
    kind: "context" as const,
    text: ` row-${index}`,
    oldNo: index + 1,
    newNo: index + 1,
    hunkIndex: 0,
  }));
  return {
    generation: 4,
    path,
    staged,
    binary: false,
    text: null,
    summary: "6 行上下文。",
    additions: 0,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,6 +1,6 @@", complete: true, stageable: true, startLine: 0, lineCount: lines.length }],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  openRepository: vi.fn(),
  refreshStatus: vi.fn(),
  loadDiff: vi.fn(),
  commitChanges: vi.fn(),
  commitAndPush: vi.fn(),
  fetchRemote: vi.fn(),
  pushBranch: vi.fn(),
  pushToRemote: vi.fn(),
  pullFastForward: vi.fn(),
  publishBranch: vi.fn(),
  forcePushPreview: vi.fn(),
  forcePushWithLease: vi.fn(),
  discardChanges: vi.fn(),
  addRepository: vi.fn(),
  mergeSession: vi.fn(),
  remoteState: vi.fn(),
  saveDraft: vi.fn(),
  setTheme: vi.fn(),
  setPanelWidths: vi.fn(),
  cancelReads: vi.fn(),
  measureProbe: vi.fn(),
  listenEvent: vi.fn(),
  pickDirectory: vi.fn(),
  pickFile: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: { ...mocks },
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";
import ForcePushDialog from "../src/lib/components/ForcePushDialog.svelte";

async function openRepo() {
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
  await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
}

const diffRows = () => document.querySelectorAll("[data-diff-row]").length;
const refreshingStatus = () => document.querySelector('[data-refreshing="true"]');

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: {
      available: true,
      path: "git",
      version: "2.49.0",
      overridden: false,
      belowBaseline: false,
      message: "Git 2.49.0 可用",
    },
    recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
    settingsWarning: null,
  });
  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.pickFile.mockResolvedValue(null);
  mocks.openRepository.mockResolvedValue({
    summary: { name: "demo", path: repoPath },
    generation: 4,
    snapshot,
    draft: "",
    watchDegraded: false,
  });
  mocks.refreshStatus.mockResolvedValue(snapshot);
  mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => diffFor(path, staged));
  mocks.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: branch.headOid,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot,
  });
  mocks.remoteState.mockResolvedValue({ generation: 4, remotes: [], snapshot });
  mocks.saveDraft.mockResolvedValue(undefined);
  mocks.setTheme.mockResolvedValue(undefined);
  mocks.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
  mocks.cancelReads.mockResolvedValue(undefined);
  mocks.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
});

afterEach(() => cleanup());

const target = { scheme: "https" as const, host: "git.example.com" };
const authFailure = { code: "auth", message: "认证失败。", generation: 4, authTarget: target };

async function startPush() {
  await fireEvent.click(screen.getByRole("button", { name: /^同步/ }));
  await fireEvent.click(await screen.findByRole("menuitem", { name: /^推送/ }));
}

function loginDialog(): HTMLElement {
  const node = document.querySelector<HTMLElement>("[data-sync-auth]");
  expect(node, "同步认证失败要弹出就地登录").toBeTruthy();
  return node!.closest<HTMLElement>("[role=dialog]") ?? node!;
}

async function fillLogin(user: string, password: string) {
  await fireEvent.input(document.querySelector<HTMLInputElement>("#sync-auth-user")!, { target: { value: user } });
  await fireEvent.input(document.querySelector<HTMLInputElement>("#sync-auth-password")!, { target: { value: password } });
}

const submitButton = () => screen.getByRole("button", { name: "登录并重试" }) as HTMLButtonElement;

describe("authTarget 解析", () => {
  it("只保留 HTTP(S) 协议与不含路径或用户信息的主机", () => {
    expect(normalizeError(authFailure).authTarget).toEqual(target);
    expect(normalizeError(JSON.stringify(authFailure)).authTarget).toEqual(target);
    expect(normalizeError({ ...authFailure, authTarget: { scheme: "ssh", host: "h" } }).authTarget).toBeUndefined();
    expect(normalizeError({ ...authFailure, authTarget: { scheme: "https", host: "u@h" } }).authTarget).toBeUndefined();
    expect(normalizeError({ ...authFailure, authTarget: { scheme: "https", host: "h/a" } }).authTarget).toBeUndefined();
    expect(normalizeError({ code: "auth", message: "x" })).not.toHaveProperty("authTarget");
  });
});

describe("同步时就地登录", () => {
  it("推送认证失败弹出登录窗，提交后带凭据只重试同一操作一次", async () => {
    let finishRetry: (value: StatusSnapshot) => void = () => {};
    mocks.pushBranch
      .mockRejectedValueOnce(authFailure)
      .mockImplementationOnce(() => new Promise((resolve) => (finishRetry = resolve)));
    render(App);
    await openRepo();
    await startPush();

    await waitFor(() => loginDialog());
    expect(loginDialog().textContent).toContain("git.example.com");
    expect(document.querySelector(".toast.error"), "登录窗接手，不再弹失败通知").toBeNull();
    expect(submitButton().disabled, "没填用户名密码不能提交").toBe(true);

    await fillLogin(" alice ", "tok-1");
    const remember = loginDialog().querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(remember.checked, "保存到凭据助手默认不勾选").toBe(false);
    await fireEvent.click(remember);
    expect(submitButton().disabled).toBe(false);
    const first = fireEvent.click(submitButton());
    const second = fireEvent.click(submitButton());
    await Promise.all([first, second]);
    await waitFor(() => expect(mocks.pushBranch).toHaveBeenCalledTimes(2));
    expect(submitButton().disabled, "重试在途不能重复提交").toBe(true);
    expect(mocks.pushBranch.mock.calls[1][0]).toBe(repoPath);
    expect(mocks.pushBranch.mock.calls[1][3]).toEqual({ username: "alice", password: "tok-1", remember: true, target });
    // 第一次推送不带凭据，调用形状与以前一致。
    expect(mocks.pushBranch.mock.calls[0]).toHaveLength(3);

    finishRetry({
      ...snapshot,
      generation: 6,
      branch: { ...branch, ahead: 0 },
      credentialNote: "没有检测到 Git 凭据助手（credential.helper），凭据未保存。",
    });
    await waitFor(() => expect(document.querySelector("[data-sync-auth]")).toBeNull());
    expect(mocks.pushBranch).toHaveBeenCalledTimes(2);
    // 如实转述后端的保存结果，而不是笼统地说「已交给凭据助手」。
    await waitFor(() => expect(document.body.textContent).toContain("凭据未保存"));
  });

  it("凭据被拒绝时保留登录窗并说明原因，再次提交成功后关闭", async () => {
    mocks.pushBranch
      .mockRejectedValueOnce(authFailure)
      .mockRejectedValueOnce({ ...authFailure, message: "服务器没有接受这组用户名和密码（或访问令牌）。" })
      .mockResolvedValueOnce({ ...snapshot, generation: 7 });
    render(App);
    await openRepo();
    await startPush();
    await waitFor(() => loginDialog());

    await fillLogin("alice", "wrong");
    await fireEvent.click(submitButton());
    await waitFor(() => expect(loginDialog().textContent).toContain("服务器没有接受这组用户名和密码"));
    expect(document.querySelector<HTMLInputElement>("#sync-auth-user")!.value, "用户名保留").toBe("alice");
    expect(document.querySelector<HTMLInputElement>("#sync-auth-password")!.value, "被拒绝后清空密码").toBe("");
    expect(loginDialog().querySelector(".callout.error"), "改成错误样式").toBeTruthy();
    expect(document.querySelector(".toast.error"), "被拒绝的重试不弹失败通知").toBeNull();

    await fillLogin("alice", "right");
    await fireEvent.click(submitButton());
    await waitFor(() => expect(document.querySelector("[data-sync-auth]")).toBeNull());
    expect(mocks.pushBranch).toHaveBeenCalledTimes(3);
    expect(mocks.pushBranch.mock.calls[2][3]).toMatchObject({ password: "right", target });
  });

  it("取消登录不重试；重试遇到其他失败时关闭登录窗并照常说明", async () => {
    mocks.fetchRemote
      .mockRejectedValueOnce({ ...authFailure })
      .mockRejectedValueOnce({ ...authFailure })
      .mockRejectedValueOnce({ code: "network", message: "远程不可达。" });
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^同步/ }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /获取更新/ }));
    await waitFor(() => loginDialog());
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(document.querySelector("[data-sync-auth]")).toBeNull());
    expect(mocks.fetchRemote).toHaveBeenCalledTimes(1);

    await fireEvent.click(screen.getByRole("button", { name: /^同步/ }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /获取更新/ }));
    await waitFor(() => loginDialog());
    await fillLogin("alice", "tok");
    await fireEvent.click(submitButton());
    await waitFor(() => expect(document.querySelector("[data-sync-auth]")).toBeNull());
    await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("远程不可达"));
    expect(mocks.fetchRemote).toHaveBeenCalledTimes(3);
    expect(mocks.fetchRemote.mock.calls[2][3]).toMatchObject({ username: "alice", target });
  });

  it("带凭据后权限不足（permission）：关闭登录窗，保留原文说明，不再要求登录", async () => {
    mocks.pushBranch
      .mockRejectedValueOnce(authFailure)
      .mockRejectedValueOnce({ code: "permission", message: "远程拒绝访问。 remote: You do not have permission to push" });
    render(App);
    await openRepo();
    await startPush();
    await waitFor(() => loginDialog());
    await fillLogin("alice", "tok");
    await fireEvent.click(submitButton());
    await waitFor(() => expect(document.querySelector("[data-sync-auth]")).toBeNull());
    await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("You do not have permission"));
    expect(mocks.pushBranch).toHaveBeenCalledTimes(2);
  });

  it("远端组件不支持同步凭据：关闭登录窗并提示更新远端组件，不反复要求登录", async () => {
    mocks.fetchRemote
      .mockRejectedValueOnce(authFailure)
      .mockRejectedValueOnce({ code: "remote_unsupported", message: "当前远端组件不支持在同步时登录，没有执行。请更新远端组件后重试。" });
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^同步/ }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /获取更新/ }));
    await waitFor(() => loginDialog());
    await fillLogin("alice", "tok");
    await fireEvent.click(submitButton());
    await waitFor(() => expect(document.querySelector("[data-sync-auth]")).toBeNull());
    await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("更新远端组件"));
    expect(mocks.fetchRemote).toHaveBeenCalledTimes(2);
  });

  it("推送到全部远程跨两台主机：分别登录，已推送的远程不重做，不会来回循环", async () => {
    const other = { scheme: "https" as const, host: "mirror.example.com" };
    mocks.remoteState.mockResolvedValue({
      generation: 4,
      remotes: [
        { name: "origin", fetchUrl: "https://git.example.com/a.git", pushUrl: "https://git.example.com/a.git" },
        { name: "mirror", fetchUrl: "https://mirror.example.com/a.git", pushUrl: "https://mirror.example.com/a.git" },
      ],
      snapshot,
    });
    mocks.pushBranch
      .mockRejectedValueOnce(authFailure)
      .mockResolvedValueOnce({ ...snapshot, generation: 6 });
    mocks.pushToRemote
      .mockRejectedValueOnce({ code: "auth", message: "认证失败。", generation: 7, authTarget: other })
      .mockResolvedValueOnce({ ...snapshot, generation: 8 });
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^同步/ }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /推送到全部 2 个远程/ }));
    await waitFor(() => loginDialog());
    expect(loginDialog().textContent).toContain("git.example.com");

    await fillLogin("alice", "tok-a");
    await fireEvent.click(submitButton());
    await waitFor(() => expect(loginDialog().textContent).toContain("mirror.example.com 也需要登录"));
    expect(mocks.pushToRemote.mock.calls[0][1]).toBe("mirror");

    await fillLogin("bob", "tok-b");
    await fireEvent.click(submitButton());
    await waitFor(() => expect(document.querySelector("[data-sync-auth]")).toBeNull());
    expect(mocks.pushBranch, "已推送的 origin 不重做").toHaveBeenCalledTimes(2);
    expect(mocks.pushToRemote).toHaveBeenCalledTimes(2);
    expect(mocks.pushToRemote.mock.calls[1][4]).toMatchObject({ username: "bob", target: other });
  });

  it("SSH 认证失败没有可登录目标：不弹登录，照常说明", async () => {
    mocks.pushBranch.mockRejectedValueOnce({ code: "auth", message: "认证失败。请在 SSH agent 中准备可用凭据后重试。" });
    render(App);
    await openRepo();
    await startPush();
    await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("SSH agent"));
    expect(document.querySelector("[data-sync-auth]")).toBeNull();
    expect(mocks.pushBranch).toHaveBeenCalledTimes(1);
  });
});

describe("安全强推的就地登录", () => {
  it("认证失败交给外壳登录，重试用同一期望值、失败后的最新 generation 并带上凭据；再次被拒交回登录窗", async () => {
    const expectedOid = "e".repeat(40);
    mocks.forcePushPreview.mockResolvedValue({
      generation: 5, branch: "main", upstream: "origin/main", remote: "origin", remoteRef: "refs/heads/main",
      expectedOid, headOid: "a".repeat(40), overwritten: [], overwrittenTruncated: false, pushing: [], pushingTruncated: false,
    });
    const rejected = { code: "auth", message: "服务器没有接受这组用户名和密码（或访问令牌）。", authTarget: target };
    // 首次尝试是一次写入：失败后 generation 前进到 6；带凭据被拒后再前进到 7。
    mocks.forcePushWithLease
      .mockRejectedValueOnce({ ...authFailure, generation: 6 })
      .mockRejectedValueOnce({ ...rejected, generation: 7 })
      .mockResolvedValueOnce({ ...snapshot, generation: 8 });
    const onDone = vi.fn();
    let retry: ((credential: import("../src/lib/types").HttpCredential) => Promise<unknown>) | null = null;
    const onAuthRequired = vi.fn((_failure: unknown, _action: string, next: typeof retry) => {
      retry = next;
      return true;
    });
    const opened = {
      summary: { name: "demo", path: repoPath }, generation: 4, snapshot, draft: "", watchDegraded: false,
    };
    render(ForcePushDialog, { props: { opened, disabled: false, nextId: () => 7, onClose: vi.fn(), onDone, onAuthRequired } });
    const confirm = await screen.findByRole("button", { name: "确认强制推送" });
    await fireEvent.click(confirm);
    await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
    expect(onAuthRequired.mock.calls[0][0]).toMatchObject({ code: "auth", authTarget: target });
    expect(onAuthRequired.mock.calls[0][1]).toBe("强制推送");
    const headOid = "a".repeat(40);
    expect(mocks.forcePushWithLease.mock.calls[0]).toEqual([repoPath, expectedOid, headOid, 5, 7]);

    const credential = { username: "alice", password: "bad", remember: false, target };
    await expect(retry!(credential)).resolves.toMatchObject({ code: "auth", message: rejected.message });
    // 不能沿用预览的 generation 5：那会被判为过期，登录后永远推不出去。
    // 登录重试换成最新 generation，但仍带预览时的本地 HEAD：HEAD 变了后端会以 stale_preview 拒绝。
    expect(mocks.forcePushWithLease.mock.calls[1]).toEqual([repoPath, expectedOid, headOid, 6, 7, credential]);
    expect(onDone).not.toHaveBeenCalled();

    await expect(retry!({ ...credential, password: "good" })).resolves.toBeNull();
    expect(mocks.forcePushWithLease.mock.calls[2]).toEqual([repoPath, expectedOid, headOid, 7, 7, { ...credential, password: "good" }]);
    expect(onDone).toHaveBeenCalledWith({ ...snapshot, generation: 8 });
    expect(onAuthRequired, "重试被拒不再次弹出新的登录").toHaveBeenCalledTimes(1);
  });
});
