<script lang="ts">
  import { untrack, type Snippet } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { commitFileLabel, commitLineStat, commitLineTotals, formatAuthoredAt, shortOid } from "../history";
  import {
    formatChangelogMarkdown,
    groupCommitsByType,
    isMergeCommitSummary,
    isRedundantTagNote,
    parseTagIdentity,
    tagKind,
  } from "../tags";
  import type { AppFailure, CommitFileChange, CompareRef, HistoryCommit, OpenedRepository, TagRecord, TagSortOrder } from "../types";
  import { BUSY_REASON, relativeTime, splitPath, statusMark } from "../ui";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import LineCounts from "./LineCounts.svelte";
  import Popover from "./Popover.svelte";

  /** 标签相对远程的显示状态，由 TagManager 算好传入。 */
  export interface TagStatusView {
    label: string;
    tone: string;
    /** 一句完整的状态说明（远程名只出现一次）。 */
    title: string;
    canPush: boolean;
  }

  interface Props {
    opened: OpenedRepository;
    tag: TagRecord;
    /** 当前排序下同系列紧邻的上一标签；null 表示没有上一标签，变更区自仓库起点。 */
    previous: TagRecord | null;
    /** 当前仓库全部标签（按当前排序排列），用于就地切换对比基准标签。 */
    allTags?: readonly TagRecord[];
    /** 当前标签列表排序方式，用于动态说明「上一个标签」的选取依据。 */
    sortOrder?: TagSortOrder;
    remote: string;
    status: TagStatusView;
    blocked: boolean;
    writing: boolean;
    /** 读取被写锁挡住时不发起区间读取，解锁后再读。 */
    readBlocked: boolean;
    /** 与当前分支对比不可用的原因。 */
    compareReason?: string;
    copied: string | null;
    nextId: () => number;
    /** 多远程时的远程选择器；单远程时不传。 */
    remoteSelect?: Snippet;
    onOpenHistory: (oid: string) => void;
    onCompare?: (head: CompareRef, base?: CompareRef) => void;
    onPush: () => void;
    onCopyName: () => void;
    onCopyOid: () => void;
    onCopyChangelog?: (markdown: string, label: string) => void;
    /** 「⋯」：与右键菜单同一份条目（含危险操作）。 */
    onMore: (anchor: HTMLElement) => void;
  }

  let {
    opened,
    tag,
    previous,
    allTags = [],
    sortOrder = "time",
    remote,
    status,
    blocked,
    writing,
    readBlocked,
    compareReason,
    copied,
    nextId,
    remoteSelect,
    onOpenHistory,
    onCompare,
    onPush,
    onCopyName,
    onCopyOid,
    onCopyChangelog,
    onMore,
  }: Props = $props();

  const NOTE_FOLD_LINES = 6;

  interface RangeData {
    key: string;
    identity: string;
    total: number;
    commits: HistoryCommit[];
    hasMore: boolean;
    inCurrentBranch: boolean | null;
  }

  type BaseSelection = { mode: "auto" } | { mode: "root" } | { mode: "tag"; name: string };

  let kind = $derived(tagKind(tag));
  let tagIdentity = $derived(parseTagIdentity(tag.name));
  let isHead = $derived(Boolean(opened.snapshot.branch.headOid && tag.targetOid && tag.targetOid === opened.snapshot.branch.headOid));

  /** 允许用户就地覆盖对比基准标签；切换当前查看的标签时自动恢复自动同系列匹配。 */
  let customBase = $state<BaseSelection>({ mode: "auto" });
  $effect(() => {
    void tag.name;
    untrack(() => {
      customBase = { mode: "auto" };
      basePickerOpen = false;
      basePickerQuery = "";
    });
  });

  let effectiveBase = $derived.by<TagRecord | null>(() => {
    if (customBase.mode === "root") return null;
    if (customBase.mode === "tag") {
      const targetName = customBase.name;
      const found = allTags.find((item) => item.name === targetName && item.name !== tag.name);
      if (found) return found;
    }
    return previous;
  });
  let isCustomBase = $derived(customBase.mode !== "auto");

  let headOid = $derived(tag.targetOid);
  let baseOid = $derived(effectiveBase?.targetOid ?? null);
  /** 同一仓库、同一对端点。两个提交之间的提交与文件差异不会变，工作区变化（generation）不重读。 */
  let identity = $derived(`${opened.summary.path}\u0000${headOid}\u0000${baseOid ?? ""}`);
  /** 区间首页顺带「当前分支是否包含」，只随仓库 HEAD 变化；HEAD 变化时沿用旧数据，后台重读。 */
  let rangeKey = $derived(`${identity}\u0000${opened.snapshot.branch.headOid ?? ""}`);
  let filesKey = $derived(identity);

  let tab = $state<"commits" | "files">("commits");
  let commitView = $state<"list" | "grouped">("list");
  let hideMerges = $state(false);
  /** 整体替换的只读数据：不做深层代理，长区间与大量文件时省内存。 */
  let range = $state.raw<RangeData | null>(null);
  let rangeError = $state<{ key: string; failure: AppFailure } | null>(null);
  let rangePending = $state<string | null>(null);
  let loadingMore = $state(false);
  let rangeToken = 0;

  let files = $state.raw<{ key: string; identity: string; list: CommitFileChange[] } | null>(null);
  let filesError = $state<{ key: string; failure: AppFailure } | null>(null);
  let filesPending = $state<string | null>(null);
  let filesToken = 0;

  let noteExpanded = $state(false);
  let compareMenu = $state<ContextMenuRequest | null>(null);
  let compareReturn = $state<HTMLElement | null>(null);
  let nameCopied = $state(false);
  let nameCopyTimer: ReturnType<typeof setTimeout> | null = null;
  let changelogCopied = $state(false);
  let changelogCopyTimer: ReturnType<typeof setTimeout> | null = null;

  /** 对比基准选择器弹层。 */
  let basePickerOpen = $state(false);
  let basePickerQuery = $state("");
  let basePickerActive = $state(0);
  let basePickerAnchor = $state<HTMLButtonElement | null>(null);

  interface BasePickerItem {
    key: string;
    selection: BaseSelection;
    icon: "sparkle" | "history" | "tag";
    title: string;
    detail: string;
    mono: boolean;
    selected: boolean;
  }

  let otherTags = $derived(allTags.filter((item) => item.name !== tag.name && Boolean(item.targetOid)));
  let canPickBase = $derived(otherTags.length > 0);
  let basePickerModel = $derived.by(() => {
    const needle = basePickerQuery.trim().toLowerCase();
    const matched = needle
      ? otherTags.filter((item) => item.name.toLowerCase().includes(needle) || item.targetOid.toLowerCase().startsWith(needle))
      : otherTags;
    const flat: BasePickerItem[] = [];
    const groups: { id: string; heading: string | null; items: { item: BasePickerItem; index: number }[] }[] = [];
    const pushGroup = (id: string, heading: string | null, items: BasePickerItem[]) => {
      if (items.length === 0) return;
      groups.push({
        id,
        heading,
        items: items.map((item) => {
          const index = flat.length;
          flat.push(item);
          return { item, index };
        }),
      });
    };
    if (!needle) {
      pushGroup("special", null, [
        {
          key: "auto",
          selection: { mode: "auto" },
          icon: "sparkle",
          title: `自动匹配（${previous ? previous.name : "仓库起点"}）`,
          detail: "同系列紧邻上一版本",
          mono: false,
          selected: customBase.mode === "auto",
        },
        {
          key: "root",
          selection: { mode: "root" },
          icon: "history",
          title: "自仓库起点",
          detail: "包含到达此标签的全部历史",
          mono: false,
          selected: customBase.mode === "root",
        },
      ]);
    }
    const sameSeries: BasePickerItem[] = [];
    const crossSeries: BasePickerItem[] = [];
    for (const item of matched) {
      const entry: BasePickerItem = {
        key: `tag:${item.name}`,
        selection: { mode: "tag", name: item.name },
        icon: "tag",
        title: item.name,
        detail: shortOid(item.targetOid),
        mono: true,
        selected: effectiveBase?.name === item.name && customBase.mode === "tag",
      };
      if (parseTagIdentity(item.name).series === tagIdentity.series) sameSeries.push(entry);
      else crossSeries.push(entry);
    }
    pushGroup("same", tagIdentity.series ? `同系列（${tagIdentity.series}）` : "同系列标签", sameSeries);
    pushGroup("cross", "其他系列标签", crossSeries);
    return { flat, groups };
  });

  $effect(() => {
    void basePickerQuery;
    basePickerActive = 0;
  });

  function openBasePicker() {
    if (!canPickBase) return;
    basePickerOpen = !basePickerOpen;
    if (basePickerOpen) {
      basePickerQuery = "";
      basePickerActive = 0;
    }
  }

  function chooseBase(next: BaseSelection) {
    customBase = next;
    basePickerOpen = false;
    basePickerQuery = "";
    basePickerAnchor?.focus();
  }

  function handleCopyName() {
    onCopyName();
    nameCopied = true;
    if (nameCopyTimer) clearTimeout(nameCopyTimer);
    nameCopyTimer = setTimeout(() => {
      nameCopied = false;
      nameCopyTimer = null;
    }, 1500);
  }

  function handleCopyChangelog() {
    if (!visibleCommits.length) return;
    const title = effectiveBase ? `${tag.name}（自 ${effectiveBase.name} 以来）` : `${tag.name}（自仓库起点）`;
    const markdown = formatChangelogMarkdown(visibleCommits, title, commitView === "grouped");
    if (onCopyChangelog) {
      onCopyChangelog(markdown, tag.name);
    } else {
      void navigator.clipboard?.writeText(markdown);
    }
    changelogCopied = true;
    if (changelogCopyTimer) clearTimeout(changelogCopyTimer);
    changelogCopyTimer = setTimeout(() => {
      changelogCopied = false;
      changelogCopyTimer = null;
    }, 1500);
  }

  $effect(() => () => {
    if (nameCopyTimer) clearTimeout(nameCopyTimer);
    if (changelogCopyTimer) clearTimeout(changelogCopyTimer);
  });

  let noteText = $derived([tag.message, tag.body ?? ""].map((part) => part.trimEnd()).filter(Boolean).join("\n\n"));
  let hasMeaningfulNote = $derived(kind === "annotated" && Boolean(noteText) && !isRedundantTagNote(tag));
  let noteLines = $derived(noteText ? noteText.split("\n").length : 0);
  let noteFoldable = $derived(noteLines > NOTE_FOLD_LINES);
  let shownNote = $derived(noteFoldable && !noteExpanded ? noteText.split("\n").slice(0, NOTE_FOLD_LINES).join("\n") : noteText);

  let currentRange = $derived(range && range.identity === identity ? range : null);
  let currentFiles = $derived(files && files.identity === identity ? files : null);
  let rangeFailure = $derived(rangeError?.key === rangeKey ? rangeError.failure : null);
  let filesFailure = $derived(filesError?.key === filesKey ? filesError.failure : null);
  /** 区间文件统计：文件数与增删行合计（二进制或缺统计的文件不计入行数）。 */
  let fileTotals = $derived(currentFiles ? commitLineTotals(currentFiles.list) : null);
  /** 数据正在按新 HEAD 重读（或尚未与当前 key 对齐）时，不允许追加分页。 */
  let rangeStale = $derived(!currentRange || currentRange.key !== rangeKey || rangePending !== null);

  let mergeCommitCount = $derived(
    currentRange ? currentRange.commits.filter((commit) => isMergeCommitSummary(commit.summary)).length : 0,
  );
  let visibleCommits = $derived.by(() => {
    if (!currentRange) return [];
    if (!hideMerges || mergeCommitCount === 0) return currentRange.commits;
    return currentRange.commits.filter((commit) => !isMergeCommitSummary(commit.summary));
  });
  let groupedCommits = $derived(commitView === "grouped" ? groupCommitsByType(visibleCommits) : []);

  // 切换标签（端点变化）时立即清空旧数据；只有 HEAD 变化时保留旧区间并重读。
  $effect(() => {
    void identity;
    untrack(() => {
      rangeToken += 1;
      filesToken += 1;
      range = null;
      files = null;
      rangeError = null;
      filesError = null;
      rangePending = null;
      filesPending = null;
      loadingMore = false;
      noteExpanded = false;
    });
  });

  $effect(() => {
    const key = rangeKey;
    if (readBlocked || !headOid) return;
    untrack(() => {
      if (range?.key === key || rangePending === key || rangeError?.key === key) return;
      void loadRange(key, 0);
    });
  });

  $effect(() => {
    const key = filesKey;
    // 选中标签即读取区间文件统计（标题行汇总 + 「文件」页签共用），不等用户操作。
    if (readBlocked || !headOid) return;
    untrack(() => {
      if (files?.key === key || filesPending === key || filesError?.key === key) return;
      void loadFiles(key);
    });
  });

  async function loadRange(key: string, offset: number) {
    const token = ++rangeToken;
    const path = opened.summary.path;
    const head = headOid;
    const base = baseOid;
    const id = identity;
    if (offset === 0) rangePending = key;
    else loadingMore = true;
    try {
      const page = await api.tagRange(path, head, base, offset, opened.generation, nextId());
      if (token !== rangeToken || key !== rangeKey) return;
      // 追加页必须接在同一 key 的首页之后；否则丢弃，不把它当首页替换进去。
      if (offset > 0 && (!range || range.key !== key || range.commits.length !== offset)) return;
      if (offset === 0) {
        range = {
          key,
          identity: id,
          total: page.total,
          commits: page.commits,
          hasMore: page.hasMore,
          inCurrentBranch: page.inCurrentBranch,
        };
      } else if (range) {
        range = { ...range, total: page.total, commits: [...range.commits, ...page.commits], hasMore: page.hasMore };
      }
      rangeError = null;
    } catch (error) {
      if (token !== rangeToken || key !== rangeKey) return;
      rangeError = { key, failure: normalizeError(error) };
    } finally {
      if (token === rangeToken) {
        rangePending = null;
        loadingMore = false;
      }
    }
  }

  async function loadFiles(key: string) {
    const token = ++filesToken;
    const path = opened.summary.path;
    const head = headOid;
    const base = baseOid;
    const id = identity;
    filesPending = key;
    try {
      const result = await api.compareFiles(path, base, head, opened.generation, nextId());
      if (token !== filesToken || key !== filesKey) return;
      files = { key, identity: id, list: result.files };
      filesError = null;
    } catch (error) {
      if (token !== filesToken || key !== filesKey) return;
      filesError = { key, failure: normalizeError(error) };
    } finally {
      if (token === filesToken) filesPending = null;
    }
  }

  function retryRange() {
    rangeError = null;
    if (!readBlocked && headOid) void loadRange(rangeKey, 0);
  }

  function retryFiles() {
    filesError = null;
    if (!readBlocked && headOid) void loadFiles(filesKey);
  }

  function loadMore() {
    if (!currentRange?.hasMore || loadingMore || readBlocked || rangeStale) return;
    void loadRange(rangeKey, currentRange.commits.length);
  }

  function failureText(failure: AppFailure): string {
    if (failure.code === "remote_unsupported") return "当前远端组件不支持读取标签区间，请更新远端组件。";
    return failure.message;
  }

  function tagRef(item: TagRecord): CompareRef {
    return { kind: "tag", name: item.name, oid: item.targetOid };
  }

  function openFullCompare() {
    if (!onCompare || !effectiveBase) return;
    onCompare(tagRef(tag), tagRef(effectiveBase));
  }

  let previousBasisHint = $derived(
    isCustomBase
      ? "当前为手动选择的对比基准，点击可切换或恢复默认"
      : sortOrder === "version"
        ? `按版本号倒序取同系列相邻的更低版本${canPickBase ? " · 点击切换对比基准" : ""}`
        : `按时间倒序取同系列相邻的更早标签${canPickBase ? " · 点击切换对比基准" : ""}`,
  );
  let noPreviousReason = $derived(
    sortOrder === "version" ? "按版本号排序已是同系列最后一个标签，没有上一个标签" : "按时间排序已是同系列最后一个标签，没有上一个标签",
  );

  function openCompareMenu(anchor: HTMLElement) {
    if (!onCompare) return;
    const busy = writing ? BUSY_REASON : undefined;
    const entries: ContextMenuEntry[] = [
      {
        id: "compare-current",
        label: "与当前分支对比",
        icon: "branch",
        disabledReason: busy ?? compareReason,
        run: () => onCompare(tagRef(tag)),
      },
      {
        id: "compare-previous",
        label: effectiveBase ? `与上一个标签 ${effectiveBase.name} 对比` : "与上一个标签对比",
        icon: "tag",
        disabledReason: busy ?? (effectiveBase ? undefined : noPreviousReason),
        run: () => openFullCompare(),
      },
    ];
    const rect = anchor.getBoundingClientRect();
    compareReturn = anchor;
    compareMenu = { x: rect.left, y: rect.bottom + 4, entries, label: `对比标签 ${tag.name}` };
  }

  let committedAt = $derived(tag.committedAt ?? (kind === "lightweight" ? tag.createdAt : undefined));
  let taggedAt = $derived(tag.taggedAt ?? (kind === "annotated" ? tag.createdAt : null));
  let branchState = $derived.by<{ tone: "ok" | "muted"; label: string; title: string }>(() => {
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) {
      return { tone: "muted", label: "无 HEAD", title: "当前仓库还没有提交" };
    }
    if (!currentRange) {
      return { tone: "muted", label: rangeFailure ? "分支状态未知" : "正在检查分支…", title: "正在确认当前分支是否包含此标签" };
    }
    if (currentRange.inCurrentBranch === null) {
      return { tone: "muted", label: "分支状态未知", title: "无法确认当前分支是否包含此标签" };
    }
    const branchLabel = opened.snapshot.branch.detached ? "当前 HEAD" : opened.snapshot.branch.name || "当前分支";
    return currentRange.inCurrentBranch
      ? { tone: "ok", label: `${branchLabel} 已包含`, title: `当前分支 ${branchLabel} 的历史包含此标签` }
      : { tone: "muted", label: `不在 ${branchLabel} 中`, title: `当前分支 ${branchLabel} 的历史不包含此标签` };
  });
  let showRemoteNote = $derived(Boolean(remoteSelect) || status.tone === "danger" || status.tone === "ignore");
