// @vitest-environment node
import { describe, expect, it } from "vitest";
import { canonicalTerm, findGlossaryViolations, GLOSSARY, stripSourceComments, TERMS } from "../src/lib/glossary";

describe("术语表", () => {
  it("收录规范术语与禁用变体：哈希、清除筛选、清除搜索", () => {
    const byTerm = new Map(GLOSSARY.map((entry) => [entry.term, entry.variants]));
    expect(byTerm.get("哈希")).toContain("Hash");
    expect(byTerm.get("清除筛选")).toEqual(expect.arrayContaining(["清空筛选", "重置筛选"]));
    expect(byTerm.get("清除搜索")).toEqual(expect.arrayContaining(["清空搜索"]));
    expect(TERMS).toMatchObject({ hash: "哈希", clearFilter: "清除筛选", clearSearch: "清除搜索" });
  });

  it("术语表自洽：规范写法不重复、不是任何条目的变体、变体只归属一个术语", () => {
    const terms = GLOSSARY.map((entry) => entry.term);
    const variants = GLOSSARY.flatMap((entry) => entry.variants);
    expect(new Set(terms).size).toBe(terms.length);
    expect(new Set(variants).size).toBe(variants.length);
    for (const term of terms) expect(variants).not.toContain(term);
    for (const term of Object.values(TERMS)) expect(terms).toContain(term);
    for (const entry of GLOSSARY) expect(entry.variants.length).toBeGreaterThan(0);
  });

  it("canonicalTerm 把变体映射回规范写法", () => {
    expect(canonicalTerm("清空搜索")).toBe("清除搜索");
    expect(canonicalTerm("Hash")).toBe("哈希");
    expect(canonicalTerm("哈希")).toBeNull();
  });

  it("findGlossaryViolations 找出文案中的变体并给出行号，代码标识符不算", () => {
    const text = [
      'placeholder="搜索标签、Hash 或附注"',
      'aria-label="清空搜索"',
      "const contentHash = hashOf(value); new HashMap(); object.Hash;",
      "<button>清除筛选</button>",
      "复制完整目标 Hash",
    ].join("\n");
    const found = findGlossaryViolations(text);
    expect(found.map(({ variant, term, line }) => ({ variant, term, line }))).toEqual([
      { variant: "Hash", term: "哈希", line: 1 },
      { variant: "清空搜索", term: "清除搜索", line: 2 },
      { variant: "Hash", term: "哈希", line: 5 },
    ]);
    expect(findGlossaryViolations("清除搜索 · 复制哈希")).toEqual([]);
  });

  it("stripSourceComments 去掉 HTML / 块 / 行注释并保留行号，URL 不受影响", () => {
    const source = [
      "<!-- 清空筛选 -->",
      "/* 短 Hash */ const a = 1;",
      "// 清空搜索",
      'const url = "https://example.com/a"; // Hash',
      'label = "重置筛选";',
    ].join("\n");
    const stripped = stripSourceComments(source);
    expect(stripped.split("\n")).toHaveLength(5);
    expect(stripped).toContain('"https://example.com/a"');
    expect(findGlossaryViolations(stripped).map(({ variant, line }) => ({ variant, line }))).toEqual([{ variant: "重置筛选", line: 5 }]);
  });
});
