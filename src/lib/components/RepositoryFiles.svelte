<script lang="ts">
  import { tick, untrack } from "svelte";
  import type { Snippet } from "svelte";
  import { changeDecorations, createFilesStore, isDeletedChange, isDirectoryKind, type FileSelectionMode, type FileTreeRow } from "../files.svelte";
  import type { DiffSide, FileEntryAction, FileEntryRequest, FileEntryResult, OpenedRepository, RepositoryEditSnapshot, RepositoryEntryKind, SubmoduleEntry } from "../types";
  import type { BlamePosition, FilePosition, NavigationControls } from "../navigation";
  import { fileNavState, splitPath, type FileNavState } from "../ui";
  import type { ExternalToolContext, ExternalToolRequest } from "../external-tools";
  import { fitPaneWidth } from "../layout";
  import FileContent from "./FileContent.svelte";
  import FileOperationDialog, { type EntryTarget } from "./FileOperationDialog.svelte";
  import FileSearch from "./FileSearch.svelte";
  import FileTree from "./FileTree.svelte";
  import Icon from "./Icon.svelte";
  import SelectMenu from "./SelectMenu.svelte";
  import PaneResizer from "./PaneResizer.svelte";

  /**
   * 文件主视图：左侧按需目录树（或搜索面板），右侧内容（默认只读查看，工作区文本可切到轻量编辑）。三个视图同时保活，
   * 隐藏时停止新读取，重新激活按当前代次重验；切换仓库清空全部树、搜索与选择。
   */
  interface Props {
    active: boolean;
    collapsed?: boolean;
    onShowPane?: () => void;
    opened: OpenedRepository;
    disabled: boolean;
    nextId: () => number;
    paneWidth: number;
    savedPaneWidth?: number;
    fitPane?: (width: number) => number;
    windowWidth: number;
    onResize: (width: number) => void;
    onResizeCommit: () => void;
    onGeneration: (generation: number) => void;
    onFileHistory: (path: string) => void;
    /** 在历史里定位某个提交（逐行追溯的提交入口）。 */
    onOpenCommit?: (oid: string) => void;
    /** 从文件进入它的 staged / unstaged 改动：切换视图由外壳负责。 */
    onOpenDiff?: (path: string, side: DiffSide) => void;
    /** 外壳提供的阅读入口（例如专注阅读），并入文件「更多」菜单。 */
    readingEntries?: () => import("./ContextMenu.svelte").ContextMenuEntry[];
    /** 在系统文件管理器中定位：经 App 的 reveal_path 后端（守仓库边界、无 shell）。 */
    onReveal?: (path: string, directory: boolean) => void;
    remote?: boolean;
    /** 用系统默认程序打开文件：经 App 的 open_path 后端，已删除文件由菜单灰显拦下。 */
    onOpenDefault?: (path: string) => void;
    /** 复制文本到剪贴板：由 App 的 copyText 给出成功提示与失败可见错误。 */
    onCopyPath?: (text: string, what: string) => void;
    /** 文件树「插入路径到终端」：外壳负责展开终端并换成完整路径。 */
    onInsertToTerminal?: (paths: string[]) => void;
    /** 仓库相对路径拼成完整路径（仅用于「复制完整路径」文本）。 */
    toAbsolute?: (relative: string) => string;
    navigation?: NavigationControls | null;
    onBeforeJump?: () => void;
    onNav: (nav: FileNavState | null) => void;
    /** 三个视图共用的左栏头部（视图切换 + 临时保存），保持位置与宽度一致。 */
    paneHead?: Snippet;
    /** 从差异进入编辑的请求：文件定位完成后由内容区打开编辑会话。 */
    editRequest?: { path: string; line: number | null; serial: number } | null;
    /** 编辑器里的「返回差异」入口，只在同一路径上显示。 */
    editReturn?: { path: string; label: string; run: () => void } | null;
    onEditSaved?: (snapshot: RepositoryEditSnapshot) => void;
    onEditFailed?: (code: string) => void;
    /** 新建/复制/移动/删除的实际执行在外壳：这里只负责表单与目标上报。 */
    /** 第二个参数只在多选删除时出现：外壳据此一次提交整批路径。 */
    onEntry?: (request: FileEntryRequest, batchSources?: string[]) => Promise<FileEntryResult>;
    /** 把文件或目录加入 .gitignore（local=false）或 .git/info/exclude：写入与刷新由外壳执行。 */
    onIgnore?: (path: string, local: boolean) => void;
    /** 当前仓库里存在未保存草稿的路径，供表单提前提示与禁用删除确认。 */
    draftPaths?: string[];
    /** 手动重新读取目录时同步刷新仓库 Git 状态（装饰点、仅改动树、索引缓存）。 */
    onRefreshRepo?: () => void | Promise<void>;
    /** 子模块：原样交给文件树标出状态并给出初始化/更新与「作为仓库打开」。 */
    submodules?: SubmoduleEntry[];
    onSubmoduleUpdate?: (paths: string[]) => void;
    onOpenSubmodule?: (path: string) => void;
    /** R5 文件内容选区行历史（git log -L）。 */
    onLineHistory?: (path: string, startLine: number, endLine: number, rev: string | null) => void;
    /** R9 外部工具入口（仅本地仓库；SSH 远端仓库统一灰显并说明仅限本地）。 */
    onOpenExternalEditor?: (path: string, line?: number | null) => void;
    onOpenExternalTerminal?: (path: string) => void;
    externalEditorDisabledReason?: string | null;
    externalTerminalDisabledReason?: string | null;
    /** R11 / R14 外部工具统一入口（带行列号、目录与所选工具）；提供时优先于旧回调。 */
    onExternalTool?: (request: ExternalToolRequest) => void;
    /** R11 外部工具配置上下文（工具名、「用…打开」、未配置时的设置入口）。 */
    externalTools?: ExternalToolContext | null;
  }

  let {
    active,
    collapsed = false,
    onShowPane,
    opened,
    disabled,
    nextId,
    paneWidth,
    savedPaneWidth,
    fitPane,
    windowWidth,
    onResize,
    onResizeCommit,
    onGeneration,
    onFileHistory,
    onOpenCommit,
    onOpenDiff,
    readingEntries,
    onReveal,
    remote = false,
    onOpenDefault,
    onCopyPath,
    onInsertToTerminal,
    toAbsolute,
    navigation,
    onBeforeJump,
    onNav,
    paneHead,
    editRequest = null,
    editReturn = null,
    onEditSaved,
    onEditFailed,
    onEntry,
    onIgnore,
    draftPaths = [],
    onRefreshRepo,
    submodules = [],
    onSubmoduleUpdate,
    onOpenSubmodule,
    onLineHistory,
    onOpenExternalEditor,
    onOpenExternalTerminal,
    externalEditorDisabledReason = null,
    externalTerminalDisabledReason = null,
    onExternalTool,
    externalTools = null,
  }: Props = $props();

  let fileContent = $state<{
    externalCursor?: () => { line: number | null; col: number | null };
    blameLocation: () => BlamePosition | null;
    blameState: () => { open: boolean; reason: string | null };
    restoreBlame: (target: BlamePosition | null) => void;
  } | null>(null);

  /**
   * 文件树里对「正在阅读的文件」打开外部编辑器时带上内容区的光标行列；
   * 其他文件只有定位请求里的行号（例如搜索命中），都没有时不带。
   */
  function externalCursor(path: string): { line: number | null; col: number | null } | null {
    if (path !== openPath) return null;
    const cursor = fileContent?.externalCursor?.() ?? null;
    if (cursor && cursor.line !== null) return cursor;
    return line !== null ? { line, col: null } : cursor;
  }

  const store = createFilesStore({
    repo: () => opened.summary.path,
    generation: () => opened.generation,
    active: () => active,
    // 用闭包取当前 prop：视图组件重建时不会把旧的回调闭进 store。
    nextId: () => nextId(),
    onGeneration: (generation) => onGeneration(generation),
    files: () => opened.snapshot.files,
  });

  const searchModes = new Map<string, "none" | "path" | "content">();
  let searchRepository: string | null = null;
  /* 仓库身份变化：清空树、选择、搜索与打开历史；隐藏时不读。 */
  $effect(() => {
    const repoPath = opened.summary.path;
    untrack(() => {
      if (searchRepository !== repoPath) {
        if (searchRepository) searchModes.set(searchRepository, searchMode);
        searchRepository = repoPath;
        blameRequest = null;
        searchMode = searchModes.get(repoPath) ?? searchMode;
      }
      void store.sync(repoPath);
    });
  });

  /* 可见性变化：隐藏只在隐藏瞬间记一次代次快照，隐藏期间的变化留到激活时重验。 */
  $effect(() => {
    const visible = active;
    const generation = opened.generation;
    untrack(() => store.setVisible(visible, generation));
  });

  /** 当前展开的是哪一种搜索；none 时显示目录树。 */
  let searchMode = $state<"none" | "path" | "content">("none");

  export function readingPath() {
    return openPath ?? missingPath;
  }

  /** 只捕获当前文件的阅读位置，目录和空选择不加入文件记录。 */
  export function location(): FilePosition | null {
    return openPath ? {
      path: openPath,
      line: externalCursor(openPath)?.line ?? line,
      blame: fileContent?.blameLocation() ?? null,
    } : null;
  }

  export async function restore(target: FilePosition): Promise<boolean> {
    const repo = opened.summary.path;
    const current = location();
    if (current?.path !== target.path || current.line !== target.line) {
      if (!await store.locate(target.path, target.line)) return false;
      await tick();
    }
    if (!active || opened.summary.path !== repo || openPath !== target.path) return false;
    fileContent?.restoreBlame(target.blame);
    filesTree?.revealRow?.(target.path);
    return true;
  }

  function rememberFile(path: string, at: number | null = null) {
    if (path !== openPath || (at !== null && at !== location()?.line)) onBeforeJump?.();
  }

  /** 外部定位一个路径，展开必要祖先、选中并按需跳到行。 */
  export function reveal(path: string, line: number | null = null): Promise<boolean> {
    return store.locate(path, line);
  }

  /** 逐行追溯：定位并打开文件，再让内容区打开 blame。 */
  let blameRequest = $state<{ path: string; serial: number; toggle?: boolean } | null>(null);
  export async function openBlame(path: string): Promise<boolean> {
    searchMode = "none";
    onBeforeJump?.();
    const placed = await store.locate(path, null);
    if (placed) blameRequest = { path, serial: (blameRequest?.serial ?? 0) + 1 };
    return placed;
  }
  /** Alt+B / 命令面板：开关当前打开文件的逐行追溯。没有打开文本文件时返回 false。 */
  export function blameState() {
    return fileContent?.blameState() ?? { open: false, reason: "先在文件树里打开一个文本文件" };
  }

  export function toggleBlame(): boolean {
    if (!openPath) return false;
    blameRequest = { path: openPath, serial: (blameRequest?.serial ?? 0) + 1, toggle: true };
    return true;
  }

  /** 聚焦某一种搜索的输入框；面板没展开时先展开它。 */
  export async function focusSearch(mode: "path" | "content", seed?: string): Promise<void> {
    if (collapsed) onShowPane?.();
    openSearch(mode, seed ? { seed } : undefined);
    // 面板要等这一轮渲染挂上 DOM，焦点才能落在它自己的输入框上。
    await tick();
    const id = mode === "path" ? "file-quick-open" : "file-content-search";
    if (!active || mode !== searchMode) return;
    const field = document.getElementById(id) as HTMLInputElement | null;
    field?.focus({ preventScroll: true });
    field?.select();
  }

  /**
   * 展开某一种搜索。全文搜索可以带入查询词（筛选框、命令面板），
   * 也可以指定只搜当前选中的目录（目录右键「在此目录中搜索」）。
   */
  function openSearch(mode: "path" | "content", options?: { seed?: string; scope?: "directory" }): void {
    if (mode === "content") {
      if (options?.scope) store.setScopeKind(options.scope);
      if (options?.seed !== undefined && options.seed !== store.contentQuery) store.setContentQuery(options.seed);
    }
    if (searchMode !== mode) store.cancelNavigation();
    searchMode = mode;
  }

  async function browse(mode: "path" | "content" | "tree") {
    if (mode !== "tree") return focusSearch(mode);
    if (collapsed) onShowPane?.();
    if (searchMode !== "none") {
      store.releaseDirectory();
      store.cancelNavigation();
      searchMode = "none";
    }
    await tick();
    if (!active) return;
    const filter = document.getElementById("files-search") as HTMLInputElement | null;
    filter?.focus({ preventScroll: true });
    filter?.select();
  }

  async function closeSearch() {
    store.cancelNavigation();
    store.releaseDirectory();
    searchMode = "none";
    await tick();
    if (!active) return;
    if (store.selectedPath && treeRows.some((row) => row.path === store.selectedPath)) {
      filesTree?.revealRow?.(store.selectedPath);
    } else document.getElementById("files-search")?.focus({ preventScroll: true });
  }

  /** 路径快速打开回到树，全文命中保持列表和焦点，允许在同一范围内连续阅读。 */
  async function openResult(path: string, line: number | null, column?: number): Promise<boolean> {
    const mode = searchMode;
    if (!active || mode === "none") return false;
    const placed = await store.locate(path, line, { search: mode, column, beforeSelect: () => rememberFile(path, line) });
    if (placed && mode === "path" && active && searchMode === mode) await closeSearch();
    return placed;
  }

  /** 清空过滤再打开目标：过滤状态下的定位会看不见目标所在的分支。 */
  async function openTarget(path: string, line: number | null): Promise<void> {
    searchMode = "none";
    await store.locate(path, line, { beforeSelect: () => rememberFile(path, line) });
  }

  /* 文件树与仅改动树共用同一份 Git 装饰：文件自身状态 + 祖先目录聚合，只影响显示。 */
  let decorations = $derived(changeDecorations(opened.snapshot.files));

  let deletedPaths = $derived(
    new Set(opened.snapshot.files.filter((file) => isDeletedChange(file)).map((file) => file.path)),
  );

  let fileRows = $derived(store.rows.filter((row) => !row.segment && !isDirectoryKind(row.kind)));

  let nav = $derived.by((): FileNavState | null => {
    const rows = fileRows;
    const selectedPath = store.selectedPath;
    const index = selectedPath ? rows.findIndex((row) => row.path === selectedPath) : -1;
    if (rows.length === 0) return null;
    return {
      ...fileNavState(
        rows,
        index,
        (row: FileTreeRow) => {
          rememberFile(row.path);
          store.select(row.path);
          filesTree?.revealRow?.(row.path);
        },
        "文件",
      ),
      history: {
        backReason: navigation ? navigation.backReason : store.backReason,
        forwardReason: navigation ? navigation.forwardReason : store.forwardReason,
        onBack: () => navigation ? navigation.run("back") : store.back(),
        onForward: () => navigation ? navigation.run("forward") : store.forward(),
        recent: store.recent,
        onOpen: (path: string, line: number | null) => void openTarget(path, line),
      },
    };
  });

  $effect(() => {
    const value = nav;
    untrack(() => onNav(value));
  });

  let filesTree = $state<{ revealRow?: (path: string) => void } | null>(null);

  /* 选中路径的类型按路径解析，不要求这一行仍在可见行里：折叠父目录或过滤只改变树的显示，
     正在阅读的文件不该因此被清空。 */
  const drafts = $derived(new Set(draftPaths));
  const draftOptions = $derived(draftPaths.map((path) => ({
    value: path,
    label: splitPath(path).name,
    detail: path,
    tag: path === store.selectedPath ? "当前" : undefined,
  })));
  const selectedDraft = $derived(store.selectedPath && drafts.has(store.selectedPath) ? store.selectedPath : null);

  async function openDraft(path: string) {
    if (!active || !drafts.has(path)) return;
    if (path !== openPath) {
      const placed = await store.locate(path, null, {
        beforeSelect: () => rememberFile(path), allowMissing: () => drafts.has(path),
      });
      if (!placed) return;
    }
    await tick();
    if (active && openPath === path) document.querySelector<HTMLTextAreaElement>(".files-view .text-editor-input")?.focus({ preventScroll: true });
  }

  let selectedEntry = $derived(store.selectedPath ? store.resolve(store.selectedPath) : null);
  /* 删除的文件不读取当前内容：只提供改动与历史（旧版本）。 */
  let missingPath = $derived(
    !selectedDraft && store.selectedPath && (deletedPaths.has(store.selectedPath) || (store.loaded && !store.loading && !store.failure && !selectedEntry)) ? store.selectedPath : null,
  );
  /* 目录与嵌套仓库只选中，不打开内容；符号链接与特殊文件仍让内容区显示真实状态。 */
  let openPath = $derived(
    selectedDraft ?? (selectedEntry && !isDirectoryKind(selectedEntry.kind) && selectedEntry.kind !== "nestedRepository" && !selectedEntry.segment && !missingPath
      ? selectedEntry.path
      : null),
  );
  let lineTarget = $derived(store.lineTarget);
  let line = $derived(lineTarget && lineTarget.path === openPath ? lineTarget.line : null);

  /* 树过滤的全局补齐由状态模块算：已加载节点本地过滤，未展开的匹配补在下面并带上限。
     仅改动模式下没有补齐行，改动树本身就已经包含全部改动路径。 */
  let treeRows = $derived(store.treeRows);
  let filterLimited = $derived(store.filterLimited);

  function selectRow(row: FileTreeRow, mode: FileSelectionMode = "single"): void {
    if (row.segment) return;
    rememberFile(row.path);
    if (row.extra) {
      void store.locate(row.path, null);
      return;
    }
    store.selectWith(row.path, mode);
  }

  function toggleRow(row: FileTreeRow): void {
    void store.toggle(row.node);
  }

  function splitRow(row: FileTreeRow): void {
    row.node.split = true;
  }

  function refresh(): void {
    void store.revalidate(true);
    void onRefreshRepo?.();
  }

  /* 文件操作：树只上报右键目标，表单与删除确认放在对话框里，命令与状态应用交给外壳。 */
  let entrySerial = 0;
  let entryRequest = $state<{
    action: FileEntryAction;
    path: string;
    kind: RepositoryEntryKind;
    entries: EntryTarget[];
    /** 多选：删除时整批路径一次提交，复制/移动仍按项逐个进行。 */
    sources: string[];
    serial: number;
  } | null>(null);

  function requestEntry(action: FileEntryAction, row: FileTreeRow): void {
    if (!onEntry) return;
    entryRequest = { action, path: row.path, kind: row.kind, entries: [], sources: [], serial: ++entrySerial };
  }

  function requestBatchEntry(action: "copy" | "move" | "delete", rows: FileTreeRow[]): void {
    const first = rows[0];
    if (!onEntry || !first) return;
    entryRequest = {
      action,
      path: first.path,
      kind: first.kind,
      entries: rows.map((row) => ({ path: row.path, kind: row.kind })),
      sources: rows.map((row) => row.path),
      serial: ++entrySerial,
    };
  }

  function parentOf(relative: string): string {
    const index = relative.lastIndexOf("/");
    return index > 0 ? relative.slice(0, index) : "";
  }

  /**
   * 操作成功后的选择维护：先等代次重验落地，删除把指向目标及其后代的选中退回父目录，
   * 新建/复制/移动选中新目标。返回目标是否已在当前视图里就位。
   */
  export async function afterEntry(action: FileEntryAction, path: string, target: string): Promise<boolean> {
    // 新代次先触发本组件的可见性重验；等它落地再定位，避免两次目录读取互相作废。
    await tick();
    await store.settled();
    if (action === "delete") {
      const selected = store.selectedPath;
      if (selected && (selected === path || selected.startsWith(`${path}/`))) {
        const parent = parentOf(path);
        if (parent) store.select(parent);
        else store.clearSelection();
      }
      if ([...store.selectedPaths].some((item) => item === path || item.startsWith(`${path}/`))) {
        store.clearMultiSelection();
      }
      return true;
    }
    const located = await store.locate(target, null);
    if (!located && store.selectedPath === path) {
      const parent = parentOf(path);
      if (parent) store.select(parent);
      else store.clearSelection();
    }
    return located;
  }

  /** 文件是否在当前改动集：文件装饰存在即有改动（删除墓碑也算），决定是否显示「查看改动」。 */
  function hasChange(path: string): boolean {
    return Boolean(decorations.files[path]);
  }

  /** 查看文件改动：按快照判断该走未暂存还是已暂存一侧，复用外壳既有的差异入口。 */
  function viewDiff(path: string): void {
    if (!onOpenDiff) return;
    const file = opened.snapshot.files.find((entry) => entry.path === path);
    const side: DiffSide = file && file.untracked === false && file.unstaged === "none" ? "staged" : "unstaged";
    onOpenDiff(path, side);
  }
