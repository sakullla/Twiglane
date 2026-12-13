import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickMenuItem, rootMenu } from "./helpers/menu";
import type { BranchRecord, CommitFileChange, DiffResponse, OpenedRepository, TagRecord } from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  branchList: vi.fn(),
  branchState: vi.fn(),
  branchTracking: vi.fn(),
  switchBranch: vi.fn(),
  pushLocalBranch: vi.fn(),
  tagState: vi.fn(),
  tagRemoteState: vi.fn(),
  compareFiles: vi.fn(),
  compareFileDiff: vi.fn(),
  repoHeads: vi.fn(),
  resolveRevision: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks,
  pickDirectory: vi.fn(),
}));

import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import BranchDialog from "../src/lib/components/BranchDialog.svelte";
import BranchSwitcher from "../src/lib/components/BranchSwitcher.svelte";
import CompareModal from "../src/lib/components/CompareModal.svelte";

const OID_MAIN = "1".repeat(40);
const OID_FEAT = "2".repeat(40);
const OID_REMOTE = "3".repeat(40);
const OID_TAG = "4".repeat(40);

function makeOpened(overrides: Partial<OpenedRepository> = {}): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 4,
    snapshot: {
      generation: 4,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: OID_MAIN,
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
    ...overrides,
  };
}

function makeDiff(path: string, generation = 4): DiffResponse {
  return {
    generation,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "",
    additions: 2,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,2 +1,3 @@", complete: true, stageable: false, startLine: 0, lineCount: 4 }],
    lines: [
      { kind: "hunk", text: "@@ -1,2 +1,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "del", text: "const oldLine = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "const newLine = 2;", oldNo: null, newNo: 1, hunkIndex: 0 },
      { kind: "add", text: "const extra = 3;", oldNo: null, newNo: 2, hunkIndex: 0 },
    ],
    offset: 0,
    totalLines: 4,
  };
}

const sampleBranches: BranchRecord[] = [
  { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null, targetOid: OID_MAIN },
  { name: "feat/compare", remote: false, current: false, upstream: null, worktree: null, targetOid: OID_FEAT },
  { name: "legacy/no-oid", remote: false, current: false, upstream: null, worktree: null, targetOid: null },
  { name: "origin/main", remote: true, current: false, upstream: null, worktree: null, targetOid: OID_REMOTE },
  { name: "origin/HEAD", remote: true, current: false, upstream: null, worktree: null, targetOid: OID_REMOTE },
];

const sampleTags: TagRecord[] = [
  { name: "v1.0.0", targetOid: OID_TAG, message: "first release", createdAt: 1_700_000_000 },
  { name: "v0.0.0-broken", targetOid: "", message: "", createdAt: 1_700_000_000 },
];

const sampleFiles: CommitFileChange[] = [
  { path: "src/app.ts", originalPath: null, status: "modified", additions: 2, deletions: 1 },
  { path: "README.md", originalPath: null, status: "added", additions: 5, deletions: 0 },
];

