<script lang="ts" module>
  import type { RemoteOpenPhase } from "../remote-worktree";

  export const REMOTE_OPEN_PHASE_LABELS: Record<RemoteOpenPhase, string> = {
    connecting: "连接主机",
    verifying: "核对组件",
    installing: "安装组件",
    provisioning: "创建或克隆",
    opening: "打开仓库",
    reading: "读取状态",
  };

  const ORDER: RemoteOpenPhase[] = ["connecting", "verifying", "installing", "provisioning", "opening", "reading"];

  /** 这次打开要经过的阶段：安装只在发生或已确认时列出，创建/克隆只在新建或克隆时列出。 */
  export function remoteOpenPhases(options: { install: boolean; provision: boolean }): RemoteOpenPhase[] {
    return ORDER.filter((phase) =>
      phase === "installing" ? options.install : phase === "provisioning" ? options.provision : true);
  }

  /** 失败阶段对应的下一步：只给可操作的建议，不回显原始诊断。 */
  export function remoteOpenNextStep(phase: RemoteOpenPhase, code: string): string {
    if (code === "ssh_host_key_untrusted") return "先在系统 known_hosts 中确认这台主机的密钥，再重试。";
    if (code === "ssh_auth_failed" || code === "password_required") return "检查密钥、ssh-agent 或设置里保存的密码，再重试。";
    if (code === "remote_ssh_disabled" || code === "target_unavailable") return "在设置中开启远程 SSH 并启用这台主机。";
    switch (phase) {
      case "connecting":
        return "检查网络、主机地址与 SSH 认证后重试；也可以在设置中测试这台主机。";
      case "verifying":
        return "在设置中测试这台主机，确认远端系统受支持、组件可读取后重试。";
      case "installing":
        return "检查远端目录权限与磁盘空间后重新确认安装。";
      case "provisioning":
        return "检查目标目录与克隆地址；已开始的操作可用「重连核对上次操作」核对结果。";
      case "opening":
        return "确认路径是 Git 仓库且当前账号可读后重试。";
      case "reading":
        return "重新打开仓库再次读取状态。";
    }
  }
</script>

<script lang="ts">
  import RemoteOpenStatus from "./RemoteOpenStatus.svelte";

  /**
   * 打开/克隆/新建远端仓库的分阶段进度：阶段列表、当前阶段、已用时间；失败时标出失败阶段与下一步。
   * 正在进行时沿用 RemoteOpenStatus 的文案与计时（上传字节进度也在那里）。
   */
  let {
    phases,
    current = null,
    failed = null,
    label = null,
    started = null,
    next = null,
  }: {
    phases: RemoteOpenPhase[];
    current?: RemoteOpenPhase | null;
    failed?: RemoteOpenPhase | null;
    label?: string | null;
    started?: number | null;
    next?: string | null;
  } = $props();

  const marker = $derived(failed ?? current);
  const index = $derived(marker ? phases.indexOf(marker) : -1);

  function stateOf(phase: RemoteOpenPhase, position: number): "done" | "current" | "failed" | "pending" {
    if (failed === phase) return "failed";
    if (!failed && current === phase) return "current";
    return index >= 0 && position < index ? "done" : "pending";
  }
</script>

<div class="remote-open-progress" data-remote-open-progress>
  <ol class="remote-open-steps" aria-label="连接阶段">
    {#each phases as phase, position (phase)}
      {@const state = stateOf(phase, position)}
      <li
        class={`remote-open-step ${state}`}
        data-phase={phase}
        data-state={state}
        aria-current={state === "current" ? "step" : undefined}
      >
        <span class="remote-open-mark" aria-hidden="true">{state === "done" ? "✓" : state === "failed" ? "✕" : position + 1}</span>
        <span>{REMOTE_OPEN_PHASE_LABELS[phase]}</span>
        {#if state === "failed"}<span class="sr-only">（失败）</span>{:else if state === "done"}<span class="sr-only">（已完成）</span>{/if}
      </li>
    {/each}
  </ol>
  {#if failed}
    <p class="hint remote-open-failed" data-remote-failed-phase={failed}>
      在「{REMOTE_OPEN_PHASE_LABELS[failed]}」阶段失败。下一步：{next ?? remoteOpenNextStep(failed, "")}
    </p>
  {:else if label && started !== null}
    <p class="hint"><RemoteOpenStatus {label} {started} /></p>
  {/if}
</div>
