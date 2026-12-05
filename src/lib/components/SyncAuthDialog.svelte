<script lang="ts">
  import type { AuthTarget, HttpCredential } from "../types";
  import { BUSY_REASON } from "../ui";
  import HttpAuthForm from "./HttpAuthForm.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * 同步时的就地登录：获取、拉取、推送、发布、删除远程分支、安全强推在 HTTP(S) 认证失败后弹出。
   * 提交后由外壳用同一参数重试一次；再次被拒绝时窗口保留（清空密码），重试在途时不能重复提交或关闭。
   * 凭据只对 `target` 这一个协议 + 主机生效，只作为这一次 Git 进程的认证头。
   */
  interface Props {
    target: AuthTarget;
    /** 被重试的操作名称，例如「推送」。 */
    action: string;
    message: string;
    /** 这组登录被服务器拒绝的次数：每次拒绝都清空密码。 */
    rejections: number;
    submitting: boolean;
    onSubmit: (credential: HttpCredential) => void;
    onClose: () => void;
  }

  let { target, action, message, rejections, submitting, onSubmit, onClose }: Props = $props();

  let username = $state("");
  let password = $state("");
  // 保存到凭据助手需要用户主动勾选。
  let remember = $state(false);
  let missing = $derived(!username.trim() || !password);

  // 被拒绝后清空密码，用户名和「保存」选择保留。
  $effect(() => {
    if (rejections > 0) password = "";
  });

  function submit() {
    if (submitting || missing) return;
    onSubmit({ username: username.trim(), password, remember, target });
  }
</script>

<Modal
  title={`登录 ${target.host}`}
  titleId="sync-auth-title"
  icon="user"
  size="sm"
  description={`${action}需要登录 ${target.scheme}://${target.host}。登录后会重试一次${action}。`}
  locked={submitting}
  lockedAction={action}
  {onClose}
>
  <div class="form-grid" data-sync-auth>
    <HttpAuthForm
      idPrefix="sync-auth"
      {message}
      rejected={rejections > 0}
      bind:username
      bind:password
      bind:remember
      disabled={submitting}
      rememberLabel="成功后保存到系统凭据助手"
      rememberHint="之后同步不再询问；没有配置凭据助手时不会保存"
      hint="凭据只作为这一次操作的认证头发给该主机，不写进远程地址、Git 配置或 Twiglane 的数据。启用了双重验证的平台请使用访问令牌。"
      onSubmit={submit}
    />
  </div>
  {#snippet footer()}
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" title={submitting ? BUSY_REASON : undefined} disabled={submitting} onclick={onClose}>取消</button>
    <button
      type="button"
      class="btn btn-primary"
      title={submitting ? BUSY_REASON : missing ? "先填写用户名和密码" : undefined}
      disabled={submitting || missing}
      onclick={submit}
    >
      {#if submitting}<span class="spinner"></span>{:else}<Icon name="user" size={14} />{/if}
      登录并重试
    </button>
  {/snippet}
</Modal>
