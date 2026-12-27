import type { IconName } from "./icons";

export type SettingsEntry = "appearance" | "workbench" | "shortcuts" | "repository" | "runtime" | "update" | "terminal" | "changeRequest" | "gitConfig" | "identity" | "externalTools";

export type SectionId =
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

export const NAV_GROUPS: readonly { id: NavGroupId; label: string }[] = [
  { id: "general", label: "通用" },
  { id: "repo", label: "仓库与 Git" },
  { id: "environment", label: "集成与环境" },
];

export const SECTIONS: readonly { id: SectionId; group: NavGroupId; label: string; icon: SettingsIconName; keywords: string }[] = [
  { id: "appearance", group: "general", label: "外观", icon: "sun", keywords: "外观 主题 浅色 深色 跟随系统 语法高亮 代码 差异 字号 字体 颜色 标题栏 导航 箭头 后退 前进 多仓工作台 实验性工作台 新工作台 架构 布局 多仓库 经典 单仓 标签栏 统一侧栏 宽画布 总览 theme font navigation titlebar experimental workbench tabs sidebar" },
  { id: "shortcuts", group: "general", label: "快捷键", icon: "keyboard", keywords: "快捷键 键盘 热键 按键 绑定 录制 冲突 恢复默认 shortcut keybinding hotkey" },
  { id: "repository", group: "repo", label: "仓库", icon: "folder", keywords: "仓库 拉取 合并 变基 分叉 分支 分组 斜杠 文件视图 标签视图 左栏 pull rebase 同步 后台自动获取 fetch 历史右键菜单模式 右键菜单 折叠 平铺 context menu nested flat diff 算法 差异算法 myers histogram patience minimal 自动链接 autolink issue ticket 编号 外链" },
  { id: "git-config", group: "repo", label: "Git 配置", icon: "sliders", keywords: "git config 配置 身份 作者 user.name user.email 签名 gpg ssh signingkey commit.template autocrlf pull.rebase push fetch prune rebase merge tag init.defaultBranch core.editor hooksPath 全部配置 local global system" },
  { id: "identity", group: "repo", label: "身份档案", icon: "user", keywords: "身份 档案 作者 邮箱 user.name user.email 签名 工作 个人 规则 远程主机 路径 identity profile" },
  { id: "external-tools", group: "repo", label: "外部工具", icon: "external-link", keywords: "外部工具 编辑器 终端 diff merge vscode cursor zed sublime winmerge meld 参数模板 探测 本地" },
  { id: "change-request", group: "environment", label: "合并请求", icon: "merge", keywords: "合并请求 MR PR 创建 GitLab GitHub Gitea 自建 实例 地址 令牌 token 钥匙串" },
  { id: "terminal", group: "environment", label: "终端", icon: "terminal", keywords: "终端 默认终端 shell 字号 字体 terminal" },
  { id: "remote", group: "environment", label: "远程 SSH", icon: "cloud", keywords: "远程 SSH 主机 密钥 密码 ssh-agent 远端组件 连接" },
  { id: "runtime", group: "environment", label: "运行环境", icon: "code", keywords: "运行环境 Git 版本 检测 路径 WebView2 安装 诊断" },
  { id: "update", group: "environment", label: "应用更新", icon: "download", keywords: "应用更新 版本 检查更新 下载 安装 update" },
];

export function sectionIdOf(entry: SettingsEntry | null | undefined): SectionId {
  switch (entry) {
    case "gitConfig": return "git-config";
    case "externalTools": return "external-tools";
    case "changeRequest": return "change-request";
    case "workbench": return "appearance";
    default: return entry ?? "appearance";
  }
}

// 只查静态分区与设置名称，绝不索引用户填写的地址、配置值或凭据。
const targets = {
  theme: "主题 浅色 深色 跟随系统 颜色 theme",
  syntax: "语法高亮 代码语言",
  navigation: "标题栏 导航 箭头 后退 前进 navigation titlebar",
  font: "代码 差异 字号 字体 font",
  workbench: "多仓工作台 实验性新工作台 实验性工作台 架构 布局 多仓库 经典 单仓 标签栏 统一侧栏 宽画布 总览 experimental workbench tabs sidebar",
  pull: "分叉 拉取 合并 变基 rebase pull",
  branches: "斜杠 分组 分支",
  files: "文件视图",
  tags: "标签视图",
  history: "历史右键菜单模式 折叠 平铺 context menu nested flat",
  diff: "diff 差异算法 myers histogram patience minimal",
  fetch: "同步 后台自动获取 fetch",
  links: "自动链接 autolink issue ticket 编号 外链",
  profile: "默认终端 shell",
  terminalFont: "字号 字体",
};

export function matchSettings(query: string) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sections = new Set(SECTIONS.filter((item) => {
    const text = `${item.label} ${item.keywords}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  }).map((item) => item.id));
  const rows = new Set(Object.entries(targets)
    .filter(([, labels]) => terms.some((term) => labels.includes(term)))
    .map(([id]) => id));
  return { sections, rows };
}
