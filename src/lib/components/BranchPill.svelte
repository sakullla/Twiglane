<script lang="ts">
  import { effectiveShortcutLabel } from "../shortcut-bindings.svelte";
  import Icon from "./Icon.svelte";

  /** 当前分支按钮：标题栏与多仓工作台侧栏共用，点击由外壳挂载分支弹层。 */
  interface Props {
    /** bar：标题栏胶囊；panel：侧栏仓库卡片里的整行按钮。 */
    layout?: "bar" | "panel";
    branch: string | null;
    detached?: boolean;
    upstreamMissing?: boolean;
    /** 全部本地分支相对上游的汇总：按钮上一枚小点和提示文字。 */
    branchSync?: { pull: number; push: number } | null;
    open?: boolean;
    onBranch: (anchor: HTMLElement) => void;
  }

  let { layout = "bar", branch, detached = false, upstreamMissing = false, branchSync = null, open = false, onBranch }: Props = $props();

  let branchText = $derived(branch ?? "无分支");
  let branchShortcut = $derived(effectiveShortcutLabel("branch.switch"));
  /** 「有 X 个分支需要拉取 · Y 个需要推送」；都为 0 时为空。 */
  let branchSyncText = $derived(
    [
      branchSync && branchSync.pull > 0 ? `${branchSync.pull} 个分支需要拉取` : "",
      branchSync && branchSync.push > 0 ? `${branchSync.push} 个分支需要推送` : "",
    ]
      .filter(Boolean)
      .join(" · "),
  );

  let branchTitle = $derived(
    `当前分支：${branchText}${detached ? "（游离 HEAD）" : upstreamMissing ? "（未关联上游）" : ""}${branchSyncText ? `\n${branchSyncText}（在分支列表里右键可直接拉取或推送）` : ""}\n点击切换分支${branchShortcut ? `（${branchShortcut}）` : ""}`,
  );
</script>

<button
  type="button"
  class="branch-pill"
  class:panel={layout === "panel"}
  data-branch-switch
  data-titlebar-control
  disabled={branch === null}
  aria-label={`当前分支 ${branchText}${branchSyncText ? `，${branchSyncText}` : ""}`}
  aria-haspopup="dialog"
  aria-expanded={open}
  title={branchTitle}
  onclick={(event) => onBranch(event.currentTarget)}
>
  <Icon name="branch" size={15} />
  <span class="truncate">{branchText}</span>
  {#if detached}<span class="branch-hint">游离 HEAD</span>{:else if upstreamMissing}<span class="branch-hint">未关联上游</span>{/if}
  {#if branchSyncText}<span class="branch-sync-dot" data-branch-sync-dot aria-hidden="true"></span>{/if}
  <Icon name="chevron-down" size={13} />
</button>
