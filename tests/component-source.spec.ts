// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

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
