// @vitest-environment node
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const styles = path.join(root, "src/styles");
const read = (name: string) => readFileSync(path.join(styles, name), "utf8").replace(/\r\n/g, "\n");
const clean = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = read("tokens.css");
const base = read("base.css");
const components = read("components.css");

function theme(pattern: RegExp): Map<string, string> {
  const body = clean(tokens).match(pattern)?.[1];
  if (!body) throw new Error("缺少主题令牌");
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]*);/g)].map((match) => [match[1], match[2].trim()]));
}

function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = clean(css).match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1];
  if (!body) throw new Error(`缺少样式规则：${selector}`);
  return body;
}

describe("主题与无障碍契约", () => {
  it("两套主题覆盖同一组非空令牌", () => {
    const light = theme(/:root,\s*\[data-theme="light"\]\s*\{([^}]*)\}/);
    const dark = theme(/\[data-theme="dark"\]\s*\{([^}]*)\}/);
    expect(light.size).toBeGreaterThan(0);
    expect([...light.keys()].sort()).toEqual([...dark.keys()].sort());
    for (const palette of [light, dark]) {
      expect([...palette].filter(([, value]) => !value)).toEqual([]);
    }
  });

  it("样式层引用的刻度令牌都已定义", () => {
    const defined = theme(/(?:^|\n)\s*:root\s*\{([^}]*)\}/);
    const missing = new Set<string>();
    for (const name of readdirSync(styles).filter((file) => file.endsWith(".css"))) {
      for (const match of clean(read(name)).matchAll(/var\((--(?:space|icon|control-h)-[\w-]+)/g)) {
        if (!defined.has(match[1])) missing.add(`${name}: ${match[1]}`);
      }
    }
    expect([...missing]).toEqual([]);
  });

  it("真实主题叠层通过对比度检查", () => {
    const result = spawnSync(process.execPath, [path.join(root, "scripts/check-contrast.mjs")], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("菜单、列表、编辑器、审查与终端的键盘控件保留焦点环", () => {
    for (const [sheet, selectors] of [
      [components, [".menu-item:focus-visible", ".file-list:focus-visible", ".diff-scroll:focus-visible", ".multi-stack-scroll:focus-visible", ".history-list:focus-visible", ".three-way-pane.result textarea:focus-visible"]],
      [read("review.css"), [".review-source-trigger:focus-visible", ".review-source-switch:focus-visible", ".inline-comment-thread:focus-visible", ".review-comment-card:focus-visible"]],
      [read("terminal.css"), [".terminal-tab:focus-visible", ".terminal-tab-close:focus-visible", ".terminal-find-option:focus-visible"]],
    ] as const) {
      for (const selector of selectors) {
        expect(rule(sheet, selector), selector).toMatch(/outline:\s*[^;]*var\(--focus\)/);
      }
    }
  });

  it("HEAD 与当前分支除颜色外还带有描边", () => {
    for (const selector of [".ref-pill.head", ".ref-pill.branch.current"]) {
      expect(rule(components, selector)).toMatch(/box-shadow:\s*inset/);
    }
  });

  it("减少动效不会隐藏控件或清除状态颜色", () => {
    const reduced = base.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(reduced).toMatch(/animation:\s*none !important/);
    expect(reduced).toMatch(/transition:\s*none !important/);
    expect(reduced).toMatch(/scroll-behavior:\s*auto !important/);
    const layout = read("layout.css").match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(layout).toMatch(/\.action-card:hover:not\(:disabled\)\s*\{[^}]*transform:\s*none/);
    expect(reduced).not.toMatch(/display\s*:|visibility\s*:|opacity\s*:|color\s*:/);
  });
});
