<script lang="ts">
  import Popover from "./Popover.svelte";
  import { detectLanguage, languageName, LANGUAGE_OPTIONS } from "../syntax/languages";
  import { effectiveLanguage, languageOverride, PLAIN, setLanguageOverride, setSyntaxEnabled, syntaxPrefs } from "../syntax/prefs.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 语法高亮语言选择：显示当前文件按什么语言着色，点开可以搜索全部语言、改回自动推断或按纯文本显示。
   * 选择按扩展名记住（同类文件处处生效），总开关关闭时这里给出一键打开。
   */
  interface Props {
    path: string;
    contained?: boolean;
  }

  let { path, contained = false }: Props = $props();

  let open = $state(false);
  let query = $state("");
  let button = $state<HTMLButtonElement | null>(null);
  let active = $state(0);

  let detected = $derived(detectLanguage(path));
  let override = $derived(languageOverride(path));
  let current = $derived(effectiveLanguage(path));
  let label = $derived(!syntaxPrefs.enabled ? "高亮已关闭" : languageName(current));
  let ext = $derived((path.split(/[\\/]/).pop() ?? path).includes(".") ? `.${(path.split(".").pop() ?? "").toLowerCase()}` : "这类文件");

  type Choice = { id: string | null; name: string; hint?: string };
  let choices = $derived.by<Choice[]>(() => {
    const needle = query.trim().toLowerCase();
    const fixed: Choice[] = [
      { id: null, name: "自动推断", hint: detected ? languageName(detected) : "按扩展名，推断不到时为纯文本" },
      { id: PLAIN, name: "纯文本", hint: "不着色" },
    ];
    const all = LANGUAGE_OPTIONS.filter(
      (option) =>
        !needle ||
        option.name.toLowerCase().includes(needle) ||
        option.id.includes(needle) ||
        option.aliases.some((alias) => alias.includes(needle)),
    ).map((option) => ({ id: option.id, name: option.name, hint: option.id }));
    return needle ? [...fixed.filter((choice) => choice.name.includes(needle)), ...all] : [...fixed, ...all];
  });

  $effect(() => {
    if (open) active = query.trim() ? 0 : Math.max(0, choices.findIndex((choice) => choice.id === (override ?? null)));
  });

  function toggle() {
    query = "";
    active = Math.max(0, choices.findIndex((choice) => choice.id === (override ?? null)));
    open = !open;
  }

  function close(refocus = true) {
    open = false;
    if (refocus) button?.focus({ preventScroll: true });
  }

  function pick(choice: Choice) {
    if (!syntaxPrefs.enabled) setSyntaxEnabled(true);
    setLanguageOverride(path, choice.id);
    close();
  }
</script>

<div class="menu-anchor lang-picker" class:contained>
  <button
    type="button"
    class="lang-chip"
    class:off={!syntaxPrefs.enabled || current === null}
    aria-haspopup="listbox"
    aria-expanded={open}
    aria-label={`语法高亮语言：${label}`}
    title={override ? `已为 ${ext} 手动指定语言，点击修改` : "语法高亮语言（按扩展名自动推断），点击修改"}
    bind:this={button}
    onclick={toggle}
  >
    <Icon name="code" size={12} />
    <span class="truncate">{label}</span>
    {#if override}<span class="lang-pin" aria-hidden="true"></span>{/if}
    {#if contained}<Icon name="chevron-down" size={12} />{/if}
  </button>
  {#if open && button}
    <Popover
      {contained}
      anchor={button}
      label="语言"
      searchLabel="搜索语言"
      placeholder={`为 ${ext} 选择语言…`}
      width={292}
      maxHeight={420}
      bind:query
      bind:active
      count={choices.length}
      onChoose={(index) => choices[index] && pick(choices[index])}
      onClose={close}
    >
      {#snippet notice()}
        {#if contained || !syntaxPrefs.enabled}
          <div class="lang-actions">
            {#if contained}
              <button type="button" class="btn btn-ghost btn-sm" onclick={() => close()}>
                <Icon name="chevron-left" size={14} />差异工具
              </button>
            {/if}
            {#if !syntaxPrefs.enabled}
              <button type="button" class="btn btn-primary btn-sm" onclick={() => { setSyntaxEnabled(true); close(); }}>
                打开语法高亮
              </button>
            {/if}
          </div>
        {/if}
      {/snippet}
      {#snippet list(listId)}
        {#each choices as choice, index (choice.id ?? "auto")}
          <button
            type="button"
            class="lang-option"
            class:active={index === active}
            id={`${listId}-${index}`}
            data-index={index}
            role="option"
            tabindex="-1"
            aria-selected={(override ?? null) === choice.id}
            onmousemove={() => (active = index)}
            onclick={() => pick(choice)}
          >
            <span class="lang-name">{choice.name}</span>
            {#if choice.hint}<small>{choice.hint}</small>{/if}
            {#if (override ?? null) === choice.id}<Icon name="check" size={13} />{/if}
          </button>
        {:else}
          <p class="lang-empty">没有匹配的语言</p>
        {/each}
      {/snippet}
    </Popover>
  {/if}
</div>
