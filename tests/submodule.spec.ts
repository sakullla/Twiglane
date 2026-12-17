import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cloneRepository = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { cloneRepository, remoteState: vi.fn(), branchState: vi.fn(), tagState: vi.fn() },
  pickDirectory: vi.fn(),
}));

import { pickDirectory } from "../src/lib/api";
import DiffView from "../src/lib/components/DiffView.svelte";
import FileList from "../src/lib/components/FileList.svelte";
import RepoDialogs from "../src/lib/components/RepoDialogs.svelte";
import { remoteRepositoryKey } from "../src/lib/remote-worktree";
import {
  submoduleChangeLabel,
  submoduleCommitDetail,
  submoduleDiffFromPatch,
  submoduleNeedsUpdate,
  submoduleRepositoryPath,
} from "../src/lib/submodule";
import type { DiffResponse, FileChange, OpenedRepository, SubmoduleEntry } from "../src/lib/types";

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);

function gitlinkRow(extra: Partial<FileChange> = {}): FileChange {
  return {
    path: "libs/lib",
    originalPath: null,
    staged: "none",
    unstaged: "modified",
    untracked: false,
    unmerged: false,
    submodule: { commitChanged: true, modified: false, untracked: false },
    ...extra,
  };
}

describe("子模块辅助规则", () => {
  it("从补丁认出 gitlink 差异，普通文件里同样的文字不算", () => {
    const patch = [
      "diff --git a/libs/lib b/libs/lib",
      "index 1111111..2222222 160000",
      "--- a/libs/lib",
      "+++ b/libs/lib",
      "@@ -1 +1 @@",
      `-Subproject commit ${OLD}`,
      `+Subproject commit ${NEW}`,
    ].join("\n");
    expect(submoduleDiffFromPatch(patch)).toEqual({ oldOid: OLD, newOid: NEW, dirty: false });
    const added = ["diff --git a/s b/s", "new file mode 160000", "index 0000000..1111111", "@@ -0,0 +1 @@", `+Subproject commit ${OLD}-dirty`].join("\n");
    expect(submoduleDiffFromPatch(added)).toEqual({ oldOid: null, newOid: OLD, dirty: true });
    const text = ["diff --git a/a.txt b/a.txt", "index 1..2 100644", "@@ -1 +1 @@", `-Subproject commit ${OLD}`, "+x"].join("\n");
    expect(submoduleDiffFromPatch(text)).toBeNull();
  });

  it("子模块作为仓库打开时沿用本机分隔符，SSH 远端保持同一台主机", () => {
    expect(submoduleRepositoryPath("/work/app", "libs/lib")).toBe("/work/app/libs/lib");
    expect(submoduleRepositoryPath("C:/work/app/", "libs/lib")).toBe("C:/work/app/libs/lib");
    expect(submoduleRepositoryPath("C:\\work\\app", "libs/lib")).toBe("C:\\work\\app\\libs\\lib");
    const remote = remoteRepositoryKey("host-a", "/srv/app");
    expect(submoduleRepositoryPath(remote, "libs/lib")).toBe(remoteRepositoryKey("host-a", "/srv/app/libs/lib"));
  });

  it("状态文字区分未初始化、指针变化与内部修改", () => {
    const entry = (state: SubmoduleEntry["state"]): SubmoduleEntry => ({ path: "x", oid: OLD, state });
    expect(submoduleNeedsUpdate(entry("uninitialized"))).toBe(true);
    expect(submoduleNeedsUpdate(entry("pointerChanged"))).toBe(true);
    expect(submoduleNeedsUpdate(entry("checkedOut"))).toBe(false);
    expect(submoduleNeedsUpdate(entry("conflict"))).toBe(false);
    expect(submoduleChangeLabel({ commitChanged: true, modified: true, untracked: true })).toBe("子模块 · 指针变化、内有修改、内有未跟踪文件");
    expect(submoduleChangeLabel({ commitChanged: false, modified: false, untracked: false }, entry("uninitialized"))).toBe("子模块 · 未初始化");
  });

  it("提交说明区分当前检出与仓库记录：指针变化时 oid 是当前检出的提交", () => {
    expect(submoduleCommitDetail({ path: "x", oid: OLD, state: "checkedOut" })).toBe("仓库记录 11111111");
    expect(submoduleCommitDetail({ path: "x", oid: OLD, state: "uninitialized" })).toBe("仓库记录 11111111");
    expect(submoduleCommitDetail({ path: "x", oid: NEW, state: "pointerChanged", recordedOid: OLD })).toBe(
      "当前检出 22222222 · 仓库记录 11111111",
    );
    // 旧远端组件没有 recordedOid：只说当前检出，不把它冒称为记录的提交。
    expect(submoduleCommitDetail({ path: "x", oid: NEW, state: "pointerChanged" })).toBe("当前检出 22222222");
    expect(submoduleCommitDetail({ path: "x", oid: "0".repeat(40), state: "conflict" })).not.toContain("00000000");
  });
});

