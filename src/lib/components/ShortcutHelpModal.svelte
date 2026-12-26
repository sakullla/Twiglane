<script module lang="ts">
  import { MODIFIER_LABEL } from "../brand";
  import { COMMANDS } from "../commands";
  import { availableTabDigits, isImeComposing, shortcutMatcher } from "../shortcuts";
  import {
    effectiveShortcutLabel,
    effectiveShortcutTokens,
    isCustomizedBinding,
  } from "../shortcut-bindings.svelte";

  export interface ShortcutEntry {
    id: string;
    title: string;
    hint: string;
    /** 一组或多组可选快捷键组合；组间以「或」分隔，组内键帽按字面渲染（例如 ⌘ / 中的 /）。 */
    keyGroups: string[][];
    keywords?: string;
  }

  export interface ShortcutSection {
    id: string;
    title: string;
    items: ShortcutEntry[];
  }

  /**
   * 从命令注册表（COMMANDS）与全局快捷键单一事实源同源生成快捷键分组：
   * - 全局命令直接读取 `effectiveShortcutTokens`，用户自定义修改/清除后实时同步；
   * - 视图/编辑器/弹层内的局部快捷键按平台修饰键自适应展示。
   */
  export function buildShortcutSections(modifierLabel = MODIFIER_LABEL, workbench = false): ShortcutSection[] {
    const groupOrder: string[] = [];
    const grouped = new Map<string, ShortcutEntry[]>();

    for (const command of COMMANDS) {
      if (!workbench && (command.id.startsWith("workbench.") || command.id === "view.focus")) continue;
      const keys = effectiveShortcutTokens(command.id, modifierLabel);
      if (keys.length === 0) continue;
      if (!grouped.has(command.group)) {
        groupOrder.push(command.group);
        grouped.set(command.group, []);
      }
      grouped.get(command.group)!.push({
        id: command.id,
        title: command.title,
        hint: command.hint,
        keyGroups: [keys],
        keywords: command.keywords,
      });
      if (command.id === "dialog.shortcuts" && !isCustomizedBinding("dialog.shortcuts")) {
        grouped.get(command.group)!.push({
          id: "dialog.shortcuts.question",
          title: "快捷键一览（非输入态）",
          hint: "焦点不在输入框或终端时按 ? 快速打开",
          keyGroups: [["?"]],
          keywords: "help shortcuts 帮助 键盘",
        });
      }
    }

    const sections: ShortcutSection[] = groupOrder.map((group) => ({
      id: `cmd:${group}`,
      title: group,
      items: grouped.get(group) ?? [],
    }));

    if (workbench) {
      const option = modifierLabel === "⌘" ? "⌥" : "Alt";
      const digits = availableTabDigits();
      const workbenchKeys = (grouped.get("仓库") ?? []).filter((item) => item.id.startsWith("workbench."));
      for (const section of sections) section.items = section.items.filter((item) => !item.id.startsWith("workbench."));
      sections.unshift(
        {
          id: "local:workbench",
          title: "多仓工作台",
          items: [
            ...workbenchKeys,
            {
              id: "tabs.cycle",
              title: "切换仓库标签",
              hint: "向后切换，按住 Shift 向前切换。macOS 也使用 Control 键",
              keyGroups: [["Ctrl", "Tab"], ["Ctrl", "⇧", "Tab"]],
            },
            ...(digits
              ? [
                  {
                    id: "tabs.position",
                    title: "按序号跳到仓库",
                    hint: digits.endsWith("9")
                      ? "按标签顺序切换，超过九个时 9 直达最后一个"
                      : "按标签顺序切换，已改绑的序号除外",
                    keyGroups: [[option, digits]],
                  },
                ]
              : []),
            {
              id: "tabs.move",
              title: "调整仓库标签顺序",
              hint: "标签聚焦后左右移动，Shift 加 Home 或 End 移到首尾。也可以直接拖动",
              keyGroups: [["⇧", "←"], ["⇧", "→"]],
            },
            {
              id: "tabs.close",
              title: "关闭聚焦的仓库标签",
              hint: "在标签栏用左右键移动焦点，再按 Delete 关闭",
              keyGroups: [["Delete"]],
            },
            {
              id: "history.read",
              title: "放大提交详情",
              hint: "提交列表按回车阅读，按 Esc 返回之前的布局",
              keyGroups: [["Enter"], ["Esc"]],
            },
          ],
        },
        {
          id: "local:overview",
          title: "多仓总览",
          items: [
            {
              id: "overview.nav",
              title: "上下移动焦点仓库",
              hint: "在多仓总览列表中逐行移动焦点",
              keyGroups: [["J"], ["K"], ["↑"], ["↓"]],
              keywords: "overview move down up j k 总览 移动 导航",
            },
            {
              id: "overview.check",
              title: "勾选当前仓库",
              hint: "切换当前焦点仓库的批量勾选状态；按住 Shift 连续选择",
              keyGroups: [["X"], ["⇧", "Space"]],
              keywords: "overview check select batch x 总览 勾选 批量",
            },
            {
              id: "overview.inspector",
              title: "切换详情面板",
              hint: "展开或收起右侧当前仓库的详情与快捷操作面板",
              keyGroups: [["Space"], ["I"]],
              keywords: "overview inspector detail space i 总览 详情 面板",
            },
            {
              id: "overview.open",
              title: "打开焦点仓库",
              hint: "在标签页中打开并进入当前焦点的仓库",
              keyGroups: [["Enter"]],
              keywords: "overview open enter repo 总览 打开 仓库",
            },
            {
              id: "overview.search",
              title: "聚焦总览搜索框",
              hint: "快速按名称、路径或 branch: 筛选多仓列表",
              keyGroups: [["/"]],
              keywords: "overview search filter branch / 总览 搜索 筛选",
            },
            {
              id: "overview.select",
              title: "选择当前筛选范围",
              hint: "在总览列表选中所有可用位置，保留筛选外的选择",
              keyGroups: [[modifierLabel, "A"]],
              keywords: "overview select all 总览 全选",
            },
            {
              id: "overview.clear",
              title: "清除筛选或收起面板",
              hint: "依次清空总览搜索词、取消批量勾选或收起详情面板",
              keyGroups: [["Esc"]],
              keywords: "overview clear close escape 总览 清除 关闭",
            },
          ],
        },
      );
    }

    const findKeys = effectiveShortcutTokens("view.find", modifierLabel);
    const terminalGroups = [
      effectiveShortcutTokens("terminal.toggle", modifierLabel),
      effectiveShortcutTokens("terminal.new", modifierLabel),
    ].filter((group) => group.length > 0);
    const reviewToggleKeys = effectiveShortcutTokens("review.toggle", modifierLabel);
    const reviewPrevKeys = effectiveShortcutTokens("review.prev", modifierLabel);
    const reviewNextKeys = effectiveShortcutTokens("review.next", modifierLabel);
    const reviewGroups = [reviewToggleKeys, reviewPrevKeys, reviewNextKeys].filter((group) => group.length > 0);
    const reviewToggleLabel = effectiveShortcutLabel("review.toggle", modifierLabel);
    const reviewPrevLabel = effectiveShortcutLabel("review.prev", modifierLabel);
    const reviewNextLabel = effectiveShortcutLabel("review.next", modifierLabel);
    const reviewHintParts = [
      reviewPrevLabel || reviewNextLabel
        ? `${[reviewPrevLabel, reviewNextLabel].filter(Boolean).join(" / ")} 跳转未看文件`
        : "",
      reviewToggleLabel ? `${reviewToggleLabel} 标记已看` : "",
    ].filter(Boolean);

    const diffItems: ShortcutEntry[] = [
      {
        id: "diff.find",
        title: "差异 / 文件内查找",
        hint: "在差异代码或只读文件视图内搜索文本并跳转命中",
        keyGroups: [findKeys.length > 0 ? findKeys : [modifierLabel, "F"]],
        keywords: "find search 查找",
      },
      {
        id: "diff.pickLine",
        title: "行号直点选行 / 范围连选",
        hint: "点击差异行号列自动进入选行模式，按住 Shift 连续勾选",
        keyGroups: [["⇧", "点击行号"]],
        keywords: "pick line stage discard 选行 逐行",
      },
      {
        id: "files.matches",
        title: "跳转搜索命中",
        hint: "全文搜索或文件内查找时跳到下一处，按住 Shift 返回上一处",
        keyGroups: [["F3"], ["⇧", "F3"]],
      },
      {
        id: "editor.save",
        title: "保存文件编辑",
        hint: "在文件视图编辑器中保存当前工作区修改",
        keyGroups: [[modifierLabel, "S"]],
        keywords: "save edit 保存 编辑",
      },
      ...(terminalGroups.length > 0
        ? [
            {
              id: "terminal.clear",
              title: "打开 / 收起并聚焦终端",
              hint: "与命令面板共用同一条终端命令，支持新建标签页",
              keyGroups: terminalGroups,
              keywords: "terminal shell 命令行",
            } satisfies ShortcutEntry,
          ]
        : []),
      {
        id: "dialog.close",
        title: "关闭最上层弹层或对话框",
        hint: "按层级依次关闭菜单、弹层与弹窗并归还焦点",
        keyGroups: [["Esc"]],
        keywords: "close cancel escape 取消",
      },
      ...(reviewGroups.length > 0
        ? [
            {
              id: "nav.review",
              title: "暂存审阅和任务审查的阅读标记与导航",
              hint: `在暂存审阅窗口或审查视图中使用，各自独立记忆。${reviewHintParts.join("，")}`,
              keyGroups: reviewGroups,
              keywords: "review unreviewed 审阅 审查 已看",
            } satisfies ShortcutEntry,
          ]
        : []),
    ];

    sections.push(
      {
        id: "local:files",
        title: "改动列表与多选",
        items: [
          {
            id: "files.nav",
            title: "上下移动文件选择",
            hint: "改动列表和文件树也可用 Page Up / Down 翻页，按住 Shift 扩展选择",
            keyGroups: [["↑"], ["↓"]],
            keywords: "list navigate 导航 PageUp PageDown",
          },
          {
            id: "files.stage",
            title: "暂存 / 取消暂存当前文件",
            hint: "在改动列表中快速切换当前行或已多选文件的暂存状态",
            keyGroups: [["Space"]],
            keywords: "stage unstage 空格",
          },
          {
            id: "staged.directory",
            title: "浏览暂存审阅目录",
            hint: "在本次提交范围中打开审阅。上下移动，左右展开或折叠目录，回车查看文件",
            keyGroups: [["↑"], ["↓"], ["←"], ["→"], ["Enter"]],
            keywords: "暂存 审阅 目录 staged review",
          },
          {
            id: "files.multi",
            title: "多选与范围连选",
            hint: "组合点击文件或提交进行多选批量操作",
            keyGroups: [[modifierLabel, "点击"], ["⇧", "点击"]],
            keywords: "multi select batch 批量",
          },
          {
            id: "files.clearMulti",
            title: "退出多选模式",
            hint: "改动视图多选时回到单个焦点文件",
            keyGroups: [["Esc"]],
            keywords: "clear multi selection 取消多选",
          },
        ],
      },
      {
        id: "local:diff",
        title: "差异阅读与编辑",
        items: diffItems,
      },
      {
        id: "local:tags",
        title: "标签视图",
        items: [
          {
            id: "tags.open",
            title: "查看标签指向的提交",
            hint: "焦点在标签列表时，在提交历史中定位选中标签的目标提交",
            keyGroups: [["Enter"]],
            keywords: "tag commit history 标签 提交",
          },
          {
            id: "tags.delete",
            title: "删除本地标签…",
            hint: "焦点在标签列表时打开删除确认，默认焦点在「取消」",
            keyGroups: [["Delete"], ["Backspace"]],
            keywords: "tag delete remove 标签 删除",
          },
          {
            id: "tags.new",
            title: "新建标签",
            hint: "在标签视图中打开新建表单（焦点不在输入框时）",
            keyGroups: [["N"]],
            keywords: "tag new create 标签 新建",
          },
          {
            id: "tags.search",
            title: "搜索标签",
            hint: "在标签视图中聚焦左栏搜索框（焦点不在输入框时）",
            keyGroups: [["/"]],
            keywords: "tag search find 标签 搜索",
          },
        ],
      },
    );

    return sections.filter((section) => section.items.length > 0);
  }

  export function filterShortcutSections(sections: readonly ShortcutSection[], rawQuery: string): ShortcutSection[] {
    const matches = shortcutMatcher(rawQuery);
    const result: ShortcutSection[] = [];
    for (const section of sections) {
      const items = section.items.filter((item) => matches(
        [section.title, item.title, item.hint, item.keywords, item.id].join(" "), item.keyGroups,
      ));
      if (items.length > 0) result.push({ ...section, items });
    }
    return result;
  }
