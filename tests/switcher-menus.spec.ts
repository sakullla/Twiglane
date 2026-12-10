import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

const { commitBranches, repoHeads, worktreeOverview, linkedWorktreeOverview } = vi.hoisted(() => ({
  commitBranches: vi.fn(),
  repoHeads: vi.fn(),
  worktreeOverview: vi.fn(),
  linkedWorktreeOverview: vi.fn(),
}));
vi.mock("../src/lib/api", () => ({ api: { commitBranches, repoHeads, worktreeOverview, linkedWorktreeOverview } }));

import CommitBranches from "../src/lib/components/CommitBranches.svelte";
import RepoSwitcher, { evictWorktreeCache } from "../src/lib/components/RepoSwitcher.svelte";
import SelectMenu from "../src/lib/components/SelectMenu.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("标题栏项目下拉：选项右键是应用菜单", () => {
  it("右键选项挡掉原生菜单并给出条目；执行条目前下拉先收起", async () => {
    const run = vi.fn();
    const optionMenu = vi.fn((option: { value: string }) => (option.value ? [{ id: "rename", label: "重命名…", run }] : null));
    render(SelectMenu, {
      props: {
        label: "业务项目",
        value: "",
        options: [
          { value: "", label: "全部仓库" },
          { value: "p1", label: "青山", detail: "17 个仓库" },
        ],
        onChange: vi.fn(),
        optionMenu,
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "业务项目" }));
    const option = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.popover [data-value="p1"]');
      if (!found) throw new Error("没有选项");
      return found;
    });
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    option.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const menu = await screen.findByRole("menu", { name: "青山 的操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "重命名…" }));
    expect(run).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.querySelector(".popover")).toBeNull());

    // 「全部仓库」没有条目：只挡原生菜单，不弹空菜单。
    await fireEvent.click(screen.getByRole("button", { name: "业务项目" }));
    const all = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.popover [data-value=""]');
      if (!found) throw new Error("没有选项");
      return found;
    });
    const quiet = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    all.dispatchEvent(quiet);
    expect(quiet.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("标题栏项目下拉：没有搜索框时的键盘与焦点", () => {
  const options = [
    { value: "", label: "全部仓库" },
    { value: "p1", label: "青山" },
    { value: "p2", label: "北辰" },
  ];

  async function open() {
    const onChange = vi.fn();
    render(SelectMenu, { props: { label: "业务项目", value: "", options, onChange } });
    const trigger = screen.getByRole("button", { name: "业务项目" });
    trigger.focus();
    // 触发按钮上的方向键直接展开，并停在当前项上。
    await fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const list = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(".popover [role='listbox']");
      if (!found) throw new Error("弹层没有打开");
      return found;
    });
    return { onChange, trigger, list };
  }

  it("方向键换当前项，回车选中并收起，焦点回到触发按钮", async () => {
    const { onChange, trigger, list } = await open();
    // 没有搜索框：焦点落在列表本身，方向键交给弹层而不是页面滚动。
    await waitFor(() => expect(document.activeElement).toBe(list));
    expect(document.querySelector(".popover input")).toBeNull();
    expect(list.getAttribute("aria-activedescendant")).toBe(`${list.id}-0`);

    await fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(list.getAttribute("aria-activedescendant")).toBe(`${list.id}-1`);
    await fireEvent.keyDown(list, { key: "ArrowUp" });
    await fireEvent.keyDown(list, { key: "ArrowUp" });
    // 循环：从第一项向上回到最后一项。
    expect(list.getAttribute("aria-activedescendant")).toBe(`${list.id}-2`);

    await fireEvent.keyDown(list, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("p2");
    await waitFor(() => expect(document.querySelector(".popover")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("Tab 与 Esc 都收起弹层并归还焦点，不把焦点留在已卸载的列表上", async () => {
    for (const key of ["Tab", "Escape"]) {
      const { trigger, list } = await open();
      await waitFor(() => expect(document.activeElement).toBe(list));
      await fireEvent.keyDown(list, { key });
      await waitFor(() => expect(document.querySelector(".popover")).toBeNull());
      expect(document.activeElement, `${key} 收起后焦点回到触发按钮`).toBe(trigger);
      cleanup();
      document.body.innerHTML = "";
    }
  });

  it("点外面关闭不抢焦点：焦点留在用户点的位置", async () => {
    const { list } = await open();
    await waitFor(() => expect(document.activeElement).toBe(list));
    const outside = document.createElement("button");
    outside.textContent = "外面";
    document.body.append(outside);
    outside.focus();
    outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await waitFor(() => expect(document.querySelector(".popover")).toBeNull());
    expect(document.activeElement).toBe(outside);
  });

  it("选项变多出现搜索框时，焦点回到搜索框而不是列表", async () => {
    const many = Array.from({ length: 9 }, (_, index) => ({ value: `p${index}`, label: `项目 ${index}` }));
    render(SelectMenu, { props: { label: "业务项目", value: "", options: many, onChange: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "业务项目" }));
    const search = await waitFor(() => {
      const found = document.querySelector<HTMLInputElement>(".popover input");
      if (!found) throw new Error("没有搜索框");
      return found;
    });
    await waitFor(() => expect(document.activeElement).toBe(search));
    expect(screen.getByRole("button", { name: "业务项目" })).toBeTruthy();
  });
});

describe("标题栏分支汇总提醒", () => {
  function props(overrides: Record<string, unknown> = {}) {
    return {
      repo: { name: "demo", path: "/work/demo" },
      branch: "main",
      theme: "dark",
      onPalette: () => {},
      onRepo: () => {},
      onBranch: vi.fn(),
      onFetch: () => {},
      onPull: () => {},
      onPush: () => {},
      onRemote: () => {},
      onTheme: () => {},
      onSettings: () => {},
      ...overrides,
    };
  }

  it("ADR-4 #5：分支需要同步时只在分支按钮上提示，同步菜单不再重复分支入口；分支按钮仍打开分支弹层", async () => {
    const onBranch = vi.fn();
    render(TitleBar, { props: props({ onBranch, branchSync: { pull: 3, push: 1 } }) as never });
    const pill = screen.getByRole("button", { name: /^当前分支 main/ });
    expect(pill.getAttribute("aria-label")).toContain("3 个分支需要拉取 · 1 个分支需要推送");
    expect(pill.querySelector("[data-branch-sync-dot]")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    const menu = screen.getByRole("menu", { name: "更多同步" });
    expect(within(menu).queryByRole("menuitem", { name: /分支需要/ })).toBeNull();
    expect(menu.querySelector("[data-sync-branches]")).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: /^远程/ })).toBeTruthy();
    await fireEvent.click(pill);
    expect(onBranch).toHaveBeenCalledWith(pill);
  });

  it("都为 0 时不打扰", () => {
    render(TitleBar, { props: props({ branchSync: { pull: 0, push: 0 } }) as never });
    expect(document.querySelector("[data-branch-sync-dot]")).toBeNull();
  });
});

describe("提交所在分支：长分支名不重叠", () => {
  it("「不在当前分支」芯片里的名字可省略，完整名在提示里；芯片可右键复制", async () => {
    const long = "feature/ups-energy-control-tower-20261104-with-a-very-long-suffix";
    commitBranches.mockResolvedValue({ generation: 1, oid: "abc", total: 1, current: long, branches: [{ name: "origin/develop", remote: true, current: false }] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(CommitBranches, { props: { repo: "/repo", oid: "abc", generation: 1, currentBranch: long, nextId: () => 1, onGeneration: vi.fn() } });
    const warn = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-not-on-current]");
      if (!found) throw new Error("还没有芯片");
      return found;
    }, { timeout: 2000 });
    expect(warn.querySelector(".cb-name")?.textContent).toBe(`不在当前分支 ${long}`);
    expect(warn.title).toContain(long);
    await fireEvent.contextMenu(warn, { clientX: 4, clientY: 4 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "复制分支名" }));
    expect(writeText).toHaveBeenCalledWith(long);

    const css = readFileSync(path.join(__dirname, "../src/styles/components.css"), "utf8");
    const chip = css.match(/\.cb-chip \{[^}]*\}/)?.[0] ?? "";
    expect(chip).toContain("min-width: 0");
    expect(chip).toContain("overflow: hidden");
    expect(css).toMatch(/\.commit-branches-list \{[^}]*flex-wrap: wrap/);
  });
});

