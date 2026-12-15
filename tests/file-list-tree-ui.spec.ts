import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FileList from "../src/lib/components/FileList.svelte";
import { listViewPrefs, reloadListViewPrefs, resetListViewPrefs } from "../src/lib/list-view-prefs.svelte";
import { toasts } from "../src/lib/toasts.svelte";
import type { FileChange, FileSelection } from "../src/lib/types";

function makeFile(overrides: Partial<FileChange> & { path: string }): FileChange {
  return {
    path: overrides.path,
    originalPath: overrides.originalPath ?? null,
    staged: overrides.staged ?? "none",
    unstaged: overrides.unstaged ?? "none",
    untracked: overrides.untracked ?? false,
    unmerged: overrides.unmerged ?? false,
    stagedLines: overrides.stagedLines ?? null,
    unstagedLines: overrides.unstagedLines ?? null,
  };
}

const TREE_FILES: FileChange[] = [
  makeFile({ path: "src/lib/components/Button.svelte", unstaged: "modified" }),
  makeFile({ path: "src/lib/components/Modal.svelte", unstaged: "modified" }),
  makeFile({ path: "src/lib/utils/file10.ts", unstaged: "modified" }),
  makeFile({ path: "src/lib/utils/file2.ts", unstaged: "modified" }),
  makeFile({ path: "src/lib/conflict.ts", unmerged: true, unstaged: "unmerged" }),
  makeFile({ path: "docs/guides/intro.md", staged: "added" }),
  makeFile({ path: "docs/guides/setup.md", staged: "modified" }),
  makeFile({ path: "README.md", unstaged: "modified" }),
];

function renderTreeList(extra: Record<string, unknown> = {}) {
  const onQuery = vi.fn();
  const onSelect = vi.fn();
  const onMultiSelect = vi.fn();
  const onStage = vi.fn();
  const onUnstage = vi.fn();
  const onStageAll = vi.fn();
  const onUnstageAll = vi.fn();
  const onDiscardDir = vi.fn();
  const onBatchDiscard = vi.fn();
  const onResolve = vi.fn();

  const view = render(FileList, {
    props: {
      files: TREE_FILES,
      selected: { path: "src/lib/components/Button.svelte", side: "unstaged" } as FileSelection,
      selectedSet: [],
      query: "",
      disabled: false,
      onQuery,
      onSelect,
      onMultiSelect,
      onStage,
      onUnstage,
      onStageAll,
      onUnstageAll,
      onDiscardDir,
      onBatchDiscard,
      onResolve,
      ...extra,
    },
  });

  return {
    ...view,
    onQuery,
    onSelect,
    onMultiSelect,
    onStage,
    onUnstage,
    onStageAll,
    onUnstageAll,
    onDiscardDir,
    onBatchDiscard,
    onResolve,
  };
}

