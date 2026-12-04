import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODE_FONT_DEFAULT,
  CODE_FONT_MAX,
  CODE_FONT_MIN,
  CODE_PREFS_STORAGE_KEY,
  clampCodeFontSize,
  codePrefs,
  codeRowHeight,
  diffRowHeight,
  gutterFontSize,
  parseStoredCodePrefs,
  resetCodeFontSize,
  resetCodePrefs,
  setCodeFontSize,
  setDiffLayout,
  setDiffWrap,
  setEditorWrap,
  stepCodeFontSize,
  syncCodePrefsCss,
  toggleDiffWrap,
  toggleEditorWrap,
} from "../src/lib/code-prefs.svelte";
import { formatFilePatch, formatHunkPatch } from "../src/lib/diff";
import { ICONS } from "../src/lib/icons";
import { parseRemotePatch, remoteDiffDocument, remoteDiffPage } from "../src/lib/remote-worktree";
import { appendDiffPage } from "../src/lib/ui";
import type { DiffResponse } from "../src/lib/types";

function stored(): unknown {
  return JSON.parse(localStorage.getItem(CODE_PREFS_STORAGE_KEY) ?? "{}");
}

function makeDiff(overrides: Partial<DiffResponse> = {}): DiffResponse {
  const lines = overrides.lines ?? [
    { kind: "meta", text: "diff --git a/src/demo.ts b/src/demo.ts", oldNo: null, newNo: null, hunkIndex: null },
    { kind: "meta", text: "index 1111111..2222222 100644", oldNo: null, newNo: null, hunkIndex: null },
    { kind: "meta", text: "--- a/src/demo.ts", oldNo: null, newNo: null, hunkIndex: null },
    { kind: "meta", text: "+++ b/src/demo.ts", oldNo: null, newNo: null, hunkIndex: null },
    { kind: "hunk", text: "@@ -1,3 +1,3 @@ fn demo", oldNo: null, newNo: null, hunkIndex: 0 },
    { kind: "context", text: " const a = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
    { kind: "del", text: "-const b = 2;", oldNo: 2, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+const b = 3;", oldNo: null, newNo: 2, hunkIndex: 0 },
    { kind: "context", text: " export { a, b };", oldNo: 3, newNo: 3, hunkIndex: 0 },
    { kind: "hunk", text: "@@ -20,1 +20,2 @@", oldNo: null, newNo: null, hunkIndex: 1 },
    { kind: "context", text: " const tail = true;", oldNo: 20, newNo: 20, hunkIndex: 1 },
    { kind: "add", text: "+export default tail;", oldNo: null, newNo: 21, hunkIndex: 1 },
    { kind: "nonewline", text: "\\ No newline at end of file", oldNo: null, newNo: null, hunkIndex: 1 },
  ];
  return {
    generation: 1,
    path: "src/demo.ts",
    staged: false,
    binary: false,
    text: null,
    summary: "+2 -1",
    additions: 2,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap-1",
    hunks: [
      { index: 0, header: "@@ -1,3 +1,3 @@ fn demo", complete: true, stageable: true, startLine: 4, lineCount: 5 },
      { index: 1, header: "@@ -20,1 +20,2 @@", complete: true, stageable: true, startLine: 9, lineCount: 4 },
    ],
    lines,
    offset: 0,
    totalLines: lines.length,
    ...overrides,
  };
}

describe("共享语义图标与跨平台键帽", () => {
  it("新增的 6 个语义图标均包含有效的 SVG 路径", () => {
    for (const name of [
      "window-maximize",
      "window-restore",
      "monitor",
      "message-square",
      "wrap-text",
      "git-compare",
    ] as const) {
      expect(ICONS[name].length, name).toBeGreaterThan(0);
      for (const pathData of ICONS[name]) {
        expect(pathData.trim().length, `${name} path`).toBeGreaterThan(0);
      }
    }
  });

  it("ALT_LABEL 与 MODIFIER_LABEL 按平台分别导出 ⌥/⌘ 与 Alt/Ctrl", async () => {
    const originalNavigator = globalThis.navigator;
    try {
      vi.resetModules();
      vi.stubGlobal("navigator", { platform: "MacIntel" });
      const macBrand = await import("../src/lib/brand");
      expect(macBrand.MODIFIER_LABEL).toBe("⌘");
      expect(macBrand.ALT_LABEL).toBe("⌥");

      vi.resetModules();
      vi.stubGlobal("navigator", { platform: "Win32" });
      const winBrand = await import("../src/lib/brand");
      expect(winBrand.MODIFIER_LABEL).toBe("Ctrl");
      expect(winBrand.ALT_LABEL).toBe("Alt");
    } finally {
      vi.stubGlobal("navigator", originalNavigator);
      vi.resetModules();
    }
  });
});

describe("代码与差异偏好（twiglane.codePrefs）", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCodePrefs();
  });

  it("提供默认偏好并按 12px 同步默认 CSS 变量", () => {
    expect(codePrefs).toMatchObject({
      diffLayout: "unified",
      diffWrap: false,
      editorWrap: false,
      fontSize: CODE_FONT_DEFAULT,
    });
    expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("12px");
    expect(document.documentElement.style.getPropertyValue("--code-gutter-font-size")).toBe("11px");
    expect(document.documentElement.style.getPropertyValue("--diff-row-height")).toBe("18px");
    expect(document.documentElement.style.getPropertyValue("--code-row-height")).toBe("20px");
  });

  it("布局、自动换行与字号修改立即持久化且互不覆盖", () => {
    setDiffLayout("split");
    toggleDiffWrap();
    toggleEditorWrap();
    stepCodeFontSize(2);

    expect(codePrefs).toMatchObject({
      diffLayout: "split",
      diffWrap: true,
      editorWrap: true,
      fontSize: 14,
    });
    expect(stored()).toEqual({
      diffLayout: "split",
      diffWrap: true,
      editorWrap: true,
      fontSize: 14,
    });
    expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("14px");
    expect(document.documentElement.style.getPropertyValue("--code-gutter-font-size")).toBe("13px");
    expect(document.documentElement.style.getPropertyValue("--diff-row-height")).toBe("21px");
    expect(document.documentElement.style.getPropertyValue("--code-row-height")).toBe("23px");

    setDiffWrap(false);
    setEditorWrap(false);
    resetCodeFontSize();
    expect(stored()).toEqual({
      diffLayout: "split",
      diffWrap: false,
      editorWrap: false,
      fontSize: 12,
    });
  });

  it("字号钳位在 10..20 并精确派生 diffRowHeight / codeRowHeight / gutterFontSize", () => {
    expect(clampCodeFontSize(4)).toBe(CODE_FONT_MIN);
    expect(clampCodeFontSize(99)).toBe(CODE_FONT_MAX);
    expect(clampCodeFontSize(14.6)).toBe(15);
    expect(clampCodeFontSize(Number.NaN)).toBe(CODE_FONT_DEFAULT);
    expect(clampCodeFontSize(Number.POSITIVE_INFINITY)).toBe(CODE_FONT_DEFAULT);

    expect(diffRowHeight(10)).toBe(16);
    expect(codeRowHeight(10)).toBe(18);
    expect(gutterFontSize(10)).toBe(10);

    expect(diffRowHeight(12)).toBe(18);
    expect(codeRowHeight(12)).toBe(20);
    expect(gutterFontSize(12)).toBe(11);

    expect(diffRowHeight(20)).toBe(30);
    expect(codeRowHeight(20)).toBe(32);
    expect(gutterFontSize(20)).toBe(19);

    setCodeFontSize(999);
    expect(codePrefs.fontSize).toBe(20);
    setCodeFontSize(-5);
    expect(codePrefs.fontSize).toBe(10);
    expect(() => syncCodePrefsCss(14, null)).not.toThrow();
  });

  it("解析损坏、非法类型或越界存储值时安全回退或钳位", () => {
    const defaults = { diffLayout: "unified", diffWrap: false, editorWrap: false, fontSize: 12 };
    expect(parseStoredCodePrefs(null)).toEqual(defaults);
    expect(parseStoredCodePrefs("")).toEqual(defaults);
    expect(parseStoredCodePrefs("{bad json")).toEqual(defaults);
    expect(parseStoredCodePrefs("null")).toEqual(defaults);
    expect(parseStoredCodePrefs("[1,2,3]")).toEqual(defaults);
    expect(
      parseStoredCodePrefs('{"diffLayout":"side","diffWrap":"true","editorWrap":1,"fontSize":"16"}'),
    ).toEqual(defaults);
    expect(
      parseStoredCodePrefs('{"diffLayout":"split","diffWrap":true,"editorWrap":false,"fontSize":5}'),
    ).toEqual({ diffLayout: "split", diffWrap: true, editorWrap: false, fontSize: 10 });
    expect(parseStoredCodePrefs('{"fontSize":42}')).toEqual({ ...defaults, fontSize: 20 });
    expect(parseStoredCodePrefs('{"fontSize":15.4}')).toEqual({ ...defaults, fontSize: 15 });
  });

  it("localStorage 写入抛错时仅降级为会话内存并同步 CSS 变量", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => {},
      clear: () => {},
    });
    try {
      expect(() => setDiffLayout("split")).not.toThrow();
      expect(() => setDiffWrap(true)).not.toThrow();
      expect(() => setCodeFontSize(16)).not.toThrow();
      expect(codePrefs).toMatchObject({ diffLayout: "split", diffWrap: true, fontSize: 16 });
      expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("16px");
      expect(document.documentElement.style.getPropertyValue("--diff-row-height")).toBe("24px");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("localStorage 读取抛错时模块初始化仍安全回退默认值", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
    });
    try {
      vi.resetModules();
      const reloaded = await import("../src/lib/code-prefs.svelte");
      expect(reloaded.codePrefs).toMatchObject({
        diffLayout: "unified",
        diffWrap: false,
        editorWrap: false,
        fontSize: 12,
      });
      reloaded.setCodeFontSize(15);
      expect(reloaded.codePrefs.fontSize).toBe(15);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("Patch 构造纯函数（formatHunkPatch / formatFilePatch）", () => {
  it("formatHunkPatch 精准提取目标块头、行前缀与无尾换行标记，不混入文件头或其他块", () => {
    const diff = makeDiff();
    const first = formatHunkPatch(diff, 0);
    expect(first).toEqual({
      partial: false,
      text: [
        "@@ -1,3 +1,3 @@ fn demo",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        " export { a, b };",
      ].join("\n"),
    });

    const second = formatHunkPatch(diff, 1);
    expect(second).toEqual({
      partial: false,
      text: [
        "@@ -20,1 +20,2 @@",
        " const tail = true;",
        "+export default tail;",
        "\\ No newline at end of file",
      ].join("\n"),
    });
  });

  it("formatHunkPatch 对空差异、二进制或无效块序号返回 null", () => {
    const diff = makeDiff();
    expect(formatHunkPatch(null, 0)).toBeNull();
    expect(formatHunkPatch(diff, null)).toBeNull();
    expect(formatHunkPatch(diff, -1)).toBeNull();
    expect(formatHunkPatch(diff, 1.5)).toBeNull();
    expect(formatHunkPatch(diff, 99)).toBeNull();
    expect(formatHunkPatch(makeDiff({ binary: true }), 0)).toBeNull();
    expect(formatHunkPatch(makeDiff({ lines: [], hunks: [], totalLines: 0 }), 0)).toBeNull();
  });

  it("formatHunkPatch 在真实 view_lines 分页形状（hunk.complete=true 且 lineCount 为页内切片数）下精确识别跨页块与尾部未加载边界", () => {
    const base = makeDiff();
    // 模拟真实 Rust view_lines 第一页（前 11 行）：块 0 完整，块 1 跨页截断但 complete 仍为 true 且 lineCount 为页内切片数 2。
    const page1 = makeDiff({
      lines: base.lines.slice(0, 11),
      complete: true,
      truncated: false,
      offset: 0,
      totalLines: base.lines.length,
      hunks: [
        { ...base.hunks[0], startLine: 4, lineCount: 5 },
        { ...base.hunks[1], complete: true, startLine: 9, lineCount: 2 },
      ],
    });
    expect(formatHunkPatch(page1, 0)?.partial).toBe(false);
    expect(formatHunkPatch(page1, 1)).toEqual({
      partial: true,
      text: ["@@ -20,1 +20,2 @@", " const tail = true;"].join("\n"),
    });

    // 分页恰好落在块 1 最后一个代码行之后、"\ No newline at end of file" 之前：计数虽匹配但触及未加载尾部边界，仍标 partial=true。
    const beforeNoNewline = makeDiff({
      lines: base.lines.slice(0, 12),
      complete: true,
      truncated: false,
      offset: 0,
      totalLines: base.lines.length,
      hunks: [
        { ...base.hunks[0], startLine: 4, lineCount: 5 },
        { ...base.hunks[1], complete: true, startLine: 9, lineCount: 3 },
      ],
    });
    expect(formatHunkPatch(beforeNoNewline, 0)?.partial).toBe(false);
    expect(formatHunkPatch(beforeNoNewline, 1)?.partial).toBe(true);

    // 续页合并后（appendDiffPage 保留首页较小的 hunkMeta.lineCount），块 1 恢复完整并标为 partial=false。
    const page2 = makeDiff({
      lines: base.lines.slice(11),
      complete: true,
      truncated: false,
      offset: 11,
      totalLines: base.lines.length,
      hunks: [{ ...base.hunks[1], complete: true, startLine: 0, lineCount: 2 }],
    });
    const merged = appendDiffPage(page1, page2);
    expect(formatHunkPatch(merged, 1)).toEqual({
      partial: false,
      text: [
        "@@ -20,1 +20,2 @@",
        " const tail = true;",
        "+export default tail;",
        "\\ No newline at end of file",
      ].join("\n"),
    });

    // offset 落在块 0 中间导致缺失 @@ 块头：自动补回 hunk.header 并标注 partial=true。
    const midPaged = makeDiff({
      offset: 6,
      lines: base.lines.slice(6, 9),
      totalLines: base.lines.length,
      hunks: [{ ...base.hunks[0], complete: true, startLine: 0, lineCount: 3 }],
    });
    expect(formatHunkPatch(midPaged, 0)).toEqual({
      partial: true,
      text: [
        "@@ -1,3 +1,3 @@ fn demo",
        "-const b = 2;",
        "+const b = 3;",
        " export { a, b };",
      ].join("\n"),
    });
  });

  it("远端 SSH 差异（parseRemotePatch + remoteDiffPage）补回标准 Unified Diff 行前缀并准确标注分页与截断态", () => {
    const rawPatch = [
      "diff --git a/src/remote.ts b/src/remote.ts",
      "index 1111111..2222222 100644",
      "--- a/src/remote.ts",
      "+++ b/src/remote.ts",
      "@@ -1,4 +1,5 @@ export function demo()",
      " const a = 1;",
      "   const indented = true;",
      "-const b = 2;",
      "+const b = 3;",
      "+",
      " export { a, b };",
      "@@ -20,1 +21,2 @@",
      " const tail = true;",
      "+export default tail;",
      "\\ No newline at end of file",
    ].join("\n");

    const parsed = parseRemotePatch(rawPatch);
    const doc = remoteDiffDocument(parsed, 1, "src/remote.ts", false, "remote-snap-1");
    const fullRemote = remoteDiffPage(doc, 0, 0);

    expect(formatFilePatch(fullRemote)).toEqual({
      partial: false,
      text: rawPatch,
    });
    expect(formatHunkPatch(fullRemote, 0)).toEqual({
      partial: false,
      text: [
        "@@ -1,4 +1,5 @@ export function demo()",
        " const a = 1;",
        "   const indented = true;",
        "-const b = 2;",
        "+const b = 3;",
        "+",
        " export { a, b };",
      ].join("\n"),
    });
    expect(formatHunkPatch(fullRemote, 1)).toEqual({
      partial: false,
      text: [
        "@@ -20,1 +21,2 @@",
        " const tail = true;",
        "+export default tail;",
        "\\ No newline at end of file",
      ].join("\n"),
    });

    // 远端分页切在块 1 中间：hunk.complete 恒为 true 且 lineCount 为页内切片数，但 formatHunkPatch 必须标为 partial=true。
    const remotePage1 = remoteDiffPage(doc, 0, 13);
    expect(formatHunkPatch(remotePage1, 0)?.partial).toBe(false);
    expect(formatHunkPatch(remotePage1, 1)).toEqual({
      partial: true,
      text: ["@@ -20,1 +21,2 @@", " const tail = true;"].join("\n"),
    });
    expect(formatFilePatch(remotePage1)).toEqual({
      partial: true,
      text: rawPatch.split("\n").slice(0, 13).join("\n"),
    });

    // 续页合并后块 1 恢复完整。
    const remotePage2 = remoteDiffPage(doc, 13, 10);
    const remoteMerged = appendDiffPage(remotePage1, remotePage2);
    expect(formatHunkPatch(remoteMerged, 1)?.partial).toBe(false);
    expect(formatFilePatch(remoteMerged)).toEqual({ partial: false, text: rawPatch });

    // 模拟 loadRemotePatch 远端体积截断（truncated: true 但各 hunk.complete 仍为 true）：
    // 之前的完整块 0 仍为 partial=false，触及截断尾部的块 1 标为 partial=true。
    const truncatedPatch = { ...parseRemotePatch(rawPatch.split("\n").slice(0, 14).join("\n")), truncated: true };
    const truncatedDoc = remoteDiffDocument(truncatedPatch, 1, "src/remote.ts", false, "remote-snap-2");
    const truncatedRemote = remoteDiffPage(truncatedDoc, 0, 0);
    expect(formatHunkPatch(truncatedRemote, 0)?.partial).toBe(false);
    expect(formatHunkPatch(truncatedRemote, 1)).toEqual({
      partial: true,
      text: ["@@ -20,1 +21,2 @@", " const tail = true;", "+export default tail;"].join("\n"),
    });
    expect(formatFilePatch(truncatedRemote)?.partial).toBe(true);
  });

  it("formatFilePatch 拼接完整文件头与全部块，并精确标注四种截断/分页态", () => {
    const full = makeDiff();
    const formatted = formatFilePatch(full);
    expect(formatted?.partial).toBe(false);
    expect(formatted?.text).toBe(full.lines.map((line) => line.text).join("\n"));

    expect(formatFilePatch(null)).toBeNull();
    expect(formatFilePatch(makeDiff({ binary: true }))).toBeNull();
    expect(formatFilePatch(makeDiff({ lines: [], totalLines: 0 }))).toBeNull();

    // 1. truncated=true
    expect(formatFilePatch(makeDiff({ truncated: true }))?.partial).toBe(true);
    // 2. complete=false
    expect(formatFilePatch(makeDiff({ complete: false }))?.partial).toBe(true);
    // 3. offset + lines.length < totalLines
    expect(
      formatFilePatch(makeDiff({ lines: full.lines.slice(0, 8), totalLines: full.lines.length }))?.partial,
    ).toBe(true);
    // 4. offset > 0（即使 offset + lines.length === totalLines，开头行仍未加载）
    expect(
      formatFilePatch(makeDiff({ offset: 4, lines: full.lines.slice(4), totalLines: full.lines.length }))?.partial,
    ).toBe(true);
  });
});
