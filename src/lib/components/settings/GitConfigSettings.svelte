<script module lang="ts">
  import type { GitConfigEntry, GitConfigScope, GitConfigSource, GitConfigValueKind } from "../../types";

  /** 前端展示用的配置项说明；分组与取值类型与后端 CONFIG_KEYS 一致（旧后端缺 spec 时以此为准）。 */
  export interface GitConfigFieldMeta {
    key: string;
    group: string;
    label: string;
    hint: string;
    kind: GitConfigValueKind;
    options?: readonly { value: string; label: string }[];
    placeholder?: string;
    /** 是否允许显式写入空值（gpg.format、gpg.program 空值会让 Git 解析失败）。 */
    allowEmpty: boolean;
    /** 本机仓库可用的路径选择器。 */
    picker?: "file" | "directory";
  }

  /** 一项未保存的修改：写入某个值（可为空串），或清除该作用域的值。 */
  export type GitConfigDraft = { op: "set"; value: string } | { op: "unset" };

  export const GIT_CONFIG_GROUP_ORDER = ["identity", "commit", "signing", "sync", "merge", "core"] as const;

  export const GIT_CONFIG_GROUP_LABELS: Readonly<Record<string, string>> = Object.freeze({
    identity: "身份",
    commit: "提交",
    signing: "签名",
    sync: "同步",
    merge: "合并与变基",
    core: "基础",
  });

  const BOOL_OPTIONS = [
    { value: "true", label: "开启（true）" },
    { value: "false", label: "关闭（false）" },
  ] as const;

  export const GIT_CONFIG_FIELDS: readonly GitConfigFieldMeta[] = Object.freeze([
    { key: "user.name", group: "identity", label: "提交作者名", hint: "写入新提交的作者与提交者名称", kind: "text", placeholder: "例如 Alice", allowEmpty: true },
    { key: "user.email", group: "identity", label: "提交邮箱", hint: "写入新提交的联系邮箱", kind: "email", placeholder: "例如 alice@example.com", allowEmpty: true },
    { key: "commit.template", group: "commit", label: "提交说明模板", hint: "提交框为空时自动载入的模板文件路径（≤ 64 KiB）", kind: "path", placeholder: "模板文件路径", allowEmpty: true, picker: "file" },
    { key: "commit.gpgsign", group: "signing", label: "默认签名提交", hint: "提交时是否默认签名", kind: "bool", options: BOOL_OPTIONS, allowEmpty: true },
    { key: "tag.gpgSign", group: "signing", label: "默认签名标签", hint: "创建附注标签时是否默认签名", kind: "bool", options: BOOL_OPTIONS, allowEmpty: true },
    {
      key: "gpg.format",
      group: "signing",
      label: "签名格式",
      hint: "签名使用的密钥格式",
      kind: "enum",
      options: [
        { value: "openpgp", label: "GPG（openpgp）" },
        { value: "ssh", label: "SSH 密钥（ssh）" },
        { value: "x509", label: "S/MIME（x509）" },
      ],
      allowEmpty: false,
    },
    { key: "user.signingkey", group: "signing", label: "签名密钥", hint: "GPG 密钥指纹，或 SSH 公钥文件路径", kind: "text", placeholder: "例如 ~/.ssh/id_ed25519.pub 或密钥指纹", allowEmpty: true },
    { key: "gpg.program", group: "signing", label: "签名程序", hint: "用于签名的 gpg 可执行文件", kind: "text", placeholder: "例如 gpg2", allowEmpty: false },
    { key: "gpg.ssh.allowedSignersFile", group: "signing", label: "可信签名者文件", hint: "验证 SSH 签名时使用的 allowed_signers 文件", kind: "path", placeholder: "例如 ~/.ssh/allowed_signers", allowEmpty: true, picker: "file" },
    {
      key: "pull.rebase",
      group: "sync",
      label: "拉取整合策略",
      hint: "拉取远程更新时的默认整合方式",
      kind: "enum",
      options: [
        { value: "false", label: "合并（false）" },
        { value: "true", label: "变基（true）" },
        { value: "merges", label: "保留合并节点变基（merges）" },
        { value: "interactive", label: "交互式变基（interactive）" },
      ],
      allowEmpty: true,
    },
    { key: "push.autoSetupRemote", group: "sync", label: "推送时自动建立上游", hint: "首次推送没有上游的分支时自动设置同名上游", kind: "bool", options: BOOL_OPTIONS, allowEmpty: true },
    { key: "push.followTags", group: "sync", label: "推送时附带标签", hint: "推送时一并推送指向已推送提交的附注标签", kind: "bool", options: BOOL_OPTIONS, allowEmpty: true },
    { key: "fetch.prune", group: "sync", label: "获取时清理远程分支", hint: "获取时删除远程已不存在的远程跟踪分支", kind: "bool", options: BOOL_OPTIONS, allowEmpty: true },
    { key: "fetch.pruneTags", group: "sync", label: "获取时清理标签", hint: "获取时删除远程已不存在的本地标签（需同时开启清理远程分支）", kind: "bool", options: BOOL_OPTIONS, allowEmpty: true },
    { key: "rebase.autoStash", group: "merge", label: "变基前自动储藏", hint: "变基开始前自动储藏未提交改动，结束后恢复", kind: "bool", options: BOOL_OPTIONS, allowEmpty: true },
    {
      key: "merge.ff",
      group: "merge",
      label: "快进合并",
      hint: "合并时是否允许或要求快进",
      kind: "enum",
      options: [
        { value: "true", label: "允许快进（true）" },
        { value: "false", label: "总是创建合并提交（false）" },
        { value: "only", label: "只允许快进（only）" },
      ],
      allowEmpty: true,
    },
    { key: "init.defaultBranch", group: "core", label: "新仓库默认分支", hint: "git init 创建的初始分支名", kind: "text", placeholder: "例如 main", allowEmpty: false },
    {
      key: "core.autocrlf",
      group: "core",
      label: "换行符转换",
      hint: "检出与提交时的 CRLF/LF 转换策略",
      kind: "enum",
      options: [
        { value: "true", label: "自动转换（Windows 推荐）" },
        { value: "input", label: "仅提交时转为 LF（macOS / Linux 推荐）" },
        { value: "false", label: "保持原样（不转换）" },
      ],
      allowEmpty: true,
    },
    { key: "core.editor", group: "core", label: "Git 编辑器命令", hint: "Git 需要编辑文本（如交互式变基）时启动的命令", kind: "text", placeholder: "例如 code --wait", allowEmpty: true },
    { key: "core.hooksPath", group: "core", label: "钩子目录", hint: "替代 .git/hooks 的钩子脚本目录", kind: "path", placeholder: "例如 .githooks", allowEmpty: true, picker: "directory" },
  ]);

  /** 按键名（大小写不敏感）查找配置项说明。 */
  export function gitConfigField(key: string): GitConfigFieldMeta | null {
    const lower = key.trim().toLowerCase();
    return GIT_CONFIG_FIELDS.find((field) => field.key.toLowerCase() === lower) ?? null;
  }

  /** 来源徽标：此值来自本仓库 / 全局 / 系统 / 未设置。 */
  export function gitConfigSourceLabel(source: GitConfigSource | undefined): string {
    switch (source) {
      case "local":
        return "此值来自：本仓库";
      case "global":
        return "此值来自：全局";
      case "system":
        return "此值来自：系统";
      default:
        return "未设置";
    }
  }

  /** 来源文件只显示相对主目录的简写（`C:\Users\a\.gitconfig` → `~/.gitconfig`）。 */
  export function shortenConfigOrigin(origin: string | null | undefined): string | null {
    if (!origin) return null;
    const unified = origin.replace(/\\/g, "/");
    const home = unified.match(/^(?:[a-z]:)?\/(?:Users|home)\/[^/]+(?=\/|$)/i) ?? unified.match(/^\/root(?=\/|$)/);
    return home ? `~${unified.slice(home[0].length)}` : unified;
  }

  /** 某作用域已保存的值：null 表示该作用域未设置。 */
  export function gitConfigScopeValue(entry: GitConfigEntry | undefined, scope: GitConfigScope): string | null {
    if (!entry) return null;
    return scope === "local" ? entry.localValue : entry.globalValue;
  }

  const GIT_BOOL = new Set(["true", "false", "yes", "no", "on", "off", "1", "0"]);

  /** 就地校验（后端还会按元数据再校验）：返回错误文案或 null。 */
  export function gitConfigValueError(field: GitConfigFieldMeta, value: string | null): string | null {
    if (value === null) return null;
    if (value === "") return field.allowEmpty ? null : `${field.key} 不能设为空值，请改用「清除」。`;
    if (/[\r\n\0]/.test(value)) return "配置值不能包含换行或控制字符。";
    if (field.kind === "email") {
      const at = value.indexOf("@");
      const domain = value.slice(at + 1);
      const ok = at > 0 && at === value.lastIndexOf("@") && at < value.length - 1 && !domain.startsWith(".") && !domain.endsWith(".") && !/[\s<>,]/.test(value);
      return ok ? null : "邮箱格式不正确，应形如 name@example.com。";
    }
    if (field.kind === "bool" && !GIT_BOOL.has(value.trim().toLowerCase())) return `${field.key} 只能是 true 或 false。`;
    return null;
  }
