import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DIFF_CONTEXT_CHOICES,
  clearDiffFilterRules,
  diffPrefs,
  hasCustomDiffFilters,
  parseStoredDiffPrefs,
  resetDiffPrefs,
  setContextLines,
  setHideWhitespaceOnly,
  setIgnoreBlankLines,
  setIgnoreCase,
  setShowWhitespace,
  setWhitespaceMode,
  toggleHideWhitespaceOnly,
  toggleIgnoreEol,
  toggleShowWhitespace,
} from "../src/lib/diff-prefs.svelte";
import { analyzeDiffSpecials, buildExpandedDiffLines, createTextDiff, filterDiffHunks, parseHunkRange, toSideRows } from "../src/lib/diff";

const KEY = "twiglane.diffPrefs";

function stored(): unknown {
  return JSON.parse(localStorage.getItem(KEY) ?? "{}");
}

const DEFAULT_PREFS = {
  showWhitespace: false,
  hideWhitespaceOnly: false,
  whitespaceMode: "eol",
  ignoreBlankLines: false,
  ignoreCase: false,
  contextLines: 3,
};
/** 落盘格式带版本号：2 起默认忽略换行符差异。 */
const STORED_DEFAULT = { version: 2, ...DEFAULT_PREFS };

describe("差异显示偏好（本机）", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDiffPrefs();
  });

  it("默认只忽略 CRLF ↔ LF 换行符噪声，其余标记与过滤都不开启", () => {
    expect(diffPrefs.showWhitespace).toBe(false);
    expect(diffPrefs.hideWhitespaceOnly).toBe(false);
    expect(diffPrefs.whitespaceMode).toBe("eol");
    expect(diffPrefs.ignoreBlankLines).toBe(false);
    expect(diffPrefs.ignoreCase).toBe(false);
    expect(diffPrefs.contextLines).toBe(3);
  });

  it("改一个开关立刻写进本机存储，另一项不变", () => {
    setShowWhitespace(true);
    expect(diffPrefs.showWhitespace).toBe(true);
    expect(stored()).toEqual({ ...STORED_DEFAULT, showWhitespace: true });

    setHideWhitespaceOnly(true);
    expect(stored()).toEqual({ ...STORED_DEFAULT, showWhitespace: true, hideWhitespaceOnly: true, whitespaceMode: "all" });

    setShowWhitespace(false);
    expect(stored()).toEqual({ ...STORED_DEFAULT, showWhitespace: false, hideWhitespaceOnly: true, whitespaceMode: "all" });
  });

  it("两个开关各自切换，互不覆盖", () => {
    toggleShowWhitespace();
    expect(diffPrefs).toMatchObject({ showWhitespace: true, hideWhitespaceOnly: false });
    toggleHideWhitespaceOnly();
    expect(diffPrefs).toMatchObject({ showWhitespace: true, hideWhitespaceOnly: true, whitespaceMode: "all" });
    toggleShowWhitespace();
    expect(diffPrefs).toMatchObject({ showWhitespace: false, hideWhitespaceOnly: true, whitespaceMode: "all" });
  });

  it("支持 CRLF/LF、行尾空白、空白数量、纯空行与大小写规则并可一键清除", () => {
    toggleIgnoreEol();
    expect(diffPrefs.whitespaceMode).toBe("none");
    toggleIgnoreEol();
    expect(diffPrefs.whitespaceMode).toBe("eol");
    expect(diffPrefs.hideWhitespaceOnly).toBe(false);
    setWhitespaceMode("trailing");
    setIgnoreBlankLines(true);
    setIgnoreCase(true);
    expect(parseStoredDiffPrefs(localStorage.getItem(KEY))).toEqual({
      showWhitespace: false,
      hideWhitespaceOnly: false,
      whitespaceMode: "trailing",
      ignoreBlankLines: true,
      ignoreCase: true,
      contextLines: 3,
    });
    clearDiffFilterRules();
    expect(diffPrefs).toMatchObject(DEFAULT_PREFS);
  });

  it("工具条溢出入口复用同一份偏好，不另写存储键", () => {
    setShowWhitespace(true);
    setHideWhitespaceOnly(true);
    expect(Object.keys(stored() as Record<string, unknown>).sort()).toEqual([
      "contextLines",
      "hideWhitespaceOnly",
      "ignoreBlankLines",
      "ignoreCase",
      "showWhitespace",
      "version",
      "whitespaceMode",
    ]);
    // 收进溢出区域后读到的仍是这份状态，不会出现第二套开关。
    expect(parseStoredDiffPrefs(localStorage.getItem(KEY))).toEqual({
      ...DEFAULT_PREFS,
      showWhitespace: true,
      hideWhitespaceOnly: true,
      whitespaceMode: "all",
    });
    resetDiffPrefs();
    expect(diffPrefs).toMatchObject(DEFAULT_PREFS);
    expect(stored()).toEqual(STORED_DEFAULT);
  });

  it("存储写不进去时只在本次会话生效，不抛错也不回滚", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => {},
      clear: () => {},
    });
    try {
      expect(() => setShowWhitespace(true)).not.toThrow();
      expect(diffPrefs.showWhitespace).toBe(true);
      expect(() => setHideWhitespaceOnly(true)).not.toThrow();
      expect(diffPrefs.hideWhitespaceOnly).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    // 写失败时存下的还是打开设置前的那一份，会话里的值却已经生效。
    expect(stored()).toEqual(STORED_DEFAULT);
    // 存储恢复后下一次修改照常落盘。
    setHideWhitespaceOnly(false);
    expect(stored()).toEqual({ ...STORED_DEFAULT, showWhitespace: true });
  });

  it("读取失败或内容坏掉时退回默认值，并兼容旧版本仅两字段的存储格式", () => {
    expect(parseStoredDiffPrefs(null)).toEqual(DEFAULT_PREFS);
    expect(parseStoredDiffPrefs("")).toEqual(DEFAULT_PREFS);
    expect(parseStoredDiffPrefs("{坏掉的 JSON")).toEqual(DEFAULT_PREFS);
    expect(parseStoredDiffPrefs("[1,2,3]")).toEqual(DEFAULT_PREFS);
    // 只认真正的 true：字符串 "true"、1 都不算用户打开过。
    expect(parseStoredDiffPrefs('{"showWhitespace":"true","hideWhitespaceOnly":1}')).toEqual(DEFAULT_PREFS);
    expect(parseStoredDiffPrefs('{"showWhitespace":true}')).toEqual({ ...DEFAULT_PREFS, showWhitespace: true });
    // 旧版本存下的 "none" 只是当时的默认值：迁到新默认；新版本里用户主动关掉的保持关闭。
    expect(parseStoredDiffPrefs('{"whitespaceMode":"none"}')).toEqual(DEFAULT_PREFS);
    expect(parseStoredDiffPrefs('{"version":2,"whitespaceMode":"none"}')).toEqual({ ...DEFAULT_PREFS, whitespaceMode: "none" });
    expect(parseStoredDiffPrefs('{"hideWhitespaceOnly":true}')).toEqual({
      ...DEFAULT_PREFS,
      hideWhitespaceOnly: true,
      whitespaceMode: "all",
    });
    expect(parseStoredDiffPrefs('{"version":2,"contextLines":99}')).toEqual(DEFAULT_PREFS);
    expect(parseStoredDiffPrefs('{"version":2,"contextLines":"6"}')).toEqual(DEFAULT_PREFS);
  });

  it("支持差异上下文行数（1/3/6/15）持久化、非法值拦截与恢复默认", () => {
    expect(DIFF_CONTEXT_CHOICES).toEqual([1, 3, 6, 15]);
    expect(hasCustomDiffFilters(diffPrefs)).toBe(false);

    setContextLines(6);
    expect(diffPrefs.contextLines).toBe(6);
    expect(hasCustomDiffFilters(diffPrefs)).toBe(true);
    expect(stored()).toEqual({ ...STORED_DEFAULT, contextLines: 6 });
    expect(parseStoredDiffPrefs(localStorage.getItem(KEY))).toEqual({ ...DEFAULT_PREFS, contextLines: 6 });

    setContextLines(15);
    expect(diffPrefs.contextLines).toBe(15);
    expect(parseStoredDiffPrefs(localStorage.getItem(KEY)).contextLines).toBe(15);

    clearDiffFilterRules();
    expect(diffPrefs.contextLines).toBe(3);
    expect(hasCustomDiffFilters(diffPrefs)).toBe(false);
    expect(stored()).toEqual(STORED_DEFAULT);
  });

  it("getItem 抛错时模块级偏好仍可用", async () => {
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
      const reloaded = await import("../src/lib/diff-prefs.svelte");
      expect(reloaded.diffPrefs.showWhitespace).toBe(false);
      expect(reloaded.diffPrefs.hideWhitespaceOnly).toBe(false);
      reloaded.setShowWhitespace(true);
      expect(reloaded.diffPrefs.showWhitespace).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("增强差异比对规则与性能", () => {
  it("识别 LF ↔ CRLF 变化与 BOM 变化，并支持按规则过滤改动块", () => {
    const lines = [
      { kind: "hunk", text: "@@ -1,2 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "del", text: "-const a = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+const a = 1;", oldNo: null, newNo: 1, hunkIndex: 0, eol: "crlf" as const },
      { kind: "hunk", text: "@@ -5,1 +5,2 @@", oldNo: null, newNo: null, hunkIndex: 1 },
      { kind: "add", text: "+   ", oldNo: null, newNo: 5, hunkIndex: 1, eol: "crlf" as const },
      { kind: "hunk", text: "@@ -10,1 +11,1 @@", oldNo: null, newNo: null, hunkIndex: 2 },
      { kind: "del", text: "-SELECT * FROM users", oldNo: 10, newNo: null, hunkIndex: 2 },
      { kind: "add", text: "+select * from users", oldNo: null, newNo: 11, hunkIndex: 2 },
    ];
    const specials = analyzeDiffSpecials(lines);
    expect(specials.eolLabel).toBe("LF → 混合");
    expect(specials.eolOnlyHunks).toBe(1);
    expect(specials.bomChanged).toBe(false);

    expect([...filterDiffHunks(lines, { whitespaceMode: "eol", ignoreBlankLines: false, ignoreCase: false }).hunks]).toEqual([0]);
    expect([...filterDiffHunks(lines, { whitespaceMode: "none", ignoreBlankLines: true, ignoreCase: false }).hunks]).toEqual([1]);
    expect([...filterDiffHunks(lines, { whitespaceMode: "none", ignoreBlankLines: false, ignoreCase: true }).hunks]).toEqual([2]);
    expect([...filterDiffHunks(lines, { whitespaceMode: "eol", ignoreBlankLines: false, ignoreCase: true }).hunks]).toEqual([0, 2]);
  });

  it("Myers 文本比对在数千行大文件少量编辑下精准且不退化为整块替换", () => {
    const base = Array.from({ length: 2000 }, (_, i) => `line_${i}`);
    const next = [...base];
    next[1200] = "line_1200_changed";
    const diff = createTextDiff("big.ts", base.join("\n") + "\n", next.join("\n") + "\n", 1);
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);
    expect(diff.lines.some((line) => line.kind === "del" && line.text === "-line_1200")).toBe(true);
    expect(diff.lines.some((line) => line.kind === "add" && line.text === "+line_1200_changed")).toBe(true);
  });

  it("按段展开折叠上下文生成首尾与块间展开条，并保留原始块索引与并排跨栏行", () => {
    expect(parseHunkRange("@@ -10,2 +10,3 @@ fn demo")).toMatchObject({
      oldStart: 10,
      oldCount: 2,
      newStart: 10,
      newCount: 3,
      beforeOffset: 0,
      afterOffset: -1,
      gapBeforeEnd: 9,
      gapAfterStart: 13,
    });

    const base = [
      { kind: "hunk", text: "@@ -10,2 +10,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "context", text: " a", oldNo: 10, newNo: 10, hunkIndex: 0 },
      { kind: "add", text: "+b", oldNo: null, newNo: 11, hunkIndex: 0 },
      { kind: "context", text: " c", oldNo: 11, newNo: 12, hunkIndex: 0 },
      { kind: "hunk", text: "@@ -20,2 +21,2 @@", oldNo: null, newNo: null, hunkIndex: 1 },
      { kind: "context", text: " x", oldNo: 20, newNo: 21, hunkIndex: 1 },
      { kind: "context", text: " y", oldNo: 21, newNo: 22, hunkIndex: 1 },
    ];
    const origin = [2, 3, 4, 5, 6, 7, 8];

    const initial = buildExpandedDiffLines(base, origin, new Map(), null, true);
    expect(initial[0].kind).toBe("expand");
    expect(initial[0].expand).toMatchObject({ position: "top", startNew: 1, endNew: 9, remaining: 9 });
    expect(initial[1]).toMatchObject({ kind: "hunk", originIndex: 2 });

    const between = initial.find((line) => line.expand?.position === "between");
    expect(between?.expand).toMatchObject({ startNew: 13, endNew: 20, oldOffset: -1, remaining: 8 });
    const bottom = initial.find((line) => line.expand?.position === "bottom");
    expect(bottom?.expand).toMatchObject({ startNew: 23, endNew: null, oldOffset: -1, remaining: null });

    const expanded = buildExpandedDiffLines(
      base,
      origin,
      new Map([
        [13, "mid-13"],
        [14, "mid-14"],
      ]),
      22,
      true,
    );
    const inserted = expanded.filter((line) => line.expanded);
    expect(inserted).toEqual([
      expect.objectContaining({ kind: "context", text: " mid-13", oldNo: 12, newNo: 13, hunkIndex: null, originIndex: null, expanded: true }),
      expect.objectContaining({ kind: "context", text: " mid-14", oldNo: 13, newNo: 14, hunkIndex: null, originIndex: null, expanded: true }),
    ]);
    // 已知总行数 22 时不再显示底部展开条。
    expect(expanded.some((line) => line.expand?.position === "bottom")).toBe(false);
    // 并排视图把展开条映射为跨两栏行且不显示块暂存按钮。
    const side = toSideRows(expanded);
    expect(side.some((row) => row.span && row.left?.kind === "expand" && !row.showStage)).toBe(true);
  });
});
