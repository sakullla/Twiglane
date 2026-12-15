<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import * as apiModule from "../api";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "../diff-prefs.svelte";
  import { normalizeError } from "../errors";
  import { commitFileLabel, shortOid } from "../history";
  import { parseTagIdentity, tagRowSummary } from "../tags";
  import type { IconName } from "../icons";
  import { LatestReadQueue } from "../latest-read";
  import type {
    AutolinkRule,
    BranchListing,
    BranchRecord,
    CommitFileChange,
    CompareRef,
    CompareRefKind,
    DiffAlgorithm,
    DiffHunk,
    DiffResponse,
    OpenedRepository,
    TagRecord,
    TagState,
  } from "../types";
  import { splitPath, statusMark, type FileNavState } from "../ui";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import { EXTERNAL_TOOL_REMOTE_REASON, type ExternalToolContext, type ExternalToolRequest } from "../external-tools";
  import { copyPathEntries, externalToolMenuEntries, joinMenuGroups, openTargetsMenuEntries, repoAbsolutePath } from "../menu-helpers";
  import AutolinkText from "./AutolinkText.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import DiffView from "./DiffView.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import Popover from "./Popover.svelte";

  /**
   * 独立分支/引用只读对比弹窗（R4）：
   * - 复用现有 `api.compareFiles` 与 `api.compareFileDiff`（本机与远端 SSH 均已打通）；
   * - 支持本地分支、远程分支与标签选择及一键互换对比方向；
   * - 全程严格只读：不修改工作区、暂存区、当前分支或 HEAD，不发起网络请求；
   * - 互斥呈现空仓、引用加载失败、未选全、缺失 targetOid、同提交、0 文件差异、读取失败与正常差异。
   */
  interface Props {
    opened: OpenedRepository;
    /** 预选基线引用；缺省时默认取当前分支或游离 HEAD。 */
    initialBase?: CompareRef | null;
    /** 预选目标引用（例如从分支/标签菜单点「与当前分支对比」传入）。 */
    initialHead?: CompareRef | null;
    disabled?: boolean;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    onFailure?: (error: unknown) => void;
    /** 复制文字（Patch / 路径 / 代码行）：接入外壳统一剪贴板与 toast 反馈。 */
    onCopyText?: (text: string, what: string) => void;
    /** R11 在独立审阅工作台打开当前对比范围。 */
    onOpenReview?: (base: CompareRef, head: CompareRef) => void;
    /** R5 查看选中行历史（git log -L）。 */
    onLineHistory?: (path: string, startLine: number, endLine: number, rev: string | null) => void;
    /** 关闭按钮文案：从「分支与标签」打开时可传「返回分支与标签」。 */
    closeLabel?: string;
    /** 关闭后焦点去处（命令面板或上层入口打开时传入）。 */
    returnFocus?: HTMLElement | null;
    onClose: () => void;
    /**
     * R14 用外部对比工具查看两个版本：请求带 oldRev=基线提交、newRev=目标提交与所选工具，
     * 外壳补上 repoPath 后调用 api.openExternalTool（仅本地仓库）。
     */
    onExternalTool?: (request: ExternalToolRequest) => void;
    externalTools?: ExternalToolContext | null;
    externalDiffDisabledReason?: string | null;
    /** R5：提交说明自动链接规则（按仓库配置，只读外链渲染）。 */
    autolinkRules?: readonly AutolinkRule[];
    /** R2：受控 Diff 算法（来自设置 → 仓库，默认 myers）。 */
    diffAlgorithm?: DiffAlgorithm;
  }

  let {
    opened,
    initialBase = null,
    initialHead = null,
    disabled = false,
    nextId,
    onGeneration,
    onFailure,
    onCopyText,
    onOpenReview,
    onLineHistory,
    closeLabel,
    returnFocus = null,
    onClose,
    onExternalTool,
    externalTools = null,
    externalDiffDisabledReason = null,
    autolinkRules = [],
    diffAlgorithm = "myers",
  }: Props = $props();

  const { api } = apiModule;
  const REMOTE_DIFF_UPGRADE_HINT = "远端组件版本过旧，请升级后使用";

  function hasRemoteFeature(repo: string, feature: string): boolean {
    try {
      return typeof apiModule.remoteHasFeature === "function"
        ? apiModule.remoteHasFeature(repo, feature)
        : true;
    } catch {
      return true;
    }
  }

  let diffOptionsSupported = $derived(hasRemoteFeature(opened.summary.path, "diff_options"));
  let diffContextDisabledReason = $derived(
    isRemoteRepositoryKey(opened.summary.path) && !diffOptionsSupported ? REMOTE_DIFF_UPGRADE_HINT : null,
  );
  let effectiveContext = $derived<number | undefined>(
    diffOptionsSupported && diffPrefs.contextLines !== DEFAULT_CONTEXT_LINES ? diffPrefs.contextLines : undefined,
  );
  let effectiveAlgorithm = $derived<DiffAlgorithm | undefined>(
    diffOptionsSupported && diffAlgorithm !== "myers" ? diffAlgorithm : undefined,
  );

  function callCompareFileDiff(
    repo: string,
    baseOid: string,
    headOid: string,
    relative: string,
    generation: number,
    offset: number,
    limit: number,
    context: number | undefined,
    asText: boolean,
    algorithm: DiffAlgorithm | undefined,
  ): Promise<DiffResponse> {
    const requestId = nextId();
    if (algorithm !== undefined) {
      return api.compareFileDiff(repo, baseOid, headOid, relative, generation, requestId, offset, limit, context, asText ? true : undefined, algorithm);
    }
    if (asText) {
      return api.compareFileDiff(repo, baseOid, headOid, relative, generation, requestId, offset, limit, context, true);
    }
    if (context !== undefined) {
      return api.compareFileDiff(repo, baseOid, headOid, relative, generation, requestId, offset, limit, context);
    }
    return api.compareFileDiff(repo, baseOid, headOid, relative, generation, requestId, offset, limit);
  }

  /* ---- R14 外部对比：文件行右键（或菜单键 / Shift+F10）与差异区「更多」共用同一组入口 ---- */
  let fileMenu = $state<ContextMenuRequest | null>(null);
  let externalDiffReason = $derived(
    externalDiffDisabledReason ?? (isRemoteRepositoryKey(opened.summary.path) ? EXTERNAL_TOOL_REMOTE_REASON : null),
  );

  function openExternalDiff(file: CommitFileChange, toolId: string | null): void {
    const oldRev = baseRef?.oid ?? null;
    const newRev = headRef?.oid ?? null;
    if (!onExternalTool || !oldRev || !newRev) return;
    onExternalTool({
      kind: "diffTool",
      relativePath: file.path,
      originalPath: file.originalPath ?? null,
      oldRev,
      newRev,
      toolId,
    });
  }

  async function copyFileText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 剪贴板不可用时静默忽略。
    }
  }

  function openFileMenu(file: CommitFileChange, point: { x: number; y: number }): void {
    const remoteRepo = isRemoteRepositoryKey(opened.summary.path);
    const rootPath = opened.summary.remotePath ?? opened.summary.path;
    const diffGroup: ContextMenuEntry[] = onExternalTool
      ? externalToolMenuEntries(externalTools, {
          kind: "diffTool",
          id: "compare-external-diff",
          fallbackLabel: "用外部对比工具查看",
          disabledReason: externalDiffReason ?? (!baseRef?.oid || !headRef?.oid ? MISSING_OID_REASON : null),
          run: (toolId) => openExternalDiff(file, toolId),
        })
      : [];
    const openAndCopyGroup: ContextMenuEntry[] = [
      ...openTargetsMenuEntries({
        context: externalTools,
        target: "file",
        remote: remoteRepo,
        onReveal: !remoteRepo && typeof api.revealPath === "function"
          ? () => void api.revealPath(opened.summary.path, file.path).catch(() => {})
          : null,
      }),
      ...copyPathEntries({
        onCopyRelative: () => void copyFileText(file.path),
        onCopyAbsolute: () => void copyFileText(repoAbsolutePath(rootPath, file.path)),
        onCopyName: () => void copyFileText(splitPath(file.path).name),
      }),
    ];
    const entries = joinMenuGroups(diffGroup, openAndCopyGroup);
    if (entries.length === 0) return;
    fileMenu = { x: point.x, y: point.y, entries, label: `${splitPath(file.path).name} 的操作` };
  }

  interface CompareCandidate {
    key: string;
    kind: CompareRefKind;
    name: string;
    oid: string | null;
    current: boolean;
    disabledReason: string | null;
    detail?: string;
  }

  type CompareViewState =
    | "empty-repo"
    | "refs-error"
    | "refs-loading"
    | "pick-refs"
    | "missing-oid"
    | "same-commit"
    | "files-error"
    | "files-loading"
    | "zero-diff"
    | "ready";

  const MISSING_OID_REASON = "缺少目标提交号（targetOid），无法用于对比";

  function defaultCurrentRef(repo: OpenedRepository): CompareRef | null {
    const branch = repo.snapshot.branch;
    if (branch.unborn || !branch.headOid) return null;
    if (branch.detached || !branch.name) {
      return { kind: "head", name: "HEAD", oid: branch.headOid };
    }
    return { kind: "local", name: branch.name, oid: branch.headOid };
  }

  function refKey(ref: Pick<CompareRef, "kind" | "name">): string {
    return `${ref.kind}:${ref.name}`;
  }

  function iconForKind(kind: CompareRefKind): IconName {
    if (kind === "remote") return "cloud";
    if (kind === "tag") return "tag";
    if (kind === "head" || kind === "commit") return "commit";
    return "branch";
  }

  function kindLabel(kind: CompareRefKind): string {
    if (kind === "remote") return "远程分支";
    if (kind === "tag") return "标签";
    if (kind === "head") return "当前提交";
    if (kind === "commit") return "提交";
    return "本地分支";
  }

  let mounted = true;
  const filesReads = new LatestReadQueue();
  const diffReads = new LatestReadQueue();
  onDestroy(() => {
    mounted = false;
    filesReads.close();
    diffReads.close();
  });

  let currentGeneration = $state(untrack(() => opened.generation));
  let trackedRepo = untrack(() => opened.summary.path);

  function adoptGeneration(next: number) {
    if (next > currentGeneration) currentGeneration = next;
    onGeneration(next);
  }

  $effect(() => {
    const repoPath = opened.summary.path;
    const gen = opened.generation;
    untrack(() => {
      if (repoPath !== trackedRepo) {
        trackedRepo = repoPath;
        currentGeneration = gen;
        baseRef = defaultCurrentRef(opened);
        headRef = null;
        openPicker = null;
        fileFilter = "";
        selectedPath = null;
        refsRetryNonce += 1;
      } else if (gen > currentGeneration) {
        currentGeneration = gen;
      }
    });
  });

  /* ---------- 候选引用（本地分支 / 远程分支 / 标签） ---------- */

  let baseRef = $state<CompareRef | null>(untrack(() => initialBase ?? defaultCurrentRef(opened)));
  let headRef = $state<CompareRef | null>(untrack(() => initialHead ?? null));
  let branches = $state.raw<BranchRecord[]>([]);
  let tags = $state.raw<TagRecord[]>([]);
  let refsLoading = $state(false);
  let refsLoaded = $state(false);
  let refsError = $state<string | null>(null);
  let tagWarning = $state<string | null>(null);
  let refsRetryNonce = $state(0);
  let refsToken = 0;

  let candidates = $derived.by<CompareCandidate[]>(() => {
    const items: CompareCandidate[] = [];
    const branch = opened.snapshot.branch;
    if (!branch.unborn && branch.detached && branch.headOid) {
      items.push({
        key: "head:HEAD",
        kind: "head",
        name: "HEAD",
        oid: branch.headOid,
        current: true,
        disabledReason: null,
        detail: "游离 HEAD",
      });
    }
    const localBranches = branches
      .filter((item) => !item.remote)
      .sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
    for (const item of localBranches) {
      const oid = item.targetOid || (item.current ? branch.headOid : null) || null;
      items.push({
        key: `local:${item.name}`,
        kind: "local",
        name: item.name,
        oid,
        current: item.current,
        disabledReason: oid ? null : MISSING_OID_REASON,
      });
    }
    const remoteBranches = branches
      .filter((item) => item.remote && !item.name.endsWith("/HEAD"))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const item of remoteBranches) {
      const oid = item.targetOid || null;
      items.push({
        key: `remote:${item.name}`,
        kind: "remote",
        name: item.name,
        oid,
        current: false,
        disabledReason: oid ? null : MISSING_OID_REASON,
      });
    }
    for (const tag of tags) {
      const oid = tag.targetOid || null;
      const summary = tagRowSummary(tag);
      items.push({
        key: `tag:${tag.name}`,
        kind: "tag",
        name: tag.name,
        oid,
        current: false,
        disabledReason: oid ? null : MISSING_OID_REASON,
        detail: summary.text || undefined,
      });
    }
    return items;
  });

  async function readBranchList(repo: string): Promise<BranchListing> {
    try {
      const result = await api.branchList(repo, currentGeneration, nextId());
      if (result.generation > currentGeneration) adoptGeneration(result.generation);
      return result;
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined || !mounted || opened.summary.path !== repo) {
        throw failure;
      }
      adoptGeneration(failure.generation);
      const retry = await api.branchList(repo, failure.generation, nextId());
      if (retry.generation > currentGeneration) adoptGeneration(retry.generation);
      return retry;
    }
  }

  async function readTagList(repo: string): Promise<TagState | null> {
    if (typeof api.tagState !== "function") return null;
    try {
      const result = await api.tagState(repo, currentGeneration, nextId());
      if (result.generation > currentGeneration) adoptGeneration(result.generation);
      return result;
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined || !mounted || opened.summary.path !== repo) {
        throw failure;
      }
      adoptGeneration(failure.generation);
      const retry = await api.tagState(repo, failure.generation, nextId());
      if (retry.generation > currentGeneration) adoptGeneration(retry.generation);
      return retry;
    }
  }

  function reconcileSelectedRefs(list: CompareCandidate[]): boolean {
    const byKey = new Map(list.map((item) => [item.key, item]));
    let changed = false;
    if (baseRef) {
      const matched = byKey.get(refKey(baseRef));
      if (matched?.oid && matched.oid !== baseRef.oid) {
        baseRef = { ...baseRef, oid: matched.oid };
        changed = true;
      }
    }
    if (headRef) {
      const matched = byKey.get(refKey(headRef));
      if (matched?.oid && matched.oid !== headRef.oid) {
        headRef = { ...headRef, oid: matched.oid };
        changed = true;
      }
    }
    return changed;
  }

  async function loadRefs(forceCompare = false) {
    const repo = opened.summary.path;
    const mine = ++refsToken;
    refsLoading = true;
    refsError = null;
    tagWarning = null;
    try {
      const [branchOutcome, tagOutcome] = await Promise.allSettled([readBranchList(repo), readTagList(repo)]);
      if (!mounted || mine !== refsToken || opened.summary.path !== repo) return;
      if (branchOutcome.status === "rejected" && tagOutcome.status === "rejected") {
        refsError = normalizeError(branchOutcome.reason).message;
        refsLoaded = false;
        return;
      }
      if (branchOutcome.status === "rejected") {
        refsError = normalizeError(branchOutcome.reason).message;
        branches = [];
      } else {
        branches = branchOutcome.value?.branches ?? [];
      }
      if (tagOutcome.status === "rejected") {
        tagWarning = `标签读取失败：${normalizeError(tagOutcome.reason).message}`;
        tags = [];
      } else {
        tags = tagOutcome.value?.tags ?? [];
      }
      refsLoaded = true;
      await tick();
      if (!mounted || mine !== refsToken || opened.summary.path !== repo) return;
      const changed = reconcileSelectedRefs(candidates);
      if (forceCompare && !changed && baseRef?.oid && headRef?.oid && baseRef.oid !== headRef.oid) {
        compareRetryNonce += 1;
      }
    } finally {
      if (mounted && mine === refsToken) refsLoading = false;
    }
  }

  onMount(() => {
    void loadRefs();
  });

  $effect(() => {
    const nonce = refsRetryNonce;
    if (nonce === 0) return;
    untrack(() => {
      void loadRefs();
    });
  });

  /* ---------- 基线 / 目标引用选择弹层 ---------- */

  let openPicker = $state<"base" | "head" | null>(null);
  let pickerQuery = $state("");
  let pickerActive = $state(0);
  let resolvingRevision = $state(false);
  let resolveError = $state<string | null>(null);
  let baseTrigger = $state<HTMLButtonElement | null>(null);
  let headTrigger = $state<HTMLButtonElement | null>(null);

  let pickerGroups = $derived.by(() => {
    const needle = pickerQuery.trim().toLowerCase();
    const matched = needle
      ? candidates.filter(
          (item) =>
            item.name.toLowerCase().includes(needle) ||
            (item.oid?.toLowerCase().startsWith(needle) ?? false) ||
            (item.detail?.toLowerCase().includes(needle) ?? false),
        )
      : candidates;
    const local = matched.filter((item) => item.kind === "local" || item.kind === "head");
    const remote = matched.filter((item) => item.kind === "remote");
    const tagList = matched.filter((item) => item.kind === "tag");
    const flat: CompareCandidate[] = [];
    const groups: { id: string; label: string; items: { candidate: CompareCandidate; index: number }[] }[] = [];
    const pushGroup = (id: string, label: string, list: CompareCandidate[]) => {
      if (list.length === 0) return;
      groups.push({
        id,
        label,
        items: list.map((candidate) => {
          const index = flat.length;
          flat.push(candidate);
          return { candidate, index };
        }),
      });
    };
    pushGroup("local", "本地分支", local);
    pushGroup("remote", "远程分支", remote);
    const counterpart = openPicker === "base" ? headRef : openPicker === "head" ? baseRef : null;
    if (counterpart?.kind === "tag" && tagList.length > 1) {
      const targetSeries = parseTagIdentity(counterpart.name).series;
      const sameSeries = tagList.filter((item) => parseTagIdentity(item.name).series === targetSeries);
      const otherSeries = tagList.filter((item) => parseTagIdentity(item.name).series !== targetSeries);
      if (sameSeries.length > 0 && otherSeries.length > 0) {
        pushGroup("tags-same", targetSeries ? `同系列标签（${targetSeries}）` : "同系列标签", sameSeries);
        pushGroup("tags-other", "其他系列标签", otherSeries);
      } else {
        pushGroup("tags", "标签", tagList);
      }
    } else {
      pushGroup("tags", "标签", tagList);
    }
    return { groups, flat };
  });

  $effect(() => {
    void pickerQuery;
    resolveError = null;
    const firstValid = pickerGroups.flat.findIndex((item) => !item.disabledReason);
    pickerActive = firstValid >= 0 ? firstValid : 0;
  });

  function togglePicker(side: "base" | "head") {
    if (openPicker === side) {
      openPicker = null;
      return;
    }
    pickerQuery = "";
    resolveError = null;
    openPicker = side;
    const selectedRef = side === "base" ? baseRef : headRef;
    if (selectedRef) {
      const idx = pickerGroups.flat.findIndex((item) => item.key === refKey(selectedRef));
      pickerActive = idx >= 0 ? idx : 0;
    } else {
      const firstValid = pickerGroups.flat.findIndex((item) => !item.disabledReason);
      pickerActive = firstValid >= 0 ? firstValid : 0;
    }
  }

  async function resolveCustomRevision(retried = false) {
    const input = pickerQuery.trim();
    const side = openPicker;
    if (!input || !side || resolvingRevision) return;
    if (typeof api.resolveRevision !== "function") {
      resolveError = "当前环境不支持解析任意提交引用。";
      return;
    }
    const repo = opened.summary.path;
    resolvingRevision = true;
    resolveError = null;
    try {
      const resolved = await api.resolveRevision(repo, input, currentGeneration, nextId());
      if (!mounted || opened.summary.path !== repo) return;
      if (resolved.generation > currentGeneration) adoptGeneration(resolved.generation);
      const next: CompareRef = {
        kind: "commit",
        name: resolved.summary ? `${shortOid(resolved.oid)} ${resolved.summary}` : shortOid(resolved.oid),
        oid: resolved.oid,
      };
      if (side === "base") baseRef = next;
      else headRef = next;
      const trigger = side === "base" ? baseTrigger : headTrigger;
      openPicker = null;
      pickerQuery = "";
      void tick().then(() => trigger?.focus({ preventScroll: true }));
    } catch (error) {
      if (!mounted || opened.summary.path !== repo) return;
      const failure = normalizeError(error);
      if (failure.code === "stale" && failure.generation !== undefined && !retried) {
        adoptGeneration(failure.generation);
        resolvingRevision = false;
        await resolveCustomRevision(true);
        return;
      }
      resolveError = failure.message || `无法解析提交或引用「${input}」`;
    } finally {
      resolvingRevision = false;
    }
  }

  function chooseCandidate(candidate: CompareCandidate | undefined) {
    if (!candidate || candidate.disabledReason || !candidate.oid || !openPicker) return;
    const next: CompareRef = { kind: candidate.kind, name: candidate.name, oid: candidate.oid };
    if (openPicker === "base") baseRef = next;
    else headRef = next;
    const trigger = openPicker === "base" ? baseTrigger : headTrigger;
    openPicker = null;
    void tick().then(() => trigger?.focus({ preventScroll: true }));
  }

  function swapRefs() {
    if (!baseRef && !headRef) return;
    openPicker = null;
    const prevBase = baseRef;
    baseRef = headRef;
    headRef = prevBase;
  }

  function refreshAll() {
    openPicker = null;
    void loadRefs(true);
  }

  /* ---------- 净变更文件清单（api.compareFiles） ---------- */

  let compareFiles = $state.raw<CommitFileChange[]>([]);
  let filesLoading = $state(false);
  let filesLoaded = $state(false);
  let filesError = $state<string | null>(null);
  let compareRetryNonce = $state(0);
  let filesToken = 0;

  let isEmptyRepo = $derived(
    opened.snapshot.branch.unborn ||
      (refsLoaded && !refsError && !opened.snapshot.branch.headOid && candidates.length === 0 && !baseRef?.oid && !headRef?.oid),
  );

  let canRunCompare = $derived(
    !isEmptyRepo && Boolean(baseRef?.oid && headRef?.oid && baseRef.oid !== headRef.oid),
  );

  let compareKey = $derived(
    canRunCompare && baseRef?.oid && headRef?.oid
      ? `${opened.summary.path}\0${baseRef.oid}\0${headRef.oid}\0${compareRetryNonce}`
      : null,
  );

  async function runCompareFiles(repo: string, baseOid: string, headOid: string, mine: number) {
    const ask = (generation: number) => api.compareFiles(repo, baseOid, headOid, generation, nextId());
    try {
      const result = await filesReads.run(() => ask(currentGeneration));
      if (!mounted || mine !== filesToken || opened.summary.path !== repo) return;
      if (result.generation > currentGeneration) adoptGeneration(result.generation);
      compareFiles = result.files;
      filesLoaded = true;
      filesError = null;
    } catch (error) {
      if (!mounted || mine !== filesToken || opened.summary.path !== repo) return;
      const failure = normalizeError(error);
      if (failure.code === "cancelled") return;
      if (failure.code === "stale" && failure.generation !== undefined) {
        adoptGeneration(failure.generation);
        try {
          const retry = await filesReads.run(() => ask(failure.generation!));
          if (!mounted || mine !== filesToken || opened.summary.path !== repo) return;
          if (retry.generation > currentGeneration) adoptGeneration(retry.generation);
          compareFiles = retry.files;
          filesLoaded = true;
          filesError = null;
          return;
        } catch (retryError) {
          if (!mounted || mine !== filesToken || opened.summary.path !== repo) return;
          const retryFailure = normalizeError(retryError);
          if (retryFailure.code === "cancelled") return;
          compareFiles = [];
          filesLoaded = false;
          filesError = retryFailure.message;
          return;
        }
      }
      compareFiles = [];
      filesLoaded = false;
      filesError = failure.message;
    } finally {
      if (mounted && mine === filesToken) filesLoading = false;
    }
  }

  $effect(() => {
    const key = compareKey;
    untrack(() => {
      const mine = ++filesToken;
      filesError = null;
      filesLoaded = false;
      compareFiles = [];
      fileDiff = null;
      diffError = null;
      if (!key || !baseRef?.oid || !headRef?.oid) {
        filesLoading = false;
        filesReads.cancelPending();
        diffReads.cancelPending();
        return;
      }
      filesLoading = true;
      void runCompareFiles(opened.summary.path, baseRef.oid, headRef.oid, mine);
    });
  });

  /* ---------- 文件筛选与键盘导航 ---------- */

  let fileFilter = $state("");
  let selectedPath = $state<string | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let filterInput = $state<HTMLInputElement | null>(null);

  let filteredFiles = $derived.by(() => {
    const needle = fileFilter.trim().toLowerCase();
    if (!needle) return compareFiles;
    return compareFiles.filter(
      (file) =>
        file.path.toLowerCase().includes(needle) ||
        (file.originalPath?.toLowerCase().includes(needle) ?? false),
    );
  });

  let selectedIndex = $derived(filteredFiles.findIndex((file) => file.path === selectedPath));
  let selectedFile = $derived(selectedIndex >= 0 ? filteredFiles[selectedIndex] : null);

  let totals = $derived.by(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of compareFiles) {
      if (typeof file.additions === "number") additions += file.additions;
      if (typeof file.deletions === "number") deletions += file.deletions;
    }
    return { additions, deletions };
  });

  $effect(() => {
    const list = filteredFiles;
    untrack(() => {
      if (list.length === 0) {
        selectedPath = null;
        return;
      }
      if (!selectedPath || !list.some((file) => file.path === selectedPath)) {
        selectedPath = list[0].path;
      }
    });
  });

  function selectFile(index: number, focusList = false) {
    const target = filteredFiles[index];
    if (!target) return;
    selectedPath = target.path;
    void tick().then(() => {
      listEl?.querySelector<HTMLElement>(`[data-compare-file="${CSS.escape(target.path)}"]`)?.scrollIntoView?.({ block: "nearest" });
      if (focusList) listEl?.focus({ preventScroll: true });
    });
  }

  function onFileListKey(event: KeyboardEvent) {
    if (filteredFiles.length === 0) return;
    if (isContextKey(event) && selectedFile && onExternalTool) {
      event.preventDefault();
      const row = listEl?.querySelector<HTMLElement>(`[data-compare-file="${CSS.escape(selectedFile.path)}"]`);
      openFileMenu(selectedFile, row ? pointFor(row) : pointFor(event.currentTarget as Element));
      return;
    }
    const at = Math.max(0, selectedIndex);
    let next: number | null = null;
    if (event.key === "ArrowDown" || event.key === "j") next = Math.min(filteredFiles.length - 1, at + 1);
    else if (event.key === "ArrowUp" || event.key === "k") next = Math.max(0, at - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = filteredFiles.length - 1;
    else if (event.key === "PageDown") next = Math.min(filteredFiles.length - 1, at + 10);
    else if (event.key === "PageUp") next = Math.max(0, at - 10);
    if (next === null) return;
    event.preventDefault();
    selectFile(next);
  }

  function onFilterKey(event: KeyboardEvent) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      selectFile(Math.max(0, selectedIndex), true);
    } else if (event.key === "Escape" && fileFilter) {
      event.preventDefault();
      event.stopPropagation();
      fileFilter = "";
    }
  }

  let fileNav = $derived<FileNavState | null>(
    filteredFiles.length > 1
      ? {
          index: Math.max(0, selectedIndex),
          total: filteredFiles.length,
          prevReason: selectedIndex <= 0 ? "已经是第一个文件" : null,
          nextReason: selectedIndex >= filteredFiles.length - 1 ? "已经是最后一个文件" : null,
          onPrev: () => selectFile(Math.max(0, selectedIndex - 1)),
          onNext: () => selectFile(Math.min(filteredFiles.length - 1, selectedIndex + 1)),
        }
      : null,
  );

  /* ---------- 单文件差异读取（api.compareFileDiff） ---------- */

  let fileDiff = $state.raw<DiffResponse | null>(null);
  let diffLoading = $state(false);
  let loadingMore = $state(false);
  let diffError = $state<string | null>(null);
  let diffRetryNonce = $state(0);
  let compareAsText = $state<string | null>(null);
  let diffToken = 0;

  let diffKey = $derived(
    canRunCompare && filesLoaded && selectedFile && baseRef?.oid && headRef?.oid
      ? `${opened.summary.path}\0${baseRef.oid}\0${headRef.oid}\0${selectedFile.path}\0${compareAsText === selectedFile.path ? "1" : "0"}\0${effectiveContext ?? ""}\0${effectiveAlgorithm ?? ""}\0${diffRetryNonce}`
      : null,
  );

  async function runFileDiff(
    repo: string,
    baseOid: string,
    headOid: string,
    relative: string,
    mine: number,
    asText = false,
    context?: number,
    algorithm?: DiffAlgorithm,
  ) {
    const ask = (generation: number) =>
      callCompareFileDiff(repo, baseOid, headOid, relative, generation, 0, 0, context, asText, algorithm);
    try {
      const result = await diffReads.run(() => ask(currentGeneration));
      if (!mounted || mine !== diffToken || opened.summary.path !== repo) return;
      if (result.generation > currentGeneration) adoptGeneration(result.generation);
      fileDiff = result;
      diffError = null;
    } catch (error) {
      if (!mounted || mine !== diffToken || opened.summary.path !== repo) return;
      const failure = normalizeError(error);
      if (failure.code === "cancelled") return;
      if (failure.code === "stale" && failure.generation !== undefined) {
        adoptGeneration(failure.generation);
        try {
          const retry = await diffReads.run(() => ask(failure.generation!));
          if (!mounted || mine !== diffToken || opened.summary.path !== repo) return;
          if (retry.generation > currentGeneration) adoptGeneration(retry.generation);
          fileDiff = retry;
          diffError = null;
          return;
        } catch (retryError) {
          if (!mounted || mine !== diffToken || opened.summary.path !== repo) return;
          const retryFailure = normalizeError(retryError);
          if (retryFailure.code === "cancelled") return;
          fileDiff = null;
          diffError = retryFailure.message;
          return;
        }
      }
      fileDiff = null;
      diffError = failure.message;
    } finally {
      if (mounted && mine === diffToken) diffLoading = false;
    }
  }

  $effect(() => {
    const key = diffKey;
    untrack(() => {
      const mine = ++diffToken;
      diffError = null;
      fileDiff = null;
      if (!key || !selectedFile || !baseRef?.oid || !headRef?.oid) {
        diffLoading = false;
        diffReads.cancelPending();
        return;
      }
      diffLoading = true;
      void runFileDiff(
        opened.summary.path,
        baseRef.oid,
        headRef.oid,
        selectedFile.path,
        mine,
        compareAsText === selectedFile.path,
        effectiveContext,
        effectiveAlgorithm,
      );
    });
  });

  async function loadMoreDiff() {
    const current = fileDiff;
    const baseOid = baseRef?.oid;
    const headOid = headRef?.oid;
    if (!current || !baseOid || !headOid || loadingMore || current.offset + current.lines.length >= current.totalLines) return;
    const mine = diffToken;
    const repo = opened.summary.path;
    const ctx = effectiveContext;
    const alg = effectiveAlgorithm;
    const asText = Boolean(selectedFile && compareAsText === selectedFile.path);
    loadingMore = true;
    const ask = (generation: number) =>
      callCompareFileDiff(repo, baseOid, headOid, current.path, generation, current.offset + current.lines.length, 400, ctx, asText, alg);
    try {
      let result: DiffResponse;
      try {
        result = await ask(currentGeneration);
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code !== "stale" || failure.generation === undefined || !mounted || mine !== diffToken || opened.summary.path !== repo) {
          throw failure;
        }
        adoptGeneration(failure.generation);
        result = await ask(failure.generation);
      }
      if (!mounted || mine !== diffToken || fileDiff !== current) return;
      if (result.generation > currentGeneration) adoptGeneration(result.generation);
      const baseLines = current.lines.length;
      const merged = new Map(current.hunks.map((hunk) => [hunk.index, hunk]));
      for (const hunk of result.hunks) {
        if (!merged.has(hunk.index)) merged.set(hunk.index, { ...hunk, startLine: hunk.startLine + baseLines } as DiffHunk);
      }
      fileDiff = {
        ...result,
        offset: current.offset,
        lines: [...current.lines, ...result.lines],
        hunks: [...merged.values()],
        totalLines: result.totalLines,
      };
    } catch (error) {
      if (mounted && mine === diffToken) onFailure?.(error);
    } finally {
      loadingMore = false;
    }
  }

  /* ---------- 互斥视图状态推导 ---------- */

  let viewState = $derived.by<CompareViewState>(() => {
    if (isEmptyRepo) return "empty-repo";
    if (refsError && candidates.length === 0 && (!baseRef || !headRef)) return "refs-error";
    if (refsLoading && candidates.length === 0 && (!baseRef || !headRef)) return "refs-loading";
    if (!baseRef || !headRef) return "pick-refs";
    if (!baseRef.oid || !headRef.oid) return "missing-oid";
    if (baseRef.oid === headRef.oid) return "same-commit";
    if (filesError) return "files-error";
    if (filesLoading || !filesLoaded) return "files-loading";
    if (compareFiles.length === 0) return "zero-diff";
    return "ready";
  });

  let missingOidNames = $derived.by(() => {
    const names: string[] = [];
    if (baseRef && !baseRef.oid) names.push(baseRef.name);
    if (headRef && !headRef.oid && headRef.name !== baseRef?.name) names.push(headRef.name);
    return names;
  });

  let activeDiff = $derived(selectedFile && fileDiff && fileDiff.path === selectedFile.path ? fileDiff : null);
