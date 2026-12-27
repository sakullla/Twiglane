import { tick } from "svelte";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { AppFailure, HttpCredential, OpenedRepository } from "../src/lib/types";

const tagState = vi.hoisted(() => vi.fn());
const createTag = vi.hoisted(() => vi.fn());
const deleteTag = vi.hoisted(() => vi.fn());
const deleteRemoteTag = vi.hoisted(() => vi.fn());
const pushTag = vi.hoisted(() => vi.fn());
const tagRemoteState = vi.hoisted(() => vi.fn());
const remoteState = vi.hoisted(() => vi.fn());
const tagRange = vi.hoisted(() => vi.fn());
const compareFiles = vi.hoisted(() => vi.fn());
const resolveRevision = vi.hoisted(() => vi.fn());
const tagMove = vi.hoisted(() => vi.fn());
const tagPushForce = vi.hoisted(() => vi.fn());
const tagFetch = vi.hoisted(() => vi.fn());
const checkoutCommit = vi.hoisted(() => vi.fn());
const createBranchFrom = vi.hoisted(() => vi.fn());

/**
 * 可变的 api 替身：compareFilesPage / tagVerify 默认不提供（与旧后端一致，原有用例走 compareFiles、不自动验证），
 * 新用例按需挂上再移除。
 */
const apiMock = vi.hoisted(
  () =>
    ({}) as Record<string, unknown>,
);

vi.mock("../src/lib/api", () => {
  Object.assign(apiMock, {
    tagState,
    tagRemoteState,
    createTag,
    deleteTag,
    deleteRemoteTag,
    pushTag,
    remoteState,
    tagRange,
    compareFiles,
    resolveRevision,
    tagMove,
    tagPushForce,
    tagFetch,
    checkoutCommit,
    createBranchFrom,
  });
  return { api: apiMock };
});

import TagManager from "../src/lib/components/TagManager.svelte";

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 3,
  snapshot: {
    generation: 3,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      liveRemoteChecked: true,
      remoteCheckedAtMs: 1,
      remoteCheckStale: false,
    },
    files: [],
  },
  draft: "",
  watchDegraded: false,
};

const existing = {
  name: "v1.0.0",
  targetOid: "a".repeat(40),
  message: "release",
  createdAt: 1_700_000_000,
};

function renderTags(onOpenHistory = vi.fn()) {
  const props = {
    opened,
    disabled: false,
    onBusy: vi.fn(),
    onSnapshot: vi.fn(),
    onFailure: vi.fn(),
    onNotice: vi.fn(),
    onOpenHistory,
    nextId: () => 7,
  };
  render(TagManager, { props });
  return props;
}

function statusOf(name: string): string | null {
  const row = screen.getByText(name).closest(".tag-row");
  return row?.querySelector("[data-remote-status]")?.textContent ?? null;
}

function mountTags(extra: Record<string, unknown> = {}) {
  return render(TagManager, {
    props: {
      opened,
      disabled: false,
      onBusy: vi.fn(),
      onSnapshot: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onOpenHistory: vi.fn(),
      nextId: () => 7,
      ...extra,
    },
  });
}

const T = 1_700_000_000;

/** 列表按版本从新到旧：v2.0.0 是附注标签，v1.0.0 是轻量标签（上一个标签）。 */
const annotatedTag = {
  name: "v2.0.0",
  targetOid: "b".repeat(40),
  message: "second release",
  createdAt: T + 200,
  annotated: true,
  signed: false,
  tagger: "Alice",
  taggedAt: T + 200,
  body: "",
  commitSubject: "feat: second",
  commitAuthor: "Bob",
  committedAt: T + 100,
};

const lightweightTag = {
  name: "v1.0.0",
  targetOid: "a".repeat(40),
  message: "",
  createdAt: T,
  annotated: false,
  signed: false,
  tagger: null,
  taggedAt: null,
  body: "",
  commitSubject: "chore: init",
  commitAuthor: "Bob",
  committedAt: T,
};

function commit(oid: string, summary: string) {
  return { oid, parents: [], summary, authorName: "Bob", authorEmail: "bob@example.com", authoredAt: T, labels: [] };
}

function rangeOf(headOid: string, baseOid: string | null, commits = [commit(headOid, `commit ${headOid.slice(0, 1)}`)], extra: Record<string, unknown> = {}) {
  return { generation: 3, headOid, baseOid, total: commits.length, offset: 0, pageSize: 100, hasMore: false, commits, inCurrentBranch: true, ...extra };
}

function mountPlainPane(extra: Record<string, unknown> = {}) {
  const props = {
    opened,
    disabled: false,
    onBusy: vi.fn(),
    onSnapshot: vi.fn(),
    onFailure: vi.fn(),
    onNotice: vi.fn(),
    onOpenHistory: vi.fn(),
    nextId: () => 7,
    layout: "pane" as const,
    ...extra,
  };
  const view = render(TagManager, { props });
  return { props, view };
}

const detail = () => document.querySelector<HTMLElement>("[data-tag-detail]")!;
const heading = () => within(detail()).getByRole("heading", { level: 2 });
const rowOf = (name: string) => document.querySelector<HTMLElement>(`[data-tag-row="${name}"]`)!;

async function plainListReady(count = 2) {
  const list = await screen.findByRole("listbox", { name: "标签" });
  await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(count));
  return list;
}

const diverged = { ...lightweightTag, name: "v3.0.0", targetOid: "c".repeat(40) };
const unpushedA = { ...annotatedTag, name: "v5.0.0", targetOid: "e".repeat(40) };
const unpushedB = { ...annotatedTag, name: "v4.0.0", targetOid: "d".repeat(40) };
const filterButton = (id: string) => document.querySelector<HTMLButtonElement>(`[data-tag-filter="${id}"]`)!;

