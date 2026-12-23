<script module lang="ts">
  import type { MergeMode, PullIntegration } from "../types";

  export type { MergeMode };

  /**
   * 分叉拉取（R2）：快进拉取因分叉失败后打开合并窗口时，由外壳经 MergeModal 提供。
   * preferred 是设置里的拉取方式（只作预选，仍需用户确认才执行）。
   */
  export interface DivergedPull {
    upstream: string;
    branch: string;
    preferred: PullIntegration;
  }

  export const DIVERGED_PULL_CONTEXT = Symbol("diverged-pull");
</script>

<script lang="ts">
  import { getContext } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type { BranchRecord, HistoryCommit, MergePreview, OpenedRepository } from "../types";
  import { BUSY_REASON, splitPath } from "../ui";
  import BranchPicker from "./BranchPicker.svelte";
  import Icon from "./Icon.svelte";
  import MergeReview from "./MergeReview.svelte";
  import SelectMenu from "./SelectMenu.svelte";

  /**
   * 合并第一步：选两个分支、看检查结论、决定方式。整页是一列居中的卡片，从上往下读就是要做的事：
   * ① 方向（来源 → 目标，可互换，常用组合一键填入）；② 检查结论（能不能合、会不会冲突、要带入多少）；
   * ③ 方式与说明（只在分叉时出现）。将带入的提交和文件明细默认收起，需要时再展开。
   * 主操作在宿主底栏，点下去的就是这里描述的那件事。
   */
  interface Props {
    opened: OpenedRepository;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    onFailure: (error: unknown) => void;
    onNotice?: (message: string) => void;
    branches: BranchRecord[];
    /** 主干分支，两个分支下拉框里用星标。 */
    mainBranches?: string[];
    current: string | null;
    source: string;
    target: string;
    mode: MergeMode;
    message: string;
    preview: MergePreview | null;
    previewing: boolean;
    previewError: string | null;
    blocked: boolean;
    onSource: (value: string) => void;
    onTarget: (value: string) => void;
    onSwap: () => void;
    onPick: (source: string, target: string) => void;
    onMode: (mode: MergeMode) => void;
    onMessage: (value: string) => void;
    onRecheck: () => void;
    onOpenStash: () => void;
    onOpenChanges?: () => void;
    /** 设置里的分支分组：两个分支选择器按它显示目录或平铺。 */
    branchGroups?: boolean;
  }

  let {
    opened,
    nextId,
    onGeneration,
    onFailure,
    onNotice,
    branches,
    mainBranches = [],
    current,
    source,
    target,
    mode,
    message,
    preview,
    previewing,
    previewError,
    blocked,
    onSource,
    onTarget,
    onSwap,
    onPick,
    onMode,
    onMessage,
    onRecheck,
    onOpenStash,
    onOpenChanges,
    branchGroups = true,
  }: Props = $props();

  /** 合并说明默认收成一行摘要：多数人用默认说明就好，需要时再展开改。 */
  let editingMessage = $state(false);

  /* ---------------- 分叉拉取：两侧提交与仓库配置提示 ---------------- */
  const divergedContext = getContext<(() => DivergedPull | null) | undefined>(DIVERGED_PULL_CONTEXT);
  let pull = $derived(divergedContext?.() ?? null);
  /** 只在方向仍是「上游 → 当前分支」时按分叉拉取展示；用户改了方向就回到普通合并。 */
  let pullActive = $derived(Boolean(pull && source === pull.upstream && target === pull.branch && current === pull.branch));
  type CommitSide = { commits: HistoryCommit[]; more: boolean; error: string | null; loading: boolean };
  const emptySide = (): CommitSide => ({ commits: [], more: false, error: null, loading: true });
  let incomingSide = $state<CommitSide>(emptySide());
  let localSide = $state<CommitSide>(emptySide());
  /** 仓库 `pull.rebase` 对应的方式；没有配置或读取失败时不标注。 */
  let configIntegration = $state<"merge" | "rebase" | null>(null);
  let pullKey = $derived(pullActive && pull ? `${opened.summary.path}\u0000${pull.upstream}\u0000${pull.branch}` : "");

  $effect(() => {
    const key = pullKey;
    if (!key) return;
    const path = opened.summary.path;
    const generation = opened.generation;
    let alive = true;
    incomingSide = emptySide();
    localSide = emptySide();
    configIntegration = null;
    const read = async (scope: "incoming" | "unpushed"): Promise<CommitSide> => {
      try {
        const page = await api.historyPage(path, "", 0, generation, nextId(), { scope });
        return { commits: page.commits, more: page.hasMore, error: null, loading: false };
      } catch (error) {
        return { commits: [], more: false, error: normalizeError(error).message, loading: false };
      }
    };
    void read("incoming").then((side) => { if (alive) incomingSide = side; });
    void read("unpushed").then((side) => { if (alive) localSide = side; });
    const readHint = async () => {
      try {
        const hint = await api.pullConfigHint(path, generation, nextId());
        if (alive) configIntegration = hint.integration;
      } catch {
        // 读不到配置只是少一个标注，不影响选择与执行。
        if (alive) configIntegration = null;
      }
    };
    void readHint();
    return () => {
      alive = false;
    };
  });

  let sourceRecord = $derived(branches.find((branch) => branch.name === source) ?? null);
  let swapReason = $derived(
    sourceRecord?.remote ? "来源是远程分支，不能作为合并目标" : !source || !target ? "先选择两端的分支" : null,
  );
  /** 默认基线分支：常见的主干名里第一个存在的本地分支。 */
  let base = $derived(
    ["main", "master", "develop", "dev", "trunk"].find((name) => branches.some((branch) => !branch.remote && branch.name === name)) ?? null,
  );
  let upstreamOfBase = $derived(
    base ? (branches.find((branch) => !branch.remote && branch.name === base)?.upstream ?? null) : null,
  );
  let suggestions = $derived.by(() => {
    const list: { source: string; target: string; title: string; hint: string }[] = [];
    if (!current) return list;
    if (base && base !== current) {
      list.push({ source: base, target: current, title: `用 ${base} 更新 ${current}`, hint: "把主干的新提交带进当前分支" });
      list.push({ source: current, target: base, title: `把 ${current} 合并到 ${base}`, hint: "功能完成后交付到主干" });
    }
    if (upstreamOfBase && base !== current && branches.some((branch) => branch.name === upstreamOfBase)) {
      list.push({ source: upstreamOfBase, target: current, title: `用 ${upstreamOfBase} 更新 ${current}`, hint: "直接取远程主干（以最近一次获取为准）" });
    }
    return list;
  });

  let ready = $derived(Boolean(preview && preview.source === source && preview.target === target));
  /** 目标上没有来源缺少的提交：可快进，同时也允许选择 --no-ff 强制合并提交或 Squash 压缩合并。 */
  let ffOnly = $derived(Boolean(ready && preview?.fastForward));
  /** 变基只改写当前分支：目标不是当前分支时这个选择不成立，不作为可选项。 */
  let rebaseReady = $derived(Boolean(current) && target === current);
  let hasContent = $derived(Boolean(ready && preview && preview.incoming > 0));
  let showMethod = $derived(Boolean(ready && preview && preview.incoming > 0 && preview.canStart));
  /** 每种结论只给一句“下一步”，底部主操作和当前选择是同一件事。 */
  let nextStep = $derived.by(() => {
    if (previewError) return "重试检查不会修改任何文件；检查通过前，底部主操作保持不可用。";
    if (!source || !target || !ready || !preview) return null;
    if (!preview.canStart) {
      return preview.blocker === "dirty" ? null : "按上面的原因调整选择；修正后会自动重新检查。";
    }
    if (mode === "squash") {
      return preview.conflictCheck === "conflicts"
        ? `开始后会尝试压缩合并，请先解决 ${preview.conflictPaths.length} 个文件中的冲突，再前往改动视图显式提交。`
        : `开始后会把 ${preview.source} 的净改动汇总到 ${preview.target} 的暂存区，不会自动创建提交，也不会推送。`;
    }
    if (ffOnly && mode === "ff-only") return `开始后会把 ${preview.target} 直接快进到 ${preview.source}，不产生合并记录，也不会推送。`;
    if (ffOnly && mode === "merge") return `开始后会强制创建保留双父节点的合并提交，不会推送。`;
    if (preview.conflictCheck === "conflicts") {
      return `开始后逐处解决 ${preview.conflictPaths.length} 个文件里的冲突，全部解决后才能完成。`;
    }
    if (preview.conflictCheck === "unknown") return "无法提前预测冲突；如果出现冲突，可以逐处处理或中止。";
    return "合并只写本地，不会推送。";
  });

  function blockerTitle(code: string | null): string {
    switch (code) {
      case "dirty":
        return "先处理本地改动";
      case "up_to_date":
        return "已经是最新，不需要合并";
      case "same":
        return "来源和目标是同一个分支";
      case "remote_target":
        return "只能合并到本地分支";
      case "detached":
        return "当前不在本地分支上";
      case "operation":
        return "仓库里有未完成的操作";
      default:
        return "暂时不能合并";
    }
  }

  /** 方向下面的一条提醒：会先切换分支最要紧，其次是来源只是远程跟踪分支。 */
  let barNote = $derived.by<{ tone: "info" | "muted"; text: string } | null>(() => {
    if (!source || !target) return null;
    if (mode === "rebase" && !ffOnly) return { tone: "muted", text: "变基只改写当前分支，不会切换" };
    if (target !== current) return { tone: "info", text: `开始时会先切换到 ${target}` };
    if (sourceRecord?.remote) return { tone: "muted", text: "来源是远程跟踪分支，以最近一次获取为准" };
    return null;
  });

  // 目标被换成别的分支时，变基选择不再适用：退回合并方式，而不是留下一个点不动的选项。
  function chooseTarget(value: string) {
    if (mode === "rebase" && value !== current) onMode("merge");
    onTarget(value);
  }

  function choosePair(from: string, into: string) {
    if (mode === "rebase" && into !== current) onMode("merge");
    onPick(from, into);
  }

  /** 常用组合收进一个下拉：当前方向在列表里标「当前」。 */
  let pairKey = $derived(`${source}\u0000${target}`);
  let suggestionOptions = $derived(
    suggestions.map((item) => ({
      value: `${item.source}\u0000${item.target}`,
      label: item.title,
      detail: item.hint,
      icon: "merge" as const,
      tag: item.source === source && item.target === target ? "当前" : undefined,
    })),
  );

  function pickSuggestion(value: string) {
    const item = suggestions.find((entry) => `${entry.source}\u0000${entry.target}` === value);
    if (item) choosePair(item.source, item.target);
  }

  function swapDirection() {
    if (mode === "rebase" && source !== current) onMode("merge");
    onSwap();
  }