beforeEach(() => {
  localStorage.clear();
  resetCodePrefs();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.branchList.mockResolvedValue({ generation: 4, branches: sampleBranches });
  mocks.branchState.mockResolvedValue({ generation: 4, branches: sampleBranches, snapshot: makeOpened().snapshot });
  mocks.branchTracking.mockResolvedValue({ generation: 4, branches: [] });
  mocks.tagState.mockResolvedValue({ generation: 4, tags: sampleTags, snapshot: makeOpened().snapshot });
  mocks.tagRemoteState.mockResolvedValue([]);
  mocks.repoHeads.mockResolvedValue([]);
  mocks.compareFiles.mockResolvedValue({ generation: 4, base: OID_MAIN, head: OID_FEAT, files: sampleFiles });
  mocks.compareFileDiff.mockImplementation(async (_repo: string, _base: string, _head: string, path: string, gen: number) =>
    makeDiff(path, gen),
  );
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("CompareModal 只读分支/引用对比", () => {
  it("预选基线与目标时加载净变更清单与文件差异，支持路径筛选、切文件、互换方向与返回文案", async () => {
    const onClose = vi.fn();
    const onGeneration = vi.fn();
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        closeLabel: "返回分支与标签",
        nextId: () => 11,
        onGeneration,
        onClose,
      },
    });

    await waitFor(() => expect(mocks.compareFiles).toHaveBeenCalledWith("/repo", OID_MAIN, OID_FEAT, 4, 11));
    await waitFor(() => expect(mocks.compareFileDiff).toHaveBeenCalledWith("/repo", OID_MAIN, OID_FEAT, "src/app.ts", 4, 11, 0, 0));

    const listbox = await screen.findByRole("listbox", { name: "差异文件列表" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(2);
    expect(within(listbox).getByText("+2")).toBeTruthy();

    // 路径筛选后点击 README.md，加载对应文件差异。
    const filter = screen.getByLabelText("筛选文件路径");
    await fireEvent.input(filter, { target: { value: "README" } });
    await waitFor(() => expect(within(listbox).getAllByRole("option")).toHaveLength(1));
    await waitFor(() => expect(mocks.compareFileDiff).toHaveBeenCalledWith("/repo", OID_MAIN, OID_FEAT, "README.md", 4, 11, 0, 0));

    // 清空筛选并点击一键互换，方向反转为 feat/compare -> main。
    await fireEvent.click(screen.getByRole("button", { name: "清除文件筛选" }));
    await fireEvent.click(screen.getByRole("button", { name: "互换基线与目标" }));
    await waitFor(() => expect(mocks.compareFiles).toHaveBeenLastCalledWith("/repo", OID_FEAT, OID_MAIN, 4, 11));

    // 返回按钮文案生效。
    await fireEvent.click(screen.getByRole("button", { name: "返回分支与标签" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("支持按本地分支/远程分支/标签分组选择，缺失 targetOid 的条目禁用且不可选", async () => {
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        nextId: () => 12,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });

    // 默认选中当前分支为基线、目标未选。
    await waitFor(() => expect(document.querySelector('[data-compare-empty="pick-refs"]')).toBeTruthy());
    expect(mocks.compareFiles).not.toHaveBeenCalled();

    // 打开目标引用选择器，验证分组、层叠容器归属（位于 modal-backdrop 内，不被背板遮挡）与禁用条目。
    await fireEvent.click(screen.getByRole("button", { name: "目标引用" }));
    const dialog = await screen.findByRole("dialog", { name: "选择目标引用" });
    const backdrop = document.querySelector<HTMLElement>("[data-modal-backdrop]");
    expect(backdrop?.contains(dialog)).toBe(true);
    expect(dialog.textContent).toContain("本地分支");
    expect(dialog.textContent).toContain("远程分支");
    expect(dialog.textContent).toContain("标签");
    expect(dialog.textContent).not.toContain("origin/HEAD");

    const disabledBranch = dialog.querySelector<HTMLElement>('[data-compare-option="local:legacy/no-oid"]')!;
    expect(disabledBranch.getAttribute("aria-disabled")).toBe("true");
    expect(disabledBranch.textContent).toContain("缺少目标提交号");
    await fireEvent.click(disabledBranch);
    expect(mocks.compareFiles).not.toHaveBeenCalled();

    // 选择标签 v1.0.0 触发对比。
    await fireEvent.click(dialog.querySelector<HTMLElement>('[data-compare-option="tag:v1.0.0"]')!);
    await waitFor(() => expect(mocks.compareFiles).toHaveBeenCalledWith("/repo", OID_MAIN, OID_TAG, 4, 12));

    // 再把基线切换为远程分支 origin/main，同样验证弹层位于 modal-backdrop 内部。
    await fireEvent.click(screen.getByRole("button", { name: "基线引用" }));
    const baseDialog = await screen.findByRole("dialog", { name: "选择基线引用" });
    expect(backdrop?.contains(baseDialog)).toBe(true);
    await fireEvent.click(baseDialog.querySelector<HTMLElement>('[data-compare-option="remote:origin/main"]')!);
    await waitFor(() => expect(mocks.compareFiles).toHaveBeenLastCalledWith("/repo", OID_REMOTE, OID_TAG, 4, 12));
  });

  it("点击重新读取对比后，若已选引用的 targetOid 推进则自动同步并按新提交重新对比", async () => {
    const OID_FEAT_NEW = "5".repeat(40);
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        nextId: () => 13,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });

    await waitFor(() => expect(mocks.compareFiles).toHaveBeenCalledWith("/repo", OID_MAIN, OID_FEAT, 4, 13));
    const refreshBtn = screen.getByRole("button", { name: "重新读取对比" }) as HTMLButtonElement;
    await waitFor(() => expect(refreshBtn.disabled).toBe(false));
    expect(screen.getByRole("button", { name: "目标引用" }).textContent).toContain("2222222");

    // 模拟远端 fetch / 新提交推进 feat/compare 指向新 OID。
    mocks.branchList.mockResolvedValueOnce({
      generation: 5,
      branches: sampleBranches.map((branch) =>
        branch.name === "feat/compare" ? { ...branch, targetOid: OID_FEAT_NEW } : branch,
      ),
    });
    mocks.compareFiles.mockResolvedValue({
      generation: 5,
      base: OID_MAIN,
      head: OID_FEAT_NEW,
      files: [{ path: "src/updated.ts", originalPath: null, status: "modified", additions: 4, deletions: 0 }],
    });

    await fireEvent.click(refreshBtn);
    await waitFor(() => expect(mocks.compareFiles).toHaveBeenLastCalledWith("/repo", OID_MAIN, OID_FEAT_NEW, 5, 13));
    expect(screen.getByRole("button", { name: "目标引用" }).textContent).toContain("5555555");
  });

  it("互斥处理空仓、缺失 targetOid、同提交与 0 文件差异", async () => {
    // 1. 空仓库
    const emptyOpened = makeOpened({
      snapshot: {
        ...makeOpened().snapshot,
        branch: { ...makeOpened().snapshot.branch, unborn: true, headOid: null },
      },
    });
    mocks.branchList.mockResolvedValueOnce({ generation: 4, branches: [] });
    mocks.tagState.mockResolvedValueOnce({ generation: 4, tags: [], snapshot: emptyOpened.snapshot });
    render(CompareModal, {
      props: { opened: emptyOpened, nextId: () => 1, onGeneration: vi.fn(), onClose: vi.fn() },
    });
    expect(document.querySelector('[data-compare-empty="empty-repo"]')?.textContent).toContain("当前仓库还没有提交");
    expect(mocks.compareFiles).not.toHaveBeenCalled();
    cleanup();

    // 2. 缺失 targetOid
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "legacy/no-oid", oid: null },
        nextId: () => 2,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });
    await tick();
    expect(document.querySelector('[data-compare-empty="missing-oid"]')?.textContent).toContain("缺少目标提交号");
    expect(mocks.compareFiles).not.toHaveBeenCalled();
    cleanup();

    // 3. 同提交
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "tag", name: "v-same", oid: OID_MAIN },
        nextId: () => 3,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });
    await tick();
    expect(document.querySelector('[data-compare-empty="same-commit"]')?.textContent).toContain("指向同一提交");
    expect(mocks.compareFiles).not.toHaveBeenCalled();
    cleanup();

    // 4. 不同提交但 0 差异
    mocks.compareFiles.mockResolvedValueOnce({ generation: 4, base: OID_MAIN, head: OID_FEAT, files: [] });
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        nextId: () => 4,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });
    await waitFor(() => expect(document.querySelector('[data-compare-empty="zero-diff"]')?.textContent).toContain("没有文件差异"));
  });

  it("处理过期 generation 自动重读，读取失败时展示错误与重试而不伪造 0 差异", async () => {
    const onGeneration = vi.fn();
    mocks.compareFiles
      .mockRejectedValueOnce({ code: "stale", message: "仓库状态已变更", generation: 9 })
      .mockResolvedValueOnce({ generation: 9, base: OID_MAIN, head: OID_FEAT, files: sampleFiles });
    mocks.compareFileDiff
      .mockRejectedValueOnce({ code: "stale", message: "过期", generation: 10 })
      .mockResolvedValueOnce(makeDiff("src/app.ts", 10));

    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        nextId: () => 5,
        onGeneration,
        onClose: vi.fn(),
      },
    });

    await waitFor(() => expect(onGeneration).toHaveBeenCalledWith(9));
    await waitFor(() => expect(onGeneration).toHaveBeenCalledWith(10));
    await waitFor(() => expect(screen.getByRole("listbox", { name: "差异文件列表" })).toBeTruthy());
    cleanup();

    // 非 stale 错误：如实显示错误与重试按钮，不伪装成 0 差异。
    mocks.compareFiles.mockRejectedValueOnce({ code: "git_failed", message: "读取对象失败" });
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        nextId: () => 6,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("读取对象失败");
    expect(document.querySelector('[data-compare-empty="zero-diff"]')).toBeNull();

    mocks.compareFiles.mockResolvedValueOnce({ generation: 4, base: OID_MAIN, head: OID_FEAT, files: sampleFiles });
    await fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByRole("listbox", { name: "差异文件列表" })).toBeTruthy());

    // 单文件差异读取失败：在差异区展示错误并提供重试，重试后恢复内容。
    cleanup();
    mocks.compareFileDiff.mockClear();
    mocks.compareFileDiff
      .mockRejectedValueOnce({ code: "git_failed", message: "差异读取超时" })
      .mockResolvedValueOnce(makeDiff("src/app.ts", 4));
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        nextId: () => 7,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });
    expect(await screen.findByText("差异读取超时")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await waitFor(() => expect(mocks.compareFileDiff).toHaveBeenCalledTimes(2));
  });

  it("兼容远端 SSH 仓库键并丢弃过期竞态响应", async () => {
    const remoteKey = "ssh://host-a/srv/repo";
    const remoteOpened = makeOpened({ summary: { name: "repo", path: remoteKey, host: "builder-a", remotePath: "/srv/repo" } });
    let resolveSlow!: (value: unknown) => void;
    mocks.compareFiles
      .mockReturnValueOnce(new Promise((resolve) => (resolveSlow = resolve)))
      .mockResolvedValueOnce({
        generation: 4,
        base: OID_FEAT,
        head: OID_MAIN,
        files: [{ path: "remote-only.ts", originalPath: null, status: "added", additions: 1, deletions: 0 }],
      });

    render(CompareModal, {
      props: {
        opened: remoteOpened,
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        nextId: () => 8,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
      },
    });

    await waitFor(() => expect(mocks.compareFiles).toHaveBeenCalledWith(remoteKey, OID_MAIN, OID_FEAT, 4, 8));
    // 立即互换方向，旧请求后返回必须被丢弃。
    await fireEvent.click(screen.getByRole("button", { name: "互换基线与目标" }));
    const listbox = await screen.findByRole("listbox", { name: "差异文件列表" });
    await waitFor(() => expect(within(listbox).getByText("remote-only.ts")).toBeTruthy());

    resolveSlow({ generation: 4, base: OID_MAIN, head: OID_FEAT, files: sampleFiles });
    await tick();
    await tick();
    expect(within(listbox).queryByText("README.md")).toBeNull();
    expect(within(listbox).getByText("remote-only.ts")).toBeTruthy();
  });
});

