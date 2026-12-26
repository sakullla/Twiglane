<script lang="ts">
  import { untrack } from "svelte";
  import { api } from "../api";
  import { previewReads } from "../preview-reads";
  import { normalizeError } from "../errors";
  import type { FilePreview, PreviewSources } from "../types";
  import { binarySizeText, formatBytes, sizeDelta } from "../ui";
  import { visibleRange } from "../layout";
  import Icon from "./Icon.svelte";

  type Side = "old" | "new";
  type Mode = Side | "compare" | "swipe" | "onion";
  type Pane = {
    result: FilePreview | null;
    error: string | null;
    errorCode: string | null;
    loading: boolean;
    /** 同一版本的后台重读：旧图片留在原处，只在不改布局的位置提示正在刷新。 */
    refreshing: boolean;
    downloading: boolean;
    version: number;
    /** 这一侧内容身份（仓库 + 版本 + 路径）：身份不变的重读才保留已显示的图片。 */
    identity: string;
    /** 已生效的重试序号：重试即便落在同一个代次也要真的重读一次。 */
    retry: number;
    /** 最近一次读到的字节体积：客户端解码失败时仍可保留用于降级摘要。 */
    lastSize: number | null;
    width: number | null;
    height: number | null;
    query: string;
    scroll: number;
    viewport: number;
    listHost?: HTMLDivElement;
  };

  /** 严守静态图片隔离：仅允许已知图片 MIME 的 base64 data URL，绝不加载脚本或外部资源。 */
  const SAFE_IMAGE_DATA_URL = /^data:image\/(png|jpeg|gif|webp|bmp|x-icon|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i;
  const IMAGE_PATH_PATTERN = /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i;
  const REMOTE_UNSUPPORTED_CODES = new Set([
    "remote_unsupported",
    "unsupported_operation",
    "unsupported_capability",
  ]);

  function safeImageDataUrl(url: string | null | undefined): string | null {
    if (!url) return null;
    return SAFE_IMAGE_DATA_URL.test(url.trim()) ? url : null;
  }

  function isImagePath(path: string | null | undefined): boolean {
    return Boolean(path && IMAGE_PATH_PATTERN.test(path.trim()));
  }

  function isRemoteUnsupported(pane: Pane): boolean {
    return Boolean(pane.errorCode && REMOTE_UNSUPPORTED_CODES.has(pane.errorCode));
  }

  let { sources, generation, disabled, diffMode = false, oldSize = null, newSize = null, onGeneration }: {
    sources: PreviewSources;
    generation: number;
    disabled: boolean;
    diffMode?: boolean;
    oldSize?: number | null;
    newSize?: number | null;
    onGeneration?: (generation: number) => void;
  } = $props();
  const emptyPane = (version: number): Pane => ({
    result: null, error: null, errorCode: null, loading: false, refreshing: false, downloading: false, version,
    identity: "", retry: 0, lastSize: null, width: null, height: null, query: "", scroll: 0, viewport: 0,
  });
  let mode = $state<Mode>("new");
  let panes = $state<Record<Side, Pane>>({ old: emptyPane(0), new: emptyPane(0) });
  let retries = $state<Record<Side, number>>({ old: 0, new: 0 });
  let zoom = $state(false);
  let swipePos = $state(50);
  let onionOpacity = $state(50);
  let draggingSwipe = $state(false);
  let swipeFrame = $state<HTMLDivElement | null>(null);
  let serials: Record<Side, number> = { old: 0, new: 0 };
  let previousKey = "";

  /** 一侧的内容身份：仓库 + 版本 + 路径三样都不同才是「换了内容」。 */
  function sideIdentity(side: Side): string {
    const source = sources[side];
    return source ? `${sources.repository}\u0000${source.revision}\u0000${source.path}` : "";
  }
  let visibleSides = $derived<Side[]>(
    mode === "compare" || mode === "swipe" || mode === "onion" ? ["old", "new"] : [mode],
  );
  let comparing = $derived(mode === "compare" && !!sources.old && !!sources.new);
  let oldImageUrl = $derived(
    panes.old.result?.kind === "image" ? safeImageDataUrl(panes.old.result.dataUrl) : null,
  );
  let newImageUrl = $derived(
    panes.new.result?.kind === "image" ? safeImageDataUrl(panes.new.result.dataUrl) : null,
  );
  let oldImageReady = $derived(Boolean(oldImageUrl && !panes.old.error));
  let newImageReady = $derived(Boolean(newImageUrl && !panes.new.error));
  let oldMissing = $derived(!sources.old || panes.old.result?.kind === "missing");
  let newMissing = $derived(!sources.new || panes.new.result?.kind === "missing");
  /** 仅当至少一侧为图片时才渲染卷帘与洋葱皮模式按钮，避免在 PDF/压缩包等非图片二进制文件中展示灰显的图像对比模式。 */
  let hasImageSide = $derived(
    panes.old.result?.kind === "image" || panes.new.result?.kind === "image",
  );
  let canImageOverlay = $derived(Boolean(sources.old && sources.new && oldImageReady && newImageReady));
  let overlayDisabledReason = $derived.by(() => {
    if (canImageOverlay) return "";
    if (oldMissing && newMissing) return "两侧均无图片，无法叠加对比";
    if (oldMissing || newMissing) return "仅单侧存在图片，无法叠加对比";
    if (panes.old.loading || panes.new.loading) return "两侧图片加载完成后可用";
    if (isRemoteUnsupported(panes.old) || isRemoteUnsupported(panes.new)) {
      return "远端组件暂不支持图片预览，需升级远端组件后可用";
    }
    if (panes.old.error || panes.new.error) return "单侧加载或解码失败，无法叠加对比";
    for (const side of ["old", "new"] as const) {
      const result = panes[side].result;
      if (!result) continue;
      if (result.kind === "error") {
        const detail = result.message.trim().replace(/[。.]$/, "");
        return detail ? `${detail}，无法叠加对比` : "单侧图片损坏或格式不受支持，无法叠加对比";
      }
      if (result.kind === "lfs") {
        if (result.canDownload) return "LFS 内容尚未下载，无法叠加对比";
        const detail = result.message.trim().replace(/[。.]$/, "");
        return detail ? `${detail}，无法叠加对比` : "LFS 内容暂不可用，无法叠加对比";
      }
      if (result.kind === "unsupported" && result.message.includes("上限")) {
        const detail = result.message.trim().replace(/[。.]$/, "");
        return `${detail}，无法叠加对比`;
      }
    }
    return "仅两侧均为图片时可用";
  });
  let dimensionsDiffer = $derived(
    panes.old.width != null &&
      panes.old.height != null &&
      panes.new.width != null &&
      panes.new.height != null &&
      (panes.old.width !== panes.new.width || panes.old.height !== panes.new.height),
  );
  let overlayMode = $derived(mode === "swipe" || mode === "onion");
  /**
   * 单当前文件语境：非差异语境下只有工作区版本（文件视图的资源页就是这种）。
   * 这时版本选择与「没有改动前版本」都没有意义，隐藏它们，标签改成「当前文件」；
   * 差异语境（diffMode）中 sources.old === null 表示新增文件，仍保留「改动后」「新增」状态标记与单侧提示。
   */
  let single = $derived(!diffMode && !sources.old && !!sources.new);
  function paneSize(side: Side): number | null {
    return panes[side].result?.size ?? panes[side].lastSize ?? (side === "old" ? oldSize : newSize) ?? null;
  }
  let oldBytes = $derived(paneSize("old"));
  let newBytes = $derived(paneSize("new"));
  let sizeSummary = $derived(!single ? binarySizeText(oldBytes, newBytes) : null);
  let sizeDeltaText = $derived(
    !single && oldBytes != null && newBytes != null ? sizeDelta(oldBytes, newBytes) : null,
  );
  let sizeDeltaTone = $derived<"grow" | "shrink" | "same">(
    oldBytes == null || newBytes == null || newBytes === oldBytes
      ? "same"
      : newBytes > oldBytes
        ? "grow"
        : "shrink",
  );
  /** 视图（标题、列表与图片替代文本）用的版本名称。 */
  function sideLabel(side: Side): string {
    return single ? "当前文件" : side === "old" ? "改动前" : "改动后";
  }

  /**
   * 读取一侧：身份变了才清空已显示内容；同一身份的后台重读保留上一份结果，
   * 新数据到达后原地替换，因此刷新、窗口缩放和视图切换都不会先塌陷再排回来。
   */
  function loadSide(side: Side, source: PreviewSources[Side], current: number, retry: number) {
    const token = ++serials[side];
    const controller = new AbortController();
    const pane = panes[side];
    const identity = sideIdentity(side);
    // 这里的读只用来判断「要不要重读」：不能被当成 effect 依赖，
    // 否则图片解码失败这类与本侧内容无关的状态变化都会反过来再发一次请求。
    const before = untrack(() => ({ result: pane.result, identity: pane.identity, retry: pane.retry }));
    // 已经有这个代次的结果、也没有新的重试：不再发一次多余的请求。
    // 采纳新代次后宿主会把 generation 提上来，这一步避免「读 → 提版本 → 再读」的往复。
    if (source && before.result && before.identity === identity && before.result.generation === current && before.retry === retry) {
      return () => { serials[side]++; controller.abort(); };
    }
    const keeping = before.result !== null && before.identity === identity;
    pane.retry = retry;
    if (keeping) {
      // 旧图片继续显示：只标记正在刷新，尺寸、滚动与缩放都不动。
      pane.refreshing = true;
      pane.loading = false;
      pane.error = null;
      pane.errorCode = null;
      pane.downloading = false;
      pane.identity = identity;
      pane.version = current;
    } else {
      pane.result = null;
      pane.error = null;
      pane.errorCode = null;
      pane.loading = !!source;
      pane.refreshing = false;
      pane.downloading = false;
      pane.version = current;
      pane.identity = identity;
      pane.lastSize = null;
      pane.width = null;
      pane.height = null;
      pane.query = "";
      pane.scroll = 0;
    }
    if (!source) {
      pane.refreshing = false;
      return () => { serials[side]++; controller.abort(); };
    }
    void previewReads.run(async () => {
      // 读取一被作废（切换版本或卸载）就让 task 立刻落地，把 previewReads 的槽位让给新选择，
      // 而不是等已经没人要的后端响应返回；否则两个在途读取会把新读取一直挡在队列里。
      // 取消信号只在 task 真正开始后创建：排队期间被 abort 时 task 不执行，也就不会留下无人接管的 rejection。
      if (controller.signal.aborted) throw { code: "cancelled", message: "预览已切换。" };
      let detach = () => {};
      const abandoned = new Promise<never>((_, reject) => {
        const cancel = () => reject({ code: "cancelled", message: "预览已切换。" });
        controller.signal.addEventListener("abort", cancel, { once: true });
        detach = () => controller.signal.removeEventListener("abort", cancel);
      });
      try {
        const read = (async () => {
          try {
            return await api.filePreview(sources.repository, source, current);
          } catch (failure) {
            const normalized = normalizeError(failure);
            if (normalized.code !== "stale" || normalized.generation === undefined || controller.signal.aborted) throw failure;
            return api.filePreview(sources.repository, source, normalized.generation);
          }
        })();
        return await Promise.race([read, abandoned]);
      } finally {
        detach();
      }
    }, controller.signal).then((value) => {
      if (serials[side] !== token) return;
      if (value.size != null) pane.lastSize = value.size;
      if (value.kind === "image" && !safeImageDataUrl(value.dataUrl)) {
        pane.result = {
          ...value,
          kind: "error",
          dataUrl: null,
          message: "图片数据来源不受信任或格式无效，已拦截渲染。",
        };
      } else {
        pane.result = value;
      }
      pane.version = value.generation;
      if (value.generation !== current) onGeneration?.(value.generation);
      // Deleted or added files open on their valid side automatically.
      if (value.kind === "missing" && side === "new" && sources.old && panes.old.result?.kind !== "missing") {
        mode = "old";
      } else if (value.kind === "missing" && side === "old" && sources.new && panes.new.result?.kind !== "missing") {
        mode = "new";
      }
    }).catch((failure) => {
      if (serials[side] !== token) return;
      const normalized = normalizeError(failure);
      pane.errorCode = normalized.code;
      // 后台重读失败时保留上一份可读内容，并明确它已经不是刚验证过的结果。
      pane.error = keeping ? `刷新没有完成：${normalized.message} 仍在显示上一次读取的内容。` : normalized.message;
    }).finally(() => {
      if (serials[side] !== token) return;
      pane.loading = false;
      pane.refreshing = false;
    });
    return () => { serials[side]++; controller.abort(); };
  }

  // retries 只用于让“重试”按钮重新发起读取，值本身不参与请求参数。
  // 直接把 loadSide 的 cleanup 交还给 effect：依赖变化重跑和组件卸载都会执行 serial++/abort，
  // 否则被取代或已卸载的读取会一直占着 previewReads 的两个槽位。
  $effect(() => {
    const retry = retries.old;
    return loadSide("old", sources.old, generation, retry);
  });
  $effect(() => {
    const retry = retries.new;
    return loadSide("new", sources.new, generation, retry);
  });
  // 只有「换了一份内容」才重置缩放与比较方式；后台刷新与代次变化保持用户当前的选择，
  // 否则并排/统一视图、原始大小会在刷新时被悄悄改回去，看起来像尺寸在跳动。
  $effect(() => {
    const key = JSON.stringify([sources.repository, sources.old, sources.new]);
    if (key !== previousKey) {
      previousKey = key;
      zoom = false;
      swipePos = 50;
      onionOpacity = 50;
      mode = sources.old && sources.new ? "compare" : sources.old ? "old" : "new";
      // 单当前文件只有一侧，不给版本切换留下可点的入口。
    }
  });
  // 单侧缺失、加载/解码失败或切换为非图片时自动退出卷帘/洋葱皮，避免渲染破损画布。
  $effect(() => {
    if ((mode === "swipe" || mode === "onion") && !canImageOverlay) {
      if (!oldMissing && newMissing) {
        mode = "old";
      } else if (oldMissing && !newMissing) {
        mode = "new";
      } else {
        mode = sources.old && sources.new ? "compare" : sources.old ? "old" : "new";
      }
    }
  });
  // 拖拽卷帘时绑定全局移动与松手事件，确保光标移出画布也能平滑跟手并在卸载时清理。
  $effect(() => {
    if (!draggingSwipe) return;
    const onMove = (event: MouseEvent) => updateSwipeFromClientX(event.clientX);
    const onStop = () => { draggingSwipe = false; };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("pointerup", onStop);
    window.addEventListener("mouseup", onStop);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("pointerup", onStop);
      window.removeEventListener("mouseup", onStop);
    };
  });

  async function download(side: Side) {
    const source = sources[side];
    const pane = panes[side];
    if (!source || pane.downloading || disabled || !pane.result?.canDownload) return;
    const token = serials[side];
    pane.downloading = true;
    pane.error = null;
    pane.errorCode = null;
    try {
      const value = await api.filePreview(sources.repository, source, pane.version, true);
      if (token !== serials[side]) return;
      pane.version = value.generation;
      if (value.size != null) pane.lastSize = value.size;
      if (value.kind === "image" && !safeImageDataUrl(value.dataUrl)) {
        pane.result = {
          ...value,
          kind: "error",
          dataUrl: null,
          message: "图片数据来源不受信任或格式无效，已拦截渲染。",
        };
      } else {
        pane.result = value;
      }
      pane.width = null;
      pane.height = null;
      onGeneration?.(value.generation);
    } catch (failure) {
      if (token !== serials[side]) return;
      const normalized = normalizeError(failure);
      pane.errorCode = normalized.code;
      pane.error = normalized.message;
      if (normalized.generation !== undefined) {
        pane.version = normalized.generation;
        onGeneration?.(normalized.generation);
      }
    } finally {
      if (token === serials[side]) pane.downloading = false;
    }
  }

  function entries(pane: Pane) {
    return (pane.result?.entries ?? []).filter((entry) => entry.name.toLowerCase().includes(pane.query.trim().toLowerCase()));
  }

  function imageLoaded(side: Side, event: Event) {
    const image = event.currentTarget as HTMLImageElement;
    panes[side].width = image.naturalWidth;
    panes[side].height = image.naturalHeight;
  }

  function imageError(side: Side) {
    // 解码失败就不再保留这张图：保留已知体积用于降级摘要，避免留下永远画不出来的空框。
    if (panes[side].result?.size != null) {
      panes[side].lastSize = panes[side].result.size;
    }
    panes[side].errorCode = "decode_error";
    panes[side].error = "图片损坏或当前系统不支持此图片格式。";
    panes[side].result = null;
    panes[side].width = null;
    panes[side].height = null;
  }

  function clampPercent(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value)));
  }

  function updateSwipeFromClientX(clientX: number) {
    if (!swipeFrame) return;
    const rect = swipeFrame.getBoundingClientRect();
    if (rect.width <= 0) return;
    swipePos = clampPercent(((clientX - rect.left) / rect.width) * 100);
  }

  function startSwipeDrag(event: MouseEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    draggingSwipe = true;
    updateSwipeFromClientX(event.clientX);
  }

  function swipeKeydown(event: KeyboardEvent) {
    const step = event.shiftKey ? 10 : 2;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      swipePos = clampPercent(swipePos - step);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      swipePos = clampPercent(swipePos + step);
    } else if (event.key === "Home") {
      swipePos = 0;
    } else if (event.key === "End") {
      swipePos = 100;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function onionKeydown(event: KeyboardEvent) {
    const step = event.shiftKey ? 10 : 5;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      onionOpacity = clampPercent(onionOpacity - step);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      onionOpacity = clampPercent(onionOpacity + step);
    } else if (event.key === "Home") {
      onionOpacity = 0;
    } else if (event.key === "End") {
      onionOpacity = 100;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function keyboard(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || (event.target as HTMLElement)?.matches("input, textarea, select")) return;
    const next: Record<string, Mode | undefined> = {
      "1": sources.old ? "old" : undefined,
      "2": sources.new ? "new" : undefined,
      "3": sources.old && sources.new ? "compare" : undefined,
      "4": canImageOverlay ? "swipe" : undefined,
      "5": canImageOverlay ? "onion" : undefined,
    };
    if (event.key in next) {
      const value = next[event.key];
      if (value) { mode = value; event.preventDefault(); }
    } else if (event.key === "0" && visibleSides.some((side) => panes[side].result?.kind === "image")) {
      zoom = !zoom;
      event.preventDefault();
    }
  }
</script>

<!-- 这里只监听 1/2/3/4/5/0 冒泡来切换比较方式与缩放，容器本身不是可交互控件。 -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<section class="binary-preview" aria-label="文件内容预览" tabindex="0" onkeydown={keyboard}>
  <div class="preview-toolbar">
    {#if !single}
      <div class="segmented" role="group" aria-label="预览版本">
        <button type="button" aria-pressed={mode === "old"} title={!sources.old ? "此版本不存在" : "仅预览改动前（1）"} disabled={!sources.old} onclick={() => (mode = "old")}>改动前</button>
        <button type="button" aria-pressed={mode === "new"} title={!sources.new ? "此版本不存在" : "仅预览改动后（2）"} disabled={!sources.new} onclick={() => (mode = "new")}>改动后</button>
        {#if sources.old && sources.new}
          <button type="button" aria-pressed={mode === "compare"} title="并排比较（3）" onclick={() => (mode = "compare")}>并排比较</button>
        {/if}
        {#if hasImageSide}
          <button type="button" aria-pressed={mode === "swipe"} title={canImageOverlay ? "卷帘滑块对比（4）" : overlayDisabledReason} disabled={!canImageOverlay} onclick={() => (mode = "swipe")}>卷帘</button>
          <button type="button" aria-pressed={mode === "onion"} title={canImageOverlay ? "洋葱皮透明度对比（5）" : overlayDisabledReason} disabled={!canImageOverlay} onclick={() => (mode = "onion")}>洋葱皮</button>
        {/if}
      </div>
    {:else}
      <span class="preview-current" title={sources.new?.path ?? ""}>当前文件</span>
    {/if}
    {#if !single && hasImageSide && (sizeSummary || dimensionsDiffer)}
      <div class="preview-diff-summary" data-image-diff-summary>
        {#if sizeSummary}
          <span class="summary-bytes" aria-label={sizeSummary.label}>{sizeSummary.text}</span>
        {/if}
        {#if sizeDeltaText}
          <span class={`summary-delta delta-${sizeDeltaTone}`}>{sizeDeltaText}</span>
        {/if}
        {#if dimensionsDiffer}
          <span class="summary-dim-badge" title={`改动前 ${panes.old.width} × ${panes.old.height} → 改动后 ${panes.new.width} × ${panes.new.height}`}>
            {panes.old.width}×{panes.old.height} → {panes.new.width}×{panes.new.height}
          </span>
        {/if}
      </div>
    {/if}
    <span class="spacer"></span>
    {#if visibleSides.some((side) => panes[side].result?.kind === "image")}
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        aria-pressed={zoom}
        data-zoom-mode={zoom ? "actual" : "fit"}
        title="切换适应窗口与 100% 原始尺寸（0）"
        onclick={() => (zoom = !zoom)}
      >{zoom ? "适应窗口" : "原始大小"}</button>
    {/if}
  </div>
  {#if (!sources.old || !sources.new) && !single}
    <!-- 单版本视图要说清另一侧为什么不在，不能只靠按钮上的 disabled title。 -->
    <p class="preview-note">
      {#if !sources.old && !sources.new}
        没有可预览的版本
      {:else if !sources.old}
        没有改动前版本，无法并排比较
      {:else}
        没有改动后版本，无法并排比较
      {/if}
    </p>
  {/if}
  {#if overlayMode && canImageOverlay}
    <div class="overlay-compare" data-mode={mode}>
      <div class="overlay-bar">
        <div class="overlay-meta">
          <span class="meta-num">改动前：{panes.old.width != null && panes.old.height != null ? `${panes.old.width} × ${panes.old.height}` : "—"}</span>
          <span class="meta-num">改动后：{panes.new.width != null && panes.new.height != null ? `${panes.new.width} × ${panes.new.height}` : "—"}</span>
          {#if sizeSummary}
            <span class="meta-num">{sizeSummary.text}</span>
          {/if}
          {#if sizeDeltaText}
            <span class={`summary-delta delta-${sizeDeltaTone}`}>{sizeDeltaText}</span>
          {/if}
          {#if dimensionsDiffer}
            <span class="overlay-size-diff" role="status">
              尺寸不同（改动前 {panes.old.width} × {panes.old.height} → 改动后 {panes.new.width} × {panes.new.height}，等比居中对齐，不拉伸）
            </span>
          {/if}
        </div>
        {#if mode === "swipe"}
          <div class="overlay-control">
            <span>分割位置</span>
            <strong class="overlay-value">{swipePos}%</strong>
            <button type="button" class="btn btn-ghost btn-xs" onclick={() => (swipePos = 50)}>居中</button>
          </div>
        {:else}
          <div class="overlay-control">
            <label class="overlay-range-label">
              <span>改动前</span>
              <input
                type="range"
                min="0"
                max="100"
                step="1"
                aria-label="洋葱皮透明度"
                aria-valuetext={`${onionOpacity}%`}
                bind:value={onionOpacity}
                onkeydown={onionKeydown}
              />
              <span>改动后</span>
            </label>
            <strong class="overlay-value">{onionOpacity}%</strong>
            <button type="button" class="btn btn-ghost btn-xs" title="重置透明度为 50%" onclick={() => (onionOpacity = 50)}>重置</button>
          </div>
        {/if}
      </div>
      {#if panes.old.refreshing || panes.new.refreshing}
        <p class="preview-message inline" role="status"><span class="spinner"></span> 正在刷新图片对比…</p>
      {/if}
      <div class="image-preview overlay-stage" class:original={zoom} data-checkerboard="true">
        {#if mode === "swipe"}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div class="overlay-frame swipe-frame" class:dragging={draggingSwipe} bind:this={swipeFrame} onmousedown={startSwipeDrag}>
            <img
              class="overlay-img overlay-base"
              src={newImageUrl ?? ""}
              alt={`改动后：${sources.new?.path ?? ""}`}
              draggable="false"
              decoding="async"
              referrerpolicy="no-referrer"
              onload={(event) => imageLoaded("new", event)}
              onerror={() => imageError("new")}
            />
            <div class="swipe-clip" style={`clip-path: inset(0 ${100 - swipePos}% 0 0)`}>
              <img
                class="overlay-img overlay-top"
                src={oldImageUrl ?? ""}
                alt={`改动前：${sources.old?.path ?? ""}`}
                draggable="false"
                decoding="async"
                referrerpolicy="no-referrer"
                onload={(event) => imageLoaded("old", event)}
                onerror={() => imageError("old")}
              />
            </div>
            <span class="overlay-tag left" aria-hidden="true">改动前</span>
            <span class="overlay-tag right" aria-hidden="true">改动后</span>
            <div
              class="swipe-handle"
              role="slider"
              tabindex="0"
              aria-label="卷帘对比分割位置"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={swipePos}
              aria-valuetext={`改动前 ${swipePos}%，改动后 ${100 - swipePos}%`}
              style={`left: ${swipePos}%`}
              onmousedown={startSwipeDrag}
              onkeydown={swipeKeydown}
            >
              <span class="swipe-grip" aria-hidden="true">⇆</span>
            </div>
          </div>
        {:else}
          <div class="overlay-frame onion-frame">
            <img
              class="overlay-img overlay-base"
              src={oldImageUrl ?? ""}
              alt={`改动前：${sources.old?.path ?? ""}`}
              draggable="false"
              decoding="async"
              referrerpolicy="no-referrer"
              onload={(event) => imageLoaded("old", event)}
              onerror={() => imageError("old")}
            />
            <img
              class="overlay-img overlay-top onion-top"
              src={newImageUrl ?? ""}
              alt={`改动后：${sources.new?.path ?? ""}`}
              style={`opacity: ${onionOpacity / 100}`}
              draggable="false"
              decoding="async"
              referrerpolicy="no-referrer"
              onload={(event) => imageLoaded("new", event)}
              onerror={() => imageError("new")}
            />
          </div>
        {/if}
      </div>
    </div>
  {:else}
  <div class="preview-panes" class:comparing>
    {#each visibleSides as side (side)}
      {@const pane = panes[side]}
      {@const source = sources[side]}
      {@const sideUrl = side === "old" ? oldImageUrl : newImageUrl}
      {@const sideBytes = paneSize(side)}
      {@const remoteUnsupported = isRemoteUnsupported(pane)}
      {@const filtered = entries(pane)}
      {@const range = visibleRange(filtered.length, pane.scroll, pane.viewport || 400, 30)}
      <section class="preview-pane" aria-label={`${sideLabel(side)}预览`}>
        {#if comparing}
          <header class="pane-heading"><strong>{sideLabel(side)}</strong><span title={source?.path}>{source?.path ?? "此版本不存在"}</span></header>
        {/if}
        {#if sideBytes != null || pane.result?.lfsOid || (pane.width != null && pane.height != null)}
          <div class="pane-meta">
            {#if sideBytes != null}<span class="meta-num">{formatBytes(sideBytes)}</span>{/if}
            {#if pane.width != null && pane.height != null}<span class="meta-num">{pane.width} × {pane.height}</span>{/if}
            {#if !single && side === "new" && oldMissing && pane.result?.kind === "image"}<span class="chip meta-status added">新增</span>{/if}
            {#if !single && side === "old" && newMissing && pane.result?.kind === "image"}<span class="chip meta-status deleted">已删除</span>{/if}
            {#if pane.result?.lfsOid}<span class="chip" title={pane.result.lfsOid}>Git LFS</span>{/if}
          </div>
        {/if}
        {#if pane.error && !remoteUnsupported}
          <p class="preview-message" role="alert">{pane.error} <button type="button" class="btn btn-sm" title={pane.downloading ? "正在下载" : "重新读取预览"} disabled={pane.downloading} onclick={() => retries[side]++}>重试</button></p>
        {/if}
        {#if pane.refreshing}
          <!-- 后台刷新：图片留在原位，状态挂在不占布局的位置，内容区尺寸不变。 -->
          <p class="preview-message inline" role="status"><span class="spinner"></span> 正在刷新这个版本…</p>
        {/if}
        {#if pane.result?.kind === "image" && sideUrl}
          <!-- 已解码图片一直挂在原处：刷新、缩放与视图切换只改尺寸，不卸载再重排。 -->
          <div class="image-preview" class:original={zoom} data-side={side} data-checkerboard="true">
            <img
              src={sideUrl}
              alt={sideLabel(side) + "：" + source?.path}
              decoding="async"
              referrerpolicy="no-referrer"
              onload={(event) => imageLoaded(side, event)}
              onerror={() => imageError(side)}
            />
          </div>
        {:else if pane.result?.kind === "archive"}
          <div class="preview-toolbar"><Icon name="folder" size={14} /><span>压缩包目录 · {pane.result.entries.length}{pane.result.truncated ? "+" : ""} 项</span><div class="field sm archive-search"><Icon name="search" size={13} /><input aria-label={"筛选" + sideLabel(side) + "压缩包文件"} placeholder="筛选文件路径" bind:value={pane.query} oninput={() => { pane.scroll = 0; if (pane.listHost) pane.listHost.scrollTop = 0; }} onkeydown={(event) => { if (event.key === "Escape" && pane.query) { event.preventDefault(); event.stopPropagation(); pane.query = ""; pane.scroll = 0; if (pane.listHost) pane.listHost.scrollTop = 0; } }} />{#if pane.query}<button type="button" class="field-clear" aria-label="清空压缩包筛选" onclick={() => { pane.query = ""; pane.scroll = 0; if (pane.listHost) pane.listHost.scrollTop = 0; }}><Icon name="x" size={12} /></button>{/if}</div></div>
          <div class="archive-list" role="list" aria-label={sideLabel(side) + "压缩包文件"} bind:this={pane.listHost} bind:clientHeight={pane.viewport} onscroll={(event) => (pane.scroll = event.currentTarget.scrollTop)}>
            <div style={"height:" + range.start * 30 + "px"} aria-hidden="true"></div>
            {#each filtered.slice(range.start, range.end) as entry, i (range.start + i + ":" + entry.name)}
              <div class="archive-entry" role="listitem" title={entry.name}><Icon name={entry.directory ? "folder" : "file"} size={14} /><span>{entry.name}</span><small>{entry.directory ? "目录" : formatBytes(entry.size)}</small></div>
            {/each}
            <div style={"height:" + (filtered.length - range.end) * 30 + "px"} aria-hidden="true"></div>
            {#if !filtered.length}<p class="preview-message">没有匹配的文件</p>{/if}
          </div>
          {#if pane.result.message}<p class="preview-message">{pane.result.message}</p>{/if}
        {:else if pane.loading || pane.refreshing}
          <!-- 首帧占位与图片区同形同高：读完换成图片时不改变内容区尺寸，不是空框闪一下再撑开。 -->
          <div class="image-preview placeholder" role="status">
            <span class="spinner" aria-hidden="true"></span>
            <p>{pane.refreshing ? "正在刷新这个版本…" : "正在读取预览"}</p>
          </div>
        {:else if remoteUnsupported}
          {@const imagePreview = isImagePath(source?.path ?? sources.new?.path ?? sources.old?.path)}
          <div class="preview-fallback" role="status" data-preview-fallback="remote-unsupported">
            <Icon name="alert-circle" size={24} />
            <strong>{imagePreview ? "远端组件暂不支持图片预览" : "远端组件暂不支持文件预览"}</strong>
            <p>{pane.error}</p>
            <p class="fallback-hint">
              {imagePreview
                ? "请升级 SSH 远端组件以启用图片可视化对比，当前以二进制体积摘要展示。"
                : "请升级 SSH 远端组件以启用文件预览，当前以二进制体积摘要展示。"}
            </p>
            {#if sizeSummary}
              <p class="fallback-size meta-num">{sizeSummary.text}{#if sizeDeltaText} · {sizeDeltaText}{/if}</p>
            {:else if sideBytes != null}
              <p class="fallback-size meta-num">{formatBytes(sideBytes)}</p>
            {/if}
            <button type="button" class="btn btn-secondary btn-sm" title={pane.downloading ? "正在下载" : "重新读取预览"} disabled={pane.downloading} onclick={() => retries[side]++}>重试</button>
          </div>
        {:else if !pane.error}
          <div class="preview-message preview-fallback" role="status" data-preview-fallback={pane.result?.kind ?? "missing"}>
            <Icon name={pane.result?.kind === "error" ? "alert-circle" : "file"} size={28} />
            <p>{pane.result?.message ?? "此版本中没有文件。"}</p>
            {#if (pane.result?.kind === "unsupported" || pane.result?.kind === "error" || (pane.result?.kind === "lfs" && !pane.result.canDownload)) && (sizeSummary || sideBytes != null)}
              <p class="fallback-size meta-num">
                {#if sizeSummary}
                  {sizeSummary.text}{#if sizeDeltaText} · {sizeDeltaText}{/if}
                {:else if sideBytes != null}
                  {formatBytes(sideBytes)}
                {/if}
              </p>
            {/if}
            {#if pane.result?.canDownload}<button type="button" class="btn btn-primary" title={disabled || pane.downloading ? "正在读取或写入，请稍后" : "下载当前文件到本地 LFS 缓存"} disabled={disabled || pane.downloading} onclick={() => void download(side)}>{pane.downloading ? "正在下载 LFS 内容…" : "下载 LFS 内容并预览"}</button>{/if}
          </div>
        {/if}
      </section>
    {/each}
  </div>
  {/if}
</section>

<style>
  .binary-preview { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; outline-offset: -2px; }
  .preview-panes { display: grid; grid-template-columns: minmax(0, 1fr); flex: 1; min-height: 0; }
  .preview-panes.comparing { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .preview-pane { position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
  .preview-pane + .preview-pane { border-left: 1px solid var(--border); }
  .preview-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-8); padding: var(--space-8) var(--space-12); flex-shrink: 0; font-size: var(--text-sm); border-bottom: 1px solid var(--border); background: var(--surface); }
  .preview-diff-summary { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-6); font-size: var(--text-xs); color: var(--fg-muted); }
  .summary-bytes, .meta-num { font-family: var(--mono); font-variant-numeric: tabular-nums; }
  .summary-delta { display: inline-flex; align-items: center; padding: var(--space-2) var(--space-6); border-radius: var(--radius-xs); font-size: var(--text-xs); font-weight: var(--weight-medium); font-variant-numeric: tabular-nums; }
  .summary-delta.delta-grow { background: var(--warning-soft); color: var(--warning-text); }
  .summary-delta.delta-shrink { background: var(--success-soft); color: var(--success-text); }
  .summary-delta.delta-same { background: var(--surface-3); color: var(--fg-muted); }
  .summary-dim-badge { display: inline-flex; align-items: center; padding: var(--space-2) var(--space-6); border-radius: var(--radius-xs); background: var(--surface-3); color: var(--fg-muted); font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: var(--text-xs); }
  .preview-note { margin: 0; padding: var(--space-8) var(--space-12); flex-shrink: 0; color: var(--fg-muted); font-size: var(--text-sm); border-bottom: 1px solid var(--border); }
  .pane-heading { display: flex; align-items: center; gap: var(--space-8); min-width: 0; padding: var(--space-8) var(--space-12); border-bottom: 1px solid var(--border); font-size: var(--text-sm); background: var(--surface-2); }
  .pane-heading span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg-muted); }
  .pane-meta { display: flex; align-items: center; gap: var(--space-10); padding: var(--space-6) var(--space-12); border-bottom: 1px solid var(--border); color: var(--fg-muted); font-size: var(--text-xs); }
  .meta-status.added { background: var(--success-soft); color: var(--success-text); }
  .meta-status.deleted { background: var(--danger-soft); color: var(--danger-text); }
  .archive-search { min-width: 100px; max-width: 220px; margin-left: auto; flex: 1; }
  .preview-message { padding: var(--space-24); text-align: center; color: var(--fg-muted); }
  .preview-fallback { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--space-8); flex: 1; padding: var(--space-24); text-align: center; color: var(--fg-muted); }
  .preview-fallback strong { color: var(--fg); font-size: var(--text-base); font-weight: var(--weight-semibold); }
  .preview-fallback p { margin: 0; max-width: 44ch; font-size: var(--text-sm); }
  .fallback-hint { color: var(--fg-subtle); font-size: var(--text-xs); }
  .fallback-size { display: inline-flex; align-items: center; padding: var(--space-2) var(--space-8); border-radius: var(--radius-xs); background: var(--surface-3); color: var(--fg); font-size: var(--text-xs); }
  /* 读取/刷新状态浮在内容之上：出现与消失都不改变内容区尺寸。 */
  .preview-message.inline { position: absolute; top: var(--space-8); right: var(--space-10); z-index: var(--z-local); display: flex; align-items: center; gap: var(--space-6); margin: 0; padding: 3px var(--space-10); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); font-size: var(--text-xs); }
  .image-preview { flex: 1; min-height: 120px; overflow: auto; padding: var(--space-20); text-align: center; background: repeating-conic-gradient(var(--checker-a, var(--surface-3)) 0% 25%, var(--checker-b, var(--surface)) 0% 50%) 0 / 16px 16px; }
  .image-preview.placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--space-10); background: var(--surface-2); font-size: var(--text-xs); color: var(--fg-muted); }
  .image-preview.placeholder p { margin: 0; }
  .image-preview img { max-width: 100%; max-height: 60vh; object-fit: contain; }
  .image-preview > img { border: 1px solid var(--border); border-radius: var(--radius-xs); box-shadow: var(--shadow-sm); }
  .image-preview.original img { max-width: none; max-height: none; }
  .overlay-compare { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
  .overlay-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-8) var(--space-12); padding: var(--space-6) var(--space-12); border-bottom: 1px solid var(--border); background: var(--surface-2); font-size: var(--text-xs); color: var(--fg-muted); flex-shrink: 0; }
  .overlay-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-8); }
  .overlay-size-diff { display: inline-flex; align-items: center; padding: var(--space-2) var(--space-8); border-radius: var(--radius-pill); background: var(--warning-soft); color: var(--warning-text); font-weight: var(--weight-medium); }
  .overlay-control { display: inline-flex; align-items: center; gap: var(--space-8); color: var(--fg-muted); }
  .overlay-range-label { display: inline-flex; align-items: center; gap: var(--space-8); }
  .overlay-control input[type="range"] { width: 140px; accent-color: var(--accent); cursor: pointer; }
  .overlay-control input[type="range"]:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; border-radius: var(--radius-xs); }
  .overlay-value { min-width: 34px; text-align: right; font-family: var(--mono); font-variant-numeric: tabular-nums; color: var(--fg); font-weight: var(--weight-medium); }
  .overlay-stage { display: flex; }
  .overlay-frame { position: relative; display: inline-grid; place-items: center; margin: auto; max-width: 100%; user-select: none; border: 1px solid var(--border); border-radius: var(--radius-xs); box-shadow: var(--shadow-sm); }
  .image-preview.original .overlay-frame { max-width: none; }
  .overlay-frame.swipe-frame { cursor: ew-resize; }
  .overlay-frame.dragging { cursor: grabbing; }
  .overlay-img { grid-area: 1 / 1; display: block; object-fit: contain; }
  .swipe-clip { grid-area: 1 / 1; display: grid; place-items: center; width: 100%; height: 100%; overflow: hidden; pointer-events: none; }
  .onion-top { pointer-events: none; }
  .overlay-tag { position: absolute; top: var(--space-8); z-index: var(--z-local); padding: var(--space-2) var(--space-8); border-radius: var(--radius-sm); background: var(--surface-glass); border: 1px solid var(--border); color: var(--fg); font-size: var(--text-xs); pointer-events: none; }
  .overlay-tag.left { left: var(--space-8); }
  .overlay-tag.right { right: var(--space-8); }
  .swipe-handle { position: absolute; top: 0; bottom: 0; z-index: var(--z-overlay); width: 2px; transform: translateX(-50%); background: var(--accent); cursor: ew-resize; outline: none; }
  .swipe-handle:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; box-shadow: var(--focus-ring); }
  .swipe-grip { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); display: inline-flex; align-items: center; justify-content: center; width: var(--control-h-26); height: var(--control-h-26); border-radius: var(--radius-pill); background: var(--accent); color: var(--accent-fg); box-shadow: var(--shadow-sm); font-size: var(--text-xs); font-weight: var(--weight-semibold); }
  .archive-list { flex: 1; min-height: 120px; overflow: auto; }
  .archive-entry { display: flex; gap: var(--space-8); align-items: center; height: var(--control-h-30); padding: 0 var(--space-12); font-size: var(--text-sm); }
  .archive-entry span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .archive-entry small { flex-shrink: 0; color: var(--fg-muted); font-variant-numeric: tabular-nums; }
  @media (max-width: 700px) { .preview-panes.comparing { grid-template-columns: minmax(0, 1fr); overflow: auto; } .preview-pane { min-height: 280px; } .preview-pane + .preview-pane { border-left: 0; border-top: 1px solid var(--border); } }
</style>