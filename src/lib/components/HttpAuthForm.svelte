<script lang="ts">
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";

  /**
   * HTTP(S) 就地登录表单：克隆与同步共用。只负责输入，不发请求；
   * 密码只绑定在调用方的内存状态里，调用方在关窗或成功后清掉。
   */
  interface Props {
    /** 输入框 id 前缀：克隆沿用 `clone-user` / `clone-password`。 */
    idPrefix: string;
    message: string;
    /** 已经用一组凭据试过且被拒绝：提示改成错误样式。 */
    rejected: boolean;
    username: string;
    password: string;
    remember: boolean;
    disabled: boolean;
    rememberLabel: string;
    rememberHint: string;
    hint: string;
    /** 在密码框按 Enter：调用方自行判断能否提交。 */
    onSubmit: () => void;
  }

  let {
    idPrefix,
    message,
    rejected,
    username = $bindable(),
    password = $bindable(),
    remember = $bindable(),
    disabled,
    rememberLabel,
    rememberHint,
    hint,
    onSubmit,
  }: Props = $props();

  /** 临时显示明文：粘贴访问令牌后核对用；只改输入框类型，不保存。 */
  let reveal = $state(false);
</script>

<div class={`callout ${rejected ? "error" : "warn"}`} role="alert">
  <Icon name="user" size={15} />
  <span>{message}</span>
</div>
<div class="form-group">
  <label class="label" for={`${idPrefix}-user`}>用户名</label>
  <!-- svelte-ignore a11y_autofocus -->
  <input id={`${idPrefix}-user`} class="input" bind:value={username} autocomplete="username" spellcheck="false" autofocus={!username} />
</div>
<div class="form-group">
  <label class="label" for={`${idPrefix}-password`}>密码或访问令牌</label>
  <div class="input-reveal">
    <!-- svelte-ignore a11y_autofocus -->
    <input
      id={`${idPrefix}-password`}
      class="input"
      type={reveal ? "text" : "password"}
      bind:value={password}
      autocomplete="current-password"
      spellcheck="false"
      autofocus={Boolean(username)}
      onkeydown={(event) => {
        if (event.key === "Enter" && !event.isComposing) {
          event.preventDefault();
          onSubmit();
        }
      }}
    />
    <button
      type="button"
      class="icon-btn input-reveal-toggle"
      aria-label={reveal ? "隐藏密码" : "显示密码"}
      aria-pressed={reveal}
      aria-controls={`${idPrefix}-password`}
      title={reveal ? "隐藏密码" : "显示密码，核对粘贴的令牌"}
      onclick={() => (reveal = !reveal)}
    ><Icon name="eye" size={14} /></button>
  </div>
</div>
<label class="confirm-option">
  <input type="checkbox" class="checkbox" bind:checked={remember} title={disabled ? BUSY_REASON : undefined} {disabled} />
  <span>{rememberLabel}<small>{rememberHint}</small></span>
</label>
<p class="hint">{hint}</p>