function mk(name: string, oid: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    targetOid: oid,
    objectOid: oid,
    message: "",
    createdAt: T,
    annotated: false,
    signed: false,
    tagger: null,
    taggedAt: null,
    body: "",
    commitSubject: `subject ${name}`,
    commitAuthor: "Bob",
    committedAt: T,
    ...extra,
  };
}

const v3 = mk("v3.0.0", "c".repeat(40), { createdAt: T + 300, committedAt: T + 300 });
const v2 = mk("v2.0.0", "b".repeat(40), { createdAt: T + 200, committedAt: T + 200 });
const v1 = mk("v1.0.0", "a".repeat(40), { createdAt: T + 100, committedAt: T + 100 });
const stateOf = (tags: unknown[], generation = 3) => ({ generation, tags, snapshot: { ...opened.snapshot, generation } });

function mountPane(extra: Record<string, unknown> = {}) {
  const props = {
    opened,
    disabled: false,
    onBusy: vi.fn(),
    onSnapshot: vi.fn(),
    onFailure: vi.fn(),
    onNotice: vi.fn(),
    onOpenHistory: vi.fn(),
    nextId: () => 7,
    layout: "pane" as const,
    ...extra,
  };
  const view = render(TagManager, { props });
  return { props, view };
}

function mountDialog(extra: Record<string, unknown> = {}) {
  return mountPane({ layout: "dialog", ...extra });
}

async function listReady(count = 3) {
  const list = await screen.findByRole("listbox", { name: "标签" });
  await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(count));
  return list;
}

/** 标签窗口：只有一个标签。 */
function prepareDialog() {
  tagState.mockReset();
  createTag.mockReset();
  deleteTag.mockReset();
  pushTag.mockReset();
  tagRemoteState.mockReset();
  tagRemoteState.mockResolvedValue([]);
  tagState.mockResolvedValue({ generation: 3, tags: [existing], snapshot: opened.snapshot });
}

/** 标签视图：两个标签及其提交区间。 */
function preparePane() {
  tagState.mockReset();
  createTag.mockReset();
  deleteTag.mockReset();
  deleteRemoteTag.mockReset();
  pushTag.mockReset();
  tagRemoteState.mockReset();
  tagRange.mockReset();
  compareFiles.mockReset();
  resolveRevision.mockReset();
  tagRemoteState.mockResolvedValue([{ name: "v1.0.0", oid: "a".repeat(40) }]);
  remoteState.mockReset();
  remoteState.mockResolvedValue({ remotes: [{ name: "origin" }] });
  tagState.mockResolvedValue({ generation: 3, tags: [annotatedTag, lightweightTag], snapshot: opened.snapshot });
  tagRange.mockImplementation(async (_path: string, headOid: string, baseOid: string | null) => rangeOf(headOid, baseOid));
  compareFiles.mockResolvedValue({
    generation: 3,
    base: "a".repeat(40),
    head: "b".repeat(40),
    files: [{ path: "src/main.ts", originalPath: null, status: "modified", additions: 4, deletions: 1 }],
  });
  resolveRevision.mockResolvedValue({ generation: 3, input: "HEAD", oid: "a".repeat(40), summary: "head commit", authorName: "Bob", authoredAt: T });
}

/** 标签视图：未推送与远程不同的标签。 */
function prepareUnpushedTags() {
  tagState.mockResolvedValue({ generation: 3, tags: [unpushedA, unpushedB, diverged, lightweightTag], snapshot: opened.snapshot });
  tagRemoteState.mockResolvedValue([
    { name: "v1.0.0", oid: "a".repeat(40) },
    { name: "v3.0.0", oid: "f".repeat(40) },
  ]);
}

/** 标签视图：三个本地标签与一个仅远程标签。 */
function prepareTagBatch() {
  for (const mock of [tagState, createTag, deleteTag, deleteRemoteTag, pushTag, tagRemoteState, remoteState, tagRange, compareFiles, resolveRevision, tagMove, tagPushForce, tagFetch, checkoutCommit, createBranchFrom]) mock.mockReset();
  tagState.mockResolvedValue(stateOf([v3, v2, v1]));
  tagRemoteState.mockResolvedValue([
    { name: "v1.0.0", oid: "a".repeat(40), objectOid: "e".repeat(40) },
    { name: "v0.9.0", oid: "9".repeat(40), objectOid: "8".repeat(40) },
  ]);
  remoteState.mockResolvedValue({ remotes: [{ name: "origin" }] });
  tagRange.mockImplementation(async (_path: string, headOid: string, baseOid: string | null) => ({
    generation: 3, headOid, baseOid, total: 0, offset: 0, pageSize: 100, hasMore: false, commits: [], inCurrentBranch: true,
  }));
  compareFiles.mockResolvedValue({ generation: 3, base: null, head: "c".repeat(40), files: [] });
  resolveRevision.mockResolvedValue({ generation: 3, input: "HEAD", oid: "a".repeat(40), summary: "head commit", authorName: "Bob", authoredAt: T });
}

afterEach(() => {
  delete apiMock.compareFilesPage;
  delete apiMock.tagVerify;
});

