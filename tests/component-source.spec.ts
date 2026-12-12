// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findGlossaryViolations, stripSourceComments } from "../src/lib/glossary";

const root = path.resolve(__dirname, "..");
const componentsDir = path.join(root, "src/lib/components");
/** 组件目录含子目录（如 review/）：同样的源码约束适用于所有组件。 */
const sources = [
  ...readdirSync(componentsDir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".svelte"))
    .map((name) => path.join(componentsDir, name)),
  path.join(root, "src/App.svelte"),
].map((file) => ({ name: path.relative(componentsDir, file), text: readFileSync(file, "utf8") }));

it("审查工作台子目录的组件也在约束范围内", () => {
  expect(sources.map((source) => source.name)).toEqual(expect.arrayContaining([path.join("review", "ReviewWorkbench.svelte"), path.join("review", "ReviewCompletionBar.svelte")]));
});

/** 从 start 起找到标签结束的 >：跳过 {} 表达式和引号里的 >。 */
function tagEnd(text: string, start: number): number {
  let depth = 0;
  let quote = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quote) quote = char !== '"';
    else if (depth > 0) depth += char === "{" ? 1 : char === "}" ? -1 : 0;
    else if (char === "{") depth += 1;
    else if (char === '"') quote = true;
    else if (char === ">") return index;
  }
  throw new Error("标签未闭合");
}