beforeEach(() => {
  localStorage.clear();
  resetListViewPrefs();
  toasts.clear();
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("FileList 三态排列持久化与嵌套目录树（R1）", () => {
  it("默认保持平铺列表，三态（列表 / 目录 / 嵌套树）切换写入本机偏好并在重载后保留", async () => {
    renderTreeList();
    const flatBtn = screen.getByRole("button", { name: "列表" });
    const dirBtn = screen.getByRole("button", { name: "目录" });
    const treeBtn = screen.getByRole("button", { name: "嵌套树" });

    expect(listViewPrefs.changesMode).toBe("flat");
    expect(flatBtn.getAttribute("aria-pressed")).toBe("true");
    expect(dirBtn.getAttribute("aria-pressed")).toBe("false");
    expect(treeBtn.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector("[data-tree-controls]")).toBeNull();

    // 切到目录模式
    await fireEvent.click(dirBtn);
    expect(listViewPrefs.changesMode).toBe("dir");
    expect(dirBtn.getAttribute("aria-pressed")).toBe("true");
    expect(JSON.parse(localStorage.getItem("twiglane.listViewPrefs") ?? "{}").changesMode).toBe("dir");

    // 切到嵌套树模式
    await fireEvent.click(treeBtn);
    expect(listViewPrefs.changesMode).toBe("tree");
    expect(treeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(JSON.parse(localStorage.getItem("twiglane.listViewPrefs") ?? "{}").changesMode).toBe("tree");

    // 模拟重启重新从 localStorage 加载偏好
    cleanup();
    reloadListViewPrefs();
    renderTreeList();
    expect(screen.getByRole("button", { name: "嵌套树" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("嵌套目录树支持单链目录压缩、缩进层级、目录优先自然排序与全部展开/折叠", async () => {
    renderTreeList();
    await fireEvent.click(screen.getByRole("button", { name: "嵌套树" }));

    // 未暂存分组下 src/lib 单链压缩，components 和 utils 缩进在 depth=1；已暂存下 docs/guides 单链压缩
    const dirs = [...document.querySelectorAll<HTMLElement>(".file-dir")];
    const dirSummary = dirs.map((el) => ({
      key: el.dataset.dirKey,
      depth: Number(el.dataset.depth),
      label: el.querySelector(".dir-label")?.textContent,
      count: el.querySelector(".count")?.textContent,
    }));

    expect(dirSummary).toEqual([
      { key: "conflicted:src/lib", depth: 0, label: "src/lib", count: "1" },
      { key: "unstaged:src/lib", depth: 0, label: "src/lib", count: "4" },
      { key: "unstaged:src/lib/components", depth: 1, label: "components", count: "2" },
      { key: "unstaged:src/lib/utils", depth: 1, label: "utils", count: "2" },
      { key: "staged:docs/guides", depth: 0, label: "docs/guides", count: "2" },
    ]);

    // 嵌套深度缩进（depth * 12px）
    const componentsDir = document.querySelector<HTMLElement>('.file-dir[data-dir-key="unstaged:src/lib/components"]')!;
    expect(componentsDir.style.paddingLeft).toBe("20px");

    // 自然排序：file2.ts 排在 file10.ts 前面，且根目录 README.md 排在目录之后
    const unstagedOrder = [...document.querySelectorAll<HTMLElement>(".file-row")]
      .map((el) => el.getAttribute("aria-label"));
    expect(unstagedOrder.indexOf("src/lib/utils/file2.ts")).toBeLessThan(
      unstagedOrder.indexOf("src/lib/utils/file10.ts"),
    );
    expect(unstagedOrder.indexOf("src/lib/utils/file10.ts")).toBeLessThan(
      unstagedOrder.indexOf("README.md"),
    );

    // 全部折叠与全部展开
    const collapseAllBtn = screen.getByRole("button", { name: "全部折叠" });
    const expandAllBtn = screen.getByRole("button", { name: "全部展开" });
    expect(expandAllBtn.hasAttribute("disabled")).toBe(true);
    expect(collapseAllBtn.hasAttribute("disabled")).toBe(false);

    await fireEvent.click(collapseAllBtn);
    // 所有目录内的文件被隐藏，只有根目录的 README.md 仍可见
    expect(screen.getAllByRole("option").map((el) => el.getAttribute("aria-label"))).toEqual(["README.md"]);
    expect(collapseAllBtn.hasAttribute("disabled")).toBe(true);
    expect(expandAllBtn.hasAttribute("disabled")).toBe(false);

    await fireEvent.click(expandAllBtn);
    expect(screen.getAllByRole("option")).toHaveLength(8);
  });

  it("搜索或状态筛选自动展开命中祖先目录且不改写用户原折叠集合", async () => {
    const view = renderTreeList();
    await fireEvent.click(screen.getByRole("button", { name: "嵌套树" }));

    // 手动折叠 unstaged:src/lib
    const srcLibToggle = within(
      document.querySelector<HTMLElement>('.file-dir[data-dir-key="unstaged:src/lib"]')!,
    ).getByRole("button", { name: /^src\/lib/ });
    await fireEvent.click(srcLibToggle);
    expect(screen.queryByRole("option", { name: "src/lib/components/Button.svelte" })).toBeNull();

    // 输入搜索词 "Button"：自动展开匹配祖先，目录计数反映当前命中数 1
    await view.rerender({
      files: TREE_FILES,
      selected: { path: "src/lib/components/Button.svelte", side: "unstaged" },
      selectedSet: [],
      query: "Button",
      disabled: false,
      onQuery: view.onQuery,
      onSelect: view.onSelect,
      onStage: view.onStage,
      onUnstage: view.onUnstage,
      onStageAll: view.onStageAll,
      onUnstageAll: view.onUnstageAll,
      onDiscardDir: view.onDiscardDir,
    });
    expect(screen.getByRole("option", { name: "src/lib/components/Button.svelte" })).toBeTruthy();
    const matchedDir = document.querySelector<HTMLElement>('.file-dir[data-dir-key="unstaged:src/lib/components"]')!;
    expect(matchedDir.querySelector(".count")?.textContent).toBe("1");

    // 清除搜索词后，原本手动折叠的 unstaged:src/lib 仍然保持折叠（未被筛选改写）
    await view.rerender({
      files: TREE_FILES,
      selected: { path: "src/lib/components/Button.svelte", side: "unstaged" },
      selectedSet: [],
      query: "",
      disabled: false,
      onQuery: view.onQuery,
      onSelect: view.onSelect,
      onStage: view.onStage,
      onUnstage: view.onUnstage,
      onStageAll: view.onStageAll,
      onUnstageAll: view.onUnstageAll,
      onDiscardDir: view.onDiscardDir,
    });
    expect(screen.queryByRole("option", { name: "src/lib/components/Button.svelte" })).toBeNull();
  });

  it("键盘导航在嵌套树中支持跳过折叠子树及左右键展开/折叠与父子跳转", async () => {
    const selectedState = { current: { path: "src/lib/components/Button.svelte", side: "unstaged" } as FileSelection };
    const view = renderTreeList({
      selected: selectedState.current,
      onSelect: (next: FileSelection) => {
        selectedState.current = next;
        void view.rerender({
          files: TREE_FILES,
          selected: next,
          selectedSet: [],
          query: "",
          disabled: false,
          onQuery: view.onQuery,
          onSelect: (sel: FileSelection) => {
            selectedState.current = sel;
          },
          onStage: view.onStage,
          onUnstage: view.onUnstage,
          onStageAll: view.onStageAll,
          onUnstageAll: view.onUnstageAll,
          onDiscardDir: view.onDiscardDir,
        });
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "嵌套树" }));

    const list = document.querySelector<HTMLElement>(".file-list")!;
    list.focus();

    // 从子文件按 ArrowLeft 跳回父目录 unstaged:src/lib/components
    await fireEvent.keyDown(list, { key: "ArrowLeft" });
    expect(
      document.querySelector<HTMLElement>('.file-dir[data-dir-key="unstaged:src/lib/components"]')?.dataset.dirFocused,
    ).toBe("true");

    // 再次按 ArrowLeft 折叠已展开的 components 目录
    await fireEvent.keyDown(list, { key: "ArrowLeft" });
    expect(screen.queryByRole("option", { name: "src/lib/components/Button.svelte" })).toBeNull();

    // 按 ArrowDown 应直接跳过折叠的 components 子树，落到 utils 目录
    await fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(
      document.querySelector<HTMLElement>('.file-dir[data-dir-key="unstaged:src/lib/utils"]')?.dataset.dirFocused,
    ).toBe("true");

    // 按 ArrowUp 回到折叠中的 components 目录，再按 ArrowRight 展开它，再按 ArrowRight 进入首个子文件
    await fireEvent.keyDown(list, { key: "ArrowUp" });
    await fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(screen.getByRole("option", { name: "src/lib/components/Button.svelte" })).toBeTruthy();

    await fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(selectedState.current).toEqual({ path: "src/lib/components/Button.svelte", side: "unstaged" });
  });

  it("目录级暂存、取消暂存与右键放弃自动排除冲突文件并提示说明", async () => {
    const { onStageAll, onUnstageAll, onDiscardDir } = renderTreeList();
    await fireEvent.click(screen.getByRole("button", { name: "嵌套树" }));

    // 未暂存分组下 src/lib 同时包含冲突文件 src/lib/conflict.ts（位于冲突分组）：
    // 点击行尾「暂存」只传递非冲突文件，并弹出排除提示。
    const srcLibUnstaged = document.querySelector<HTMLElement>('.file-dir[data-dir-key="unstaged:src/lib"]')!;
    await fireEvent.click(within(srcLibUnstaged).getByRole("button", { name: "暂存 src/lib" }));
    expect(onStageAll).toHaveBeenCalledWith([
      "src/lib/components/Button.svelte",
      "src/lib/components/Modal.svelte",
      "src/lib/utils/file2.ts",
      "src/lib/utils/file10.ts",
    ]);
    expect(toasts.items.some((item) => item.message.includes("已自动排除 1 个冲突文件"))).toBe(true);

    // 右键未暂存目录打开目录上下文菜单，点击「放弃此目录下改动」走 onDiscardDir 且排除冲突文件
    toasts.clear();
    await fireEvent.contextMenu(srcLibUnstaged, { clientX: 80, clientY: 120 });
    const dirMenu = screen.getByRole("menu", { name: "目录 src/lib 的操作" });
    expect(within(dirMenu).getByRole("menuitem", { name: /暂存此目录/ })).toBeTruthy();
    await fireEvent.click(within(dirMenu).getByRole("menuitem", { name: /放弃此目录下改动/ }));
    expect(onDiscardDir).toHaveBeenCalledWith(
      [
        "src/lib/components/Button.svelte",
        "src/lib/components/Modal.svelte",
        "src/lib/utils/file2.ts",
        "src/lib/utils/file10.ts",
      ],
      "src/lib",
    );
    expect(toasts.items.some((item) => item.message.includes("已自动排除 1 个冲突文件"))).toBe(true);

    // 已暂存分组下 docs/guides 支持行尾「取消暂存」与右键菜单「取消暂存此目录」
    const docsStaged = document.querySelector<HTMLElement>('.file-dir[data-dir-key="staged:docs/guides"]')!;
    await fireEvent.click(within(docsStaged).getByRole("button", { name: "取消暂存 docs/guides" }));
    expect(onUnstageAll).toHaveBeenCalledWith(["docs/guides/intro.md", "docs/guides/setup.md"]);

    await fireEvent.contextMenu(docsStaged, { clientX: 80, clientY: 160 });
    const stagedMenu = screen.getByRole("menu", { name: "目录 docs/guides 的操作" });
    expect(within(stagedMenu).getByRole("menuitem", { name: /取消暂存此目录/ })).toBeTruthy();
    expect(within(stagedMenu).getByRole("menuitem", { name: /放弃此目录下改动/ })).toBeTruthy();

    // 冲突分组下的目录行不提供行尾暂存按钮，且右键菜单禁用批量操作
    const conflictDir = document.querySelector<HTMLElement>('.file-dir[data-dir-key="conflicted:src/lib"]')!;
    expect(within(conflictDir).queryByRole("button", { name: /^暂存/ })).toBeNull();
    await fireEvent.contextMenu(conflictDir, { clientX: 80, clientY: 80 });
    const conflictMenu = screen.getByRole("menu", { name: "目录 src/lib 的操作" });
    const blockedItem = within(conflictMenu).getByRole("menuitem", { name: /冲突目录不支持批量暂存或放弃/ });
    expect(blockedItem.getAttribute("aria-disabled")).toBe("true");
  });
});