</script>

<script lang="ts">
  import { tick, untrack } from "svelte";
  import * as apiModule from "../../api";
  import { normalizeError } from "../../errors";
  import { isRemoteRepositoryKey } from "../../remote-worktree";
  import { toasts } from "../../toasts.svelte";
  import type { GitConfigListAll, GitConfigListEntry, GitConfigSnapshot } from "../../types";
  import { BUSY_REASON } from "../../ui";
  import { tooltip } from "../../actions/tooltip";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import EmptyState from "../EmptyState.svelte";
  import Icon from "../Icon.svelte";
  import SelectMenu from "../SelectMenu.svelte";

  const { api } = apiModule;

  /**
   * Git 配置分区（R8）：按分组展示白名单键的生效值、作用域与来源文件；
   * 修改先进草稿，分区级「保存全部修改」逐项写入，单项可撤销；设为空值与清除是两个操作；
   * 「全部配置」页签只读显示脱敏后的全部键值，白名单键可跳回上方编辑。
   * 离开分区或关闭设置前由外壳调用 {@link confirmLeave} 提示未保存修改。
   */
  interface Props {
    /** 当前活跃仓库键（本地路径或 ssh://…）；未打开仓库时只管理全局配置。 */
    repoPath?: string | null;
    repoGeneration?: number | null;
    onRepoGeneration?: (generation: number) => void;
    nextId?: () => number;
    /** 写锁或其他任务进行中：所有写入就地禁用并说明原因。 */
    disabled?: boolean;
    /** 未保存修改的条数变化（外壳据此在导航与关闭时提示）。 */
    onDirtyChange?: (count: number) => void;
  }

  let {
    repoPath = null,
    repoGeneration = null,
    onRepoGeneration,
    nextId,
    disabled = false,
    onDirtyChange,
  }: Props = $props();

  let localRequestSeq = 1;
  function allocRequestId(): number {
    return nextId ? nextId() : localRequestSeq++;
  }

  function hasCapability(path: string, capability: string): boolean {
    const check = (apiModule as { remoteHasCapability?: (key: string, capability: string) => boolean }).remoteHasCapability;
    return typeof check === "function" ? check(path, capability) : true;
  }

  const LOCAL_ONLY_REASON = "先打开一个仓库才能编辑当前仓库配置";
  const UPGRADE_REASON = "远端组件版本过旧，升级远端组件后可用";

  let isRemote = $derived(Boolean(repoPath && isRemoteRepositoryKey(repoPath)));
  let snapshot = $state<GitConfigSnapshot | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let scope = $state<GitConfigScope>(untrack(() => (repoPath ? "local" : "global")));
  let generation = $state<number | null>(untrack(() => repoGeneration));
  /** `${scope}:${key}` → 未保存修改。两个作用域的草稿各自保留，切换作用域不丢失。 */
  let drafts = $state<Record<string, GitConfigDraft>>({});
  /** `${scope}:${key}` → 保存失败原因（含 config_path_missing）。 */
  let fieldErrors = $state<Record<string, { code: string; message: string }>>({});
  let saving = $state(false);

  export function savingChanges() {
    return saving;
  }
  let savingKey = $state<string | null>(null);
  let notice = $state<{ tone: "error" | "info"; text: string } | null>(null);
  let view = $state<"common" | "all">("common");
  let flashKey = $state<string | null>(null);
  let loadSerial = 0;

  let hasRepo = $derived(snapshot ? snapshot.hasRepo : Boolean(repoPath));
  let entryMap = $derived(new Map((snapshot?.entries ?? []).map((entry) => [entry.key.toLowerCase(), entry])));

  /** 前端说明表 + 后端返回但说明表里没有的键（新后端扩充时按元数据通用展示）。 */
  let fields = $derived.by((): GitConfigFieldMeta[] => {
    const known = [...GIT_CONFIG_FIELDS];
    for (const entry of snapshot?.entries ?? []) {
      if (gitConfigField(entry.key)) continue;
      const spec = entry.spec;
      known.push({
        key: entry.key,
        group: spec?.group ?? "core",
        label: entry.key,
        hint: "",
        kind: spec?.kind ?? "text",
        options:
          spec?.kind === "bool"
            ? BOOL_OPTIONS
            : spec?.kind === "enum" && spec.options?.length
              ? spec.options.map((option) => ({ value: option, label: option }))
              : undefined,
        allowEmpty: true,
      });
    }
    return known;
  });

  let groups = $derived.by(() => {
    const order: string[] = [...GIT_CONFIG_GROUP_ORDER];
    for (const field of fields) if (!order.includes(field.group)) order.push(field.group);
    return order
      .map((group) => ({ group, label: GIT_CONFIG_GROUP_LABELS[group] ?? group, fields: fields.filter((field) => fieldGroup(field) === group) }))
      .filter((entry) => entry.fields.length > 0);
  });

  function fieldGroup(field: GitConfigFieldMeta): string {
    return entryMap.get(field.key.toLowerCase())?.spec?.group ?? field.group;
  }

  function draftKey(target: GitConfigScope, key: string): string {
    return `${target}:${key}`;
  }

  function parseDraftKey(value: string): { scope: GitConfigScope; key: string } {
    const at = value.indexOf(":");
    return { scope: value.slice(0, at) as GitConfigScope, key: value.slice(at + 1) };
  }

  function savedValue(target: GitConfigScope, key: string): string | null {
    return gitConfigScopeValue(entryMap.get(key.toLowerCase()), target);
  }

  function isDirtyDraft(dk: string, draft: GitConfigDraft): boolean {
    const { scope: target, key } = parseDraftKey(dk);
    const saved = savedValue(target, key);
    return draft.op === "unset" ? saved !== null : draft.value !== saved;
  }

  let dirtyKeys = $derived(
    Object.entries(drafts)
      .filter(([dk, draft]) => isDirtyDraft(dk, draft))
      .map(([dk]) => dk)
      .sort((a, b) => fieldOrder(parseDraftKey(a).key) - fieldOrder(parseDraftKey(b).key) || a.localeCompare(b)),
  );
  let dirtyCount = $derived(dirtyKeys.length);
  let otherScopeDirty = $derived(dirtyKeys.filter((dk) => parseDraftKey(dk).scope !== scope).length);

  function fieldOrder(key: string): number {
    const index = fields.findIndex((field) => field.key.toLowerCase() === key.toLowerCase());
    return index < 0 ? fields.length : index;
  }

  $effect(() => {
    const count = dirtyCount;
    untrack(() => onDirtyChange?.(count));
  });

  $effect(() => {
    generation = repoGeneration;
  });

  /** 当前作用域里显示的值：草稿优先；null 表示未设置（或将被清除）。 */
  function currentValue(key: string): string | null {
    const draft = drafts[draftKey(scope, key)];
    if (draft) return draft.op === "unset" ? null : draft.value;
    return savedValue(scope, key);
  }

  function isDirty(key: string): boolean {
    const dk = draftKey(scope, key);
    const draft = drafts[dk];
    return Boolean(draft) && isDirtyDraft(dk, draft);
  }

  function setDraft(key: string, draft: GitConfigDraft | null): void {
    const dk = draftKey(scope, key);
    const next = { ...drafts };
    if (draft === null) delete next[dk];
    else next[dk] = draft;
    // 改回已保存的值等于没改：去掉草稿，未保存计数随之减少。
    if (draft && !isDirtyDraft(dk, draft)) delete next[dk];
    drafts = next;
    if (fieldErrors[dk]) {
      const errors = { ...fieldErrors };
      delete errors[dk];
      fieldErrors = errors;
    }
  }

  /** 文本框输入：清空文本在原本未设置时等于撤销，原本有值时视为写入空值。 */
  function inputDraft(key: string, value: string): void {
    if (value === "" && savedValue(scope, key) === null) setDraft(key, null);
    else setDraft(key, { op: "set", value });
  }

  function revert(key: string): void {
    setDraft(key, null);
  }

  function revertAll(): void {
    drafts = {};
    fieldErrors = {};
    notice = null;
  }

  function writeBlockedReason(field: GitConfigFieldMeta): string | null {
    if (disabled || saving) return BUSY_REASON;
    if (scope === "local" && !hasRepo) return LOCAL_ONLY_REASON;
    if (snapshot && snapshot.entries.length > 0 && !entryMap.has(field.key.toLowerCase())) {
      return isRemote ? `${UPGRADE_REASON}：当前远端组件不支持管理 ${field.key}` : `当前后端不支持管理 ${field.key}`;
    }
    return null;
  }

  function noteGeneration(next: number | null | undefined): void {
    if (typeof next !== "number") return;
    generation = next;
    onRepoGeneration?.(next);
  }

  async function load(): Promise<void> {
    if (typeof api.gitConfigList !== "function") return;
    const serial = ++loadSerial;
    const path = repoPath ?? null;
    loading = true;
    loadError = null;
    try {
      const loaded = await api.gitConfigList(path, generation, allocRequestId());
      if (serial !== loadSerial) return;
      if (loaded && Array.isArray(loaded.entries)) {
        snapshot = loaded;
        noteGeneration(loaded.generation);
        if (!loaded.hasRepo && scope === "local") scope = "global";
      }
    } catch (error) {
      if (serial !== loadSerial) return;
      loadError = normalizeError(error).message;
    } finally {
      if (serial === loadSerial) loading = false;
    }
  }

  let lastRepo: string | null | undefined;
  $effect(() => {
    const currentPath = repoPath ?? null;
    untrack(() => {
      if (lastRepo !== undefined && lastRepo !== currentPath) {
        // 换了仓库：上一个仓库的本地草稿与全部配置不再适用。
        drafts = {};
        fieldErrors = {};
        notice = null;
        allConfig = null;
        allError = null;
      }
      lastRepo = currentPath;
      scope = currentPath ? "local" : "global";
      void load();
      if (view === "all") void loadAll();
    });
  });

  async function writeOne(dk: string, allowMissingPath = false): Promise<boolean> {
    const draft = drafts[dk];
    if (!draft) return true;
    const { scope: target, key } = parseDraftKey(dk);
    const field = gitConfigField(key) ?? fields.find((item) => item.key === key) ?? null;
    if (target === "local" && !hasRepo) {
      fieldErrors = { ...fieldErrors, [dk]: { code: "no_repo", message: LOCAL_ONLY_REASON } };
      return false;
    }
    const clientError = field && draft.op === "set" ? gitConfigValueError(field, draft.value) : null;
    if (clientError) {
      fieldErrors = { ...fieldErrors, [dk]: { code: "config_value_invalid", message: clientError } };
      return false;
    }
    savingKey = dk;
    try {
      const updated =
        draft.op === "set"
          ? await api.gitConfigSet(repoPath ?? null, target, key, draft.value, generation, allocRequestId(), allowMissingPath)
          : await api.gitConfigUnset(repoPath ?? null, target, key, generation, allocRequestId());
      if (updated && Array.isArray(updated.entries)) snapshot = updated;
      noteGeneration(updated?.generation);
      const next = { ...drafts };
      delete next[dk];
      drafts = next;
      const errors = { ...fieldErrors };
      delete errors[dk];
      fieldErrors = errors;
      return true;
    } catch (error) {
      const failure = normalizeError(error);
      if (typeof failure.generation === "number") noteGeneration(failure.generation);
      fieldErrors = { ...fieldErrors, [dk]: { code: failure.code, message: failure.message } };
      return false;
    } finally {
      savingKey = null;
    }
  }

  /** 逐项保存全部未保存修改：失败项保留草稿并就地说明，其余照常写入。返回是否全部成功。 */
  async function saveAll(): Promise<boolean> {
    if (saving || disabled) return false;
    const pending = [...dirtyKeys];
    if (pending.length === 0) return true;
    saving = true;
    notice = null;
    let saved = 0;
    let failed = 0;
    try {
      for (const dk of pending) {
        if (await writeOne(dk)) saved += 1;
        else failed += 1;
      }
    } finally {
      saving = false;
    }
    if (failed === 0) {
      toasts.push({ tone: "success", message: `已保存 ${saved} 项 Git 配置修改。`, dedupeKey: "git-config-saved" });
    } else {
      notice = {
        tone: "error",
        text: saved > 0 ? `已保存 ${saved} 项，${failed} 项未保存，原因见对应配置项。` : `${failed} 项未保存，原因见对应配置项。`,
      };
    }
    return failed === 0;
  }

  /** 路径不存在时用户确认「仍然保存」。 */
  async function forceSave(key: string): Promise<void> {
    if (saving || disabled) return;
    saving = true;
    try {
      const ok = await writeOne(draftKey(scope, key), true);
      if (ok) toasts.push({ tone: "success", message: `已保存 ${key}（路径暂不存在）。`, dedupeKey: "git-config-saved" });
    } finally {
      saving = false;
    }
  }

  async function pickPath(field: GitConfigFieldMeta): Promise<void> {
    if (isRemote) return;
    const title = `选择 ${field.key} 的${field.picker === "directory" ? "目录" : "文件"}`;
    const picker = field.picker === "directory" ? apiModule.pickDirectory : apiModule.pickFile;
    const picked = await picker(title);
    if (picked) setDraft(field.key, { op: "set", value: picked });
  }

  /* ---- 全部配置（只读、脱敏） ---- */

  let allConfig = $state<GitConfigListAll | null>(null);
  let allLoading = $state(false);
  let allError = $state<string | null>(null);
  let allFilter = $state("");
  let allSerial = 0;

  let allUnavailable = $derived.by((): string | null => {
    if (typeof api.gitConfigListAll !== "function") return "当前环境不支持查看全部配置";
    if (repoPath && isRemote && !hasCapability(repoPath, "gitConfigListAll")) return `${UPGRADE_REASON}：查看全部配置`;
    return null;
  });

  let allEntries = $derived.by((): GitConfigListEntry[] => {
    const entries = allConfig?.entries ?? [];
    const needle = allFilter.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter((entry) => entry.key.toLowerCase().includes(needle) || (!entry.redacted && entry.value.toLowerCase().includes(needle)));
  });

  async function loadAll(): Promise<void> {
    if (allUnavailable) return;
    const serial = ++allSerial;
    allLoading = true;
    allError = null;
    try {
      const loaded = await api.gitConfigListAll(repoPath ?? null, generation, allocRequestId());
      if (serial !== allSerial) return;
      allConfig = loaded;
      noteGeneration(loaded.generation);
    } catch (error) {
      if (serial !== allSerial) return;
      allError = normalizeError(error).message;
    } finally {
      if (serial === allSerial) allLoading = false;
    }
  }

  function showView(next: "common" | "all"): void {
    if (next === "all" && allUnavailable) return;
    view = next;
    if (next === "all" && !allConfig && !allLoading) void loadAll();
  }

  const SCOPE_LABELS: Record<string, string> = {
    system: "系统",
    global: "全局",
    local: "本仓库",
    worktree: "工作区",
    command: "命令行",
  };

  /** 「在上方编辑」：切回常用配置，按来源选作用域，定位并聚焦对应输入。 */
  async function jumpToField(entry: GitConfigListEntry): Promise<void> {
    const field = gitConfigField(entry.key);
    if (!field) return;
    view = "common";
    if (entry.scope === "local" && hasRepo) scope = "local";
    else if (entry.scope === "global") scope = "global";
    flashKey = field.key;
    await tick();
    const row = document.querySelector<HTMLElement>(`[data-git-config-key="${field.key}"]`);
    row?.scrollIntoView?.({ block: "center" });
    const control = document.getElementById(`git-config-${field.key}`) ?? row?.querySelector<HTMLElement>("input, button");
    control?.focus();
    setTimeout(() => {
      if (flashKey === field.key) flashKey = null;
    }, 1600);
  }

  /* ---- 离开提示 ---- */

  let leavePrompt = $state<{ resolve: (leave: boolean) => void } | null>(null);
  let leaveError = $state<string | null>(null);

  /** 外壳在切换分区或关闭设置前调用：没有未保存修改时直接放行。 */
  export function confirmLeave(): Promise<boolean> {
    if (dirtyCount === 0) return Promise.resolve(true);
    leavePrompt?.resolve(false);
    leaveError = null;
    return new Promise((resolve) => {
      leavePrompt = { resolve };
    });
  }

  export function hasUnsavedChanges(): boolean {
    return dirtyCount > 0;
  }

  function settleLeave(leave: boolean): void {
    const prompt = leavePrompt;
    leavePrompt = null;
    leaveError = null;
    prompt?.resolve(leave);
  }

  function discardAndLeave(): void {
    revertAll();
    settleLeave(true);
  }

  const LEAVE_SAVE_BLOCKED = "正在读取或写入，暂时不能保存。可以放弃这些修改，或留下继续编辑。";

  async function saveAndLeave(): Promise<void> {
    if (disabled) {
      leaveError = LEAVE_SAVE_BLOCKED;
      return;
    }
    if (saving) return;
    const ok = await saveAll();
    if (ok) settleLeave(true);
    else leaveError = "部分修改没有保存，原因见对应配置项。可以放弃这些修改，或留下继续编辑。";
  }

  function displayValue(value: string | null | undefined): string {
    if (value == null) return "未设置";
    if (value === "") return "（空值）";
    return value;
  }
