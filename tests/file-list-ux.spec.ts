import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import FileList from "../src/lib/components/FileList.svelte";
import { StageQueue, type StageKind } from "../src/lib/stage-queue.svelte";
import { resetListViewPrefs } from "../src/lib/list-view-prefs.svelte";
import { ToastStore, toasts } from "../src/lib/toasts.svelte";
import type { FileChange, FileSelection, StatusSnapshot } from "../src/lib/types";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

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

const DRAG_FILES: FileChange[] = [
  makeFile({ path: "src/conflict.ts", unmerged: true, unstaged: "unmerged" }),
  makeFile({ path: "src/a.ts", unstaged: "modified" }),
  makeFile({ path: "src/b.ts", unstaged: "modified" }),
  makeFile({ path: "docs/guide.md", staged: "added" }),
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

beforeEach(() => {
  localStorage.clear();
  resetListViewPrefs();
  toasts.clear();
});

describe("FileList 分组折叠、状态筛选与多选批量操作条", () => {
  it("批量、目录与拖拽操作排除冲突文件，并说明筛选外的选择", async () => {
    await runSteps([
      ["变更状态筛选覆盖全部/修改/新增与未跟踪/删除/重命名，不改分组真实计数并支持清除", async () => {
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
      }],
      ["多选 ≥2 项时展示紧凑批量操作条，排除冲突文件并支持暂存/取消暂存/放弃/复制路径/退出多选", async () => {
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
      }],
      ["目录级暂存、取消暂存与右键放弃自动排除冲突文件并提示说明", async () => {
        const onDiscardDir = vi.fn();
        const { onStageAll, onUnstageAll } = renderList({ files: TREE_FILES, onDiscardDir });
        await fireEvent.click(screen.getByRole("button", { name: "目录" }));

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
      }],
      ["支持单文件与多选集双向拖拽暂存/取消暂存，并在目标分组为空时提供投放区；拦截冲突文件拖拽", async () => {
        const { onStage, onUnstage, onBatchStage, rerender } = renderList({ files: DRAG_FILES, selected: { path: "src/a.ts", side: "unstaged" } });

        // 1. 单文件未暂存 → 已暂存分组头
        const rowA = screen.getByRole("option", { name: "src/a.ts" });
        const stagedHeader = document.querySelector<HTMLElement>('.file-group[data-section-side="staged"]')!;
        await fireEvent.dragStart(rowA);
        expect(document.querySelector('[data-drop-zone="staged"]')?.textContent).toContain("松开以暂存 1 个文件");
        await fireEvent.dragOver(stagedHeader);
        expect(stagedHeader.classList.contains("drop-target-active")).toBe(true);
        await fireEvent.drop(stagedHeader);
        expect(onStage).toHaveBeenCalledWith("src/a.ts");

        // 2. 单文件已暂存 → 未暂存分组头
        const rowGuide = screen.getByRole("option", { name: "docs/guide.md" });
        const unstagedHeader = document.querySelector<HTMLElement>('.file-group[data-section-side="unstaged"]')!;
        await fireEvent.dragStart(rowGuide);
        await fireEvent.dragOver(unstagedHeader);
        await fireEvent.drop(unstagedHeader);
        expect(onUnstage).toHaveBeenCalledWith("docs/guide.md");

        // 3. 冲突文件拖拽被直接拦截并弹出提示，不触发暂存
        onStage.mockClear();
        toasts.clear();
        const conflictRow = screen.getByRole("option", { name: "src/conflict.ts" });
        const conflictEvent = new Event("dragstart", { bubbles: true, cancelable: true });
        conflictRow.dispatchEvent(conflictEvent);
        await tick();
        expect(conflictEvent.defaultPrevented).toBe(true);
        expect(document.querySelector("[data-drop-zone]")).toBeNull();
        expect(toasts.items.some((item) => item.message.includes("冲突"))).toBe(true);
        await fireEvent.drop(stagedHeader);
        expect(onStage).not.toHaveBeenCalled();

        // 4. 多选拖拽（含冲突文件自动排除）投放到投放区（验证目标分组为空时同样可拖拽暂存）
        toasts.clear();
        await rerender({
          files: [
            makeFile({ path: "src/conflict.ts", unmerged: true, unstaged: "unmerged" }),
            makeFile({ path: "src/a.ts", unstaged: "modified" }),
            makeFile({ path: "src/b.ts", unstaged: "modified" }),
          ],
          selected: { path: "src/a.ts", side: "unstaged" },
          selectedSet: [
            { path: "src/conflict.ts", side: "unstaged" },
            { path: "src/a.ts", side: "unstaged" },
            { path: "src/b.ts", side: "unstaged" },
          ],
          query: "",
          disabled: false,
          onQuery: vi.fn(),
          onSelect: vi.fn(),
          onMultiSelect: vi.fn(),
          onStage,
          onUnstage,
          onBatchStage,
        });
        await fireEvent.dragStart(screen.getByRole("option", { name: "src/a.ts" }));
        const dropZone = document.querySelector<HTMLElement>('[data-drop-zone="staged"]')!;
        expect(dropZone.textContent).toContain("松开以暂存 2 个文件");
        await fireEvent.dragOver(dropZone);
        await fireEvent.drop(dropZone);
        expect(onBatchStage).toHaveBeenCalledWith(["src/a.ts", "src/b.ts"]);
        expect(toasts.items.some((item) => item.message.includes("已自动排除 1 个冲突文件"))).toBe(true);
      }],
      ["批量选择跨筛选时可仅保留匹配的那一侧，导航只经过实际可见的文件", async () => {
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
      }],
    ]);
  }, 5 * STEP_TIMEOUT);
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

  it("暂存队列乐观显示，忙碌时冻结顺序，其他写入持锁时拦下", async () => {
    await runSteps([
      ["快速连续勾选 10 个文件：写锁中仍可勾选，复选框立即显示已暂存，最终全部暂存", async () => {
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

        while (queue.busy) {
          await Promise.resolve();
          const next = calls.find((call) => !call.paths.every((path) => staged.has(path)));
          next?.resolve();
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        expect(staged.size).toBe(10);
        expect(calls.length).toBeLessThanOrEqual(2);
      }],
      ["队列非空时冻结分组成员与顺序，清空后一次性应用最终快照并带位移过渡", async () => {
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
      }],
      ["写锁由其他写操作持有时，暂存点击被拦下并说明原因；队列忙碌时不拦", async () => {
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
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
});
