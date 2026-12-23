import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscardBackup, DiscardResult, DiscardRestoreResult, OpenedRepository, StatusSnapshot } from "../src/lib/types";

const discardBackupsList = vi.hoisted(() => vi.fn());
const discardBackupRestore = vi.hoisted(() => vi.fn());
const discardChanges = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { reflogList: async () => ({ entries: [{ oid: "abcdef123", message: "commit demo" }] }), discardBackupsList, discardBackupRestore, discardChanges },
}));

import DiscardBackups, { conflictReason, resolveRestoreRetry } from "../src/lib/components/DiscardBackups.svelte";
import RecoveryActions from "../src/lib/components/RecoveryActions.svelte";
import { discardActionLabel } from "../src/lib/resolve";

const NOW = Math.floor(Date.now() / 1000);

const snapshot: StatusSnapshot = {
  generation: 4,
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
  files: [
    { path: "src/app.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
    { path: "assets/huge.bin", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
  ],
};

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  snapshot,
  draft: "",
  watchDegraded: false,
};

const backups: DiscardBackup[] = [
  {
    id: "1700000300000-2",
    createdAt: NOW - 300,
    expiresAt: NOW - 300 + 7 * 86400,
    files: [
      { path: "src/app.ts", untracked: false, hasWorktree: true, hasIndex: true, size: 2048 },
      { path: "notes.txt", untracked: true, hasWorktree: true, hasIndex: false, size: 12 },
    ],
    skipped: ["assets/huge.bin"],
  },
  {
    id: "1700000000000-1",
    createdAt: NOW - 3 * 86400,
    expiresAt: NOW + 4 * 86400,
    files: [{ path: "README.md", untracked: false, hasWorktree: true, hasIndex: true, size: 400 }],
  },
];

function restoreResult(extra: Partial<DiscardRestoreResult> = {}): DiscardRestoreResult {
  return { generation: 6, id: backups[0].id, restored: [], conflicts: [], skipped: [], snapshot: { ...snapshot, generation: 6 }, ...extra };
}

function renderBackups(extra: Record<string, unknown> = {}) {
  const onSnapshot = vi.fn();
  const onNotice = vi.fn();
  const onClose = vi.fn();
  const view = render(DiscardBackups, {
    props: { opened, disabled: false, nextId: () => 9, onClose, onSnapshot, onNotice, ...extra },
  });
  return { ...view, onSnapshot, onNotice, onClose };
}

beforeEach(() => {
  discardBackupsList.mockReset();
  discardBackupRestore.mockReset();
  discardChanges.mockReset();
  discardBackupsList.mockResolvedValue({ generation: 5, backups: structuredClone(backups) });
});

afterEach(() => {
  cleanup();
});

describe("最近放弃：列表与恢复（R17）", () => {
  it("列出最近放弃（新的在前），默认展开最近一次，显示文件、未备份项与过期时间", async () => {
    renderBackups();
    const list = await screen.findByRole("list", { name: "最近放弃的改动" });
    const items = within(list).getAllByRole("listitem").filter((item) => item.hasAttribute("data-backup-id"));
    expect(items.map((item) => item.getAttribute("data-backup-id"))).toEqual(backups.map((backup) => backup.id));
    const toggles = within(list).getAllByRole("button", { name: /放弃/ }).filter((button) => button.hasAttribute("aria-expanded"));
    expect(toggles[0].getAttribute("aria-expanded")).toBe("true");
    expect(toggles[1].getAttribute("aria-expanded")).toBe("false");
    expect(toggles[0].textContent).toContain("2 个文件");
    expect(toggles[0].textContent).toContain("1 个未备份");
    expect(toggles[0].textContent).toContain("天后过期");
    expect(screen.getByRole("button", { name: "恢复 src/app.ts" })).toBeTruthy();
    expect(screen.getByText("assets/huge.bin")).toBeTruthy();
    expect(screen.getByText(/当时没有备份，无法恢复/)).toBeTruthy();
    // 展开另一条
    await fireEvent.click(toggles[1]);
    expect(screen.getByRole("button", { name: "恢复 README.md" })).toBeTruthy();
    expect(discardBackupsList).toHaveBeenCalledWith("/repo", 4, 9);
  });

  it("整次恢复不带路径，成功后应用快照、提示结果并刷新列表", async () => {
    discardBackupRestore.mockResolvedValueOnce(restoreResult({ restored: ["src/app.ts", "notes.txt"], skipped: ["assets/huge.bin"] }));
    const { onSnapshot, onNotice } = renderBackups();
    const [restoreAll] = await screen.findAllByRole("button", { name: /恢复全部/ });
    await fireEvent.click(restoreAll);
    await waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(1));
    // generation 取列表返回的较新值
    expect(discardBackupRestore).toHaveBeenCalledWith("/repo", backups[0].id, null, [], 5, 9);
    expect(onNotice).toHaveBeenCalledWith("已恢复 2 个文件，1 个文件当时没有备份，无法恢复。");
    expect(screen.getByRole("status").textContent).toContain("已恢复 2 个文件");
    await waitFor(() => expect(discardBackupsList).toHaveBeenCalledTimes(2));
  });

  it("按文件恢复只传这一个路径", async () => {
    discardBackupRestore.mockResolvedValueOnce(restoreResult({ restored: ["notes.txt"] }));
    renderBackups();
    await fireEvent.click(await screen.findByRole("button", { name: "恢复 notes.txt" }));
    await waitFor(() => expect(discardBackupRestore).toHaveBeenCalledWith("/repo", backups[0].id, ["notes.txt"], [], 5, 9));
  });

  it("冲突项逐个确认覆盖或跳过：未全部选择前不能继续，继续时去掉跳过项并带上覆盖项", async () => {
    discardBackupRestore.mockResolvedValueOnce(
      restoreResult({
        conflicts: [
          { path: "src/app.ts", reason: "modified" },
          { path: "notes.txt", reason: "exists" },
        ],
      }),
    );
    discardBackupRestore.mockResolvedValueOnce(restoreResult({ restored: ["src/app.ts"] }));
    const { onSnapshot, onNotice } = renderBackups();
    const [restoreAll] = await screen.findAllByRole("button", { name: /恢复全部/ });
    await fireEvent.click(restoreAll);

    const conflicts = await screen.findByRole("list", { name: "恢复冲突" });
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("2 个文件在放弃后又有变化，还没有恢复任何文件");
    expect(within(conflicts).getByText("放弃后这个文件又被修改过")).toBeTruthy();
    expect(within(conflicts).getByText("原位置已经有新文件")).toBeTruthy();

    const continueButton = screen.getByRole("button", { name: /继续恢复/ }) as HTMLButtonElement;
    expect(continueButton.disabled).toBe(true);
    expect(continueButton.title).toContain("还有 2 个冲突文件没有选择");

    const appGroup = within(conflicts).getByRole("group", { name: "src/app.ts 的处理方式" });
    await fireEvent.click(within(appGroup).getByRole("button", { name: "覆盖" }));
    expect(within(appGroup).getByRole("button", { name: "覆盖" }).getAttribute("aria-pressed")).toBe("true");
    const notesGroup = within(conflicts).getByRole("group", { name: "notes.txt 的处理方式" });
    await fireEvent.click(within(notesGroup).getByRole("button", { name: "跳过" }));
    expect(continueButton.disabled).toBe(false);
    await fireEvent.click(continueButton);

    await waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(1));
    expect(discardBackupRestore).toHaveBeenLastCalledWith("/repo", backups[0].id, ["src/app.ts"], ["src/app.ts"], 6, 9);
    expect(onNotice).toHaveBeenCalledWith("已恢复 1 个文件，跳过 1 个有新改动的文件。");
    expect(screen.queryByRole("list", { name: "恢复冲突" })).toBeNull();
  });

  it("出现冲突时焦点移到冲突区的第一个操作，不落到 body", async () => {
    discardBackupRestore.mockResolvedValueOnce(restoreResult({ conflicts: [{ path: "notes.txt", reason: "modified" }] }));
    renderBackups();
    const button = await screen.findByRole("button", { name: "恢复 notes.txt" });
    button.focus();
    await fireEvent.click(button);
    await screen.findByRole("list", { name: "恢复冲突" });
    await waitFor(() => expect(document.activeElement?.textContent).toContain("全部跳过"));
    expect(document.activeElement?.closest("[data-restore-conflicts]")).toBeTruthy();
  });

  it("说明备份的时间与容量上限（7 天、最近 50 次、单次 200 MiB）", async () => {
    discardBackupsList.mockResolvedValueOnce({ generation: 5, backups: [] });
    renderBackups();
    expect(await screen.findByText("最近没有放弃的改动")).toBeTruthy();
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("最多保留 7 天");
    expect(dialog.textContent).toContain("只保留最近 50 次放弃，更早的会提前清理");
    expect(dialog.textContent).toContain("单次放弃最多备份 200 MiB");
  });

  it("冲突全部跳过时不再写入；取消恢复回到列表", async () => {
    discardBackupRestore.mockResolvedValue(restoreResult({ conflicts: [{ path: "notes.txt", reason: "deleted" }] }));
    renderBackups();
    await fireEvent.click(await screen.findByRole("button", { name: "恢复 notes.txt" }));
    await screen.findByRole("list", { name: "恢复冲突" });
    await fireEvent.click(screen.getByRole("button", { name: /全部跳过/ }));
    await fireEvent.click(screen.getByRole("button", { name: /继续恢复/ }));
    expect(discardBackupRestore).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toContain("冲突文件都已跳过，没有恢复任何文件");

    await fireEvent.click(screen.getByRole("button", { name: "恢复 notes.txt" }));
    await screen.findByRole("list", { name: "恢复冲突" });
    await fireEvent.click(screen.getByRole("button", { name: "取消恢复" }));
    expect(screen.getByRole("status").textContent).toContain("已取消恢复，没有写入任何文件");
    expect(screen.getByRole("list", { name: "最近放弃的改动" })).toBeTruthy();
  });

  it("从放弃提示进入：定位到这次放弃并立即整次恢复", async () => {
    discardBackupRestore.mockResolvedValueOnce(restoreResult({ id: backups[1].id, restored: ["README.md"] }));
    const { onSnapshot } = renderBackups({ focusId: backups[1].id, autoRestore: true });
    await waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(1));
    expect(discardBackupRestore).toHaveBeenCalledWith("/repo", backups[1].id, null, [], 5, 9);
    const focused = document.querySelector(`[data-backup-id="${backups[1].id}"]`);
    expect(focused?.classList.contains("focus")).toBe(true);
  });

  it("空列表、读取失败与远端旧组件使用统一空 / 错状态", async () => {
    discardBackupsList.mockResolvedValueOnce({ generation: 5, backups: [] });
    renderBackups();
    expect(await screen.findByText("最近没有放弃的改动")).toBeTruthy();
    cleanup();

    discardBackupsList.mockRejectedValueOnce({ code: "io", message: "读取失败" });
    discardBackupsList.mockResolvedValueOnce({ generation: 5, backups: [] });
    renderBackups();
    expect(await screen.findByText("读取最近放弃失败")).toBeTruthy();
    await fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: /重新读取/ }));
    expect(await screen.findByText("最近没有放弃的改动")).toBeTruthy();
    cleanup();

    discardBackupsList.mockRejectedValueOnce({ code: "remote_upgrade_required", message: "远端组件版本较旧，请升级后再使用最近放弃。" });
    renderBackups();
    expect(await screen.findByText("远端组件需要升级")).toBeTruthy();
    expect(screen.getByText("远端组件版本较旧，请升级后再使用最近放弃。")).toBeTruthy();
  });

  it("统一入口只转交原提交和操作记录的预览，旧组件不读取备份", async () => {
    const onUndo = vi.fn();
    const onReflog = vi.fn();
    renderBackups({ onUndo, onReflog, unavailable: "需要升级组件" });
    expect(await screen.findByText(/操作记录 · abcdef12/)).toBeTruthy();
    expect(screen.getByText("需要升级组件")).toBeTruthy();
    await fireEvent.click(screen.getByText("核对并预览撤销"));
    await fireEvent.click(screen.getByText("查看操作记录"));
    expect(onUndo).toHaveBeenCalledWith(snapshot.branch.headOid);
    expect(onReflog).toHaveBeenCalledOnce();
    expect(discardBackupsList).not.toHaveBeenCalled();
    expect(discardBackupRestore).not.toHaveBeenCalled();
  });

  it("关闭后迟到的备份清单不能自动恢复，未保存草稿阻止覆盖", async () => {
    let resolve!: (value: unknown) => void;
    discardBackupsList.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const auto = { focusId: backups[0].id, autoRestore: true };
    renderBackups(auto).unmount();
    resolve({ generation: 5, backups });
    renderBackups({ ...auto, dirtyPaths: ["src/app.ts"] });
    await screen.findByText(/有未保存的编辑/);
    expect(discardBackupRestore).not.toHaveBeenCalled();
  });

  it("过期的覆盖选择不可自动重放", async () => {
    discardBackupRestore.mockResolvedValueOnce(restoreResult({ conflicts: [{ path: "notes.txt", reason: "modified" }] }))
      .mockRejectedValueOnce({ code: "stale", generation: 7, message: "changed" });
    renderBackups();
    await fireEvent.click(await screen.findByRole("button", { name: "恢复 notes.txt" }));
    await fireEvent.click(await screen.findByRole("button", { name: /全部覆盖/ }));
    await fireEvent.click(screen.getByRole("button", { name: /继续恢复/ }));
    await screen.findByText(/覆盖选择已清除/);
    expect(discardBackupRestore).toHaveBeenCalledTimes(2);
  });

  it("写锁中恢复按钮禁用并说明原因", async () => {
    renderBackups({ disabled: true });
    const button = (await screen.findByRole("button", { name: "恢复 src/app.ts" })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toContain("正在读取或写入");
  });

  it("resolveRestoreRetry / conflictReason 纯函数", () => {
    const conflicts = [
      { path: "a", reason: "modified" },
      { path: "b", reason: "index_changed" },
    ];
    expect(resolveRestoreRetry(["a", "b", "c"], [], conflicts, new Map([["a", "overwrite"]]))).toBeNull();
    expect(
      resolveRestoreRetry(["a", "b", "c"], ["z"], conflicts, new Map([["a", "overwrite"], ["b", "skip"]])),
    ).toEqual({ paths: ["a", "c"], overwrite: ["a"], skipped: ["b"] });
    expect(conflictReason({ path: "x", reason: "index_changed" })).toContain("暂存区");
    expect(conflictReason({ path: "x", reason: "weird" })).toBe("无法确认放弃后的状态");
  });
});