describe("分支弹层与分支管理页的「与当前分支对比」入口", () => {
  it("BranchSwitcher 非当前分支提供对比入口；缺 targetOid 或无 HEAD 时灰显说明原因", async () => {
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    const onCompare = vi.fn();

    render(BranchSwitcher, {
      props: {
        anchor,
        opened: makeOpened(),
        blockedReason: null,
        nextId: () => 1,
        onBusy: vi.fn(),
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onCommand: vi.fn(),
        onCreateBranch: vi.fn(),
        onCompare,
        branchGroups: false,
        onClose: vi.fn(),
      },
    });

    const popover = await screen.findByRole("dialog", { name: "切换分支" });
    const featOption = await within(popover).findByRole("option", { name: /^feat\/compare/ });
    await fireEvent.contextMenu(featOption, { clientX: 50, clientY: 50 });
    const menu = screen.getByRole("menu");
    const compareItem = within(menu).getByRole("menuitem", { name: "与当前分支对比…" });
    expect(compareItem.getAttribute("aria-disabled")).toBeNull();
    await fireEvent.click(compareItem);
    expect(onCompare).toHaveBeenCalledWith({ kind: "local", name: "feat/compare", oid: OID_FEAT });

    // 缺少 targetOid 的分支：灰显并说明原因。
    const brokenOption = within(popover).getByRole("option", { name: /^legacy\/no-oid/ });
    await fireEvent.contextMenu(brokenOption, { clientX: 50, clientY: 70 });
    const brokenMenu = screen.getByRole("menu");
    const disabledItem = within(brokenMenu).getByRole("menuitem", { name: /与当前分支对比/ });
    expect(disabledItem.getAttribute("aria-disabled")).toBe("true");
    expect(disabledItem.getAttribute("title")).toContain("缺少该分支的目标提交号");
    await fireEvent.keyDown(brokenMenu, { key: "Escape" });

    // 当前分支不展示「与当前分支对比」。
    const mainOption = within(popover).getByRole("option", { name: /^main/ });
    await fireEvent.contextMenu(mainOption, { clientX: 50, clientY: 90 });
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: /与当前分支对比/ })).toBeNull();
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // 组件自身写入在途时禁用「与当前分支对比…」，避免在途期间切走弹窗。
    let finishPush!: (value: unknown) => void;
    mocks.pushLocalBranch.mockReturnValueOnce(new Promise((resolve) => (finishPush = resolve)));
    await fireEvent.contextMenu(featOption, { clientX: 50, clientY: 50 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "推送并建立上游" }));
    await waitFor(() => expect(mocks.pushLocalBranch).toHaveBeenCalledTimes(1));

    await fireEvent.contextMenu(featOption, { clientX: 50, clientY: 50 });
    const busyCompare = within(screen.getByRole("menu")).getByRole("menuitem", { name: /与当前分支对比/ });
    expect(busyCompare.getAttribute("aria-disabled")).toBe("true");
    expect(busyCompare.getAttribute("title")).toContain("正在推送 feat/compare");
    finishPush({ generation: 5, branches: sampleBranches, snapshot: makeOpened().snapshot });
  });

  it("BranchDialog 非当前分支与无 HEAD 状态按预期触发或灰显对比入口", async () => {
    const onCompare = vi.fn();
    render(BranchDialog, {
      props: {
        opened: makeOpened(),
        disabled: false,
        onClose: vi.fn(),
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onCompare,
        branchGroups: false,
        nextId: () => 2,
      },
    });

    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBeGreaterThan(0));
    const featRow = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((row) =>
      row.textContent?.includes("feat/compare"),
    )!;
    await fireEvent.contextMenu(featRow, { clientX: 80, clientY: 80 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "与当前分支对比…" }));
    expect(onCompare).toHaveBeenCalledWith({ kind: "local", name: "feat/compare", oid: OID_FEAT });
    cleanup();

    // 被其他工作区占用的分支也支持只读对比。
    const wtBranch: BranchRecord = {
      name: "wt-branch",
      remote: false,
      current: false,
      upstream: null,
      worktree: "/wt-other",
      targetOid: OID_FEAT,
    };
    mocks.branchState.mockResolvedValueOnce({
      generation: 4,
      branches: [...sampleBranches, wtBranch],
      snapshot: makeOpened().snapshot,
    });
    render(BranchDialog, {
      props: {
        opened: makeOpened(),
        disabled: false,
        onClose: vi.fn(),
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onCompare,
        branchGroups: false,
        nextId: () => 22,
      },
    });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBeGreaterThan(2));
    const wtRow = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((row) =>
      row.textContent?.includes("wt-branch"),
    )!;
    await fireEvent.contextMenu(wtRow, { clientX: 80, clientY: 80 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "与当前分支对比…" }));
    expect(onCompare).toHaveBeenLastCalledWith({ kind: "local", name: "wt-branch", oid: OID_FEAT });
    cleanup();

    // 空仓库无 HEAD 时灰显说明原因。
    const unbornOpened = makeOpened({
      snapshot: {
        ...makeOpened().snapshot,
        branch: { ...makeOpened().snapshot.branch, unborn: true, headOid: null },
      },
    });
    mocks.branchState.mockResolvedValueOnce({ generation: 4, branches: sampleBranches, snapshot: unbornOpened.snapshot });
    render(BranchDialog, {
      props: {
        opened: unbornOpened,
        disabled: false,
        onClose: vi.fn(),
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onCompare,
        branchGroups: false,
        nextId: () => 3,
      },
    });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBeGreaterThan(0));
    const featRowUnborn = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((row) =>
      row.textContent?.includes("feat/compare"),
    )!;
    await fireEvent.contextMenu(featRowUnborn, { clientX: 80, clientY: 80 });
    const unbornItem = within(screen.getByRole("menu")).getByRole("menuitem", { name: /与当前分支对比/ });
    expect(unbornItem.getAttribute("aria-disabled")).toBe("true");
    expect(unbornItem.getAttribute("title")).toContain("无 HEAD");
    cleanup();

    // BranchDialog 写入在途（writeInFlight）时禁用「与当前分支对比…」，防止绕过 locked 状态卸载弹窗。
    let finishSwitch!: (value: unknown) => void;
    mocks.switchBranch.mockReturnValueOnce(new Promise((resolve) => (finishSwitch = resolve)));
    mocks.branchState.mockResolvedValueOnce({ generation: 4, branches: sampleBranches, snapshot: makeOpened().snapshot });
    render(BranchDialog, {
      props: {
        opened: makeOpened(),
        disabled: false,
        onClose: vi.fn(),
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onCompare,
        branchGroups: false,
        nextId: () => 24,
      },
    });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBeGreaterThan(0));
    const featRowWriting = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((row) =>
      row.textContent?.includes("feat/compare"),
    )!;
    await fireEvent.click(featRowWriting);
    await waitFor(() => expect(mocks.switchBranch).toHaveBeenCalledTimes(1));

    await fireEvent.contextMenu(featRowWriting, { clientX: 80, clientY: 80 });
    const writingCompare = within(screen.getByRole("menu")).getByRole("menuitem", { name: /与当前分支对比/ });
    expect(writingCompare.getAttribute("aria-disabled")).toBe("true");
    expect(writingCompare.getAttribute("title")).toBeTruthy();
    finishSwitch({ generation: 5, branches: sampleBranches, snapshot: makeOpened().snapshot });
  });

  it("R5/R11：支持在引用选择器中解析任意提交 OID（git rev-parse）对比，并提供进入审阅工作台入口", async () => {
    const OID_COMMIT = "9".repeat(40);
    mocks.resolveRevision.mockResolvedValueOnce({
      generation: 4,
      input: "9999999",
      oid: OID_COMMIT,
      summary: "fix: arbitrary commit",
      authorName: "Alice",
      authoredAt: 1_700_000_000,
    });
    const onOpenReview = vi.fn();

    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: null,
        nextId: () => 25,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
        onOpenReview,
      },
    });

    await fireEvent.click(screen.getByRole("button", { name: "目标引用" }));
    const dialog = await screen.findByRole("dialog", { name: "选择目标引用" });
    const searchInput = within(dialog).getByRole("combobox");
    await fireEvent.input(searchInput, { target: { value: "9999999" } });

    const resolveBtn = await within(dialog).findByRole("button", { name: /解析.*9999999|按提交号/ });
    await fireEvent.click(resolveBtn);

    await waitFor(() => expect(mocks.resolveRevision).toHaveBeenCalledWith("/repo", "9999999", 4, 25));
    await waitFor(() => expect(mocks.compareFiles).toHaveBeenCalledWith("/repo", OID_MAIN, OID_COMMIT, 4, 25));

    const reviewBtn = await screen.findByRole("button", { name: /在审阅工作台打开|本地审阅/ });
    await fireEvent.click(reviewBtn);
    expect(onOpenReview).toHaveBeenCalledWith(
      expect.objectContaining({ oid: OID_MAIN }),
      expect.objectContaining({ kind: "commit", oid: OID_COMMIT }),
    );
  });
});