it("标签增删：创建并推送、失败保留表单、确认后才删、在途锁定", async () => {
  await runSteps([
    ["创建标签、推送并跳转到完整目标 Hash；行尾只保留主动作与「⋯」，支持整行右键菜单", async () => {
      prepareDialog();
      createTag.mockResolvedValue({ generation: 4, tags: [existing, { ...existing, name: "v2.0.0" }], snapshot: { ...opened.snapshot, generation: 4 } });
      pushTag.mockResolvedValue({ generation: 5, tags: [existing], snapshot: { ...opened.snapshot, generation: 5 } });
      const onOpenHistory = vi.fn();
      const props = renderTags(onOpenHistory);

      // 未推送标签行尾仅留「推送」+「⋯」两枚按钮。
      await screen.findByText("v1.0.0");
      const row = screen.getByText("v1.0.0").closest(".tag-row") as HTMLElement;
      expect(row.querySelectorAll(".lr-actions button")).toHaveLength(2);

      await fireEvent.click(screen.getByRole("button", { name: "推送" }));
      await waitFor(() => expect(pushTag).toHaveBeenCalledWith("/repo", "origin", "v1.0.0", 3, 7));

      // 通过整行右键菜单可查看提交、复制标签名等全部动作。
      await fireEvent.contextMenu(row, { clientX: 60, clientY: 60 });
      const menu = screen.getByRole("menu", { name: "标签 v1.0.0 的操作" });
      await fireEvent.click(within(menu).getByRole("menuitem", { name: "查看提交" }));
      expect(onOpenHistory).toHaveBeenCalledWith("a".repeat(40));

      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      const signLabel = document.querySelector("[data-tag-sign]")?.closest("label");
      expect(signLabel?.textContent?.trim()).toBe("对标签进行签名");
      expect(signLabel?.textContent).not.toContain("-s");
      await fireEvent.input(await screen.findByLabelText("标签名称"), { target: { value: "v2.0.0" } });
      await fireEvent.input(screen.getByLabelText("标签附注"), { target: { value: "second release" } });
      await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));
      await waitFor(() => expect(createTag).toHaveBeenCalledWith("/repo", "v2.0.0", "HEAD", "second release", 3, 7));
      expect(props.onFailure).not.toHaveBeenCalled();
    }],
    ["创建失败时表单留着，焦点回到名称", async () => {
      prepareDialog();
      createTag.mockRejectedValue({ code: "unknown", message: "已存在" });
      const props = renderTags();
      await screen.findByText("v1.0.0");
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v1.0.5" } });
      await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));
      await waitFor(() => expect(props.onFailure).toHaveBeenCalled());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("标签名称")));
      expect((screen.getByLabelText("标签名称") as HTMLInputElement).value).toBe("v1.0.5");
    }],
    ["删除确认是对话框：列出标签和后果，焦点在取消上；Esc 和取消后回到触发按钮", async () => {
      prepareDialog();
      renderTags();
      await screen.findByText("v1.0.0");
      const trigger = screen.getByRole("button", { name: "标签 v1.0.0 的更多操作" });
      const list = document.querySelector<HTMLElement>(".tag-list")!;
      trigger.focus();
      await fireEvent.click(trigger);
      await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
      const dialog = await screen.findByRole("dialog", { name: "删除本地标签" });
      await waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
      expect(within(dialog).getByRole("list", { name: "要删除的标签" }).textContent).toContain("v1.0.0");
      expect(dialog.textContent).toContain("远程上的同名标签不会删除");
      expect(list.hidden, "列表留在原处").toBe(false);
      await fireEvent.click(document.activeElement!);
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      expect(screen.queryByRole("dialog")).toBeNull();

      await fireEvent.click(trigger);
      await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
      await waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
      await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    }],
    ["删除写入在途时取消禁用、Esc 不收起，失败后回到触发按钮", async () => {
      prepareDialog();
      let fail: (reason: unknown) => void = () => {};
      deleteTag.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
      renderTags();
      await screen.findByText("v1.0.0");
      const trigger = screen.getByRole("button", { name: "标签 v1.0.0 的更多操作" });
      trigger.focus();
      await fireEvent.click(trigger);
      await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
      await waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
      await fireEvent.click(screen.getByRole("button", { name: /^删除标签$/ }));
      await waitFor(() => expect(deleteTag).toHaveBeenCalled());
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect((screen.getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
      await fireEvent.keyDown(document.body, { key: "Escape" });
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.getByRole("dialog", { name: "删除本地标签" }), "写入在途不收起").toBeTruthy();
      fail({ code: "unknown", message: "删不掉" });
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    }],
    ["确认后才删除本地标签", async () => {
      prepareDialog();
      deleteTag.mockResolvedValue({ generation: 4, tags: [], snapshot: { ...opened.snapshot, generation: 4 } });
      renderTags();
      await fireEvent.click(await screen.findByRole("button", { name: "标签 v1.0.0 的更多操作" }));
      await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
      await fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(deleteTag).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByRole("button", { name: "标签 v1.0.0 的更多操作" }));
      await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
      await fireEvent.click(screen.getByRole("button", { name: /^删除标签$/ }));
      await waitFor(() => expect(deleteTag).toHaveBeenCalledWith("/repo", "v1.0.0", true, 3, 7));
      await waitFor(() => expect(screen.queryByText("v1.0.0")).toBeNull());
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("批量标签：部分失败、登录后继续、取消，版本推进后逐项核对", async () => {
  await runSteps([
    ["批量推送先确认、串行推送、部分失败后汇报并刷新远程；远程不同的不在范围内", async () => {
      preparePane();
      prepareUnpushedTags();
      pushTag
        .mockResolvedValueOnce({ generation: 4, tags: [unpushedA, unpushedB, diverged, lightweightTag], snapshot: { ...opened.snapshot, generation: 4 } })
        .mockRejectedValueOnce({ code: "push_rejected", message: "远程拒绝" });
      const { props } = mountPlainPane();
      await plainListReady(4);
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(filterButton("unpushed"));
      await fireEvent.click(screen.getByRole("button", { name: "推送全部 2 个未推送标签" }));
      const dialog = await screen.findByRole("dialog", { name: "推送未推送的标签" });
      const targets = within(dialog).getByRole("list", { name: "要推送的标签" }).textContent ?? "";
      expect(targets).toContain("v5.0.0");
      expect(targets).toContain("v4.0.0");
      expect(targets).not.toContain("v3.0.0");
      expect(pushTag).not.toHaveBeenCalled();
      await fireEvent.click(within(dialog).getByRole("button", { name: "推送 2 个标签" }));

      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 1，失败 1"));
      expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("v4.0.0：远程拒绝");
      expect(pushTag.mock.calls.map((call) => call[2])).toEqual(["v5.0.0", "v4.0.0"]);
      expect(pushTag.mock.calls[1][3], "第二次用第一次推送后的 generation").toBe(4);
      expect(props.onNotice).toHaveBeenCalledWith("批量推送结束：成功 1，失败 1。");
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(2));
    }],
    ["认证失败时交给就地登录，登录后继续推送剩余标签", async () => {
      preparePane();
      prepareUnpushedTags();
      let retry: ((credential: HttpCredential) => Promise<AppFailure | null>) | null = null;
      const onAuthRequired = vi.fn((_failure: AppFailure, _action: string, next: (credential: HttpCredential) => Promise<AppFailure | null>) => {
        retry = next;
        return true;
      });
      const state = { generation: 4, tags: [unpushedA, unpushedB, diverged, lightweightTag], snapshot: { ...opened.snapshot, generation: 4 } };
      pushTag
        .mockRejectedValueOnce({ code: "auth", message: "需要认证", authTarget: { scheme: "https", host: "example.com" } })
        .mockResolvedValue(state);
      const { props } = mountPlainPane({ onAuthRequired });
      await plainListReady(4);
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(filterButton("unpushed"));
      await fireEvent.click(screen.getByRole("button", { name: "推送全部 2 个未推送标签" }));
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "推送 2 个标签" }));
      await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
      expect(pushTag).toHaveBeenCalledTimes(1);

      const credential = { username: "alice", password: "tok", remember: false };
      await expect(retry!(credential)).resolves.toBeNull();
      expect(pushTag.mock.calls.slice(1).map((call) => [call[2], call[5]])).toEqual([
        ["v5.0.0", credential],
        ["v4.0.0", credential],
      ]);
      expect(props.onNotice).toHaveBeenCalledWith("已推送 2 个标签到 origin，没有强制覆盖。");
    }],
    ["认证暂停后取消登录：汇报已完成与未推送的部分并刷新远程状态", async () => {
      preparePane();
      prepareUnpushedTags();
      let cancel: (() => void) | undefined;
      const onAuthRequired = vi.fn((_failure: AppFailure, _action: string, _retry: unknown, onCancel?: () => void) => {
        cancel = onCancel;
        return true;
      });
      pushTag
        .mockResolvedValueOnce({ generation: 4, tags: [unpushedA, unpushedB, diverged, lightweightTag], snapshot: { ...opened.snapshot, generation: 4 } })
        .mockRejectedValueOnce({ code: "auth", message: "需要认证", authTarget: { scheme: "https", host: "example.com" } });
      const { props } = mountPlainPane({ onAuthRequired });
      await plainListReady(4);
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(filterButton("unpushed"));
      await fireEvent.click(screen.getByRole("button", { name: "推送全部 2 个未推送标签" }));
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "推送 2 个标签" }));
      await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(document.body.textContent).toContain("登录后将继续推送剩余 1 个标签"));
      expect(document.querySelector("[data-tag-batch-report]")).toBeNull();
      expect(cancel).toBeTypeOf("function");

      cancel!();
      await tick();
      const report = document.querySelector("[data-tag-batch-report]")?.textContent ?? "";
      expect(report).toContain("成功 1，失败 0");
      expect(report).toContain("未推送 1 个（v4.0.0）");
      expect(document.body.textContent).not.toContain("登录后将继续推送");
      expect(props.onNotice).toHaveBeenCalledWith("已取消登录，批量推送停止：成功 1，失败 0，未推送 1。");
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(2));
      expect(pushTag).toHaveBeenCalledTimes(2);
    }],
    ["批量删除本地先确认，串行执行，结束后逐条列出结果，失败项可单独重试", async () => {
      prepareTagBatch();
      deleteTag
        .mockResolvedValueOnce(stateOf([v2, v1], 4))
        .mockRejectedValueOnce({ code: "git_failed", message: "引用被锁定" })
        .mockResolvedValueOnce(stateOf([v2], 6))
        .mockResolvedValueOnce(stateOf([], 7));
      const { props } = mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteLocal"]')!);
      const dialog = await screen.findByRole("dialog", { name: "批量删除本地标签" });
      expect(within(dialog).getByRole("list", { name: "要处理的标签" }).textContent).toContain("v2.0.0");
      expect(deleteTag).not.toHaveBeenCalled();
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除本地标签（3 个）" }));

      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 2，失败 1"));
      expect(deleteTag.mock.calls.map((call) => [call[1], call[3]])).toEqual([
        ["v3.0.0", 3],
        ["v2.0.0", 4],
        ["v1.0.0", 4],
      ]);
      const failed = document.querySelector<HTMLElement>('[data-tag-batch-result="v2.0.0"]')!;
      expect(failed.textContent).toContain("v2.0.0：引用被锁定");
      expect(props.onNotice).toHaveBeenCalledWith("批量删除本地标签结束：成功 2，失败 1。");

      await fireEvent.click(within(failed).getByRole("button", { name: "重试 v2.0.0" }));
      await waitFor(() => expect(document.querySelector('[data-tag-batch-result="v2.0.0"]')?.getAttribute("data-status")).toBe("ok"));
      expect(deleteTag).toHaveBeenCalledTimes(4);
      expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 3，失败 0");
    }],
    ["批量删除中文件监听推进仓库版本：重新核对后继续；目标已变的标签不删，只让它失败", async () => {
      prepareTagBatch();
      // 模拟真实后端：每次写入后监听再推进一次版本，拿旧版本的请求一律 stale 且不执行。
      let generation = 3;
      let live = [v3, v2, v1];
      const guard = (given: number) => {
        if (given !== generation) throw { code: "stale", message: "仓库状态已变化，请查看刷新后的结果。", generation };
      };
      tagState.mockImplementation(async (_path: string, given: number) => {
        guard(given);
        return stateOf(live, generation);
      });
      const deleted: string[] = [];
      deleteTag.mockImplementation(async (_path: string, name: string, _confirm: boolean, given: number) => {
        guard(given);
        deleted.push(name);
        live = live.filter((tag) => tag.name !== name);
        generation += 1;
        const state = stateOf(live, generation);
        generation += 1;
        // 第一次删除后，v2.0.0 被外部移动到别的提交。
        if (name === "v3.0.0") live = live.map((tag) => (tag.name === "v2.0.0" ? { ...tag, targetOid: "f".repeat(40) } : tag));
        return state;
      });
      mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteLocal"]')!);
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除本地标签（3 个）" }));

      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 2，失败 1"));
      expect(deleted).toEqual(["v3.0.0", "v1.0.0"]);
      expect(document.querySelector('[data-tag-batch-result="v2.0.0"]')?.textContent).toContain("标签在确认后已被修改或删除");
    }],
    ["批量删除中宿主先收到版本变化时同样继续；版本一直变化则有限次重试后停止", async () => {
      prepareTagBatch();
      const mounted: { current?: ReturnType<typeof mountPane> } = {};
      let live = [v3, v2, v1];
      tagState.mockImplementation(async (_path: string, given: number) => stateOf(live, given));
      deleteTag.mockImplementation(async (_path: string, name: string) => {
        if (name === "v1.0.0") throw { code: "stale", message: "仓库状态已变化", generation: 6 };
        live = live.filter((tag) => tag.name !== name);
        if (name === "v2.0.0") return stateOf(live, 6);
        // 监听事件先于本次删除的结果到达宿主。
        const { props, view } = mounted.current!;
        await view.rerender({ ...props, opened: { ...opened, generation: 5 } });
        return stateOf(live, 4);
      });
      mounted.current = mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteLocal"]')!);
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除本地标签（3 个）" }));

      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 2，失败 1"));
      expect(deleteTag.mock.calls[1].slice(1, 4)).toEqual(["v2.0.0", true, 5]);
      expect(document.querySelector('[data-tag-batch-result="v1.0.0"]')?.textContent).toContain("仓库状态持续变化");
      expect(deleteTag).toHaveBeenCalledTimes(2 + 7);
    }],
    ["结果列表单项重试遇到认证：登录后的重试同样占写锁，写锁被占时不执行", async () => {
      prepareTagBatch();
      tagRemoteState.mockResolvedValue([{ name: "v3.0.0", oid: "c".repeat(40) }]);
      deleteRemoteTag
        .mockRejectedValueOnce({ code: "git_failed", message: "远程拒绝" })
        .mockRejectedValueOnce({ code: "auth", message: "需要登录", authTarget: { scheme: "https", host: "example.com" } })
        .mockResolvedValueOnce(stateOf([v3, v2, v1], 5));
      let login: ((credential: HttpCredential) => Promise<AppFailure | null>) | null = null;
      const onAuthRequired = vi.fn((_failure: AppFailure, _action: string, next: (credential: HttpCredential) => Promise<AppFailure | null>) => {
        login = next;
        return true;
      });
      const { props, view } = mountPane({ onAuthRequired });
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteRemote"]')!);
      await fireEvent.click(within(await screen.findByRole("dialog", { name: "批量删除远程标签" })).getByRole("button", { name: "删除远程标签（1 个）" }));
      const failed = await waitFor(() => {
        const element = document.querySelector<HTMLElement>('[data-tag-batch-result="v3.0.0"]');
        expect(element?.getAttribute("data-status")).toBe("failed");
        return element!;
      });
      await fireEvent.click(within(failed).getByRole("button", { name: "重试 v3.0.0" }));
      await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
      expect(deleteRemoteTag).toHaveBeenCalledTimes(2);

      const credential = { username: "u", password: "p", remember: false };
      await view.rerender({ ...props, disabled: true });
      expect(await login!(credential)).toMatchObject({ code: "busy" });
      expect(deleteRemoteTag, "写锁被占时不执行").toHaveBeenCalledTimes(2);

      await view.rerender({ ...props, disabled: false });
      props.onBusy.mockClear();
      expect(await login!(credential)).toBeNull();
      expect(deleteRemoteTag).toHaveBeenCalledTimes(3);
      expect(props.onBusy).toHaveBeenCalledWith("tag");
      expect(props.onBusy).toHaveBeenLastCalledWith(null);
      await waitFor(() => expect(document.querySelector('[data-tag-batch-result="v3.0.0"]')?.getAttribute("data-status")).toBe("ok"));
    }],
    ["批量执行中可取消：当前这一项完成后停止，剩余标记为已取消", async () => {
      prepareTagBatch();
      let finish: (value: unknown) => void = () => {};
      deleteTag.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteLocal"]')!);
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除本地标签（3 个）" }));
      await waitFor(() => expect(document.querySelector("[data-tag-batch-progress]")?.textContent).toContain("0 / 3"));
      await fireEvent.click(screen.getByRole("button", { name: "取消" }));
      finish(stateOf([v2, v1], 4));
      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("已取消"));
      expect(deleteTag).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-tag-batch-result="v1.0.0"]')?.getAttribute("data-status")).toBe("cancelled");
    }],
  ]);
}, 8 * STEP_TIMEOUT);

