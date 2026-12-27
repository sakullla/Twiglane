<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { api } from "../api";
  import { codePrefs, setDiffLayout, toggleDiffWrap } from "../code-prefs.svelte";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "../diff-prefs.svelte";
  import { FULL_FILE_CONTEXT, type DiffTools, type HunkNavReport } from "../diff";
  import { normalizeError } from "../errors";
  import { commitFileLabel, commitLineStat } from "../history";
  import type { CommitDetail, DiffAlgorithm, DiffContextLines, DiffHunk, DiffResponse, FileSelection, OpenedRepository, PreviewSources } from "../types";
  import { blockTops, blockWindow, splitPath, statusMark } from "../ui";
  import { diffDisplayEntries, joinMenuGroups } from "../menu-helpers";
  import ContextMenu, { type ContextMenuRequest } from "./ContextMenu.svelte";
  import DiffView from "./DiffView.svelte";
  import Icon from "./Icon.svelte";
  import LineCounts from "./LineCounts.svelte";

  interface Props {
    opened: OpenedRepository;
    active?: boolean;
    detail: CommitDetail;
    parent: string | null;
    /** 从左侧文件列表点选的文件：展开并滚动到它。 */
    focusPath?: string | null;
    /** 用户滚动到另一个文件：左侧列表跟过去，下一次切换从这里继续。 */
    onFocusPath?: (path: string) => void;
    disabled: boolean;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    onFailure: (error: unknown) => void;
    /** 不提供时不显示文件历史入口（例如在合并预览里）。 */
    onFileHistory?: (path: string) => void;
    /** 逐行追溯：新侧行追溯这个提交，删除行追溯所选父提交。 */
    onBlame?: (path: string, revision: string | null, line: number | null, label: string) => void;
    /** 每个文件块是否展开为完整文件；不传 onFullFile 时不显示切换。 */
    fullFile?: boolean;
    onFullFile?: (next: boolean) => void;
    /** 上报布局与换行，命令面板据此执行。 */
    onHunkNav?: (nav: HunkNavReport | null) => void;
    /** 从块标题进入只读文档阅读；不传时不显示入口。 */
    onReadDocument?: (sources: PreviewSources, side: "old" | "new", trigger: HTMLElement | null) => void;
    /** 复制差异/补丁文本：交给宿主走统一的剪贴板写入与提示反馈。 */
    onCopyText?: (text: string, what: string) => void | Promise<void>;
    /** R2：设置内配置的 Diff 算法（默认 myers）。 */
    diffAlgorithm?: DiffAlgorithm;
    /** R2：可选上下文行数覆盖；不传时跟随 diffPrefs.contextLines。 */
    contextLines?: DiffContextLines;
    /** R2/R7：旧版 SSH 远端缺少 `diff_options` 特性时的降级原因；有值时回退默认 3 行与 myers。 */
    contextDisabledReason?: string | null;
  }

  let {
    opened,
    active = true,
    detail,
    parent,
    focusPath = null,
    onFocusPath,
    disabled,
    nextId,
    onGeneration,
    onFailure,
    onFileHistory,
    onBlame,
    fullFile = false,
    onFullFile,
    onHunkNav,
    onReadDocument,
    onCopyText,
    diffAlgorithm = "myers",
    contextLines,
    contextDisabledReason = null,
  }: Props = $props();
  let effectiveContextLines = $derived<number>(
    fullFile
      ? FULL_FILE_CONTEXT
      : contextDisabledReason
        ? DEFAULT_CONTEXT_LINES
        : (contextLines ?? diffPrefs.contextLines),
  );
  let effectiveAlgorithm = $derived<DiffAlgorithm>(
    contextDisabledReason ? "myers" : diffAlgorithm,
  );
  /** 仅在非默认上下文或非默认算法时追加尾部参数，默认读取保持 8 参数签名不变。 */
  function readCommitDiff(path: string, generation: number, offset: number, limit: number): Promise<DiffResponse> {
    const ctx = fullFile
      ? FULL_FILE_CONTEXT
      : effectiveContextLines !== DEFAULT_CONTEXT_LINES
        ? effectiveContextLines
        : undefined;
    if (effectiveAlgorithm !== "myers") {
      return api.commitFileDiff(opened.summary.path, detail.commit.oid, parent, path, generation, nextId(), offset, limit, ctx, undefined, effectiveAlgorithm);
    }
    if (ctx !== undefined) {
      return api.commitFileDiff(opened.summary.path, detail.commit.oid, parent, path, generation, nextId(), offset, limit, ctx);
    }
    return api.commitFileDiff(opened.summary.path, detail.commit.oid, parent, path, generation, nextId(), offset, limit);
  }
  const MAX_CONCURRENT = 2;
  const HEAD_HEIGHT = 42;
  const ESTIMATED_DIFF = 160;
  const GAP = 8;
  let scroller = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewport = $state(0);
  let spying = false;
  let followed: string | null = null;
  let expandedPaths = $state.raw<string[]>([]);
  let expandedSet = $derived(new Set(expandedPaths));
  let fileDiffs = $state.raw<Record<string, DiffResponse>>({});
  let fileErrors = $state<Record<string, string | null>>({});
  let fileLoading = $state<Record<string, boolean>>({});
  let loadedKey = $state("");
  let measured = $state<Record<string, number>>({});
  /**
   * 整列只有一个纵向滚动（外层）和一个横向滚动（底部横条）：块内不嵌套滚动容器，
   * 长文件不会在块里再出一条滚动条，触控板纵向手势也不会被某个块「锁住」。
   */
  let sharedX = $state(0);
  let tracks = $state.raw<Record<string, number>>({});
  let hbar = $state<HTMLDivElement | null>(null);
  let hbarView = $state(0);
  const requested = new Set<string>();
  let round = 0;
  let measuredKey = "";
  let running = 0;
  let destroyed = false;
  let tops = $derived(
    blockTops(
      detail.files.map((file) => {
        if (!expandedSet.has(file.path)) return HEAD_HEIGHT;
        return measured[file.path] ?? HEAD_HEIGHT + ESTIMATED_DIFF;
      }),
      GAP,
    ),
  );
  let span = $derived(blockWindow(tops, scrollTop, viewport || 600, 500));
  /* 总高度钉在 min-height 上：换渲染窗口的中间态里 WebKit 会先排版一次，内容变矮会把滚动位置钳回去。 */
  let listHeight = $derived(detail.files.length > 0 ? tops[detail.files.length] - GAP : 0);
  let shown = $derived(detail.files.slice(span.start, span.end));
  let maxScroll = $derived(shown.reduce((widest, file) => (expandedSet.has(file.path) ? Math.max(widest, tracks[file.path] ?? 0) : widest), 0));
  function setTrack(path: string, reach: number) {
    if ((tracks[path] ?? 0) !== reach) tracks = { ...tracks, [path]: reach };
  }
  function setSharedX(next: number) {
    const clamped = Math.max(0, Math.min(Math.round(next), maxScroll));
    if (clamped !== sharedX) sharedX = clamped;
    if (hbar && hbar.scrollLeft !== clamped) hbar.scrollLeft = clamped;
  }
  $effect(() => {
    const limit = maxScroll;
    untrack(() => {
      if (sharedX > limit) setSharedX(limit);
    });
  });
  $effect(() => {
    const bar = hbar;
    void hbarView;
    void maxScroll;
    if (bar) untrack(() => { if (bar.scrollLeft !== sharedX) bar.scrollLeft = sharedX; });
  });
  function onStackWheel(event: WheelEvent) {
    const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    const delta = horizontal ? event.deltaX : event.shiftKey ? event.deltaY : 0;
    if (delta === 0 || maxScroll <= 0) return;
    event.preventDefault();
    setSharedX(sharedX + delta);
  }
  $effect(() => {
    const node = scroller;
    if (!node) return;
    node.addEventListener("wheel", onStackWheel, { passive: false });
    return () => node.removeEventListener("wheel", onStackWheel);
  });
  let retained = $derived(new Set(active ? shown.filter((file) => expandedSet.has(file.path)).map((file) => file.path) : []));
  let loadedCount = $derived(Object.keys(fileDiffs).filter((path) => expandedSet.has(path)).length);

  $effect(() => {
    if (!active) {
      round++;
      loadedKey = "";
      requested.clear();
      fileDiffs = {};
      fileErrors = {};
      fileLoading = {};
      return;
    }
    const key = `${opened.summary.path}:${detail.commit.oid}:${parent ?? ""}:${opened.generation}:${fullFile ? "full" : `ctx-${effectiveContextLines}`}:${effectiveAlgorithm}`;
    if (key === loadedKey) return;
    round++;
    loadedKey = key;
    const scope = `${opened.summary.path}:${detail.commit.oid}:${parent ?? ""}`;
    if (scope !== measuredKey) {
      measuredKey = scope;
      measured = {};
    }
    requested.clear();
    expandedPaths = detail.files.map((file) => file.path);
    fileDiffs = {};
    fileErrors = {};
    fileLoading = {};
  });

  function follow() {
    const host = scroller;
    if (!spying || !host) return;
    const top = host.getBoundingClientRect().top + 1;
    let path: string | null = null;
    for (const node of host.querySelectorAll<HTMLElement>("[data-path]")) {
      if (node.getBoundingClientRect().top > top) break;
      path = node.dataset.path ?? null;
    }
    if (!path || path === focusPath) return;
    followed = path;
    onFocusPath?.(path);
  }

  // 定位先移动虚拟窗口，再等待 DOM 更新；折叠和滚动上报不会重新展开。
  $effect(() => {
    const path = focusPath;
    untrack(() => {
      const host = scroller;
      const reported = path === followed;
      followed = null;
      if (!path || !host || reported) return;
      const index = detail.files.findIndex((file) => file.path === path);
      if (index < 0) return;
      spying = false;
      if (!expandedSet.has(path)) expandedPaths = [...expandedPaths, path];
      scrollTop = tops[index];
      host.scrollTop = scrollTop;
      void tick().then(() => {
        if (destroyed) return;
        const target = [...host.querySelectorAll<HTMLElement>("[data-path]")].find((node) => node.dataset.path === path);
        target?.scrollIntoView?.({ block: "start", behavior: "smooth" });
      });
    });
  });

  function pump() {
    if (destroyed || !active || !loadedKey) return;
    const base = round;
    for (const file of shown) {
      if (running >= MAX_CONCURRENT) return;
      if (!expandedSet.has(file.path) || requested.has(file.path)) continue;
      requested.add(file.path);
      void loadDiff(file.path, base);
    }
  }

  $effect(() => {
    void active;
    void loadedKey;
    void shown;
    void expandedSet;
    const keep = retained;
    untrack(() => {
      if (Object.keys(fileDiffs).some((path) => !keep.has(path))) {
        fileDiffs = Object.fromEntries(Object.entries(fileDiffs).filter(([path]) => keep.has(path)));
      }
      for (const path of requested) {
        if (!keep.has(path) && !fileLoading[path]) requested.delete(path);
      }
      for (const path of Object.keys(fileErrors)) if (!keep.has(path)) delete fileErrors[path];
      for (const path of Object.keys(fileLoading)) {
        if (!keep.has(path) && !fileLoading[path]) delete fileLoading[path];
      }
      pump();
    });
  });

  async function loadDiff(path: string, base: number) {
    const generation = opened.generation;
    running += 1;
    fileLoading[path] = true;
    fileErrors[path] = null;
    try {
      const result = await readCommitDiff(path, generation, 0, 0);
      if (destroyed || round !== base || !retained.has(path)) return;
      fileDiffs = { ...fileDiffs, [path]: result };
      if (result.generation !== generation) onGeneration(result.generation);
    } catch (error) {
      if (destroyed || round !== base || !retained.has(path)) return;
      const failure = normalizeError(error);
      fileErrors[path] = failure.message;
      onFailure(failure);
    } finally {
      running -= 1;
      if (!destroyed && round === base) {
        if (retained.has(path)) fileLoading[path] = false;
        else {
          requested.delete(path);
          delete fileLoading[path];
          delete fileErrors[path];
        }
      }
      pump();
    }
  }

  onDestroy(() => { destroyed = true; });

  let diffTools = $derived<DiffTools>(detail.files.length === 0 ? {} : {
    unified: { reason: null, on: codePrefs.diffLayout === "unified", run: () => setDiffLayout("unified") },
    split: { reason: null, on: codePrefs.diffLayout === "split", run: () => setDiffLayout("split") },
    wrap: { reason: null, on: codePrefs.diffWrap, run: toggleDiffWrap },
  });
  const NO_HUNK_JUMP = "全部文件视图没有按改动跳转";
  const noJump = () => {};
  $effect(() => {
    const report = onHunkNav;
    const nav = { prevReason: NO_HUNK_JUMP, nextReason: NO_HUNK_JUMP, jump: noJump, tools: diffTools };
    if (report) untrack(() => report(nav));
  });
  $effect(() => {
    const report = onHunkNav;
    return () => untrack(() => report?.(null));
  });

  let moreMenu = $state<ContextMenuRequest | null>(null);
  let moreButton = $state<HTMLButtonElement | null>(null);
  let moreClosedAt = -Infinity;
  function openMore() {
    if (moreMenu || performance.now() - moreClosedAt < 250) return;
    const rect = moreButton?.getBoundingClientRect();
    moreMenu = {
      x: rect ? rect.right - 232 : 0,
      y: rect ? rect.bottom + 4 : 0,
      label: "更多差异工具",
      entries: joinMenuGroups(
        diffDisplayEntries(diffTools),
        [
          ...(onFullFile ? [{ id: "full-file", label: "完整文件", icon: "file" as const, checked: fullFile, title: "把整份文件都显示出来，改动仍高亮", run: () => onFullFile?.(!fullFile) }] : []),
          { id: "expand-all", label: "展开全部", icon: "rows", disabledReason: expandedPaths.length === detail.files.length ? "已经全部展开" : undefined, run: () => (expandedPaths = detail.files.map((file) => file.path)) },
          { id: "fold-all", label: "全部收起", icon: "list", disabledReason: expandedPaths.length === 0 ? "已经全部收起" : undefined, run: () => (expandedPaths = []) },
        ],
      ),
    };
  }

  function watchSize(node: HTMLElement, path: string) {
    let last = node.offsetHeight;
    const apply = () => {
      const next = node.offsetHeight;
      const host = scroller;
      // 完全在视口上方的块变高（读取完成、加载更多）：把滚动位置补回去，眼前的内容不跳。
      if (host && last > 0 && next !== last && node.getBoundingClientRect().top + last <= host.getBoundingClientRect().top) {
        host.scrollTop += next - last;
        scrollTop = host.scrollTop;
      }
      last = next;
      if (next > 0 && measured[path] !== next) measured = { ...measured, [path]: next };
    };
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(apply);
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  }

  function toggle(path: string) {
    expandedPaths = expandedSet.has(path) ? expandedPaths.filter((item) => item !== path) : [...expandedPaths, path];
  }

  function selection(path: string): FileSelection {
    return { path, side: "unstaged" };
  }

  /** 块标题的阅读入口：只有这一块的真实差异带了文档来源（Markdown）才执行。 */
  function readDocument(path: string, trigger: HTMLElement | null): void {
    const sources = fileDiffs[path]?.document;
    if (!sources || !onReadDocument) return;
    onReadDocument(sources, sources.new ? "new" : "old", trigger);
  }

  async function loadMore(path: string) {
    const current = fileDiffs[path];
    if (!current || fileLoading[path] || disabled || current.offset + current.lines.length >= current.totalLines) return;
    const base = round;
    const generation = opened.generation;
    fileLoading[path] = true;
    try {
      const result = await readCommitDiff(path, generation, current.offset + current.lines.length, 400);
      if (destroyed || round !== base || !retained.has(path)) return;
      const baseLines = current.lines.length;
      fileDiffs = { ...fileDiffs, [path]: {
        ...result,
        offset: current.offset,
        lines: [...current.lines, ...result.lines],
        hunks: mergeHunks(current.hunks, result.hunks, baseLines),
        totalLines: result.totalLines,
      } };
    } catch (error) {
      if (destroyed || round !== base || !retained.has(path)) return;
      const failure = normalizeError(error);
      fileErrors[path] = failure.message;
      onFailure(failure);
    } finally {
      if (!destroyed && round === base) {
        if (retained.has(path)) fileLoading[path] = false;
        else {
          requested.delete(path);
          delete fileLoading[path];
          delete fileErrors[path];
        }
      }
    }
  }

  function mergeHunks(current: DiffHunk[], extra: DiffHunk[], base: number): DiffHunk[] {
    const merged = new Map(current.map((hunk) => [hunk.index, hunk]));
    for (const hunk of extra) {
      if (!merged.has(hunk.index)) merged.set(hunk.index, { ...hunk, startLine: hunk.startLine + base });
    }
    return [...merged.values()];
  }
