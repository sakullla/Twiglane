import { tick } from "svelte";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchState, OpenedRepository } from "../src/lib/types";

const api = vi.hoisted(() => ({
  branchState: vi.fn(),
  switchBranch: vi.fn(),
  createBranch: vi.fn(),
  createBranchFrom: vi.fn(),
  renameBranch: vi.fn(),
  deleteBranch: vi.fn(),
  deleteRemoteBranch: vi.fn(),
  cancelRemote: vi.fn(),
  fetchBranches: vi.fn(),
  tagState: vi.fn(),
  openRepository: vi.fn(),
  repoHeads: vi.fn(),
  removeWorktree: vi.fn(),
  createWorktree: vi.fn(),
  openLinkedWorktree: vi.fn(),
  linkedWorktreeHeads: vi.fn(),
}));
const pickDirectory = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({ api, pickDirectory }));

import BranchDialog from "../src/lib/components/BranchDialog.svelte";

const snapshot = {
  generation: 4,
  branch: {
    name: "feature/ui",
    detached: false,
    unborn: false,
    headOid: "a".repeat(40),
    upstream: null,
    ahead: 0,
    behind: 0,
    liveRemoteChecked: false,
    remoteCheckedAtMs: null,
    remoteCheckStale: false,
  },
  files: [],
};
const opened: OpenedRepository = { summary: { name: "demo", path: "/repo" }, generation: 4, snapshot, draft: "", watchDegraded: false };

const state: BranchState = {
  generation: 4,
  branches: [
    { name: "feature/ui", remote: false, current: true, upstream: null, worktree: null },
    { name: "main", remote: false, current: false, upstream: "origin/main", worktree: null },
    { name: "origin/main", remote: true, current: false, upstream: null, worktree: null },
  ],
  snapshot,
};

function setup() {
  const handlers = { onClose: vi.fn(), onNotice: vi.fn(), onMergeBranch: vi.fn(), onFailure: vi.fn() };
  render(BranchDialog, {
    props: { opened, disabled: false, onBusy: vi.fn(), onSnapshot: vi.fn(), nextId: () => 7, ...handlers },
  });
  return handlers;
}

function rowOf(name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((row) => row.querySelector(".lr-title span")?.textContent === name);
  if (!found) throw new Error(`没有分支行 ${name}`);
  return found;
}

function rowNames(): string[] {
  return [...document.querySelectorAll<HTMLElement>(".branch-row")].map((row) => row.querySelector(".lr-title span")?.textContent ?? "");
}

function badgedBranchNames(): string[] {
  return [...document.querySelectorAll<HTMLElement>(".branch-row [data-default-branch]")].map(
    (chip) => chip.closest(".branch-row")?.querySelector(".lr-title span")?.textContent ?? "",
  );
}

function branchRecord(name: string, current = false, worktree: string | null = null, remote = false) {
  return { name, remote, current, upstream: null, worktree };
}

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset());
  pickDirectory.mockReset();
  globalThis.localStorage?.clear();
  api.branchState.mockResolvedValue(state);
  api.tagState.mockResolvedValue({ generation: 4, tags: [], snapshot });
  api.createBranchFrom.mockResolvedValue(state);
  api.renameBranch.mockResolvedValue(state);
  api.repoHeads.mockImplementation(async (paths: string[]) =>
    paths.map((path) => ({ path, branch: null, detached: null, missing: false, worktree: true, mainPath: "/repo" })),
  );
});

afterEach(() => cleanup());

