import { afterEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";
import { markdownLinkKind, safeImageDataUrl } from "../src/lib/markdown/links";
import { resolveDocumentLink } from "../src/lib/document-session.svelte";
import { MAX_AUTOLINK_PATTERN_LENGTH, validateAutolinkRule, validateAutolinkUrl } from "../src/lib/autolinks";

const openDocumentUrl = vi.hoisted(() => vi.fn(async (_url: string): Promise<void> => undefined));

vi.mock("../src/lib/api", () => ({
  api: { openDocumentUrl },
}));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("URL 与文档路径的安全边界表", async () => {
  await runSteps([
    ...["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "//example.com/x", "C:\\secret", "https://user:secret@example.com/x", "java\nscript:x", "\u0000bad"].map((url): Step => [
      `阻止 ${JSON.stringify(url)}`,
      () => {
        expect(markdownLinkKind(url)).toBe("blocked");
      },
    ]),
    ["区分仓库相对链接、锚点与显式远程资源", () => {
      expect(markdownLinkKind("../中文 文档.md#标题")).toBe("local");
      expect(markdownLinkKind("#中文标题")).toBe("anchor");
      expect(markdownLinkKind("https://example.com/a.png")).toBe("remote");
    }],
    ["只接收受限图片 data URL，不接收资源加载回调里的外部地址或 HTML", () => {
      expect(safeImageDataUrl("https://example.com/a.png")).toBeNull();
      expect(safeImageDataUrl("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
      expect(safeImageDataUrl("data:image/svg+xml,<svg onload='x'></svg>")).toBeNull();
      expect(safeImageDataUrl("data:image/png;base64,YWJj")).toBe("data:image/png;base64,YWJj");
    }],
    ["越界、元数据、绝对路径与危险协议一律拒绝", () => {
      for (const href of ["../../../etc/passwd", "/etc/passwd", "C:/Windows/win.ini", ".git/config", "sub/../.git/HEAD", "a\\b.md", "javascript:alert(1)", "file:///tmp/x.md", "data:text/html,x", ""]) {
        expect(resolveDocumentLink("docs/guide/start.md", href).kind, href).toBe("blocked");
      }
      // 编码后的分隔符与父目录分量仍会被拒绝：解码后再检查。
      expect(resolveDocumentLink("docs/a.md", "..%2F..%2Fout.md").kind).toBe("blocked");
      expect(resolveDocumentLink("docs/a.md", "%2E%2E/%2E%2E/out.md").kind).toBe("blocked");
      expect(resolveDocumentLink("docs/a.md", "sub%5Cfile.md").kind).toBe("blocked");
      expect(resolveDocumentLink("docs/a.md", "#%E0%A4%A").kind).toBe("blocked");
    }],
    ["严格拦截非 HTTP(S) URL 模板、凭据 URL、控制字符、超长模式与 ReDoS 正则", () => {
      // URL 协议与安全校验
      expect(validateAutolinkRule({ pattern: "#", urlTemplate: "javascript:alert(1)" }).valid).toBe(false);
      expect(validateAutolinkRule({ pattern: "#", urlTemplate: "file:///etc/passwd?{num}" }).valid).toBe(false);
      expect(validateAutolinkRule({ pattern: "#", urlTemplate: "data:text/html,{num}" }).valid).toBe(false);
      expect(validateAutolinkRule({ pattern: "#", urlTemplate: "https://user:secret@example.com/{num}" }).valid).toBe(false);
      expect(validateAutolinkRule({ pattern: "#", urlTemplate: "https://example.com/\n{num}" }).valid).toBe(false);
      expect(validateAutolinkUrl("https://example.com/issues/1")).toBeNull();
      expect(validateAutolinkUrl("http://localhost:3000/issues/1")).toBeNull();

      // 长度与非法正则校验
      expect(
        validateAutolinkRule({
          pattern: "A".repeat(MAX_AUTOLINK_PATTERN_LENGTH + 1),
          urlTemplate: "https://example.com/{num}",
        }).valid,
      ).toBe(false);
      expect(validateAutolinkRule({ pattern: "[unclosed", urlTemplate: "https://example.com/{num}" }).valid).toBe(false);
      expect(validateAutolinkRule({ pattern: "a*", urlTemplate: "https://example.com/{num}" }).valid).toBe(false);

      // ReDoS 构造拦截
      const redosPatterns = [
        "(a+)+",
        "(?:a+)+",
        "(a*)*",
        "([a-z]+)+$",
        "(a|aa)+",
        "(\\w+\\s?)+",
        "(\\w+)\\1",
        "(?=a+)a+",
        "a{1,500}",
        "a++",
      ];
      for (const pattern of redosPatterns) {
        const check = validateAutolinkRule({ pattern, urlTemplate: "https://example.com/{0}" });
        expect(check.valid, `pattern should be rejected: ${pattern}`).toBe(false);
        expect(check.patternError).toBeTruthy();
      }

      // 合法正则通过
      expect(
        validateAutolinkRule({
          pattern: "(?:PROJ|BUG)-(\\d{1,8})",
          urlTemplate: "https://tracker.example.com/browse/{0}",
        }),
      ).toMatchObject({ valid: true, mode: "regex", patternError: null, urlTemplateError: null });
    }],
  ]);
}, 12 * STEP_TIMEOUT);