describe("R14 CompareModal 文件行用外部对比工具查看两个版本", () => {
  const empty = () => ({ presetId: null, executable: "", args: [] });
  const externalTools = {
    repoKey: "/repo",
    config: {
      editor: empty(),
      terminal: empty(),
      diffTool: empty(),
      mergeTool: empty(),
      tools: [
        { id: "bc", kind: "diffTool" as const, presetId: "bcompare", name: "Beyond Compare", executable: "C:/BCompare.exe", args: [] },
        { id: "meld", kind: "diffTool" as const, presetId: "meld", name: "Meld", executable: "C:/Meld.exe", args: [] },
      ],
      defaults: { diffTool: "bc" },
      repoDefaults: {},
    },
  };

  it("右键 / 菜单键给出带工具名的外部对比，请求带 oldRev=基线提交、newRev=目标提交与原路径", async () => {
    mocks.compareFiles.mockResolvedValue({
      generation: 4,
      base: OID_MAIN,
      head: OID_FEAT,
      files: [{ path: "src/new.ts", originalPath: "src/old.ts", status: "renamed", additions: 1, deletions: 0 }, ...sampleFiles],
    });
    const onExternalTool = vi.fn();
    render(CompareModal, {
      props: {
        opened: makeOpened(),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        nextId: () => 11,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
        onExternalTool,
        externalTools,
      },
    });
    const listbox = await screen.findByRole("listbox", { name: "差异文件列表" });
    const row = await waitFor(() => {
      const node = listbox.querySelector<HTMLElement>('[data-compare-file="src/new.ts"]');
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.contextMenu(row, { clientX: 30, clientY: 30 });
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "用 Beyond Compare 对比" }));
    expect(onExternalTool).toHaveBeenLastCalledWith({
      kind: "diffTool",
      relativePath: "src/new.ts",
      originalPath: "src/old.ts",
      oldRev: OID_MAIN,
      newRev: OID_FEAT,
      toolId: null,
    });

    await waitFor(() => expect(listbox.querySelector('[aria-selected="true"]')?.getAttribute("data-compare-file")).toBe("src/new.ts"));
    await fireEvent.keyDown(listbox, { key: "ContextMenu" });
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "用 Meld 对比" }));
    expect(onExternalTool).toHaveBeenLastCalledWith(expect.objectContaining({ relativePath: "src/new.ts", oldRev: OID_MAIN, newRev: OID_FEAT, toolId: "meld" }));
  });

  it("远端仓库：外部对比置灰并说明仅支持本地仓库", async () => {
    const onExternalTool = vi.fn();
    render(CompareModal, {
      props: {
        opened: makeOpened({ summary: { name: "remote", path: "ssh://host/srv/repo" } }),
        initialBase: { kind: "local", name: "main", oid: OID_MAIN },
        initialHead: { kind: "local", name: "feat/compare", oid: OID_FEAT },
        nextId: () => 11,
        onGeneration: vi.fn(),
        onClose: vi.fn(),
        onExternalTool,
        externalTools,
      },
    });
    const listbox = await screen.findByRole("listbox", { name: "差异文件列表" });
    const row = await waitFor(() => {
      const node = listbox.querySelector<HTMLElement>('[data-compare-file="src/app.ts"]');
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.contextMenu(row, { clientX: 30, clientY: 30 });
    const item = within(rootMenu()).getByRole("menuitem", { name: /用 Beyond Compare 对比/ });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(rootMenu().textContent).toContain("外部本机工具仅支持本地仓库");
    await fireEvent.click(item);
    expect(onExternalTool).not.toHaveBeenCalled();
  });
});