describe("组件源码约束", () => {
  it("每个可禁用的控件都写明不可用的原因（R12）", () => {
    const missing: string[] = [];
    for (const { name, text } of sources) {
      for (const match of text.matchAll(/<(button|input|select|textarea)\b/g)) {
        const tag = text.slice(match.index, tagEnd(text, match.index) + 1);
        if (!/(?<![-\w])disabled=|\{disabled\}/.test(tag) || /(?<![-\w])title=/.test(tag)) continue;
        missing.push(`${name}:${text.slice(0, match.index).split("\n").length}`);
      }
    }
    expect(missing).toEqual([]);
  });

  /**
   * Svelte 销毁 {#if}/{#each} 分支时从分支首节点沿 nextSibling 走到末节点，
   * 首尾节点被 portal 搬走后遍历中断，分支里其余节点残留在页面上。
   */
  it("use:portal 不用在控制块分支的首尾节点上", () => {
    const opensBranch = /^\s*\{(#if|:else|#each|#key)\b/;
    const closesBranch = /^\s*\{(:else|\/if|\/each|\/key)\b/;
    const offenders: string[] = [];
    for (const { name, text } of sources) {
      const lines = text
        .replace(/<!--[\s\S]*?-->/g, "")
        .split("\n")
        .filter((line) => line.trim() !== "");
      lines.forEach((line, index) => {
        if (!line.includes("use:portal")) return;
        if (opensBranch.test(lines[index - 1] ?? "")) offenders.push(`${name} 分支首节点：${line.trim()}`);
        const indent = line.match(/^\s*/)![0];
        const closeAt = lines.findIndex((next, at) => at > index && next.startsWith(`${indent}</`));
        if (closesBranch.test(lines[closeAt + 1] ?? "")) offenders.push(`${name} 分支尾节点：${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe("文件头部布局约束", () => {
  const css = readFileSync(path.join(root, "src/styles/components.css"), "utf8");

  it("窄窗格规则按头部自身宽度查询：文件视图没有 .diff 祖先容器", () => {
    expect(css).toMatch(/\.diff-toolbar\.file-head \{[^}]*container-type: inline-size;[^}]*container-name: file-head;/);
    const query = css.match(/@container file-head \(max-width: 560px\) \{([\s\S]*?)\n\}/);
    expect(query?.[1]).toContain(".crumb { display: none; }");
    expect(query?.[1]).toContain(".file-actions .file-diff-btn > span { display: none; }");
    expect(css).not.toContain("@container diff (max-width: 560px) {\n  .crumb");
  });

  it("按钮版文件名的宽度上限补回左右 -3px 外边距，短文件名不会被误截断", () => {
    expect(css).toMatch(/\.crumb-btn \{[^}]*margin: 0 -3px;/);
    expect(css).toContain(".crumb-name.crumb-btn { max-width: calc(100% + 6px); }");
  });

  it("差异工具条层级高于改动概览条与吸顶块，展开弹层时提升至菜单层不被滚动区遮挡", () => {
    expect(css).toMatch(/\.diff-toolbar \{[^}]*position:\s*relative;[^}]*z-index:\s*var\(--z-resizer\);/);
    expect(css).not.toMatch(/\.diff-toolbar\.scrolled \{[^}]*z-index:\s*var\(--z-sticky\)/);
    expect(css).toMatch(/\.diff-toolbar:has\(\.popover,\s*\.menu,\s*\.file-nav-recent\) \{[^}]*z-index:\s*var\(--z-menu\);/);
  });
});

/* ==========================================================================
   R18 / R20 一致性门禁（T12）
   --------------------------------------------------------------------------
   下面三张「只减不增」基线表登记的是**其他任务负责的文件**里尚未清理的存量：
   各任务修改自己的文件时应顺手清零，并把对应行从表里删掉（计数只许下降，
   降到 0 后测试会提示删除该行）。不在表里的文件一律按 0 处理——新文件、
   T12 负责的文件以及无人认领的组件不得出现这些写法。
   ========================================================================== */

/** 硬编码快捷键文案：直接把 MODIFIER_LABEL / ALT_LABEL 拼进提示（应改用 Kbd 或 shortcut-bindings 的格式化函数）。 */
const MODIFIER_CONCAT_BASELINE: Record<string, number> = {
  // T10（外部工具前端 / 冲突与合并紧凑改造）负责清零
};

/** 术语变体（见 src/lib/glossary.ts）。 */
const GLOSSARY_BASELINE: Record<string, number> = {
  // T10（外部工具前端）负责清零
  // T13（应用集成）负责清零；Welcome 的「清空搜索」由 T13 的 tests/sidebar.spec.ts 断言按钮名，随该测试一并改
  "SettingsModal.svelte": 5,
  "TitleBar.svelte": 1,
  "Welcome.svelte": 1,
};

/** aria-disabled 控件缺少可被读到的不可用原因（title / use:tooltip / aria-describedby）。 */
const ARIA_DISABLED_REASON_BASELINE: Record<string, number> = {};

/** 全部源码（组件、App 与 src/lib 下的 .ts），去掉注释与 import 语句后检查。 */
const allSources = [
  ...readdirSync(path.join(root, "src"), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.(svelte|ts)$/.test(name) && !name.endsWith(".d.ts"))
    .map((name) => path.join(root, "src", name)),
].map((file) => ({ name: path.basename(file), rel: path.relative(root, file).split(path.sep).join("/"), text: readFileSync(file, "utf8").replace(/\r\n/g, "\n") }));

function codeOf(text: string): string {
  return stripSourceComments(text).replace(/^\s*import\b[^;]*;/gm, "");
}

function overBaseline(counts: Map<string, number>, baseline: Record<string, number>): string[] {
  const problems: string[] = [];
  for (const [file, count] of counts) {
    const allowed = baseline[path.basename(file)] ?? 0;
    if (count > allowed) problems.push(`${file}: ${count}（基线 ${allowed}）`);
  }
  for (const [name, allowed] of Object.entries(baseline)) {
    const actual = [...counts].filter(([file]) => path.basename(file) === name).reduce((sum, [, count]) => sum + count, 0);
    if (allowed > 0 && actual === 0) problems.push(`${name} 已清零：请把它从基线表删掉`);
  }
  return problems;
}

describe("R18 / R20 一致性门禁", () => {
  it("快捷键提示不手拼 MODIFIER_LABEL / ALT_LABEL：可见提示用 Kbd，提示文字用 effectiveShortcutLabel / formatShortcutLabel", () => {
    const pattern = /\$\{\s*(?:MODIFIER_LABEL|ALT_LABEL)\s*\}|\{\s*(?:MODIFIER_LABEL|ALT_LABEL)\s*\}|(?:MODIFIER_LABEL|ALT_LABEL)\s*\+(?!=)|\+\s*(?:MODIFIER_LABEL|ALT_LABEL)\b/g;
    const counts = new Map<string, number>();
    for (const { rel, text } of allSources) {
      // brand.ts 定义它们，shortcut-bindings 负责格式化，Kbd 用它作默认平台：这三处是唯一的合法使用者。
      if (/src\/lib\/(brand\.ts|shortcut-bindings\.svelte\.ts|components\/Kbd\.svelte)$/.test(rel)) continue;
      const found = [...codeOf(text).matchAll(pattern)].length;
      if (found > 0) counts.set(rel, found);
    }
    expect(overBaseline(counts, MODIFIER_CONCAT_BASELINE)).toEqual([]);
  });

  it("T12 范围内已改用统一写法的组件不再出现手写修饰键提示", () => {
    for (const name of ["CommitDraft.svelte", "FileNav.svelte", "FileSearch.svelte", "Welcome.svelte", "MultiFileDiff.svelte", "BlamePane.svelte", "RepositoryTextEditor.svelte", "InteractiveRebaseModal.svelte", "TerminalPanel.svelte"]) {
      const text = codeOf(readFileSync(path.join(componentsDir, name), "utf8"));
      expect(text, name).not.toMatch(/\$\{\s*(?:MODIFIER_LABEL|ALT_LABEL|MOD)\s*\}/);
      expect(text, name).not.toMatch(/[（(](?:Ctrl|Alt|⌘|⌥)[+ ][^）)]*[）)]/);
    }
    expect(codeOf(readFileSync(path.join(root, "src/lib/app-context-menu.ts"), "utf8"))).not.toMatch(/MODIFIER_LABEL/);
  });

  it("aria-disabled 控件必须附带可读到的不可用原因（title、use:tooltip 或 aria-describedby）", () => {
    const counts = new Map<string, number>();
    for (const { name, text } of sources) {
      let missing = 0;
      for (const match of text.matchAll(/<([a-zA-Z][\w.:-]*)\b/g)) {
        const tag = text.slice(match.index, tagEnd(text, match.index) + 1);
        if (!/(?<![-\w])aria-disabled=/.test(tag)) continue;
        if (/(?<![-\w])title=|use:tooltip|aria-describedby=/.test(tag)) continue;
        missing += 1;
      }
      if (missing > 0) counts.set(name, missing);
    }
    expect(overBaseline(counts, ARIA_DISABLED_REASON_BASELINE)).toEqual([]);
  });

  it("高频区域的不可用按钮不用原生 disabled：保持可聚焦、aria-disabled + 提示浮层说明原因（ADR-U4）", () => {
    /** 文件 → 用来定位按钮标签的片段（class 或 aria-label）；null 表示整个文件的 <button> 都适用。 */
    const targets: Array<[string, RegExp | null]> = [
      ["CommitDraft.svelte", /composer-commit"|composer-push"/],
      ["FileNav.svelte", null],
      ["MultiFileDiff.svelte", /aria-label="(?:上一处改动|下一处改动)"/],
    ];
    for (const [file, marker] of targets) {
      const text = stripSourceComments(readFileSync(path.join(componentsDir, file), "utf8"));
      let checked = 0;
      for (const match of text.matchAll(/<button\b/g)) {
        const tag = text.slice(match.index, tagEnd(text, match.index) + 1);
        if (marker && !marker.test(tag)) continue;
        checked += 1;
        expect(tag, `${file}: ${tag.slice(0, 80)}`).not.toMatch(/(?<![-\w])disabled[=}\s]/);
        if (/aria-disabled=/.test(tag)) expect(tag, file).toMatch(/use:tooltip/);
      }
      expect(checked, file).toBeGreaterThan(0);
    }
  });

  it("用户可见文案按术语表统一（命令面板搜索别名 commands.ts 与术语表自身除外）", () => {
    const counts = new Map<string, number>();
    for (const { rel, text } of allSources) {
      if (/src\/lib\/(glossary|commands)\.ts$/.test(rel)) continue;
      const found = findGlossaryViolations(stripSourceComments(text)).length;
      if (found > 0) counts.set(rel, found);
    }
    expect(overBaseline(counts, GLOSSARY_BASELINE)).toEqual([]);
  });

  it("Svelte 离场 / 位移过渡在减少动效下关闭：过渡参数必须经 motionDuration 或 prefersReducedMotion", () => {
    const offenders: string[] = [];
    for (const { name, text } of sources) {
      for (const match of text.matchAll(/\s(?:transition|in|out|animate):[\w.]+(?:\|[\w|]+)?(=\{\{[\s\S]*?\}\})?/g)) {
        if (!/motionDuration\(|prefersReducedMotion/.test(match[1] ?? "")) offenders.push(`${name}: ${match[0].trim().slice(0, 60)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("破坏性确认统一走 ConfirmDialog：T12 范围内不再有行内 alertdialog，最近打开不再自建 role=menu", () => {
    for (const name of ["RepoDialogs.svelte", "CommitDraft.svelte"]) {
      expect(readFileSync(path.join(componentsDir, name), "utf8"), name).not.toMatch(/role="alertdialog"/);
      expect(readFileSync(path.join(componentsDir, name), "utf8"), name).toMatch(/<ConfirmDialog\b/);
    }
    const fileNav = readFileSync(path.join(componentsDir, "FileNav.svelte"), "utf8");
    expect(fileNav).not.toMatch(/role="menu"/);
    expect(fileNav).toMatch(/<ContextMenu\b/);
  });

  it("T12 范围内的下拉不用原生 select，改用 SelectMenu", () => {
    for (const name of ["CommitDraft.svelte", "InteractiveRebaseModal.svelte"]) {
      const text = readFileSync(path.join(componentsDir, name), "utf8");
      expect(text, name).not.toMatch(/<select\b/);
      expect(text, name).toMatch(/<SelectMenu\b/);
    }
  });

  it("窗格分隔条是可聚焦的 separator；BlamePane 不再借 --info 颜色令牌传宽度", () => {
    const resizer = readFileSync(path.join(componentsDir, "PaneResizer.svelte"), "utf8");
    expect(resizer).toMatch(/role="separator"/);
    expect(resizer).toMatch(/tabindex="0"/);
    expect(resizer).toMatch(/aria-orientation="vertical"/);
    expect(readFileSync(path.join(componentsDir, "BlamePane.svelte"), "utf8")).not.toMatch(/--info:/);
  });
});