describe("gitlink 差异卡片", () => {
  const base: DiffResponse = {
    generation: 3,
    path: "libs/lib",
    staged: false,
    binary: false,
    text: null,
    summary: "子模块指针从 11111111 变为 22222222。",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "s",
    hunks: [{ index: 0, header: "@@ -1 +1 @@", complete: true, stageable: true, startLine: 0, lineCount: 3 }],
    lines: [
      { kind: "hunk", text: "@@ -1 +1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "del", text: `Subproject commit ${OLD}`, oldNo: 1, newNo: null, hunkIndex: 0 },
      { kind: "add", text: `Subproject commit ${NEW}`, oldNo: null, newNo: 1, hunkIndex: 0 },
    ],
    offset: 0,
    totalLines: 3,
    submodule: { oldOid: OLD, newOid: NEW, dirty: true },
  };
  const props = (extra: Record<string, unknown> = {}) => ({
    selection: { path: "libs/lib", side: "unstaged" as const },
    diff: base,
    error: null,
    loading: false,
    disabled: false,
    onStageHunk: () => {},
    onLoadMore: () => {},
    ...extra,
  });

  it("显示新旧提交 Hash 与「打开子模块」，不画「Subproject commit」文本行", async () => {
    const onOpenSubmodule = vi.fn();
    render(DiffView, { props: props({ onOpenSubmodule }) });
    const card = document.querySelector("[data-submodule-diff]") as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.querySelector("[data-submodule-old]")?.textContent).toContain(OLD.slice(0, 12));
    expect(card.querySelector("[data-submodule-new]")?.textContent).toContain(NEW.slice(0, 12));
    expect(card.querySelector("[data-submodule-old] code")?.getAttribute("title")).toBe(OLD);
    expect(card.querySelector("[data-submodule-dirty]")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "差异文本" })).toBeNull();
    await fireEvent.click(within(card).getByRole("button", { name: /打开子模块/ }));
    expect(onOpenSubmodule).toHaveBeenCalledWith("libs/lib");
  });

  it("新增子模块没有旧提交；没有打开入口时不显示按钮", () => {
    render(DiffView, { props: props({ diff: { ...base, submodule: { oldOid: null, newOid: NEW, dirty: false } } }) });
    const card = document.querySelector("[data-submodule-diff]") as HTMLElement;
    expect(card.querySelector("[data-submodule-old]")?.textContent).toContain("没有旧提交");
    expect(card.querySelector("[data-submodule-dirty]")).toBeNull();
    expect(within(card).queryByRole("button", { name: /打开子模块/ })).toBeNull();
  });
});

