import { tick } from "svelte";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";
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

function branchRecord(name: string, current = false, worktree: string | null = null, remote = false) {
  return { name, remote, current, upstream: null, worktree };
}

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

async function askDeleteDone() {
  const handlers = setup();
  await waitFor(() => expect(rowNames()).toContain("done"));
  await fireEvent.click(screen.getByRole("button", { name: "删除 done" }));
  return handlers;
}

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

/** 本地分支都有同名远程分支。 */
function prepareRemoteTwins() {
  api.branchState.mockResolvedValue(withTwins);
}

it("新建分支：校验名称、新建并切换、新工作区", async () => {
  await runSteps([
    ["没有空闲分支或正在选择父目录时，直接提交表单也不会写入", async () => {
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
    }],
    ["重名和非法名称在输入框附近解释，输入法选词与表单提交均不能绕过检查", async () => {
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
    }],
    ["重命名和新建执行相同的名称校验，输入法回车不提交", async () => {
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
    }],
    ["从选中分支新建并切换：起点与切换选项一起传给后端，成功后关闭", async () => {
      const { onClose } = setup();
      await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBe(2));
      await fireEvent.contextMenu(rowOf("main"), { clientX: 100, clientY: 100 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "从此分支新建分支…" }));
      expect(screen.getByRole("button", { name: "新分支的起点" }).dataset.value).toBe("main");
      await fireEvent.input(screen.getByLabelText("新建分支"), { target: { value: "hotfix/login" } });
      await fireEvent.click(screen.getByRole("button", { name: /创建并切换/ }));
      await waitFor(() => expect(api.createBranchFrom).toHaveBeenCalledWith("/repo", "hotfix/login", "main", true, 4, 7));
      expect(onClose).toHaveBeenCalled();
    }],
    ["放到新工作区：默认放在仓库旁边，创建后打开新工作区，当前工作区不切换", async () => {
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
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("删除分支：未合入再确认，远程删除可取消并如实说明失败", async () => {
  await runSteps([
    ...["icon", "menu"].map((entry): Step => [
      `${entry} 删除未合入分支：焦点落在取消，再次确认才带 force`,
      async () => {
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
      },
    ]),
    ["其它失败不升级强删：收起确认、焦点回到触发按钮", async () => {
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
    }],
    ["远程删除卡住时可以取消：停止远程命令、收起确认框、刷新列表，不当作失败", async () => {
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
    }],
    ["远程删除：确认后才调用，失败时不报成功", async () => {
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
    }],
    ["远程删除失败时本地删除照常生效，并如实说明远程没删", async () => {
      prepareRemoteTwins();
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
    }],
    ["未合入升级强删时保留「同时删除远程」的选择", async () => {
      prepareRemoteTwins();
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
    }],
  ]);
}, 7 * STEP_TIMEOUT);

it("删除工作区：有改动再确认，主工作区不可删，分支不被强删", async () => {
  await runSteps([
    ["当前仓库正在写入时不打开其他工作区，并说明原因", async () => {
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
    }],
    ["工作区已删除但分支删除失败：刷新后保留原因，不升级为强删", async () => {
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
    }],
    ["行尾的删除换成删除工作区；确认后由后端删除，分支保留并刷新列表", async () => {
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
    }],
    ["有未提交改动时再确认一次才强制删除；勾选后顺手删除分支", async () => {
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
    }],
    ["主工作区不能删除：菜单与行尾都给出原因，不发请求", async () => {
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
    }],
  ]);
}, 5 * STEP_TIMEOUT);