describe("放弃确认：列出不备份的大文件（R17）", () => {
  function preview(extra: Partial<DiscardResult> = {}): DiscardResult {
    return {
      generation: 4,
      wrote: false,
      boundary: "取消不写入。",
      snapshot,
      files: snapshot.files.map((file) => ({
        path: file.path,
        originalPath: null,
        staged: "none",
        unstaged: "modified",
        untracked: false,
        impact: "未暂存的修改会回到当前提交。",
        recovery: "放弃前会先备份，7 天内可在「最近放弃」中恢复。",
      })),
      backupSkipped: ["assets/huge.bin"],
      ...extra,
    };
  }

  function renderRecovery() {
    const onNotice = vi.fn();
    const onDiscarded = vi.fn();
    const onSnapshot = vi.fn();
    render(RecoveryActions, {
      props: {
        opened,
        disabled: false,
        nextId: () => 2,
        onSnapshot,
        onFailure: () => {},
        onNotice,
        onMerge: () => {},
        onDiscarded,
      },
    });
    return { onNotice, onDiscarded, onSnapshot };
  }

  it("勾选到的不备份文件在确认前逐一列出并在行内标注；取消勾选后提示随之收起", async () => {
    discardChanges.mockResolvedValueOnce(preview());
    renderRecovery();
    await fireEvent.click(screen.getByRole("button", { name: discardActionLabel() }));
    await screen.findByText(/取消不写入/);
    // 溢出菜单入口默认只勾第一项：大文件未勾选，不提示
    expect(screen.queryByRole("list", { name: "不会备份的文件" })).toBeNull();
    expect(screen.getByText(/放弃前会先备份所选文件的当前内容/)).toBeTruthy();
    expect(document.querySelectorAll("[data-no-backup]")).toHaveLength(1);

    await fireEvent.click(screen.getByRole("button", { name: "全选" }));
    const unbacked = screen.getByRole("list", { name: "不会备份的文件" });
    expect(within(unbacked).getByText("assets/huge.bin")).toBeTruthy();
    expect(screen.getByText("以下 1 个文件超出单次 200 MiB 的备份上限或不是普通文件，不会备份，放弃后无法恢复。")).toBeTruthy();
    expect(screen.getByText(/备份最多保留 7 天，且只保留最近 50 次放弃，更早的会提前清理/)).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "全不选" }));
    expect(screen.queryByRole("list", { name: "不会备份的文件" })).toBeNull();
  });

  it("重排勾选顺序导致超限文件改变时，重新核对并再次确认后才写入", async () => {
    const files = preview().files;
    discardChanges.mockResolvedValueOnce(preview());
    const reordered = preview({ files: [files[1], files[0]], backupSkipped: ["src/app.ts"] });
    discardChanges.mockResolvedValueOnce(reordered).mockResolvedValueOnce(reordered)
      .mockResolvedValueOnce({ ...reordered, wrote: true, backupId: "reordered" });
    renderRecovery();
    await fireEvent.click(screen.getByRole("button", { name: discardActionLabel() }));
    await screen.findByText(/取消不写入/);
    const [first, second] = screen.getAllByRole("checkbox");
    await fireEvent.click(second);
    await fireEvent.click(first);
    await fireEvent.click(first);
    await fireEvent.click(screen.getByRole("button", { name: /个文件的修改$/ }));
    await screen.findByText(/备份范围有变化/);
    const paths = ["assets/huge.bin", "src/app.ts"];
    expect(discardChanges).toHaveBeenLastCalledWith("/repo", paths, false, 4, 2);
    expect(discardChanges.mock.calls.every((args) => !args[2])).toBe(true);
    expect(within(screen.getByRole("list", { name: "不会备份的文件" })).getByText("src/app.ts")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: /个文件的修改$/ }));
    await waitFor(() => expect(discardChanges).toHaveBeenLastCalledWith("/repo", paths, true, 4, 2));
  });

  it("放弃写入后提示可在最近放弃中恢复，并把结果交给外壳（带备份 ID）", async () => {
    discardChanges.mockResolvedValueOnce(preview());
    const rechecked = preview({ backupSkipped: [], files: preview().files.slice(0, 1) });
    discardChanges.mockResolvedValueOnce(rechecked);
    const written: DiscardResult = { ...rechecked, wrote: true, generation: 5, backupId: "1700000300000-3" };
    discardChanges.mockResolvedValueOnce(written);
    const { onNotice, onDiscarded, onSnapshot } = renderRecovery();
    await fireEvent.click(screen.getByRole("button", { name: discardActionLabel() }));
    await screen.findByText(/取消不写入/);
    await fireEvent.click(screen.getByRole("button", { name: /个文件的修改$/ }));
    await waitFor(() => expect(onDiscarded).toHaveBeenCalledWith(written, "/repo"));
    expect(onSnapshot).toHaveBeenCalledWith(written.snapshot);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("可在「最近放弃」中恢复（最多保留 7 天、最近 50 次放弃）"));
  });

  it("后端没有留下备份（旧远端组件）时不承诺可恢复", async () => {
    discardChanges.mockResolvedValueOnce(preview({ backupSkipped: undefined }));
    discardChanges.mockResolvedValueOnce({ ...preview(), wrote: true, generation: 5, files: preview().files.slice(0, 1), backupId: undefined });
    const { onNotice } = renderRecovery();
    await fireEvent.click(screen.getByRole("button", { name: discardActionLabel() }));
    await screen.findByText(/取消不写入/);
    expect(document.querySelectorAll("[data-no-backup]")).toHaveLength(0);
    await fireEvent.click(screen.getByRole("button", { name: /个文件的修改$/ }));
    await waitFor(() => expect(onNotice).toHaveBeenCalled());
    expect(onNotice.mock.calls[0][0]).not.toContain("最近放弃");
  });
});

describe("R9 次级页面设计系统收敛契约", () => {
  it("DiscardBackups 消除未定义 --border-subtle、死媒体查询并保留展开按钮焦点环", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const source = readFileSync(path.resolve(__dirname, "../src/lib/components/DiscardBackups.svelte"), "utf8");
    expect(source).not.toContain("--border-subtle");
    expect(source).not.toContain("@media (max-width: 600px)");
    expect(source).toContain("@container modal-body (max-width: 600px)");
    expect(source).toMatch(/\.discard-backup-toggle:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\)/);
  });
});
