import { fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet, flushSync, tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import EmptyState from "../src/lib/components/EmptyState.svelte";
import VirtualList from "../src/lib/components/VirtualList.svelte";

interface Item {
  id: string;
  label: string;
}

const items = (count: number, offset = 0): Item[] => Array.from({ length: count }, (_, index) => ({ id: `t${index + offset}`, label: `v${index + offset}` }));

const row = createRawSnippet((item: () => Item, index: () => number) => ({
  render: () => `<button type="button" class="row" tabindex="-1" data-row="${index()}">${item().label}</button>`,
}));

const emptySnippet = createRawSnippet(() => ({ render: () => `<p class="no-rows">没有标签</p>` }));
const footerSnippet = createRawSnippet(() => ({ render: () => `<p class="list-foot">已加载</p>` }));

function host(container: HTMLElement): HTMLDivElement {
  return container.querySelector<HTMLDivElement>("[data-virtual-list]")!;
}

function renderedIndexes(container: HTMLElement): number[] {
  return [...container.querySelectorAll<HTMLElement>("[data-virtual-index]")].map((node) => Number(node.dataset.virtualIndex));
}

function spacerHeight(container: HTMLElement): number {
  return parseFloat(container.querySelector<HTMLElement>(".virtual-list-spacer")!.style.height);
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("VirtualList 虚拟列表", () => {
  it("只挂载视口附近的行，总高度按估算行高撑开，根元素透传可访问属性", () => {
    const { container } = render(VirtualList<Item>, {
      items: items(1000),
      key: (item: Item) => item.id,
      row,
      estimateHeight: 28,
      viewportFallback: 480,
      overscan: 240,
      role: "listbox",
      "aria-label": "标签",
    });
    const list = host(container);
    expect(list.getAttribute("role")).toBe("listbox");
    expect(list.getAttribute("aria-label")).toBe("标签");
    expect(spacerHeight(container)).toBe(28_000);
    const shown = renderedIndexes(container);
    expect(shown[0]).toBe(0);
    expect(shown.length).toBeGreaterThan(10);
    expect(shown.length).toBeLessThan(40);
  });

  it("滚动后渲染窗口随之移动，行按累计高度绝对定位", async () => {
    const { container } = render(VirtualList<Item>, { items: items(1000), key: (item: Item) => item.id, row, estimateHeight: 20, viewportFallback: 400, overscan: 0 });
    const list = host(container);
    list.scrollTop = 10_000;
    await fireEvent.scroll(list);
    const shown = renderedIndexes(container);
    expect(shown[0]).toBe(500);
    expect(shown.at(-1)).toBeLessThan(525);
    const first = container.querySelector<HTMLElement>('[data-virtual-index="500"]')!;
    expect(first.style.top).toBe("10000px");
    expect(screen.getByText("v500")).toBeTruthy();
  });

  it("按行估算高度，挂载后以实测高度修正；视口上方的行变高时补偿滚动位置", async () => {
    const heights = new Map<string, number>([["t0", 60]]);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return heights.get(this.dataset?.virtualKey ?? "") ?? 0;
    });
    const { container } = render(VirtualList<Item>, {
      items: items(100),
      key: (item: Item) => item.id,
      row,
      estimateHeight: (item: Item) => (item.id === "t1" ? 40 : 20),
      viewportFallback: 200,
      overscan: 0,
    });
    flushSync();
    // t0 实测 60（估算 20），t1 估算 40，其余 20：总高 60 + 40 + 98 * 20。
    expect(spacerHeight(container)).toBe(60 + 40 + 98 * 20);
    expect(container.querySelector<HTMLElement>('[data-virtual-index="1"]')!.style.top).toBe("60px");
  });

  it("activeIndex 变化时滚入视口，且即使在窗口外也始终渲染", async () => {
    const props = { items: items(1000), key: (item: Item) => item.id, row, estimateHeight: 20, viewportFallback: 400, overscan: 0, activeIndex: 0 as number | null };
    const { container, rerender } = render(VirtualList<Item>, props);
    await rerender({ ...props, activeIndex: 900 });
    await tick();
    const list = host(container);
    // 行 900 底边 18020，视口 400：最小滚动量把它放到底部。
    expect(list.scrollTop).toBe(18_020 - 400);
    expect(renderedIndexes(container)).toContain(900);

    await rerender({ ...props, activeIndex: 3 });
    await tick();
    expect(list.scrollTop).toBe(60);
    list.scrollTop = 5000;
    await fireEvent.scroll(list);
    // 用户滚走后当前项仍挂载，焦点不会丢。
    expect(renderedIndexes(container)).toContain(3);
  });

  it("focusIndex 滚到目标行并聚焦行内的可聚焦元素", async () => {
    const { component, container } = render(VirtualList<Item>, { items: items(1000), key: (item: Item) => item.id, row, estimateHeight: 20, viewportFallback: 400, overscan: 0 });
    const api = component as unknown as { focusIndex: (index: number) => Promise<boolean>; scrollToIndex: (index: number, align?: string) => Promise<void> };
    expect(await api.focusIndex(700)).toBe(true);
    expect((document.activeElement as HTMLElement).dataset.row).toBe("700");
    await api.scrollToIndex(10, "start");
    expect(host(container).scrollTop).toBe(200);
    await api.scrollToIndex(999, "center");
    expect(host(container).scrollTop).toBe(20_000 - 400);
  });

  it("内容不足一屏或滚动接近底部时触发 loadMore，加载中与无更多时不触发", async () => {
    const loadMore = vi.fn();
    const base = { key: (item: Item) => item.id, row, estimateHeight: 20, viewportFallback: 400, overscan: 0, loadMore, loadMoreThreshold: 100 };
    const { container, rerender } = render(VirtualList<Item>, { ...base, items: items(5), hasMore: true });
    flushSync();
    expect(loadMore).toHaveBeenCalledTimes(1);

    await rerender({ ...base, items: items(5), hasMore: true, loading: true });
    expect(loadMore).toHaveBeenCalledTimes(1);

    await rerender({ ...base, items: items(200), hasMore: true, loading: false });
    flushSync();
    expect(loadMore).toHaveBeenCalledTimes(1);
    const list = host(container);
    list.scrollTop = 4000 - 400 - 50;
    await fireEvent.scroll(list);
    expect(loadMore).toHaveBeenCalledTimes(2);

    await rerender({ ...base, items: items(400), hasMore: false, loading: false });
    list.scrollTop = 8000 - 400;
    await fireEvent.scroll(list);
    expect(loadMore).toHaveBeenCalledTimes(2);
  });

  it("没有行且不在加载时显示空状态；footer 跟随列表末尾", () => {
    const { container, unmount } = render(VirtualList<Item>, { items: [], key: (item: Item) => item.id, row, empty: emptySnippet, footer: footerSnippet });
    expect(container.querySelector(".no-rows")?.textContent).toBe("没有标签");
    expect(container.querySelector(".list-foot")).not.toBeNull();
    unmount();
    const loading = render(VirtualList<Item>, { items: [], key: (item: Item) => item.id, row, empty: emptySnippet, loading: true });
    expect(loading.container.querySelector(".no-rows")).toBeNull();
  });

  it("1000+ 行滚动到底部时挂载的行数保持有界", async () => {
    const { container } = render(VirtualList<Item>, { items: items(5000), key: (item: Item) => item.id, row, estimateHeight: 24, viewportFallback: 480, overscan: 120 });
    const list = host(container);
    for (const top of [0, 30_000, 60_000, 5000 * 24 - 480]) {
      list.scrollTop = top;
      await fireEvent.scroll(list);
      const shown = renderedIndexes(container);
      expect(shown.length).toBeLessThanOrEqual(Math.ceil((480 + 240) / 24) + 2);
    }
    expect(renderedIndexes(container).at(-1)).toBe(4999);
  });
});

