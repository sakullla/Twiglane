<script lang="ts">
  import { api } from "../api";
  import {
    buildAutolinkRenderRuns,
    validateAutolinkUrl,
    type AutolinkRule,
  } from "../autolinks";
  import { normalizeError } from "../errors";
  import { toasts } from "../toasts.svelte";

  interface Props {
    text: string;
    rules?: readonly AutolinkRule[];
    /** 搜索高亮关键词（可选），与自动链接共存。 */
    query?: string;
    /** 可选打开链接回调（默认经 api.openDocumentUrl 安全打开并在失败时推送错误通知）。 */
    onOpenUrl?: (url: string) => void | Promise<void>;
  }

  let { text, rules = [], query = "", onOpenUrl }: Props = $props();

  let runs = $derived(buildAutolinkRenderRuns(text, rules, query));

  async function openLink(url: string): Promise<void> {
    const error = validateAutolinkUrl(url);
    if (error) {
      toasts.error(`无法打开链接：${error}`, { dedupeKey: "autolink-open-error" });
      return;
    }
    try {
      if (onOpenUrl) {
        await onOpenUrl(url);
      } else {
        await api.openDocumentUrl(url);
      }
    } catch (caught) {
      const failure = normalizeError(caught);
      toasts.error(`无法打开链接：${failure.message}`, { dedupeKey: "autolink-open-error" });
    }
  }

  /**
   * 直接在 `<a>` 节点注册原生事件监听，避免 Svelte 5 根委托把 mousedown / click 先冒泡到外层行节点。
   */
  function bindAutolink(node: HTMLAnchorElement, initialUrl: string) {
    let currentUrl = initialUrl;

    const onMouseDown = (event: MouseEvent) => {
      if (event.button === 1) event.preventDefault();
      event.stopPropagation();
    };
    const onClick = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      void openLink(currentUrl);
    };
    const onAuxClick = (event: MouseEvent) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      void openLink(currentUrl);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        void openLink(currentUrl);
      }
    };

    node.addEventListener("mousedown", onMouseDown);
    node.addEventListener("click", onClick);
    node.addEventListener("auxclick", onAuxClick);
    node.addEventListener("keydown", onKeyDown);

    return {
      update(nextUrl: string) {
        currentUrl = nextUrl;
      },
      destroy() {
        node.removeEventListener("mousedown", onMouseDown);
        node.removeEventListener("click", onClick);
        node.removeEventListener("auxclick", onAuxClick);
        node.removeEventListener("keydown", onKeyDown);
      },
    };
  }
</script>

{#each runs as run, runIndex (runIndex)}{#if run.kind === "link"}<a
      class="autolink"
      href={run.url}
      title={run.url}
      target="_blank"
      rel="noopener noreferrer"
      data-autolink-url={run.url}
      use:bindAutolink={run.url}
    >{#each run.parts as part, partIndex (partIndex)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</a>{:else}{#each run.parts as part, partIndex (partIndex)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}{/if}{/each}

<style>
  .autolink {
    color: var(--accent-text);
    text-decoration: underline;
    text-decoration-color: color-mix(in srgb, var(--accent-text) 50%, transparent);
    text-underline-offset: 2px;
    cursor: pointer;
    border-radius: var(--radius-hair);
  }

  .autolink:hover {
    text-decoration-color: currentColor;
  }

  .autolink:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
</style>