</script>

<Modal
  title="对比分支或标签"
  titleId="compare-modal-title"
  icon="git-compare"
  size="xl"
  width="min(1480px, calc(100vw - 32px))"
  fill
  task="compare"
  {returnFocus}
  {onClose}
>
  <div class="compare-shell" data-compare-state={viewState}>
    <div class="compare-bar" role="region" aria-label="选择对比的基线与目标引用">
      <div class="compare-endpoint">
        <span class="compare-role">基线</span>
        <button
          type="button"
          class="compare-picker-trigger"
          data-compare-picker="base"
          data-autofocus={!baseRef ? "" : undefined}
          aria-label="基线引用"
          aria-haspopup="dialog"
          aria-expanded={openPicker === "base"}
          disabled={isEmptyRepo}
          title={baseRef ? `${kindLabel(baseRef.kind)}：${baseRef.name}${baseRef.oid ? ` (${shortOid(baseRef.oid)})` : "（缺少 targetOid）"}` : "选择基线分支或标签"}
          bind:this={baseTrigger}
          onclick={() => togglePicker("base")}
        >
          <Icon name={baseRef ? iconForKind(baseRef.kind) : "branch"} size={14} />
          <span class="compare-picker-name truncate" class:placeholder={!baseRef}>
            {#if baseRef}
              {#if baseRef.kind === "commit"}<AutolinkText text={baseRef.name} rules={autolinkRules} />{:else}{baseRef.name}{/if}
            {:else}
              选择基线引用
            {/if}
          </span>
          {#if baseRef?.oid}
            <code class="compare-picker-oid">{shortOid(baseRef.oid)}</code>
          {/if}
          <Icon name="chevron-down" size={12} />
        </button>
      </div>

      <button
        type="button"
        class="icon-btn sm compare-swap"
        data-compare-swap
        aria-label="互换基线与目标"
        title="互换基线与目标方向"
        disabled={isEmptyRepo || (!baseRef && !headRef)}
        onclick={swapRefs}
      >
        <Icon name="swap" size={14} />
      </button>

      <div class="compare-endpoint">
        <span class="compare-role">目标</span>
        <button
          type="button"
          class="compare-picker-trigger"
          data-compare-picker="head"
          data-autofocus={baseRef ? "" : undefined}
          aria-label="目标引用"
          aria-haspopup="dialog"
          aria-expanded={openPicker === "head"}
          disabled={isEmptyRepo}
          title={headRef ? `${kindLabel(headRef.kind)}：${headRef.name}${headRef.oid ? ` (${shortOid(headRef.oid)})` : "（缺少 targetOid）"}` : "选择目标分支或标签"}
          bind:this={headTrigger}
          onclick={() => togglePicker("head")}
        >
          <Icon name={headRef ? iconForKind(headRef.kind) : "git-compare"} size={14} />
          <span class="compare-picker-name truncate" class:placeholder={!headRef}>
            {#if headRef}
              {#if headRef.kind === "commit"}<AutolinkText text={headRef.name} rules={autolinkRules} />{:else}{headRef.name}{/if}
            {:else}
              选择目标引用
            {/if}
          </span>
          {#if headRef?.oid}
            <code class="compare-picker-oid">{shortOid(headRef.oid)}</code>
          {/if}
          <Icon name="chevron-down" size={12} />
        </button>
      </div>

      <span class="spacer"></span>

      {#if viewState === "ready"}
        <div class="compare-summary" aria-label={`共 ${compareFiles.length} 个变更文件，新增 ${totals.additions} 行，删除 ${totals.deletions} 行`}>
          <span>{compareFiles.length} 个文件</span>
          {#if totals.additions > 0}<span class="add">+{totals.additions}</span>{/if}
          {#if totals.deletions > 0}<span class="del">-{totals.deletions}</span>{/if}
        </div>
        {#if onOpenReview && baseRef && headRef}
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-compare-open-review
            onclick={() => {
              if (!baseRef || !headRef) return;
              onOpenReview?.(baseRef, headRef);
              onClose();
            }}
          >
            <Icon name="eye" size={13} />在审阅工作台打开
          </button>
        {/if}
      {/if}

      <button
        type="button"
        class="icon-btn sm"
        aria-label="重新读取对比"
        title="重新读取引用与对比结果"
        disabled={refsLoading || filesLoading}
        onclick={refreshAll}
      >
        {#if refsLoading || filesLoading}<span class="spinner"></span>{:else}<Icon name="refresh" size={14} />{/if}
      </button>
    </div>

    {#if tagWarning || (refsError && viewState !== "refs-error")}
      <div class="compare-banner" role="status">
        <Icon name="info" size={14} />
        <span>{refsError ?? tagWarning}</span>
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => (refsRetryNonce += 1)}>重试读取引用</button>
      </div>
    {/if}

    <div class="compare-body">
      {#if viewState === "empty-repo"}
        <div class="empty compare-state" data-compare-empty="empty-repo">
          <span class="empty-icon"><Icon name="git-compare" size={24} /></span>
          <strong>当前仓库还没有提交</strong>
          <p>空仓库尚无可供对比的分支或标签，创建首个提交后即可在此只读对比。</p>
        </div>
      {:else if viewState === "refs-error"}
        <div class="compare-error-box" data-compare-empty="refs-error">
          <div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{refsError}</span></div>
          <button type="button" class="btn btn-secondary btn-sm" onclick={() => (refsRetryNonce += 1)}>
            <Icon name="refresh" size={13} />重试
          </button>
        </div>
      {:else if viewState === "refs-loading"}
        <div class="empty compare-state" role="status" data-compare-empty="refs-loading">
          <span class="empty-icon"><span class="spinner"></span></span>
          <strong>正在读取分支与标签</strong>
        </div>
      {:else if viewState === "pick-refs"}
        <div class="empty compare-state" data-compare-empty="pick-refs">
          <span class="empty-icon"><Icon name="git-compare" size={24} /></span>
          <strong>选择要对比的基线与目标引用</strong>
          <p>在上方分别选择本地分支、远程分支或标签，即可只读查看净变更文件与逐行差异。</p>
        </div>
      {:else if viewState === "missing-oid"}
        <div class="empty compare-state" data-compare-empty="missing-oid">
          <span class="empty-icon"><Icon name="alert-circle" size={24} /></span>
          <strong>缺少目标提交号，无法对比</strong>
          <p>引用「{missingOidNames.join("」、「")}」没有提供有效的目标提交号（targetOid），无法发起只读对比。</p>
          <button type="button" class="btn btn-secondary btn-sm" onclick={() => (refsRetryNonce += 1)}>
            <Icon name="refresh" size={13} />重新读取引用
          </button>
        </div>
      {:else if viewState === "same-commit" && baseRef && headRef && baseRef.oid}
        <div class="empty compare-state" data-compare-empty="same-commit">
          <span class="empty-icon"><Icon name="check-circle" size={24} /></span>
          <strong>基线与目标指向同一提交</strong>
          <p>
            <code>{baseRef.name}</code> 与 <code>{headRef.name}</code> 当前都指向提交 <code>{shortOid(baseRef.oid)}</code>，没有差异。
          </p>
        </div>
      {:else if viewState === "files-error"}
        <div class="compare-error-box" data-compare-empty="files-error">
          <div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{filesError}</span></div>
          <button type="button" class="btn btn-secondary btn-sm" onclick={() => (compareRetryNonce += 1)}>
            <Icon name="refresh" size={13} />重试
          </button>
        </div>
      {:else if viewState === "files-loading"}
        <div class="empty compare-state" role="status" data-compare-empty="files-loading">
          <span class="empty-icon"><span class="spinner"></span></span>
          <strong>正在读取净变更文件清单</strong>
          {#if baseRef && headRef}
            <p>{baseRef.name} → {headRef.name}</p>
          {/if}
        </div>
      {:else if viewState === "zero-diff" && baseRef?.oid && headRef?.oid}
        <div class="empty compare-state" data-compare-empty="zero-diff">
          <span class="empty-icon"><Icon name="check-circle" size={24} /></span>
          <strong>两个引用之间没有文件差异</strong>
          <p>
            <code>{baseRef.name}</code>（<code>{shortOid(baseRef.oid)}</code>）与 <code>{headRef.name}</code>（<code>{shortOid(headRef.oid)}</code>）的净文件差异为 0。
          </p>
        </div>
      {:else}
        <section class="merge-review compare-review" aria-label="对比结果">
          <aside class="merge-review-side" aria-label="净变更文件">
            <div class="compare-side-head">
              <span>净变更文件</span>
              <span class="count">{filteredFiles.length}{fileFilter.trim() ? ` / ${compareFiles.length}` : ""}</span>
            </div>
            <div class="merge-review-filter">
              <div class="field sm">
                <Icon name="search" size={13} />
                <input
                  aria-label="筛选文件路径"
                  placeholder="筛选文件路径"
                  autocomplete="off"
                  spellcheck="false"
                  bind:this={filterInput}
                  bind:value={fileFilter}
                  onkeydown={onFilterKey}
                />
                {#if fileFilter}
                  <button
                    type="button"
                    class="field-clear"
                    aria-label="清除文件筛选"
                    onclick={() => {
                      fileFilter = "";
                      filterInput?.focus();
                    }}
                  >
                    <Icon name="x" size={12} />
                  </button>
                {/if}
              </div>
            </div>
            <div
              class="merge-review-list"
              role="listbox"
              tabindex="0"
              aria-label="差异文件列表"
              aria-activedescendant={selectedFile ? `compare-file-${selectedIndex}` : undefined}
              bind:this={listEl}
              onkeydown={onFileListKey}
            >
              {#each filteredFiles as file, index (file.path)}
                {@const mark = statusMark(commitFileLabel(file.status))}
                {@const parts = splitPath(file.path)}
                <div
                  id={`compare-file-${index}`}
                  class="merge-entry file"
                  role="option"
                  aria-selected={file.path === selectedPath}
                  data-compare-file={file.path}
                  tabindex="-1"
                  title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}
                  onclick={() => selectFile(index, true)}
                  oncontextmenu={(event) => {
                    if (!onExternalTool) return;
                    event.preventDefault();
                    selectFile(index, true);
                    openFileMenu(file, { x: event.clientX, y: event.clientY });
                  }}
                  onkeydown={() => {}}
                >
                  <span class={`st ${mark.tone}`} title={commitFileLabel(file.status)}>{mark.letter}</span>
                  <span class="merge-entry-main">
                    <span class="merge-entry-title">{parts.name}</span>
                    {#if parts.dir}<span class="merge-entry-meta"><bdi class="truncate">{parts.dir}</bdi></span>{/if}
                  </span>
                  {#if file.binary}
                    <span class="compare-file-stat muted">二进制</span>
                  {:else if typeof file.additions === "number" || typeof file.deletions === "number"}
                    <span class="compare-file-stat">
                      {#if (file.additions ?? 0) > 0}<span class="add">+{file.additions}</span>{/if}
                      {#if (file.deletions ?? 0) > 0}<span class="del">-{file.deletions}</span>{/if}
                    </span>
                  {/if}
                </div>
              {:else}
                <p class="merge-review-empty">没有匹配的文件路径</p>
              {/each}
            </div>
            <p class="merge-review-keys" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> 切换文件</p>
          </aside>

          <div class="merge-review-detail" aria-live="polite" aria-busy={diffLoading}>
            {#if !selectedFile}
              <div class="empty compact">
                <span class="empty-icon"><Icon name="eye" size={22} /></span>
                <strong>选择左侧文件查看差异</strong>
              </div>
            {:else}
              {@const parts = splitPath(selectedFile.path)}
              {@const mark = statusMark(commitFileLabel(selectedFile.status))}
              <header class="merge-detail-head">
                <div class="merge-detail-title">
                  <span class={`st ${mark.tone}`} title={commitFileLabel(selectedFile.status)}>{mark.letter}</span>
                  <h3 class="mono" title={selectedFile.path}>{parts.name}</h3>
                  {#if parts.dir}<span class="merge-detail-dir truncate" title={parts.dir}>{parts.dir}</span>{/if}
                  {#if activeDiff && !activeDiff.binary}
                    <span class="merge-detail-lines" aria-label={`新增 ${activeDiff.additions} 行，删除 ${activeDiff.deletions} 行`}>
                      {#if activeDiff.additions > 0}<span class="add">+{activeDiff.additions}</span>{/if}
                      {#if activeDiff.deletions > 0}<span class="del">-{activeDiff.deletions}</span>{/if}
                    </span>
                  {/if}
                  <span class="spacer"></span>
                  {#if baseRef && headRef}
                    <span class="merge-detail-scope" title={`${baseRef.name}..${headRef.name}`}>
                      <code><AutolinkText text={baseRef.name} rules={autolinkRules} /></code> → <strong><AutolinkText text={headRef.name} rules={autolinkRules} /></strong>
                    </span>
                  {/if}
                  <span class="merge-detail-step">{selectedIndex + 1} / {filteredFiles.length}</span>
                </div>
                {#if selectedFile.originalPath}
                  <p class="merge-detail-note"><span class="mono">{selectedFile.originalPath} → {selectedFile.path}</span></p>
                {/if}
              </header>
              <div class="merge-detail-diff">
                <DiffView
                  readingKey={`${opened.summary.path}:${baseRef?.oid ?? ""}:${headRef?.oid ?? ""}:${selectedFile.path}`}
                  onGeneration={adoptGeneration}
                  selection={{ path: selectedFile.path, side: "unstaged" }}
                  diff={activeDiff}
                  error={diffError}
                  loading={diffLoading || loadingMore}
                  disabled={disabled && false}
                  readOnly={true}
                  readOnlyLabel="分支对比"
                  {fileNav}
                  asText={Boolean(selectedFile && compareAsText === selectedFile.path)}
                  onViewAsText={(next) => {
                    compareAsText = next && selectedFile ? selectedFile.path : null;
                  }}
                  onLineHistory={onLineHistory && baseRef?.oid && headRef?.oid ? (path, startLine, endLine, side) => {
                    const rev = side === "old" ? (baseRef?.oid ?? null) : (headRef?.oid ?? null);
                    onLineHistory?.(side === "old" ? (selectedFile?.originalPath ?? path) : path, startLine, endLine, rev);
                  } : undefined}
                  onStageHunk={() => {}}
                  onLoadMore={() => void loadMoreDiff()}
                  onRetry={() => (diffRetryNonce += 1)}
                  contextDisabledReason={diffContextDisabledReason}
                  {onCopyText}
                  onOpenExternalDiff={onExternalTool ? (toolId) => selectedFile && openExternalDiff(selectedFile, toolId ?? null) : undefined}
                  externalDiffDisabledReason={onExternalTool ? externalDiffReason : null}
                  {externalTools}
                />
              </div>
            {/if}
          </div>
        </section>
      {/if}
    </div>

    {#if openPicker && (openPicker === "base" ? baseTrigger : headTrigger)}
      {@const anchor = (openPicker === "base" ? baseTrigger : headTrigger)!}
      {@const activeSelection = openPicker === "base" ? baseRef : headRef}
      <Popover
        {anchor}
        label={openPicker === "base" ? "选择基线引用" : "选择目标引用"}
        placeholder="搜索分支、标签，或输入任意提交 OID / 引用"
        bind:query={pickerQuery}
        bind:active={pickerActive}
        count={pickerGroups.flat.length}
        width={380}
        matchAnchor
        onChoose={(index) => {
          const picked = pickerGroups.flat[index];
          if (picked) chooseCandidate(picked);
          else if (pickerQuery.trim()) void resolveCustomRevision();
        }}
        onClose={() => (openPicker = null)}
      >
        {#snippet list(listId)}
          {#if refsLoading && candidates.length === 0}
            <p class="branch-popover-empty"><span class="spinner"></span> 正在读取分支与标签</p>
          {:else if pickerGroups.flat.length === 0 && !pickerQuery.trim()}
            <p class="branch-popover-empty">暂无可选引用</p>
          {:else}
            {#if pickerGroups.flat.length === 0 && pickerQuery.trim()}
              <p class="branch-popover-empty">列表中没有匹配的分支或标签，可直接按提交 OID 解析。</p>
            {/if}
            {#each pickerGroups.groups as group (group.id)}
              <div class="compare-picker-heading">{group.label}</div>
              {#each group.items as { candidate, index } (candidate.key)}
                {@const isSelected = activeSelection !== null && refKey(activeSelection) === candidate.key}
                <div
                  id={`${listId}-${index}`}
                  class="compare-picker-option"
                  class:active={index === pickerActive}
                  class:selected={isSelected}
                  role="option"
                  tabindex="-1"
                  data-index={index}
                  data-compare-option={candidate.key}
                  aria-selected={isSelected}
                  aria-disabled={candidate.disabledReason ? "true" : undefined}
                  title={candidate.disabledReason ?? (candidate.oid ? `${candidate.name} (${candidate.oid})` : candidate.name)}
                  onmouseenter={() => (pickerActive = index)}
                  onclick={() => chooseCandidate(candidate)}
                  onkeydown={() => {}}
                >
                  <Icon name={iconForKind(candidate.kind)} size={13} />
                  <span class="compare-picker-opt-main">
                    <span class="compare-picker-opt-name truncate">{candidate.name}</span>
                    {#if candidate.disabledReason}
                      <span class="compare-picker-opt-reason truncate">{candidate.disabledReason}</span>
                    {:else if candidate.detail}
                      <span class="compare-picker-opt-detail truncate"><AutolinkText text={candidate.detail} rules={autolinkRules} /></span>
                    {/if}
                  </span>
                  {#if candidate.current}<span class="chip current">当前</span>{/if}
                  {#if candidate.oid}<code class="compare-picker-opt-oid">{shortOid(candidate.oid)}</code>{/if}
                </div>
              {/each}
            {/each}
            {#if pickerQuery.trim().length > 0 && typeof api.resolveRevision === "function"}
              <div class="compare-resolve-box" data-compare-resolve-box>
                <button
                  type="button"
                  class="compare-resolve-btn"
                  data-compare-resolve-btn
                  title={resolvingRevision ? "正在解析提交引用…" : `解析 ${pickerQuery.trim()} 指向的提交`}
                  disabled={resolvingRevision}
                  onclick={() => void resolveCustomRevision()}
                >
                  {#if resolvingRevision}<span class="spinner"></span>{:else}<Icon name="commit" size={13} />{/if}
                  <span class="truncate">按提交 / 引用解析：<code>{pickerQuery.trim()}</code></span>
                </button>
                {#if resolveError}
                  <p class="compare-resolve-error" role="alert">{resolveError}</p>
                {/if}
              </div>
            {/if}
          {/if}
        {/snippet}
      </Popover>
    {/if}
  </div>

  {#if fileMenu}
    <ContextMenu request={fileMenu} onClose={() => (fileMenu = null)} />
  {/if}

  {#snippet footer()}
    <span class="hint">
      <Icon name="info" size={13} />
      <span>只读对比（base..head），不修改工作区、暂存区或当前分支。</span>
    </span>
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" onclick={onClose}>{closeLabel ?? "关闭"}</button>
  {/snippet}
</Modal>

<style>
  .compare-shell {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--surface);
  }
  .compare-bar {
    flex: none;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
    padding: var(--space-8) var(--space-12);
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
  }
  .compare-endpoint {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
    flex: 0 1 320px;
  }
  .compare-role {
    flex: none;
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
  }
  .compare-picker-trigger {
    flex: 1 1 auto;
    min-width: 0;
    height: var(--control-height);
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    padding: 0 var(--space-8);
    border-radius: var(--radius);
    border: 1px solid var(--control-border);
    background: var(--surface);
    color: var(--fg);
    font-size: var(--text-sm);
    text-align: left;
    transition: var(--transition-colors);
  }
  .compare-picker-trigger:hover:not(:disabled) {
    border-color: var(--control-border-hover);
    background: var(--hover);
  }
  .compare-picker-trigger:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }
  .compare-picker-trigger:disabled {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }
  .compare-picker-name {
    flex: 1 1 auto;
    min-width: 0;
    font-family: var(--mono);
    font-size: var(--text-sm);
  }
  .compare-picker-name.placeholder {
    font-family: var(--font);
    color: var(--fg-subtle);
  }
  .compare-picker-oid {
    flex: none;
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .compare-summary {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-xs);
    font-family: var(--mono);
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
  }
  .compare-summary .add,
  .compare-file-stat .add {
    color: var(--add-fg);
  }
  .compare-summary .del,
  .compare-file-stat .del {
    color: var(--del-fg);
  }
  .compare-banner {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-12);
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }
  .compare-body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding: var(--space-12);
    overflow: hidden;
  }
  .compare-state {
    flex: 1;
  }
  .compare-error-box {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    gap: var(--space-12);
    max-width: 560px;
    margin: 0 auto;
  }
  .compare-review {
    flex: 1;
    min-height: 0;
  }
  .compare-side-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    padding: var(--space-8) var(--space-12);
    border-bottom: 1px solid var(--border);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
  }
  .compare-file-stat {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .compare-file-stat.muted {
    font-family: var(--font);
    color: var(--fg-subtle);
  }
  .compare-picker-heading {
    padding: var(--space-6) var(--space-8) var(--space-4);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
  }
  .compare-picker-option {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: var(--text-sm);
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .compare-picker-option.active,
  .compare-picker-option:hover {
    background: var(--hover);
  }
  .compare-picker-option.selected {
    background: var(--accent-soft);
  }
  .compare-picker-option[aria-disabled="true"] {
    color: var(--fg-subtle);
    cursor: not-allowed;
  }
  .compare-picker-opt-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .compare-picker-opt-name {
    font-family: var(--mono);
    font-size: var(--text-sm);
  }
  .compare-picker-opt-reason,
  .compare-picker-opt-detail {
    color: var(--fg-subtle);
    font-size: var(--text-xs);
  }
  .compare-picker-opt-oid {
    flex: none;
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .compare-resolve-box {
    margin-top: var(--space-6);
    padding-top: var(--space-6);
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .compare-resolve-btn {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    width: 100%;
    padding: var(--space-6) var(--space-8);
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    color: var(--fg);
    font-size: var(--text-xs);
    text-align: left;
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .compare-resolve-btn:hover:not(:disabled) {
    border-color: var(--control-border-hover);
    background: var(--hover);
  }
  .compare-resolve-btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }
  .compare-resolve-btn code {
    font-family: var(--mono);
    color: var(--accent-text);
  }
  .compare-resolve-error {
    margin: 0;
    padding: 0 var(--space-4);
    color: var(--danger-text);
    font-size: var(--text-xs);
  }
</style>
