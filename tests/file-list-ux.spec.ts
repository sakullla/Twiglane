import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import FileList from "../src/lib/components/FileList.svelte";
import { StageQueue, type StageKind } from "../src/lib/stage-queue.svelte";
import { ToastStore } from "../src/lib/toasts.svelte";
import type { FileChange, FileSelection, StatusSnapshot } from "../src/lib/types";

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

const SAMPLE_FILES: FileChange[] = [
  makeFile({ path: "src/conflict.ts", unmerged: true, unstaged: "unmerged" }),
  makeFile({ path: "src/app.ts", unstaged: "modified" }),
  makeFile({ path: "src/new-untracked.ts", untracked: true }),
  makeFile({ path: "src/old.ts", unstaged: "deleted" }),
  makeFile({ path: "docs/added.md", staged: "added" }),
  makeFile({ path: "src/renamed.ts", originalPath: "src/before.ts", staged: "renamed" }),
];

function renderList(extra: Record<string, unknown> = {}) {
  const onQuery = vi.fn();
  const onSelect = vi.fn();
  const onMultiSelect = vi.fn();
  const onStage = vi.fn();
  const onUnstage = vi.fn();
  const onStageAll = vi.fn();
  const onUnstageAll = vi.fn();
  const onResolve = vi.fn();
  const onBatchStage = vi.fn();
  const onBatchUnstage = vi.fn();
  const onBatchDiscard = vi.fn();
  const onBatchCopyPaths = vi.fn();
  const onClearMultiSelect = vi.fn();

  const view = render(FileList, {
    props: {
      files: SAMPLE_FILES,
      selected: { path: "src/app.ts", side: "unstaged" } as FileSelection,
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
      onResolve,
      onBatchStage,
      onBatchUnstage,
      onBatchDiscard,
      onBatchCopyPaths,
      onClearMultiSelect,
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
    onResolve,
    onBatchStage,
    onBatchUnstage,
    onBatchDiscard,
    onBatchCopyPaths,
    onClearMultiSelect,
  };
}

describe("FileList 分组折叠、状态筛选与多选批量操作条", () => {
  it("冲突/未暂存/已暂存三个分组头支持折叠与展开，保留真实计数与组级快捷动作", async () => {
    const { onStageAll, onUnstageAll, onResolve } = renderList();

    const conflictToggle = screen.getByRole("button", { name: "冲突（1）" });
    const unstagedToggle = screen.getByRole("button", { name: "未暂存的改动（3）" });
    const stagedToggle = screen.getByRole("button", { name: "已暂存（2）" });

    expect(conflictToggle.getAttribute("aria-expanded")).toBe("true");
    expect(unstagedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(stagedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("option")).toHaveLength(6);

    // 折叠未暂存分组：隐藏其下 3 条文件，但表头计数与「全部暂存」动作仍完整可用。
    await fireEvent.click(unstagedToggle);
    expect(unstagedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByRole("option")).toHaveLength(3);
    expect(screen.queryByRole("option", { name: "src/app.ts" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "全部暂存" }));
    expect(onStageAll).toHaveBeenCalledWith(["src/app.ts", "src/new-untracked.ts", "src/old.ts"]);

    // 折叠剩余两个分组：不落入空状态，所有分组头与组级按钮保持可操作。
    await fireEvent.click(conflictToggle);
    await fireEvent.click(stagedToggle);
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.queryByText("工作区很干净")).toBeNull();
    expect(screen.getByRole("button", { name: "冲突（1）" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "已暂存（2）" }).getAttribute("aria-expanded")).toBe("false");

    // ADR-4 #1：冲突分组头不再有「去处理」，整组冲突的主入口是 MergeBanner。
    expect(screen.queryByRole("button", { name: "去处理" })).toBeNull();
    expect(onResolve).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "全部取消暂存" }));
    expect(onUnstageAll).toHaveBeenCalledWith(["docs/added.md", "src/renamed.ts"]);

    // 再次点击展开未暂存分组
    await fireEvent.click(unstagedToggle);
    expect(unstagedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("option", { name: "src/app.ts" })).toBeTruthy();
  });

  it("往返仓库时分别记住折叠、状态筛选，切换期间的菜单不会带到另一仓库", async () => {
    const { rerender } = renderList({ repository: "/a" });
    const group = () => screen.getByRole("button", { name: "未暂存的改动（3）" });
    await fireEvent.click(group());
    await rerender({ repository: "/b" });
    expect(group().getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "新增与未跟踪" }));
    await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
    await rerender({ repository: "/a" });
    expect(group().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menuitemradio")).toBeNull();
    expect(screen.queryByText("状态：新增与未跟踪")).toBeNull();
    await rerender({ repository: "/b" });
    expect(screen.getByText("状态：新增与未跟踪")).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });

  it("ADR-4 #1：冲突行回车打开这个文件的冲突处理，行内处理按钮仍在；普通行回车不触发冲突处理", async () => {
    const { onResolve } = renderList({ selected: { path: "src/conflict.ts", side: "unstaged" } as FileSelection });
    const list = document.querySelector<HTMLElement>(".file-list")!;
    list.focus();
    await fireEvent.keyDown(list, { key: "Enter" });
    expect(onResolve).toHaveBeenCalledWith("src/conflict.ts");
    expect(screen.getByRole("button", { name: "处理" })).toBeTruthy();
    document.body.innerHTML = "";
    const normal = renderList();
    const plain = document.querySelector<HTMLElement>(".file-list")!;
    plain.focus();
    await fireEvent.keyDown(plain, { key: "Enter" });
    expect(normal.onResolve).not.toHaveBeenCalled();
  });

  it("变更状态筛选覆盖全部/修改/新增与未跟踪/删除/重命名，不改分组真实计数并支持清除", async () => {
    const { onStageAll } = renderList();
    const filterBtn = screen.getByRole("button", { name: "按变更状态筛选" });
    expect(filterBtn.getAttribute("data-active")).toBeNull();

    // 筛选「新增与未跟踪」：命中 untracked (src/new-untracked.ts) 和 staged added (docs/added.md)
    await fireEvent.click(filterBtn);
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "新增与未跟踪" }));

    expect(filterBtn.getAttribute("data-active")).toBe("true");
    expect(screen.getByText("状态：新增与未跟踪")).toBeTruthy();
    const visibleNames = screen.getAllByRole("option").map((el) => el.getAttribute("aria-label"));
    expect(visibleNames).toEqual(["src/new-untracked.ts", "docs/added.md"]);

    // 分组头真实计数与全部暂存范围不受筛选影响，额外说明筛选外数量。
    const groupStage = screen.getByRole("button", { name: "全部暂存" });
    expect(groupStage.title).toContain("含筛选外 2 个");
    expect(document.getElementById(groupStage.getAttribute("aria-describedby")!)?.textContent).toBe(groupStage.title);
    expect(screen.getByRole("button", { name: "未暂存的改动（3）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "已暂存（2）" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "全部暂存" }));
    expect(onStageAll).toHaveBeenCalledWith(["src/app.ts", "src/new-untracked.ts", "src/old.ts"]);

    // 切换为「重命名」
    await fireEvent.click(filterBtn);
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "重命名" }));
    expect(screen.getAllByRole("option").map((el) => el.getAttribute("aria-label"))).toEqual(["src/renamed.ts"]);

    // 清除状态筛选后恢复全部 6 条
    await fireEvent.click(screen.getByRole("button", { name: "清除状态筛选" }));
    expect(screen.getAllByRole("option")).toHaveLength(6);
    expect(filterBtn.getAttribute("data-active")).toBeNull();
  });

  it("状态筛选与搜索、目录模式组合生效，无匹配时给出带清除按钮的空状态；改动视图忽略审阅属性", async () => {
    const onQuery = vi.fn();
    renderList({
      query: "src/",
      onQuery,
      // 改动视图不再有审阅标记：即使调用方误传，也不隐藏文件、不显示进度或工具条。
      reviewed: new Set(["src/app.ts"]),
      reviewTotal: 6,
      reviewReviewed: 1,
      hideReviewed: true,
      onHideReviewed: vi.fn(),
      onToggleReview: vi.fn(),
    });

    // 切换到目录分组模式
    await fireEvent.click(screen.getByRole("button", { name: "目录" }));
    // 开启状态筛选「修改」：src/app.ts 仍然可见（隐藏已审阅在改动视图不生效）
    await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "修改" }));
    expect(screen.getAllByRole("option").map((el) => el.getAttribute("aria-label"))).toEqual(["src/app.ts"]);
    expect(document.querySelector(".dir-name")?.textContent).toContain("src");
    expect(document.querySelector(".review-count")).toBeNull();
    expect(screen.queryByRole("button", { name: "审阅工具" })).toBeNull();
    expect(screen.queryByRole("button", { name: /已审阅/ })).toBeNull();

    // 换成「新增与未跟踪」：关键词与状态筛选叠加
    await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "新增与未跟踪" }));
    expect(screen.getAllByRole("option").map((el) => el.getAttribute("aria-label"))).toEqual(["src/new-untracked.ts"]);
  });

  it("状态筛选与关键词没有交集时给出带清除按钮的空状态", async () => {
    const onQuery = vi.fn();
    renderList({ query: "docs/", onQuery });
    await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "修改" }));
    expect(screen.getByText("没有符合「修改」的文件")).toBeTruthy();
    expect(screen.queryByText("工作区很干净")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(onQuery).toHaveBeenCalledWith("");
    expect(screen.getAllByRole("option").map((el) => el.getAttribute("aria-label"))).toEqual(["docs/added.md"]);
  });

  it("多选 ≥2 项时展示紧凑批量操作条，排除冲突文件并支持暂存/取消暂存/放弃/复制路径/退出多选", async () => {
    // 单选不渲染批量操作条
    const { rerender, onBatchStage, onBatchUnstage, onBatchDiscard, onBatchCopyPaths, onClearMultiSelect } =
      renderList({
        selectedSet: [{ path: "src/app.ts", side: "unstaged" }],
      });
    expect(screen.queryByRole("region", { name: "多选批量操作" })).toBeNull();

    const multiSet: FileSelection[] = [
      { path: "src/conflict.ts", side: "unstaged" },
      { path: "src/app.ts", side: "unstaged" },
      { path: "docs/added.md", side: "staged" },
    ];
    await rerender({
      files: SAMPLE_FILES,
      selected: multiSet[1],
      selectedSet: multiSet,
      query: "",
      disabled: false,
      onQuery: vi.fn(),
      onSelect: vi.fn(),
      onMultiSelect: vi.fn(),
      onStage: vi.fn(),
      onUnstage: vi.fn(),
      onBatchStage,
      onBatchUnstage,
      onBatchDiscard,
      onBatchCopyPaths,
      onClearMultiSelect,
    });
    await tick();

    const bar = screen.getByRole("region", { name: "多选批量操作" });
    expect(bar.textContent).toContain("已选中 3 项");
    expect(bar.textContent).toContain("含 1 个冲突");

    await fireEvent.click(screen.getByRole("button", { name: "暂存 1 个文件" }));
    expect(onBatchStage).toHaveBeenCalledWith(["src/app.ts"]);

    await fireEvent.click(screen.getByRole("button", { name: "取消暂存 1 个文件" }));
    expect(onBatchUnstage).toHaveBeenCalledWith(["docs/added.md"]);

    await fireEvent.click(screen.getByRole("button", { name: "放弃 2 个文件的更改" }));
    expect(onBatchDiscard).toHaveBeenCalledWith(["src/app.ts", "docs/added.md"]);

    await fireEvent.click(screen.getByRole("button", { name: "复制已选路径" }));
    expect(onBatchCopyPaths).toHaveBeenCalledWith(["src/conflict.ts", "src/app.ts", "docs/added.md"]);

    await fireEvent.click(screen.getByRole("button", { name: "退出多选" }));
    expect(onClearMultiSelect).toHaveBeenCalledTimes(1);
  });

  it("批量选择跨筛选时可仅保留匹配的那一侧，导航只经过实际可见的文件", async () => {
    const same = makeFile({ path: "src/part.ts", unstaged: "deleted", staged: "modified" });
    const own: FileSelection = { path: same.path, side: "unstaged" };
    const keep: FileSelection = { path: same.path, side: "staged" };
    const { component, onMultiSelect, onQuery } = renderList({
      files: [same, ...SAMPLE_FILES],
      selected: own,
      selectedSet: [own, keep, { path: "docs/added.md", side: "staged" }],
      query: "src/",
    });
    expect(screen.getByText("含筛选外 1 项")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "修改" }));
    expect(screen.getByText("含筛选外 2 项")).toBeTruthy();
    expect(component.navigationRows().map((row) => [row.path, row.side])).toEqual([["src/app.ts", "unstaged"], [same.path, "staged"]]);
    await fireEvent.click(screen.getByRole("button", { name: "仅保留匹配项" }));
    expect(onMultiSelect).toHaveBeenCalledWith([keep], keep);
    expect(document.activeElement).toBe(document.querySelector(".file-list"));
    await fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(onQuery).toHaveBeenCalledWith("");
  });

  it("聚焦分组折叠按钮或组级动作按钮按 Space 时不被列表 onKey 拦截，不误触当前文件暂存", async () => {
    const { onStage, onUnstage } = renderList();
    const unstagedToggle = screen.getByRole("button", { name: "未暂存的改动（3）" });
    unstagedToggle.focus();
    const toggleSpace = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    unstagedToggle.dispatchEvent(toggleSpace);
    expect(toggleSpace.defaultPrevented).toBe(false);
    expect(onStage).not.toHaveBeenCalled();
    expect(onUnstage).not.toHaveBeenCalled();

    const stageAllBtn = screen.getByRole("button", { name: "全部暂存" });
    stageAllBtn.focus();
    const actionSpace = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    stageAllBtn.dispatchEvent(actionSpace);
    expect(actionSpace.defaultPrevented).toBe(false);
    expect(onStage).not.toHaveBeenCalled();
  });

  it("窄左栏下状态筛选菜单的固定定位向左钳位到安全边距，不溢出视口左侧", async () => {
    renderList();
    const origWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 900 });
    try {
      const filterBtn = screen.getByRole("button", { name: "按变更状态筛选" });
      vi.spyOn(filterBtn, "getBoundingClientRect").mockReturnValue({
        left: 80,
        right: 110,
        top: 40,
        bottom: 66,
        width: 30,
        height: 26,
        x: 80,
        y: 40,
        toJSON: () => ({}),
      });
      await fireEvent.click(filterBtn);
      const menu = screen.getByRole("menu", { name: "变更状态筛选" }) as HTMLElement;
      expect(menu.style.left).toBe("8px");
      expect(menu.style.right).toBe("auto");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origWidth });
    }
  });
});