describe("EmptyState 空 / 错 / 加载", () => {
  it("空状态显示图标、标题、说明与主操作", async () => {
    const run = vi.fn();
    const { container } = render(EmptyState, { title: "还没有标签", description: "点「新建标签」创建第一个版本标记。", action: { label: "新建标签", icon: "plus", run } });
    const root = container.querySelector<HTMLElement>(".empty")!;
    expect(root.dataset.emptyKind).toBe("empty");
    expect(root.getAttribute("role")).toBeNull();
    expect(root.querySelector(".empty-icon svg")).not.toBeNull();
    expect(root.textContent).toContain("点「新建标签」创建第一个版本标记。");
    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("错误以 alert 播报并使用错误图标；加载以 status 播报并显示转圈", () => {
    const error = render(EmptyState, { kind: "error", title: "读取标签失败", description: "fatal: not a git repository", compact: true });
    const alert = error.getByRole("alert");
    expect(alert.querySelector(".empty-icon.err")).not.toBeNull();
    expect(alert.classList.contains("compact")).toBe(true);
    error.unmount();

    const loading = render(EmptyState, { kind: "loading", title: "正在读取标签…" });
    const status = loading.getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(status.querySelector(".spinner")).not.toBeNull();
    expect(status.querySelector(".empty-icon")).toBeNull();
  });

  it("不可用的操作 aria-disabled、保持可聚焦并给出原因，点击无效；次操作可用", async () => {
    const blocked = vi.fn();
    const retry = vi.fn();
    render(EmptyState, {
      kind: "error",
      title: "无法拉取远程标签",
      action: { label: "拉取", run: blocked, disabledReason: "远程连接已断开" },
      secondaryAction: { label: "重试", run: retry },
    });
    const fetchButton = screen.getByRole("button", { name: "拉取" });
    expect(fetchButton.getAttribute("aria-disabled")).toBe("true");
    expect(fetchButton.hasAttribute("disabled")).toBe(false);
    expect(document.getElementById(fetchButton.getAttribute("aria-describedby")!)?.textContent).toBe("远程连接已断开");
    await fireEvent.click(fetchButton);
    expect(blocked).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
