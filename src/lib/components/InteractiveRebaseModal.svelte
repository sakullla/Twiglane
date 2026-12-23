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
  import { onMount, tick } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type { InteractiveRebaseResult, OpenedRepository } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";
  import Kbd from "./Kbd.svelte";
  import Modal from "./Modal.svelte";
  import { formatShortcutLabel } from "../shortcut-bindings.svelte";
  import SelectMenu, { type SelectMenuOption } from "./SelectMenu.svelte";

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
  /** 拖动时悬停的目标行与落点方向：画一条清晰的插入指示线提示放下后的精确位置。 */
  let dropTarget = $state<number | null>(null);
  let dropEdge = $state<"above" | "below" | null>(null);
  let rowsEl = $state<HTMLOListElement | null>(null);

  let groups = $derived(groupsOf(rows));
  let preview = $derived(previewOf(rows, messages));
  let problem = $derived(plan && rows.length > 0 ? planProblem(rows, messages, plan.commits.map((commit) => commit.oid)) : null);
  let blocked = $derived(disabled || loading || working);
  let dropped = $derived(rows.filter((row) => row.action === "drop").length);
  let reordered = $derived(Boolean(plan) && rows.map((row) => row.oid).join() !== plan!.commits.map((commit) => commit.oid).join());
  let squashed = $derived(rows.filter((row) => row.action === "squash" || row.action === "fixup").length);
  let reworded = $derived(rows.filter((row) => row.action === "reword").length);
  let dragFrom = $derived(dragging ? rows.findIndex((row) => row.oid === dragging) : -1);

  /** 行内快捷键：与 git rebase -i 的动作首字母一致。 */
  const ACTION_KEYS: Record<string, RebaseAction> = { p: "pick", r: "reword", s: "squash", f: "fixup", d: "drop" };
  const ACTION_KEY_HINT: Record<RebaseAction, string> = { pick: "P", reword: "R", squash: "S", fixup: "F", drop: "D" };
  /** 下拉里的短标签（完整含义在选项的 title 与快捷键说明里），保证窄列里不被截断。 */
  const ACTION_SHORT: Record<RebaseAction, string> = { pick: "保留", reword: "改说明", squash: "压缩到上一个", fixup: "并入上一个", drop: "丢弃" };
  /** 动作下拉统一用 SelectMenu（R20）：名称 + 完整说明，右侧标出行内快捷键字母。 */
  const ACTION_OPTIONS: SelectMenuOption[] = (Object.keys(ACTION_LABELS) as RebaseAction[]).map((action) => ({
    value: action,
    label: ACTION_SHORT[action],
    detail: ACTION_LABELS[action],
    tag: ACTION_KEY_HINT[action],
  }));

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

  function startRowDrag(event: DragEvent, row: RebaseRow) {
    if (blocked) {
      event.preventDefault();
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest("textarea, button")) {
      event.preventDefault();
      return;
    }
    dragging = row.oid;
    dropTarget = null;
    dropEdge = null;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      try {
        event.dataTransfer.setData("text/plain", row.oid);
      } catch {
        // 测试环境可能提供只读 dataTransfer。
      }
    }
  }

  function endRowDrag() {
    dragging = null;
    dropTarget = null;
    dropEdge = null;
  }

  function overRowDrag(event: DragEvent, index: number) {
    if (!dragging || blocked) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    if (dragFrom === index) {
      dropTarget = null;
      dropEdge = null;
      return;
    }
    const rect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect?.();
    const edge: "above" | "below" =
      rect && rect.height > 0 && event.clientY > 0
        ? event.clientY < rect.top + rect.height / 2
          ? "above"
          : "below"
        : dragFrom > index
          ? "above"
          : "below";
    dropTarget = index;
    dropEdge = edge;
  }

  function onDrop(target: number) {
    const from = rows.findIndex((row) => row.oid === dragging);
    const edge = dropTarget === target && dropEdge ? dropEdge : from > target ? "above" : "below";
    dragging = null;
    dropTarget = null;
    dropEdge = null;
    if (blocked || from < 0 || from === target) return;
    const to = edge === "above" ? (from < target ? target - 1 : target) : from < target ? target : target + 1;
    move(from, to);
  }

  /** 移动后把焦点放回同一行的同一个控件（到边界被禁用时退回动作下拉）。 */
  async function moveAndKeepFocus(index: number, to: number, part: "action" | "up" | "down") {
    const oid = rows[index]?.oid;
    move(index, to);
    if (!oid) return;
    await tick();
    const row = rowsEl?.querySelector<HTMLElement>(`[data-irb-oid="${oid}"]`);
    // 动作下拉是 SelectMenu：焦点落在它的触发按钮上。
    const actionTrigger = row?.querySelector<HTMLElement>(".irb-action .select-menu-trigger");
    const preferred = part === "action" ? actionTrigger : row?.querySelector<HTMLElement>(`[data-irb-part="${part}"]`);
    const target = preferred && !(preferred as HTMLButtonElement).disabled ? preferred : actionTrigger;
    target?.focus();
    row?.scrollIntoView({ block: "nearest" });
  }

  /** P/R/S/F/D 改动作，Alt+↑/↓ 移动一步；在说明输入框里不拦截。 */
  function onRowKeydown(event: KeyboardEvent, index: number) {
    if (working || event.isComposing) return;
    const target = event.target as HTMLElement | null;
    if (target?.tagName === "TEXTAREA") return;
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      const to = event.key === "ArrowUp" ? index - 1 : index + 1;
      const part = target?.dataset.irbPart === "up" || target?.dataset.irbPart === "down" ? target.dataset.irbPart : "action";
      void moveAndKeepFocus(index, to, part as "action" | "up" | "down");
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const action = ACTION_KEYS[event.key.toLowerCase()];
    if (!action) return;
    event.preventDefault();
    setAction(index, action);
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

  let confirmEl = $state<HTMLElement | null>(null);

  /** 第一步：已推送时先进入确认（滚到确认说明）；未推送直接开始（本窗口即是预览）。 */
  async function begin() {
    if (!plan || problem || blocked) return;
    if (plan.published && !confirming) {
      confirming = true;
      await tick();
      confirmEl?.scrollIntoView?.({ block: "nearest" });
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
    <ul class="irb-facts" aria-label="变基对象">
      <li title={plan.branch}><Icon name="branch" size={13} /><span class="truncate">{plan.branch}</span></li>
      <li title={plan.base}>起点 <code>{shortOid(plan.base)}</code>（不改动）</li>
      <li>提交 · {plan.commits.length} 个</li>
      {#if plan.published}<li class="warn" title={plan.publishedRefs.join("\n")}><Icon name="cloud" size={13} />已推送</li>{/if}
    </ul>

    <div class="irb-layout">
      <div class="irb-editor">
        <div class="irb-col-head">
          <span>应用顺序：最早在上，最新在下</span>
          <span class="irb-keys" aria-hidden="true">
            <kbd>P</kbd>保留 <kbd>R</kbd>改说明 <kbd>S</kbd>压缩 <kbd>F</kbd>并入（丢弃说明） <kbd>D</kbd>丢弃 · <Kbd keys="Alt+ArrowUp" /> <Kbd keys="Alt+ArrowDown" />移动
          </span>
        </div>
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <ol
          class="irb-rows"
          class:is-reordering={dragging !== null}
          aria-label="变基步骤"
          bind:this={rowsEl}
          ondragleave={(event) => {
            if (!rowsEl?.contains(event.relatedTarget as Node | null)) {
              dropTarget = null;
              dropEdge = null;
            }
          }}
        >
          {#each rows as row, index (row.oid)}
            {@const group = groupOf(row.oid)}
            {@const edge = dropTarget === index ? dropEdge : null}
            <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
            <li
              class={`irb-row action-${row.action}`}
              class:dropped={row.action === "drop"}
              class:member={row.action === "squash" || row.action === "fixup"}
              class:dragging={dragging === row.oid}
              class:drop-above={edge === "above"}
              class:drop-below={edge === "below"}
              data-irb-oid={row.oid}
              data-drop-position={edge ?? undefined}
              draggable={!blocked}
              ondragstart={(event) => startRowDrag(event, row)}
              ondragend={endRowDrag}
              ondragover={(event) => overRowDrag(event, index)}
              ondrop={(event) => {
                event.preventDefault();
                onDrop(index);
              }}
              onkeydown={(event) => onRowKeydown(event, index)}
              aria-label={`${shortOid(row.oid)} ${row.commit.summary}`}
            >
              <div class="irb-line">
                <span class="irb-grip" aria-hidden="true" title="拖动调整顺序">⋮⋮</span>
                <span class="irb-step" aria-hidden="true">{index + 1}</span>
                <SelectMenu
                  class="irb-action"
                  label={`${shortOid(row.oid)} 的动作`}
                  value={row.action}
                  options={ACTION_OPTIONS}
                  width={260}
                  title="这一步的动作（快捷键 P/R/S/F/D）"
                  disabled={working}
                  disabledReason={WORKING_REASON}
                  onChange={(next) => setAction(index, next as RebaseAction)}
                />
                <code class="fp-oid">{shortOid(row.oid)}</code>
                <span class="fp-summary truncate" title={row.commit.message}>{row.commit.summary || "（无说明）"}</span>
                <span class="fp-meta">{row.commit.authorName}</span>
                <span class="irb-move">
                  <button
                    type="button"
                    class="icon-btn"
                    data-irb-part="up"
                    aria-label={`上移 ${shortOid(row.oid)}`}
                    title={working ? WORKING_REASON : index === 0 ? "已经是第一步" : `上移一步（更早应用，${formatShortcutLabel("Alt+ArrowUp")}）`}
                    disabled={working || index === 0}
                    onclick={() => void moveAndKeepFocus(index, index - 1, "up")}
                  ><Icon name="arrow-up" size={14} /></button>
                  <button
                    type="button"
                    class="icon-btn"
                    data-irb-part="down"
                    aria-label={`下移 ${shortOid(row.oid)}`}
                    title={working ? WORKING_REASON : index === rows.length - 1 ? "已经是最后一步" : `下移一步（更晚应用，${formatShortcutLabel("Alt+ArrowDown")}）`}
                    disabled={working || index === rows.length - 1}
                    onclick={() => void moveAndKeepFocus(index, index + 1, "down")}
                  ><Icon name="arrow-down" size={14} /></button>
                </span>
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
      </div>

      <section class="irb-result" aria-label="变基后预览">
        <h3 class="fp-heading">
          <span>变基后（由旧到新）</span><span class="fp-count">{preview.length}</span>
        </h3>
        <div class="irb-tally">
          {#if !reordered && reworded === 0 && squashed === 0 && dropped === 0}
            <span class="irb-tag">尚未调整</span>
          {/if}
          {#if reordered}<span class="irb-tag info">顺序已调整</span>{/if}
          {#if reworded > 0}<span class="irb-tag info">改说明 {reworded} 个</span>{/if}
          {#if squashed > 0}<span class="irb-tag accent">压缩 {squashed} 个</span>{/if}
          {#if dropped > 0}<span class="irb-tag danger">丢弃 {dropped} 个</span>{/if}
        </div>
        {#if preview.length === 0}
          <p class="fp-empty">没有保留的提交。</p>
        {:else}
          <ol class="irb-result-list" aria-label="变基后的提交">
            {#each preview as result, position (result.head)}
              <li class="irb-result-row" title={result.message}>
                <span class="irb-step" aria-hidden="true">{position + 1}</span>
                <span class="irb-result-main">
                  <span class="fp-summary truncate">{result.summary || "（无说明）"}</span>
                  <span class="irb-result-sub">
                    <span class="fp-meta">{result.members.map((oid) => shortOid(oid)).join(" + ")}</span>
                    {#if result.members.length > 1}<span class="fp-count">合并 {result.members.length} 个</span>{/if}
                    {#if result.reworded}<span class="fp-meta irb-new">新说明</span>{/if}
                  </span>
                </span>
              </li>
            {/each}
          </ol>
        {/if}
      </section>
    </div>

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
  {/if}

  {#if confirming && plan}
    <div class="callout warn" role="alert" bind:this={confirmEl}>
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
    {#if problem && plan && !confirming}
      <span class="irb-problem" role="status" title={problem}><Icon name="info" size={13} /><span class="truncate">{problem}</span></span>
    {/if}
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
        onclick={() => void begin()}
      >
        {#if working}<span class="spinner"></span>{:else}<Icon name="check" size={14} />{/if}
        {plan?.published ? "开始变基…" : "开始变基"}
      </button>
    {/if}
  {/snippet}
</Modal>

<style>
  .irb-rows.is-reordering :global(.irb-grip) {
    cursor: grabbing;
  }

  .irb-row.drop-above::after,
  .irb-row.drop-below::after {
    content: "";
    position: absolute;
    left: var(--space-8);
    right: var(--space-8);
    height: 2px;
    border-radius: var(--radius-pill);
    background: var(--accent);
    pointer-events: none;
    z-index: 2;
  }

  .irb-row.drop-above::after {
    top: -1px;
  }

  .irb-row.drop-below::after {
    bottom: -1px;
  }
</style>