describe("FileList 暂存队列：乐观勾选、行位置稳定与按键提示（R15 / R18）", () => {
  function files(stagedPaths: readonly string[], all: readonly string[]): FileChange[] {
    return all.map((path) =>
      stagedPaths.includes(path) ? makeFile({ path, staged: "modified" }) : makeFile({ path, unstaged: "modified" }),
    );
  }

  /** 真实队列 + 可控 run：写入完成前列表应保持冻结并显示乐观勾选。 */
  function setup(paths: string[]) {
    const staged = new Set<string>();
    let generation = 1;
    const calls: { kind: StageKind; paths: string[]; resolve: () => void }[] = [];
    const queue = new StageQueue({
      generation: () => generation,
      onSnapshot: () => {},
      run: (kind, list) =>
        new Promise<StatusSnapshot>((resolve) => {
          calls.push({
            kind,
            paths: list,
            resolve: () => {
              for (const path of list) {
                if (kind === "stage") staged.add(path);
                else staged.delete(path);
              }
              generation += 1;
              resolve({ generation, branch: {} as StatusSnapshot["branch"], files: [] });
            },
          });
        }),
      toasts: new ToastStore(),
    });
    const onStage = vi.fn((path: string) => void queue.stage([path]));
    const onUnstage = vi.fn((path: string) => void queue.unstage([path]));
    const view = render(FileList, {
      props: {
        files: files([], paths),
        selected: null,
        query: "",
        // 队列执行期间外壳把写锁标为 stage：暂存类控件仍可点（入队），其他写操作被锁
        disabled: false,
        onQuery: vi.fn(),
        onSelect: vi.fn(),
        onStage,
        onUnstage,
        stageQueue: queue,
      },
    });
    return { queue, staged, calls, onStage, onUnstage, view, current: () => [...staged] };
  }

  const order = () => [...document.querySelectorAll<HTMLElement>(".file-row")].map((row) => row.getAttribute("aria-label"));

  it("快速连续勾选 10 个文件：写锁中仍可勾选，复选框立即显示已暂存，最终全部暂存", async () => {
    const paths = Array.from({ length: 10 }, (_, index) => `src/f-${index}.ts`);
    const { queue, staged, calls, view } = setup(paths);
    for (const path of paths) {
      await fireEvent.click(screen.getByRole("checkbox", { name: `暂存 ${path}` }));
      // 第一次点击后外壳进入写锁（pending = stage），后续点击仍进入队列
      await view.rerender({ disabled: true });
    }
    expect(queue.size).toBe(10);
    for (const path of paths) {
      const check = screen.getByRole("checkbox", { name: `取消暂存 ${path}` });
      expect(check.getAttribute("aria-checked")).toBe("true");
      expect(check.getAttribute("aria-busy")).toBe("true");
      expect((check as HTMLButtonElement).disabled).toBe(false);
    }
    // 冻结：仍在「未暂存的改动」分组、顺序不变
    expect(screen.getByRole("button", { name: "未暂存的改动（10）" })).toBeTruthy();
    expect(document.querySelector("[data-stage-bar]")?.getAttribute("data-stage-queue")).toBe("busy");
    expect(document.querySelector(".file-stage-summary")?.textContent).toContain("已暂存 10/10");

    while (queue.busy) {
      await Promise.resolve();
      const next = calls.find((call) => !call.paths.every((path) => staged.has(path)));
      next?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(staged.size).toBe(10);
    expect(calls.length).toBeLessThanOrEqual(2);
  });

  it("队列非空时冻结分组成员与顺序，清空后一次性应用最终快照并带位移过渡", async () => {
    const paths = ["a.ts", "b.ts", "c.ts"];
    const { queue, calls, view } = setup(paths);
    expect(order()).toEqual(paths);

    await fireEvent.click(screen.getByRole("checkbox", { name: "暂存 b.ts" }));
    // 快照到达（b.ts 已暂存），但队列还没清空：列表不重排
    await view.rerender({ files: files(["b.ts"], paths) });
    await fireEvent.click(screen.getByRole("checkbox", { name: "暂存 a.ts" }));
    expect(order()).toEqual(paths);
    expect(screen.getByRole("button", { name: "未暂存的改动（3）" })).toBeTruthy();
    expect(document.querySelector(".virtual-space")?.hasAttribute("data-frozen")).toBe(true);

    const bRow = screen.getByRole("option", { name: "b.ts" });
    calls[0].resolve();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    calls[1].resolve();
    await view.rerender({ files: files(["a.ts", "b.ts"], paths) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await tick();
    expect(queue.busy).toBe(false);
    expect(document.querySelector(".virtual-space")?.hasAttribute("data-frozen")).toBe(false);
    expect(document.querySelector(".virtual-space")?.classList.contains("settling")).toBe(true);
    expect(order()).toEqual(["c.ts", "a.ts", "b.ts"]);
    expect(screen.getByRole("button", { name: "已暂存（2）" })).toBeTruthy();
    // 同一路径的行沿用同一元素，位置变化才能有位移过渡
    expect(screen.getByRole("option", { name: "b.ts" })).toBe(bRow);
    await waitFor(() => expect(document.querySelector(".virtual-space")?.classList.contains("settling")).toBe(false));
  });

  it("写锁由其他写操作持有时，暂存点击被拦下并说明原因；队列忙碌时不拦", async () => {
    const onStage = vi.fn();
    const onBlocked = vi.fn();
    const view = render(FileList, {
      props: {
        files: files([], ["a.ts"]),
        selected: null,
        query: "",
        disabled: false,
        onQuery: vi.fn(),
        onSelect: vi.fn(),
        onStage,
        onUnstage: vi.fn(),
        onBlocked,
      },
    });
    await view.rerender({ disabled: true });
    const check = screen.getByRole("checkbox", { name: "暂存 a.ts" }) as HTMLButtonElement;
    expect(check.disabled).toBe(false);
    await fireEvent.click(check);
    expect(onStage).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledTimes(1);
    // 外壳显式放行暂存（例如写锁只来自后台读取）
    await view.rerender({ stageDisabled: false });
    await fireEvent.click(check);
    expect(onStage).toHaveBeenCalledWith("a.ts");
  });

  it("按键提示用 Kbd 渲染：改动列表的空格暂存、多选条的 Esc 退出", async () => {
    renderList({
      query: "a",
      selected: { path: "src/app.ts", side: "unstaged" } as FileSelection,
      selectedSet: [
        { path: "src/app.ts", side: "unstaged" },
        { path: "docs/added.md", side: "staged" },
      ],
    });
    const stageKeys = document.querySelector("[data-stage-keys]");
    expect(stageKeys?.querySelector(".kbd-combo kbd")?.textContent).toBe("Space");
    const batchKeys = document.querySelector("[data-batch-keys]");
    expect(batchKeys?.querySelector(".kbd-combo kbd")?.textContent).toBe("Esc");
    // 行内按钮与退出按钮的提示文字不再手写按键
    for (const button of document.querySelectorAll<HTMLButtonElement>(".row-action, .file-batch-exit")) {
      expect(button.title).not.toMatch(/（(空格|Esc)）/);
    }
    expect(screen.getByRole("button", { name: "清除搜索" }).tagName).toBe("BUTTON");
  });
});