describe("分支创建与工作区表单", () => {
  async function createForm(base = "", label = "") {
    const handlers = { onClose: vi.fn(), onNotice: vi.fn(), onFailure: vi.fn() };
    const view = render(BranchDialog, {
      props: {
        ...handlers,
        opened,
        disabled: false,
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        nextId: () => 7,
        startCreating: true,
        startInWorktree: true,
        startBase: base,
        startBaseLabel: label,
      },
    });
    const newMode = screen.getByRole("radio", { name: "新建分支" }) as HTMLButtonElement;
    await waitFor(() => expect(newMode.disabled).toBe(false));
    const form = document.querySelector<HTMLFormElement>("[data-branch-create]")!;
    const dir = screen.getByLabelText("工作区位置") as HTMLInputElement;
    const name = screen.getByLabelText("新建分支") as HTMLInputElement;
    const submit = screen.getByRole("button", { name: "创建并打开工作区" }) as HTMLButtonElement;
    return { ...handlers, view, newMode, form, dir, name, submit };
  }

  it("从标签开始，方向键切到已有分支只选本地分支，关闭工作区仍用原始标签", async () => {
    const oid = "b".repeat(40);
    const { newMode, dir, name, form } = await createForm(oid, "标签 v2.1");
    await fireEvent.input(name, { target: { value: "feature/备选" } });
    await fireEvent.keyDown(newMode, { key: "ArrowRight" });
    const existing = screen.getByRole("radio", { name: "检出已有分支" });
    expect(document.activeElement).toBe(existing);
    expect(existing.tabIndex).toBe(0);
    expect(newMode.tabIndex).toBe(-1);
    expect(screen.getByRole("button", { name: "要检出的已有本地分支" }).dataset.value).toBe("main");
    expect(dir.value).toBe("/repo-main");
    await fireEvent.keyDown(existing, { key: "End" });
    const trigger = screen.getByRole("button", { name: "游离提交的目标" });
    expect(trigger.dataset.value).toBe(oid);
    expect(dir.value).toBe("/repo-v2.1");
    await fireEvent.click(trigger);
    await fireEvent.input(screen.getByRole("combobox"), { target: { value: "deadbeef" } });
    await fireEvent.click(screen.getByRole("option", { name: /deadbeef/ }));
    expect(dir.value).toBe("/repo-deadbeef");
    await fireEvent.click(existing);
    expect(dir.value).toBe("/repo-main");
    await fireEvent.click(screen.getByRole("radio", { name: "游离提交" }));
    expect(dir.value).toBe("/repo-deadbeef");
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    expect(screen.getByRole("button", { name: "新分支的起点" }).dataset.value).toBe(oid);
    expect((screen.getByLabelText("新建分支") as HTMLInputElement).value).toBe("feature/备选");
    await fireEvent.submit(form);
    expect(api.createBranchFrom).toHaveBeenCalledWith("/repo", "feature/备选", oid, true, 4, 7);
    expect(api.createWorktree).not.toHaveBeenCalled();
  });

  it("工作区的自定义路径不随模式切换丢失，重置时用正在检出的分支", async () => {
    const { dir, name } = await createForm();
    await fireEvent.input(name, { target: { value: "topic" } });
    await fireEvent.input(dir, { target: { value: "/custom/folder" } });
    await fireEvent.click(screen.getByRole("radio", { name: "检出已有分支" }));
    expect(dir.value).toBe("/custom/folder");
    await fireEvent.click(screen.getByRole("button", { name: "放回仓库旁边" }));
    expect(dir.value).toBe("/repo-main");
    expect(document.activeElement).toBe(dir);
    await fireEvent.click(screen.getByRole("button", { name: "要检出的已有本地分支" }));
    await fireEvent.input(screen.getByRole("combobox"), { target: { value: "feature/ui" } });
    expect(screen.getByText("当前工作区")).toBeTruthy();
  });

  it("没有空闲分支或正在选择父目录时，直接提交表单也不会写入", async () => {
    api.branchState.mockResolvedValueOnce({ ...state, branches: state.branches.filter((branch) => branch.name !== "main") });
    const { form, newMode, submit, dir, name } = await createForm();
    await fireEvent.input(name, { target: { value: "topic" } });
    await fireEvent.click(screen.getByRole("radio", { name: "检出已有分支" }));
    expect(submit.disabled).toBe(true);
    expect(submit.title).toContain("没有空闲");
    await fireEvent.submit(form);
    await fireEvent.click(newMode);
    let picked!: (value: string) => void;
    pickDirectory.mockReturnValueOnce(new Promise((resolve) => { picked = resolve; }));
    await fireEvent.click(screen.getByRole("button", { name: /选择目录/ }));
    expect(submit.title).toContain("正在选择");
    await fireEvent.submit(form);
    expect(api.createWorktree).not.toHaveBeenCalled();
    expect(dir.value).toBe("/repo-topic");
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    picked("/wrong");
    await tick();
    expect((screen.getByLabelText("工作区位置") as HTMLInputElement).value).toBe("/repo-worktree");
  });

  it("重名和非法名称在输入框附近解释，输入法选词与表单提交均不能绕过检查", async () => {
    const { form, name, submit, onClose } = await createForm();
    for (const value of ["main", "feat/..bad", "bug/.hidden", "HEAD", "invalid name", "topic.lock/ok"]) {
      await fireEvent.input(name, { target: { value } });
      expect(name.getAttribute("aria-invalid")).toBe("true");
      expect(submit.disabled).toBe(true);
      expect(document.getElementById(name.getAttribute("aria-describedby")!)?.textContent).toContain(submit.title);
      await fireEvent.submit(form);
    }
    await fireEvent.input(name, { target: { value: "origin/main" } });
    expect(submit.disabled).toBe(false);
    await fireEvent.compositionStart(name);
    await fireEvent.keyDown(name, { key: "Escape", isComposing: true });
    await fireEvent.submit(form);
    await fireEvent.compositionEnd(name);
    expect(onClose).not.toHaveBeenCalled();
    expect(submit.disabled).toBe(false);
    expect(api.createWorktree).not.toHaveBeenCalled();
    await fireEvent.keyDown(submit, { key: "Escape" });
    expect(form.isConnected).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("重命名和新建执行相同的名称校验，输入法回车不提交", async () => {
    setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.contextMenu(rowOf("main"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const input = screen.getByLabelText(/重命名本地分支/);
    for (const value of ["feature/ui", "a//bad"]) {
      await fireEvent.input(input, { target: { value } });
      expect(input.getAttribute("aria-invalid")).toBe("true");
      await fireEvent.keyDown(input, { key: "Enter" });
    }
    await fireEvent.input(input, { target: { value: "valid" } });
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(api.renameBranch).not.toHaveBeenCalled();
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(api.renameBranch).toHaveBeenCalledWith("/repo", "main", "valid", 4, 7);
  });
});

describe("分支右键菜单", () => {
  it("给出切换、新建、合并、重命名、复制与删除；当前分支隐藏自指无意义项，仅保留合法操作", async () => {
    setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.contextMenu(rowOf("main"), { clientX: 100, clientY: 100 });
    let menu = screen.getByRole("menu");
    const labels = within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim() ?? "");
    for (const label of ["切换到此分支", "从此分支新建分支…", "合并到当前分支", "重命名…", "复制分支名", "删除分支…"]) {
      expect(labels.some((text) => text.startsWith(label)), label).toBe(true);
    }
    await fireEvent.keyDown(menu, { key: "Escape" });

    await fireEvent.contextMenu(rowOf("feature/ui"), { clientX: 100, clientY: 100 });
    menu = screen.getByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "切换到此分支" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "删除分支…" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /合并到当前分支/ })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "从此分支新建分支…" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "重命名…" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "复制分支名" })).toBeTruthy();
  });

  it("「⋯」按钮打开同一份菜单；合并交给外壳并预选来源", async () => {
    const { onMergeBranch } = setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "main 的更多操作" }));
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /合并到当前分支/ }));
    expect(onMergeBranch).toHaveBeenCalledWith("main");
  });

  it("变基到所点分支；当前分支不可用，其他工作区占用的分支和远程分支都可以当基底", async () => {
    api.branchState.mockResolvedValue({
      ...state,
      branches: [
        ...state.branches,
        { name: "shared", remote: false, current: false, upstream: null, worktree: "D:/other" },
      ],
    });
    const onRebaseBranch = vi.fn();
    render(BranchDialog, {
      props: {
        opened,
        disabled: false,
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onClose: vi.fn(),
        onMergeBranch: vi.fn(),
        onRebaseBranch,
        nextId: () => 7,
      },
    });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(3));
    await fireEvent.contextMenu(rowOf("main"), { clientX: 80, clientY: 80 });
    const ontoMain = within(screen.getByRole("menu")).getByRole("menuitem", { name: "把当前分支变基到此分支…" });
    expect(ontoMain.getAttribute("aria-disabled")).toBeNull();
    await fireEvent.click(ontoMain);
    expect(onRebaseBranch).toHaveBeenCalledWith("main");

    await fireEvent.contextMenu(rowOf("feature/ui"), { clientX: 80, clientY: 120 });
    const currentMenu = screen.getByRole("menu");
    expect(within(currentMenu).queryByRole("menuitem", { name: "把当前分支变基到此分支…" })).toBeNull();
    expect(within(currentMenu).getByRole("menuitem", { name: "从此分支新建分支…" })).toBeTruthy();

    await fireEvent.keyDown(currentMenu, { key: "Escape" });
    await fireEvent.contextMenu(rowOf("shared"), { clientX: 80, clientY: 160 });
    // 变基只改写当前分支：基底在别的工作区里检出并不妨碍，所以照常可用。
    const occupied = within(screen.getByRole("menu")).getByRole("menuitem", { name: "把当前分支变基到此分支…" });
    expect(occupied.getAttribute("aria-disabled")).toBeNull();
    await fireEvent.click(occupied);
    expect(onRebaseBranch).toHaveBeenLastCalledWith("shared");

    await fireEvent.click(screen.getByRole("tab", { name: /远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 origin" }));
    await waitFor(() => expect(rowOf("origin/main")).toBeTruthy());
    await fireEvent.contextMenu(rowOf("origin/main"), { clientX: 80, clientY: 200 });
    const remote = within(screen.getByRole("menu")).getByRole("menuitem", { name: "把当前分支变基到此分支…" });
    expect(remote.getAttribute("aria-disabled")).toBeNull();
    await fireEvent.click(remote);
    expect(onRebaseBranch).toHaveBeenLastCalledWith("origin/main");
  });

  it("从选中分支新建并切换：起点与切换选项一起传给后端，成功后关闭", async () => {
    const { onClose } = setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.contextMenu(rowOf("main"), { clientX: 100, clientY: 100 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "从此分支新建分支…" }));
    expect(screen.getByRole("button", { name: "新分支的起点" }).dataset.value).toBe("main");
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "hotfix/login" } });
    await fireEvent.click(screen.getByRole("button", { name: /创建并切换/ }));
    await waitFor(() => expect(api.createBranchFrom).toHaveBeenCalledWith("/repo", "hotfix/login", "main", true, 4, 7));
    expect(onClose).toHaveBeenCalled();
  });

  it("默认从当前分支创建；取消「创建后切换」时只创建、不关闭", async () => {
    const { onClose } = setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "spike" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "创建后切换过去" }));
    await fireEvent.click(screen.getByRole("button", { name: /创建分支/ }));
    await waitFor(() => expect(api.createBranchFrom).toHaveBeenCalledWith("/repo", "spike", "feature/ui", false, 4, 7));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("放到新工作区：默认放在仓库旁边，创建后打开新工作区，当前工作区不切换", async () => {
    api.createWorktree.mockResolvedValue({ path: "/work/demo-hotfix-login", branch: "hotfix/login", generation: 5 });
    const nextRepo = { ...opened, summary: { name: "demo-hotfix-login", path: "/work/demo-hotfix-login" } };
    api.openRepository.mockResolvedValue(nextRepo);
    const onOpened = vi.fn();
    const beforeOpen = vi.fn(async () => true);
    const onClose = vi.fn();
    const onNotice = vi.fn();
    render(BranchDialog, {
      props: {
        opened: { ...opened, summary: { name: "demo", path: "/work/demo" } },
        disabled: false,
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        nextId: () => 7,
        onClose,
        onNotice,
        onOpened,
        beforeOpen,
      },
    });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "hotfix/login" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    // 选了新工作区就不再问「创建后切换过去」：当前工作区本来就不动。
    expect(screen.queryByRole("checkbox", { name: "创建后切换过去" })).toBeNull();
    const location = screen.getByLabelText("工作区位置") as HTMLInputElement;
    expect(location.value).toBe("/work/demo-hotfix-login");
    await fireEvent.click(screen.getByRole("button", { name: /创建并打开工作区/ }));
    await waitFor(() =>
      expect(api.createWorktree).toHaveBeenCalledWith("/work/demo", "hotfix/login", "feature/ui", "/work", "demo-hotfix-login", 4, 7),
    );
    expect(api.createBranchFrom).not.toHaveBeenCalled();
    await waitFor(() => expect(beforeOpen).toHaveBeenCalledWith("/work/demo-hotfix-login"));
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith(nextRepo));
    expect(onClose).toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("当前工作区没有切换"));
  });

  it("工作区位置可以改；SSH 远端仓库同样可以放到新工作区（填写远端完整路径）", async () => {
    api.createWorktree.mockResolvedValue({ path: "D:/elsewhere/wt", branch: "spike", generation: 5 });
    api.openRepository.mockResolvedValue(opened);
    const view = render(BranchDialog, {
      props: { opened, disabled: false, onBusy: vi.fn(), onSnapshot: vi.fn(), onFailure: vi.fn(), onClose: vi.fn(), onNotice: vi.fn(), nextId: () => 7 },
    });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    await fireEvent.input(screen.getByLabelText("工作区位置"), { target: { value: "D:\\elsewhere\\wt" } });
    // 改过位置后再改分支名，不覆盖用户填的位置。
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "spike" } });
    expect((screen.getByLabelText("工作区位置") as HTMLInputElement).value).toBe("D:\\elsewhere\\wt");
    await fireEvent.click(screen.getByRole("button", { name: /创建并打开工作区/ }));
    await waitFor(() => expect(api.createWorktree).toHaveBeenCalledWith("/repo", "spike", "feature/ui", "D:\\elsewhere", "wt", 4, 7));
    view.unmount();

    render(BranchDialog, {
      props: {
        opened: { ...opened, summary: { name: "demo", path: "ssh://host/repo" } },
        disabled: false, onBusy: vi.fn(), onSnapshot: vi.fn(), onFailure: vi.fn(), onClose: vi.fn(), onNotice: vi.fn(), nextId: () => 7,
      },
    });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    // 默认位置按远端主机上的真实路径拼：放在仓库旁边；本机文件夹选择器选不到远端目录。
    const location = screen.getByLabelText("工作区位置") as HTMLInputElement;
    expect(location.value).toBe("/repo-worktree");
    const pick = screen.getByRole("button", { name: /选择目录/ }) as HTMLButtonElement;
    expect(pick.disabled).toBe(true);
    expect(pick.getAttribute("title")).toContain("远端主机上的完整路径");
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "spike" } });
    expect(location.value).toBe("/repo-spike");
    api.createWorktree.mockResolvedValueOnce({ path: "/repo-spike", branch: "spike", generation: 5 });
    api.openLinkedWorktree.mockResolvedValueOnce(opened);
    await fireEvent.click(screen.getByRole("button", { name: /创建并打开工作区/ }));
    await waitFor(() => expect(api.createWorktree).toHaveBeenLastCalledWith("ssh://host/repo", "spike", "feature/ui", "/", "repo-spike", 4, 7));
    // 新工作区在同一主机上由所属仓库的会话打开，不当作本机路径。
    await waitFor(() => expect(api.openLinkedWorktree).toHaveBeenCalledWith("ssh://host/repo", "/repo-spike"));
    expect(pickDirectory).not.toHaveBeenCalled();
  });

  it("选择目录：新工作区建在所选目录里，文件夹名继续跟随分支名，下次沿用该目录", async () => {
    api.createWorktree.mockResolvedValue({ path: "/mnt/trees/demo-spike", branch: "spike", generation: 5 });
    api.openRepository.mockResolvedValue(opened);
    pickDirectory.mockResolvedValue("/mnt/trees");
    const repo = { ...opened, summary: { name: "demo", path: "/work/demo" } };
    const props = { opened: repo, disabled: false, onBusy: vi.fn(), onSnapshot: vi.fn(), onFailure: vi.fn(), onClose: vi.fn(), onNotice: vi.fn(), nextId: () => 7 };
    const view = render(BranchDialog, { props });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    expect(screen.queryByRole("button", { name: /放回仓库旁边/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /选择目录/ }));
    // 对话框从当前位置的父目录打开。
    expect(pickDirectory).toHaveBeenCalledWith(expect.any(String), "/work");
    const location = screen.getByLabelText("工作区位置") as HTMLInputElement;
    await waitFor(() => expect(location.value).toBe("/mnt/trees/demo-worktree"));
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "spike" } });
    expect(location.value).toBe("/mnt/trees/demo-spike");
    const preview = document.getElementById("branch-worktree-preview");
    expect(preview?.textContent).toContain("/mnt/trees");
    expect(preview?.textContent).toContain("demo-spike");
    await fireEvent.click(screen.getByRole("button", { name: /创建并打开工作区/ }));
    await waitFor(() => expect(api.createWorktree).toHaveBeenCalledWith("/work/demo", "spike", "feature/ui", "/mnt/trees", "demo-spike", 4, 7));
    await waitFor(() => expect(api.openRepository).toHaveBeenCalled());
    view.unmount();

    // 再次新建：沿用上次的目录，并给出放回仓库旁边的入口。
    render(BranchDialog, { props });
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "next" } });
    const again = screen.getByLabelText("工作区位置") as HTMLInputElement;
    expect(again.value).toBe("/mnt/trees/demo-next");
    await fireEvent.click(screen.getByRole("button", { name: /放回仓库旁边/ }));
    expect(again.value).toBe("/work/demo-next");
    expect(screen.queryByRole("button", { name: /放回仓库旁边/ })).toBeNull();
  });

  it("手改过文件夹名后选择目录只换父目录；取消选择不改位置", async () => {
    setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "spike" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    const location = screen.getByLabelText("工作区位置") as HTMLInputElement;
    await fireEvent.input(location, { target: { value: "/old/my-tree" } });
    pickDirectory.mockResolvedValueOnce(null);
    await fireEvent.click(screen.getByRole("button", { name: /选择目录/ }));
    await waitFor(() => expect(pickDirectory).toHaveBeenCalledWith(expect.any(String), "/old"));
    expect(location.value).toBe("/old/my-tree");
    pickDirectory.mockResolvedValueOnce("D:\\trees");
    await fireEvent.click(screen.getByRole("button", { name: /选择目录/ }));
    await waitFor(() => expect(location.value).toBe("D:\\trees\\my-tree"));
  });

  it("工作区位置不是完整路径时就地说明原因，创建按钮不可用", async () => {
    setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "spike" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    const location = screen.getByLabelText("工作区位置") as HTMLInputElement;
    await fireEvent.input(location, { target: { value: "relative/tree" } });
    expect(location.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("branch-worktree-preview")?.textContent).toContain("需要一个完整路径");
    const submit = screen.getByRole("button", { name: /创建并打开工作区/ }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(submit.title).toContain("需要一个完整路径");
    await fireEvent.input(location, { target: { value: "" } });
    expect(submit.title).toBe("先填写工作区位置");
    await fireEvent.input(location, { target: { value: "/elsewhere/tree" } });
    expect(location.getAttribute("aria-invalid")).toBeNull();
    expect(submit.disabled).toBe(false);
    expect(api.createWorktree).not.toHaveBeenCalled();
  });

  it("从当前分支新建时起点落在「当前分支」选项上，不留空下拉", async () => {
    setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.contextMenu(rowOf("feature/ui"), { clientX: 100, clientY: 100 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "从此分支新建分支…" }));
    const base = screen.getByRole("button", { name: "新分支的起点" });
    expect(base.dataset.value).toBe("");
    expect(base.textContent).toContain("当前分支（feature/ui）");
  });

  it("从分支菜单新建：表单直接展开并聚焦名称，收起后起点不残留", async () => {
    setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.contextMenu(rowOf("main"), { clientX: 100, clientY: 100 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "从此分支新建分支…" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("新建分支")));
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "新建分支" })));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    expect(screen.getByRole("button", { name: "新分支的起点" }).dataset.value).toBe("");
  });

  it.each(["icon", "menu"])("%s 删除未合入分支：焦点落在取消，再次确认才带 force", async (entry) => {
    api.deleteBranch.mockRejectedValueOnce({ code: "branch_unmerged", message: "未合入" }).mockResolvedValueOnce(state);
    setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    if (entry === "menu") {
      await fireEvent.contextMenu(rowOf("main"), { clientX: 40, clientY: 40 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除分支…" }));
    } else {
      await fireEvent.click(screen.getByRole("button", { name: "删除 main" }));
    }
    await fireEvent.click(await screen.findByRole("button", { name: "删除分支" }));
    const force = await screen.findByRole("button", { name: "仍然删除" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "取消" })));
    expect(api.deleteBranch).toHaveBeenCalledTimes(1);
    expect(api.deleteBranch.mock.calls[0][2]).toBe(false);
    await fireEvent.click(force);
    await waitFor(() => expect(api.deleteBranch).toHaveBeenCalledTimes(2));
    expect(api.deleteBranch.mock.calls[1][2]).toBe(true);
    await waitFor(() => expect(document.querySelector("[data-modal-impact]")).toBeNull());
  });

  it("其它失败不升级强删：收起确认、焦点回到触发按钮", async () => {
    api.deleteBranch.mockRejectedValueOnce({ code: "unknown", message: "网络不可用" });
    const { onNotice } = setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    const trigger = screen.getByRole("button", { name: "删除 main" });
    trigger.focus();
    await fireEvent.click(trigger);
    await fireEvent.click(await screen.findByRole("button", { name: "删除分支" }));
    await waitFor(() => expect(document.querySelector("[data-modal-impact]")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(api.deleteBranch).toHaveBeenCalledTimes(1);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("远程删除卡住时可以取消：停止远程命令、收起确认框、刷新列表，不当作失败", async () => {
    api.branchState.mockResolvedValue({
      ...state,
      branches: [...state.branches, { name: "origin/old", remote: true, current: false, upstream: null, worktree: null }],
    });
    let reject!: (error: unknown) => void;
    api.deleteRemoteBranch.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    api.cancelRemote.mockImplementation(async () => {
      reject({ code: "cancelled", generation: 5, message: "已取消远程操作。" });
    });
    const { onNotice, onFailure } = setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("tab", { name: /远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 origin" }));
    await fireEvent.click(await screen.findByRole("button", { name: "删除远程 origin/old" }));
    await fireEvent.click(await screen.findByRole("button", { name: "从远程删除" }));
    await waitFor(() => expect(api.deleteRemoteBranch).toHaveBeenCalledTimes(1));
    const loads = api.branchState.mock.calls.length;
    const cancel = within(document.querySelector<HTMLElement>("[data-modal-impact]")!.closest("[role=dialog]")!).getByRole("button", { name: "取消" });
    expect((cancel as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(cancel);
    expect(api.cancelRemote).toHaveBeenCalledWith("/repo");
    await waitFor(() => expect(document.querySelector("[data-modal-impact]")).toBeNull());
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("已取消删除远程分支 origin/old")));
    expect(onFailure).not.toHaveBeenCalled();
    await waitFor(() => expect(api.branchState.mock.calls.length).toBeGreaterThan(loads));
  });

  it("远程删除：确认后才调用，失败时不报成功", async () => {
    api.branchState.mockResolvedValue({
      ...state,
      branches: [...state.branches, { name: "origin/old", remote: true, current: false, upstream: null, worktree: null }],
    });
    api.deleteRemoteBranch.mockRejectedValueOnce({ code: "unknown", message: "网络不可用" }).mockResolvedValueOnce(state);
    const { onNotice } = setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.click(screen.getByRole("tab", { name: /远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 origin" }));
    await fireEvent.click(await screen.findByRole("button", { name: "删除远程 origin/old" }));
    expect(api.deleteRemoteBranch).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole("button", { name: "从远程删除" }));
    await waitFor(() => expect(api.deleteRemoteBranch).toHaveBeenCalledTimes(1));
    expect(api.deleteRemoteBranch.mock.calls[0].slice(0, 4)).toEqual(["/repo", "origin", "old", true]);
    await waitFor(() => expect(document.querySelector("[data-modal-impact]")).toBeNull());
    expect(onNotice).not.toHaveBeenCalled();

    await fireEvent.click(await screen.findByRole("button", { name: "删除远程 origin/old" }));
    await fireEvent.click(await screen.findByRole("button", { name: "从远程删除" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已删除远程分支 origin/old"));
  });

  it("重命名区替换列表、焦点落在输入框；Esc 和取消后回到触发按钮", async () => {
    const { onClose } = setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    const more = screen.getByRole("button", { name: "main 的更多操作" });
    more.focus();
    await fireEvent.click(more);
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "重命名…" }));
    const input = await screen.findByLabelText(/重命名本地分支/);
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(document.querySelector<HTMLElement>(".branch-list")!.hidden).toBe(true);
    await fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(more));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("重命名写入在途时取消禁用、Esc 不收起，成功后焦点落在搜索框", async () => {
    let finish: (value: unknown) => void = () => {};
    api.renameBranch.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    setup();
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
    await fireEvent.contextMenu(rowOf("main"), { clientX: 100, clientY: 100 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "重命名…" }));
    const input = await screen.findByLabelText(/重命名本地分支/);
    const confirm = screen.getByRole("button", { name: "确认重命名" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    await fireEvent.input(input, { target: { value: "trunk" } });
    await fireEvent.click(confirm);
    await waitFor(() => expect(api.renameBranch).toHaveBeenCalledWith("/repo", "main", "trunk", 4, 7));
    await tick();
    expect((screen.getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.keyDown(input, { key: "Escape" });
    await tick();
    expect(document.querySelector("[data-branch-rename]")).toBeTruthy();
    finish(state);
    await waitFor(() => expect(document.querySelector("[data-branch-rename]")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("搜索分支")));
  });

  function occupiedState() {
    return {
      ...state,
      branches: [...state.branches, branchRecord("shared", false, "D:/other")],
    };
  }

  function dialogProps(extra: Record<string, unknown> = {}) {
    return {
      opened,
      disabled: false,
      blockedReason: null as string | null,
      onBusy: vi.fn(),
      onSnapshot: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onClose: vi.fn(),
      onOpened: vi.fn(),
      onMergeBranch: vi.fn(),
      nextId: () => 7,
      ...extra,
    };
  }

  it("创建工作区后的刷新延迟到窗口关闭，保留已创建结果且不再自动跳转", async () => {
    let finish!: (next: BranchState) => void;
    const props = dialogProps();
    const view = render(BranchDialog, { props });
    await waitFor(() => expect(rowOf("main")).toBeTruthy());
    api.createWorktree.mockResolvedValue({ path: "/repo-spike", branch: "spike", generation: 5 });
    api.branchState.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    await fireEvent.click(screen.getByRole("button", { name: "新建分支" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: "放到新工作区" }));
    await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "spike" } });
    await fireEvent.click(screen.getByRole("button", { name: /创建并打开工作区/ }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("/repo-spike"));
    view.unmount();
    props.onSnapshot.mockClear();
    finish(state);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.createWorktree).toHaveBeenCalledTimes(1);
    expect(props.onSnapshot).not.toHaveBeenCalled();
    expect(api.openRepository).not.toHaveBeenCalled();
    expect(props.onOpened).not.toHaveBeenCalled();
    expect(props.onBusy).toHaveBeenLastCalledWith(null);
  });

  it("其他工作区：菜单打开该路径，不把分支检出到当前工作区", async () => {
    api.branchState.mockResolvedValue(occupiedState());
    const next = { ...opened, summary: { name: "other", path: "D:/other" }, generation: 8 };
    api.openRepository.mockResolvedValue(next);
    const props = dialogProps();
    render(BranchDialog, { props });
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());
    // 点被占用的分支不会切换，而是直接给出能做的事。
    await fireEvent.click(rowOf("shared"));
    expect(screen.getByRole("menu")).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.keyDown(rowOf("shared"), { key: "Enter" });
    expect(screen.getByRole("menu")).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(api.switchBranch).not.toHaveBeenCalled();

    await fireEvent.contextMenu(rowOf("shared"), { clientX: 40, clientY: 40 });
    const menu = screen.getByRole("menu");
    // 切换、合并进它、重命名、删除分支都要先离开那个工作区：不再逐条灰着列出同一个原因。
    expect(within(menu).queryByRole("menuitem", { name: "切换到此分支" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "重命名…" })).toBeNull();
    expect(menu.textContent).toContain("已在工作区 other 中检出");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "打开此工作区" }));
    await waitFor(() => expect(api.openRepository).toHaveBeenCalledWith("D:/other", 7));
    expect(props.onOpened).toHaveBeenCalledWith(next);
    expect(props.onClose).toHaveBeenCalled();
    expect(props.onBusy).toHaveBeenCalledWith("open");
    expect(props.onBusy).toHaveBeenLastCalledWith(null);
    expect(api.switchBranch).not.toHaveBeenCalled();
  });

  it("其他工作区路径不存在或不是仓库时留在原仓库并说明原因", async () => {
    api.branchState.mockResolvedValue(occupiedState());
    api.openRepository
      .mockRejectedValueOnce({ code: "path_missing", message: "路径不存在，未创建或修改任何文件。" })
      .mockRejectedValueOnce({ code: "not_repository", message: "该目录不是 Git 仓库，未做任何修改。" });
    const props = dialogProps();
    render(BranchDialog, { props });
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());

    await fireEvent.contextMenu(rowOf("shared"), { clientX: 40, clientY: 40 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "打开此工作区" }));
    expect((await screen.findByRole("alert")).textContent).toContain("路径不存在，未创建或修改任何文件。");

    await fireEvent.contextMenu(rowOf("shared"), { clientX: 40, clientY: 80 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "打开此工作区" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("该目录不是 Git 仓库，未做任何修改。"));
    expect(api.openRepository).toHaveBeenCalledTimes(2);
    expect(props.onOpened).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(api.switchBranch).not.toHaveBeenCalled();
    expect(document.querySelector("[data-branch-status]")?.textContent).toContain("feature/ui");
  });

  it("当前仓库正在写入时不打开其他工作区，并说明原因", async () => {
    api.branchState.mockResolvedValue(occupiedState());
    const props = dialogProps();
    const view = render(BranchDialog, { props });
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());
    await view.rerender({ ...props, disabled: true, blockedReason: "正在写入，稍后再试" });
    await fireEvent.click(rowOf("shared"));
    await fireEvent.contextMenu(rowOf("shared"), { clientX: 24, clientY: 24 });
    const item = within(screen.getByRole("menu")).getByRole("menuitem", { name: "打开此工作区" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.getAttribute("title")).toBe("正在写入，稍后再试");
    await fireEvent.click(item);
    expect(api.openRepository).not.toHaveBeenCalled();
    expect(api.switchBranch).not.toHaveBeenCalled();
    expect(props.onOpened).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(document.querySelector("[data-branch-status]")?.textContent).toContain("feature/ui");
  });

  it("远程 HEAD 指向的本地分支才带默认徽章，远程同名分支不带", async () => {
    const { onMergeBranch } = await openListed(
      [
        branchRecord("feature/ui", true),
        branchRecord("main"),
        branchRecord("master"),
        branchRecord("release"),
        branchRecord("origin/main", false, null, true),
      ],
      "release",
    );
    expect(badgedBranchNames()).toEqual(["release"]);
    expect(rowOf("release").querySelector(".chip.current")).toBeNull();
    expect(document.querySelector(".branch-status [data-default-branch], .list-section [data-default-branch]")).toBeNull();
    await fireEvent.contextMenu(rowOf("release"), { clientX: 30, clientY: 30 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /合并到当前分支/ }));
    expect(onMergeBranch).toHaveBeenCalledWith("release");

    await fireEvent.click(screen.getByRole("tab", { name: /远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 origin" }));
    expect(rowOf("origin/main").querySelector("[data-default-branch]")).toBeNull();
  });

  it("当前分支同时是默认分支时，当前标记和徽章都在", async () => {
    await openListed([branchRecord("main", true), branchRecord("master")], "main", "main");
    const row = rowOf("main");
    expect(row.querySelector(".chip.current")?.textContent).toBe("当前");
    expect(row.querySelector("[data-default-branch]")?.textContent).toBe("默认");
    expect(badgedBranchNames()).toEqual(["main"]);
  });

  it("main、master、develop 都不存在时没有默认徽章", async () => {
    await openListed([branchRecord("topic", true), branchRecord("feature/extra")], null, "topic");
    expect(document.querySelector("[data-default-branch]")).toBeNull();
    expect(rowOf("topic").querySelector(".chip.current")).toBeTruthy();
  });

  it("当前分支所在组展开，分组标题不能检出，搜索显示完整名称", async () => {
    api.switchBranch.mockResolvedValue(state);
    const props = dialogProps();
    api.branchState.mockResolvedValue({
      ...state,
      defaultBranch: "main",
      branches: [
        branchRecord("feature/ui", true),
        branchRecord("feature/extra"),
        branchRecord("bugfix/login"),
        branchRecord("main"),
      ],
    });
    render(BranchDialog, { props });
    await waitFor(() => expect(rowNames()).toEqual(["main", "feature/ui", "feature/extra"]));
    expect(badgedBranchNames()).toEqual(["main"]);
    const title = screen.getByRole("button", { name: "收起分组 feature" });
    expect(title.getAttribute("role")).not.toBe("option");
    await fireEvent.click(title);
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 bugfix" }));
    expect(api.switchBranch).not.toHaveBeenCalled();
    expect(document.querySelector("[data-branch-status]")?.textContent).toContain("feature/ui");

    await fireEvent.input(screen.getByLabelText("搜索分支"), { target: { value: "feature/extra" } });
    await waitFor(() => expect(rowNames()).toEqual(["feature/extra"]));
    expect(document.querySelector(".branch-group")).toBeNull();
    expect(rowOf("feature/extra").querySelector(".lr-title span")?.textContent).toBe("feature/extra");
    await fireEvent.click(rowOf("feature/extra"));
    await waitFor(() => expect(api.switchBranch).toHaveBeenCalledWith("/repo", "feature/extra", 4, 7));
    expect(props.onMergeBranch).not.toHaveBeenCalled();
  });

  it("关闭分组后平铺完整名称，再次开启仍分组且当前分支不变", async () => {
    const props = dialogProps({ branchGroups: true });
    api.branchState.mockResolvedValue({
      ...state,
      defaultBranch: "main",
      branches: [
        branchRecord("feature/ui", true),
        branchRecord("feature/extra"),
        branchRecord("bugfix/login"),
        branchRecord("main"),
      ],
    });
    const view = render(BranchDialog, { props });
    await waitFor(() => expect(rowNames()).toEqual(["main", "feature/ui", "feature/extra"]));
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 bugfix" }));
    expect(rowNames()).toContain("bugfix/login");

    await view.rerender({ ...props, branchGroups: false });
    await waitFor(() => expect(rowNames()).toEqual(["feature/ui", "feature/extra", "bugfix/login", "main"]));
    expect(document.querySelector(".branch-group")).toBeNull();
    expect(badgedBranchNames()).toEqual(["main"]);
    expect(rowOf("bugfix/login").querySelector(".lr-title span")?.textContent).toBe("bugfix/login");

    await view.rerender({ ...props, branchGroups: true });
    await waitFor(() => expect(rowNames()).toEqual(["main", "feature/ui", "feature/extra"]));
    expect(screen.getByRole("button", { name: "展开分组 bugfix" })).toBeTruthy();
    expect(badgedBranchNames()).toEqual(["main"]);
    expect(api.switchBranch).not.toHaveBeenCalled();
    expect(api.renameBranch).not.toHaveBeenCalled();
    expect(api.deleteBranch).not.toHaveBeenCalled();
    expect(document.querySelector("[data-branch-status]")?.textContent).toContain("feature/ui");
  });

  async function openListed(
    branches: ReturnType<typeof branchRecord>[],
    defaultBranch: string | null,
    current = "feature/ui",
  ) {
    api.branchState.mockResolvedValue({ ...state, branches, defaultBranch });
    const props = dialogProps({
      opened: { ...opened, snapshot: { ...snapshot, branch: { ...snapshot.branch, name: current } } },
    });
    render(BranchDialog, { props });
    await waitFor(() => expect(document.querySelector(".branch-row")).toBeTruthy());
    return props;
  }
});

describe("删除本地分支时同时删除同名远程分支、已合入主干标记与刷新", () => {
  const withTwins: BranchState = {
    generation: 4,
    branches: [
      { name: "feature/ui", remote: false, current: true, upstream: null, worktree: null },
      { name: "done", remote: false, current: false, upstream: "origin/done", worktree: null, merged: true },
      { name: "topic", remote: false, current: false, upstream: "origin/renamed", worktree: null },
      { name: "origin/done", remote: true, current: false, upstream: null, worktree: null, merged: true },
      { name: "origin/renamed", remote: true, current: false, upstream: null, worktree: null },
    ],
    snapshot,
    defaultBranch: "feature/ui",
    mergeBases: ["main", "origin/main"],
  };
  const afterLocal: BranchState = { ...withTwins, generation: 5, branches: withTwins.branches.filter((branch) => branch.name !== "done") };
  const afterBoth: BranchState = { ...afterLocal, generation: 6, branches: afterLocal.branches.filter((branch) => branch.name !== "origin/done") };

  beforeEach(() => {
    api.branchState.mockResolvedValue(withTwins);
  });

  async function askDeleteDone() {
    const handlers = setup();
    await waitFor(() => expect(rowNames()).toContain("done"));
    await fireEvent.click(screen.getByRole("button", { name: "删除 done" }));
    return handlers;
  }

  it("同名远程分支存在时给出选项，默认不勾，只删本地", async () => {
    api.deleteBranch.mockResolvedValue(afterLocal);
    const { onNotice } = await askDeleteDone();
    const also = screen.getByRole("checkbox", { name: /同时删除远程分支 origin\/done/ }) as HTMLInputElement;
    expect(also.checked).toBe(false);
    await fireEvent.click(screen.getByRole("button", { name: "删除分支" }));
    await waitFor(() => expect(api.deleteBranch).toHaveBeenCalledWith("/repo", "done", false, 4, 7));
    expect(api.deleteRemoteBranch).not.toHaveBeenCalled();
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已删除本地分支 done"));
  });

  it("勾选后先删本地，再用新的 generation 删远程；影响清单列出两者", async () => {
    api.deleteBranch.mockResolvedValue(afterLocal);
    api.deleteRemoteBranch.mockResolvedValue(afterBoth);
    const { onNotice } = await askDeleteDone();
    await fireEvent.click(screen.getByRole("checkbox", { name: /同时删除远程分支/ }));
    expect(document.querySelector("[data-modal-impact]")?.textContent).toContain("远程分支 origin/done");
    await fireEvent.click(screen.getByRole("button", { name: "删除本地和远程" }));
    await waitFor(() => expect(api.deleteRemoteBranch).toHaveBeenCalledWith("/repo", "origin", "done", true, 5, 7));
    expect(api.deleteBranch.mock.invocationCallOrder[0]).toBeLessThan(api.deleteRemoteBranch.mock.invocationCallOrder[0]);
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已删除本地分支 done 和远程分支 origin/done"));
  });

  it("远程删除失败时本地删除照常生效，并如实说明远程没删", async () => {
    api.deleteBranch.mockResolvedValue(afterLocal);
    api.deleteRemoteBranch.mockRejectedValue({ code: "auth", message: "认证失败" });
    const { onNotice } = await askDeleteDone();
    await fireEvent.click(screen.getByRole("checkbox", { name: /同时删除远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "删除本地和远程" }));
    await waitFor(() =>
      expect(document.querySelector(".callout.error")?.textContent).toContain("本地分支 done 已删除；远程分支 origin/done 没有删除：认证失败"),
    );
    await waitFor(() => expect(rowNames()).not.toContain("done"));
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("未合入升级强删时保留「同时删除远程」的选择", async () => {
    api.deleteBranch.mockRejectedValueOnce({ code: "branch_unmerged", message: "未合入" }).mockResolvedValueOnce(afterLocal);
    api.deleteRemoteBranch.mockResolvedValue(afterBoth);
    await askDeleteDone();
    await fireEvent.click(screen.getByRole("checkbox", { name: /同时删除远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "删除本地和远程" }));
    const force = await screen.findByRole("button", { name: "仍然删除" });
    expect(api.deleteRemoteBranch, "本地没删成之前不碰远程").not.toHaveBeenCalled();
    expect((screen.getByRole("checkbox", { name: /同时删除远程分支/ }) as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(force);
    await waitFor(() => expect(api.deleteRemoteBranch).toHaveBeenCalledWith("/repo", "origin", "done", true, 5, 7));
    expect(api.deleteBranch.mock.calls[1][2]).toBe(true);
  });

  it("上游名称不同的分支不提供同时删除远程", async () => {
    setup();
    await waitFor(() => expect(rowNames()).toContain("topic"));
    await fireEvent.click(screen.getByRole("button", { name: "删除 topic" }));
    expect(screen.queryByRole("checkbox", { name: /同时删除远程分支/ })).toBeNull();
  });

  it("已合入主干的分支标记出来，提示和删除说明写明主干", async () => {
    setup();
    await waitFor(() => expect(rowNames()).toContain("done"));
    const chips = [...document.querySelectorAll<HTMLElement>("[data-merged-branch]")];
    expect(chips.map((chip) => chip.closest(".branch-row")?.querySelector(".lr-title span")?.textContent)).toEqual(["done"]);
    // 只是一枚小勾徽章：不占文字，说明放在提示和无障碍名称里。
    expect(chips[0].textContent?.trim()).toBe("");
    expect(chips[0].getAttribute("aria-label")).toBe("已合入主干");
    expect(chips[0].title).toBe("已合入主干：已完整包含在 main 和 origin/main 中，删除不会丢失提交");
    await fireEvent.click(screen.getByRole("button", { name: "删除 done" }));
    expect(document.querySelector("[data-modal-impact]")?.textContent).toContain("已完整包含在 main 和 origin/main 中");
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await fireEvent.click(screen.getByRole("tab", { name: /远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 origin" }));
    expect([...document.querySelectorAll("[data-merged-branch]")].map((chip) => chip.closest(".branch-row")?.querySelector(".lr-title span")?.textContent)).toEqual(["origin/done"]);
  });

  it("刷新按钮重读分支，列表留在原处，读完换成新结果", async () => {
    setup();
    await waitFor(() => expect(rowNames()).toContain("done"));
    let finish!: (value: BranchState) => void;
    api.branchState.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const refresh = screen.getByRole("button", { name: "刷新分支列表" }) as HTMLButtonElement;
    await fireEvent.click(refresh);
    expect(api.branchState).toHaveBeenCalledTimes(2);
    expect(refresh.disabled).toBe(true);
    expect(rowNames(), "读取期间列表不消失").toContain("done");
    finish(afterLocal);
    await waitFor(() => expect(rowNames()).not.toContain("done"));
    await waitFor(() => expect(refresh.disabled).toBe(false));
    expect(api.fetchBranches).not.toHaveBeenCalled();
  });

  it("远程页直接显示 fetch 后的列表，成功时只读取一次分支状态", async () => {
    api.fetchBranches.mockResolvedValue(afterBoth);
    setup();
    await waitFor(() => expect(rowNames()).toContain("done"));
    await fireEvent.click(screen.getByRole("tab", { name: /远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "展开分组 origin" }));
    expect(rowNames()).toContain("origin/done");
    await fireEvent.click(screen.getByRole("button", { name: "刷新分支列表" }));
    await waitFor(() => expect(rowNames()).not.toContain("origin/done"));
    expect(api.fetchBranches).toHaveBeenCalledTimes(1);
    expect(api.branchState).toHaveBeenCalledTimes(1); // 打开弹窗时的初读
  });

  it("远程缓存为空也能发现首个分支，generation 过期时重试一次", async () => {
    api.branchState.mockResolvedValueOnce({ ...withTwins, branches: withTwins.branches.filter((b) => !b.remote) });
    api.fetchBranches.mockRejectedValueOnce({ code: "stale", message: "仓库已更新", generation: 5 }).mockResolvedValueOnce(afterBoth);
    setup();
    await waitFor(() => expect(rowNames()).toContain("done"));
    await fireEvent.click(screen.getByRole("tab", { name: /远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "刷新分支列表" }));
    await fireEvent.click(await screen.findByRole("button", { name: "展开分组 origin" }));
    expect(rowNames()).toContain("origin/renamed");
    expect(api.fetchBranches.mock.calls.map(([, generation]) => generation)).toEqual([4, 5]);
    expect(api.branchState).toHaveBeenCalledTimes(1);
  });

  it("远程分支页获取失败时报错，仍按本地重读列表", async () => {
    api.fetchBranches.mockRejectedValue({ code: "network", message: "网络不可用" });
    const { onFailure } = setup();
    await waitFor(() => expect(rowNames()).toContain("done"));
    await fireEvent.click(screen.getByRole("tab", { name: /远程分支/ }));
    await fireEvent.click(screen.getByRole("button", { name: "刷新分支列表" }));
    await waitFor(() => expect(onFailure).toHaveBeenCalled());
    await waitFor(() => expect(api.branchState).toHaveBeenCalledTimes(2));
    expect((await screen.findByRole("alert")).textContent).toContain("网络不可用");
  });
});

describe("删除其他工作区", () => {
  const occupied: BranchState = {
    ...state,
    branches: [...state.branches, branchRecord("shared", false, "D:/wt/shared")],
  };
  const released: BranchState = {
    ...state,
    branches: [...state.branches, branchRecord("shared", false, null)],
  };

  function renderDialog(extra: Record<string, unknown> = {}) {
    const props = {
      opened,
      disabled: false,
      onBusy: vi.fn(),
      onSnapshot: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onClose: vi.fn(),
      onRecent: vi.fn(),
      nextId: () => 7,
      ...extra,
    };
    render(BranchDialog, { props });
    return props;
  }

  it.each(["icon", "menu"])("%s 勾选删除分支后，未合入时沿用图标的再次确认流程", async (entry) => {
    api.branchState.mockResolvedValueOnce(occupied).mockResolvedValue(released);
    api.removeWorktree.mockResolvedValue([]);
    api.deleteBranch.mockRejectedValueOnce({ code: "stale", message: "过期", generation: 5 })
      .mockRejectedValueOnce({ code: "branch_unmerged", message: "未合入", generation: 6 })
      .mockRejectedValueOnce({ code: "stale", message: "过期", generation: 6 })
      .mockResolvedValueOnce({ ...state, generation: 7, snapshot: { ...snapshot, generation: 7 } });
    const props = renderDialog();
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());
    if (entry === "menu") {
      await fireEvent.contextMenu(rowOf("shared"), { clientX: 40, clientY: 40 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除工作区…" }));
    } else {
      await fireEvent.click(screen.getByRole("button", { name: "删除工作区 shared" }));
    }
    const dialog = await screen.findByRole("dialog", { name: "删除工作区" });
    await fireEvent.click(within(dialog).getByRole("checkbox"));
    await fireEvent.click(within(dialog).getByRole("button", { name: "删除工作区和分支" }));
    const force = await screen.findByRole("button", { name: "仍然删除" });
    expect(api.deleteBranch.mock.calls.map((call) => call.slice(1, 4))).toEqual([
      ["shared", false, 4], ["shared", false, 5],
    ]);
    expect(document.body.textContent).toContain("已删除工作区 shared");
    expect(document.activeElement?.textContent).toBe("取消");
    await fireEvent.click(force);
    await waitFor(() => expect(rowNames()).not.toContain("shared"));
    expect(api.deleteBranch).toHaveBeenLastCalledWith("/repo", "shared", true, 6, 7);
    expect(api.removeWorktree).toHaveBeenCalledTimes(1);
    expect(props.onNotice).toHaveBeenCalledWith("已删除本地分支 shared");
  });

  it("可同时删除同名远程分支：先删远程再删本地，远程已合入时有标记", async () => {
    const withRemote: BranchState = {
      ...state,
      branches: [
        ...state.branches,
        { ...branchRecord("shared", false, "D:/wt/shared"), upstream: "origin/shared" },
        { ...branchRecord("origin/shared", false, null, true), merged: true },
      ],
    };
    api.branchState.mockResolvedValueOnce(withRemote).mockResolvedValue(released);
    api.removeWorktree.mockResolvedValue([]);
    const order: string[] = [];
    api.deleteRemoteBranch.mockImplementation(async () => { order.push("remote"); return { ...released, generation: 5 }; });
    api.deleteBranch.mockImplementation(async () => { order.push("local"); return { ...released, generation: 6 }; });
    const props = renderDialog();
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "删除工作区 shared" }));
    const dialog = await screen.findByRole("dialog", { name: "删除工作区" });
    const remote = within(dialog).getByRole("checkbox", { name: /同时删除远程分支 origin\/shared/ });
    expect(remote.closest("label")?.textContent).toContain("已合入主干");
    await fireEvent.click(remote);
    await fireEvent.click(within(dialog).getByRole("checkbox", { name: /同时删除本地分支 shared/ }));
    await fireEvent.click(within(dialog).getByRole("button", { name: "删除工作区和分支" }));
    await waitFor(() => expect(props.onNotice).toHaveBeenCalled());
    expect(order).toEqual(["remote", "local"]);
    expect(api.deleteRemoteBranch).toHaveBeenCalledWith("/repo", "origin", "shared", true, 4, 7);
    expect(props.onNotice).toHaveBeenCalledWith("已删除工作区 shared、远程分支 origin/shared 和本地分支 shared。");
  });

  it("工作区已删除但分支删除失败：刷新后保留原因，不升级为强删", async () => {
    api.branchState.mockResolvedValueOnce(occupied).mockResolvedValue(released);
    api.removeWorktree.mockResolvedValue([]);
    api.deleteBranch.mockRejectedValue({ code: "permission", message: "无法写入分支引用" });
    const props = renderDialog();
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "删除工作区 shared" }));
    const dialog = await screen.findByRole("dialog", { name: "删除工作区" });
    await fireEvent.click(within(dialog).getByRole("checkbox"));
    await fireEvent.click(within(dialog).getByRole("button", { name: "删除工作区和分支" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "删除 shared" })).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("分支 shared 没有删除：无法写入分支引用");
    expect(screen.queryByRole("button", { name: "仍然删除" })).toBeNull();
    expect(props.onNotice).not.toHaveBeenCalled();
  });

  it("行尾的删除换成删除工作区；确认后由后端删除，分支保留并刷新列表", async () => {
    api.branchState.mockResolvedValueOnce(occupied).mockResolvedValue(released);
    const recent = [{ name: "demo", path: "/repo", openedAtMs: 1 }];
    api.removeWorktree.mockResolvedValue(recent);
    const props = renderDialog();
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());
    await waitFor(() => expect(api.repoHeads).toHaveBeenCalledWith(["D:/wt/shared"]));
    await fireEvent.click(within(rowOf("shared")).getByRole("button", { name: "删除工作区 shared" }));
    const dialog = await screen.findByRole("dialog", { name: "删除工作区" });
    expect(dialog.textContent).toContain("D:/wt/shared");
    expect(dialog.textContent).toContain("分支 shared 和已有提交都保留");
    await fireEvent.click(within(dialog).getByRole("button", { name: "删除工作区" }));
    await waitFor(() => expect(api.removeWorktree).toHaveBeenCalledWith("D:/wt/shared", false, 7));
    expect(props.onRecent).toHaveBeenCalledWith(recent);
    expect(api.deleteBranch).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "删除工作区" })).toBeNull());
    expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("分支 shared 和提交都保留"));
    // 重读列表后占用标记消失，行尾回到普通的删除分支。
    await waitFor(() => expect(within(rowOf("shared")).getByRole("button", { name: "删除 shared" })).toBeTruthy());
  });

  it("有未提交改动时再确认一次才强制删除；勾选后顺手删除分支", async () => {
    api.branchState.mockResolvedValueOnce(occupied).mockResolvedValue(released);
    api.removeWorktree
      .mockRejectedValueOnce({ code: "worktree_dirty", message: "该工作区有未提交的改动或未跟踪文件，未删除。" })
      .mockResolvedValue([]);
    api.deleteBranch.mockResolvedValue(state);
    renderDialog();
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());
    await fireEvent.contextMenu(rowOf("shared"), { clientX: 40, clientY: 40 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除工作区…" }));
    const first = await screen.findByRole("dialog", { name: "删除工作区" });
    await fireEvent.click(within(first).getByRole("checkbox"));
    await fireEvent.click(within(first).getByRole("button", { name: "删除工作区和分支" }));
    const forced = await screen.findByRole("dialog", { name: "强制删除工作区" });
    expect(forced.textContent).toContain("永久删除");
    expect(api.deleteBranch).not.toHaveBeenCalled();
    await fireEvent.click(within(forced).getByRole("button", { name: "强制删除" }));
    await waitFor(() => expect(api.removeWorktree).toHaveBeenLastCalledWith("D:/wt/shared", true, 7));
    await waitFor(() => expect(api.deleteBranch).toHaveBeenCalledWith("/repo", "shared", false, 4, 7));
  });

  it("主工作区不能删除：菜单与行尾都给出原因，不发请求", async () => {
    api.branchState.mockResolvedValue(occupied);
    api.repoHeads.mockResolvedValue([{ path: "D:/wt/shared", branch: "shared", detached: null, missing: false, worktree: false, mainPath: null }]);
    renderDialog();
    await waitFor(() => expect(rowOf("shared")).toBeTruthy());
    await waitFor(() => expect(within(rowOf("shared")).getByRole("button", { name: "删除工作区 shared" }).hasAttribute("disabled")).toBe(true));
    await fireEvent.contextMenu(rowOf("shared"), { clientX: 40, clientY: 40 });
    const item = within(screen.getByRole("menu")).getByRole("menuitem", { name: "删除工作区…" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.getAttribute("title")).toContain("主工作区");
    await fireEvent.click(item);
    expect(screen.queryByRole("dialog", { name: "删除工作区" })).toBeNull();
    expect(api.removeWorktree).not.toHaveBeenCalled();
  });
});
