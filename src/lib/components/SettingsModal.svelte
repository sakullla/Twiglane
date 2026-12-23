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
    AutolinkRule,
    DiffAlgorithm,
    ExternalToolsConfig,
    GitInfo,
    IdentityApplyResult,
    IdentityProfilesState,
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
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SelectMenu from "./SelectMenu.svelte";
  import AutolinkSettings from "./settings/AutolinkSettings.svelte";
  import ExternalToolsSettings from "./settings/ExternalToolsSettings.svelte";
  import GitConfigSettings from "./settings/GitConfigSettings.svelte";
  import IdentityProfiles from "./settings/IdentityProfiles.svelte";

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
    /** 标题栏是否显示后退 / 前进箭头导航按钮；默认关闭。 */
    titlebarNavigation?: boolean;
    onTitlebarNavigation?: (enabled: boolean) => void;
    /** R2：实验性新工作台架构开关（默认关闭）。 */
    experimentalWorkbench?: boolean;
    onExperimentalWorkbench?: (enabled: boolean) => void;
    /** R2：写入在途或存在阻塞时禁止切换实验性架构的原因说明。 */
    experimentalWorkbenchBlockedReason?: string | null;
    /** 提交历史单提交右键菜单模式；缺省折叠，与原生默认一致。 */
    historyMenuMode?: HistoryMenuMode;
    onHistoryMenuMode?: (mode: HistoryMenuMode) => void;
    /** R2：差异计算使用的 Diff 算法（myers / histogram / patience / minimal，默认 myers）。 */
    diffAlgorithm?: DiffAlgorithm;
    onDiffAlgorithm?: (algorithm: DiffAlgorithm) => void;
    /** R5：当前仓库已保存的提交说明自动链接规则。 */
    autolinkRules?: AutolinkRule[];
    /** R5：当前仓库远程地址列表，用于推导推荐自动链接预设。 */
    remoteUrls?: string[];
    /** R5：保存当前仓库自动链接规则的回调（不传时由 AutolinkSettings 直接调用 api.setRepoAutolinks）。 */
    onAutolinkRules?: (rules: AutolinkRule[]) => void | Promise<void>;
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
    section?: "appearance" | "shortcuts" | "repository" | "runtime" | "update" | "terminal" | "changeRequest" | "gitConfig" | "identity" | "externalTools" | null;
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
    /** 身份档案应用到当前仓库后回传（外壳据此刷新标题栏身份）。 */
    onIdentityApplied?: (result: IdentityApplyResult) => void;
    /** 身份档案或「不再提示」列表保存后回传。 */
    onIdentityProfiles?: (next: IdentityProfilesState) => void;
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
    titlebarNavigation = false,
    onTitlebarNavigation = () => {},
    experimentalWorkbench = false,
    onExperimentalWorkbench = () => {},
    experimentalWorkbenchBlockedReason = null,
    historyMenuMode = "nested",
    onHistoryMenuMode = () => {},
    diffAlgorithm = "myers",
    onDiffAlgorithm = () => {},
    autolinkRules = [],
    remoteUrls = [],
    onAutolinkRules,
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
    onIdentityApplied,
    onIdentityProfiles,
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
  const DIFF_ALGORITHM_OPTIONS: { value: DiffAlgorithm; label: string; detail: string }[] = [
    { value: "myers", label: "myers（默认）", detail: "Git 默认标准算法，速度与通用性均衡" },
    { value: "histogram", label: "histogram", detail: "优先对齐低频锚点行，减少大段代码移动时的错位" },
    { value: "patience", label: "patience", detail: "按唯一行对齐块结构，函数重排时更易读" },
    { value: "minimal", label: "minimal", detail: "尽量生成行数最少的最小差异，大文件可能略慢" },
  ];
  let diffAlgorithmDetail = $derived(
    DIFF_ALGORITHM_OPTIONS.find((item) => item.value === diffAlgorithm)?.detail ?? DIFF_ALGORITHM_OPTIONS[0].detail,
  );
  let workbenchBlockedReason = $derived(
    experimentalWorkbenchBlockedReason || (disabled ? "当前有写入操作正在进行，请等待完成后再切换工作台架构。" : null),
  );
  let autolinksDirty = $state(false);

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
  let identitySection = $state<HTMLElement | null>(null);
  let externalToolsSection = $state<HTMLElement | null>(null);
  let shortcutsSection = $state<HTMLElement | null>(null);

  /* ---- 分区导航：左侧三组目录 + 聚焦单分区视图；搜索时跨分区聚合展示 ---- */

  type SectionId =
    | "appearance"
    | "shortcuts"
    | "repository"
    | "git-config"
    | "identity"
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
    { id: "appearance", group: "general", label: "外观", icon: "sun", keywords: "外观 主题 浅色 深色 跟随系统 语法高亮 代码 差异 字号 字体 颜色 标题栏 导航 箭头 后退 前进 实验性 新工作台 架构 多仓 标签栏 统一侧栏 宽画布 总览 theme font navigation titlebar experimental workbench tabs sidebar" },
    { id: "shortcuts", group: "general", label: "快捷键", icon: "keyboard", keywords: "快捷键 键盘 热键 按键 绑定 录制 冲突 恢复默认 shortcut keybinding hotkey" },
    { id: "repository", group: "repo", label: "仓库", icon: "folder", keywords: "仓库 拉取 合并 变基 分叉 分支 分组 斜杠 文件视图 标签视图 左栏 pull rebase 同步 自动获取 后台 fetch 历史右键菜单模式 右键菜单 折叠 平铺 context menu nested flat diff 算法 差异算法 myers histogram patience minimal 自动链接 autolink issue ticket 编号 外链" },
    { id: "git-config", group: "repo", label: "Git 配置", icon: "sliders", keywords: "git config 配置 身份 作者 user.name user.email 签名 gpg ssh signingkey commit.template autocrlf pull.rebase push fetch prune rebase merge tag init.defaultBranch core.editor hooksPath 全部配置 local global system" },
    { id: "identity", group: "repo", label: "身份档案", icon: "user", keywords: "身份 档案 作者 邮箱 user.name user.email 签名 工作 个人 规则 远程主机 路径 identity profile" },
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
    if (entry === "shortcuts" || entry === "repository" || entry === "runtime" || entry === "update" || entry === "terminal") return entry;
    if (entry === "gitConfig") return "git-config";
    if (entry === "identity") return "identity";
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
    // 离开有未保存修改的分区前先问一句；选择继续编辑则留在原处（搜索态下各分区同时可见，不拦）。
    if (!isSearching && activeSection !== id && !(await confirmLeaveSection(activeSection))) return;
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
      // 改了主机名：先删旧条目并同步界面状态，再按新主机保存，避免保存失败时界面仍残留已删条目。
      if (draft.editing && draft.editing !== host.toLowerCase()) {
        instances = await api.deleteChangeRequestInstance(draft.editing, false);
        if (instanceDraft) instanceDraft = { ...instanceDraft, editing: null };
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
      section !== "identity" &&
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
                : section === "identity"
                  ? identitySection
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
      // 主机配置已经落盘：先同步到界面列表，再写钥匙串密码，避免密码写入失败时已保存的主机从列表消失。
      ssh = { ...ssh, targets: next };
      // 密码只在用户填了内容时写入钥匙串；留空表示不改动已保存的密码。
      if (draft.authMethod === "password" && sshDraftPassword.length > 0) {
        await api.setRemoteSshPassword(saved.id, sshDraftPassword);
        next = replaceTarget(next, { ...saved, hasPassword: true });
        ssh = { ...ssh, targets: next };
      }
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

  /* ---- Git 配置、身份档案与外部工具（R8–R11）：分区内容由独立组件渲染，这里只负责挂载与离开提示 ---- */

  let isRemoteRepo = $derived(Boolean(repoPath && isRemoteRepositoryKey(repoPath)));
  let gitConfigPanel = $state<{ confirmLeave: () => Promise<boolean>; hasUnsavedChanges: () => boolean } | null>(null);
  let gitConfigDirty = $state(0);
  let externalDirty = $state(false);
  /** 外部工具有未保存修改时离开分区或关闭设置的确认：resolve(true) 表示放弃修改继续离开。 */
  let externalLeave = $state<{ resolve: (leave: boolean) => void } | null>(null);
  /** 外部工具组件的重挂载键：放弃修改时按已保存配置重建草稿。 */
  let externalEpoch = $state(0);

  function confirmExternalLeave(): Promise<boolean> {
    if (!externalDirty) return Promise.resolve(true);
    externalLeave?.resolve(false);
    return new Promise((resolve) => {
      externalLeave = { resolve };
    });
  }

  function settleExternalLeave(leave: boolean): void {
    const prompt = externalLeave;
    externalLeave = null;
    if (leave) {
      externalDirty = false;
      externalEpoch += 1;
    }
    prompt?.resolve(leave);
  }

  /** 离开某个分区前的未保存提示；返回 false 表示留在原分区。 */
  async function confirmLeaveSection(id: SectionId): Promise<boolean> {
    if (id === "git-config" && gitConfigPanel?.hasUnsavedChanges()) return gitConfigPanel.confirmLeave();
    if (id === "external-tools" && externalDirty) return confirmExternalLeave();
    return true;
  }

  /**
   * 关闭设置：Git 配置或外部工具还有未保存修改时，先切到那个分区就地询问；
   * 选择继续编辑则不关闭（Esc、右上角关闭与外壳的关闭入口都走这里）。
   */
  let closing = false;
  async function requestClose(): Promise<void> {
    if (closing) return;
    closing = true;
    try {
      for (const id of ["git-config", "external-tools"] as const) {
        const dirty = id === "git-config" ? Boolean(gitConfigPanel?.hasUnsavedChanges()) : externalDirty;
        if (!dirty) continue;
        search = "";
        activeSection = id;
        await tick();
        if (!(await confirmLeaveSection(id))) return;
      }
      onClose();
    } finally {
      closing = false;
    }
  }

  /** 外壳把「默认终端」「认证方式」等原生下拉换成 SelectMenu 后的选项。 */
  let terminalProfileOptions = $derived([
    { value: "", label: `自动${terminalProfiles[0] ? `（${terminalProfiles[0].label}）` : ""}` },
    ...terminalProfiles.map((profile) => ({ value: profile.id, label: profile.label, detail: profile.path })),
  ]);
  const SSH_AUTH_OPTIONS = [
    { value: "key", label: "密钥" },
    { value: "agent", label: "ssh-agent" },
    { value: "password", label: "密码" },
  ];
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
  onClose={() => void requestClose()}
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
                  {:else if (item.id === "git-config" && gitConfigDirty > 0) || (item.id === "external-tools" && externalDirty) || (item.id === "repository" && autolinksDirty)}
                    <span class="st-nav-dot warn" aria-hidden="true" data-settings-nav-dirty></span>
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
        {@render sectionHead("appearance", "主题、代码显示与实验性工作台架构。")}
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
          <label class="settings-row switch">
            <span class="settings-label">显示标题栏导航箭头<small>在顶部标题栏显示后退与前进按钮；关闭后仍可使用快捷键、鼠标侧键或命令面板导航</small></span>
            <input
              type="checkbox"
              data-settings-titlebar-navigation
              checked={titlebarNavigation}
              onchange={(event) => onTitlebarNavigation((event.currentTarget as HTMLInputElement).checked)}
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

        <div class="settings-subhead">
          <div>
            <h3>实验性功能</h3>
            <p>默认保持经典单仓工作台架构；开启后即时切换并完整保留当前仓库、提交草稿、审阅进度与活跃终端，可随时无损切回。</p>
          </div>
          <span class={`chip ${experimentalWorkbench ? "branch" : "skip"}`} data-experimental-workbench-state>
            {experimentalWorkbench ? "已开启" : "默认关闭"}
          </span>
        </div>
        <div
          class="settings-group st-experimental-group"
          class:enabled={experimentalWorkbench}
          data-settings-experimental-workbench
        >
          <label class="settings-row switch">
            <span class="settings-label">
              实验性新工作台架构
              <small>启用多仓库标签栏、统一可折叠 Git 侧栏导航、提交历史宽画布图谱与工作台级多仓总览。</small>
            </span>
            <input
              type="checkbox"
              data-settings-experimental-workbench-toggle
              aria-label="实验性新工作台架构"
              checked={experimentalWorkbench}
              disabled={Boolean(workbenchBlockedReason)}
              title={workbenchBlockedReason ?? (experimentalWorkbench ? "关闭并切回经典单仓工作台架构" : "开启实验性新工作台架构")}
              onchange={(event) => {
                const input = event.currentTarget as HTMLInputElement;
                // 先回退到受控值，待宿主确认并持久化后由 prop 驱动更新。
                input.checked = experimentalWorkbench;
                onExperimentalWorkbench(!experimentalWorkbench);
              }}
            />
          </label>
          {#if workbenchBlockedReason}
            <p class="settings-inline-note st-experimental-blocked" role="status" data-experimental-workbench-blocked>
              <Icon name="alert" size={13} />
              <span>{workbenchBlockedReason}</span>
            </p>
          {/if}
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
          <div class="settings-row" data-settings-diff-algorithm>
            <span class="settings-label">Diff 算法<small>{diffAlgorithmDetail}</small></span>
            <SelectMenu
              label="Diff 算法"
              value={diffAlgorithm}
              options={DIFF_ALGORITHM_OPTIONS}
              width={340}
              onChange={(value) => onDiffAlgorithm(value as DiffAlgorithm)}
            />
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

        <div class="settings-subhead">
          <div>
            <h3>提交说明自动链接</h3>
            <p>为当前仓库配置 Issue / Ticket 编号自动链接规则，仅保存在本机应用状态中，不修改仓库配置。</p>
          </div>
        </div>
        <AutolinkSettings
          {repoPath}
          rules={autolinkRules}
          {remoteUrls}
          onSave={onAutolinkRules}
          {disabled}
          onDirtyChange={(dirty) => (autolinksDirty = dirty)}
        />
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
        {@render sectionHead("git-config", "按分组管理常用 Git 配置：显示生效值、作用域与来源文件，修改后统一保存。")}
        <GitConfigSettings
          bind:this={gitConfigPanel}
          {repoPath}
          {repoGeneration}
          {onRepoGeneration}
          {nextId}
          {disabled}
          onDirtyChange={(count) => (gitConfigDirty = count)}
        />
      </section>

      <section
        class="settings-section"
        data-settings-section="identity"
        hidden={!isSectionShown("identity")}
        aria-labelledby="settings-identity-title"
        tabindex="-1"
        data-autofocus={section === "identity" ? "" : undefined}
        bind:this={identitySection}
      >
        {@render sectionHead("identity", "保存常用的提交身份，按远程主机或路径匹配仓库；打开仓库时只提示，不会自动写入。")}
        <IdentityProfiles
          {repoPath}
          {repoGeneration}
          {onRepoGeneration}
          {nextId}
          {disabled}
          onApplied={onIdentityApplied}
          onChange={onIdentityProfiles}
        />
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
        {@render sectionHead("external-tools", "按类别管理本机外部编辑器、终端与对比 / 合并工具，可设全局默认与本仓库默认。")}
        {#key externalEpoch}
          <ExternalToolsSettings
            config={externalTools}
            onSaved={(config) => onExternalTools?.(config)}
            remote={isRemoteRepo}
            repoKey={repoPath}
            {disabled}
            onDirtyChange={(dirty) => (externalDirty = dirty)}
          />
        {/key}
        {#if externalLeave}
          <ConfirmDialog
            title="外部工具还有未保存的修改"
            titleId="settings-external-leave-title"
            icon="alert"
            tone="warning"
            message="离开后这些修改不会保存。"
            confirmLabel="放弃修改"
            cancelLabel="继续编辑"
            onConfirm={() => settleExternalLeave(true)}
            onCancel={() => settleExternalLeave(false)}
          />
        {/if}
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
            <SelectMenu
              class="settings-terminal-select"
              label="默认终端"
              width={320}
              value={terminalProfileMissing ? "" : (terminalPrefs.profile ?? "")}
              options={terminalProfileOptions}
              onChange={setTerminalProfile}
            />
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
  .st-experimental-group.enabled {
    box-shadow: inset 0 0 0 1px var(--accent-soft);
  }
  .st-experimental-blocked {
    background: var(--warning-soft);
    color: var(--warning-text);
    margin-bottom: var(--space-12);
  }
  .settings-details summary:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  .st-shortcuts-footnote {
    margin: 0;
    padding: var(--space-4) var(--space-2) 0;
  }
  @container modal-body (max-width: 760px) {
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