</script>

<div class="tag-detail-body">
  <header class="tag-detail-head">
    <h2 class="tag-detail-title">
      <span class="tag-hero-icon" aria-hidden="true"><Icon name="tag" size={16} /></span>
      <span class="tag-detail-name" title={tag.name}>{tag.name}</span>
      <span class="tag-hero-badges">
        {#if isHead}<span class="tag-head-badge" data-tag-head title="当前工作区 HEAD 正指向此标签">HEAD</span>{/if}
        {#if tagIdentity.prerelease}<span class="tag-pre-badge" data-tag-prerelease title={`预发布版本：${tagIdentity.prerelease}`}>预发布</span>{/if}
        <span class="tag-kind-badge" data-tag-kind={kind}>{kind === "annotated" ? "附注标签" : kind === "lightweight" ? "轻量标签" : "类型未知"}</span>
        {#if tag.signed}<span class="chip ok" data-tag-signed><Icon name="check" size={11} />已签名</span>{/if}
        <span class={`chip ${status.tone}`} data-remote-status title={status.title}>
          {status.label}{#if status.tone === "ok" && !remoteSelect}<span class="tag-remote-pill-name">· {remote}</span>{/if}
        </span>
      </span>
    </h2>
    <div class="tag-detail-actions" role="toolbar" aria-label={`标签 ${tag.name} 的主要操作`}>
      {#if status.canPush}
        <button type="button" class="btn btn-primary btn-sm" title={blocked ? BUSY_REASON : `推送到 ${remote}，不强制覆盖`} disabled={blocked} onclick={onPush}><Icon name="arrow-up" size={13} />推送到 {remote}</button>
      {/if}
      <button type="button" class="btn btn-secondary btn-sm" title={blocked ? BUSY_REASON : "在提交历史中定位目标提交（Enter）"} disabled={blocked} onclick={() => onOpenHistory(tag.targetOid)}><Icon name="history" size={13} />查看提交</button>
      {#if onCompare}
        <button type="button" class="btn btn-secondary btn-sm" aria-haspopup="menu" title="与当前分支或上一个标签只读对比" onclick={(event) => openCompareMenu(event.currentTarget)}><Icon name="git-compare" size={13} />对比…<Icon name="chevron-down" size={12} /></button>
      {/if}
      <span class="tag-actions-sep" aria-hidden="true"></span>
      <button type="button" class="icon-btn sm" aria-label="复制标签名" title={nameCopied ? "已复制标签名" : "复制标签名"} onclick={handleCopyName}>
        <Icon name={nameCopied ? "check" : "copy"} size={14} class={nameCopied ? "tag-copied" : ""} />
      </button>
      <button
        type="button"
        class="icon-btn sm"
        data-tag-detail-more
        aria-label={`标签 ${tag.name} 的更多操作`}
        aria-haspopup="menu"
        title="更多操作：复制、删除本地或远程标签"
        onclick={(event) => onMore(event.currentTarget)}
      ><Icon name="more" size={15} /></button>
    </div>
  </header>

  <section class="tag-spotlight" aria-label="目标提交与标签信息">
    <div class="tag-spotlight-main">
      <div class="tag-spotlight-commit">
        <span class="tag-spotlight-icon" aria-hidden="true"><Icon name="commit" size={15} /></span>
        <div class="tag-spotlight-copy">
          {#if kind === "lightweight"}<span class="tag-commit-prefix">提交</span>{/if}
          <span class="tag-commit-subject" data-tag-commit-subject>{tag.commitSubject || (kind === "unknown" ? "—（旧版本数据，缺少提交摘要）" : "—")}</span>
        </div>
      </div>
      {#if tag.targetOid}
        <div class="tag-target tag-oid-pill" title={`目标提交完整 Hash：${tag.targetOid}`}>
          <code>{shortOid(tag.targetOid)}</code>
          <span class="sr-only">{tag.targetOid}</span>
          <button
            type="button"
            aria-label={`复制标签 ${tag.name} 的目标 Hash`}
            title={copied === tag.targetOid ? "已复制完整 Hash" : "复制完整目标 Hash"}
            onclick={onCopyOid}
          >
            <Icon name={copied === tag.targetOid ? "check" : "copy"} size={12} class={copied === tag.targetOid ? "tag-copied" : ""} />
          </button>
        </div>
      {:else}
        <span class="tag-oid-pill tag-fact-muted">—</span>
      {/if}
    </div>

    <div class="tag-meta-strip">
      {#if tag.commitAuthor}
        <span class="tag-meta-item" title="提交作者">
          <Icon name="user" size={12} />
          <span>{tag.commitAuthor}</span>
        </span>
      {/if}
      {#if committedAt}
        <span class="tag-meta-item" title={`提交时间：${formatAuthoredAt(committedAt)}`}>
          <Icon name="history" size={12} />
          <span>{formatAuthoredAt(committedAt)}</span>
        </span>
      {/if}
      {#if kind === "annotated"}
        <span class="tag-meta-item" title="打标签人与时间">
          <Icon name="tag" size={12} />
          <span>{tag.tagger || "—"}{#if taggedAt}<span class="tag-fact-muted">{` · ${formatAuthoredAt(taggedAt)}`}</span>{/if}</span>
        </span>
      {/if}
      <span class={`tag-meta-pill ${branchState.tone}`} data-tag-in-branch title={branchState.title}>
        <Icon name={branchState.tone === "ok" ? "check" : "branch"} size={11} />
        <span>{branchState.label}</span>
      </span>
      {#if showRemoteNote}
        <span class="tag-meta-remote">
          {@render remoteSelect?.()}
          <span class="tag-remote-note" data-tag-remote-note>{status.title}</span>
        </span>
      {/if}
    </div>

    {#if hasMeaningfulNote}
      <div class="tag-note" aria-label="附注">
        <p class="tag-message" data-tag-note>{shownNote}</p>
        {#if noteFoldable}
          <button type="button" class="btn btn-ghost btn-sm" aria-expanded={noteExpanded} onclick={() => (noteExpanded = !noteExpanded)}>{noteExpanded ? "收起" : `展开（共 ${noteLines} 行）`}</button>
        {/if}
      </div>
    {/if}
  </section>

  <section class="tag-changes" aria-label="变更" data-tag-changes>
    <div class="tag-changes-head">
      <div class="tag-changes-summary">
        <h3 class="tag-section-title" data-tag-range-title>
          {#if effectiveBase}自 {#if canPickBase}<button type="button" class="tag-range-basis interactive" class:custom={isCustomBase} data-tag-base-picker aria-haspopup="dialog" aria-expanded={basePickerOpen} title={previousBasisHint} bind:this={basePickerAnchor} onclick={openBasePicker}>{effectiveBase.name}<Icon name="chevron-down" size={11} /></button>{:else}<code class="tag-range-basis" title={previousBasisHint}>{effectiveBase.name}</code>{/if} 以来{:else if canPickBase}<button type="button" class="tag-range-basis interactive" class:custom={isCustomBase} data-tag-base-picker aria-haspopup="dialog" aria-expanded={basePickerOpen} title="点击选择任意对比基准标签" bind:this={basePickerAnchor} onclick={openBasePicker}>自仓库起点<Icon name="chevron-down" size={11} /></button>{:else}自仓库起点{/if}{#if currentRange}<span class="tag-fact-muted">{` · ${currentRange.total} 个提交`}</span>{/if}
        </h3>
        {#if isCustomBase}
          <button type="button" class="tag-base-reset" data-tag-base-reset title="恢复默认的同系列上一标签对比" onclick={() => chooseBase({ mode: "auto" })}>恢复默认</button>
        {/if}
        {#if headOid}
          <span class="tag-range-stats" data-tag-range-stats>
            {#if currentFiles}
              <span class="tag-fact-muted">{currentFiles.list.length} 个文件</span>
              {#if fileTotals}<LineCounts stat={{ additions: fileTotals.additions, deletions: fileTotals.deletions }} />{/if}
              {#if fileTotals?.skipped || (!fileTotals && currentFiles.list.length)}<span class="tag-fact-muted" title="二进制或缺少行数统计的文件不计入增删行合计">{`（${fileTotals?.skipped ?? currentFiles.list.length} 个未计行数）`}</span>{/if}
            {:else if filesFailure}
              {#if filesFailure.code === "remote_unsupported"}
                <span class="tag-fact-muted" data-tag-stats-state="unsupported" title={failureText(filesFailure)}>文件统计不可用（远端组件不支持）</span>
              {:else}
                <span class="tag-fact-muted" data-tag-stats-state="error" title={filesFailure.message}>文件统计失败</span>
                <button type="button" class="btn btn-ghost btn-sm" data-tag-stats-retry title={readBlocked ? BUSY_REASON : "重新读取文件统计"} disabled={readBlocked} onclick={retryFiles}>重试</button>
              {/if}
            {:else if readBlocked}
              <span class="tag-fact-muted" data-tag-stats-state="blocked">文件统计暂不可读</span>
            {:else}
              <span class="tag-fact-muted" data-tag-stats-state="loading">正在统计文件…</span>
            {/if}
          </span>
        {/if}
      </div>

      <div class="tag-changes-controls">
        <div class="segmented tag-changes-tabs" role="tablist" aria-label="变更内容">
          <button type="button" role="tab" id="tag-tab-commits" aria-controls="tag-tabpanel" aria-selected={tab === "commits"} onclick={() => (tab = "commits")}>
            提交{#if currentRange}<span class="count">{currentRange.total}</span>{/if}
          </button>
          <button type="button" role="tab" id="tag-tab-files" aria-controls="tag-tabpanel" aria-selected={tab === "files"} onclick={() => (tab = "files")}>
            文件{#if currentFiles}<span class="count">{currentFiles.list.length}</span>{/if}
          </button>
        </div>
        {#if onCompare}
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            title={writing ? BUSY_REASON : effectiveBase ? `在对比窗口里查看 ${effectiveBase.name}..${tag.name}` : `${noPreviousReason}可对比`}
            disabled={writing || !effectiveBase}
            onclick={openFullCompare}
          ><Icon name="git-compare" size={13} />打开完整对比</button>
        {/if}
      </div>
    </div>

    <div class="tag-changes-body" role="tabpanel" id="tag-tabpanel" aria-labelledby={tab === "commits" ? "tag-tab-commits" : "tag-tab-files"}>
      {#if !headOid}
        <div class="empty compact"><strong>缺少该标签的目标提交号</strong></div>
      {:else if tab === "commits"}
        {#if rangeFailure && !currentRange}
          {@render failureBlock(rangeFailure, retryRange)}
        {:else if !currentRange}
          <div class="empty compact" data-tag-range-loading><span class="empty-icon"><span class="spinner"></span></span><strong>正在读取提交</strong></div>
        {:else if currentRange.total === 0}
          <div class="empty compact" data-tag-range-empty>
            <strong>{effectiveBase ? (isCustomBase ? "与所选基准标签指向同一提交" : "与上一个标签指向同一提交") : "没有提交"}</strong>
            {#if effectiveBase}<p>{tag.name} 和 {effectiveBase.name} 之间没有新的提交。</p>{/if}
          </div>
        {:else}
          <div class="tag-commits-toolbar">
            <div class="tag-commits-view" role="group" aria-label="提交展示方式">
              <button type="button" class="tag-sub-chip" data-commit-view="list" aria-pressed={commitView === "list"} onclick={() => (commitView = "list")}>时间序</button>
              <button type="button" class="tag-sub-chip" data-commit-view="grouped" aria-pressed={commitView === "grouped"} onclick={() => (commitView = "grouped")}>按类型分组</button>
            </div>
            {#if mergeCommitCount > 0}
              <button
                type="button"
                class="tag-sub-chip"
                data-hide-merges
                aria-pressed={hideMerges}
                title={hideMerges ? "显示合并提交" : `隐藏 ${mergeCommitCount} 条合并提交`}
                onclick={() => (hideMerges = !hideMerges)}
              >隐藏合并 ({mergeCommitCount})</button>
            {/if}
            <span class="spacer"></span>
            <button
              type="button"
              class="tag-sub-chip"
              data-copy-changelog
              title={visibleCommits.length === 0 ? "没有可复制的提交" : "复制当前区间的 Markdown 变更日志"}
              disabled={visibleCommits.length === 0}
              onclick={handleCopyChangelog}
            >
              <Icon name={changelogCopied ? "check" : "copy"} size={11} class={changelogCopied ? "tag-copied" : ""} />
              <span>{changelogCopied ? "已复制日志" : "复制日志"}</span>
            </button>
          </div>
          {#if visibleCommits.length === 0}
            <div class="empty compact">
              <strong>合并提交已隐藏</strong>
              <button type="button" class="btn btn-secondary btn-sm" onclick={() => (hideMerges = false)}>显示合并提交</button>
            </div>
          {:else if commitView === "grouped"}
            <div class="tag-commit-groups" data-tag-commit-groups>
              {#each groupedCommits as group (group.id)}
                <div class="tag-commit-group" data-commit-group={group.id}>
                  <div class="tcg-head">
                    <span class={`tcg-badge ${group.id}`}>{group.label}</span>
                    <span class="tcg-count">{group.commits.length}</span>
                  </div>
                  <ul class="tag-commit-list" aria-label={group.label}>
                    {#each group.commits as commit (commit.oid)}
                      {@render commitRow(commit)}
                    {/each}
                  </ul>
                </div>
              {/each}
            </div>
          {:else}
            <ul class="tag-commit-list" aria-label="区间内的提交">
              {#each visibleCommits as commit (commit.oid)}
                {@render commitRow(commit)}
              {/each}
            </ul>
          {/if}
          {#if rangeFailure}
            {@render failureBlock(rangeFailure, retryRange)}
          {:else if currentRange.hasMore}
            <div class="tag-load-more">
              <button type="button" class="btn btn-secondary btn-sm" aria-busy={loadingMore} title={readBlocked ? BUSY_REASON : rangeStale ? "正在刷新区间，稍后再加载" : undefined} disabled={readBlocked || rangeStale} onclick={loadMore}>
                {#if loadingMore}<span class="spinner"></span>{/if}加载更多（已显示 {currentRange.commits.length} / {currentRange.total}）
              </button>
            </div>
          {/if}
        {/if}
      {:else if filesFailure && !currentFiles}
        {@render failureBlock(filesFailure, retryFiles)}
      {:else if !currentFiles}
        <div class="empty compact" data-tag-files-loading><span class="empty-icon"><span class="spinner"></span></span><strong>正在读取文件</strong></div>
      {:else if currentFiles.list.length === 0}
        <div class="empty compact"><strong>没有文件改动</strong></div>
      {:else}
        <ul class="tag-file-list" aria-label="区间内改动的文件">
          {#each currentFiles.list as file (file.path)}
            {@const label = commitFileLabel(file.status)}
            {@const mark = statusMark(label)}
            {@const parts = splitPath(file.path)}
            <li class="tag-file-row" title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}>
              <span class={`st ${mark.tone}`} title={label}>{mark.letter}</span>
              <span class="tfr-path"><span class="tfr-name">{parts.name}</span>{#if parts.dir}<span class="tfr-dir">{parts.dir}</span>{/if}</span>
              <LineCounts stat={commitLineStat(file)} />
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </section>
</div>

{#snippet commitRow(commit: HistoryCommit)}
  <li>
    <button type="button" class="tag-commit-row" title={`在提交历史中查看 ${shortOid(commit.oid)}`} onclick={() => onOpenHistory(commit.oid)}>
      <code>{shortOid(commit.oid)}</code>
      <span class="tcr-summary">{commit.summary}</span>
      <span class="tcr-author">{commit.authorName}</span>
      <span class="tcr-time" title={formatAuthoredAt(commit.authoredAt)}>{relativeTime(commit.authoredAt)}</span>
      <span class="tcr-arrow" aria-hidden="true"><Icon name="chevron-right" size={13} /></span>
    </button>
  </li>
{/snippet}

{#snippet failureBlock(failure: AppFailure, retry: () => void)}
  <div class="empty compact" data-tag-range-error={failure.code}>
    <span class="empty-icon"><Icon name="alert-circle" size={20} /></span>
    <strong>{failure.code === "remote_unsupported" ? "远端组件不支持" : "读取失败"}</strong>
    <p>{failureText(failure)}</p>
    {#if failure.code !== "remote_unsupported"}
      <button type="button" class="btn btn-secondary btn-sm" title={readBlocked ? BUSY_REASON : undefined} disabled={readBlocked} onclick={retry}>重试</button>
    {/if}
  </div>
{/snippet}

{#if basePickerOpen && basePickerAnchor}
  <Popover
    anchor={basePickerAnchor}
    width={300}
    maxHeight={380}
    label="选择对比基准标签"
    placeholder="搜索基准标签或 Hash"
    searchLabel="搜索对比基准标签"
    bind:query={basePickerQuery}
    bind:active={basePickerActive}
    count={basePickerModel.flat.length}
    onChoose={(index) => {
      const targetItem = basePickerModel.flat[index];
      if (targetItem) chooseBase(targetItem.selection);
    }}
    onClose={() => (basePickerOpen = false)}
  >
    {#snippet list(listId)}
      <div class="tag-base-list" role="listbox" id={listId} aria-label="可选对比基准">
        {#each basePickerModel.groups as group (group.id)}
          {#if group.heading}
            <div class="tag-base-group-title">{group.heading}</div>
          {/if}
          {#each group.items as { item, index } (item.key)}
            <button
              type="button"
              id={`${listId}-${index}`}
              class="branch-option tag-base-option"
              class:active={index === basePickerActive}
              role="option"
              aria-selected={item.selected}
              onmousemove={() => (basePickerActive = index)}
              onclick={() => chooseBase(item.selection)}
            >
              <Icon name={item.icon} size={13} />
              <span class="tbo-main">
                <strong class:mono={item.mono}>{item.title}</strong>
                <small>{item.detail}</small>
              </span>
            </button>
          {/each}
        {/each}
        {#if basePickerModel.flat.length === 0}
          <div class="empty compact"><strong>没有匹配的标签</strong></div>
        {/if}
      </div>
    {/snippet}
  </Popover>
{/if}

{#if compareMenu}
  <ContextMenu
    request={compareMenu}
    returnFocus={compareReturn}
    onClose={() => {
      compareMenu = null;
      compareReturn = null;
    }}
  />
{/if}
