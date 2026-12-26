<script lang="ts">
  import { tick, onDestroy } from "svelte";
  import { api, pickFile } from "../../api";
  import { BUSY_REASON } from "../../ui";
  import type { RemoteSshSettings, SshProbe, SshTarget, SshTargetInput } from "../../types";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import Icon from "../Icon.svelte";
  import SelectMenu from "../SelectMenu.svelte";

  let { disabled }: { disabled: boolean } = $props();
  export function enabled() { return ssh.enabled; }

  /* ---- 远程 SSH 主机簿（R3） --------------------------------------------
     这一节自己读取并写回主机簿，外壳的设置接口不变：主机记录不是外壳状态。
     三条不变量在这里可见：总开关缺省关闭、密码只有布尔状态、失败保留草稿。 */

  type SshDraft = SshTargetInput;

  let ssh = $state<RemoteSshSettings>({ enabled: false, targets: [] });
  let sshLoaded = $state(false);
  let sshMessage = $state<{ tone: "error" | "info"; text: string } | null>(null);
  let sshDraft = $state<SshDraft | null>(null);
  let sshDraftPassword = $state("");
  let sshTest = $state<{
    requestId: string;
    targetId: string;
    status: "running" | "ok" | "failed";
    text: string;
    probe?: SshProbe;
  } | null>(null);
  let sshInstall = $state<{
    targetId: string;
    peerRevision: string;
    version: string;
    size: number;
    confirmationId: string;
    progress: number | null;
  } | null>(null);

  const sshTestRunning = $derived(sshTest?.status === "running");
  let operation = $state("");
  let loadFailed = $state(false);
  let editor = $state<HTMLDivElement | null>(null);
  let editorTrigger: HTMLElement | null = null;
  let addButton = $state<HTMLButtonElement | null>(null);
  let original = $state<SshDraft | null>(null);
  let portText = $state("22");
  let discard = $state<((leave: boolean) => void) | null>(null);
  let removal = $state<{ target: SshTarget; passwordOnly: boolean } | null>(null);
  const savedTarget = $derived(ssh.targets.find((target) => target.id === sshDraft?.id));
  const sameAddress = $derived(savedTarget && savedTarget.host === sshDraft?.host
    && savedTarget.user === sshDraft?.user && savedTarget.port === Number(portText));
  const busyReason = $derived(operation || (disabled ? BUSY_REASON : null));
  const blocked = $derived(busyReason || (!sshLoaded ? "请先读取主机簿" : null));
  const hostBlocked = $derived(blocked || (sshDraft ? "请先保存或取消当前主机编辑" : sshTestRunning ? "正在测试连接" : null));

  export function savingChanges() { return !!operation; }
  export function dirty() {
    if (!sshDraft || !original) return false;
    return sshDraftPassword.length > 0 || portText !== String(original.port)
      || (Object.keys(original) as Array<keyof SshDraft>).some((key) => sshDraft?.[key] !== original?.[key]);
  }

  export async function confirmLeave(): Promise<boolean> {
    if (operation || discard) return false;
    if (!dirty()) return true;
    return new Promise((resolve) => { discard = resolve; });
  }

  function answerDiscard(leave: boolean) {
    const resolve = discard;
    discard = null;
    if (leave) closeEditor();
    resolve?.(leave);
  }

  onDestroy(() => {
    discard?.(false);
    sshDraftPassword = "";
  });
  function sshErrorText(error: unknown): string {
    const value = error as { message?: string } | null;
    if (value && typeof value.message === "string" && value.message.length > 0) return value.message;
    return "操作未完成，请检查后重试。";
  }

  function sshDraftId(): string {
    const source = typeof crypto !== "undefined" ? crypto : undefined;
    if (source && "randomUUID" in source) return source.randomUUID();
    return `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function replaceTarget(targets: SshTarget[], saved: SshTarget): SshTarget[] {
    return targets.some((item) => item.id === saved.id)
      ? targets.map((item) => item.id === saved.id ? saved : item)
      : [...targets, saved];
  }

  async function loadSsh() {
    loadFailed = false;
    sshLoaded = false;
    sshMessage = null;
    // 浏览器预览与未接这一节的宿主没有原生命令：保持关闭，不把读取失败当成已启用。
    if (typeof api.remoteSshSettings !== "function") {
      sshLoaded = true;
      return;
    }
    try {
      const loaded = await api.remoteSshSettings();
      // 只接受形状正确的响应：老宿主或缺这一节的 mock 返回 undefined，
      // 不能把它当成"已启用"，也不能让界面读一个 undefined。
      if (loaded && typeof loaded === "object" && Array.isArray(loaded.targets)) {
        ssh = { enabled: loaded.enabled === true, targets: loaded.targets };
      }
    } catch (error) {
      loadFailed = true;
      sshMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      sshLoaded = !loadFailed;
    }
  }

  void loadSsh();

  async function toggleSsh(enabled: boolean) {
    if (blocked || sshTestRunning) return;
    operation = "正在保存 SSH 设置";
    sshMessage = null;
    try {
      await api.setRemoteSshEnabled(enabled);
      // 写回成功后才改变显示：失败时界面仍读作原来的关闭状态。
      ssh = { ...ssh, enabled };
      if (!enabled) {
        sshTest = null;
        sshInstall = null;
      }
    } catch (error) {
      sshMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      operation = "";
    }
  }

  function openEditor(trigger: HTMLElement) {
    editorTrigger = trigger;
    original = sshDraft;
    portText = String(sshDraft?.port ?? 22);
    sshTest = null;
    sshInstall = null;
    void tick().then(() => {
      editor?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
      editor?.scrollIntoView?.({ block: "nearest" });
    });
  }

  function closeEditor() {
    sshDraft = null;
    sshDraftPassword = "";
    original = null;
    const trigger = editorTrigger;
    editorTrigger = null;
    void tick().then(() => {
      if (trigger?.isConnected && !trigger.closest("[inert]")) trigger.focus();
      else if (!trigger?.isConnected) addButton?.focus();
    });
  }

  function beginCreate(trigger: HTMLElement) {
    if (hostBlocked) return;
    sshMessage = null;
    sshDraftPassword = "";
    sshDraft = {
      id: sshDraftId(),
      displayName: "",
      host: "",
      port: 22,
      user: "",
      authMethod: "key",
      identityFile: null,
      sshConfig: null,
      defaultPath: null,
      enabled: true,
      sharedHostId: null,
    };
    openEditor(trigger);
  }

  function beginEdit(target: SshTarget, trigger: HTMLElement) {
    if (hostBlocked) return;
    sshMessage = null;
    sshDraftPassword = "";
    sshDraft = {
      id: target.id,
      displayName: target.displayName,
      host: target.host,
      port: target.port,
      user: target.user,
      authMethod: target.authMethod,
      identityFile: target.identityFile,
      sshConfig: target.sshConfig,
      defaultPath: target.defaultPath,
      enabled: target.enabled,
      sharedHostId: target.sharedHostId,
    };
    openEditor(trigger);
  }

  function editDraft(patch: Partial<SshDraft>) {
    if (!sshDraft || operation) return;
    sshDraft = { ...sshDraft, ...patch };
  }

  async function saveDraft() {
    if (!sshDraft || blocked) return;
    if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
      sshMessage = { tone: "error", text: "端口必须是 1 到 65535 之间的整数。" };
      editor?.querySelector<HTMLInputElement>("[aria-label=端口]")?.focus();
      return;
    }
    const draft = { ...sshDraft, port: Number(portText) };
    operation = "正在保存主机";
    let hostSaved = false;
    sshMessage = null;
    try {
      const saved = await api.saveRemoteSshTarget({ ...draft });
      hostSaved = true;
      let next = replaceTarget(ssh.targets, saved);
      // 主机配置已经落盘：先同步到界面列表，再写钥匙串密码，避免密码写入失败时已保存的主机从列表消失。
      ssh = { ...ssh, targets: next };
      // 密码只在用户填了内容时写入钥匙串；留空表示不改动已保存的密码。
      if (draft.authMethod === "password" && sshDraftPassword.length > 0) {
        await api.setRemoteSshPassword(saved.id, sshDraftPassword);
        next = replaceTarget(next, { ...saved, hasPassword: true });
        ssh = { ...ssh, targets: next };
      }
      closeEditor();
    } catch (error) {
      sshMessage = { tone: "error", text: hostSaved
        ? "主机已保存，密码未能保存。可单独重试保存密码。"
        : sshErrorText(error) };
    } finally {
      operation = "";
    }
  }

  async function toggleTarget(target: SshTarget) {
    if (hostBlocked) return;
    operation = "正在保存主机";
    sshTest = null;
    sshInstall = null;
    sshMessage = null;
    try {
      const saved = await api.saveRemoteSshTarget({
        id: target.id,
        displayName: target.displayName,
        host: target.host,
        port: target.port,
        user: target.user,
        authMethod: target.authMethod,
        identityFile: target.identityFile,
        sshConfig: target.sshConfig,
        defaultPath: target.defaultPath,
        enabled: !target.enabled,
        sharedHostId: target.sharedHostId,
      });
      ssh = { ...ssh, targets: replaceTarget(ssh.targets, { ...saved, hasPassword: target.hasPassword }) };
    } catch (error) {
      sshMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      operation = "";
    }
  }

  async function confirmRemoval() {
    if (!removal || blocked) return;
    const { target, passwordOnly } = removal;
    removal = null;
    if (!ssh.targets.includes(target) || (passwordOnly ? savedTarget !== target : !!hostBlocked)) return;
    operation = passwordOnly ? "正在删除密码" : "正在删除主机";
    sshMessage = null;
    try {
      if (passwordOnly) {
        await api.deleteRemoteSshPassword(target.id);
        ssh = { ...ssh, targets: replaceTarget(ssh.targets, { ...target, hasPassword: false }) };
      } else {
        await api.deleteRemoteSshTarget(target.id);
        ssh = { ...ssh, targets: ssh.targets.filter((item) => item.id !== target.id) };
        if (sshTest?.targetId === target.id) sshTest = null;
        if (sshInstall?.targetId === target.id) sshInstall = null;
      }
    } catch (error) {
      // 记录和钥匙串分两步删除。第二步失败时重新读取列表，避免重复删除。
      if (!passwordOnly) await loadSsh();
      sshMessage = { tone: "error", text: passwordOnly
        ? "未能删除保存的密码，请重试。"
        : "删除主机未完整完成，请核对主机簿及钥匙串。" + sshErrorText(error) };
    } finally {
      operation = "";
      await tick();
      if (passwordOnly) editor?.querySelector<HTMLInputElement>("input[type=password]")?.focus();
      else addButton?.focus();
    }
  }

  async function savePasswordForDraft() {
    const target = savedTarget;
    if (!target || !sameAddress || blocked || !sshDraftPassword || sshDraft?.authMethod !== "password") return;
    operation = "正在保存密码";
    sshMessage = null;
    try {
      await api.setRemoteSshPassword(target.id, sshDraftPassword);
      sshDraftPassword = "";
      ssh = { ...ssh, targets: replaceTarget(ssh.targets, { ...target, hasPassword: true }) };
      sshMessage = { tone: "info", text: "密码已保存到系统钥匙串。" };
    } catch {
      sshMessage = { tone: "error", text: "未能保存密码，请重试。" };
    } finally {
      operation = "";
    }
  }

  async function pickPath(key: "identityFile" | "sshConfig") {
    const draft = sshDraft;
    if (!draft || blocked) return;
    try {
      const picked = await pickFile(key === "identityFile" ? "选择私钥文件" : "选择 SSH 配置文件");
      if (picked && draft === sshDraft) editDraft({ [key]: picked });
    } catch (error) {
      if (draft === sshDraft) sshMessage = { tone: "error", text: sshErrorText(error) };
    }
  }

  async function runSshTest(target: SshTarget) {
    if (blocked || sshDraft || !target.enabled || !ssh.enabled) return;
    const requestId = sshDraftId();
    sshTest = { requestId, targetId: target.id, status: "running", text: "正在测试连接…" };
    sshInstall = null;
    sshMessage = null;
    try {
      const probe = await api.testRemoteSsh(requestId, target.id);
      // 与失败分支一致：只有仍属于当前请求的结果才更新界面。
      // 已经被取消或被新一次测试取代的迟到成功结果直接丢弃，
      // 不能把旧请求的"连接成功"盖在当前状态上。
      if (sshTest?.requestId !== requestId) return;
      sshTest = {
        requestId,
        targetId: target.id,
        status: "ok",
        text: probe.agentCompatible
          ? `连接成功：${probe.system}/${probe.architecture}，远端组件 ${probe.agentVersion ?? ""} 可复用。`
          : `连接成功：${probe.system}/${probe.architecture}，远端组件需要安装。`,
        probe,
      };
    } catch (error) {
      // 取消与失败都落在这里；提示按真实原因显示，不把"已取消"说成"失败"。
      if (sshTest?.requestId === requestId) {
        sshTest = { requestId, targetId: target.id, status: "failed", text: sshErrorText(error) };
      }
    }
  }

  async function cancelSshTest() {
    if (!sshTest || sshTest.status !== "running") return;
    // 取消由原生中止进程树；这里只发请求，状态等真实结果回来再改。
    const { requestId } = sshTest;
    try {
      await api.cancelRemoteSsh(requestId);
    } catch (error) {
      if (sshTest?.requestId === requestId) sshMessage = { tone: "error", text: sshErrorText(error) };
    }
  }

  async function prepareInstall(target: SshTarget) {
    const probe = sshTest?.targetId === target.id ? sshTest.probe : undefined;
    if (!probe || hostBlocked || sshInstall || !ssh.enabled || !target.enabled) return;
    operation = "正在核对远端组件";
    sshMessage = null;
    try {
      const outcome = await api.installRemoteSshAgent(
        { requestId: sshDraftId(), targetId: target.id, peerRevision: probe.peerRevision },
        () => {},
      );
      if (outcome.kind === "reused") {
        sshMessage = { tone: "info", text: `远端组件 ${outcome.version ?? ""} 已可复用，未传输任何字节。` };
        return;
      }
      if (outcome.kind === "install_required" && outcome.confirmationId) {
        sshInstall = {
          targetId: target.id,
          peerRevision: probe.peerRevision,
          version: outcome.version ?? "",
          size: outcome.size ?? 0,
          confirmationId: outcome.confirmationId,
          progress: null,
        };
        return;
      }
      sshMessage = { tone: "error", text: "远端组件安装没有返回可核实的信息。" };
    } catch (error) {
      sshMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      operation = "";
    }
  }

  async function confirmInstall() {
    if (!sshInstall || hostBlocked || !ssh.enabled || sshInstall.targetId !== sshTest?.targetId
        || sshInstall.peerRevision !== sshTest.probe?.peerRevision) return;
    operation = "正在安装远端组件";
    const pending = sshInstall;
    sshMessage = null;
    try {
      const outcome = await api.installRemoteSshAgent(
        {
          requestId: sshDraftId(),
          targetId: pending.targetId,
          peerRevision: pending.peerRevision,
          confirmationId: pending.confirmationId,
        },
        (progress) => {
          const percent =
            progress.totalBytes > 0
              ? Math.min(100, Math.round((progress.sentBytes / progress.totalBytes) * 100))
              : null;
          if (sshInstall && sshInstall.confirmationId === pending.confirmationId) {
            sshInstall = { ...pending, progress: percent };
          }
        },
      );
      sshInstall = null;
      sshMessage = { tone: "info", text: `已安装远端组件 ${outcome.version ?? ""}。` };
    } catch (error) {
      // 失败或取消都不留下"已安装"的印象，也不假装进度完成。
      sshInstall = null;
      sshMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      operation = "";
    }
  }


  const SSH_AUTH_OPTIONS = [
    { value: "key", label: "密钥" },
    { value: "agent", label: "ssh-agent" },
    { value: "password", label: "密码" },
  ];
</script>

<div class="settings-section-head">
  <span class="settings-section-icon" aria-hidden="true"><Icon name="cloud" size={15} /></span>
  <div class="settings-section-titles">
    <h2 id="settings-remote-title">远程 SSH</h2>
    <p>通过 SSH 打开远端主机上的仓库。密码只保存在系统钥匙串。</p>
  </div>
  {#if ssh.enabled}
    <span class="chip ok">已开启</span>
  {:else}
    <span class="chip skip">已关闭</span>
  {/if}
</div>
<div class="settings-group">
  <label class="settings-row switch">
    <span class="settings-label">
      启用远程 SSH
      <small>关闭时不建立任何新的 SSH 连接；已保存的主机与密码仍保留，活动会话不受影响</small>
    </span>
    <input
      type="checkbox"
      checked={ssh.enabled}
      aria-label="启用远程 SSH"
      title={blocked ?? (sshTestRunning ? "正在测试连接" : "关闭后不建立新的 SSH 连接，主机与密码保留")}
      disabled={!!blocked || sshTestRunning}
      onchange={(event) => {
        const input = event.currentTarget as HTMLInputElement;
        // 复选框会先变成用户点的状态；写回成功后由 checked 的新值更新。
        input.checked = ssh.enabled;
        void toggleSsh(!ssh.enabled);
      }}
    />
  </label>
</div>

<div class="settings-subhead">
  <div>
    <h3>主机簿</h3>
    <p>逐台启停，并单独测试连接与远端组件。</p>
  </div>
  {#if !sshDraft}
    <button type="button" class="btn btn-secondary btn-sm" data-ssh-add bind:this={addButton} disabled={!!hostBlocked} title={hostBlocked ?? undefined} onclick={(event) => beginCreate(event.currentTarget)}>
      <Icon name="plus" size={13} />添加主机
    </button>
  {/if}
</div>

{#snippet result()}
{#if sshMessage}
  <p
    class={`settings-inline-note ${sshMessage.tone}`}
    role={sshMessage.tone === "error" ? "alert" : "status"}
    data-ssh-message={sshMessage.tone}
  >
    {sshMessage.text}
  </p>
{/if}
{/snippet}

{#if !sshDraft}{@render result()}{/if}

{#if loadFailed}
  <div class="settings-actions">
    <button type="button" class="btn btn-secondary btn-sm" onclick={() => void loadSsh()}>重新读取主机簿</button>
  </div>
{:else if !sshLoaded || operation}
  <p class="settings-inline-note" role="status">{operation || "正在读取主机簿…"}</p>
{:else if ssh.targets.length === 0 && !sshDraft}
  <div class="settings-empty">
    <Icon name="cloud" size={16} />
    <span>主机簿还是空的。添加主机后可以逐台启停，并单独测试连接与远端组件。</span>
  </div>
{/if}

{#if sshDraft}
  <div class="settings-group settings-editor" data-ssh-editor bind:this={editor} inert={!!operation} aria-busy={!!operation}>
    <div class="host-editor-head">
      <strong>{savedTarget ? "编辑主机" : "添加主机"}</strong>
      {#if dirty()}<span class="chip warn">未保存</span>{/if}
    </div>
    <div class="host-address">
      <label class="settings-label">
        显示名
        <input
          class="input"
          aria-label="显示名"
          placeholder="用于在主机簿中识别"
          value={sshDraft.displayName}
          oninput={(event) => editDraft({ displayName: event.currentTarget.value })}
        />
      </label>
      <label class="settings-label">
        用户名
        <input
          class="input"
          aria-label="用户名"
          spellcheck="false"
          autocomplete="off"
          value={sshDraft.user}
          oninput={(event) => editDraft({ user: event.currentTarget.value })}
        />
      </label>
      <label class="settings-label">
        主机
        <input
          class="input"
          aria-label="主机"
          autocomplete="off"
          spellcheck="false"
          placeholder="地址或 SSH 配置中的别名"
          value={sshDraft.host}
          oninput={(event) => editDraft({ host: event.currentTarget.value })}
        />
      </label>
      <label class="settings-label">
        端口
        <input
          class="input"
          aria-label="端口"
          inputmode="numeric"
          bind:value={portText}
          aria-invalid={portText && (!/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) ? "true" : undefined}
        />
      </label>
    </div>
    <div class="settings-row">
      <span class="settings-label">
        认证方式<small>推荐密钥或 ssh-agent；密码仅保存在系统钥匙串</small>
      </span>
      <SelectMenu
        label="认证方式"
        width={220}
        value={sshDraft.authMethod}
        options={SSH_AUTH_OPTIONS}
        onChange={(value) => editDraft({ authMethod: value as SshDraft["authMethod"] })}
      />
    </div>
    {#if sshDraft.authMethod === "key"}
      <div class="settings-row">
        <span class="settings-label">私钥文件<small>{sshDraft.identityFile ?? "可选；留空时使用 ssh-agent 或默认身份文件"}</small></span>
        <div class="settings-actions">
          <button type="button" class="btn btn-secondary btn-sm" onclick={() => void pickPath("identityFile")}>
            选择私钥
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onclick={() => editDraft({ identityFile: null })}
          >
            清除
          </button>
        </div>
      </div>
      {#if sshDraft.identityFile}
        <p class="settings-note sr-only" data-ssh-identity>{sshDraft.identityFile}</p>
      {/if}
    {/if}
    {#if sshDraft.authMethod === "password"}
      <div class="settings-row">
        <span class="settings-label">
          SSH 密码<small>仅保存在系统钥匙串，不会写入配置文件</small>
        </span>
        <input
          class="input"
          type="password"
          autocomplete="new-password"
          aria-label="SSH 密码"
          value={sshDraftPassword}
          oninput={(event) => (sshDraftPassword = (event.currentTarget as HTMLInputElement).value)}
        />
      </div>
      {#if savedTarget && sameAddress}
        {@const target = savedTarget}
        <div class="settings-actions end">
          {#if target.hasPassword}
            <button type="button" class="btn btn-ghost btn-sm st-danger-text" onclick={() => (removal = { target, passwordOnly: true })}>
              删除已保存密码
            </button>
          {/if}
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            title={blocked ?? (sshDraftPassword.length === 0 ? "先填写要保存的密码" : "保存到系统钥匙串")}
            disabled={!!blocked || sshDraftPassword.length === 0}
            onclick={() => void savePasswordForDraft()}
          >
            保存密码
          </button>
        </div>
      {:else}
        <p class="settings-note">保存主机后，填写的密码将写入系统钥匙串。</p>
      {/if}
    {/if}
    <div class="settings-row">
      <span class="settings-label">SSH 配置文件<small>{sshDraft.sshConfig ?? "可选；指定后只用该文件解析有效配置"}</small></span>
      <div class="settings-actions">
        <button type="button" class="btn btn-secondary btn-sm" onclick={() => void pickPath("sshConfig")}>
          选择配置
        </button>
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => editDraft({ sshConfig: null })}>
          清除
        </button>
      </div>
    </div>
    {#if sshDraft.sshConfig}
      <p class="settings-note sr-only" data-ssh-config>{sshDraft.sshConfig}</p>
    {/if}
    <div class="settings-row">
      <label class="settings-label" for="ssh-default-path">默认目录<small>远端仓库的默认绝对路径</small></label>
      <input
        id="ssh-default-path"
        class="input"
        value={sshDraft.defaultPath ?? ""}
        placeholder="/srv/repo 或 C:/repo"
        oninput={(event) => editDraft({ defaultPath: event.currentTarget.value || null })}
      />
    </div>
    {@render result()}
    <div class="settings-actions end host-editor-actions">
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => dirty() ? void confirmLeave() : closeEditor()}
      >
        取消
      </button>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        title={blocked ?? undefined}
        disabled={!!blocked}
        onclick={() => void saveDraft()}
      >
        保存主机
      </button>
    </div>
  </div>
{/if}

{#if ssh.targets.length > 0}
  <ul class="settings-list" aria-label="SSH 主机">
    {#each ssh.targets as target (target.id)}
      <li class="settings-list-item ssh" data-ssh-target={target.id} class:off={!target.enabled}>
        <div class="settings-list-main">
          <span class="settings-list-icon"><Icon name="terminal" size={14} /></span>
          <span class="settings-list-text">
            <strong>{target.displayName}</strong>
            <code>{target.user}@{target.host}:{target.port}{target.defaultPath ? ` · ${target.defaultPath}` : ""}</code>
            <span class="chip-row">
              <span class="chip">
                {target.authMethod === "password"
                  ? "密码认证"
                  : target.authMethod === "agent"
                    ? "ssh-agent"
                    : "密钥认证"}
              </span>
              <span class={`chip ${target.hasPassword ? "ok" : "skip"}`}>
                {target.hasPassword ? "已保存密码" : "未保存密码"}
              </span>
              <span class={`chip ${target.enabled ? "ok" : "skip"}`}>
                {target.enabled ? "已启用" : "已停用"}
              </span>
            </span>
          </span>
          <span class="settings-list-actions wrap">
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              disabled={!ssh.enabled || !target.enabled || !!hostBlocked}
              title={!ssh.enabled ? "远程 SSH 已关闭" : !target.enabled ? "这台主机已停用" : hostBlocked ?? undefined}
              onclick={() => void runSshTest(target)}
            >
              测试连接
            </button>
            <button type="button" class="btn btn-ghost btn-sm" disabled={!!hostBlocked} title={hostBlocked ?? undefined} onclick={(event) => beginEdit(target, event.currentTarget)}>
              编辑
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              aria-pressed={target.enabled}
              disabled={!!hostBlocked}
              title={hostBlocked ?? undefined}
              onclick={() => void toggleTarget(target)}
            >
              {target.enabled ? "停用" : "启用"}
            </button>
            <button type="button" class="btn btn-ghost btn-sm st-danger-text" disabled={!!hostBlocked} title={hostBlocked ?? undefined} onclick={() => (removal = { target, passwordOnly: false })}>
              删除
            </button>
          </span>
        </div>
        {#if sshTest && sshTest.targetId === target.id}
          <div class={`settings-list-detail ${sshTest.status}`}>
            <p
              role={sshTest.status === "failed" ? "alert" : "status"}
              data-ssh-test={sshTest.status}
            >
              {#if sshTest.status === "running"}<span class="spinner"></span>{:else if sshTest.status === "ok"}<Icon name="check-circle" size={13} />{:else}<Icon name="alert-circle" size={13} />{/if}
              {sshTest.text}
            </p>
            {#if sshTest.status === "running"}
              <button type="button" class="btn btn-ghost btn-sm" onclick={() => void cancelSshTest()}>
                取消测试
              </button>
            {/if}
            {#if sshTest.status === "ok" && sshTest.probe && !sshTest.probe.agentCompatible && !sshInstall}
              <button
                type="button"
                class="btn btn-primary btn-sm"
                disabled={!!hostBlocked} title={hostBlocked ?? undefined}
                onclick={() => void prepareInstall(target)}
              >
                安装远端组件
              </button>
            {/if}
          </div>
        {/if}
        {#if sshInstall && sshInstall.targetId === target.id}
          <div class="settings-list-detail">
            <p role="status">
              将向该主机安装 Twiglane 远端组件 {sshInstall.version}（{sshInstall.size} 字节）。安装会先写入临时文件并核对摘要，通过后才原子替换。
            </p>
            {#if sshInstall.progress !== null}
              <div class="update-progress-row">
                <div
                  class="update-progress"
                  role="progressbar"
                  aria-label="远端组件传输进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={sshInstall.progress}
                >
                  <div style={`width: ${sshInstall.progress}%;`}></div>
                </div>
                <small>{sshInstall.progress}%</small>
              </div>
            {/if}
            <div class="settings-actions">
              <button type="button" class="btn btn-primary btn-sm" disabled={!!hostBlocked} title={hostBlocked ?? undefined} onclick={() => void confirmInstall()}>
                确认安装
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                disabled={!!hostBlocked} title={hostBlocked ?? undefined}
                onclick={() => {
                  sshInstall = null;
                }}
              >
                取消安装
              </button>
            </div>
          </div>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

{#if discard}
  <ConfirmDialog
    title="主机设置还有未保存的修改"
    titleId="settings-host-discard-title"
    icon="alert"
    tone="warning"
    focus="cancel"
    message="放弃后，本次填写的主机信息和未保存的密码将被清除。"
    confirmLabel="放弃修改"
    cancelLabel="继续编辑"
    onConfirm={() => answerDiscard(true)}
    onCancel={() => answerDiscard(false)}
  />
{/if}

{#if removal}
  {@const target = removal.target}
  <ConfirmDialog
    title={removal.passwordOnly ? "删除已保存密码" : "删除主机"}
    titleId="settings-host-remove-title"
    icon="alert"
    message={removal.passwordOnly
      ? `从系统钥匙串删除「${target.displayName}」的密码，主机配置将保留。`
      : `从主机簿移除「${target.displayName}」，同时删除系统钥匙串中对应的密码。远端仓库及文件将保留。`}
    targets={[{ icon: "terminal", name: `${target.user}@${target.host}:${target.port}` }]}
    confirmLabel={removal.passwordOnly ? "删除密码" : "删除主机"}
    onConfirm={() => void confirmRemoval()}
    onCancel={() => (removal = null)}
  />
{/if}

<style>
  .host-editor-head {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding-block: var(--space-10);
  }
  .host-address {
    display: grid;
    gap: var(--space-10) var(--space-16);
    grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
  }
  .host-address > label {
    gap: var(--space-6);
    font-size: var(--text-sm);
  }
  .host-address .input {
    font-weight: var(--weight-normal);
    font-size: var(--text-base);
  }
  .settings-editor > .settings-row {
    padding-block: var(--space-8);
  }
  .host-editor-actions {
    padding-block: var(--space-8);
  }
</style>
