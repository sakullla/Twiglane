// @vitest-environment node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

  it("尺度令牌按视觉系统取值：圆角 6/8/10/14 + 胶囊、字阶 11–20、三级阴影、120ms 快速时长", () => {
    const shared = theme(/(?:^|\n)\s*:root\s*\{([^}]*)\}/);
    expect(["--radius-sm", "--radius", "--radius-lg", "--radius-xl"].map((key) => shared.get(key))).toEqual(["6px", "8px", "10px", "14px"]);
    expect(shared.get("--radius-pill")).toBe("999px");
    expect(["--text-xs", "--text-sm", "--text-base", "--text-md", "--text-lg", "--text-xl"].map((key) => shared.get(key))).toEqual(["11px", "12px", "13px", "14px", "16px", "20px"]);
    expect(shared.get("--duration-fast")).toBe("120ms");
    for (const key of ["--space-4", "--space-8", "--space-12", "--space-16", "--space-24", "--space-32"]) {
      expect(Number.parseInt(shared.get(key) ?? "", 10) % 4, key).toBe(0);
    }
    for (const palette of [theme(/:root,\s*\[data-theme="light"\]\s*\{([^}]*)\}/), theme(/\[data-theme="dark"\]\s*\{([^}]*)\}/)]) {
      const shadows = [...palette.keys()].filter((key) => /^--shadow-(?:xs|sm|md|lg|xl)$/.test(key)).sort();
      expect(shadows).toEqual(["--shadow-lg", "--shadow-md", "--shadow-sm"]);
    }
  });

  it("样式层的圆角、字号与时长只引用令牌（百分比圆与相对 em 字号除外）", () => {
    for (const name of ["base.css", "components.css", "layout.css", "markdown.css", "review.css", "terminal.css"]) {
      const css = clean(read(name));
      expect(css.match(/border(?:-[a-z]+)*-radius:\s*[^;}]*\d+(?:\.\d+)?px[^;}]*/g) ?? [], `${name} 圆角`).toEqual([]);
      expect(css.match(/font-size:\s*\d+(?:\.\d+)?px/g) ?? [], `${name} 字号`).toEqual([]);
      expect(css.match(/\bfont:\s*[^;}]*\d+px/g) ?? [], `${name} font 简写`).toEqual([]);
      expect(css.match(/(?:transition|animation)[^;}]*?\b\d+(?:\.\d+)?m?s\b/g) ?? [], `${name} 时长`).toEqual([]);
    }
  });

  it("Inter 与 JetBrains Mono 可变字体随包加载，字体栈优先引用它们", () => {
    const main = readFileSync(path.join(root, "src/main.ts"), "utf8");
    expect(main).toMatch(/import "@fontsource-variable\/inter\/wght\.css";/);
    expect(main).toMatch(/import "@fontsource-variable\/jetbrains-mono\/wght\.css";/);
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@fontsource-variable/inter"]).toBeTruthy();
    expect(pkg.dependencies["@fontsource-variable/jetbrains-mono"]).toBeTruthy();
    const shared = theme(/(?:^|\n)\s*:root\s*\{([^}]*)\}/);
    expect(shared.get("--font")).toMatch(/^"Inter Variable"/);
    expect(shared.get("--mono")).toMatch(/^"JetBrains Mono Variable"/);
  });

  it("主题外的布局不写死颜色，保持切换主题的能力", () => {
    for (const name of ["base.css", "components.css", "layout.css", "review.css", "terminal.css"]) {
      const css = clean(read(name));
      const withoutUrls = css.replace(/url\((['"]?)[^)]*\1\)/g, "url()");
      expect(withoutUrls, name).not.toMatch(/#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?\b/);
      expect(withoutUrls, name).not.toMatch(/\b(?:rgba?|hsla?)\((?!\s*var\()/);
      expect(css, name).not.toMatch(/%23[0-9a-fA-F]{6}/);
    }
  });

  it("共享控件度量、微交互过渡与吸顶/聚焦光晕令牌在双主题与样式层保持同源", () => {
    const shared = theme(/(?:^|\n)\s*:root\s*\{([^}]*)\}/);
    const light = theme(/:root,\s*\[data-theme="light"\]\s*\{([^}]*)\}/);
    const dark = theme(/\[data-theme="dark"\]\s*\{([^}]*)\}/);
    for (const key of ["--transition-colors", "--transition-interactive", "--control-height", "--control-height-sm", "--control-height-xs", "--modal-pad"]) {
      expect(shared.get(key), key).toBeTruthy();
    }
    for (const key of ["--shadow-sticky", "--focus-ring"]) {
      expect(light.get(key), `light ${key}`).toBeTruthy();
      expect(dark.get(key), `dark ${key}`).toBeTruthy();
    }
    expect(rule(components, ".diff-toolbar.scrolled")).toMatch(/box-shadow:\s*var\(--shadow-sticky\)/);
  });

  it("真实主题叠层通过对比度检查", () => {
    const result = spawnSync(process.execPath, [path.join(root, "scripts/check-contrast.mjs")], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("键盘可聚焦的菜单、列表、代码与编辑器保留焦点环", () => {
    for (const selector of [".menu-item:focus-visible", ".file-list:focus-visible", ".diff-scroll:focus-visible", ".multi-stack-scroll:focus-visible", ".history-list:focus-visible", ".three-way-pane.result textarea:focus-visible"]) {
      expect(rule(components, selector), selector).toMatch(/outline:\s*[^;]*var\(--focus\)/);
    }
  });

  it("审查工作台的来源卡、来源菜单、意见线程与意见卡保留焦点环，审查样式也进对比度扫描", () => {
    const review = read("review.css");
    for (const selector of [".review-source-trigger:focus-visible", ".review-source-switch:focus-visible", ".inline-comment-thread:focus-visible", ".review-comment-card:focus-visible"]) {
      expect(rule(review, selector), selector).toMatch(/outline:\s*[^;]*var\(--focus\)/);
    }
    // color-mix 淡化位点的默认拒绝扫描覆盖 review.css，审查叠层（完成栏、来源菜单当前行等）逐项登记。
    const contrast = readFileSync(path.join(root, "scripts/check-contrast.mjs"), "utf8");
    expect(contrast).toMatch(/const STYLE_LAYERS = \[[^\]]*"review\.css"/);
    expect(contrast).toMatch(/const REVIEW_STACKS = \[/);
  });

  it("底部终端的标签页、关闭按钮与查找选项保留焦点环", () => {
    const terminal = read("terminal.css");
    for (const selector of [".terminal-tab:focus-visible", ".terminal-tab-close:focus-visible", ".terminal-find-option:focus-visible"]) {
      expect(rule(terminal, selector), selector).toMatch(/outline:\s*[^;]*var\(--focus\)/);
    }
  });

  it("禁用按钮采用柔和无框槽位，不再绘制抢眼的硬线框", () => {
    expect(rule(components, ".btn:disabled")).toMatch(/border-color:\s*transparent/);
    expect(rule(components, ".btn-secondary:disabled")).toMatch(/border-color:\s*transparent/);
  });

  it("减少动效不会隐藏控件或清除状态颜色", () => {
    const reduced = base.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(reduced).toMatch(/animation:\s*none !important/);
    expect(reduced).toMatch(/transition:\s*none !important/);
    expect(reduced).toMatch(/scroll-behavior:\s*auto !important/);
    expect(reduced).not.toMatch(/display\s*:|visibility\s*:|opacity\s*:|color\s*:/);
  });
});
