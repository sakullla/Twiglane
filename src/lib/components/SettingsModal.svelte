<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { MODIFIER_LABEL } from "../brand";
  import { COMMANDS, commandById, type CommandSpec } from "../commands";
  import { BUSY_REASON } from "../ui";
  import { dependencyNote } from "../labels";
  import { api, appVersion, pickFile } from "../api";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import {
    defaultBinding,
    effectiveBinding,
    effectiveShortcutTokens,
    findShortcutConflict,
    formatShortcutLabel,
    formatShortcutTokens,
    getShortcutOverrides,
    hasAnyCustomBindings,
    isCustomizedBinding,
    isImeComposing,
    keyEventToBinding,
    loadShortcutOverrides,
    resetAllShortcutBindings,
    resetShortcutBinding,
    setShortcutBinding,
  } from "../shortcut-bindings.svelte";
  import type {
    DetectedExternalTool,
    ExternalToolEntry,
    ExternalToolKind,
    ExternalToolsConfig,
    GitConfigEntry,
    GitConfigScope,
    GitConfigSnapshot,
    GitInfo,
    GitLabInstanceEntry,
    HistoryMenuMode,
    KeybindingOverrides,
    PullIntegration,
    RemoteSshSettings,
    SshProbe,
    SshTarget,
    SshTargetInput,
    TerminalPrefs,
    TerminalProfile,
    Theme,
  } from "../types";
  import { TERMINAL_FONT_DEFAULT, TERMINAL_FONT_MAX, TERMINAL_FONT_MIN, clampFontSize } from "../terminal";
  import {
    CODE_FONT_DEFAULT,
    CODE_FONT_MAX,
    CODE_FONT_MIN,
    codePrefs,
    resetCodeFontSize,
    stepCodeFontSize,
  } from "../code-prefs.svelte";
  import { LANGUAGE_OPTIONS } from "../syntax/languages";
  import { setSyntaxEnabled, syntaxPrefs } from "../syntax/prefs.svelte";
  import { checkForUpdates, installUpdate, isNativeRuntime, updateState } from "../update.svelte";
  import type { IconName } from "../icons";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  interface Props {
    theme: Theme;
    git: GitInfo | null;
    disabled: boolean;
    onClose: () => void;
    /** 选择外观；"system" 解析成浅色还是深色由外壳负责。 */
    onTheme: (theme: Theme) => void;
    /** 分叉拉取的预选方式。缺省合并，与旧设置文件一致。 */
    pullIntegration?: PullIntegration;
    branchGroups?: boolean;
    onPullIntegration?: (mode: PullIntegration) => void;
    /** 后台自动获取间隔（分钟），0 为关闭（默认）。 */
    autoFetchMinutes?: number;
    onAutoFetch?: (minutes: number) => void;
    onBranchGroups?: (enabled: boolean) => void;
    /** 左栏是否显示「文件」视图。 */
    filesView?: boolean;
    onFilesView?: (enabled: boolean) => void;
    tagsView?: boolean;
    onTagsView?: (enabled: boolean) => void;
    /** 提交历史单提交右键菜单模式；缺省折叠，与原生默认一致。 */
    historyMenuMode?: HistoryMenuMode;
    onHistoryMenuMode?: (mode: HistoryMenuMode) => void;
    /** 「创建 MR / PR」功能开关；缺省关闭，与原生默认一致。 */
    changeRequestsEnabled?: boolean;
    onChangeRequests?: (enabled: boolean) => void;
    /** 终端偏好与本机探测到的终端类型；打开设置时由外壳探测一次。 */
    terminalPrefs?: TerminalPrefs;
    terminalProfiles?: TerminalProfile[];
    onTerminalPrefs?: (prefs: TerminalPrefs) => void;
    onLoadTerminalProfiles?: () => void;
    onRedetect: () => void;
    onChooseGit: () => void;
    onClearGit: () => void;
    /**
     * 打开时定位的分区：Git 不可用的诊断入口指向 "runtime"，更新提示入口指向
     * "update"，其余入口不传（等价于现在的首屏：外观在运行环境之上）。不改任何按钮行为。
     */
    section?: "appearance" | "shortcuts" | "runtime" | "update" | "terminal" | "changeRequest" | "gitConfig" | "externalTools" | null;
    /** 关闭后焦点去处（命令面板打开时由外壳传入）。 */
    returnFocus?: HTMLElement | null;
    /** 当前活跃仓库键（本地路径或 ssh://...）；未打开仓库时为 null，Git 配置仅读写 --global。 */
    repoPath?: string | null;
    /** 当前活跃仓库的 generation（可选，用于 Git 配置本地写入代次校验）。 */
    repoGeneration?: number | null;
    /** 当前仓库本地 Git 配置写入推进 generation 后回传外壳。 */
    onRepoGeneration?: (generation: number) => void;
    /** 请求序号生成器（可选）。 */
    nextId?: () => number;
    /** 已持久化的本机外部工具配置（仅本地仓库可用）。 */
    externalTools?: ExternalToolsConfig | null;
    /** 保存外部工具配置成功后的回调。 */
    onExternalTools?: (config: ExternalToolsConfig) => void;
    /** R7 保存自定义全局快捷键成功后的回调。 */
    onKeybindings?: (overrides: KeybindingOverrides) => void;
    /** 平台修饰键展示标签（默认取当前平台 MODIFIER_LABEL，测试可覆写）。 */
    modifierLabel?: string;
  }

  let {
    theme,
    git,
    disabled,
    onClose,
    onTheme,
    pullIntegration = "merge",
    branchGroups = true,
    onPullIntegration = () => {},
    autoFetchMinutes = 0,
    onAutoFetch = () => {},
    onBranchGroups = () => {},
    filesView = true,
    onFilesView = () => {},
    tagsView = false,
    onTagsView = () => {},
    historyMenuMode = "nested",
    onHistoryMenuMode = () => {},
    changeRequestsEnabled = false,
    onChangeRequests = () => {},
    terminalPrefs = { profile: null, fontSize: TERMINAL_FONT_DEFAULT },
    terminalProfiles = [],
    onTerminalPrefs = () => {},
    onLoadTerminalProfiles = () => {},
    onRedetect,
    onChooseGit,
    onClearGit,
    section = null,
    returnFocus = null,
    repoPath = null,
    repoGeneration = null,
    onRepoGeneration,
    nextId,
    externalTools = null,
    onExternalTools,
    onKeybindings,
    modifierLabel = MODIFIER_LABEL,
  }: Props = $props();

  const THEMES: { id: Theme; label: string; icon: IconName }[] = [
    { id: "light", label: "浅色", icon: "sun" },
    { id: "dark", label: "深色", icon: "moon" },
    { id: "system", label: "跟随系统", icon: "monitor" },
  ];
  const PULLS: { id: PullIntegration; label: string }[] = [
    { id: "merge", label: "合并" },
    { id: "rebase", label: "变基" },
  ];
  const HISTORY_MENU_MODES: { id: HistoryMenuMode; label: string }[] = [
    { id: "nested", label: "折叠" },
    { id: "flat", label: "平铺" },
  ];

  /** 自动获取的几档间隔：与后端 AUTO_FETCH_MINUTES 一致。 */
  const AUTO_FETCHES: { minutes: number; label: string }[] = [
    { minutes: 0, label: "关闭" },
    { minutes: 5, label: "5 分钟" },
    { minutes: 10, label: "10 分钟" },
    { minutes: 15, label: "15 分钟" },
    { minutes: 30, label: "30 分钟" },
    { minutes: 60, label: "60 分钟" },
  ];

  let runtimeSection = $state<HTMLElement | null>(null);
  let updateSection = $state<HTMLElement | null>(null);
  let terminalSection = $state<HTMLElement | null>(null);
  let changeRequestSection = $state<HTMLElement | null>(null);
  let gitConfigSection = $state<HTMLElement | null>(null);
  let externalToolsSection = $state<HTMLElement | null>(null);
  let shortcutsSection = $state<HTMLElement | null>(null);

  /* ---- 分区导航：左侧三组目录 + 聚焦单分区视图；搜索时跨分区聚合展示 ---- */

  type SectionId =
    | "appearance"
    | "shortcuts"
    | "repository"
    | "git-config"
    | "external-tools"
    | "change-request"
    | "terminal"
    | "remote"
    | "runtime"
    | "update";
  type NavGroupId = "general" | "repo" | "environment";
  type SettingsIconName = IconName | "sliders" | "external-link";

  const NAV_GROUPS: readonly { id: NavGroupId; label: string }[] = [
    { id: "general", label: "通用" },
    { id: "repo", label: "仓库与 Git" },
    { id: "environment", label: "集成与环境" },
  ];

  const SECTIONS: readonly { id: SectionId; group: NavGroupId; label: string; icon: SettingsIconName; keywords: string }[] = [
    { id: "appearance", group: "general", label: "外观", icon: "sun", keywords: "外观 主题 浅色 深色 跟随系统 语法高亮 代码 差异 字号 字体 颜色 theme font" },
    { id: "shortcuts", group: "general", label: "快捷键", icon: "keyboard", keywords: "快捷键 键盘 热键 按键 绑定 录制 冲突 恢复默认 shortcut keybinding hotkey" },
    { id: "repository", group: "repo", label: "仓库", icon: "folder", keywords: "仓库 拉取 合并 变基 分叉 分支 分组 斜杠 文件视图 标签视图 左栏 pull rebase 同步 自动获取 后台 fetch 历史右键菜单模式 右键菜单 折叠 平铺 context menu nested flat" },
    { id: "git-config", group: "repo", label: "Git 配置", icon: "sliders", keywords: "git config 配置 身份 作者 user.name user.email 签名 gpg ssh signingkey commit.template autocrlf pull.rebase local global" },
    { id: "external-tools", group: "repo", label: "外部工具", icon: "external-link", keywords: "外部工具 编辑器 终端 diff merge vscode cursor zed sublime winmerge meld 参数模板 探测 本地" },
    { id: "change-request", group: "environment", label: "合并请求", icon: "merge", keywords: "合并请求 MR PR 创建 GitLab GitHub Gitea 自建 实例 地址 令牌 token 钥匙串" },
    { id: "terminal", group: "environment", label: "终端", icon: "terminal", keywords: "终端 默认终端 shell 字号 字体 terminal" },
    { id: "remote", group: "environment", label: "远程 SSH", icon: "cloud", keywords: "远程 SSH 主机 密钥 密码 ssh-agent 远端组件 连接" },
    { id: "runtime", group: "environment", label: "运行环境", icon: "code", keywords: "运行环境 Git 版本 检测 路径 WebView2 安装 诊断" },
    { id: "update", group: "environment", label: "应用更新", icon: "download", keywords: "应用更新 版本 检查更新 下载 安装 update" },
  ];

  let search = $state("");
  let searchInput = $state<HTMLInputElement | null>(null);
  let scroller = $state<HTMLElement | null>(null);
  function sectionIdOf(entry: typeof section): SectionId {
    if (entry === "shortcuts" || entry === "runtime" || entry === "update" || entry === "terminal") return entry;
    if (entry === "gitConfig") return "git-config";
    if (entry === "externalTools") return "external-tools";
    return entry === "changeRequest" ? "change-request" : "appearance";
  }
  let activeSection = $state<SectionId>(untrack(() => sectionIdOf(section)));
  let lastPropSection = untrack(() => section);
  $effect(() => {
    const incoming = section;
    if (incoming !== lastPropSection) {
      lastPropSection = incoming;
      search = "";
      activeSection = sectionIdOf(incoming);
    }
  });

  let isSearching = $derived(search.trim().length > 0);
  let visibleSections = $derived.by(() => {
    const terms = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return new Set(SECTIONS.map((item) => item.id));
    return new Set(
      SECTIONS.filter((item) => {
        const haystack = `${item.label} ${item.keywords}`.toLocaleLowerCase();
        return terms.every((term) => haystack.includes(term));
      }).map((item) => item.id),
    );
  });

  function isSectionShown(id: SectionId): boolean {
    return isSearching ? visibleSections.has(id) : activeSection === id;
  }

  function sectionNode(id: SectionId): HTMLElement | null {
    return scroller?.querySelector<HTMLElement>(`[data-settings-section="${id}"]`) ?? null;
  }

  /** 切换当前聚焦分区；搜索态下同时滚动定位到目标分区。 */
  async function selectSection(id: SectionId) {
    activeSection = id;
    await tick();
    if (!scroller) return;
    if (isSearching) {
      const node = sectionNode(id);
      if (!node) return;
      const top = node.offsetTop - scroller.offsetTop - 12;
      if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      else scroller.scrollTop = Math.max(0, top);
      return;
    }
    if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: 0, behavior: "auto" });
    else scroller.scrollTop = 0;
  }

  function clearSearch() {
    search = "";
    if (scroller) {
      if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: 0, behavior: "auto" });
      else scroller.scrollTop = 0;
    }
    searchInput?.focus();
  }

  /* ---- 合并请求：记住的自建 GitLab 实例 ---- */

  let instances = $state<GitLabInstanceEntry[]>([]);
  let instancesLoaded = $state(false);
  let instanceMessage = $state<{ tone: "error" | "info"; text: string } | null>(null);
  let instanceBusy = $state(false);
  let instanceDraft = $state<{ host: string; url: string; editing: string | null } | null>(null);
  let instanceDeleting = $state<string | null>(null);
  const instancesSupported = typeof api.changeRequestInstances === "function";

  async function loadInstances() {
    if (!instancesSupported) {
      instancesLoaded = true;
      return;
    }
    try {
      const loaded = await api.changeRequestInstances();
      if (Array.isArray(loaded)) instances = loaded;
    } catch (error) {
      instanceMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      instancesLoaded = true;
    }
  }

  void loadInstances();

  async function saveInstance() {
    const draft = instanceDraft;
    if (!draft || instanceBusy) return;
    const host = draft.host.trim();
    const url = draft.url.trim();
    if (!host || !url) return;
    instanceBusy = true;
    instanceMessage = null;
    try {
      // 改了主机名：先删旧条目，再按新主机保存。
      if (draft.editing && draft.editing !== host.toLowerCase()) {
        await api.deleteChangeRequestInstance(draft.editing, false);
      }
      instances = await api.saveChangeRequestInstance(host, url);
      instanceDraft = null;
      instanceMessage = { tone: "info", text: `已保存 ${host.toLowerCase()} 的 GitLab 实例地址。` };
    } catch (error) {
      instanceMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      instanceBusy = false;
    }
  }

  async function removeInstance(host: string, withToken: boolean) {
    if (instanceBusy) return;
    instanceBusy = true;
    instanceMessage = null;
    try {
      instances = await api.deleteChangeRequestInstance(host, withToken);
      instanceDeleting = null;
      if (instanceDraft?.editing === host) instanceDraft = null;
      instanceMessage = { tone: "info", text: withToken ? `已删除 ${host} 的实例配置与令牌。` : `已删除 ${host} 的实例配置；下次创建会重新识别。` };
    } catch (error) {
      instanceMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      instanceBusy = false;
    }
  }

  function savedAtText(ms: number): string {
    if (!ms) return "";
    try {
      return new Date(ms).toLocaleDateString([], { year: "numeric", month: "2-digit", day: "2-digit" });
    } catch {
      return "";
    }
  }

  // 打开设置时探测一次本机终端类型（外壳缓存结果，重复打开不再探测）。
  onMount(() => onLoadTerminalProfiles());

  /** 设置里的默认终端已不在本机时如实说明，启动时后端会退回平台默认。 */
  let terminalProfileMissing = $derived(
    Boolean(terminalPrefs.profile) &&
      terminalProfiles.length > 0 &&
      !terminalProfiles.some((profile) => profile.id === terminalPrefs.profile),
  );
  let terminalSelected = $derived(
    terminalProfiles.find((profile) => profile.id === terminalPrefs.profile) ?? terminalProfiles[0] ?? null,
  );

  function setTerminalProfile(id: string) {
    onTerminalPrefs({ ...terminalPrefs, profile: id || null });
  }

  function stepTerminalFont(delta: number) {
    onTerminalPrefs({ ...terminalPrefs, fontSize: clampFontSize(terminalPrefs.fontSize + delta) });
  }

  /* 诊断入口要真的落到对应分区：Modal 的首焦点读 [data-autofocus]，
     这里再补一次滚动，避免那一块在 modal 滚动区之外。 */
  $effect(() => {
    if (
      section !== "shortcuts" &&
      section !== "runtime" &&
      section !== "update" &&
      section !== "terminal" &&
      section !== "changeRequest" &&
      section !== "gitConfig" &&
      section !== "externalTools"
    ) {
      return;
    }
    const target =
      section === "shortcuts"
        ? shortcutsSection
        : section === "update"
          ? updateSection
          : section === "terminal"
            ? terminalSection
            : section === "changeRequest"
              ? changeRequestSection
              : section === "gitConfig"
                ? gitConfigSection
                : section === "externalTools"
                  ? externalToolsSection
                  : runtimeSection;
    if (!target || typeof target.scrollIntoView !== "function") return;
    target.scrollIntoView({ block: "start" });
  });

  let platform = $derived(navigator.platform ?? "");
  let gitLine = $derived(
    git === null
      ? "尚未检测 Git"
      : git.available
        ? `Git ${git.version ?? "已可用"}${git.path ? ` · ${git.path}` : ""}${git.overridden ? " · 手动指定" : ""}`
        : (git.message ?? "Git 不可用"),
  );
  /** Git 缺失或低于基线时用户正需要这些说明，默认展开，不让人再去找（R11）。 */
  let needsHelp = $derived(git !== null && (!git.available || git.belowBaseline));
  let gitStatus = $derived.by(() => {
    if (git === null) return { tone: "skip", label: "尚未检测" };
    if (!git.available) return { tone: "danger", label: "Git 不可用" };
    if (git.belowBaseline) return { tone: "warn", label: "版本过低" };
    return { tone: "ok", label: "Git 可用" };
  });
  /** 诊断不只说哪里出错，还要给出当前入口能执行的下一步。 */
  let gitNextStep = $derived.by(() => {
    if (git === null) return "点「重新检测」读取本机 Git 状态。";
    if (!git.available) {
      return git.overridden
        ? "下一步：重新选择可执行的 Git，或「恢复自动检测」后再点「重新检测」。"
        : "下一步：安装 Git 后点「重新检测」，或用「选择 Git」指定已安装的可执行文件。";
    }
    if (git.belowBaseline) {
      return "下一步：建议升级到 2.48 或更新版本；当前版本仍会继续使用，也可以用「选择 Git」指定其他版本。";
    }
    return null;
  });

  /* ---- 应用更新分区（R1/R2）：七态状态机对齐 cliora，共享 offer 来自 update.svelte.ts ---- */

  type UpdateStage = "idle" | "checking" | "latest" | "available" | "downloading" | "installed" | "failed";

  /** 浏览器预览/测试里没有 Tauri 运行时：不显示检查与安装，只说明不可用。 */
  const updateNative = isNativeRuntime();
  let updateStage = $state<UpdateStage>(updateState.offer ? "available" : "idle");
  let updateFailure = $state("");
  let updateCheckedAt = $state<Date | null>(null);
  let updateVersionText = $state("");
  let updateProgress = $state<{ downloaded: number; total: number | null }>({ downloaded: 0, total: null });
  /** 安装防重入；进入 $state 让「下载中禁用检查按钮」跟随它即时变化。 */
  let updateInstalling = $state(false);

  if (updateNative) {
    void appVersion().then(
      (value: string | null) => {
        updateVersionText = value ?? "";
      },
      () => {
        updateVersionText = "";
      },
    );
  }

  /* 共享 offer 到达（启动自动检查的事件）时补上 available 态；不读取当前 stage，
     避免手动检查/安装失败展示的 failed 态被同一个 offer 反复冲掉。 */
  $effect(() => {
    const offer = updateState.offer;
    if (!offer) return;
    untrack(() => {
      if (updateStage === "idle" || updateStage === "latest" || updateStage === "failed") updateStage = "available";
    });
  });

  function updateErrorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async function runUpdateCheck() {
    if (updateInstalling || updateStage === "checking" || updateStage === "downloading" || updateStage === "installed") return;
    updateFailure = "";
    updateStage = "checking";
    try {
      const found = await checkForUpdates();
      updateCheckedAt = new Date();
      updateStage = found ? "available" : "latest";
    } catch (error) {
      updateFailure = updateErrorText(error);
      updateStage = "failed";
    }
  }

  async function runUpdateInstall() {
    if (updateInstalling) return;
    updateInstalling = true;
    updateFailure = "";
    updateProgress = { downloaded: 0, total: null };
    try {
      updateStage = "downloading";
      const outcome = await installUpdate((progress) => {
        updateProgress = progress;
      });
      if (outcome === "unavailable") {
        updateCheckedAt = new Date();
        updateStage = "latest";
        return;
      }
      updateStage = "installed";
    } catch (error) {
      updateFailure = updateErrorText(error);
      updateStage = "failed";
    } finally {
      updateInstalling = false;
    }
  }

  let updateOffer = $derived(updateState.offer);
  /** installSupported 由事件或手动检查的命令查询同源写入；null（两处都未到）按可安装渲染。 */
  let updateInstallSupported = $derived(updateState.installSupported !== false);
  let updatePercent = $derived(
    updateProgress.total ? Math.min(100, Math.round((updateProgress.downloaded / updateProgress.total) * 100)) : null,
  );
  let updateBusy = $derived(
    updateInstalling || updateStage === "checking" || updateStage === "downloading" || updateStage === "installed",
  );
  let updateStatus = $derived.by(() => {
    if (!updateNative) return "";
    switch (updateStage) {
      case "checking":
        return "正在检查更新…";
      case "latest":
        return "已是最新版本。";
      case "available":
        return updateOffer ? `发现新版本 ${updateOffer.version}。` : "有可用更新。";
      case "downloading":
        return "正在下载更新…";
      case "installed":
        return "已安装新版本，即将重启…";
      case "failed":
        return `更新失败：${updateFailure}`;
      default:
        return "启动后会自动检查新版本，也可以现在手动检查。";
    }
  });
  let updateChip = $derived.by(() => {
    if (!updateOffer) return null;
    if (updateStage === "failed") return { tone: "danger", label: "更新失败" };
    if (updateStage === "installed") return { tone: "ok", label: "已安装" };
    return { tone: "save", label: `新版本 ${updateOffer.version}` };
  });
  const updateMb = (bytes: number) => `${(bytes / 1048576).toFixed(1)}`;

  /* ---- 远程 SSH 主机簿（R3） --------------------------------------------
     这一节自己读取并写回主机簿，外壳的设置接口不变：主机记录不是外壳状态。
     三条不变量在这里可见：总开关缺省关闭、密码只有布尔状态、失败保留草稿。 */

  type SshDraft = SshTargetInput;

  let ssh = $state<RemoteSshSettings>({ enabled: false, targets: [] });
  let sshLoaded = $state(false);
  let sshMessage = $state<{ tone: "error" | "info"; text: string } | null>(null);
  let sshSaving = $state(false);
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
    const next = targets.filter((item) => item.id !== saved.id);
    next.push(saved);
    return next;
  }

  async function loadSsh() {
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
      sshMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      sshLoaded = true;
    }
  }

  void loadSsh();

  async function toggleSsh(enabled: boolean) {
    sshMessage = null;
    try {
      await api.setRemoteSshEnabled(enabled);
      // 写回成功后才改变显示：失败时界面仍读作原来的关闭状态。
      ssh = { ...ssh, enabled };
    } catch (error) {
      sshMessage = { tone: "error", text: sshErrorText(error) };
    }
  }

  function beginCreate() {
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
  }

  function beginEdit(target: SshTarget) {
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
  }

  function editDraft(patch: Partial<SshDraft>) {
    if (!sshDraft) return;
    sshDraft = { ...sshDraft, ...patch };
  }

  async function saveDraft() {
    if (!sshDraft || sshSaving) return;
    const draft = sshDraft;
    sshSaving = true;
    sshMessage = null;
    try {
      const saved = await api.saveRemoteSshTarget({ ...draft });
      let next = replaceTarget(ssh.targets, saved);
      // 密码只在用户填了内容时写入钥匙串；留空表示不改动已保存的密码。
      if (draft.authMethod === "password" && sshDraftPassword.length > 0) {
        await api.setRemoteSshPassword(saved.id, sshDraftPassword);
        next = replaceTarget(next, { ...saved, hasPassword: true });
      }
      ssh = { ...ssh, targets: next };
      sshDraft = null;
      sshDraftPassword = "";
    } catch (error) {
      // 失败保留草稿：已填的字段还在，用户不必重填。
      sshMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      sshSaving = false;
    }
  }

  async function toggleTarget(target: SshTarget) {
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
    }
  }

  async function removeTarget(target: SshTarget) {
    sshMessage = null;
    try {
      await api.deleteRemoteSshTarget(target.id);
      ssh = { ...ssh, targets: ssh.targets.filter((item) => item.id !== target.id) };
      if (sshDraft?.id === target.id) sshDraft = null;
    } catch (error) {
      sshMessage = { tone: "error", text: sshErrorText(error) };
    }
  }

  async function savePasswordForDraft() {
    if (!sshDraft || sshDraftPassword.length === 0) return;
    sshMessage = null;
    try {
      await api.setRemoteSshPassword(sshDraft.id, sshDraftPassword);
      sshDraftPassword = "";
      ssh = {
        ...ssh,
        targets: ssh.targets.map((item) => (item.id === sshDraft?.id ? { ...item, hasPassword: true } : item)),
      };
    } catch (error) {
      sshMessage = { tone: "error", text: sshErrorText(error) };
    }
  }

  async function deletePasswordForDraft() {
    if (!sshDraft) return;
    sshMessage = null;
    try {
      await api.deleteRemoteSshPassword(sshDraft.id);
      ssh = {
        ...ssh,
        targets: ssh.targets.map((item) => (item.id === sshDraft?.id ? { ...item, hasPassword: false } : item)),
      };
    } catch (error) {
      sshMessage = { tone: "error", text: sshErrorText(error) };
    }
  }

  async function pickIdentityFile() {
    if (!sshDraft) return;
    const picked = await pickFile("选择私钥文件");
    if (picked) editDraft({ identityFile: picked });
  }

  async function pickSshConfig() {
    if (!sshDraft) return;
    const picked = await pickFile("选择 SSH 配置文件");
    if (picked) editDraft({ sshConfig: picked });
  }

  async function runSshTest(target: SshTarget, peerRevision?: string) {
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
      void peerRevision;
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
    await api.cancelRemoteSsh(sshTest.requestId);
  }

  async function prepareInstall(target: SshTarget) {
    const probe = sshTest?.targetId === target.id ? sshTest.probe : undefined;
    if (!probe) return;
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
    }
  }

  async function confirmInstall() {
    if (!sshInstall) return;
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
    }
  }

  let sshTestRunning = $derived(sshTest?.status === "running");

  /* ---- Git 配置可视化管理（R8：严格白名单键、local/global 切换与生效来源标注） ---- */

  interface GitConfigFieldSpec {
    key: string;
    group: "身份" | "提交与签名" | "换行与同步";
    label: string;
    hint: string;
    control: "text" | "select" | "path";
    placeholder?: string;
    options?: { value: string; label: string }[];
  }

  const GIT_CONFIG_FIELDS: readonly GitConfigFieldSpec[] = [
    { key: "user.name", group: "身份", label: "提交作者名", hint: "写入新提交的作者与提交者名称", control: "text", placeholder: "例如 Alice" },
    { key: "user.email", group: "身份", label: "提交邮箱", hint: "写入新提交的联系邮箱", control: "text", placeholder: "例如 alice@example.com" },
    {
      key: "commit.gpgsign",
      group: "提交与签名",
      label: "默认签名提交",
      hint: "是否在提交时默认启用签名",
      control: "select",
      options: [
        { value: "", label: "未设置" },
        { value: "true", label: "开启（默认签名）" },
        { value: "false", label: "关闭（默认不签名）" },
      ],
    },
    {
      key: "gpg.format",
      group: "提交与签名",
      label: "签名格式",
      hint: "提交签名使用的密钥格式",
      control: "select",
      options: [
        { value: "", label: "未设置（默认 GPG）" },
        { value: "openpgp", label: "GPG（openpgp）" },
        { value: "ssh", label: "SSH 密钥（ssh）" },
        { value: "x509", label: "S/MIME（x509）" },
      ],
    },
    { key: "user.signingkey", group: "提交与签名", label: "签名密钥", hint: "GPG 密钥指纹或 SSH 公钥路径", control: "text", placeholder: "例如 ~/.ssh/id_ed25519.pub 或密钥指纹" },
    { key: "commit.template", group: "提交与签名", label: "提交说明模板", hint: "提交框为空时自动载入的模板文件路径", control: "path", placeholder: "模板文件路径（≤ 64 KiB）" },
    {
      key: "core.autocrlf",
      group: "换行与同步",
      label: "换行符转换",
      hint: "检出与提交时的 CRLF/LF 转换策略",
      control: "select",
      options: [
        { value: "", label: "未设置" },
        { value: "true", label: "自动转换（Windows 推荐）" },
        { value: "input", label: "仅提交时转为 LF（macOS / Linux 推荐）" },
        { value: "false", label: "保持原样（不转换）" },
      ],
    },
    {
      key: "pull.rebase",
      group: "换行与同步",
      label: "拉取整合策略",
      hint: "拉取远程更新时的默认整合方式",
      control: "select",
      options: [
        { value: "", label: "未设置" },
        { value: "false", label: "合并（merge）" },
        { value: "true", label: "变基（rebase）" },
        { value: "merges", label: "保留合并节点变基（merges）" },
      ],
    },
  ];

  const GIT_CONFIG_GROUPS: readonly GitConfigFieldSpec["group"][] = ["身份", "提交与签名", "换行与同步"];

  let localRequestSeq = 1;
  function allocRequestId(): number {
    return nextId ? nextId() : localRequestSeq++;
  }

  let isRemoteRepo = $derived(Boolean(repoPath && isRemoteRepositoryKey(repoPath)));
  let gitConfigSupported = typeof api.gitConfigList === "function";
  let gitConfigSnapshot = $state<GitConfigSnapshot | null>(null);
  let gitConfigLoading = $state(false);
  let gitConfigBusyKey = $state<string | null>(null);
  let gitConfigMessage = $state<{ tone: "error" | "info"; text: string } | null>(null);
  let gitConfigScope = $state<GitConfigScope>(untrack(() => (repoPath ? "local" : "global")));
  let gitConfigGeneration = $state<number | null>(untrack(() => repoGeneration));
  /** 按 `${scope}:${key}` 暂存用户输入：保存失败时不丢草稿，切换作用域也不互相覆盖。 */
  let gitConfigDrafts = $state<Record<string, string>>({});
  let gitConfigLoadSerial = 0;

  let gitConfigHasRepo = $derived(gitConfigSnapshot ? gitConfigSnapshot.hasRepo : Boolean(repoPath));
  let gitConfigEntryMap = $derived(new Map((gitConfigSnapshot?.entries ?? []).map((entry) => [entry.key, entry])));

  $effect(() => {
    gitConfigGeneration = repoGeneration;
  });

  function gitConfigDraftKey(scope: GitConfigScope, key: string): string {
    return `${scope}:${key}`;
  }

  function gitConfigSavedValue(entry: GitConfigEntry | undefined, scope: GitConfigScope): string {
    if (!entry) return "";
    return (scope === "local" ? entry.localValue : entry.globalValue) ?? "";
  }

  function gitConfigCurrentValue(key: string): string {
    const draftKey = gitConfigDraftKey(gitConfigScope, key);
    if (Object.hasOwn(gitConfigDrafts, draftKey)) return gitConfigDrafts[draftKey];
    return gitConfigSavedValue(gitConfigEntryMap.get(key), gitConfigScope);
  }

  function setGitConfigDraft(key: string, value: string): void {
    const draftKey = gitConfigDraftKey(gitConfigScope, key);
    gitConfigDrafts = { ...gitConfigDrafts, [draftKey]: value };
    gitConfigMessage = null;
  }

  function clearGitConfigDraft(scope: GitConfigScope, key: string): void {
    const draftKey = gitConfigDraftKey(scope, key);
    if (!Object.hasOwn(gitConfigDrafts, draftKey)) return;
    const next = { ...gitConfigDrafts };
    delete next[draftKey];
    gitConfigDrafts = next;
  }

  function isGitConfigDirty(key: string): boolean {
    const draftKey = gitConfigDraftKey(gitConfigScope, key);
    if (!Object.hasOwn(gitConfigDrafts, draftKey)) return false;
    return gitConfigDrafts[draftKey] !== gitConfigSavedValue(gitConfigEntryMap.get(key), gitConfigScope);
  }

  function gitConfigSourceBadge(entry: GitConfigEntry | undefined): { tone: string; label: string } {
    if (!entry || entry.source === "unset") return { tone: "skip", label: "未设置" };
    if (entry.source === "local") return { tone: "ok", label: "本地覆盖" };
    if (entry.source === "global") return { tone: "save", label: "继承全局" };
    return { tone: "skip", label: "系统默认" };
  }

  async function loadGitConfig(): Promise<void> {
    if (!gitConfigSupported) return;
    const serial = ++gitConfigLoadSerial;
    const path = repoPath ?? null;
    gitConfigLoading = true;
    gitConfigMessage = null;
    try {
      const loaded = await api.gitConfigList(path, gitConfigGeneration, allocRequestId());
      if (serial !== gitConfigLoadSerial) return;
      if (loaded && Array.isArray(loaded.entries)) {
        gitConfigSnapshot = loaded;
        if (typeof loaded.generation === "number") {
          gitConfigGeneration = loaded.generation;
          onRepoGeneration?.(loaded.generation);
        }
        if (!loaded.hasRepo && gitConfigScope === "local") gitConfigScope = "global";
      }
    } catch (error) {
      if (serial !== gitConfigLoadSerial) return;
      gitConfigMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      if (serial === gitConfigLoadSerial) gitConfigLoading = false;
    }
  }

  $effect(() => {
    const currentPath = repoPath;
    untrack(() => {
      if (!currentPath) gitConfigScope = "global";
      void loadGitConfig();
    });
  });

  async function saveGitConfigKey(key: string): Promise<void> {
    if (gitConfigBusyKey !== null || !gitConfigSupported) return;
    const scope = gitConfigScope;
    if (scope === "local" && !gitConfigHasRepo) return;
    const value = gitConfigCurrentValue(key);
    if (value === "") {
      gitConfigMessage = { tone: "error", text: `要移除 ${key} 请使用「清除」按钮。` };
      return;
    }
    gitConfigBusyKey = key;
    gitConfigMessage = null;
    try {
      const updated = await api.gitConfigSet(repoPath ?? null, scope, key, value, gitConfigGeneration, allocRequestId());
      gitConfigSnapshot = updated;
      if (typeof updated.generation === "number") {
        gitConfigGeneration = updated.generation;
        onRepoGeneration?.(updated.generation);
      }
      clearGitConfigDraft(scope, key);
      gitConfigMessage = {
        tone: "info",
        text: `已保存 ${key}（${scope === "local" ? "当前仓库" : "全局用户"}）。`,
      };
    } catch (error) {
      // 保存失败保留草稿，就地展示错误原因。
      gitConfigMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      gitConfigBusyKey = null;
    }
  }

  async function unsetGitConfigKey(key: string): Promise<void> {
    if (gitConfigBusyKey !== null || !gitConfigSupported) return;
    const scope = gitConfigScope;
    if (scope === "local" && !gitConfigHasRepo) return;
    gitConfigBusyKey = key;
    gitConfigMessage = null;
    try {
      const updated = await api.gitConfigUnset(repoPath ?? null, scope, key, gitConfigGeneration, allocRequestId());
      gitConfigSnapshot = updated;
      if (typeof updated.generation === "number") {
        gitConfigGeneration = updated.generation;
        onRepoGeneration?.(updated.generation);
      }
      clearGitConfigDraft(scope, key);
      gitConfigMessage = {
        tone: "info",
        text: scope === "local"
          ? `已清除 ${key} 的本地覆盖，已回退全局或默认配置。`
          : `已清除全局配置 ${key}。`,
      };
    } catch (error) {
      gitConfigMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      gitConfigBusyKey = null;
    }
  }

  async function pickCommitTemplateFile(): Promise<void> {
    if (isRemoteRepo) return;
    const picked = await pickFile("选择 commit.template 模板文件");
    if (picked) setGitConfigDraft("commit.template", picked);
  }

  /* ---- 外部工具配置（R9：仅本地仓库、自动探测、路径选择与纯参数数组模板） ---- */

  const EXTERNAL_TOOL_META: readonly {
    kind: ExternalToolKind;
    label: string;
    hint: string;
    placeholders: readonly string[];
  }[] = [
    { kind: "editor", label: "外部编辑器", hint: "从标题栏、文件树或差异区打开仓库并定位行号", placeholders: ["{repo}", "{file}", "{line}", "{col}"] },
    { kind: "terminal", label: "外部终端", hint: "在本地仓库根目录启动独立本机终端", placeholders: ["{repo}"] },
    { kind: "diffTool", label: "外部 Diff 工具", hint: "在外部对比工具中查看改动前后差异", placeholders: ["{repo}", "{local}", "{remote}", "{base}"] },
    { kind: "mergeTool", label: "外部 Merge 工具", hint: "使用外部三方合并工具处理冲突并回写工作区", placeholders: ["{repo}", "{local}", "{remote}", "{base}", "{merged}"] },
  ];

  function emptyToolEntry(): ExternalToolEntry {
    return { presetId: null, executable: "", args: [] };
  }

  function cloneExternalTools(config: ExternalToolsConfig | null | undefined): ExternalToolsConfig {
    const copy = (entry?: ExternalToolEntry | null): ExternalToolEntry =>
      entry
        ? { presetId: entry.presetId ?? null, executable: entry.executable ?? "", args: [...(entry.args ?? [])] }
        : emptyToolEntry();
    return {
      editor: copy(config?.editor),
      terminal: copy(config?.terminal),
      diffTool: copy(config?.diffTool),
      mergeTool: copy(config?.mergeTool),
    };
  }

  const externalToolsSupported = typeof api.setExternalTools === "function";
  const initialExternalTools = cloneExternalTools(untrack(() => externalTools));
  let externalSaved = $state<ExternalToolsConfig>(cloneExternalTools(initialExternalTools));
  let externalDraft = $state<ExternalToolsConfig>(cloneExternalTools(initialExternalTools));
  let externalArgsText = $state<Record<ExternalToolKind, string>>({
    editor: initialExternalTools.editor.args.join("\n"),
    terminal: initialExternalTools.terminal.args.join("\n"),
    diffTool: initialExternalTools.diffTool.args.join("\n"),
    mergeTool: initialExternalTools.mergeTool.args.join("\n"),
  });
  let externalDirty = $state(false);
  let externalSaving = $state(false);
  let externalDetecting = $state(false);
  let detectedExternalTools = $state<DetectedExternalTool[]>([]);
  let externalMessage = $state<{ tone: "error" | "info"; text: string } | null>(null);

  $effect(() => {
    const incoming = externalTools;
    untrack(() => {
      if (!incoming || externalDirty) return;
      const cloned = cloneExternalTools(incoming);
      externalSaved = cloned;
      externalDraft = cloneExternalTools(cloned);
      externalArgsText = {
        editor: cloned.editor.args.join("\n"),
        terminal: cloned.terminal.args.join("\n"),
        diffTool: cloned.diffTool.args.join("\n"),
        mergeTool: cloned.mergeTool.args.join("\n"),
      };
    });
  });

  function parseArgsLines(text: string): string[] {
    return text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  function updateExternalTool(kind: ExternalToolKind, patch: Partial<ExternalToolEntry>): void {
    externalDraft = {
      ...externalDraft,
      [kind]: { ...externalDraft[kind], ...patch },
    };
    if (patch.args !== undefined) {
      externalArgsText = { ...externalArgsText, [kind]: patch.args.join("\n") };
    }
    externalDirty = true;
    externalMessage = null;
  }

  function updateExternalToolArgs(kind: ExternalToolKind, text: string): void {
    externalArgsText = { ...externalArgsText, [kind]: text };
    externalDraft = {
      ...externalDraft,
      [kind]: { ...externalDraft[kind], args: parseArgsLines(text) },
    };
    externalDirty = true;
    externalMessage = null;
  }

  function appendPlaceholder(kind: ExternalToolKind, placeholder: string): void {
    const current = externalArgsText[kind];
    const next = current.trim().length === 0 ? placeholder : `${current.replace(/\s+$/, "")}\n${placeholder}`;
    updateExternalToolArgs(kind, next);
  }

  function applyDetectedTool(tool: DetectedExternalTool): void {
    updateExternalTool(tool.kind, {
      presetId: tool.presetId,
      executable: tool.executable,
      args: [...tool.defaultArgs],
    });
    externalMessage = { tone: "info", text: `已填入探测到的 ${tool.name}，点击「保存外部工具配置」生效。` };
  }

  function clearExternalTool(kind: ExternalToolKind): void {
    updateExternalTool(kind, emptyToolEntry());
  }

  function revertExternalTools(): void {
    externalDraft = cloneExternalTools(externalSaved);
    externalArgsText = {
      editor: externalSaved.editor.args.join("\n"),
      terminal: externalSaved.terminal.args.join("\n"),
      diffTool: externalSaved.diffTool.args.join("\n"),
      mergeTool: externalSaved.mergeTool.args.join("\n"),
    };
    externalDirty = false;
    externalMessage = null;
  }

  async function pickExternalExecutable(kind: ExternalToolKind, label: string): Promise<void> {
    const picked = await pickFile(`选择${label}可执行文件`);
    if (picked) {
      updateExternalTool(kind, { executable: picked, presetId: null });
    }
  }

  async function runDetectExternalTools(): Promise<void> {
    if (externalDetecting || typeof api.detectExternalTools !== "function") return;
    externalDetecting = true;
    externalMessage = null;
    try {
      const found = await api.detectExternalTools();
      detectedExternalTools = Array.isArray(found) ? found : [];
      externalMessage = {
        tone: "info",
        text: detectedExternalTools.length > 0
          ? `探测到 ${detectedExternalTools.length} 个已安装的本机外部工具，可按类别一键填入。`
          : "未自动探测到常见外部工具，可点击「选择…」手动指定可执行文件。",
      };
    } catch (error) {
      externalMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      externalDetecting = false;
    }
  }

  async function saveExternalToolsConfig(): Promise<void> {
    if (externalSaving || !externalToolsSupported) return;
    externalSaving = true;
    externalMessage = null;
    const payload: ExternalToolsConfig = {
      editor: { ...externalDraft.editor, executable: externalDraft.editor.executable.trim(), args: parseArgsLines(externalArgsText.editor) },
      terminal: { ...externalDraft.terminal, executable: externalDraft.terminal.executable.trim(), args: parseArgsLines(externalArgsText.terminal) },
      diffTool: { ...externalDraft.diffTool, executable: externalDraft.diffTool.executable.trim(), args: parseArgsLines(externalArgsText.diffTool) },
      mergeTool: { ...externalDraft.mergeTool, executable: externalDraft.mergeTool.executable.trim(), args: parseArgsLines(externalArgsText.mergeTool) },
    };
    try {
      const saved = await api.setExternalTools(payload);
      const cloned = cloneExternalTools(saved);
      externalSaved = cloned;
      externalDraft = cloneExternalTools(cloned);
      externalArgsText = {
        editor: cloned.editor.args.join("\n"),
        terminal: cloned.terminal.args.join("\n"),
        diffTool: cloned.diffTool.args.join("\n"),
        mergeTool: cloned.mergeTool.args.join("\n"),
      };
      externalDirty = false;
      onExternalTools?.(cloned);
      externalMessage = { tone: "info", text: "外部工具配置已保存（仅适用于本地仓库）。" };
    } catch (error) {
      externalMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      externalSaving = false;
    }
  }

  /* ---- 全局快捷键自定义（R7：搜索、按键录制、IME 隔离、冲突替换与本机持久化） ---- */

  let shortcutQuery = $state("");
  let recordingId = $state<string | null>(null);
  let recordingError = $state<string | null>(null);
  let pendingConflict = $state<{ commandId: string; binding: string; conflictId: string } | null>(null);
  let shortcutsSaving = $state(false);
  let shortcutsMessage = $state<{ tone: "info" | "error"; text: string } | null>(null);
  let recorderEl = $state<HTMLButtonElement | null>(null);

  let anyCustomShortcuts = $derived(hasAnyCustomBindings());

  let filteredShortcutGroups = $derived.by(() => {
    const terms = shortcutQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const order: string[] = [];
    const grouped = new Map<string, CommandSpec[]>();
    for (const command of COMMANDS) {
      if (terms.length > 0) {
        const currentLabel = formatShortcutLabel(effectiveBinding(command.id), modifierLabel) ?? "";
        const defLabel = formatShortcutLabel(defaultBinding(command.id), modifierLabel) ?? "";
        const haystack = [
          command.group,
          command.title,
          command.hint,
          command.keywords ?? "",
          command.id,
          currentLabel,
          defLabel,
        ]
          .join(" ")
          .toLocaleLowerCase();
        if (!terms.every((term) => haystack.includes(term))) continue;
      }
      if (!grouped.has(command.group)) {
        order.push(command.group);
        grouped.set(command.group, []);
      }
      grouped.get(command.group)!.push(command);
    }
    return order.map((group) => ({ group, items: grouped.get(group) ?? [] }));
  });

  let filteredShortcutTotal = $derived(
    filteredShortcutGroups.reduce((sum, entry) => sum + entry.items.length, 0),
  );

  async function commitShortcutChange(
    mutate: () => KeybindingOverrides,
    successText: string,
  ): Promise<void> {
    if (shortcutsSaving) return;
    const previous = getShortcutOverrides();
    const next = mutate();
    shortcutsMessage = null;
    if (typeof api.setKeybindings !== "function") {
      onKeybindings?.(next);
      shortcutsMessage = { tone: "info", text: successText };
      return;
    }
    shortcutsSaving = true;
    try {
      const persisted = await api.setKeybindings(next);
      if (persisted && typeof persisted === "object") {
        loadShortcutOverrides(persisted);
      }
      onKeybindings?.(getShortcutOverrides());
      shortcutsMessage = { tone: "info", text: successText };
    } catch (error) {
      loadShortcutOverrides(previous);
      shortcutsMessage = { tone: "error", text: sshErrorText(error) };
    } finally {
      shortcutsSaving = false;
    }
  }

  async function startRecording(commandId: string): Promise<void> {
    if (shortcutsSaving) return;
    recordingId = commandId;
    recordingError = null;
    pendingConflict = null;
    shortcutsMessage = null;
    await tick();
    recorderEl?.focus();
  }

  function cancelRecording(): void {
    recordingId = null;
    recordingError = null;
    pendingConflict = null;
  }

  function onRecorderKeydown(event: KeyboardEvent, command: CommandSpec): void {
    event.preventDefault();
    event.stopPropagation();
    if (isImeComposing(event)) {
      recordingError = "输入法组合输入期间无法录制快捷键。";
      pendingConflict = null;
      return;
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "Escape") {
      cancelRecording();
      return;
    }
    const checked = keyEventToBinding(event);
    if (!checked.ok) {
      if (checked.code === "modifier_only") {
        recordingError = null;
        return;
      }
      recordingError = checked.reason;
      pendingConflict = null;
      return;
    }
    const conflictId = findShortcutConflict(checked.binding, command.id);
    if (conflictId) {
      recordingError = null;
      pendingConflict = { commandId: command.id, binding: checked.binding, conflictId };
      return;
    }
    const label = formatShortcutLabel(checked.binding, modifierLabel) ?? checked.binding;
    recordingId = null;
    recordingError = null;
    pendingConflict = null;
    void commitShortcutChange(() => {
      const result = setShortcutBinding(command.id, checked.binding);
      return result.ok ? result.overrides : getShortcutOverrides();
    }, `已将「${command.title}」的快捷键设为 ${label}。`);
  }

  function confirmReplaceConflict(): void {
    const conflict = pendingConflict;
    if (!conflict || shortcutsSaving) return;
    const target = commandById(conflict.commandId);
    const other = commandById(conflict.conflictId);
    const label = formatShortcutLabel(conflict.binding, modifierLabel) ?? conflict.binding;
    recordingId = null;
    recordingError = null;
    pendingConflict = null;
    void commitShortcutChange(() => {
      const result = setShortcutBinding(conflict.commandId, conflict.binding, { replaceConflict: true });
      return result.ok ? result.overrides : getShortcutOverrides();
    }, `已将「${target?.title ?? conflict.commandId}」设为 ${label}，并清除「${other?.title ?? conflict.conflictId}」的原绑定。`);
  }

  async function retryConflictRecording(): Promise<void> {
    if (!pendingConflict) return;
    const commandId = pendingConflict.commandId;
    pendingConflict = null;
    recordingError = null;
    recordingId = commandId;
    await tick();
    recorderEl?.focus();
  }

  function clearCommandShortcut(command: CommandSpec): void {
    if (shortcutsSaving) return;
    if (recordingId === command.id) cancelRecording();
    void commitShortcutChange(() => {
      const result = setShortcutBinding(command.id, null);
      return result.ok ? result.overrides : getShortcutOverrides();
    }, `已清除「${command.title}」的快捷键。`);
  }

  function resetCommandShortcut(command: CommandSpec): void {
    if (shortcutsSaving) return;
    if (recordingId === command.id) cancelRecording();
    void commitShortcutChange(
      () => resetShortcutBinding(command.id),
      `已将「${command.title}」恢复为默认快捷键。`,
    );
  }

  function resetAllShortcuts(): void {
    if (shortcutsSaving) return;
    cancelRecording();
    void commitShortcutChange(() => resetAllShortcutBindings(), "已将全部快捷键恢复为出厂默认。");
  }

</script>

{#snippet sectionHead(id: SectionId, description: string)}
  {@const meta = SECTIONS.find((item) => item.id === id)!}
  <div class="settings-section-head">
    <span class="settings-section-icon" aria-hidden="true"><Icon name={meta.icon} size={15} /></span>
    <div class="settings-section-titles">
      <h2 id={`settings-${id}-title`}>{meta.label}</h2>
      <p>{description}</p>
    </div>
  </div>
{/snippet}

<Modal
  title="设置"
  titleId="settings-modal-title"
  icon="settings"
  task="settings"
  {returnFocus}
  onClose={onClose}
>
  <div class="st-shell">
    <aside class="st-nav">
      <div class="st-search">
        <Icon name="search" size={13} />
        <input
          type="search"
          placeholder="搜索设置"
          aria-label="搜索设置"
          autocomplete="off"
          spellcheck="false"
          bind:this={searchInput}
          bind:value={search}
          onkeydown={(event) => {
            if (event.key === "Escape" && search) {
              event.stopPropagation();
              clearSearch();
            }
          }}
        />
        {#if search}
          <button
            type="button"
            class="st-search-clear"
            aria-label="清空搜索"
            title="清空搜索"
            data-settings-search-clear
            onclick={clearSearch}
          >
            <Icon name="x" size={12} />
          </button>
        {/if}
      </div>
      <nav class="st-nav-list" aria-label="设置分区">
        {#each NAV_GROUPS as group (group.id)}
          {@const groupItems = SECTIONS.filter((item) => item.group === group.id && visibleSections.has(item.id))}
          {#if groupItems.length > 0}
            <div class="st-nav-group" role="group" aria-label={group.label} data-settings-nav-group={group.id}>
              <div class="st-nav-group-label" aria-hidden="true">{group.label}</div>
              {#each groupItems as item (item.id)}
                <button
                  type="button"
                  class="st-nav-item"
                  aria-current={activeSection === item.id ? "true" : undefined}
                  data-settings-nav={item.id}
                  title={item.label}
                  onclick={() => void selectSection(item.id)}
                >
                  <span class="st-nav-icon"><Icon name={item.icon} size={14} /></span>
                  <span class="st-nav-label">{item.label}</span>
                  {#if item.id === "update" && updateOffer}
                    <span class="st-nav-dot" aria-hidden="true"></span>
                  {:else if item.id === "runtime" && (gitStatus.tone === "danger" || gitStatus.tone === "warn")}
                    <span class={`st-nav-dot ${gitStatus.tone}`} aria-hidden="true"></span>
                  {:else if item.id === "remote" && ssh.enabled}
                    <span class="st-nav-meta" aria-hidden="true">开</span>
                  {:else if item.id === "shortcuts" && anyCustomShortcuts}
                    <span class="st-nav-dot" aria-hidden="true"></span>
                  {/if}
                </button>
              {/each}
            </div>
          {/if}
        {/each}
        {#if visibleSections.size === 0}
          <p class="st-nav-empty">没有匹配「{search.trim()}」的设置</p>
        {/if}
      </nav>
      <div class="st-nav-foot">
        <span>Twiglane{updateVersionText ? ` ${updateVersionText}` : ""}</span>
      </div>
    </aside>

    <div class="st-content" bind:this={scroller}>
      {#if isSearching && visibleSections.size > 0}
        <div class="st-search-banner" role="status" data-settings-search-banner>
          <span>搜索「<strong>{search.trim()}</strong>」· 匹配 {visibleSections.size} 个分区</span>
          <button type="button" class="btn btn-ghost btn-sm" data-settings-clear onclick={clearSearch}>清空搜索</button>
        </div>
      {/if}

      <section class="settings-section" data-settings-section="appearance" hidden={!isSectionShown("appearance")} aria-labelledby="settings-appearance-title">
        {@render sectionHead("appearance", "主题与代码显示。")}
        <div class="settings-group">
          <div class="settings-row">
            <span class="settings-label">主题<small>跟随系统时随系统的浅色/深色切换</small></span>
            <div class="segmented st-theme" role="group" aria-label="外观">
              {#each THEMES as option, index (option.id)}
                <button
                  type="button"
                  aria-pressed={theme === option.id}
                  title={disabled ? BUSY_REASON : undefined}
                  disabled={disabled}
                  data-autofocus={index === 0 && (!section || section === "appearance") ? "" : undefined}
                  onclick={() => onTheme(option.id)}
                >
                  <Icon name={option.icon} size={13} />{option.label}
                </button>
              {/each}
            </div>
          </div>
          <label class="settings-row switch">
            <span class="settings-label">代码语法高亮<small>支持 {LANGUAGE_OPTIONS.length} 种语言，可在差异工具条上按文件类型改用别的语言</small></span>
            <input
              type="checkbox"
              checked={syntaxPrefs.enabled}
              onchange={(event) => setSyntaxEnabled((event.currentTarget as HTMLInputElement).checked)}
            />
          </label>
          <div class="settings-row">
            <span class="settings-label">代码与差异字号<small>统一作用于差异、只读文件预览、编辑器与逐行追溯（默认 {CODE_FONT_DEFAULT} px）</small></span>
            <div class="settings-stepper" role="group" aria-label="代码与差异字号" data-settings-code-font>
              <button
                type="button"
                class="icon-btn sm"
                aria-label="减小代码字号"
                title={codePrefs.fontSize <= CODE_FONT_MIN ? "已是最小字号" : "减小字号"}
                disabled={codePrefs.fontSize <= CODE_FONT_MIN}
                onclick={() => stepCodeFontSize(-1)}
              >
                <Icon name="minus" size={12} />
              </button>
              <output aria-live="polite">{codePrefs.fontSize} px</output>
              <button
                type="button"
                class="icon-btn sm"
                aria-label="增大代码字号"
                title={codePrefs.fontSize >= CODE_FONT_MAX ? "已是最大字号" : "增大字号"}
                disabled={codePrefs.fontSize >= CODE_FONT_MAX}
                onclick={() => stepCodeFontSize(1)}
              >
                <Icon name="plus" size={12} />
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                title={codePrefs.fontSize === CODE_FONT_DEFAULT ? `当前已是默认字号（${CODE_FONT_DEFAULT} px）` : `恢复默认字号（${CODE_FONT_DEFAULT} px）`}
                disabled={codePrefs.fontSize === CODE_FONT_DEFAULT}
                onclick={() => resetCodeFontSize()}
              >
                恢复默认
              </button>
            </div>
          </div>
        </div>
      </section>

      <section
        class="settings-section"
        data-settings-section="shortcuts"
        hidden={!isSectionShown("shortcuts")}
        aria-labelledby="settings-shortcuts-title"
        tabindex="-1"
        data-autofocus={section === "shortcuts" ? "" : undefined}
        bind:this={shortcutsSection}
      >
        {@render sectionHead("shortcuts", "自定义全局快捷键，立即生效并保存在本机；焦点在输入框或终端内时不会误触发。")}
        <div class="settings-group st-shortcuts-group">
          <div class="st-shortcuts-toolbar">
            <div class="field sm st-shortcuts-search">
              <Icon name="search" size={13} />
              <input
                type="search"
                aria-label="搜索快捷键命令"
                placeholder="搜索命令名称、分组或键位（如 拉取、历史、Alt）"
                autocomplete="off"
                spellcheck="false"
                bind:value={shortcutQuery}
                onkeydown={(event) => {
                  if (event.key === "Escape" && shortcutQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    shortcutQuery = "";
                  }
                }}
              />
              {#if shortcutQuery}
                <button type="button" class="field-clear" aria-label="清除快捷键搜索" onclick={() => (shortcutQuery = "")}>
                  <Icon name="x" size={12} />
                </button>
              {/if}
            </div>
            <span class="st-shortcuts-count" aria-live="polite">
              {shortcutQuery.trim() ? `匹配 ${filteredShortcutTotal} 项` : `共 ${filteredShortcutTotal} 项`}
            </span>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              data-shortcuts-reset-all
              disabled={!anyCustomShortcuts || shortcutsSaving}
              title={shortcutsSaving
                ? BUSY_REASON
                : !anyCustomShortcuts
                  ? "全部快捷键均已是出厂默认"
                  : "将全部自定义快捷键恢复为出厂默认"}
              onclick={resetAllShortcuts}
            >
              <Icon name="rotate-ccw" size={12} />全部恢复默认
            </button>
          </div>

          {#if shortcutsMessage}
            <div
              class={`callout ${shortcutsMessage.tone === "error" ? "error" : "info"}`}
              role={shortcutsMessage.tone === "error" ? "alert" : "status"}
              data-shortcuts-message
            >
              <Icon name={shortcutsMessage.tone === "error" ? "alert-circle" : "check-circle"} size={14} />
              <span>{shortcutsMessage.text}</span>
            </div>
          {/if}

          {#if filteredShortcutGroups.length === 0}
            <div class="settings-empty" role="status" data-shortcuts-empty>
              <Icon name="search" size={16} />
              <span>没有匹配「{shortcutQuery.trim()}」的快捷键命令。</span>
              <button type="button" class="btn btn-secondary btn-sm" onclick={() => (shortcutQuery = "")}>清空搜索</button>
            </div>
          {:else}
            <div class="st-shortcuts-list" data-shortcuts-list>
              {#each filteredShortcutGroups as entry (entry.group)}
                <div class="st-shortcut-group" role="group" aria-label={`快捷键分组：${entry.group}`}>
                  <h3 class="st-shortcut-group-title">{entry.group}</h3>
                  <ul class="st-shortcut-items">
                    {#each entry.items as command (command.id)}
                      {@const currentBinding = effectiveBinding(command.id)}
                      {@const currentTokens = effectiveShortcutTokens(command.id, modifierLabel)}
                      {@const defBinding = defaultBinding(command.id)}
                      {@const defLabel = formatShortcutLabel(defBinding, modifierLabel)}
                      {@const customized = isCustomizedBinding(command.id)}
                      {@const isRecording = recordingId === command.id}
                      {@const conflictHere = pendingConflict?.commandId === command.id ? pendingConflict : null}
                      {@const conflictCommand = conflictHere ? commandById(conflictHere.conflictId) : null}
                      <li
                        class="st-shortcut-row"
                        class:recording={isRecording}
                        class:customized={customized}
                        data-shortcut-command={command.id}
                      >
                        <div class="st-shortcut-row-top">
                          <div class="st-shortcut-info">
                            <span class="st-shortcut-title">
                              {command.title}
                              {#if customized}
                                <span class="st-shortcut-custom-tag" data-shortcut-customized>已自定义</span>
                              {/if}
                            </span>
                            <small class="st-shortcut-hint">
                              {command.hint}
                              {#if customized}
                                · 默认：{defLabel ?? "无"}
                              {/if}
                            </small>
                          </div>
                          <div class="st-shortcut-controls">
                            {#if isRecording}
                              <button
                                type="button"
                                class="st-shortcut-recorder"
                                data-shortcut-recorder={command.id}
                                aria-label={`正在为「${command.title}」录制快捷键，请按下新组合键或按 Esc 取消`}
                                bind:this={recorderEl}
                                onkeydown={(event) => onRecorderKeydown(event, command)}
                              >
                                <span class="st-shortcut-pulse" aria-hidden="true"></span>
                                <span>请按下组合键…</span>
                              </button>
                              <button
                                type="button"
                                class="btn btn-ghost btn-sm"
                                data-shortcut-cancel-record
                                onclick={cancelRecording}
                              >
                                取消
                              </button>
                            {:else}
                              <span
                                class="st-shortcut-keys"
                                data-shortcut-current={command.id}
                                aria-label={currentTokens.length > 0 ? `当前快捷键 ${currentTokens.join(" ")}` : "未绑定快捷键"}
                              >
                                {#if currentTokens.length > 0}
                                  {#each currentTokens as token, tokenIndex (`${command.id}:${tokenIndex}`)}
                                    <kbd>{token}</kbd>
                                  {/each}
                                {:else}
                                  <span class="st-shortcut-unbound">未绑定</span>
                                {/if}
                              </span>
                              <button
                                type="button"
                                class="btn btn-secondary btn-sm"
                                data-shortcut-record={command.id}
                                disabled={shortcutsSaving}
                                title={shortcutsSaving ? BUSY_REASON : `点击后按下新组合键以修改「${command.title}」的快捷键`}
                                onclick={() => void startRecording(command.id)}
                              >
                                录制
                              </button>
                              <button
                                type="button"
                                class="btn btn-ghost btn-sm"
                                data-shortcut-clear={command.id}
                                disabled={currentBinding === null || shortcutsSaving}
                                title={shortcutsSaving
                                  ? BUSY_REASON
                                  : currentBinding === null
                                    ? "该命令当前未绑定快捷键"
                                    : `清除「${command.title}」的快捷键`}
                                onclick={() => clearCommandShortcut(command)}
                              >
                                清除
                              </button>
                              <button
                                type="button"
                                class="btn btn-ghost btn-sm"
                                data-shortcut-reset={command.id}
                                disabled={!customized || shortcutsSaving}
                                title={shortcutsSaving
                                  ? BUSY_REASON
                                  : !customized
                                    ? "当前已是默认快捷键"
                                    : `恢复「${command.title}」为默认快捷键（${defLabel ?? "无"}）`}
                                onclick={() => resetCommandShortcut(command)}
                              >
                                恢复默认
                              </button>
                            {/if}
                          </div>
                        </div>
                        {#if isRecording && recordingError}
                          <div class="callout warn st-shortcut-feedback" role="alert" data-shortcut-error>
                            <Icon name="alert" size={14} />
                            <span>{recordingError}</span>
                          </div>
                        {/if}
                        {#if conflictHere}
                          {@const conflictTokens = formatShortcutTokens(conflictHere.binding, modifierLabel)}
                          <div class="callout warn st-shortcut-conflict" role="alert" data-shortcut-conflict>
                            <Icon name="alert" size={14} />
                            <div class="st-shortcut-conflict-body">
                              <span>
                                组合键
                                <span class="st-shortcut-inline-keys">
                                  {#each conflictTokens as token, i (i)}<kbd>{token}</kbd>{/each}
                                </span>
                                已被「<strong>{conflictCommand?.title ?? conflictHere.conflictId}</strong>」占用。替换后将清除对方的快捷键绑定。
                              </span>
                              <div class="st-shortcut-conflict-actions">
                                <button
                                  type="button"
                                  class="btn btn-primary btn-sm"
                                  data-shortcut-conflict-replace
                                  disabled={shortcutsSaving}
                                  title={shortcutsSaving ? BUSY_REASON : "使用此快捷键并清除原冲突命令的绑定"}
                                  onclick={confirmReplaceConflict}
                                >
                                  替换原命令快捷键
                                </button>
                                <button
                                  type="button"
                                  class="btn btn-secondary btn-sm"
                                  data-shortcut-conflict-retry
                                  onclick={() => void retryConflictRecording()}
                                >
                                  重新录制
                                </button>
                                <button
                                  type="button"
                                  class="btn btn-ghost btn-sm"
                                  data-shortcut-conflict-cancel
                                  onclick={cancelRecording}
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          </div>
                        {/if}
                      </li>
                    {/each}
                  </ul>
                </div>
              {/each}
            </div>
          {/if}
          <p class="settings-note st-shortcuts-footnote">
            规则：全局快捷键需包含 {modifierLabel} 或 {modifierLabel === "⌘" ? "⌥" : "Alt"} 修饰键，不可绑定单独字符、Esc、Enter、Space 或 Tab；非输入态按 <kbd>?</kbd> 在「快捷键一览」保持默认绑定时生效。
          </p>
        </div>
      </section>

      <section class="settings-section" data-settings-section="repository" hidden={!isSectionShown("repository")} aria-labelledby="settings-repository-title">
        {@render sectionHead("repository", "拉取方式与左栏的显示。")}
        <div class="settings-group">
          <div class="settings-row">
            <span class="settings-label">分叉时的拉取<small>本地与远程各有新提交时，用合并还是变基来整合</small></span>
            <div class="segmented" role="group" aria-label="分叉时的拉取">
              {#each PULLS as option (option.id)}
                <button type="button" aria-pressed={pullIntegration === option.id} title={disabled ? BUSY_REASON : undefined} disabled={disabled} onclick={() => onPullIntegration(option.id)}>
                  {option.label}
                </button>
              {/each}
            </div>
          </div>
          <label class="settings-row switch">
            <span class="settings-label">按斜杠分组分支<small>feature/login 归到 feature 组下，可逐组折叠</small></span>
            <input
              type="checkbox"
              checked={branchGroups}
              title={disabled ? BUSY_REASON : undefined}
              disabled={disabled}
              onchange={(event) => onBranchGroups((event.currentTarget as HTMLInputElement).checked)}
            />
          </label>
          <label class="settings-row switch">
            <span class="settings-label">显示文件视图<small>关闭后左栏只保留改动与历史</small></span>
            <input
              type="checkbox"
              checked={filesView}
              onchange={(event) => onFilesView((event.currentTarget as HTMLInputElement).checked)}
            />
          </label>
          <label class="settings-row switch">
            <span class="settings-label">显示标签视图<small>在左栏「文件」右侧增加「标签」，直接列出全部标签</small></span>
            <input
              type="checkbox"
              data-settings-tags-view
              checked={tagsView}
              onchange={(event) => onTagsView((event.currentTarget as HTMLInputElement).checked)}
            />
          </label>
          <div class="settings-row">
            <span class="settings-label">历史右键菜单模式<small>提交历史单条提交的右键菜单采用折叠子菜单，还是按功能区平铺展开</small></span>
            <div class="segmented" role="group" aria-label="历史右键菜单模式">
              {#each HISTORY_MENU_MODES as option (option.id)}
                <button
                  type="button"
                  aria-pressed={historyMenuMode === option.id}
                  data-history-menu-mode={option.id}
                  onclick={() => onHistoryMenuMode(option.id)}
                >
                  {option.label}
                </button>
              {/each}
            </div>
          </div>
        </div>

        <div class="settings-subhead">
          <div>
            <h3>同步</h3>
            <p>窗口在前台时按间隔在后台获取远程更新，不改本地文件；有同步操作进行时跳过这一轮。失败只在同步按钮上标记，不弹窗、不要求登录。</p>
          </div>
        </div>
        <div class="settings-group" data-settings-group="sync">
          <div class="settings-row">
            <span class="settings-label">后台自动获取<small>失焦时暂停，回到窗口时如已超过间隔会立即补一次</small></span>
            <div class="segmented" role="group" aria-label="后台自动获取">
              {#each AUTO_FETCHES as option (option.minutes)}
                <button type="button" aria-pressed={autoFetchMinutes === option.minutes} data-auto-fetch={option.minutes} onclick={() => onAutoFetch(option.minutes)}>
                  {option.label}
                </button>
              {/each}
            </div>
          </div>
        </div>
      </section>

      <section
        class="settings-section"
        data-settings-section="git-config"
        hidden={!isSectionShown("git-config")}
        aria-labelledby="settings-git-config-title"
        tabindex="-1"
        data-autofocus={section === "gitConfig" ? "" : undefined}
        bind:this={gitConfigSection}
      >
        {@render sectionHead("git-config", "查看并管理常用的 Git 身份、签名、模板与同步配置，仅修改这里列出的常用项。")}
        <div class="settings-group" data-git-config-panel>
          <div class="settings-row">
            <span class="settings-label">
              配置作用域
              <small>
                {#if !gitConfigHasRepo}
                  未打开仓库，当前仅可管理全局用户配置
                {:else if isRemoteRepo}
                  当前为 SSH 远端仓库：修改将作用于远端仓库或远端用户的 Git 配置
                {:else}
                  在当前仓库与全局用户配置之间切换查看和编辑
                {/if}
              </small>
            </span>
            <div class="settings-actions">
              <div class="segmented" role="group" aria-label="Git 配置作用域">
                <button
                  type="button"
                  data-git-config-scope="local"
                  aria-pressed={gitConfigScope === "local"}
                  disabled={!gitConfigHasRepo || gitConfigBusyKey !== null}
                  title={!gitConfigHasRepo ? "先打开一个仓库才能编辑当前仓库配置" : "编辑当前仓库配置（--local）"}
                  onclick={() => (gitConfigScope = "local")}
                >当前仓库</button>
                <button
                  type="button"
                  data-git-config-scope="global"
                  aria-pressed={gitConfigScope === "global"}
                  disabled={gitConfigBusyKey !== null}
                  title="编辑全局用户配置（--global）"
                  onclick={() => (gitConfigScope = "global")}
                >全局用户</button>
              </div>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                disabled={gitConfigLoading || gitConfigBusyKey !== null || !gitConfigSupported}
                title={!gitConfigSupported ? "当前环境不支持读取 Git 配置" : gitConfigLoading ? "正在读取 Git 配置" : gitConfigBusyKey !== null ? BUSY_REASON : "重新读取 Git 配置"}
                onclick={() => void loadGitConfig()}
              >{gitConfigLoading ? "读取中…" : "重新读取"}</button>
            </div>
          </div>
        </div>

        {#if gitConfigMessage}
          <p
            class={`settings-inline-note ${gitConfigMessage.tone}`}
            role={gitConfigMessage.tone === "error" ? "alert" : "status"}
            data-git-config-message={gitConfigMessage.tone}
          >
            <Icon name={gitConfigMessage.tone === "error" ? "alert-circle" : "check-circle"} size={13} />{gitConfigMessage.text}
          </p>
        {/if}

        {#if !gitConfigSupported}
          <p class="settings-empty">当前环境不支持管理 Git 配置。</p>
        {:else}
          {#each GIT_CONFIG_GROUPS as groupName (groupName)}
            <div class="settings-subhead">
              <div>
                <h3>{groupName}</h3>
              </div>
            </div>
            <div class="settings-group">
              {#each GIT_CONFIG_FIELDS.filter((field) => field.group === groupName) as field (field.key)}
                {@const entry = gitConfigEntryMap.get(field.key)}
                {@const badge = gitConfigSourceBadge(entry)}
                {@const currentVal = gitConfigCurrentValue(field.key)}
                {@const dirty = isGitConfigDirty(field.key)}
                {@const hasScopeVal = gitConfigScope === "local" ? entry?.localValue != null : entry?.globalValue != null}
                {@const busy = gitConfigBusyKey !== null}
                <div class="settings-row stacked" data-git-config-key={field.key}>
                  <div class="st-config-head">
                    <label class="settings-label" for={`git-config-${field.key}`}>
                      <span>{field.label} <code>{field.key}</code></span>
                      <small>{field.hint}</small>
                    </label>
                    <span class="chip-row">
                      <span class={`chip ${badge.tone}`} data-git-config-source={entry?.source ?? "unset"}>{badge.label}</span>
                    </span>
                  </div>
                  <div class="st-config-meta">
                    <span>当前生效：<code>{entry?.effectiveValue ?? "未设置"}</code></span>
                    {#if entry?.source === "local" && entry.globalValue !== null}
                      <span>全局值：<code>{entry.globalValue}</code></span>
                    {/if}
                  </div>
                  <div class="st-config-controls">
                    {#if field.control === "select" && field.options}
                      {@const hasCustomOption = currentVal !== "" && !field.options.some((opt) => opt.value === currentVal)}
                      <select
                        id={`git-config-${field.key}`}
                        class="select st-config-input"
                        aria-label={`${field.label} (${field.key})`}
                        title={busy ? BUSY_REASON : gitConfigScope === "local" && !gitConfigHasRepo ? "先打开一个仓库才能编辑当前仓库配置" : `${field.label}（${field.key}）`}
                        disabled={busy || (gitConfigScope === "local" && !gitConfigHasRepo)}
                        value={currentVal}
                        onchange={(event) => setGitConfigDraft(field.key, (event.currentTarget as HTMLSelectElement).value)}
                      >
                        {#each field.options as opt (opt.value)}
                          <option value={opt.value}>{opt.label}</option>
                        {/each}
                        {#if hasCustomOption}
                          <option value={currentVal}>{currentVal}（当前值）</option>
                        {/if}
                      </select>
                    {:else}
                      <input
                        id={`git-config-${field.key}`}
                        class="input st-config-input"
                        type="text"
                        autocomplete="off"
                        spellcheck="false"
                        aria-label={`${field.label} (${field.key})`}
                        placeholder={field.placeholder}
                        title={busy ? BUSY_REASON : gitConfigScope === "local" && !gitConfigHasRepo ? "先打开一个仓库才能编辑当前仓库配置" : `${field.label}（${field.key}）`}
                        disabled={busy || (gitConfigScope === "local" && !gitConfigHasRepo)}
                        value={currentVal}
                        oninput={(event) => setGitConfigDraft(field.key, (event.currentTarget as HTMLInputElement).value)}
                      />
                    {/if}
                    {#if field.control === "path" && !isRemoteRepo}
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        title={busy ? BUSY_REASON : gitConfigScope === "local" && !gitConfigHasRepo ? "先打开一个仓库才能编辑当前仓库配置" : "选择本机提交模板文件"}
                        disabled={busy || (gitConfigScope === "local" && !gitConfigHasRepo)}
                        onclick={() => void pickCommitTemplateFile()}
                      >选择文件</button>
                    {/if}
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      data-git-config-save={field.key}
                      disabled={busy || !dirty || currentVal === "" || (gitConfigScope === "local" && !gitConfigHasRepo)}
                      title={!dirty ? "尚未修改" : currentVal === "" ? "如需移除该配置请点击清除" : `保存 ${field.key}`}
                      onclick={() => void saveGitConfigKey(field.key)}
                    >{gitConfigBusyKey === field.key ? "保存中…" : "保存"}</button>
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      data-git-config-unset={field.key}
                      disabled={busy || !hasScopeVal || (gitConfigScope === "local" && !gitConfigHasRepo)}
                      title={!hasScopeVal
                        ? (gitConfigScope === "local" ? "当前仓库没有本地覆盖" : "全局配置尚未设置此项")
                        : gitConfigScope === "local"
                          ? "清除当前仓库本地覆盖，回退继承全局配置（--unset）"
                          : "清除全局配置（--unset）"}
                      onclick={() => void unsetGitConfigKey(field.key)}
                    >{gitConfigScope === "local" ? "清除本地覆盖" : "清除"}</button>
                  </div>
                </div>
              {/each}
            </div>
          {/each}
        {/if}
      </section>

      <section
        class="settings-section"
        data-settings-section="external-tools"
        hidden={!isSectionShown("external-tools")}
        aria-labelledby="settings-external-tools-title"
        tabindex="-1"
        data-autofocus={section === "externalTools" ? "" : undefined}
        bind:this={externalToolsSection}
      >
        {@render sectionHead("external-tools", "配置本机外部编辑器、外部终端与 Diff / Merge 工具。")}
        <div class="settings-group" data-external-tools-panel>
          <div class="settings-row">
            <span class="settings-label">
              自动探测本机常用工具
              <small>仅适用于本地仓库，SSH 远端仓库下相关入口不可用；可直接探测常见编辑器与对比工具，或手动指定程序路径。</small>
            </span>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              data-external-tools-detect
              title={typeof api.detectExternalTools !== "function" ? "当前环境不支持探测本机外部工具" : externalDetecting ? "正在探测本机已安装工具" : externalSaving ? BUSY_REASON : "自动查找本机已安装的常用外部工具"}
              disabled={externalDetecting || externalSaving || typeof api.detectExternalTools !== "function"}
              onclick={() => void runDetectExternalTools()}
            ><Icon name="search" size={12} />{externalDetecting ? "探测中…" : "自动探测本机工具"}</button>
          </div>
          {#if isRemoteRepo}
            <p class="settings-inline-note error" role="status" data-external-tools-remote-note>
              <Icon name="alert" size={13} />外部本机工具仅支持本地仓库；当前为 SSH 远端仓库，相关入口已禁用。
            </p>
          {/if}
        </div>

        {#if externalMessage}
          <p
            class={`settings-inline-note ${externalMessage.tone}`}
            role={externalMessage.tone === "error" ? "alert" : "status"}
            data-external-tools-message={externalMessage.tone}
          >
            <Icon name={externalMessage.tone === "error" ? "alert-circle" : "check-circle"} size={13} />{externalMessage.text}
          </p>
        {/if}

        <div class="settings-group">
          {#each EXTERNAL_TOOL_META as meta (meta.kind)}
            {@const entry = externalDraft[meta.kind]}
            {@const detected = detectedExternalTools.filter((item) => item.kind === meta.kind)}
            <div class="settings-row stacked" data-external-tool-kind={meta.kind}>
              <div class="st-config-head">
                <label class="settings-label" for={`ext-tool-exe-${meta.kind}`}>
                  <span>{meta.label}</span>
                  <small>{meta.hint}</small>
                </label>
                {#if entry.presetId}
                  <span class="chip ok">预设：{entry.presetId}</span>
                {:else if entry.executable.trim()}
                  <span class="chip save">已配置</span>
                {:else}
                  <span class="chip skip">未配置</span>
                {/if}
              </div>

              {#if detected.length > 0}
                <div class="st-tool-presets" role="group" aria-label={`探测到的${meta.label}`}>
                  <small>已探测：</small>
                  {#each detected as tool (tool.presetId)}
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      data-apply-detected={`${meta.kind}:${tool.presetId}`}
                      title={`填入 ${tool.name}（${tool.executable}）`}
                      onclick={() => applyDetectedTool(tool)}
                    >{tool.name}</button>
                  {/each}
                </div>
              {/if}

              <div class="st-config-controls">
                <input
                  id={`ext-tool-exe-${meta.kind}`}
                  class="input st-config-input"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  aria-label={`${meta.label}可执行文件路径`}
                  placeholder="程序完整路径（请直接选择可执行程序，不要选 .bat / .cmd 脚本）"
                  title={externalSaving ? BUSY_REASON : `${meta.label}可执行文件绝对路径`}
                  disabled={externalSaving}
                  value={entry.executable}
                  oninput={(event) => updateExternalTool(meta.kind, { executable: (event.currentTarget as HTMLInputElement).value, presetId: null })}
                />
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  title={externalSaving ? BUSY_REASON : `选择${meta.label}可执行文件`}
                  disabled={externalSaving}
                  onclick={() => void pickExternalExecutable(meta.kind, meta.label)}
                >选择…</button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  title={externalSaving ? BUSY_REASON : !entry.executable && entry.args.length === 0 ? "当前工具配置为空" : `清空${meta.label}配置`}
                  disabled={externalSaving || (!entry.executable && entry.args.length === 0)}
                  onclick={() => clearExternalTool(meta.kind)}
                >清空</button>
              </div>

              <div class="st-tool-args">
                <label class="st-tool-args-label" for={`ext-tool-args-${meta.kind}`}>
                  启动参数（每行一个参数）
                </label>
                <textarea
                  id={`ext-tool-args-${meta.kind}`}
                  class="input st-tool-textarea"
                  rows="2"
                  spellcheck="false"
                  aria-label={`${meta.label}参数模板`}
                  placeholder={meta.placeholders.join("\n")}
                  title={externalSaving ? BUSY_REASON : `${meta.label}启动参数，每行填写一个独立参数`}
                  disabled={externalSaving}
                  value={externalArgsText[meta.kind]}
                  oninput={(event) => updateExternalToolArgs(meta.kind, (event.currentTarget as HTMLTextAreaElement).value)}
                ></textarea>
                <div class="st-tool-placeholders" role="group" aria-label={`${meta.label}可用占位符`}>
                  <small>插入占位符：</small>
                  {#each meta.placeholders as ph (ph)}
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm st-ph-btn"
                      title={externalSaving ? BUSY_REASON : `插入变量 ${ph}`}
                      disabled={externalSaving}
                      onclick={() => appendPlaceholder(meta.kind, ph)}
                    ><code>{ph}</code></button>
                  {/each}
                </div>
              </div>
            </div>
          {/each}

          <div class="settings-actions end st-tool-foot">
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              title={externalSaving ? BUSY_REASON : !externalDirty ? "没有未保存的修改" : "还原为已保存的外部工具配置"}
              disabled={externalSaving || !externalDirty}
              onclick={revertExternalTools}
            >还原修改</button>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-external-tools-save
              title={!externalToolsSupported ? "当前环境不支持保存外部工具配置" : externalSaving ? BUSY_REASON : !externalDirty ? "没有未保存的修改" : "保存外部工具配置"}
              disabled={externalSaving || !externalDirty || !externalToolsSupported}
              onclick={() => void saveExternalToolsConfig()}
            >{externalSaving ? "保存中…" : "保存外部工具配置"}</button>
          </div>
        </div>
      </section>

      <section
        class="settings-section"
        data-settings-section="change-request"
        hidden={!isSectionShown("change-request")}
        aria-labelledby="settings-change-request-title"
        tabindex="-1"
        data-autofocus={section === "changeRequest" ? "" : undefined}
        bind:this={changeRequestSection}
      >
        {@render sectionHead("change-request", "在当前分支发起 MR / PR，管理自建 GitLab 实例。令牌只保存在系统钥匙串。")}
        <div class="settings-group">
          <label class="settings-row switch">
            <span class="settings-label">
              创建 MR / PR<small>开启后可在当前分支发起合并请求；关闭时不读取平台令牌、不发起平台请求</small>
            </span>
            <input
              type="checkbox"
              checked={changeRequestsEnabled}
              title={disabled ? BUSY_REASON : undefined}
              disabled={disabled}
              onchange={(event) => {
                const input = event.currentTarget as HTMLInputElement;
                // 复选框会先自行变成用户点的状态。写回成功后由 checked 的新值更新，
                // 写回失败时外壳不会改这个值，这里先退回已保存状态，避免看起来已持久化。
                input.checked = changeRequestsEnabled;
                onChangeRequests(!changeRequestsEnabled);
              }}
            />
          </label>
        </div>

        <div class="settings-subhead">
          <div>
            <h3>自建 GitLab 实例</h3>
            <p>自动识别失败时在创建对话框里填写的地址会记在这里，下次同一远程主机自动使用。</p>
          </div>
          {#if instancesSupported && !instanceDraft}
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              onclick={() => {
                instanceMessage = null;
                instanceDraft = { host: "", url: "", editing: null };
              }}
            ><Icon name="plus" size={13} />添加实例</button>
          {/if}
        </div>

        {#if instanceMessage}
          <p class={`settings-inline-note ${instanceMessage.tone}`} role={instanceMessage.tone === "error" ? "alert" : "status"} data-instance-message={instanceMessage.tone}>
            <Icon name={instanceMessage.tone === "error" ? "alert-circle" : "check-circle"} size={13} />{instanceMessage.text}
          </p>
        {/if}

        {#if instanceDraft}
          <div class="settings-group settings-editor" data-instance-editor>
            <div class="settings-row stacked">
              <label class="settings-label" for="settings-instance-host">远程主机名<small>Git 远程地址里的主机，例如 git.example.com（SSH 别名也可以）</small></label>
              <input
                id="settings-instance-host"
                class="input"
                autocomplete="off"
                spellcheck="false"
                placeholder="git.example.com"
                value={instanceDraft.host}
                oninput={(event) => instanceDraft && (instanceDraft = { ...instanceDraft, host: event.currentTarget.value })}
              />
            </div>
            <div class="settings-row stacked">
              <label class="settings-label" for="settings-instance-url">实例地址<small>浏览器访问 GitLab 的根地址，可带端口与部署子路径；http:// 只建议在可信内网使用</small></label>
              <input
                id="settings-instance-url"
                class="input"
                type="url"
                autocomplete="off"
                spellcheck="false"
                placeholder="https://git.example.com:8443/gitlab"
                value={instanceDraft.url}
                oninput={(event) => instanceDraft && (instanceDraft = { ...instanceDraft, url: event.currentTarget.value })}
              />
            </div>
            <div class="settings-actions end">
              <button type="button" class="btn btn-ghost btn-sm" onclick={() => (instanceDraft = null)}>取消</button>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                disabled={instanceBusy || !instanceDraft.host.trim() || !instanceDraft.url.trim()}
                title={instanceBusy ? BUSY_REASON : !instanceDraft.host.trim() ? "先填写远程主机名" : !instanceDraft.url.trim() ? "先填写实例地址" : undefined}
                onclick={() => void saveInstance()}
              >保存实例</button>
            </div>
          </div>
        {/if}

        {#if !instancesSupported}
          <p class="settings-empty">当前环境不支持管理实例。</p>
        {:else if instancesLoaded && instances.length === 0 && !instanceDraft}
          <div class="settings-empty">
            <Icon name="globe" size={16} />
            <span>还没有记住任何实例。GitHub、Gitea 与可以自动识别的 GitLab 不需要在这里配置。</span>
          </div>
        {:else if instances.length > 0}
          <ul class="settings-list" aria-label="记住的 GitLab 实例">
            {#each instances as entry (entry.host)}
              <li class="settings-list-item" data-instance-host={entry.host}>
                <span class="settings-list-icon"><Icon name="merge" size={14} /></span>
                <span class="settings-list-text">
                  <strong>{entry.host}</strong>
                  <code title={entry.url}>{entry.url}</code>
                </span>
                <span class="chip-row">
                  {#if entry.tokenConfigured === true}
                    <span class="chip ok">令牌已保存</span>
                  {:else if entry.tokenConfigured === false}
                    <span class="chip skip">未保存令牌</span>
                  {/if}
                  {#if savedAtText(entry.savedAtMs)}<span class="settings-list-meta">{savedAtText(entry.savedAtMs)}</span>{/if}
                </span>
                {#if instanceDeleting === entry.host}
                  <span class="settings-list-actions confirm" role="group" aria-label={`删除 ${entry.host}`}>
                    <button type="button" class="btn btn-ghost btn-sm" disabled={instanceBusy} title={instanceBusy ? BUSY_REASON : undefined} onclick={() => (instanceDeleting = null)}>取消</button>
                    <button type="button" class="btn btn-secondary btn-sm" disabled={instanceBusy} title={instanceBusy ? BUSY_REASON : "只删除地址，钥匙串里的令牌保留"} onclick={() => void removeInstance(entry.host, false)}>仅删除配置</button>
                    {#if entry.tokenConfigured !== false}
                      <button type="button" class="btn btn-danger btn-sm" disabled={instanceBusy} title={instanceBusy ? BUSY_REASON : "同时删除钥匙串里这个实例的令牌"} onclick={() => void removeInstance(entry.host, true)}>连同令牌删除</button>
                    {/if}
                  </span>
                {:else}
                  <span class="settings-list-actions">
                    <button
                      type="button"
                      class="icon-btn sm"
                      aria-label={`编辑 ${entry.host}`}
                      title="编辑实例地址"
                      onclick={() => {
                        instanceMessage = null;
                        instanceDraft = { host: entry.host, url: entry.url, editing: entry.host };
                      }}
                    ><Icon name="pencil" size={13} /></button>
                    <button
                      type="button"
                      class="icon-btn sm danger"
                      aria-label={`删除 ${entry.host}`}
                      title="删除这个实例配置"
                      onclick={() => (instanceDeleting = entry.host)}
                    ><Icon name="trash" size={13} /></button>
                  </span>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section
        class="settings-section"
        data-settings-section="terminal"
        hidden={!isSectionShown("terminal")}
        aria-labelledby="settings-terminal-title"
        tabindex="-1"
        data-autofocus={section === "terminal" ? "" : undefined}
        bind:this={terminalSection}
      >
        {@render sectionHead("terminal", "底部终端的默认类型与字号。")}
        <div class="settings-group">
          <div class="settings-row">
            <span class="settings-label">
              默认终端<small>新建终端时使用；底部终端的「▾」菜单里仍可临时选择其他类型</small>
              {#if terminalSelected}
                <span class="settings-terminal-path" title={terminalSelected.path}>{terminalSelected.path}</span>
              {/if}
            </span>
            <select
              class="select settings-terminal-select"
              aria-label="默认终端"
              data-settings-terminal-profile
              value={terminalProfileMissing ? "" : (terminalPrefs.profile ?? "")}
              onchange={(event) => setTerminalProfile((event.currentTarget as HTMLSelectElement).value)}
            >
              <option value="">自动{terminalProfiles[0] ? `（${terminalProfiles[0].label}）` : ""}</option>
              {#each terminalProfiles as profile (profile.id)}
                <option value={profile.id}>{profile.label}</option>
              {/each}
            </select>
          </div>
          {#if terminalProfileMissing}
            <p class="settings-note" role="status">之前选择的终端在本机已不可用，新建终端会使用平台默认。</p>
          {/if}
          <div class="settings-row">
            <span class="settings-label">字号<small>终端里也可以用 Ctrl/⌘ 加 = 、- 、0 缩放与还原</small></span>
            <div class="settings-stepper" role="group" aria-label="终端字号">
              <button
                type="button"
                class="icon-btn sm"
                aria-label="减小终端字号"
                title={terminalPrefs.fontSize <= TERMINAL_FONT_MIN ? "已是最小字号" : "减小字号"}
                disabled={terminalPrefs.fontSize <= TERMINAL_FONT_MIN}
                onclick={() => stepTerminalFont(-1)}
              >
                <Icon name="minus" size={12} />
              </button>
              <output aria-live="polite">{terminalPrefs.fontSize} px</output>
              <button
                type="button"
                class="icon-btn sm"
                aria-label="增大终端字号"
                title={terminalPrefs.fontSize >= TERMINAL_FONT_MAX ? "已是最大字号" : "增大字号"}
                disabled={terminalPrefs.fontSize >= TERMINAL_FONT_MAX}
                onclick={() => stepTerminalFont(1)}
              >
                <Icon name="plus" size={12} />
              </button>
            </div>
          </div>
        </div>
      </section>

      <section
        class="settings-section"
        data-settings-section="remote"
        hidden={!isSectionShown("remote")}
        aria-labelledby="settings-remote-title"
      >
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
              title={disabled || !sshLoaded ? BUSY_REASON : "关闭后不建立新的 SSH 连接，主机与密码保留"}
              disabled={disabled || !sshLoaded}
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
            <button type="button" class="btn btn-secondary btn-sm" onclick={beginCreate}>
              <Icon name="plus" size={13} />添加主机
            </button>
          {/if}
        </div>

        {#if sshMessage}
          <p
            class={`settings-inline-note ${sshMessage.tone}`}
            role={sshMessage.tone === "error" ? "alert" : "status"}
            data-ssh-message={sshMessage.tone}
          >
            {sshMessage.text}
          </p>
        {/if}

        {#if ssh.targets.length === 0 && !sshDraft}
          <div class="settings-empty">
            <Icon name="cloud" size={16} />
            <span>主机簿还是空的。添加主机后可以逐台启停，并单独测试连接与远端组件。</span>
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
                      disabled={!ssh.enabled || !target.enabled || sshTestRunning}
                      title={!ssh.enabled ? "远程 SSH 已关闭" : !target.enabled ? "这台主机已停用" : sshTestRunning ? "正在测试另一台主机" : undefined}
                      onclick={() => void runSshTest(target)}
                    >
                      测试连接
                    </button>
                    <button type="button" class="btn btn-ghost btn-sm" onclick={() => beginEdit(target)}>
                      编辑
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      aria-pressed={target.enabled}
                      onclick={() => void toggleTarget(target)}
                    >
                      {target.enabled ? "停用" : "启用"}
                    </button>
                    <button type="button" class="btn btn-ghost btn-sm st-danger-text" onclick={() => void removeTarget(target)}>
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
                    {#if sshTest.status === "ok" && sshTest.probe && !sshTest.probe.agentCompatible}
                      <button
                        type="button"
                        class="btn btn-primary btn-sm"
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
                      <button type="button" class="btn btn-primary btn-sm" onclick={() => void confirmInstall()}>
                        确认安装
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost btn-sm"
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

        {#if sshDraft}
          <div class="settings-group settings-editor" data-ssh-editor>
            <div class="settings-row">
              <span class="settings-label">显示名<small>只用于界面；改名不改变连接身份</small></span>
              <input
                class="input"
                aria-label="显示名"
                value={sshDraft.displayName}
                oninput={(event) => editDraft({ displayName: (event.currentTarget as HTMLInputElement).value })}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">主机<small>主机地址或 SSH 配置中的别名</small></span>
              <input
                class="input"
                aria-label="主机"
                value={sshDraft.host}
                oninput={(event) => editDraft({ host: (event.currentTarget as HTMLInputElement).value })}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">端口</span>
              <input
                class="input st-short"
                aria-label="端口"
                inputmode="numeric"
                value={String(sshDraft.port)}
                oninput={(event) => {
                  const parsed = Number.parseInt((event.currentTarget as HTMLInputElement).value, 10);
                  editDraft({ port: Number.isFinite(parsed) ? parsed : 0 });
                }}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">用户名</span>
              <input
                class="input"
                aria-label="用户名"
                value={sshDraft.user}
                oninput={(event) => editDraft({ user: (event.currentTarget as HTMLInputElement).value })}
              />
            </div>
            <div class="settings-row">
              <span class="settings-label">
                认证方式<small>推荐密钥或 ssh-agent；密码仅保存在系统钥匙串</small>
              </span>
              <select
                class="select"
                aria-label="认证方式"
                value={sshDraft.authMethod}
                onchange={(event) => editDraft({ authMethod: (event.currentTarget as HTMLSelectElement).value })}
              >
                <option value="key">密钥</option>
                <option value="agent">ssh-agent</option>
                <option value="password">密码</option>
              </select>
            </div>
            {#if sshDraft.authMethod === "key"}
              <div class="settings-row">
                <span class="settings-label">私钥文件<small>{sshDraft.identityFile ?? "可选；留空时使用 ssh-agent 或默认身份文件"}</small></span>
                <div class="settings-actions">
                  <button type="button" class="btn btn-secondary btn-sm" onclick={() => void pickIdentityFile()}>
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
                  aria-label="SSH 密码"
                  value={sshDraftPassword}
                  oninput={(event) => (sshDraftPassword = (event.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <div class="settings-actions end">
                <button type="button" class="btn btn-ghost btn-sm" onclick={() => void deletePasswordForDraft()}>
                  删除已保存密码
                </button>
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  title={sshDraftPassword.length === 0 ? "先填写要保存的密码" : "保存到系统钥匙串"}
                  disabled={sshDraftPassword.length === 0}
                  onclick={() => void savePasswordForDraft()}
                >
                  保存密码
                </button>
              </div>
            {/if}
            <div class="settings-row">
              <span class="settings-label">SSH 配置文件<small>{sshDraft.sshConfig ?? "可选；指定后只用该文件解析有效配置"}</small></span>
              <div class="settings-actions">
                <button type="button" class="btn btn-secondary btn-sm" onclick={() => void pickSshConfig()}>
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
            <div class="settings-actions end">
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onclick={() => {
                  sshDraft = null;
                  sshDraftPassword = "";
                }}
              >
                取消
              </button>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                title={sshSaving ? BUSY_REASON : undefined}
                disabled={sshSaving}
                onclick={() => void saveDraft()}
              >
                保存主机
              </button>
            </div>
          </div>
        {/if}
      </section>

      <section
        class="settings-section"
        data-settings-section="runtime"
        hidden={!isSectionShown("runtime")}
        aria-labelledby="settings-runtime-title"
        tabindex="-1"
        data-autofocus={section === "runtime" ? "" : undefined}
        bind:this={runtimeSection}
      >
        <div class="settings-section-head">
          <span class="settings-section-icon" aria-hidden="true"><Icon name="code" size={15} /></span>
          <div class="settings-section-titles">
            <h2 id="settings-runtime-title">运行环境</h2>
            <p>本机 Git 的检测结果与安装说明。</p>
          </div>
          <span class={`chip ${gitStatus.tone}`}>{gitStatus.label}</span>
        </div>
        <div class="settings-group">
          <div class="settings-row top">
            <ul class="settings-diagnostics" aria-label="Git 诊断">
              <li>{gitLine}</li>
              {#if git?.belowBaseline}
                <li>{git.message}</li>
              {/if}
            </ul>
            <div class="settings-actions">
              <button type="button" class="btn btn-secondary btn-sm" title={disabled ? BUSY_REASON : undefined} disabled={disabled} onclick={onRedetect}>重新检测</button>
              <button type="button" class="btn btn-secondary btn-sm" title={disabled ? BUSY_REASON : undefined} disabled={disabled} onclick={onChooseGit}>选择 Git</button>
              {#if git?.overridden}
                <button type="button" class="btn btn-ghost btn-sm" title={disabled ? BUSY_REASON : undefined} disabled={disabled} onclick={onClearGit}>恢复自动检测</button>
              {/if}
            </div>
          </div>
          {#if gitNextStep}
            <p class="settings-note" data-git-next-step>{gitNextStep}</p>
          {/if}
          <details class="scope-details settings-details" open={needsHelp}>
            <summary><Icon name="chevron-right" size={13} />WebView2 与安装说明</summary>
            <div class="settings-note">
              {#each dependencyNote(platform).split("\n") as line (line)}
                <p>{line}</p>
              {/each}
            </div>
          </details>
        </div>
      </section>

      <section
        class="settings-section"
        data-settings-section="update"
        hidden={!isSectionShown("update")}
        aria-labelledby="settings-update-title"
        tabindex="-1"
        data-autofocus={section === "update" ? "" : undefined}
        bind:this={updateSection}
      >
        <div class="settings-section-head">
          <span class="settings-section-icon" aria-hidden="true"><Icon name="download" size={15} /></span>
          <div class="settings-section-titles">
            <h2 id="settings-update-title">应用更新</h2>
            <p>启动时自动检查，安装后重启生效。</p>
          </div>
          {#if updateChip}
            <span class={`chip ${updateChip.tone}`}>{updateChip.label}</span>
          {/if}
        </div>
        <div class="settings-group">
          {#if !updateNative}
            <p class="settings-note">更新功能仅在桌面应用中可用。</p>
          {:else}
            <div class="settings-row">
              <span class="settings-label">当前版本<small>应用安装包内的版本号，重启进入新版本后变化</small></span>
              <span class="update-version">{updateVersionText || "—"}</span>
            </div>
            <div class="settings-row top">
              <div class="settings-label">
                <p class="update-status" role={updateStage === "failed" ? "alert" : "status"}>{updateStatus}</p>
                {#if updateCheckedAt}
                  <p class="update-meta">上次检查：{updateCheckedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</p>
                {/if}
              </div>
              <div class="settings-actions">
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  title={updateBusy ? BUSY_REASON : undefined}
                  disabled={updateBusy}
                  onclick={runUpdateCheck}
                >
                  {updateStage === "checking" ? "正在检查…" : "检查更新"}
                </button>
                {#if updateStage === "available" && updateOffer && updateInstallSupported}
                  <button type="button" class="btn btn-primary btn-sm" onclick={runUpdateInstall}>下载并安装</button>
                {/if}
              </div>
            </div>
            {#if updateStage === "downloading"}
              <div class="update-progress-row">
                <div
                  class="update-progress"
                  role="progressbar"
                  aria-label="下载进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={updatePercent ?? undefined}
                >
                  <div style={updatePercent === null ? undefined : `width: ${updatePercent}%;`}></div>
                </div>
                <small>
                  {updateMb(updateProgress.downloaded)} MB{updateProgress.total ? ` / ${updateMb(updateProgress.total)} MB` : ""}{updatePercent !== null ? ` · ${updatePercent}%` : ""}
                </small>
              </div>
            {/if}
            {#if (updateStage === "available" || updateStage === "downloading") && updateOffer}
              {#if updateOffer.notes.trim()}
                <div class="update-notes-block">
                  <strong>{updateOffer.version} 更新说明</strong>
                  <pre class="update-notes">{updateOffer.notes}</pre>
                </div>
              {/if}
              {#if !updateInstallSupported}
                <p class="settings-note">当前安装方式不支持应用内安装（例如 Linux 的 deb 安装），请手动下载新版本。</p>
              {/if}
            {/if}
          {/if}
        </div>
      </section>

      {#if visibleSections.size === 0}
        <div class="settings-empty large">
          <Icon name="search" size={18} />
          <span>没有匹配「{search.trim()}」的设置。试试「主题」「GitLab」「终端」「SSH」。</span>
          <button type="button" class="btn btn-secondary btn-sm" data-settings-clear onclick={clearSearch}>清空搜索</button>
        </div>
      {/if}
    </div>
  </div>
</Modal>

<style>
  .st-nav-list {
    gap: var(--space-12);
  }
  .st-nav-group {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .st-nav-group-label {
    padding: var(--space-2) var(--space-8) var(--space-4);
    font-size: var(--text-eyebrow);
    font-weight: var(--weight-semibold);
    letter-spacing: var(--tracking-eyebrow);
    color: var(--fg-muted);
    user-select: none;
  }
  .st-search-clear {
    display: grid;
    place-items: center;
    width: var(--control-pill);
    height: var(--control-pill);
    border-radius: var(--radius-xs);
    color: var(--fg-muted);
    flex: none;
    transition: var(--transition-colors);
  }
  .st-search-clear:hover {
    background: var(--hover);
    color: var(--fg);
  }
  .st-search-clear:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }
  .st-search-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-8);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--accent-softer);
    box-shadow: inset 0 0 0 1px var(--accent-soft);
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }
  .st-search-banner strong {
    color: var(--fg);
    font-weight: var(--weight-semibold);
  }
  .st-config-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-8);
    width: 100%;
  }
  .st-config-head .settings-label > span {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
  }
  .st-config-head code {
    padding: var(--space-2) var(--space-6);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-weight: var(--weight-normal);
  }
  .st-config-meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-12);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .st-config-meta code {
    font-family: var(--mono);
    color: var(--fg);
  }
  .st-config-controls {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    width: 100%;
    flex-wrap: wrap;
  }
  .st-config-input {
    flex: 1 1 200px;
    min-width: 0;
  }
  .st-tool-presets,
  .st-tool-placeholders {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-4);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .st-tool-args {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    width: 100%;
  }
  .st-tool-args-label {
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .st-tool-textarea {
    width: 100%;
    min-height: 48px;
    font-family: var(--mono);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    resize: vertical;
  }
  .st-ph-btn {
    padding: 0 var(--space-6);
  }
  .st-ph-btn code {
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .st-tool-foot {
    padding: var(--space-12) 0;
  }
  .st-shortcuts-group {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    padding: var(--space-12) var(--space-16);
  }
  .st-shortcuts-group > * {
    padding-top: 0;
    padding-bottom: 0;
  }
  .st-shortcuts-group > * + * {
    box-shadow: none;
  }
  .st-shortcuts-toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
    padding-bottom: var(--space-8);
    box-shadow: inset 0 -1px 0 var(--border);
  }
  .st-shortcuts-search {
    flex: 1 1 200px;
    min-width: 0;
  }
  .st-shortcuts-count {
    font-size: var(--text-xs);
    color: var(--fg-muted);
    white-space: nowrap;
  }
  .st-shortcuts-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .st-shortcut-group {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }
  .st-shortcut-group-title {
    margin: 0;
    font-size: var(--text-eyebrow);
    font-weight: var(--weight-semibold);
    letter-spacing: var(--tracking-eyebrow);
    color: var(--fg-muted);
    padding: var(--space-2) var(--space-4);
  }
  .st-shortcut-items {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }
  .st-shortcut-row {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--border);
    transition: var(--transition-colors);
  }
  .st-shortcut-row.recording {
    box-shadow: inset 0 0 0 1px var(--accent), var(--focus-ring);
    background: var(--accent-softer);
  }
  .st-shortcut-row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-8);
  }
  .st-shortcut-info {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
    flex: 1 1 180px;
  }
  .st-shortcut-title {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    color: var(--fg);
  }
  .st-shortcut-custom-tag {
    display: inline-flex;
    align-items: center;
    padding: 0 var(--space-6);
    height: var(--control-pill-sm);
    border-radius: var(--radius-pill);
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
  }
  .st-shortcut-hint {
    font-size: var(--text-xs);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .st-shortcut-controls {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-4);
    flex: none;
  }
  .st-shortcut-keys {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    margin-right: var(--space-4);
  }
  .st-shortcut-unbound {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }
  .st-shortcut-recorder {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    height: var(--control-height-sm);
    padding: 0 var(--space-12);
    border-radius: var(--radius-sm);
    border: 1px solid var(--accent);
    background: var(--surface);
    color: var(--accent-text);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
  }
  .st-shortcut-recorder:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .st-shortcut-pulse {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
  }
  .st-shortcut-feedback,
  .st-shortcut-conflict {
    margin: 0;
  }
  .st-shortcut-conflict-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    min-width: 0;
    flex: 1 1 auto;
  }
  .st-shortcut-inline-keys {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    margin: 0 var(--space-2);
  }
  .st-shortcut-conflict-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
  }
  .st-shortcuts-footnote {
    margin: 0;
    padding: var(--space-4) var(--space-2) 0;
  }
  @media (max-width: 760px) {
    .st-nav-list {
      gap: var(--space-8);
    }
    .st-nav-group-label {
      display: none;
    }
    .st-nav-group + .st-nav-group {
      padding-top: var(--space-8);
      box-shadow: inset 0 1px 0 var(--border);
    }
  }
</style>
