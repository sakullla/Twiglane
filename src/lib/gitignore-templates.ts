/**
 * 常见语言、工具与系统的忽略规则模板（R10）。
 *
 * 插入时以带注释头的块追加到末尾，并跳过当前内容里已有的规则行，重复插入不会让文件越来越长。
 * 模板只收录通用条目；可能被部分项目提交的目录（如 dist/、build/ 这类常见输出目录）会在模板说明里点明，
 * 常被有意提交的内容（Go 的 vendor/、Windows 快捷方式 *.lnk）不收录。项目特有规则由用户自行补充。
 */
export interface GitignoreTemplate {
  id: string;
  label: string;
  /** 一句话说明，显示在模板菜单的第二行。 */
  detail: string;
  lines: readonly string[];
}

export const GITIGNORE_TEMPLATES: readonly GitignoreTemplate[] = Object.freeze([
  {
    id: "node",
    label: "Node",
    detail: "node_modules、包管理器日志与 dist/、build/ 输出目录（若项目提交这两个目录请删去）",
    lines: ["node_modules/", "dist/", "build/", "coverage/", ".npm/", "npm-debug.log*", "yarn-debug.log*", "yarn-error.log*", "pnpm-debug.log*", ".env.local", ".env.*.local"],
  },
  {
    id: "rust",
    label: "Rust",
    detail: "Cargo 构建目录与备份文件",
    lines: ["target/", "**/*.rs.bk", "*.pdb"],
  },
  {
    id: "python",
    label: "Python",
    detail: "字节码缓存、虚拟环境、测试缓存与 dist/、build/ 打包目录（若项目提交这两个目录请删去）",
    lines: ["__pycache__/", "*.py[cod]", "*.egg-info/", ".venv/", "venv/", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/", ".tox/", "dist/", "build/"],
  },
  {
    id: "java",
    label: "Java / Gradle / Maven",
    detail: "class 文件、Gradle 与 Maven 输出",
    lines: ["*.class", "*.jar", "*.war", "*.log", ".gradle/", "build/", "target/", "out/", "!gradle/wrapper/gradle-wrapper.jar"],
  },
  {
    id: "go",
    label: "Go",
    detail: "编译产物、测试二进制与覆盖率",
    lines: ["*.exe", "*.exe~", "*.dll", "*.so", "*.dylib", "*.test", "*.out", "go.work.sum"],
  },
  {
    id: "dotnet",
    label: ".NET",
    detail: "bin、obj 与 Visual Studio 用户文件",
    lines: ["bin/", "obj/", "*.user", "*.suo", "*.userprefs", ".vs/", "[Dd]ebug/", "[Rr]elease/", "TestResults/"],
  },
  {
    id: "cpp",
    label: "C / C++",
    detail: "目标文件、库与 CMake 构建目录",
    lines: ["*.o", "*.obj", "*.a", "*.lib", "*.so", "*.dylib", "*.dll", "*.exe", "build/", "cmake-build-*/", "CMakeCache.txt", "CMakeFiles/"],
  },
  {
    id: "macos",
    label: "macOS",
    detail: "Finder 元数据与资源分叉文件",
    lines: [".DS_Store", ".AppleDouble", ".LSOverride", "._*", ".Spotlight-V100", ".Trashes"],
  },
  {
    id: "windows",
    label: "Windows",
    detail: "缩略图缓存与桌面配置文件",
    lines: ["Thumbs.db", "Thumbs.db:encryptable", "ehthumbs.db", "Desktop.ini", "$RECYCLE.BIN/"],
  },
  {
    id: "linux",
    label: "Linux",
    detail: "编辑器备份与文件管理器临时文件",
    lines: ["*~", ".fuse_hidden*", ".directory", ".Trash-*", ".nfs*"],
  },
  {
    id: "jetbrains",
    label: "JetBrains",
    detail: "IDEA、WebStorm 等 IDE 的工程目录",
    lines: [".idea/", "*.iml", "*.ipr", "*.iws", "out/"],
  },
  {
    id: "vscode",
    label: "VS Code",
    detail: "工作区目录，保留可共享的推荐配置",
    lines: [".vscode/*", "!.vscode/settings.json", "!.vscode/tasks.json", "!.vscode/launch.json", "!.vscode/extensions.json", "*.code-workspace", ".history/"],
  },
]);

export function gitignoreTemplate(id: string): GitignoreTemplate | null {
  return GITIGNORE_TEMPLATES.find((template) => template.id === id) ?? null;
}

export interface TemplateInsertResult {
  content: string;
  /** 实际追加的规则行。 */
  added: string[];
  /** 当前内容已有而跳过的规则行。 */
  skipped: string[];
}

/** 规则行的比较键：去掉首尾空白；空行与注释行不参与去重。 */
function ruleKey(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  return trimmed;
}

/** 模板块的注释头。 */
export function templateHeader(template: GitignoreTemplate): string {
  return `# ${template.label}`;
}

/**
 * 把模板追加到忽略规则末尾：跳过已存在的规则行（含同一模板内的重复），
 * 全部已存在时内容原样返回；否则与原内容之间空一行，块前写注释头。
 */
export function insertTemplate(content: string, template: GitignoreTemplate): TemplateInsertResult {
  const existing = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const key = ruleKey(line);
    if (key) existing.add(key);
  }
  const added: string[] = [];
  const skipped: string[] = [];
  for (const line of template.lines) {
    const key = ruleKey(line);
    if (!key) continue;
    if (existing.has(key)) {
      skipped.push(key);
      continue;
    }
    existing.add(key);
    added.push(key);
  }
  if (added.length === 0) return { content, added, skipped };
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const body = content.replace(/(?:\r?\n)+$/, "");
  const block = [templateHeader(template), ...added].join(newline);
  const next = body ? `${body}${newline}${newline}${block}${newline}` : `${block}${newline}`;
  return { content: next, added, skipped };
}
