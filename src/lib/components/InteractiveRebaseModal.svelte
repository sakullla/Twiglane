<script lang="ts" module>
  import type { InteractiveRebasePlan, RebaseAction, RebasePlanCommit, RebaseStep } from "../types";

  /** 编辑中的一行：按应用顺序（由旧到新）排列。 */
  export interface RebaseRow {
    oid: string;
    action: RebaseAction;
    commit: RebasePlanCommit;
  }

  /** 预览里变基后的一个提交：由一组（pick/reword 加其后的 squash/fixup）合成。 */
  export interface RebaseResultCommit {
    head: string;
    members: string[];
    message: string;
    summary: string;
    reworded: boolean;
  }

  export const ACTION_LABELS: Record<RebaseAction, string> = {
    pick: "保留",
    reword: "改说明",
    squash: "压缩到上一个",
    fixup: "并入上一个（丢弃说明）",
    drop: "丢弃",
  };

  export function rowsOf(plan: InteractiveRebasePlan): RebaseRow[] {
    return plan.commits.map((commit) => ({ oid: commit.oid, action: "pick", commit }));
  }

  /** 分组：每个 pick/reword 开始一组，其后的 squash/fixup 归入该组；drop 不打断分组。 */
  export function groupsOf(rows: RebaseRow[]): RebaseRow[][] {
    const groups: RebaseRow[][] = [];
    for (const row of rows) {
      if (row.action === "drop") continue;
      if ((row.action === "squash" || row.action === "fixup") && groups.length > 0) {
        groups[groups.length - 1].push(row);
      } else {
        groups.push([row]);
      }
    }
    return groups;
  }

  /** 这一组需要编辑说明：第一步是改说明，或组里有压缩（squash）。 */
  export function groupNeedsMessage(group: RebaseRow[]): boolean {
    return group[0].action === "reword" || group.slice(1).some((row) => row.action === "squash");
  }

  /** 未编辑时的说明：改说明沿用原文；压缩时把第一步与各 squash 的说明依次拼接（fixup 的说明丢弃）。 */
  export function defaultMessage(group: RebaseRow[]): string {
    const parts = [group[0], ...group.slice(1).filter((row) => row.action === "squash")];
    return parts.map((row) => row.commit.message.trim()).filter(Boolean).join("\n\n");
  }

  function firstLine(text: string): string {
    return text.trim().split("\n")[0] ?? "";
  }

  /** 最终序列预览：与后端按计划执行后的历史一致（由旧到新）。 */
  export function previewOf(rows: RebaseRow[], messages: Record<string, string>): RebaseResultCommit[] {
    return groupsOf(rows).map((group) => {
      const head = group[0];
      const message = groupNeedsMessage(group) ? (messages[head.oid] ?? defaultMessage(group)).trim() : head.commit.message.trim();
      return {
        head: head.oid,
        members: group.map((row) => row.oid),
        message,
        summary: firstLine(message),
        reworded: groupNeedsMessage(group),
      };
    });
  }

  /** 计划的问题（为空表示可以开始）。 */
  export function planProblem(rows: RebaseRow[], messages: Record<string, string>, original: string[]): string | null {
    const kept = rows.filter((row) => row.action !== "drop");
    if (kept.length === 0) return "至少要保留一个提交。";
    if (kept[0].action === "squash" || kept[0].action === "fixup") return "第一个保留的提交不能压缩到上一个提交里。";
    for (const group of groupsOf(rows)) {
      if (groupNeedsMessage(group) && !(messages[group[0].oid] ?? defaultMessage(group)).trim()) {
        return `${firstLine(group[0].commit.message) || group[0].oid.slice(0, 7)} 的说明不能为空。`;
      }
    }
    const unchanged = rows.every((row) => row.action === "pick") && rows.map((row) => row.oid).join() === original.join();
    return unchanged ? "计划与当前历史相同：调整顺序或修改动作后才能开始。" : null;
  }

  /** 提交给后端的步骤：说明只写在需要说明的组的第一步上。 */
  export function stepsOf(rows: RebaseRow[], messages: Record<string, string>): RebaseStep[] {
    const heads = new Map<string, string>();
    for (const group of groupsOf(rows)) {
      if (groupNeedsMessage(group)) heads.set(group[0].oid, (messages[group[0].oid] ?? defaultMessage(group)).trim());
    }
    return rows.map((row) => {
      const message = heads.get(row.oid);
      return message === undefined ? { oid: row.oid, action: row.action } : { oid: row.oid, action: row.action, message };
    });
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type { InteractiveRebaseResult, OpenedRepository } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * 交互式变基：从所选提交起（含该提交）到当前 HEAD，按应用顺序逐行编辑动作、调整顺序、改说明，
   * 下方实时预览变基后的提交序列。已推送时追加确认并说明之后需要安全强推。
   * 冲突时交回外壳的合并界面继续或中止。不推送。
   */
  interface Props {
    opened: OpenedRepository;
    /** 变基起点（所选提交的父提交）；所选提交本身是第一行。 */
    base: string;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    onDone: (result: InteractiveRebaseResult) => void;
    onGeneration?: (generation: number) => void;
    returnFocus?: HTMLElement | null;
  }

  let { opened, base, disabled, nextId, onClose, onDone, onGeneration, returnFocus = null }: Props = $props();

  let plan = $state<InteractiveRebasePlan | null>(null);
  let rows = $state<RebaseRow[]>([]);
  let messages = $state<Record<string, string>>({});
  let loading = $state(false);
  let working = $state(false);
  let confirming = $state(false);
  let failure = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let dragging = $state<string | null>(null);

  let groups = $derived(groupsOf(rows));
  let preview = $derived(previewOf(rows, messages));
  let problem = $derived(plan && rows.length > 0 ? planProblem(rows, messages, plan.commits.map((commit) => commit.oid)) : null);
  let blocked = $derived(disabled || loading || working);
  let dropped = $derived(rows.filter((row) => row.action === "drop").length);

  const WORKING_REASON = "变基进行中，结束后才能修改";
  let seenGeneration = 0;

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  async function load(retried = false) {
    const path = opened.summary.path;
    loading = true;
    failure = null;
    confirming = false;
    try {
      const next = await api.interactiveRebasePlan(path, base, currentGeneration(), nextId());
      if (opened.summary.path !== path) return;
      plan = next;
      rows = rowsOf(next);
      messages = {};
      noteGeneration(next.generation);
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" && !retried && opened.summary.path === path) {
        loading = false;
        await load(true);
        return;
      }
      plan = null;
      rows = [];
      failure = normalized.message;
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void load();
  });

  function setAction(index: number, action: RebaseAction) {
    rows = rows.map((row, at) => (at === index ? { ...row, action } : row));
    confirming = false;
  }

  function move(from: number, to: number) {
    if (to < 0 || to >= rows.length || from === to) return;
    const next = [...rows];
    const [row] = next.splice(from, 1);
    next.splice(to, 0, row);
    rows = next;
    confirming = false;
  }

  function onDrop(target: number) {
    const from = rows.findIndex((row) => row.oid === dragging);
    dragging = null;
    if (from >= 0) move(from, target);
  }

  function groupOf(oid: string): RebaseRow[] | null {
    return groups.find((group) => group[0].oid === oid) ?? null;
  }

  function messageValue(group: RebaseRow[]): string {
    return messages[group[0].oid] ?? defaultMessage(group);
  }

  function setMessage(oid: string, value: string) {
    messages = { ...messages, [oid]: value };
    confirming = false;
  }

  /** 第一步：已推送时先进入确认；未推送直接开始（本窗口即是预览）。 */
  function begin() {
    if (!plan || problem || blocked) return;
    if (plan.published && !confirming) {
      confirming = true;
      return;
    }
    void start();
  }

  async function start() {
    const checked = plan;
    if (!checked || problem || blocked) return;
    working = true;
    failure = null;
    notice = null;
    let reload = false;
    try {
      const result = await api.interactiveRebaseStart(
        opened.summary.path,
        checked.base,
        checked.headOid,
        stepsOf(rows, messages),
        checked.published && confirming,
        Math.max(checked.generation, currentGeneration()),
        nextId(),
      );
      onDone(result);
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      confirming = false;
      if (normalized.code === "stale" || normalized.code === "rebase_head_changed" || normalized.code === "rebase_plan_invalid") {
        // 打开之后仓库有变化：这次没有改写。按最新状态重新读取，编辑需要重新做。
        reload = true;
        notice = "仓库在打开后有变化，没有改写提交。已重新读取，请重新编辑并核对。";
      } else {
        failure = normalized.message;
      }
    } finally {
      working = false;
    }
    if (reload) await load();
  }
