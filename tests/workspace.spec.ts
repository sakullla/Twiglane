import { expect, it } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import { DraftBuffer } from "../src/lib/draft";
import { normalizeError } from "../src/lib/errors";
import { dependencyNote, gitInstallHint } from "../src/lib/labels";
import { finishDiffAttempt } from "../src/lib/diff";

it("提交草稿与错误：旧结果作废，路径不串仓", async () => {
  await runSteps([
    ["被取代的差异结果和错误都丢弃", async () => {
      let token = 1;
      let path = "a.txt";
      const current = () => ({ token, repo: "/repo", path, side: "unstaged" as const });
      const attempt = { token: 1, repo: "/repo", path: "a.txt", side: "unstaged" };
      await expect(finishDiffAttempt(attempt, current, async () => "diff")).resolves.toEqual({
        state: "applied",
        value: "diff",
      });
      await expect(
        finishDiffAttempt(attempt, current, async () => {
          token = 2;
          path = "b.txt";
          throw new Error("该操作正在执行，未重复启动。");
        }),
      ).resolves.toEqual({ state: "discarded" });
      await expect(
        finishDiffAttempt(attempt, current, async () => {
          token = 3;
          return "old";
        }),
      ).resolves.toEqual({ state: "discarded" });
      await expect(
        finishDiffAttempt(
          { token: 3, repo: "/repo", path: "b.txt", side: "unstaged" },
          current,
          async () => {
            throw new Error("读取失败");
          },
        ),
      ).resolves.toMatchObject({ state: "failed" });
    }],
    ["错误和 Git 提示不泄漏原始对象", () => {
      expect(normalizeError('{"code":"stale","message":"过期","generation":4}')).toEqual({
        code: "stale",
        message: "过期",
        generation: 4,
      });
      expect(gitInstallHint("MacIntel")).toContain("macOS");
      expect(gitInstallHint("windows")).toContain("Windows");
      expect(gitInstallHint("windows")).toContain("WebView2");
      expect(dependencyNote("windows")).toContain("不计入");
      expect(dependencyNote("macos")).toContain("未");
    }],
    ["保存回执只清除对应版本，旧失败不会覆盖较新输入或其他仓库", () => {
      const buffer = new DraftBuffer();
      buffer.load("/a"); buffer.edit("old");
      expect(buffer.takePending("/a")).toBe("old");
      expect(buffer.peek("/a")).toBe("old");
      buffer.edit("new"); buffer.saved("/a", "old");
      expect(buffer.peek("/a")).toBe("new");
      buffer.load("/b"); buffer.edit("B-only");
      buffer.failed("/a", "old");
      expect(buffer.takePending("/a")).toBe("new");
      expect(buffer.peek("/b")).toBe("B-only");
      buffer.saved("/a", "new");
      expect(buffer.peek("/a")).toBeNull();
    }],
    ["POSIX 字面反斜杠和嵌套目录的未保存草稿不会串仓", () => {
      const buffer = new DraftBuffer();
      const literal = String.raw`/tmp/team\service`;
      const nested = "/tmp/team/service";
      buffer.load(literal); buffer.edit("literal-only");
      buffer.load(nested); buffer.edit("nested-only");
      expect(buffer.peek(literal)).toBe("literal-only");
      expect(buffer.peek(nested)).toBe("nested-only");
    }],
  ]);
}, 4 * STEP_TIMEOUT);