describe("改动列表里的子模块", () => {
  const props = (extra: Record<string, unknown> = {}) => ({
    files: [gitlinkRow(), gitlinkRow({ path: "a.txt", submodule: null })],
    selected: null,
    query: "",
    disabled: false,
    onQuery: vi.fn(),
    onSelect: vi.fn(),
    onStage: vi.fn(),
    onUnstage: vi.fn(),
    ...extra,
  });

  it("子模块行标出状态并可作为仓库打开；未初始化的子模块在列表上方给出初始化入口", async () => {
    const submodules: SubmoduleEntry[] = [
      { path: "libs/lib", oid: NEW, state: "pointerChanged" },
      { path: "libs/new", oid: OLD, state: "uninitialized" },
      { path: "libs/ok", oid: OLD, state: "checkedOut" },
    ];
    const onSubmoduleUpdate = vi.fn();
    const onOpenSubmodule = vi.fn();
    render(FileList, { props: props({ submodules, onSubmoduleUpdate, onOpenSubmodule }) });
    const row = screen.getByRole("option", { name: "libs/lib" });
    expect(row.querySelector("[data-submodule-tag]")?.textContent).toBe("子模块 · 指针变化");
    expect(screen.getByRole("option", { name: "a.txt" }).querySelector("[data-submodule-tag]")).toBeNull();
    await fireEvent.click(within(row).getByRole("button", { name: "打开" }));
    expect(onOpenSubmodule).toHaveBeenCalledWith("libs/lib");

    const bar = document.querySelector("[data-submodule-bar]") as HTMLElement;
    expect(bar.textContent).toContain("2 个子模块需要初始化或更新");
    expect(bar.querySelector('[data-submodule-row="libs/ok"]')).toBeNull();
    const pending = bar.querySelector('[data-submodule-row="libs/new"]') as HTMLElement;
    expect(pending.querySelector("[data-submodule-state]")?.textContent).toBe("未初始化");
    await fireEvent.click(within(pending).getByRole("button", { name: "初始化" }));
    expect(onSubmoduleUpdate).toHaveBeenLastCalledWith(["libs/new"]);
    await fireEvent.click(within(bar).getByRole("button", { name: "全部更新" }));
    expect(onSubmoduleUpdate).toHaveBeenLastCalledWith(["libs/lib", "libs/new"]);
  });

  it("全部子模块已检出时不显示子模块条；写入进行中入口禁用", () => {
    const view = render(FileList, {
      props: props({ submodules: [{ path: "libs/lib", oid: NEW, state: "checkedOut" }], onSubmoduleUpdate: vi.fn() }),
    });
    expect(document.querySelector("[data-submodule-bar]")).toBeNull();
    view.unmount();
    render(FileList, {
      props: props({ disabled: true, submodules: [{ path: "libs/new", oid: OLD, state: "uninitialized" }], onSubmoduleUpdate: vi.fn() }),
    });
    const button = within(document.querySelector("[data-submodule-bar]") as HTMLElement).getByRole("button", { name: "初始化" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("克隆窗口：同时初始化子模块", () => {
  const opened = null as OpenedRepository | null;
  const repoProps = () => ({
    mode: "clone" as const,
    opened,
    disabled: false,
    onClose: vi.fn(),
    onBusy: vi.fn(),
    onSnapshot: vi.fn(),
    onOpened: vi.fn(),
    onFailure: vi.fn(),
    onNotice: vi.fn(),
    onOpenHistory: vi.fn(),
    nextId: () => 5,
  });

  const cloned = { summary: { path: "/parent/r", name: "r" } };

  beforeEach(() => {
    cloneRepository.mockReset();
    cloneRepository.mockResolvedValue({ path: "/parent/r", opened: cloned });
    vi.mocked(pickDirectory).mockResolvedValue("/parent");
  });

  async function fillAndStart() {
    await fireEvent.input(screen.getByLabelText("远程地址"), { target: { value: "https://e.com/r.git" } });
    await fireEvent.click(screen.getByRole("button", { name: /选择目录/ }));
    const start = screen.getByRole("button", { name: /开始克隆/ });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    await fireEvent.click(start);
    await tick();
  }

  it("缺省折叠在更多选项里且不勾选：请求与普通克隆一致", async () => {
    const props = repoProps();
    render(RepoDialogs, { props });
    const more = document.querySelector<HTMLDetailsElement>("[data-clone-more]")!;
    expect(more).toBeTruthy();
    expect(more.open).toBe(false);
    await fillAndStart();
    await waitFor(() => expect(cloneRepository).toHaveBeenCalledTimes(1));
    expect(cloneRepository.mock.calls[0]).toEqual(["https://e.com/r.git", "/parent", "", 5, null]);
    await waitFor(() => expect(props.onOpened).toHaveBeenCalledWith(cloned));
  });

  it("展开更多选项并勾选后克隆带上 recurseSubmodules", async () => {
    const props = repoProps();
    render(RepoDialogs, { props });
    await fireEvent.click(screen.getByText("更多选项"));
    const box = screen.getByRole("checkbox", { name: /同时初始化子模块/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await fireEvent.click(box);
    await fillAndStart();
    await waitFor(() => expect(cloneRepository).toHaveBeenCalledTimes(1));
    expect(cloneRepository.mock.calls[0]).toEqual(["https://e.com/r.git", "/parent", "", 5, null, true]);
    await waitFor(() => expect(props.onOpened).toHaveBeenCalledWith(cloned));
  });
});