</script>

<script lang="ts">
  import Icon from "./Icon.svelte";
  import Kbd from "./Kbd.svelte";
  import Modal from "./Modal.svelte";

  interface Props {
    onClose: () => void;
    returnFocus?: HTMLElement | null;
    modifierLabel?: string;
    workbench?: boolean;
    /** 可选直达「设置 → 快捷键」分区进行自定义。 */
    onOpenShortcutSettings?: () => void;
  }

  let {
    onClose,
    returnFocus = null,
    modifierLabel = MODIFIER_LABEL,
    workbench = false,
    onOpenShortcutSettings,
  }: Props = $props();

  let query = $state("");
  let scope = $state("");
  let input = $state<HTMLInputElement>();
  let results = $state<HTMLDivElement>();
  let navigation = $state<HTMLElement>();
  const sections = $derived(buildShortcutSections(modifierLabel, workbench));
  const matches = $derived(filterShortcutSections(sections, query));
  const filtered = $derived(scope ? matches.filter((section) => section.id === scope) : matches);
  const count = $derived(matches.reduce((sum, section) => sum + section.items.length, 0));
  const categories = $derived([
    { id: "", title: "全部", count },
    ...matches.map((section) => ({ id: section.id, title: section.title, count: section.items.length })),
  ]);

  function choose(id: string) {
    scope = id;
    if (results) results.scrollTop = 0;
    if (!id && navigation) navigation.scrollTop = 0;
  }

  function clear() {
    query = "";
    choose("");
    input?.focus();
  }

  function handleKey(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event) || event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() !== "f" || event.shiftKey) return;
      input?.focus();
      input?.select();
    } else if (event.key === "Escape" && query) {
      clear();
    } else if (event.shiftKey) return;
    else if (event.target === input && results && (event.key === "Enter" || event.key === "ArrowDown")) {
      results.focus();
    } else if (event.target === results && event.key === "ArrowUp" && results?.scrollTop === 0) {
      input?.focus();
    } else if (event.target instanceof HTMLElement && navigation?.contains(event.target)) {
      if (event.key === "ArrowRight" && results) results.focus();
      else {
        const index = categories.findIndex((item) => item.id === scope);
        const move = event.key === "Home" ? 0 : event.key === "End" ? categories.length - 1 :
          event.key === "ArrowDown" ? Math.min(categories.length - 1, index + 1) :
          event.key === "ArrowUp" ? Math.max(0, index - 1) : -1;
        if (move < 0) return;
        choose(categories[move].id);
        navigation.querySelectorAll("button")[move]?.focus();
      }
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<Modal
  title="快捷键一览"
  titleId="shortcut-help-title"
  icon="keyboard"
  size="xl"
  {returnFocus}
  {onClose}
>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div class="shortcut-help" role="group" aria-label="查询快捷键" onkeydown={handleKey}>
    <div class="shortcut-help-search">
      <div class="field sm">
        <Icon name="search" size={14} />
        <input
          type="search"
          bind:this={input}
          data-autofocus
          aria-label="搜索快捷键"
          placeholder={`搜索操作或按键，例如 暂存、${modifierLabel === "⌘" ? "⌘K" : "Ctrl+K"}`}
          autocomplete="off"
          spellcheck="false"
          bind:value={query}
          oninput={() => choose("")}
        />
        {#if query}
          <button type="button" class="field-clear" aria-label="清除搜索" onclick={clear}>
            <Icon name="x" size={12} />
          </button>
        {/if}
      </div>
      <span class="shortcut-help-count" aria-live="polite">
        {query.trim() ? `匹配 ${count} 项` : `共 ${count} 项`}
      </span>
    </div>
    <div class="shortcut-browser">
      <nav aria-label="快捷键分类" class="shortcut-nav" bind:this={navigation}>
        {#each categories as item (item.id)}
          <button type="button" aria-current={item.id === scope ? "true" : undefined}
            tabindex={item.id === scope ? 0 : -1} onclick={() => choose(item.id)}>
            <span>{item.title}</span><small>{item.count}</small>
          </button>
        {/each}
      </nav>
      {#if filtered.length === 0}
        <div class="empty compact" role="status" data-shortcut-empty>
          <span class="empty-icon"><Icon name="search" size={20} /></span>
          <strong>没有匹配的快捷键</strong>
          <p>试试更短的关键词，或按分组名（如「视图」「提交」「终端」）筛选。</p>
          <button type="button" class="btn btn-secondary btn-sm" onclick={clear}>显示全部快捷键</button>
        </div>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="shortcut-sections" data-shortcut-sections role="region" aria-label="快捷键列表" tabindex="0" bind:this={results}>
          {#each filtered as section (section.id)}
            <section class="shortcut-section" aria-label={section.title}>
              <h3 class="shortcut-section-title">{section.title}</h3>
              <ul class="shortcut-list">
                {#each section.items as item (item.id)}
                  <li class="shortcut-row" data-shortcut-id={item.id}>
                    <div class="shortcut-meta">
                      <span class="shortcut-title">{item.title}</span>
                      <span class="shortcut-hint">{item.hint}</span>
                    </div>
                    <!-- 键帽统一用 Kbd（R18）：视觉逐键显示，读屏读到完整按键名；多组之间读「或」。 -->
                    <span class="shortcut-keys">
                      {#each item.keyGroups as group, groupIndex (`${item.id}:g${groupIndex}`)}
                        {#if groupIndex > 0}<span class="shortcut-or">或</span>{/if}
                        <Kbd keys={group} {modifierLabel} />
                      {/each}
                    </span>
                  </li>
                {/each}
              </ul>
            </section>
          {/each}
        </div>
      {/if}
    </div>
  </div>

  {#snippet footer()}
    <span class="hint"><Kbd keys="Esc" /> {query ? "清除搜索" : "关闭"} · <Kbd keys={[modifierLabel, "F"]} /> 搜索</span>
    <span class="spacer"></span>
    {#if onOpenShortcutSettings}
      <button type="button" class="btn btn-ghost" onclick={() => onOpenShortcutSettings?.()}>
        <Icon name="settings" size={13} />自定义快捷键…
      </button>
    {/if}
    <button type="button" class="btn btn-secondary" onclick={onClose}>关闭</button>
  {/snippet}
</Modal>