</script>

<Modal
  title="交互式变基"
  titleId="interactive-rebase-title"
  icon="list"
  size="xl"
  task="interactiveRebase"
  description="从所选提交到当前提交，按从上到下的顺序重新应用。可以调整顺序、压缩、改说明或丢弃；不会推送。"
  locked={working}
  lockedAction="变基"
  {returnFocus}
  {onClose}
>
  {#if loading && !plan}
    <p class="fp-loading" role="status"><span class="spinner"></span>正在读取要改写的提交…</p>
  {:else if plan}
    <ul class="scope-list fp-facts" style="max-height: none" aria-label="变基对象">
      <li>当前分支 · {plan.branch}</li>
      <li title={plan.base}>起点 · {shortOid(plan.base)}（不改动）</li>
      <li>提交 · {plan.commits.length} 个</li>
    </ul>

    <ol class="irb-rows" aria-label="变基步骤">
      {#each rows as row, index (row.oid)}
        {@const group = groupOf(row.oid)}
        <li
          class="irb-row"
          class:dropped={row.action === "drop"}
          class:member={row.action === "squash" || row.action === "fixup"}
          class:dragging={dragging === row.oid}
          draggable={!working}
          ondragstart={() => (dragging = row.oid)}
          ondragend={() => (dragging = null)}
          ondragover={(event) => event.preventDefault()}
          ondrop={(event) => {
            event.preventDefault();
            onDrop(index);
          }}
          aria-label={`${shortOid(row.oid)} ${row.commit.summary}`}
        >
          <div class="irb-line">
            <span class="irb-grip" aria-hidden="true">⋮⋮</span>
            <select
              class="select irb-action"
              aria-label={`${shortOid(row.oid)} 的动作`}
              value={row.action}
              title={working ? WORKING_REASON : "这一步的动作"}
              disabled={working}
              onchange={(event) => setAction(index, event.currentTarget.value as RebaseAction)}
            >
              {#each Object.entries(ACTION_LABELS) as [value, label] (value)}
                <option {value}>{label}</option>
              {/each}
            </select>
            <code class="fp-oid">{shortOid(row.oid)}</code>
            <span class="fp-summary truncate" title={row.commit.message}>{row.commit.summary || "（无说明）"}</span>
            <span class="fp-meta">{row.commit.authorName}</span>
            <button
              type="button"
              class="icon-btn"
              aria-label={`上移 ${shortOid(row.oid)}`}
              title={working ? WORKING_REASON : index === 0 ? "已经是第一步" : "上移一步（更早应用）"}
              disabled={working || index === 0}
              onclick={() => move(index, index - 1)}
            ><Icon name="arrow-up" size={14} /></button>
            <button
              type="button"
              class="icon-btn"
              aria-label={`下移 ${shortOid(row.oid)}`}
              title={working ? WORKING_REASON : index === rows.length - 1 ? "已经是最后一步" : "下移一步（更晚应用）"}
              disabled={working || index === rows.length - 1}
              onclick={() => move(index, index + 1)}
            ><Icon name="arrow-down" size={14} /></button>
          </div>
          {#if group && groupNeedsMessage(group)}
            <label class="irb-message">
              <span>{group.length > 1 && group.slice(1).some((member) => member.action === "squash") ? `合并后的说明（${group.length} 个提交）` : "新说明"}</span>
              <textarea
                class="textarea"
                rows="3"
                aria-label={`${shortOid(row.oid)} 的说明`}
                value={messageValue(group)}
                title={working ? WORKING_REASON : undefined}
                disabled={working}
                oninput={(event) => setMessage(row.oid, event.currentTarget.value)}
              ></textarea>
            </label>
          {/if}
        </li>
      {/each}
    </ol>

    <section class="fp-section" aria-label="变基后预览">
      <h3 class="fp-heading">
        变基后（由旧到新）<span class="fp-count">{preview.length}</span>
        {#if dropped > 0}<span class="fp-meta">丢弃 {dropped} 个</span>{/if}
      </h3>
      {#if preview.length === 0}
        <p class="fp-empty">没有保留的提交。</p>
      {:else}
        <ol class="fp-list" aria-label="变基后的提交">
          {#each preview as result (result.head)}
            <li class="fp-row" title={result.message}>
              <span class="fp-summary truncate">{result.summary || "（无说明）"}</span>
              {#if result.members.length > 1}<span class="fp-count">合并 {result.members.length} 个</span>{/if}
              {#if result.reworded}<span class="fp-meta">新说明</span>{/if}
              <span class="fp-meta">{result.members.map((oid) => shortOid(oid)).join(" + ")}</span>
            </li>
          {/each}
        </ol>
      {/if}
    </section>

    {#if plan.published}
      <div class="callout warn" role="status">
        <Icon name="alert" size={15} />
        <span>{plan.note}</span>
      </div>
    {:else}
      <div class="callout info">
        <Icon name="info" size={15} />
        <span>{plan.note}</span>
      </div>
    {/if}
    {#if problem}
      <p class="irb-problem" role="status">{problem}</p>
    {/if}
  {/if}

  {#if confirming && plan}
    <div class="callout warn" role="alert">
      <Icon name="alert" size={15} />
      <span>
        确认改写已推送的 {plan.commits.length} 个提交？变基后本地与远程会分叉，之后需要用「强制推送（安全）」更新远程；
        其他人基于旧提交的工作需要重新整合。变基本身不会推送。
      </span>
    </div>
  {/if}
  {#if notice && !failure}
    <div class="callout info" role="status">
      <Icon name="info" size={15} />
      <span>{notice}</span>
    </div>
  {/if}
  {#if failure}
    <div class="callout error" role="alert">
      <Icon name="alert-circle" size={15} />
      <span>{failure}</span>
    </div>
  {/if}

  {#snippet footer()}
    <button type="button" class="btn btn-ghost" title={disabled ? BUSY_REASON : undefined} disabled={blocked} onclick={() => void load()}>
      <Icon name="refresh" size={14} />重新读取
    </button>
    <span class="spacer"></span>
    {#if confirming}
      <button type="button" class="btn btn-secondary" title={working ? WORKING_REASON : undefined} disabled={working} onclick={() => (confirming = false)}>返回</button>
      <button type="button" class="btn btn-danger" title={disabled ? BUSY_REASON : undefined} disabled={blocked || !!problem} onclick={() => void start()}>
        {#if working}<span class="spinner"></span>{:else}<Icon name="alert" size={14} />{/if}
        确认改写并开始
      </button>
    {:else}
      <button type="button" class="btn btn-secondary" title={working ? "变基进行中，结束后才能关闭" : undefined} disabled={working} onclick={onClose}>取消</button>
      <button
        type="button"
        class="btn btn-primary"
        title={disabled ? BUSY_REASON : problem ?? undefined}
        disabled={blocked || !plan || !!problem}
        onclick={begin}
      >
        {#if working}<span class="spinner"></span>{:else}<Icon name="check" size={14} />{/if}
        {plan?.published ? "开始变基…" : "开始变基"}
      </button>
    {/if}
  {/snippet}
</Modal>
