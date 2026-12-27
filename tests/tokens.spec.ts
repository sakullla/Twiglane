// @vitest-environment node
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ICONS } from "../src/lib/icons";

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

  it("样式层引用的刻度与层级令牌都已定义，且核心样式表不再硬编码整数 z-index", () => {
    const defined = theme(/(?:^|\n)\s*:root\s*\{([^}]*)\}/);
    const missing = new Set<string>();
    for (const name of readdirSync(styles).filter((file) => file.endsWith(".css"))) {
      for (const match of clean(read(name)).matchAll(/var\((--(?:space|icon|control-h|z)-[\w-]+)/g)) {
        if (!defined.has(match[1])) missing.add(`${name}: ${match[1]}`);
      }
    }
    expect([...missing]).toEqual([]);

    for (const name of ["components.css", "layout.css", "review.css"]) {
      const hardcoded = [...clean(read(name)).matchAll(/z-index:\s*\d+\s*;/g)].map((match) => `${name}: ${match[0]}`);
      expect(hardcoded, `${name} 不应包含硬编码整数 z-index`).toEqual([]);
    }
    expect(rule(components, ".context-menu")).toMatch(/z-index:\s*var\(--z-context\)/);
    expect(rule(components, ".file-nav-recent")).toMatch(/z-index:\s*var\(--z-menu\)/);
  });

  it("审查工作台与全屏滚动容器仅在键盘导航态展示容器级焦点环，避免挂载大紫框", () => {
    const review = clean(read("review.css"));
    expect(rule(review, ".review-workbench:focus:not(:focus-visible)")).toMatch(/outline:\s*none/);
    expect(review).toMatch(/:root:not\(\[data-input="keyboard"\]\)\s*:is\(\.review-workbench,\s*\.review-outline-list,\s*\.multi-stack-scroll\):focus-visible\s*\{[^}]*outline:\s*none/);
    expect(clean(components)).toMatch(/:root:not\(\[data-input="keyboard"\]\)\s*:is\(\.file-list,\s*\.diff-scroll,\s*\.multi-stack-scroll,\s*\.history-list,\s*\.file-tree\):focus-visible/);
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

  it("Rust 启动窗口背景常量与双主题 --bg 完全一致", () => {
    const light = theme(/:root,\s*\[data-theme="light"\]\s*\{([^}]*)\}/);
    const dark = theme(/\[data-theme="dark"\]\s*\{([^}]*)\}/);
    const libRs = readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
    const parseColorConst = (name: string) => {
      const match = libRs.match(
        new RegExp(`const\\s+${name}\\s*:[^=]+=\\s*tauri::window::Color\\(\\s*0x([0-9a-fA-F]{2})\\s*,\\s*0x([0-9a-fA-F]{2})\\s*,\\s*0x([0-9a-fA-F]{2})\\s*,\\s*0xff\\s*\\)`),
      );
      if (!match) throw new Error(`缺少或无法解析 Rust 背景常量：${name}`);
      return `#${match[1]}${match[2]}${match[3]}`.toLowerCase();
    };
    expect(parseColorConst("LIGHT_BACKGROUND")).toBe(light.get("--bg")?.toLowerCase());
    expect(parseColorConst("DARK_BACKGROUND")).toBe(dark.get("--bg")?.toLowerCase());
    // 主题感知棋盘格底纹令牌在双主题均有定义
    expect(light.get("--checker-a")).toBeTruthy();
    expect(light.get("--checker-b")).toBeTruthy();
    expect(dark.get("--checker-a")).toBeTruthy();
    expect(dark.get("--checker-b")).toBeTruthy();
  });

  it("起始页主卡片与品牌徽标去除刺眼亮紫发光阴影", () => {
    const layout = clean(read("layout.css"));
    for (const selector of [".welcome-brand .brand-logo", ".action-card.primary", ".action-card.primary:hover:not(:disabled)"]) {
      const body = rule(layout, selector);
      expect(body, selector).not.toMatch(/color-mix\(\s*in srgb,\s*var\(--accent\)/);
      expect(body, selector).toMatch(/box-shadow:\s*var\(--shadow-(?:sm|md)\)/);
    }
  });

  it("900×600 窄屏下标题栏与状态栏具备弹性收缩上限、平台安全区与右侧常驻入口保护", () => {
    const layout = clean(read("layout.css"));
    // macOS 78px 与 Windows 138px 窗口控制区
    expect(rule(layout, ".titlebar-macos")).toMatch(/padding-left:\s*78px/);
    const winControls = rule(layout, ".titlebar-window-controls");
    expect(winControls).toMatch(/width:\s*138px/);
    expect(winControls).toMatch(/flex:\s*none/);

    // .project-chip 基础规则必须在 @media (max-width: 1120px / 960px) 之前，不能覆盖窄屏收紧
    const projectChipIdx = layout.indexOf(".project-chip {");
    const media1120Idx = layout.indexOf("@media (max-width: 1120px)");
    const media960Idx = layout.indexOf("@media (max-width: 960px)");
    expect(projectChipIdx).toBeGreaterThan(-1);
    expect(media1120Idx).toBeGreaterThan(projectChipIdx);
    expect(media960Idx).toBeGreaterThan(media1120Idx);

    const media960 = layout.slice(media960Idx, layout.indexOf("\n}\n", media960Idx) + 3);
    // 窄屏不覆写 .titlebar 水平内边距（保护 macOS 78px 与 Windows 负外边距）
    expect(media960).not.toMatch(/\.titlebar\s*\{[^}]*padding/);
    expect(media960).toMatch(/\.repo-switch\s*\{[^}]*max-width:/);
    expect(media960).toMatch(/\.branch-pill\s*\{[^}]*max-width:/);
    expect(media960).toMatch(/\.project-chip \.select-menu-trigger\s*\{[^}]*max-width:/);
    // .branch-hint 与 .project-chip-tag 为单文本行内块，确保窄屏 text-overflow: ellipsis 真正生效而非 flex 硬裁切
    for (const selector of [".branch-hint", ".project-chip-tag"]) {
      const baseRule = rule(layout, selector);
      expect(baseRule, selector).toMatch(/display:\s*inline-block/);
      expect(baseRule, selector).toMatch(/line-height:\s*var\(--control-pill-sm\)/);
      expect(baseRule, selector).toMatch(/vertical-align:\s*middle/);
    }
    expect(media960).toMatch(/\.project-chip-tag\s*\{[^}]*max-width:[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/);
    expect(media960).toMatch(/\.branch-hint\s*\{[^}]*flex:\s*0 1 auto[^}]*min-width:\s*0[^}]*max-width:[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/);
    // 状态栏右侧终端/刷新入口永不收缩，中段可变项受 max-width 约束
    expect(layout).toMatch(/\.statusbar \.sb-terminal,\s*\.statusbar \.sb-activity,\s*\.statusbar \.sb-refresh\s*\{[^}]*flex:\s*none/);
    expect(media960).toMatch(/\.statusbar \.sb-connection\s*\{[^}]*max-width:/);
    expect(media960).toMatch(/\.statusbar \.sb-merge\s*\{[^}]*max-width:/);
    expect(media960).toMatch(/\.statusbar \.sb-health-note\s*\{[^}]*max-width:/);
    expect(media960).toMatch(/\.statusbar \.sb-terminal,\s*\.statusbar \.sb-activity,\s*\.statusbar \.sb-refresh\s*\{[^}]*flex:\s*none/);

    // 实验性工作台窄屏（≤1200px / ≤1120px / ≤960px）收紧 project-chip，为 RepoTabBar 留出空间
    expect(layout).toMatch(/@media \(max-width:\s*1200px\)\s*\{[^}]*\.shell-workbench \.titlebar-context \.project-chip \.select-menu-trigger\s*\{[^}]*max-width:/);
    expect(layout).toMatch(/@media \(max-width:\s*960px\)\s*\{[^}]*\.shell-workbench \.titlebar-context \.project-chip \.select-menu-trigger\s*\{[^}]*max-width:/);
  });

  it("次级按钮不描边，普通计数不带底色，文件状态只留淡底", () => {
    const secondary = rule(components, ".btn-secondary");
    expect(secondary).toMatch(/background:\s*var\(--control-fill\)/);
    expect(secondary).toMatch(/border-color:\s*var\(--control-fill-edge\)/);
    expect(secondary).not.toMatch(/box-shadow/);
    for (const pattern of [/:root,\s*\[data-theme="light"\]\s*\{([^}]*)\}/, /\[data-theme="dark"\]\s*\{([^}]*)\}/]) {
      expect(theme(pattern).get("--control-fill-edge")).toBe("transparent");
    }
    expect(clean(tokens), "增强对比度时恢复边线").toMatch(/prefers-contrast: more[\s\S]*--control-fill-edge:\s*var\(--control-border\)/);

    const review = read("review.css");
    for (const [sheet, selector] of [
      [components, "\n.count"], [components, ".file-group .count"], [components, ".file-dir .count"],
      [components, ".view-switcher .count"], [components, "\n.stash-count-badge"], [components, "\n.fp-count"], [components, "\n.search-count"], [review, ".review-comment-group-head > .count"],
    ] as const) {
      expect(rule(sheet, selector), selector).not.toMatch(/background/);
    }
    for (const tone of ["danger", "warning"]) {
      expect(clean(components)).toMatch(new RegExp(`\\.count\\.${tone} \\{ background: var\\(--${tone}-soft\\)`));
    }
    for (const mark of ["st-add", "st-mod", "st-del", "st-ren", "st-new"]) {
      expect(rule(components, `\n.${mark}`), mark).toMatch(/var\(--status-mix\), transparent/);
    }
    expect(rule(components, "\n.st-con"), "冲突保持实底").toMatch(/background:\s*var\(--danger\)/);
  });

  it("pin 图标、禁用按钮边线与状态栏等宽数字契约完备", () => {
    expect(ICONS.pin.length).toBeGreaterThan(0);
    expect(rule(components, '.btn[aria-disabled="true"], .btn:disabled')).toMatch(/border-color:\s*var\(--border-strong\)/);
    expect(rule(components, ".composer-head .composer-amend-btn:disabled")).toMatch(/border-color:\s*var\(--border-strong\)/);
    expect(rule(clean(read("layout.css")), ".statusbar")).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(rule(components, ".toast-text")).toMatch(/overflow-wrap:\s*anywhere/);
  });
});
