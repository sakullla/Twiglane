<script lang="ts">
  import { tick } from "svelte";
  import type { FileNavState } from "../ui";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import { effectiveShortcutLabel } from "../shortcut-bindings.svelte";

  /**
   * 文件切换条：上一个/下一个文件沿用列表顺序与统一命令状态；
   * 文件视图另外提供后退/前进（按本次会话的路径 + 行）与最近打开。
   * 这里的按钮和 file.prev / file.next / file.back / file.forward 读同一份状态，
   * 所以禁用原因不会在按钮与命令面板之间分叉。
   */
  /** steps=false 时只保留后退/前进/最近打开：文件视图里「上一个/下一个」按树序走，用快捷键即可。 */
  let { nav, steps = true }: { nav: FileNavState; steps?: boolean } = $props();
  let prev = $state<HTMLButtonElement | null>(null);
  let next = $state<HTMLButtonElement | null>(null);
  /** 提示里的快捷键读命令当前生效的绑定（随用户改绑更新），不再手拼修饰键文案（R18）。 */
  function withKeys(text: string, command: string): string {
    const label = effectiveShortcutLabel(command);
    return label ? `${text}（${label}）` : text;
  }
  let recentMenu = $state<ContextMenuRequest | null>(null);
  let recentButton = $state<HTMLButtonElement | null>(null);
  /** 菜单在按钮上按下时已被「点外面」收起：随后这次 click 不应再把它打开。 */
  let closedAt = -Infinity;

  /** 走到头时按钮随即禁用，焦点会掉到 body；交给另一个按钮，键盘用户还能接着往回走。 */
  async function run(go: () => void, self: HTMLButtonElement | null, other: HTMLButtonElement | null) {
    go();
    await tick();
    if (self?.disabled && !other?.disabled) other?.focus({ preventScroll: true });
  }

  /**
   * 最近打开改用共享的 ContextMenu（R20）：方向键 / Home / End 移动、回车打开、Esc 或点外面收起，
   * 关闭后焦点回到「最近打开」按钮；不再自建 role=menu。
   */
  function recentEntries(): ContextMenuEntry[] {
    const history = nav.history;
    if (!history) return [];
    const visits = [...history.recent].reverse().slice(0, 12);
    const entries: ContextMenuEntry[] =
      visits.length === 0
        ? [{ heading: "本次会话还没有打开过文件。" }]
        : visits.map((visit, index) => ({
            id: `recent-${index}`,
            label: visit.line ? `${visit.path} · 第 ${visit.line} 行` : visit.path,
            icon: "file" as const,
            title: visit.line ? `${visit.path}:${visit.line}` : visit.path,
            run: () => nav.history?.onOpen(visit.path, visit.line),
          }));
    return [...entries, { separator: true }, { id: "close", label: "收起", icon: "x", run: () => {} }];
  }

  function toggleRecent(): void {
    if (recentMenu) {
      recentMenu = null;
      return;
    }
    if (performance.now() - closedAt < 250) return;
    const rect = recentButton?.getBoundingClientRect();
    recentMenu = { x: rect?.left ?? 0, y: (rect?.bottom ?? 0) + 4, entries: recentEntries(), label: "最近打开的文件" };
  }

  function closeRecent(): void {
    recentMenu = null;
    closedAt = performance.now();
  }
</script>

<div class="file-nav" role="group" aria-label="切换文件">
  {#if nav.history}
    <button
      type="button"
      class="icon-btn sm"
      aria-label="后退"
      title={nav.history.backReason ?? withKeys("回到上一个打开的文件", "file.back")}
      disabled={nav.history.backReason !== null}
      onclick={nav.history.onBack}
    >
      <Icon name="arrow-left" size={15} />
    </button>
    <button
      type="button"
      class="icon-btn sm"
      aria-label="前进"
      title={nav.history.forwardReason ?? withKeys("回到下一个打开的文件", "file.forward")}
      disabled={nav.history.forwardReason !== null}
      onclick={nav.history.onForward}
    >
      <Icon name="arrow-right" size={15} />
    </button>
    <button
      type="button"
      class="icon-btn sm"
      aria-label="最近打开"
      aria-haspopup="menu"
      aria-expanded={recentMenu !== null}
      title="最近打开的文件"
      bind:this={recentButton}
      onclick={toggleRecent}
    >
      <Icon name="history" size={15} />
    </button>
    {#if recentMenu}
      <ContextMenu request={recentMenu} returnFocus={recentButton} onClose={closeRecent} />
    {/if}
  {/if}
  {#if steps}
  <button
    type="button"
    class="icon-btn sm"
    aria-label="上一个文件"
    title={nav.prevReason ?? withKeys("上一个文件", "file.prev")}
    disabled={nav.prevReason !== null}
    bind:this={prev}
    onclick={() => run(nav.onPrev, prev, next)}
  >
    <Icon name="chevron-left" size={15} />
  </button>
  <button
    type="button"
    class="icon-btn sm"
    aria-label="下一个文件"
    title={nav.nextReason ?? withKeys("下一个文件", "file.next")}
    disabled={nav.nextReason !== null}
    bind:this={next}
    onclick={() => run(nav.onNext, next, prev)}
  >
    <Icon name="chevron-right" size={15} />
  </button>
  {#if nav.index >= 0}
    <span
      class="file-nav-pos"
      aria-live="polite"
      aria-label={`第 ${nav.index + 1} / ${nav.total} 个文件`}
      title={`第 ${nav.index + 1} 个文件，共 ${nav.total} 个`}
    >{nav.index + 1}/{nav.total}</span>
  {/if}
  {/if}
</div>
