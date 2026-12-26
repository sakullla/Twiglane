import { describe, expect, it } from "vitest";
import { diffLayout, diffLineHeight } from "../src/lib/diff-layout";

describe("差异标题、展开按钮与代码共用的视口坐标", () => {
  it("块头和展开入口保留点击空间，普通行按当前阅读字号排版", () => {
    const rows = ["hunk", "del", "add", "expand", "hunk", "context"];
    const result = diffLayout(rows, 18);
    expect([...rows.keys()].map(result.top)).toEqual([0, 30, 48, 66, 92, 122]);
    expect(result.height).toBe(140);
    expect(result.toUniform(91)).toBeLessThan(4 * 18);
    expect(result.toUniform(92)).toBe(4 * 18);
    expect(result.toUniform(107)).toBe(4.5 * 18);
    expect(result.toUniform(140)).toBe(6 * 18);
  });

  it.each([16, 18, 21, 28, 30, 32])("大补丁各行首尾可来回换算，基础行高 %i", (height) => {
    const kinds = ["expand", "hunk", "context", "add", "del", "meta", undefined];
    const rows = Array.from({ length: 20000 }, (_, i) => kinds[i * 13 % kinds.length]);
    const layout = diffLayout(rows, height);
    let expected = 0;
    for (const [row, kind] of rows.entries()) {
      const current = diffLineHeight(kind, height);
      if (row % 97 === 0) {
        expect(layout.top(row)).toBe(expected);
        expect(layout.toUniform(expected)).toBe(row * height);
        expect(Math.floor(layout.toUniform(expected + current - 0.1) / height)).toBe(row);
      }
      expected += current;
    }
    expect(layout.top(rows.length)).toBe(expected);
    expect(layout.height).toBe(expected);
  });

  it("空列表和没有块标题的纯代码不引入额外偏移", () => {
    expect(diffLayout([], 18).height).toBe(0);
    const plain = diffLayout(["add", "context", "context"], 24);
    expect(plain.height).toBe(72);
    expect(plain.top(1)).toBe(24);
    expect(plain.toUniform(71.9)).toBe(71.9);
  });
});