</script>

<div class="changes files-view">
  <section class="pane files-pane" aria-label="仓库文件" inert={collapsed}>
    {#if paneHead}{@render paneHead()}{/if}
    {#if searchMode === "none"}
      <FileTree
        bind:this={filesTree}
        readingKey={opened.summary.path}
        rows={treeRows}
        {drafts}
        selectedPath={store.selectedPath}
        selectedPaths={store.selectedPaths}
        loading={store.loading}
        failure={store.failure}
        query={store.query}
        includeIgnored={store.includeIgnored}
        changedOnly={store.changedOnly}
        {decorations}
        nameDirection={store.nameDirection}
        onNameDirection={(next) => store.setNameDirection(next)}
        onEntryAction={onEntry ? requestEntry : undefined}
        onBatchEntry={onEntry ? requestBatchEntry : undefined}
        filterError={store.filterError}
        filterTruncated={store.filterTruncated}
        filterBusy={store.filterBusy}
        filterLimited={filterLimited}
        {disabled}
        onQuery={(value) => store.setQuery(value)}
        onIncludeIgnored={(next) => store.setIncludeIgnored(next)}
        onChangedOnly={(next) => store.setChangedOnly(next)}
        onSearch={openSearch}
        onLocate={(path) => void openTarget(path, null)}
        onRetryFilter={() => store.retryFilter()}
        onToggle={toggleRow}
        onSelect={selectRow}
        onSelectAll={store.selectAll}
        onClearSelection={store.clearMultiSelection}
        onSplit={splitRow}
        onHistory={onFileHistory}
        onBlame={(path) => void openBlame(path)}
        onRefresh={refresh}
        onCollapseAll={() => store.collapseAll()}
        {onReveal}
        {remote}
        {onOpenDefault}
        {onCopyPath}
        {onInsertToTerminal}
        {toAbsolute}
        {hasChange}
        onViewDiff={viewDiff}
        {onIgnore}
        {submodules}
        {onSubmoduleUpdate}
        {onOpenSubmodule}
        onOpenExternalEditor={onOpenExternalEditor ? (path) => onOpenExternalEditor(path, externalCursor(path)?.line ?? null) : undefined}
        {onOpenExternalTerminal}
        {externalEditorDisabledReason}
        {externalTerminalDisabledReason}
        {onExternalTool}
        {externalTools}
        {externalCursor}
      />
    {:else}
      {#key opened.summary.path}
        <FileSearch
          {store}
          {disabled}
          mode={searchMode}
          onMode={openSearch}
          onClose={() => void closeSearch()}
          onOpen={openResult}
        />
      {/key}
    {/if}
    {#if draftPaths.length}
      <div class="file-drafts" data-file-drafts>
        <SelectMenu
          label={"未保存的编辑草稿，" + draftPaths.length + " 个"}
          title="切换到未保存的编辑草稿"
          options={draftOptions}
          variant="chip"
          searchPlaceholder="查找草稿路径"
          value=""
          onChange={(path) => void openDraft(path)}
        >
          {#snippet trigger()}
            <Icon name="pencil" size={14} />
            <span>未保存 {draftPaths.length}</span>
            <span class="truncate draft-name">{splitPath(selectedDraft ?? draftPaths[0]).name}</span>
          {/snippet}
        </SelectMenu>
      </div>
    {/if}
  </section>
  <PaneResizer
    value={paneWidth}
    saved={savedPaneWidth ?? paneWidth}
    label="调整文件树宽度"
    fit={fitPane ?? ((width) => fitPaneWidth(width, windowWidth))}
    onResize={onResize}
    onCommit={onResizeCommit}
    reset={360}
  />
  <FileContent
    bind:this={fileContent}
    {active}
    {opened}
    {disabled}
    path={openPath}
    missingPath={missingPath}
    {line}
    lineSerial={lineTarget?.serial ?? 0}
    lineMatch={lineTarget?.match}
    {nav}
    generation={opened.generation}
    contentVersion={store.selectedVersion}
    reloadKey={store.revision}
    {nextId}
    {onGeneration}
    onFileHistory={onFileHistory}
    onOpenDiff={onOpenDiff}
    {readingEntries}
    onRevealPath={(path) => { rememberFile(path); return store.locate(path, null); }}
    includeIgnored={store.includeIgnored}
    searchPanelOpen={searchMode !== "none"}
    onBrowse={(mode) => void browse(mode)}
    {editRequest}
    {editReturn}
    {onEditSaved}
    {onEditFailed}
    {blameRequest}
    {onBeforeJump}
    {onOpenCommit}
    onCopyText={onCopyPath}
    onSearchRepository={(text) => void focusSearch("content", text || undefined)}
    toAbsolute={remote ? undefined : toAbsolute}
    {onLineHistory}
    onOpenExternalEditor={onOpenExternalEditor ? (path, line) => onOpenExternalEditor(path, line) : undefined}
    {externalEditorDisabledReason}
    {onExternalTool}
    {externalTools}
  />
  {#if entryRequest && onEntry}
    {#key entryRequest.serial}
      <FileOperationDialog
        action={entryRequest.action}
        path={entryRequest.path}
        kind={entryRequest.kind}
        entries={entryRequest.entries}
        batchSources={entryRequest.sources}
        {disabled}
        {draftPaths}
        onClose={() => (entryRequest = null)}
        onSubmit={onEntry}
      />
    {/key}
  {/if}
</div>