</script>

<div class="merge-setup">
  <div class="ms-top">
    <!-- ① 方向：来源 → 目标排成一行，常用组合收进右侧下拉。 -->
    <section class="ms-bar" aria-label="合并方向">
      <div class="ms-end">
        <span class="ms-end-label" title="来源：带入改动的分支"><i class="ms-dot source" aria-hidden="true"></i>来源</span>
        <div class="ms-picker">
          <BranchPicker
            label="来源分支"
            size="md"
            {branches}
            value={source}
            {current}
            exclude={target}
            excludeReason="它已经是合并目标"
            disabled={blocked}
            {branchGroups}
            {mainBranches}
            onChange={onSource}
          />
        </div>
      </div>
      <button
        type="button"
        class="merge-swap"
        aria-label="交换来源和目标"
        title={swapReason ?? "交换方向"}
        disabled={blocked || Boolean(swapReason)}
        onclick={swapDirection}
      ><Icon name="arrow-right" size={14} class="ms-swap-arrow" /><Icon name="swap" size={14} class="ms-swap-icon" /></button>
      <div class="ms-end">
        <span class="ms-end-label" title={mode === "rebase" && !ffOnly ? "变基会改写这个分支" : "目标：合并到这个分支"}><i class="ms-dot target" aria-hidden="true"></i>{mode === "rebase" && !ffOnly ? "目标 · 改写" : "目标"}</span>
        <div class="ms-picker">
          <BranchPicker
            label="目标分支"
            size="md"
            {branches}
            value={target}
            {current}
            localOnly
            exclude={source}
            excludeReason="它已经是合并来源"
            disabled={blocked}
            {branchGroups}
            {mainBranches}
            onChange={chooseTarget}
          />
        </div>
      </div>
      {#if barNote}
        <span class={`merge-bar-note ${barNote.tone}`} title={barNote.text}><Icon name={barNote.tone === "info" ? "info" : "cloud"} size={12} /><span class="truncate">{barNote.text}</span></span>
      {/if}
      {#if suggestions.length > 0}
        <SelectMenu
          class="ms-quick"
          variant="chip"
          label="常用合并"
          icon="sparkle"
          text="常用"
          title="常用合并组合"
          value={pairKey}
          options={suggestionOptions}
          width={320}
          disabled={blocked}
          disabledReason={BUSY_REASON}
          onChange={pickSuggestion}
        />
      {/if}
    </section>

    <!-- ② 结论：一行说清能不能合、会不会冲突，数字跟在右侧。 -->
    <section class="ms-status merge-check" aria-label="合并预览" aria-busy={previewing}>
      {#if previewError}
        <div class="merge-verdict blocked">
          <span class="merge-verdict-icon"><Icon name="alert-circle" size={15} /></span>
          <div class="merge-verdict-copy">
            <strong>没有完成检查</strong>
            <p>{previewError}{#if nextStep}<span class="merge-next"> {nextStep}</span>{/if}</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={onRecheck}><Icon name="refresh" size={13} />重试</button>
        </div>
      {:else if !source || !target}
        <div class="merge-verdict idle">
          <span class="merge-verdict-icon"><Icon name="merge" size={15} /></span>
          <div class="merge-verdict-copy"><strong>选择两个分支</strong><p>选好后自动检查要带入的提交、文件和可能的冲突。</p></div>
        </div>
      {:else if !ready || !preview}
        <div class="merge-verdict idle">
          <span class="merge-verdict-icon"><span class="spinner"></span></span>
          <div class="merge-verdict-copy"><strong>正在检查 {source} → {target}</strong><p>只读检查，不会修改任何文件。</p></div>
        </div>
      {:else}
        {@const conflicts = preview.conflictCheck === "conflicts"}
        {@const tone = preview.canStart ? (conflicts ? "warn" : "ok") : preview.blocker === "up_to_date" ? "idle" : "blocked"}
        <div class={`merge-verdict ${tone}`} role="status">
          <span class="merge-verdict-icon">
            <Icon name={!preview.canStart ? (preview.blocker === "up_to_date" ? "check-circle" : "alert") : conflicts ? "alert" : "check-circle"} size={15} />
          </span>
          <div class="merge-verdict-copy">
            {#if !preview.canStart}
              <strong>{blockerTitle(preview.blocker)}</strong>
            {:else if conflicts}
              <strong>预计 {preview.conflictPaths.length} 个文件有冲突</strong>
            {:else if preview.conflictCheck === "unknown"}
              <strong>可以合并（无法提前预测冲突）</strong>
            {:else if ffOnly}
              <strong>可以快进，没有冲突</strong>
            {:else}
              <strong>可以合并，没有冲突</strong>
            {/if}
            <p>
              {preview.note}{#if nextStep}<span class="merge-next"> {nextStep}</span>{/if}{#if previewing}<span class="hint"> 正在按最新状态重新检查…</span>{/if}
            </p>
          </div>
          {#if previewing}<span class="spinner muted"></span>{/if}
          {#if preview.incoming > 0}
            <div class="ms-stats" aria-label={`将带入 ${preview.incoming} 个提交、${preview.filesTotal} 个文件`}>
              <span class="ms-stat" title={`来源分支 ${preview.source} 将带入 ${preview.incoming} 个提交`}><strong>{preview.incoming}</strong><span>个提交带入</span></span>
              <span class="ms-stat"><strong>{preview.filesTotal}</strong><span>个文件变化</span></span>
              <span class="ms-stat" class:warn={preview.conflictPaths.length > 0}><strong>{preview.conflictPaths.length}</strong><span>个可能冲突</span></span>
              {#if preview.outgoing > 0}
                <span class="ms-stat muted" title={`目标分支 ${preview.target} 自分叉以来独有 ${preview.outgoing} 个提交`}><strong>{preview.outgoing}</strong><span>个目标独有提交</span></span>
              {/if}
            </div>
          {/if}
        </div>

        {#if conflicts && preview.canStart && preview.conflictPaths.length > 0}
          <div class="ms-conflict-row">
            <span class="ms-row-label">可能冲突</span>
            <ul class="ms-conflicts" aria-label="预计冲突的文件">
              {#each preview.conflictPaths.slice(0, 6) as path (path)}
                {@const parts = splitPath(path)}
                <li title={path}><Icon name="alert" size={11} /><span class="ms-conflict-name">{parts.name}</span></li>
              {/each}
              {#if preview.conflictPaths.length > 6}<li class="ms-conflicts-more">还有 {preview.conflictPaths.length - 6} 个</li>{/if}
            </ul>
          </div>
        {/if}

        {#if preview.blocker === "dirty"}
          <div class="merge-dirty">
            <ul class="merge-dirty-list" aria-label="本地改动">
              {#each preview.localPaths as path (path)}<li title={path}><Icon name="file-diff" size={12} />{path}</li>{/each}
            </ul>
            <div class="merge-dirty-actions">
              <button type="button" class="btn btn-primary btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={onOpenChanges ?? onOpenStash}><Icon name="commit" size={13} />去提交改动</button>
              <button type="button" class="btn btn-secondary btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={onOpenStash}><Icon name="archive" size={13} />临时保存</button>
              <span class="spacer"></span>
              <button type="button" class="btn btn-ghost btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={onRecheck}><Icon name="refresh" size={13} />处理后重新检查</button>
            </div>
            <p class="merge-dirty-note">未跟踪的新文件不会阻止合并；只有已跟踪文件的未提交改动需要先处理。</p>
          </div>
        {/if}
      {/if}
    </section>

    <!-- ③ 方式与说明：快进与分叉均提供完整模式选择（--no-ff / Squash / 快进或变基）。 -->
    {#if showMethod && preview}
      <section class="ms-method" aria-label="合并方式与说明">
        <span class="ms-row-label">方式</span>
        <div class="ms-seg" role="radiogroup" aria-label="方式">
          {#if ffOnly}
            <button
              type="button"
              role="radio"
              aria-checked={mode === "ff-only"}
              data-merge-mode="ff-only"
              title={blocked ? BUSY_REASON : `直接把 ${preview.target} 快进到 ${preview.source}，不产生合并提交`}
              disabled={blocked}
              onclick={() => onMode("ff-only")}
            >
              快进<span class="merge-mode-tag">推荐</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "merge"}
              data-merge-mode="merge"
              title={blocked ? BUSY_REASON : "强制创建保留双父节点的合并提交（git merge --no-ff）"}
              disabled={blocked}
              onclick={() => onMode("merge")}
            >
              强制创建合并提交
            </button>
          {:else}
            <button type="button" role="radio" aria-checked={mode === "merge"} data-pull-option="merge" data-merge-mode="merge" title={blocked ? BUSY_REASON : "保留两边的历史，多一条合并记录"} disabled={blocked} onclick={() => onMode("merge")}>
              {pullActive ? "合并上游（创建合并提交）" : "创建合并提交"}{#if !pullActive}<span class="merge-mode-tag">推荐</span>{/if}
              {#if pullActive && configIntegration === "merge"}<span class="pd-tag" data-pull-config>与仓库配置一致</span>{/if}
            </button>
            <button type="button" role="radio" aria-checked={mode === "rebase"} aria-label={pullActive ? "变基到上游" : "变基"} data-pull-option="rebase" data-merge-mode="rebase" title={blocked ? BUSY_REASON : rebaseReady ? "把当前分支的提交接到来源之后，历史保持一条直线，会改写当前分支" : `变基只改写当前分支，请先把目标设为当前分支${current ? `（${current}）` : ""}`} disabled={blocked || !rebaseReady} onclick={() => onMode("rebase")}>
              {pullActive ? "变基到上游" : "变基"}
              {#if pullActive && configIntegration === "rebase"}<span class="pd-tag" data-pull-config>与仓库配置一致</span>{/if}
            </button>
          {/if}
          <button
            type="button"
            role="radio"
            aria-checked={mode === "squash"}
            data-merge-mode="squash"
            title={blocked ? BUSY_REASON : "压缩合并（Squash）：将来源分支的净改动汇总到当前分支的暂存区，不自动创建提交，也不记录合并父指针"}
            disabled={blocked}
            onclick={() => onMode("squash")}
          >
            压缩合并
          </button>
        </div>
        {#if mode === "ff-only" && ffOnly}
          <span class="merge-options-ff"><Icon name="arrow-right" size={13} />快进：直接前移 {preview.target}，不产生合并记录</span>
        {:else if mode === "squash"}
          <p class="merge-mode-note" data-squash-note title="压缩合并会将来源分支的净改动汇总到暂存区，不会自动创建提交，也不记录合并父指针，确认后回到改动视图审核并显式提交。">
            <Icon name="info" size={13} /><span>将来源分支的净改动汇总到当前分支暂存区，不会自动创建提交，也不记录合并父指针；确认后回到改动视图审核并显式提交。</span>
          </p>
        {:else if mode === "rebase" && !ffOnly}
          <p class="merge-mode-note warn" title={`将改写当前分支上尚未进入 ${source} 的提交。远程不会改变，也不会推送。`}>
            <Icon name="alert" size={13} /><span class="truncate">将改写当前分支上尚未进入 {source} 的提交，不会推送。</span>
          </p>
        {:else}
          <span class="ms-row-label">说明</span>
          <div class="ms-message">
            {#if editingMessage}
              <!-- svelte-ignore a11y_autofocus -->
              <input class="input" aria-label="合并说明" value={message} autofocus title={blocked ? BUSY_REASON : undefined} disabled={blocked} oninput={(event) => onMessage((event.currentTarget as HTMLInputElement).value)} onkeydown={(event) => { if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); event.stopPropagation(); editingMessage = false; } }} onblur={() => (editingMessage = false)} />
            {:else}
              <button type="button" class="merge-message-preview" aria-label="编辑合并说明" disabled={blocked} title={blocked ? BUSY_REASON : `${message}\n点击编辑合并说明`} onclick={() => (editingMessage = true)}>
                <code>{message || "（空）"}</code><Icon name="pencil" size={12} />
              </button>
            {/if}
          </div>
        {/if}
      </section>
    {/if}

    <!-- 分叉拉取：两侧各自的提交，帮助决定变基还是合并；不点底部确认就不会执行。 -->
    {#if pullActive && pull}
      <section class="ms-diverged" aria-label="分叉拉取" data-diverged-pull>
        <p class="merge-mode-note" data-diverged-note>
          <Icon name="info" size={13} /><span>本地与 {pull.upstream} 已分叉。已按设置预选「{pull.preferred === "rebase" ? "变基到上游" : "合并上游"}」，点底部按钮确认后才会执行，当前分支现在没有移动。</span>
        </p>
        <div class="pd-columns">
          {@render commitSide("将带入的上游提交", incomingSide, "incoming")}
          {@render commitSide(mode === "rebase" ? "将重放的本地提交" : "本地独有的提交", localSide, "local")}
        </div>
      </section>
    {/if}
  </div>

  {#snippet commitSide(label: string, side: CommitSide, kind: string)}
    <div class="pd-section" role="group" aria-label={label} data-pull-side={kind}>
      <span class="ms-row-label">{label}{#if !side.loading && !side.error}（{side.more ? `至少 ${side.commits.length}` : side.commits.length}）{/if}</span>
      {#if side.loading}
        <span class="hint"><span class="spinner muted"></span> 正在读取…</span>
      {:else if side.error}
        <span class="hint" role="alert">{side.error}</span>
      {:else if side.commits.length === 0}
        <span class="hint">没有。</span>
      {:else}
        <ul class="fp-list">
          {#each side.commits as commit (commit.oid)}
            <li class="fp-row" title={`${commit.oid}\n${commit.summary}`}>
              <code class="fp-oid">{shortOid(commit.oid)}</code>
              <span class="fp-summary truncate">{commit.summary || "（无说明）"}</span>
              <span class="fp-meta">{commit.authorName}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/snippet}

  <!-- ④ 改动明细：占满剩下的空间，逐个文件、逐个提交对照。 -->
  {#if hasContent && preview}
    <div class="ms-review" id="merge-setup-details">
      <MergeReview {opened} {preview} disabled={blocked} {nextId} {onGeneration} {onFailure} {onNotice} />
    </div>
  {:else}
    <div class="ms-review-empty">
      <div class="empty compact">
        <span class="empty-icon"><Icon name="file-diff" size={22} /></span>
        {#if ready && preview && preview.incoming === 0}
          <strong>没有要带入的改动</strong><p>换一个来源分支，或者先获取远程的新提交。</p>
        {:else}
          <strong>这里会逐个文件对照将带入的改动</strong><p>选好两个分支并完成检查后显示。</p>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  /* 上下结构：顶部一块决策区（方向 / 结论 / 方式），下面整块留给改动明细，整页不用滚动。 */
  :global(.mp-scroll:has(> .merge-setup)) { display: flex; flex-direction: column; }
  .merge-setup {
    container-type: inline-size;
    container-name: merge-setup;
    flex: 1 0 auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    min-height: 0;
    padding: var(--space-12) var(--space-16) var(--space-16);
  }
  .ms-top {
    flex: none;
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-lg);
    background: var(--surface);
    box-shadow: var(--shadow-sm), inset 0 0 0 1px var(--border);
    min-width: 0;
  }
  .ms-top > section + section { border-top: 1px solid var(--border); }
  .ms-diverged { display: flex; flex-direction: column; min-width: 0; }
  .ms-diverged > .merge-mode-note { margin: 0; padding: var(--space-8) var(--space-16) 0; align-items: center; }

  /* ① 方向条 */
  .ms-bar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-8) var(--space-12); padding: var(--space-12) var(--space-16); min-width: 0; }
  .ms-end { display: flex; align-items: center; gap: var(--space-8); flex: 0 1 340px; min-width: 200px; }
  .ms-end-label { flex: none; display: inline-flex; align-items: center; gap: var(--space-6); color: var(--fg-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); white-space: nowrap; }
  .ms-dot { width: var(--space-8); height: var(--space-8); border-radius: 50%; background: var(--purple); box-shadow: 0 0 0 3px var(--purple-soft); }
  .ms-dot.target { background: var(--info-text); box-shadow: 0 0 0 3px var(--info-soft); }
  .ms-picker { flex: 1; min-width: 0; }
  .ms-bar .merge-swap { width: var(--control-h-30); height: var(--control-h-30); }
  .ms-bar .merge-swap:hover:not(:disabled) { transform: none; }
  /* 平时显示方向箭头，悬停 / 聚焦时换成交换图标，提示可以互换。 */
  .ms-bar .merge-swap :global(.ms-swap-icon) { display: none; }
  .ms-bar .merge-swap:is(:hover, :focus-visible):not(:disabled) :global(.ms-swap-icon) { display: block; }
  .ms-bar .merge-swap:is(:hover, :focus-visible):not(:disabled) :global(.ms-swap-arrow) { display: none; }
  .ms-bar :global(.ms-quick) { margin-left: auto; }

  /* ② 结论条：整行着色，数字靠右 */
  .ms-status { display: flex; flex-direction: column; gap: 0; min-width: 0; }
  .ms-status .merge-verdict { border-radius: 0; box-shadow: none; padding: var(--space-12) var(--space-16); gap: var(--space-12); }
  .ms-top > .ms-status:last-child .merge-verdict { border-radius: 0 0 var(--radius-lg) var(--radius-lg); }
  .ms-status .merge-verdict-copy { flex-direction: column; align-items: flex-start; gap: var(--space-2); }
  .ms-status .merge-verdict p { flex: none; font-size: var(--text-xs); }
  .ms-stats { flex: none; display: flex; align-items: center; gap: var(--space-6); }
  .ms-stat { display: inline-flex; align-items: baseline; gap: var(--space-4); height: var(--control-h-30); padding: 0 var(--space-12); border-radius: var(--radius); background: var(--surface-2); box-shadow: inset 0 0 0 1px var(--border); color: var(--fg-muted); font-size: var(--text-xs); line-height: var(--control-h-30); white-space: nowrap; }
  .ms-stat strong { color: var(--fg); font-size: var(--text-md); font-weight: var(--weight-semibold); font-variant-numeric: tabular-nums; }
  .ms-stat.warn strong { color: var(--warning-text); }
  .ms-stat.muted strong { color: var(--fg-muted); }
  .ms-row-label { flex: none; color: var(--fg-subtle); font-size: var(--text-xs); white-space: nowrap; }
  .ms-conflict-row { display: flex; align-items: center; gap: var(--space-8); padding: var(--space-8) var(--space-16); border-top: 1px solid var(--border); min-width: 0; }
  .ms-conflicts { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-4); margin: 0; padding: 0; list-style: none; min-width: 0; }
  .ms-conflicts li { display: inline-flex; align-items: center; gap: var(--space-4); height: var(--control-h-22); padding: 0 var(--space-8); border-radius: var(--radius-pill); background: var(--warning-soft); color: var(--warning-text); font-size: var(--text-xs); max-width: 240px; }
  .ms-conflicts li > :global(.icon) { flex: none; }
  .ms-conflict-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); }
  .ms-conflicts li.ms-conflicts-more { background: none; color: var(--fg-subtle); }
  .ms-status .merge-dirty { margin: 0 var(--space-16) var(--space-12); }

  /* ③ 方式与说明：分段按钮 + 一行说明 */
  .ms-method { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-12); padding: var(--space-8) var(--space-16); min-height: var(--control-h-44); min-width: 0; }
  .ms-seg { flex: none; display: inline-flex; padding: var(--space-2); gap: var(--space-2); border-radius: var(--radius); background: var(--surface-3); }
  .ms-seg button { display: inline-flex; align-items: center; height: var(--control-height-sm); padding: 0 var(--space-12); border-radius: var(--radius-sm); color: var(--fg-muted); font-size: var(--text-sm); font-weight: var(--weight-medium); white-space: nowrap; transition: var(--transition-colors), box-shadow var(--duration-fast) var(--ease); }
  .ms-seg button:hover:not(:disabled) { color: var(--fg); }
  .ms-seg button:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  .ms-seg button[aria-checked="true"] { background: var(--segmented-active-bg); color: var(--fg); box-shadow: var(--segmented-active-shadow); }
  .ms-seg button:disabled { opacity: var(--opacity-disabled); cursor: not-allowed; }
  .ms-seg .merge-mode-tag { line-height: var(--control-h-16); }
  .ms-method .merge-mode-note { flex: 1; min-width: 0; align-items: center; }
  .ms-method .merge-mode-note > :global(.icon) { margin-top: 0; }
  .ms-message { flex: 1; display: flex; align-items: center; min-width: 0; }
  .ms-message .merge-message-preview { display: inline-flex; align-items: center; gap: var(--space-8); max-width: 100%; height: var(--control-h-28); padding: 0 var(--space-8); margin-left: calc(var(--space-8) * -1); border-radius: var(--radius-sm); transition: var(--transition-colors); }
  .ms-message .merge-message-preview code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ms-message .merge-message-preview :global(.icon) { flex: none; color: var(--fg-subtle); }
  .ms-message .merge-message-preview:hover:not(:disabled) { background: var(--hover); }
  .ms-message .merge-message-preview:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  .ms-message .input { flex: 1; min-width: 0; height: var(--control-h-28); font-family: var(--mono); font-size: var(--text-sm); }

  /* ④ 改动明细 */
  .ms-review { flex: 1 1 0; display: flex; min-height: 360px; min-width: 0; }
  .ms-review > :global(.merge-review) { flex: 1; min-height: 0; }
  .ms-review-empty { flex: 1 1 0; display: grid; place-items: center; min-height: 200px; border-radius: var(--radius-lg); border: 1px dashed var(--border); color: var(--fg-muted); }

  @container merge-setup (max-width: 820px) {
    .ms-end { flex: 1 1 100%; }
    .ms-bar .merge-swap { transform: rotate(90deg); }
    .ms-status .merge-verdict { flex-wrap: wrap; }
    .ms-stats { flex-wrap: wrap; }
    .ms-method { flex-wrap: wrap; }
  }
</style>
