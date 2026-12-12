<script lang="ts" generics="T">
  import { tick, untrack, type Snippet } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";
  import { blockTops, blockWindow } from "../ui";

  /**
   * 共享虚拟列表（抽取自 BranchSwitcher 的窗口化做法）：
   * - 只挂载视口及上下余量内的行；行高先用估算值，挂载后按实测高度修正（动态高度），
   *   视口上方的行高度变化时同步补偿滚动位置，内容不跳。
   * - activeIndex（键盘当前项）变化时滚入视口，并且即使在窗口外也始终渲染，焦点不会随滚动丢失；
   *   focusIndex() 先滚到目标行再聚焦行内第一个可聚焦元素。
   * - hasMore 时滚动接近底部（或内容不足一屏）触发 loadMore；loading 期间不重复触发。
   * 根元素就是滚动容器，role / aria-label / 键盘事件等由调用方透传。
   */
  interface Props extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
    items: readonly T[];
    /** 行的稳定键：用于 each 键控与实测高度缓存。 */
    key: (item: T, index: number) => string | number;
    row: Snippet<[T, number]>;
    /** 行高估算（像素），可按行返回不同值；实测后以实测为准。 */
    estimateHeight?: number | ((item: T, index: number) => number);
    /** 视口上下额外渲染的像素。 */
    overscan?: number;
    /** 视口尚未测出（隐藏、测试环境）时按这个高度取窗口。 */
    viewportFallback?: number;
    activeIndex?: number | null;
    hasMore?: boolean;
    loading?: boolean;
    loadMore?: () => void;
    /** 距底部多少像素以内触发 loadMore。 */
    loadMoreThreshold?: number;
    /** 没有任何行且不在加载时显示。 */
    empty?: Snippet;
    /** 列表末尾（随内容滚动），常用于「加载中…」「已加载 N / 共 M」。 */
    footer?: Snippet;
    class?: string;
  }

  let {
    items,
    key,
    row,
    estimateHeight = 28,
    overscan = 240,
    viewportFallback = 480,
    activeIndex = null,
    hasMore = false,
    loading = false,
    loadMore,
    loadMoreThreshold = 240,
    empty,
    footer,
    class: extra = "",
    ...rest
  }: Props = $props();

  let host = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewport = $state(0);
  /** 实测高度缓存（按行键）；measureVersion 让 tops 在实测更新后重算，避免把 Map 本身变成深响应。 */
  const measured = new Map<string | number, number>();
  let measureVersion = $state(0);

  let keys = $derived(items.map((item, index) => key(item, index)));
  let indexOf = $derived(new Map(keys.map((value, index) => [value, index])));
  let tops = $derived.by(() => {
    measureVersion;
    const heights = items.map((item, index) => {
      const known = measured.get(keys[index]);
      if (known !== undefined) return known;
      return typeof estimateHeight === "function" ? estimateHeight(item, index) : estimateHeight;
    });
    return blockTops(heights, 0);
  });
  let total = $derived(tops[tops.length - 1] ?? 0);
  let effectiveViewport = $derived(viewport > 0 ? viewport : viewportFallback);
  let span = $derived(blockWindow(tops, scrollTop, effectiveViewport, overscan, Math.max(1, Math.ceil(viewportFallback / 16))));
  let shown = $derived.by(() => {
    const indexes: number[] = [];
    for (let at = span.start; at < span.end; at += 1) indexes.push(at);
    if (activeIndex !== null && activeIndex >= 0 && activeIndex < items.length && (activeIndex < span.start || activeIndex >= span.end)) {
      indexes.push(activeIndex);
    }
    return indexes;
  });

  function readViewport() {
    if (!host) return;
    scrollTop = host.scrollTop;
    viewport = host.clientHeight;
  }

  /** 用户滚动后允许再次请求下一页：上次请求失败时，滚到底部即可重试。 */
  let requestedAt = -1;
  function onScroll() {
    readViewport();
    requestedAt = -1;
  }

  $effect(() => {
    const node = host;
    if (!node) return;
    readViewport();
    node.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(readViewport);
    observer?.observe(node);
    return () => {
      node.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  });

  /** 一个观察器量所有已挂载的行；批量写入后只重算一次 tops。 */
  const rowObserver =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((entries) => {
          let changed = false;
          for (const entry of entries) changed = record(entry.target as HTMLElement) || changed;
          if (changed) measureVersion += 1;
        });

  /** 记录一行的实测高度，并在它位于当前首行之上时补偿滚动位置；返回是否有变化。 */
  function record(element: HTMLElement): boolean {
    const raw = element.dataset.virtualKey;
    if (raw === undefined) return false;
    const index = Number(element.dataset.virtualIndex);
    const rowKey = keys[index];
    if (rowKey === undefined || String(rowKey) !== raw) return false;
    const height = element.offsetHeight;
    if (!(height > 0)) return false;
    const previous = measured.get(rowKey);
    const estimate = typeof estimateHeight === "function" ? estimateHeight(items[index], index) : estimateHeight;
    const before = previous ?? estimate;
    if (previous === height) return false;
    measured.set(rowKey, height);
    if (host && index < span.start && before !== height) {
      host.scrollTop += height - before;
      scrollTop = host.scrollTop;
    }
    return true;
  }

  function measure(element: HTMLElement) {
    if (record(element)) measureVersion += 1;
    rowObserver?.observe(element);
    return {
      destroy() {
        rowObserver?.unobserve(element);
      },
    };
  }

  $effect(() => () => rowObserver?.disconnect());

  /** 行被移除后丢弃其实测高度，缓存不随翻页无限增长。 */
  $effect(() => {
    const live = new Set(keys);
    untrack(() => {
      for (const cached of measured.keys()) if (!live.has(cached)) measured.delete(cached);
    });
  });

  /** 把第 index 行滚入视口；align=auto 时已完全可见则不动。返回值在 DOM 更新后兑现。 */
  export async function scrollToIndex(index: number, align: "auto" | "start" | "center" | "end" = "auto"): Promise<void> {
    if (!host || index < 0 || index >= items.length) return;
    const top = tops[index];
    const bottom = tops[index + 1];
    const height = host.clientHeight > 0 ? host.clientHeight : viewportFallback;
    let next = host.scrollTop;
    if (align === "start") next = top;
    else if (align === "end") next = bottom - height;
    else if (align === "center") next = top - (height - (bottom - top)) / 2;
    else if (top < host.scrollTop) next = top;
    else if (bottom > host.scrollTop + height) next = bottom - height;
    next = Math.max(0, Math.min(next, Math.max(0, total - height)));
    if (next !== host.scrollTop) host.scrollTop = next;
    scrollTop = next;
    await tick();
  }

  const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-2"])';

  /** 滚到第 index 行并聚焦行内第一个可聚焦元素；找不到时返回 false。 */
  export async function focusIndex(index: number, align: "auto" | "start" | "center" | "end" = "auto"): Promise<boolean> {
    await scrollToIndex(index, align);
    const wrapper = host?.querySelector<HTMLElement>(`[data-virtual-index="${index}"]`);
    const target = wrapper?.querySelector<HTMLElement>(FOCUSABLE);
    if (!target) return false;
    target.focus({ preventScroll: true });
    return true;
  }

  /** 键盘当前项变化时滚入视口；只跟随 activeIndex 本身，不因滚动或测量反复拉回。 */
  $effect(() => {
    const index = activeIndex;
    if (index === null || index < 0) return;
    untrack(() => void scrollToIndex(index));
  });

  $effect(() => {
    if (!hasMore || loading || !loadMore) return;
    const remaining = total - (scrollTop + effectiveViewport);
    if (remaining > loadMoreThreshold) return;
    if (requestedAt === items.length) return;
    requestedAt = items.length;
    untrack(() => loadMore());
  });
</script>

<div bind:this={host} class="virtual-list {extra}" data-virtual-list {...rest}>
  {#if items.length === 0 && !loading && empty}
    {@render empty()}
  {:else}
    <div class="virtual-list-spacer" role="none" style:height="{total}px">
      {#each shown as index (keys[index])}
        <div
          class="virtual-list-row"
          role="none"
          data-virtual-index={index}
          data-virtual-key={String(keys[index])}
          style:top="{tops[index]}px"
          use:measure
        >
          {@render row(items[index], index)}
        </div>
      {/each}
    </div>
  {/if}
  {#if footer}
    {@render footer()}
  {/if}
</div>

<style>
  .virtual-list {
    position: relative;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
  }
  .virtual-list-spacer {
    position: relative;
    width: 100%;
  }
  .virtual-list-row {
    position: absolute;
    left: 0;
    right: 0;
  }
</style>
