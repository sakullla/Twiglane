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

/* ==========================================================================
   R20 令牌收敛与尺寸字面值棘轮（T12）
   ========================================================================== */
const STYLE_LAYERS = ["base.css", "components.css", "layout.css", "markdown.css", "review.css", "terminal.css"];

/**
 * 样式层尺寸字面值基线：height / width（含 min- / max-）、gap、padding*、margin* 里 >1px 的像素字面值个数。
 * 本次已把落在刻度上的取值（--space-*、--control-h-*、--icon-*）全部换成令牌，剩下的是刻度外取值与
 * 被既有测试按像素断言的少数位置。数字只许下降：改样式时把字面值换成令牌后，同步调低这里的基线；
 * 新增样式文件不在表里，按 0 处理（新文件禁止新增尺寸字面值）。
 */
const SIZE_LITERAL_BASELINE: Record<string, number> = {
  "base.css": 3,
  "components.css": 410,
  "layout.css": 55,
  "markdown.css": 10,
  "review.css": 28,
  "terminal.css": 27,
};

function sizeLiterals(css: string): number {
  let count = 0;
  for (const match of clean(css).matchAll(/(?:^|[;{\s])(?:(?:min-|max-)?(?:height|width)|gap|row-gap|column-gap|padding(?:-[a-z-]+)?|margin(?:-[a-z-]+)?)\s*:\s*([^;{}]*)/g)) {
    count += [...match[1].matchAll(/(?<![\w.])-?(\d+(?:\.\d+)?)px\b/g)].filter((value) => Number(value[1]) > 1).length;
  }
  return count;
}

describe("令牌收敛（R20）", () => {
  const shared = theme(/(?:^|\n)\s*:root\s*\{([^}]*)\}/);

  it("补齐控件高度、间距与图标四档令牌，语义令牌与刻度同值", () => {
    for (const size of [12, 14, 16, 20]) expect(shared.get(`--icon-${size}`), `--icon-${size}`).toBe(`${size}px`);
    for (const size of [2, 4, 6, 8, 10, 12, 16, 20, 24, 32]) expect(shared.get(`--space-${size}`), `--space-${size}`).toBe(`${size}px`);
    for (const size of [16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 40, 44]) expect(shared.get(`--control-h-${size}`), `--control-h-${size}`).toBe(`${size}px`);
    expect(shared.get("--control-height")).toBe(shared.get("--control-h-32"));
    expect(shared.get("--control-height-sm")).toBe(shared.get("--control-h-26"));
    expect(shared.get("--control-height-xs")).toBe(shared.get("--control-h-22"));
    expect(shared.get("--menu-item-height")).toBe(shared.get("--control-h-30"));
  });

  it("样式层引用的刻度令牌都已定义", () => {
    const defined = new Set(shared.keys());
    const missing = new Set<string>();
    for (const name of STYLE_LAYERS) {
      for (const match of clean(read(name)).matchAll(/var\((--(?:space|icon|control-h)-[\w-]+)/g)) {
        if (!defined.has(match[1])) missing.add(`${name}: ${match[1]}`);
      }
    }
    expect([...missing]).toEqual([]);
  });

  it("尺寸字面值棘轮：每个样式文件不超过收敛后的基线，新样式文件不得新增", async () => {
    const { readdirSync } = await import("node:fs");
    const files = readdirSync(styles).filter((name) => name.endsWith(".css") && name !== "tokens.css");
    const over: string[] = [];
    for (const name of files) {
      const count = sizeLiterals(read(name));
      const allowed = SIZE_LITERAL_BASELINE[name] ?? 0;
      if (count > allowed) over.push(`${name}: ${count}（基线 ${allowed}）`);
    }
    expect(over).toEqual([]);
    // 落在刻度上的间距不再写字面值。
    for (const name of STYLE_LAYERS) {
      const onScale = [...clean(read(name)).matchAll(/(?:^|[;{\s])(?:gap|row-gap|column-gap|padding(?:-[a-z-]+)?|margin(?:-[a-z-]+)?)\s*:\s*([^;{}]*)/g)]
        .flatMap((match) => [...match[1].matchAll(/(?<![-\w.])(2|4|6|8|10|12|16|20|24|32)px\b/g)].map((value) => value[0]));
      expect(onScale, `${name} 刻度上的间距字面值`).toEqual([]);
    }
  });

  it("缓动曲线只有一条 --ease，--ease-out 别名已合并", () => {
    expect(shared.has("--ease")).toBe(true);
    expect(shared.has("--ease-out")).toBe(false);
    for (const name of STYLE_LAYERS) expect(read(name), name).not.toMatch(/--ease-out\b/);
  });

  it("--text-micro 只用于方框里的单字形（kbd、状态字母、头像、空白符标签），不承担中文标签", () => {
    const glyph = /kbd|\.key\b|\.st\b|avatar|ws-|eol|count|badge|dot/;
    const offenders: string[] = [];
    for (const name of STYLE_LAYERS) {
      for (const match of clean(read(name)).matchAll(/([^{}]+)\{([^{}]*var\(--text-micro\)[^{}]*)\}/g)) {
        const selector = match[1].trim();
        if (!glyph.test(selector)) offenders.push(`${name}: ${selector}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("全屏背板与玻璃浮层的模糊统一走两个令牌", () => {
    expect(shared.get("--backdrop-blur")).toMatch(/^blur\(\d+px\)/);
    expect(shared.get("--blur-glass")).toMatch(/^blur\(\d+px\)/);
    for (const name of STYLE_LAYERS) {
      for (const match of clean(read(name)).matchAll(/backdrop-filter:\s*([^;}]*)/g)) {
        expect(match[1].trim(), name).toMatch(/^var\(--(?:backdrop-blur|blur-glass)\)$/);
      }
    }
    expect(rule(components, ".modal-backdrop")).toMatch(/backdrop-filter:\s*var\(--backdrop-blur\)/);
  });

  it("控件边界门槛为 3:1，覆盖四级表面；浅色 --fg-subtle 约 5:1 并与 muted / dimmed 拉开层级", () => {
    const contrast = readFileSync(path.join(root, "scripts/check-contrast.mjs"), "utf8");
    expect(contrast).toMatch(/const MIN_SOFT_BORDER = 3(?:\.0)?;/);
    expect(contrast).toMatch(/const SOFT_BORDER_SURFACES = \["bg", "surface", "surface-2", "surface-3"\];/);
    const light = theme(/:root,\s*\[data-theme="light"\]\s*\{([^}]*)\}/);
    const luminance = (hex: string) => {
      const channel = (offset: number) => {
        const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
    };
    const onSurface = (name: string) => (luminance(light.get("--surface")!) + 0.05) / (luminance(light.get(name)!) + 0.05);
    expect(onSurface("--fg-subtle")).toBeGreaterThan(4.9);
    expect(onSurface("--fg-subtle")).toBeLessThan(6.2);
    expect(onSurface("--fg-muted") - onSurface("--fg-subtle")).toBeGreaterThan(1.5);
    expect(onSurface("--fg-dimmed") - onSurface("--fg-muted")).toBeGreaterThan(1.5);
  });
});

describe("布局（R19）", () => {
  it("窗口最小宽 900px：样式层不再有永不触发的 max-width < 900 媒体查询，改为 @container", () => {
    for (const name of STYLE_LAYERS) {
      const widths = [...clean(read(name)).matchAll(/@media[^{]*max-width:\s*(\d+)px/g)].map((match) => Number(match[1]));
      expect(widths.filter((width) => width <= 900), name).toEqual([]);
    }
    expect(clean(components)).toMatch(/\n\.modal-body \{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*modal-body;/);
    expect(clean(components)).toMatch(/@container modal-body \(max-width: 760px\) \{\s*\.st-shell/);
    expect(clean(components)).toMatch(/@container stash-preview \(max-width: 520px\)/);
  });

  it("矮窗口（max-height 720px）紧凑档：弹窗、设置导航与历史详情收紧，上下拆分时差异区至少一半高度", () => {
    const block = clean(components).match(/@media \(max-height: 720px\) \{([\s\S]*?)\n\}/g)?.join("\n") ?? "";
    expect(block).toMatch(/\.modal-backdrop \{ padding: var\(--space-12\); \}/);
    expect(block).toMatch(/\.st-nav-item \{ height: var\(--control-h-28\); \}/);
    expect(block).toMatch(/\.commit-title \{ -webkit-line-clamp: 1;/);
    expect(block).toMatch(/@container history-detail \(max-width: 720px\)[\s\S]*minmax\(50%, 1fr\)/);
  });

  it("设置导航可滚动，上下边缘有随滚动出现的渐隐提示", () => {
    const nav = rule(components, ".st-nav-list");
    expect(nav).toMatch(/overflow:\s*auto/);
    expect(nav).toMatch(/no-repeat local/);
    expect(nav).toMatch(/no-repeat scroll/);
  });
});

