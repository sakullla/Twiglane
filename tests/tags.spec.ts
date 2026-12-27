// @vitest-environment node
import { expect, it } from "vitest";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";
import { suggestNextVersion, validateTagName } from "../src/lib/tags";

const tag = (name: string, targetOid = "a".repeat(40)) => ({ name, targetOid });

it("标签名校验与版本建议表", async () => {
  await runSteps([
    ...[
      ["-v1", "-"],
      ["v 1", "空白"],
      ["v\t1", "空白"],
      ["v\u0001", "控制字符"],
      ["v\u007f", "控制字符"],
      ["v~1", "~"],
      ["v^1", "^"],
      ["v:1", ":"],
      ["v?1", "?"],
      ["v*1", "*"],
      ["v[1", "["],
      ["v\\1", "\\"],
      ["v1..2", ".."],
      ["v@{1", "@{"],
      ["v1.", "以 . 结尾"],
      ["v1.lock", ".lock"],
    ].map(([name, reason]): Step => [
      `镜像后端规则：${JSON.stringify(name)} 被拒绝`,
      () => {
        const message = validateTagName(name);
        expect(message).not.toBeNull();
        expect(message).toContain(reason);
      },
    ]),
    ...[
      [".hidden", "以 . 开头"],
      ["a/.b", "以 . 开头"],
      ["a/./b", "以 . 开头"],
      ["a//b", "//"],
      ["/a", "/ 开头或结尾"],
      ["release/", "/ 开头或结尾"],
      ["/", "/ 开头或结尾"],
      ["a.lock/b", ".lock"],
    ].map(([name, reason]): Step => [
      `分段规则：${JSON.stringify(name)} 被拒绝`,
      () => {
        const message = validateTagName(name);
        expect(message).not.toBeNull();
        expect(message).toContain(reason);
      },
    ]),
    ["分段规则边界：分段内的点与 lock 片段允许", () => {
      expect(validateTagName("a/b.c")).toBeNull();
      expect(validateTagName("a/lock.b/c")).toBeNull();
      expect(validateTagName("a.lockx/b")).toBeNull();
    }],
    ["边界：单个 @、中间的点与 lock 前缀都允许", () => {
      expect(validateTagName("@")).toBeNull();
      expect(validateTagName("v1.2")).toBeNull();
      expect(validateTagName("lock.v1")).toBeNull();
    }],
    ["与已有标签重名时拒绝，大小写不同不算重名", () => {
      expect(validateTagName("v1.0.0", ["v0.9.0", "v1.0.0"])).toBe("已有名为 v1.0.0 的标签。");
      expect(validateTagName("V1.0.0", ["v1.0.0"])).toBeNull();
      expect(validateTagName("v1.0.0", new Set(["v1.0.0"]))).not.toBeNull();
    }],
    ["取版本最高者末位加 1，保留 v 前缀", () => {
      expect(suggestNextVersion([tag("v1.2.3"), tag("v1.10.0"), tag("v1.9.9")])).toBe("v1.10.1");
    }],
    ["按数值而非字典序比较，列表顺序不影响结果", () => {
      expect(suggestNextVersion([tag("v0.9.0"), tag("v0.10.0")])).toBe("v0.10.1");
      expect(suggestNextVersion([tag("2.0.0"), tag("v10.0.0")])).toBe("v10.0.1");
    }],
    ["忽略预发布、四段和其它命名", () => {
      expect(suggestNextVersion([tag("v2.0.0-rc.1"), tag("v1.0.0"), tag("release"), tag("v3.0.0.1")])).toBe("v1.0.1");
    }],
    ["超大数字不丢精度", () => {
      expect(suggestNextVersion([tag("v1.0.9007199254740993")])).toBe("v1.0.9007199254740994");
    }],
  ]);
}, 31 * STEP_TIMEOUT);