it("远程标签：批量删除、仅远程、拉取冲突不覆盖、清理勾选项", async () => {
  await runSteps([
    ["批量删除远程只针对远程存在的标签，可勾选同时删除本地", async () => {
      prepareTagBatch();
      tagRemoteState.mockResolvedValue([
        { name: "v3.0.0", oid: "c".repeat(40) },
        { name: "v1.0.0", oid: "a".repeat(40) },
      ]);
      deleteRemoteTag.mockResolvedValueOnce(stateOf([v2, v1], 4)).mockResolvedValueOnce(stateOf([v2], 5));
      mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteRemote"]')!);
      const dialog = await screen.findByRole("dialog", { name: "批量删除远程标签" });
      const targets = within(dialog).getByRole("list", { name: "要处理的标签" }).textContent ?? "";
      expect(targets).toContain("origin / v3.0.0");
      expect(targets).not.toContain("v2.0.0");
      await fireEvent.click(dialog.querySelector<HTMLInputElement>("[data-batch-delete-local]")!);
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除远程标签（2 个）" }));
      await waitFor(() => expect(deleteRemoteTag).toHaveBeenCalledTimes(2));
      expect(deleteRemoteTag.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([
        ["origin", "v3.0.0", true],
        ["origin", "v1.0.0", true],
      ]);
    }],
    ["仅远程筛选列出远程独有标签：可拉取全部，详情只提供拉取、复制、删除远程", async () => {
      prepareTagBatch();
      tagFetch.mockResolvedValue({ generation: 4, remote: "origin", all: false, fetched: ["v0.9.0"], issues: [], state: stateOf([v3, v2, v1, mk("v0.9.0", "9".repeat(40))], 4) });
      const { props } = mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("remoteOnly").disabled).toBe(false));
      expect(filterButton("remoteOnly").textContent).toContain("1");
      await fireEvent.click(filterButton("remoteOnly"));
      const list = screen.getByRole("listbox", { name: "标签" });
      expect(within(list).getAllByRole("option").map((row) => row.dataset.tagRow)).toEqual(["v0.9.0"]);
      expect(detail().querySelector("[data-tag-remote-only-detail]")).toBeTruthy();
      expect(tagRange).not.toHaveBeenCalledWith("/repo", "9".repeat(40), expect.anything(), expect.anything(), expect.anything(), expect.anything());

      await fireEvent.contextMenu(rowOf("v0.9.0"), { clientX: 10, clientY: 10 });
      const menu = screen.getByRole("menu", { name: "标签 v0.9.0 的操作" });
      expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
        "从 origin 拉取到本地",
        "复制标签名",
        "复制目标哈希",
        "从远程删除（origin）…",
      ]);
      await fireEvent.keyDown(menu, { key: "Escape" });

      await fireEvent.click(screen.getByRole("button", { name: "拉取全部 1 个仅远程标签" }));
      await waitFor(() => expect(tagFetch).toHaveBeenCalledWith("/repo", "origin", ["v0.9.0"], 3, 7, null));
      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 1，失败 0"));
      expect(props.onSnapshot).toHaveBeenCalled();
    }],
    ["拉取冲突逐条报告，不覆盖本地同名不同指向的标签", async () => {
      prepareTagBatch();
      tagFetch.mockResolvedValue({
        generation: 4, remote: "origin", all: false, fetched: [],
        issues: [{ name: "v0.9.0", reason: "conflict", localOid: "1".repeat(40), remoteOid: "9".repeat(40), message: "本地同名标签指向不同提交，未覆盖" }],
        state: stateOf([v3, v2, v1], 4),
      });
      mountDialog();
      await listReady();
      await waitFor(() => expect(filterButton("remoteOnly").disabled).toBe(false));
      await fireEvent.click(filterButton("remoteOnly"));
      await fireEvent.click(within(rowOf("v0.9.0")).getByRole("button", { name: /拉取/ }));
      await waitFor(() => expect(document.querySelector('[data-tag-batch-result="v0.9.0"]')?.textContent).toContain("未覆盖"));
    }],
    ["清理本地多余：预览勾选后只删除勾选的本地标签，不碰远程", async () => {
      prepareTagBatch();
      deleteTag.mockResolvedValue(stateOf([v3, v1], 4));
      mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(filterButton("unpushed"));
      await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-tag-cleanup]")!);
      const dialog = await screen.findByRole("dialog", { name: "清理本地多余标签" });
      expect(within(dialog).getByRole("list", { name: "本地多余的标签" }).textContent).toContain("v3.0.0");
      const confirm = within(dialog).getByRole("button", { name: /删除 0 个本地标签/ }) as HTMLButtonElement;
      expect(confirm.disabled || confirm.getAttribute("aria-disabled") === "true").toBe(true);
      await fireEvent.click(dialog.querySelector<HTMLInputElement>('[data-tag-cleanup-item="v2.0.0"]')!);
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除 1 个本地标签" }));
      await waitFor(() => expect(deleteTag).toHaveBeenCalledTimes(1));
      expect(deleteTag.mock.calls[0][1]).toBe("v2.0.0");
      expect(deleteRemoteTag).not.toHaveBeenCalled();
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("移动标签：强推二次确认与 lease，外部已改被拒，只推所选远程", async () => {
  await runSteps([
    ["同名创建提供移动入口；移动确认显示新旧目标与远程状态，强制推送需二次确认且以远程引用值作 lease", async () => {
      prepareTagBatch();
      tagMove.mockResolvedValue(stateOf([v3, v2, { ...v1, targetOid: "f".repeat(40), objectOid: "f".repeat(40) }], 4));
      tagPushForce.mockResolvedValue(stateOf([v3, v2, v1], 5));
      const { props } = mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v1.0.0" } });
      expect(document.querySelector("[data-tag-name-error]")?.textContent).toContain("已有名为 v1.0.0 的标签");
      await fireEvent.click(screen.getByRole("button", { name: /移动现有标签到此提交/ }));

      const dialog = await screen.findByRole("dialog", { name: "移动标签" });
      expect(dialog.querySelector("[data-tag-move-old]")?.textContent).toContain("aaaaaaa");
      expect(dialog.querySelector("[data-tag-move-remote]")?.textContent).toContain("origin 上的同名标签指向原目标");
      await fireEvent.click(dialog.querySelector<HTMLInputElement>("[data-tag-move-force]")!);
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-tag-move-confirm]")!);
      expect(tagMove).not.toHaveBeenCalled();
      const force = await screen.findByRole("dialog", { name: "强制推送标签" });
      await fireEvent.click(within(force).getByRole("button", { name: "移动并强制推送" }));

      await waitFor(() => expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("已强制推送标签 v1.0.0 到 origin")));
      expect(tagMove).toHaveBeenCalledWith("/repo", "v1.0.0", "a".repeat(40), "HEAD", null, false, 3, 7);
      expect(tagPushForce).toHaveBeenCalledWith("/repo", "origin", "v1.0.0", "e".repeat(40), 3, 7);
    }],
    ["外部已修改时移动被拒，原因留在移动对话框里", async () => {
      prepareTagBatch();
      tagMove.mockRejectedValue({ code: "tag_changed", message: "这个标签在别处已被修改，未移动。" });
      mountPane();
      await listReady();
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "移动到其它提交…" }));
      const dialog = await screen.findByRole("dialog", { name: "移动标签" });
      // 「移动到其它提交」从空目标开始，填写前不能确认。
      expect((within(dialog).getByLabelText("新目标") as HTMLInputElement).value).toBe("");
      expect(dialog.querySelector<HTMLButtonElement>("[data-tag-move-confirm]")?.disabled).toBe(true);
      await fireEvent.input(within(dialog).getByLabelText("新目标"), { target: { value: "c".repeat(40) } });
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-tag-move-confirm]")!);
      await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("已被修改"));
      expect(tagPushForce).not.toHaveBeenCalled();
    }],
    ["多远程：移动确认逐个列出其它远程上同名标签的状态，强制推送只针对所选远程", async () => {
      prepareTagBatch();
      remoteState.mockResolvedValue({ remotes: [{ name: "origin" }, { name: "upstream" }, { name: "mirror" }, { name: "backup" }] });
      let upstreamCalls = 0;
      tagRemoteState.mockImplementation(async (_path: string, remoteName: string) => {
        if (remoteName === "origin") return [{ name: "v2.0.0", oid: "b".repeat(40), objectOid: "b".repeat(40) }];
        if (remoteName === "upstream") {
          upstreamCalls += 1;
          // 同一仓库同时只有一个 ls-remote：撞上在途的读取时稍后再问。
          if (upstreamCalls === 1) throw { code: "duplicate", message: "正在读取" };
          return [{ name: "v2.0.0", oid: "d".repeat(40) }];
        }
        if (remoteName === "mirror") return [{ name: "v1.0.0", oid: "a".repeat(40) }];
        throw { code: "tag_remote_failed", message: "无法连接" };
      });
      mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "移动到其它提交…" }));
        await vi.advanceTimersByTimeAsync(800);
      } finally {
        vi.useRealTimers();
      }
      const dialog = await screen.findByRole("dialog", { name: "移动标签" });
      expect(dialog.querySelector("[data-tag-move-remote]")?.textContent).toContain("origin 上的同名标签指向原目标");
      const item = (name: string) => dialog.querySelector<HTMLElement>(`[data-tag-move-remote-item="${name}"]`)!;
      expect(Array.from(dialog.querySelectorAll<HTMLElement>("[data-tag-move-remote-item]")).map((el) => el.dataset.tagMoveRemoteItem)).toEqual(["upstream", "mirror", "backup"]);
      expect(item("backup").dataset.state).toBe("unknown");
      expect(item("backup").textContent).toContain("无法读取 backup 上的标签：无法连接");
      expect(item("upstream").dataset.state).toBe("different");
      expect(item("upstream").textContent).toContain("指向不同");
      expect(item("mirror").dataset.state).toBe("absent");
      expect(item("mirror").textContent).toContain("未推送");
      expect(upstreamCalls).toBe(2);
      expect(dialog.querySelector("[data-tag-move-others-note]")?.textContent).toContain("强制推送只针对 origin；upstream 上的同名标签不会改变");
      expect(dialog.querySelector("[data-tag-move-force]")?.parentElement?.textContent).toContain("强制推送到 origin");
    }],
    ["远程不同的标签可强制推送：先确认，lease 为远程当前值", async () => {
      prepareTagBatch();
      tagRemoteState.mockResolvedValue([{ name: "v2.0.0", oid: "d".repeat(40), objectOid: "d".repeat(40) }]);
      tagPushForce.mockResolvedValue(stateOf([v3, v2, v1], 4));
      mountPane();
      await listReady();
      await waitFor(() => expect(rowOf("v2.0.0").textContent).toContain("远程不同"));
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /强制推送到 origin/ }));
      const dialog = await screen.findByRole("dialog", { name: "强制推送标签" });
      expect(tagPushForce).not.toHaveBeenCalled();
      await fireEvent.click(within(dialog).getByRole("button", { name: "强制推送" }));
      await waitFor(() => expect(tagPushForce).toHaveBeenCalledWith("/repo", "origin", "v2.0.0", "d".repeat(40), 3, 7));
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("标签迟到响应：切仓、切远程、旧代次与旧确认都不生效", async () => {
  await runSteps([
    ["切换仓库或远程时丢弃过期响应", async () => {
      prepareDialog();
      let late: (value: unknown) => void = () => {};
      tagRemoteState.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
      const view = mountTags();
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(1));

      tagRemoteState.mockResolvedValueOnce([]);
      const other = { ...opened, summary: { name: "other", path: "/other" } };
      await view.rerender({ opened: other });
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledWith("/other", "origin"));
      await waitFor(() => expect(statusOf("v1.0.0")).toBe("未推送"));

      late([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(statusOf("v1.0.0")).toBe("未推送");

      tagRemoteState.mockResolvedValueOnce([{ name: "v1.0.0", oid: "f".repeat(40) }]);
      const upstream = { ...other.snapshot.branch, upstream: "fork/main" };
      await view.rerender({ opened: { ...other, snapshot: { ...other.snapshot, branch: upstream } } });
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledWith("/other", "fork"));
      await waitFor(() => expect(statusOf("v1.0.0")).toBe("远程不同"));
    }],
    ["晚到的旧代次失败不覆盖新标签，已卸载的成功也不交回快照", async () => {
      preparePane();
      let rejectOld!: (error: unknown) => void;
      tagState.mockReturnValueOnce(new Promise((_, reject) => (rejectOld = reject)));
      const { view, props } = mountPlainPane();
      await waitFor(() => expect(tagState).toHaveBeenCalledTimes(1));
      const newer = { ...opened, generation: 4, snapshot: { ...opened.snapshot, generation: 4 } };
      tagState.mockResolvedValueOnce({ generation: 4, tags: [lightweightTag], snapshot: newer.snapshot });
      await view.rerender({ opened: newer });
      await plainListReady(1);
      rejectOld({ code: "stale", message: "旧标签" });
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(heading().textContent).toContain(lightweightTag.name);
      expect(props.onFailure).not.toHaveBeenCalled();
      let resolveOld!: (value: unknown) => void;
      tagState.mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)));
      await view.rerender({ opened: { ...newer, generation: 5 } });
      await waitFor(() => expect(tagState).toHaveBeenCalledTimes(3));
      view.unmount();
      resolveOld({ tags: [annotatedTag], snapshot: { ...opened.snapshot, generation: 7 } });
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(props.onSnapshot).not.toHaveBeenCalled();
    }],
    ["重读撤销上一代的删除确认，失败不保留可写详情，重试重新取得标签", async () => {
      preparePane();
      const { view } = mountPlainPane();
      await plainListReady();
      await fireEvent.keyDown(rowOf(annotatedTag.name), { key: "Delete" });
      expect(screen.getByRole("dialog")).toBeTruthy();
      tagState.mockRejectedValueOnce({ code: "git_failed", message: "无法读取本地标签" });
      await view.rerender({ opened: { ...opened, generation: 4 } });
      await screen.findByText("无法读取本地标签");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(detail().querySelector("[role=toolbar]")).toBeNull();
      expect(document.querySelector("[data-tag-push-all]")).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await plainListReady();
      expect(deleteTag).not.toHaveBeenCalled();
    }],
    ["快速切换 A→B 时 A 的区间响应迟到被丢弃，切换时立即清空旧数据", async () => {
      preparePane();
      let lateA: (value: unknown) => void = () => {};
      tagRange.mockImplementation((_path: string, headOid: string, baseOid: string | null) => {
        if (headOid === "b".repeat(40)) return new Promise((resolve) => (lateA = resolve));
        return Promise.resolve(rangeOf(headOid, baseOid, [commit("1".repeat(40), "B 的提交")]));
      });
      mountPlainPane();
      await plainListReady();
      await waitFor(() => expect(tagRange).toHaveBeenCalledTimes(1));
      expect(detail().querySelector("[data-tag-range-loading]")).toBeTruthy();

      await fireEvent.click(rowOf("v1.0.0"));
      await waitFor(() => expect(within(detail()).getByText("B 的提交")).toBeTruthy());
      lateA(rangeOf("b".repeat(40), "a".repeat(40), [commit("2".repeat(40), "A 的提交")]));
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(within(detail()).queryByText("A 的提交")).toBeNull();
      expect(within(detail()).getByText("B 的提交")).toBeTruthy();

      // 切回 A：不沿用 B 的数据，重新读取。
      tagRange.mockImplementation(() => new Promise(() => {}));
      await fireEvent.click(rowOf("v2.0.0"));
      expect(within(detail()).queryByText("B 的提交")).toBeNull();
      expect(detail().querySelector("[data-tag-range-loading]")).toBeTruthy();
    }],
  ]);
}, 4 * STEP_TIMEOUT);