</script>

<div class="git-config-settings" data-git-config-panel>
  <div class="settings-group">
    <div class="settings-row">
      <span class="settings-label">
        配置作用域
        <small>
          {#if !hasRepo}
            未打开仓库，当前仅可管理全局用户配置
          {:else if isRemote}
            当前为 SSH 远端仓库：修改将作用于远端仓库或远端用户的 Git 配置
          {:else}
            在当前仓库与全局用户配置之间切换查看和编辑；两边的未保存修改各自保留
          {/if}
        </small>
      </span>
      <div class="settings-actions">
        <div class="segmented" role="group" aria-label="Git 配置作用域">
          <button
            type="button"
            data-git-config-scope="local"
            aria-pressed={scope === "local"}
            disabled={!hasRepo || saving}
            title={!hasRepo ? LOCAL_ONLY_REASON : saving ? BUSY_REASON : "编辑当前仓库配置（--local）"}
            onclick={() => (scope = "local")}
          >当前仓库</button>
          <button
            type="button"
            data-git-config-scope="global"
            aria-pressed={scope === "global"}
            disabled={saving}
            title={saving ? BUSY_REASON : "编辑全局用户配置（--global）"}
            onclick={() => (scope = "global")}
          >全局用户</button>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          disabled={loading || saving}
          title={loading ? "正在读取 Git 配置" : saving ? BUSY_REASON : "重新读取 Git 配置"}
          onclick={() => void (view === "all" ? Promise.all([load(), loadAll()]) : load())}
        >{loading ? "读取中…" : "重新读取"}</button>
      </div>
    </div>
    <div class="settings-row">
      <span class="settings-label">
        显示内容
        <small>「全部配置」只读列出所有生效来源的键值，凭据类值已隐藏</small>
      </span>
      <div class="segmented" role="tablist" aria-label="Git 配置视图">
        <button
          type="button"
          role="tab"
          data-git-config-view="common"
          aria-selected={view === "common"}
          onclick={() => showView("common")}
        >常用配置</button>
        <button
          type="button"
          role="tab"
          data-git-config-view="all"
          aria-selected={view === "all"}
          aria-disabled={allUnavailable ? "true" : undefined}
          use:tooltip={allUnavailable}
          onclick={() => showView("all")}
        >全部配置</button>
      </div>
    </div>
  </div>

  {#if notice}
    <p class={`settings-inline-note ${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"} data-git-config-message={notice.tone}>
      <Icon name={notice.tone === "error" ? "alert-circle" : "check-circle"} size={14} />{notice.text}
    </p>
  {/if}

  {#if dirtyCount > 0 && view === "common"}
    <div class="gc-savebar" role="region" aria-label="未保存的 Git 配置修改" data-git-config-savebar>
      <span class="gc-savebar-text">
        <Icon name="pencil" size={14} />
        {dirtyCount} 项修改未保存{#if otherScopeDirty > 0}（其中 {otherScopeDirty} 项在{scope === "local" ? "全局用户" : "当前仓库"}作用域）{/if}
      </span>
      <span class="gc-savebar-actions">
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-git-config-revert-all
          disabled={saving}
          title={saving ? BUSY_REASON : "撤销全部未保存修改"}
          onclick={revertAll}
        >撤销全部</button>
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-git-config-save-all
          disabled={saving || disabled}
          title={saving || disabled ? BUSY_REASON : "按顺序写入全部未保存修改"}
          onclick={() => void saveAll()}
        >{saving ? "保存中…" : "保存全部修改"}</button>
      </span>
    </div>
  {/if}

  {#if view === "common"}
    {#if loadError}
      <EmptyState kind="error" compact title="读取 Git 配置失败" description={loadError} action={{ label: "重试", icon: "refresh", run: () => void load(), disabledReason: loading ? "正在读取 Git 配置" : null }} />
    {:else if !snapshot && loading}
      <EmptyState kind="loading" compact title="正在读取 Git 配置" />
    {/if}
    {#if snapshot}
      {#each groups as group (group.group)}
        <div class="settings-subhead" data-git-config-group={group.group}>
          <div><h3>{group.label}</h3></div>
        </div>
        <div class="settings-group">
          {#each group.fields as field (field.key)}
            {@const entry = entryMap.get(field.key.toLowerCase())}
            {@const dk = draftKey(scope, field.key)}
            {@const draft = drafts[dk]}
            {@const value = currentValue(field.key)}
            {@const dirty = isDirty(field.key)}
            {@const blocked = writeBlockedReason(field)}
            {@const error = fieldErrors[dk] ?? null}
            {@const liveError = dirty && draft?.op === "set" ? gitConfigValueError(field, draft.value) : null}
            {@const scopeValue = savedValue(scope, field.key)}
            {@const origin = entry && entry.source !== "unset" ? shortenConfigOrigin(entry.origins?.[entry.source]) : null}
            <div
              class="settings-row stacked gc-row"
              class:dirty
              class:flash={flashKey === field.key}
              data-git-config-key={field.key}
              data-dirty={dirty ? "" : undefined}
            >
              <div class="gc-head">
                <label class="settings-label" for={field.options ? undefined : `git-config-${field.key}`}>
                  <span class="gc-title">{field.label} <code>{field.key}</code></span>
                  {#if field.hint}<small>{field.hint}</small>{/if}
                </label>
                <span class="chip-row">
                  {#if dirty}<span class="chip save" data-git-config-dirty>未保存</span>{/if}
                  <span
                    class={`chip ${entry?.source === "local" ? "ok" : entry?.source === "global" ? "save" : "skip"}`}
                    data-git-config-source={entry?.source ?? "unset"}
                  >{gitConfigSourceLabel(entry?.source)}</span>
                </span>
              </div>
              <div class="gc-meta">
                <span>当前生效：<code data-git-config-effective>{displayValue(entry?.effectiveValue)}</code></span>
                {#if origin}<span data-git-config-origin>来源文件：<code>{origin}</code></span>{/if}
                {#if scope === "local" && entry?.globalValue != null}
                  <span>全局值：<code>{displayValue(entry.globalValue)}</code></span>
                {/if}
                {#if entry?.systemValue != null && entry.source !== "system"}
                  <span data-git-config-system>系统值：<code>{displayValue(entry.systemValue)}</code></span>
                {/if}
              </div>
              {#if scope === "global" && entry?.localValue != null}
                <p class="gc-warn" data-git-config-override>
                  <Icon name="alert" size={14} />当前仓库被本地值覆盖（{displayValue(entry.localValue)}），修改全局不影响本仓库。
                </p>
              {/if}
              <div class="gc-controls">
                {#if (field.kind === "bool" || field.kind === "enum") && field.options}
                  {@const options = value !== null && value !== "" && !field.options.some((option) => option.value === value)
                    ? [...field.options, { value, label: `${value}（当前值）` }]
                    : [...field.options]}
                  <span class="gc-input">
                    <SelectMenu
                      label={`${field.label}（${field.key}）`}
                      value={value ?? ""}
                      options={options.map((option) => ({ value: option.value, label: option.label }))}
                      placeholder={value === null ? "未设置" : "（空值）"}
                      disabled={Boolean(blocked)}
                      disabledReason={blocked ?? undefined}
                      onChange={(next) => setDraft(field.key, { op: "set", value: next })}
                    />
                  </span>
                {:else}
                  <input
                    id={`git-config-${field.key}`}
                    class="input gc-input"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    aria-label={`${field.label}（${field.key}）`}
                    aria-invalid={liveError || error ? "true" : undefined}
                    aria-describedby={liveError || error ? `git-config-${field.key}-error` : undefined}
                    placeholder={value === "" ? "（空值）" : field.placeholder}
                    title={blocked ?? `${field.label}（${field.key}）`}
                    disabled={Boolean(blocked)}
                    value={value ?? ""}
                    oninput={(event) => inputDraft(field.key, (event.currentTarget as HTMLInputElement).value)}
                  />
                {/if}
                {#if field.picker && !isRemote}
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    disabled={Boolean(blocked)}
                    title={blocked ?? (field.picker === "directory" ? "选择本机目录" : "选择本机文件")}
                    onclick={() => void pickPath(field)}
                  >{field.picker === "directory" ? "选择目录" : "选择文件"}</button>
                {/if}
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-git-config-empty={field.key}
                  disabled={Boolean(blocked) || !field.allowEmpty || value === ""}
                  title={blocked ?? (!field.allowEmpty ? `${field.key} 不能设为空值，请改用「清除」` : value === "" ? "已经是空值" : "显式写入空值（与清除不同：空值会覆盖更低作用域的设置）")}
                  onclick={() => setDraft(field.key, { op: "set", value: "" })}
                >设为空值</button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-git-config-unset={field.key}
                  disabled={Boolean(blocked) || value === null}
                  title={blocked ?? (value === null
                    ? (scope === "local" ? "当前仓库没有本地值" : "全局配置尚未设置此项")
                    : scope === "local"
                      ? "清除本地值，回退继承全局或系统配置（--unset）"
                      : "清除全局配置（--unset）")}
                  onclick={() => setDraft(field.key, { op: "unset" })}
                >{scope === "local" ? "清除本地值" : "清除"}</button>
                {#if dirty}
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-git-config-revert={field.key}
                    disabled={saving}
                    title={saving ? BUSY_REASON : `撤销对 ${field.key} 的修改，恢复为 ${displayValue(scopeValue)}`}
                    onclick={() => revert(field.key)}
                  ><Icon name="undo" size={14} />撤销</button>
                {/if}
              </div>
              {#if dirty && draft?.op === "unset"}
                <p class="gc-pending" data-git-config-pending="unset">保存后将清除{scope === "local" ? "本仓库" : "全局"}的值。</p>
              {:else if dirty && draft?.op === "set" && draft.value === ""}
                <p class="gc-pending" data-git-config-pending="empty">保存后将写入空值；如需移除请点「清除」。</p>
              {/if}
              {#if error || liveError}
                <p class="gc-error" role="alert" id={`git-config-${field.key}-error`} data-git-config-error={field.key}>
                  <Icon name="alert-circle" size={14} />
                  <span>{error?.message ?? liveError}</span>
                  {#if error?.code === "config_path_missing"}
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      data-git-config-force={field.key}
                      disabled={saving || disabled}
                      title={saving || disabled ? BUSY_REASON : "路径稍后再创建也没关系，仍然写入这个值"}
                      onclick={() => void forceSave(field.key)}
                    >仍然保存</button>
                  {/if}
                </p>
              {/if}
              {#if savingKey === dk}
                <p class="gc-pending" role="status">正在保存…</p>
              {/if}
            </div>
          {/each}
        </div>
      {/each}
    {/if}
  {:else}
    <div class="gc-all" data-git-config-all>
      <div class="gc-all-tools">
        <input
          class="input"
          type="search"
          placeholder="筛选配置键或值"
          aria-label="筛选全部配置"
          bind:value={allFilter}
        />
        {#if allConfig}<span class="gc-all-count">{allEntries.length} / {allConfig.entries.length} 项</span>{/if}
      </div>
      {#if allUnavailable}
        <EmptyState kind="error" compact title="无法查看全部配置" description={allUnavailable} />
      {:else if allError}
        <EmptyState kind="error" compact title="读取全部配置失败" description={allError} action={{ label: "重试", icon: "refresh", run: () => void loadAll(), disabledReason: allLoading ? "正在读取" : null }} />
      {:else if !allConfig && allLoading}
        <EmptyState kind="loading" compact title="正在读取全部配置" />
      {:else if allConfig && allEntries.length === 0}
        <EmptyState compact title={allConfig.entries.length === 0 ? "没有任何 Git 配置" : "没有匹配的配置"} description={allConfig.entries.length === 0 ? null : "换个关键词试试。"} />
      {:else if allConfig}
        <ul class="gc-all-list" aria-label="全部 Git 配置（只读）">
          {#each allEntries as entry, index (`${entry.scope}:${entry.origin}:${entry.key}:${index}`)}
            {@const editable = entry.editable && gitConfigField(entry.key) !== null}
            <li class="gc-all-row" data-git-config-all-key={entry.key} data-redacted={entry.redacted ? "" : undefined}>
              <span class="gc-all-main">
                <code class="gc-all-key">{entry.key}</code>
                {#if entry.redacted}
                  <span class="gc-all-value redacted" title="凭据类配置值已隐藏">••••</span>
                  <span class="chip skip">已隐藏</span>
                {:else}
                  <code class="gc-all-value">{entry.value === "" ? "（空值）" : entry.value}</code>
                {/if}
              </span>
              <span class="gc-all-meta">
                <span class="chip skip">{SCOPE_LABELS[entry.scope] ?? entry.scope}</span>
                {#if entry.origin}<span class="gc-all-origin" title={entry.origin}>{shortenConfigOrigin(entry.origin)}</span>{/if}
                {#if editable}
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-git-config-jump={entry.key}
                    title={`在常用配置中编辑 ${entry.key}`}
                    onclick={() => void jumpToField(entry)}
                  >在上方编辑</button>
                {/if}
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</div>

{#if leavePrompt}
  <ConfirmDialog
    title="有未保存的 Git 配置修改"
    titleId="git-config-leave-title"
    icon="alert"
    tone="warning"
    size="sm"
    message={`${dirtyCount} 项修改尚未保存，离开后这些修改会丢失。`}
    notes={leaveError
      ? [{ tone: "warn", text: leaveError }]
      : disabled
        ? [{ tone: "warn", text: LEAVE_SAVE_BLOCKED }]
        : []}
    confirmLabel="放弃修改"
    cancelLabel="继续编辑"
    secondaryLabel={disabled ? undefined : "保存全部修改"}
    busy={saving}
    onSecondary={disabled ? undefined : () => void saveAndLeave()}
    onConfirm={discardAndLeave}
    onCancel={() => settleLeave(false)}
    confirmAttrs={{ "data-git-config-leave-discard": "" }}
    cancelAttrs={{ "data-git-config-leave-stay": "" }}
  />
{/if}

<style>
  .git-config-settings {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .gc-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-8);
    width: 100%;
  }
  .gc-title {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
  }
  .gc-head code,
  .gc-all-key {
    padding: var(--space-2) var(--space-6);
    border-radius: var(--radius-sm);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-weight: var(--weight-normal);
  }
  .gc-meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-12);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .gc-meta code {
    font-family: var(--mono);
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .gc-controls {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    width: 100%;
    flex-wrap: wrap;
  }
  .gc-input {
    flex: 1 1 200px;
    min-width: 0;
  }
  .gc-row.dirty {
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .gc-row.flash {
    background: var(--accent-softer);
  }
  .gc-warn,
  .gc-error,
  .gc-pending {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    margin: 0;
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }
  .gc-warn {
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--warning-soft);
    color: var(--warning-text);
  }
  .gc-error {
    color: var(--danger-text);
  }
  .gc-pending {
    color: var(--fg-muted);
  }
  .gc-savebar {
    position: sticky;
    top: 0;
    z-index: var(--z-sticky);
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-12);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--accent-soft), var(--shadow-sm);
    font-size: var(--text-sm);
  }
  .gc-savebar-text,
  .gc-savebar-actions {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
  }
  .gc-all {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
  }
  .gc-all-tools {
    display: flex;
    align-items: center;
    gap: var(--space-8);
  }
  .gc-all-tools .input {
    flex: 1 1 auto;
  }
  .gc-all-count {
    flex: none;
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .gc-all-list {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
    border-radius: var(--radius-lg);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .gc-all-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-12);
    padding: var(--space-8) var(--space-12);
    min-width: 0;
  }
  .gc-all-row + .gc-all-row {
    box-shadow: inset 0 1px 0 var(--border);
  }
  .gc-all-main,
  .gc-all-meta {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }
  .gc-all-main {
    flex: 1 1 auto;
    flex-wrap: wrap;
  }
  .gc-all-meta {
    flex: none;
  }
  .gc-all-value {
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .gc-all-value.redacted {
    color: var(--fg-muted);
  }
  .gc-all-origin {
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }
  @container modal-body (max-width: 640px) {
    .gc-all-row {
      flex-direction: column;
      align-items: flex-start;
      gap: var(--space-6);
    }
    .gc-all-meta {
      flex-wrap: wrap;
    }
  }
</style>