describe("仓库切换器：目录不存在的空 worktree 删除与分组清理", () => {
  function wtItem(overrides: Record<string, unknown> & { path: string }) {
    return {
      mainPath: "/work/app",
      branch: null,
      detached: null,
      missing: false,
      linked: false,
      locked: false,
      recent: false,
      dirty: null,
      changed: null,
      staged: null,
      unstaged: null,
      untracked: null,
      conflicted: null,
      upstream: null,
      ahead: null,
      behind: null,
      liveRemoteChecked: false,
      remoteCheckedAtMs: null,
      remoteCheckStale: false,
      status: "ready",
      note: "",
      checkedAtMs: 1_700_000_000_000,
      ...overrides,
    };
  }

  it("目录不存在的附属 worktree 开放行内删除、锁定项禁用，分组头仅统计未锁定失效项并支持批量清理与即时逐出缓存", async () => {
    const main = "/work/app";
    const goneOne = "/work/wt-gone-1";
    const goneTwo = "/work/wt-gone-2";
    const goneLocked = "/work/wt-gone-locked";
    repoHeads.mockResolvedValue([]);
    worktreeOverview.mockResolvedValue({
      checkedAtMs: 1_700_000_000_000,
      items: [
        wtItem({ path: main, branch: "main", linked: false, recent: true, dirty: false, changed: 0 }),
        wtItem({ path: goneOne, branch: "feat/one", linked: true, missing: true, status: "missing", checkedAtMs: null }),
        wtItem({ path: goneTwo, branch: "feat/two", linked: true, missing: true, status: "missing", checkedAtMs: null }),
        wtItem({ path: goneLocked, branch: "feat/locked", linked: true, missing: true, locked: true, status: "missing", checkedAtMs: null }),
      ],
    });
    const anchor = document.createElement("button");
    document.body.append(anchor);
    const onRemoveWorktree = vi.fn();
    const onPruneWorktrees = vi.fn();
    const onContextMenu = vi.fn();

    render(RepoSwitcher, {
      props: {
        anchor,
        repos: [{ name: "app", path: main, openedAtMs: 1 }],
        currentPath: "/work/other",
        blockedReason: null,
        actionReason: null,
        onSelect: vi.fn(),
        onForget: vi.fn(),
        onCopyPath: vi.fn(),
        onRemoveWorktree,
        onPruneWorktrees,
        onContextMenu,
        onCommand: vi.fn(),
        onClose: vi.fn(),
      },
    });

    const removeOne = await screen.findByRole("button", { name: "删除空工作区 wt-gone-1" });
    expect(removeOne.hasAttribute("disabled")).toBe(false);
    await fireEvent.click(removeOne);
    expect(onRemoveWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ name: "wt-gone-1", path: goneOne }),
      expect.objectContaining({ path: goneOne, missing: true, worktree: true, mainPath: main }),
    );

    // 已锁定的空工作区行内删除按钮禁用并写明原因，右键菜单同步透传 locked=true。
    const removeLocked = screen.getByRole("button", { name: "删除空工作区 wt-gone-locked" });
    expect(removeLocked.hasAttribute("disabled")).toBe(true);
    expect(removeLocked.getAttribute("title")).toContain("已锁定");
    const lockedOption = document.querySelector<HTMLElement>(`[data-worktree-path="${goneLocked}"]`)!;
    await fireEvent.contextMenu(lockedOption, { clientX: 20, clientY: 20 });
    expect(onContextMenu).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: goneLocked }),
      { x: 20, y: 20 },
      expect.objectContaining({ path: goneLocked, missing: true, worktree: true, mainPath: main }),
      true,
    );

    // 分组头清理按钮只统计 2 个未锁定失效 worktree（不包含锁定项）。
    const pruneBtn = screen.getByRole("button", { name: "清理 2 个失效" });
    await fireEvent.click(pruneBtn);
    expect(onPruneWorktrees).toHaveBeenCalledWith(main, "app");

    // 删除后立即逐出缓存：对应条目立刻消失，分组计数同步更新。
    evictWorktreeCache([goneOne]);
    await waitFor(() => expect(screen.queryByRole("button", { name: "删除空工作区 wt-gone-1" })).toBeNull());
    expect(screen.getByRole("button", { name: "清理 1 个失效" })).toBeTruthy();

    // 清理测试缓存，避免影响其他用例。
    evictWorktreeCache([main, goneTwo, goneLocked]);
  });
});