</script>

<section class="history-multi" aria-label="多文件差异">
  <div class="history-multi-head">
    <div><strong>全部文件</strong><span title={`已展开 ${expandedPaths.length} / ${detail.files.length} 个，已加载 ${loadedCount} 个`}>{expandedPaths.length === detail.files.length ? `${detail.files.length} 个文件` : `已展开 ${expandedPaths.length} / ${detail.files.length}`}</span></div>
    <div class="row">
      {#if fullFile && onFullFile}
        <button type="button" class="diff-ws-note diff-ws-note-btn" data-diff-full title="当前显示整份文件，改动仍高亮；点击恢复只看改动部分" onclick={() => onFullFile?.(false)}>完整文件</button>
      {/if}
      <button type="button" class="icon-btn sm diff-more-btn" aria-label="更多差异工具" aria-haspopup="menu" aria-expanded={moreMenu !== null}
        title="布局、换行、完整文件与展开收起" bind:this={moreButton} onclick={openMore}>
        <Icon name="more" size={15} />
      </button>
    </div>
  </div>
  <div
    class="history-multi-scroll"
    role="presentation"
    bind:this={scroller}
    bind:clientHeight={viewport}
    onscroll={() => { scrollTop = scroller?.scrollTop ?? 0; follow(); }}
    onwheel={() => (spying = true)}
    onpointerdown={() => (spying = true)}
    onkeydown={() => (spying = true)}
  >
    {#if detail.files.length === 0}
      <div class="empty"><span class="empty-icon"><Icon name="file" size={22} /></span><strong>这次提交没有文件变化</strong></div>
    {:else if expandedPaths.length === 0}
      <div class="empty compact multi-collapsed-empty"><span class="empty-icon"><Icon name="layers" size={22} /></span><strong>所有文件已收起</strong><p>在“更多”里选“展开全部”连续查看整次提交，或从下方选择单个文件。</p></div>
    {/if}
    <div class="history-multi-list" style={`padding-top:${span.before}px;padding-bottom:${span.after}px;min-height:${listHeight}px`}>
      {#each shown as file (file.path)}
        {@const expanded = expandedSet.has(file.path)}
        {@const mark = statusMark(commitFileLabel(file.status))}
        {@const parts = splitPath(file.path)}
        <article class="multi-file" class:expanded data-path={file.path} class:focused={focusPath === file.path} use:watchSize={file.path}>
          <div class="multi-file-diff">
            <div class="multi-file-head">
              <button type="button" class="multi-file-toggle" aria-label={`${expanded ? "收起" : "展开"} ${file.path}`} aria-expanded={expanded} onclick={() => toggle(file.path)}>
                <span class={`st ${mark.tone}`}>{mark.letter}</span>
                <span class="multi-file-name"><strong>{parts.name}</strong>{#if parts.dir}<small>{parts.dir}</small>{/if}</span>
                <LineCounts stat={commitLineStat(file)} />
                <span class="chip">{commitFileLabel(file.status)}</span>
                <Icon name="chevron-down" size={13} class={expanded ? "flip" : ""} />
              </button>
              {#if onFileHistory}<button type="button" class="icon-btn sm" aria-label={`查看 ${file.path} 的文件历史`} title="查看此文件历史" onclick={() => onFileHistory(file.path)}><Icon name="history" size={13} /></button>{/if}
              {#if onReadDocument && fileDiffs[file.path]?.document}
                <button
                  type="button"
                  class="icon-btn sm"
                  aria-label={`阅读 ${file.path} 的文档`}
                  title={fileDiffs[file.path].document?.new ? "按版本阅读这个文档（改动后）" : "按版本阅读这个文档（改动前）"}
                  onclick={(event) => readDocument(file.path, event.currentTarget as HTMLElement)}
                ><Icon name="eye" size={13} /></button>
              {/if}
            </div>
            {#if expanded}
              <DiffView {onGeneration}
                embedded
                scrollHost={scroller}
                layout={codePrefs.diffLayout}
                wrap={codePrefs.diffWrap}
                {sharedX}
                onTrack={(reach) => setTrack(file.path, reach)}
                selection={selection(file.path)}
                diff={fileDiffs[file.path] ?? null}
                error={fileErrors[file.path] ?? null}
                loading={fileLoading[file.path] ?? false}
                {disabled}
                readOnly={true}
                onStageHunk={() => {}}
                onLoadMore={() => loadMore(file.path)}
                onFileHistory={onFileHistory}
                onCopyText={onCopyText ? (text, what) => void onCopyText(text, what) : undefined}
                onBlame={onBlame && file.status !== "deleted" ? (path, target) => {
                  const old = target?.side === "old";
                  const revision = old ? parent : detail.commit.oid;
                  if (old && !revision) return;
                  onBlame?.(old ? (file.originalPath ?? path) : path, revision, target?.no ?? null, old ? `父提交 ${revision!.slice(0, 7)}` : `提交 ${detail.commit.oid.slice(0, 7)}`);
                } : undefined}
                {fullFile}
              />
            {/if}
          </div>
        </article>
      {/each}
    </div>
  </div>
  {#if moreMenu}
    <ContextMenu request={moreMenu} returnFocus={moreButton} onClose={() => { moreMenu = null; moreClosedAt = performance.now(); }} />
  {/if}
  {#if maxScroll > 0}
    <div
      class="stack-hbar"
      aria-hidden="true"
      tabindex="-1"
      bind:this={hbar}
      bind:clientWidth={hbarView}
      onscroll={(event) => setSharedX(event.currentTarget.scrollLeft)}
    ><div style={`width:${hbarView + maxScroll}px`}></div></div>
  {/if}
</section>
