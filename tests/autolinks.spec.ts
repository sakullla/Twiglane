import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_AUTOLINK_PATTERN_LENGTH,
  applyAutolinks,
  buildAutolinkRenderRuns,
  createAutolinkRuleFromPreset,
  previewAutolinkRule,
  suggestAutolinkPresets,
  validateAutolinkRule,
  validateAutolinkUrl,
  type AutolinkRule,
} from "../src/lib/autolinks";
import { toasts } from "../src/lib/toasts.svelte";

const openDocumentUrl = vi.hoisted(() => vi.fn(async (_url: string): Promise<void> => undefined));

vi.mock("../src/lib/api", () => ({
  api: { openDocumentUrl },
}));

import AutolinkText from "../src/lib/components/AutolinkText.svelte";

describe("autolinks：自动链接规则校验与匹配引擎", () => {
  it("支持前缀简写（#、PROJ-）并正确处理词边界，避免误匹配单词中间或普通 URL 锚点", () => {
    const rules: AutolinkRule[] = [
      { id: "gh", pattern: "#", urlTemplate: "https://github.com/acme/app/issues/{num}", enabled: true },
      { id: "jira", pattern: "PROJ-", urlTemplate: "https://tracker.example.com/browse/PROJ-{id}", enabled: true },
    ];

    const segments = applyAutolinks(
      "fix: PROJ-42 timeout (#123), 修复#99, ignore foo#77 https://a.com/#88 MYPROJ-12 PROJ-5abc",
      rules,
    );

    const links = segments.filter((seg) => seg.kind === "link");
    expect(links).toEqual([
      {
        kind: "link",
        text: "PROJ-42",
        url: "https://tracker.example.com/browse/PROJ-42",
        ruleId: "jira",
      },
      {
        kind: "link",
        text: "#123",
        url: "https://github.com/acme/app/issues/123",
        ruleId: "gh",
      },
      {
        kind: "link",
        text: "#99",
        url: "https://github.com/acme/app/issues/99",
        ruleId: "gh",
      },
    ]);
    expect(segments.map((seg) => seg.text).join("")).toBe(
      "fix: PROJ-42 timeout (#123), 修复#99, ignore foo#77 https://a.com/#88 MYPROJ-12 PROJ-5abc",
    );
  });

  it("支持受限正则捕获组（{0}/{1}/{2}/{num}）并对捕获值做百分号编码", () => {
    const rules: AutolinkRule[] = [
      {
        id: "r1",
        pattern: "PROJ-(\\d+)",
        urlTemplate: "https://tracker.example.com/browse/PROJ-{1}?ref={0}",
        enabled: true,
      },
      {
        id: "r2",
        pattern: "KEY:([A-Za-z0-9_/#?]+)",
        urlTemplate: "https://tracker.example.com/item/{1}",
        enabled: true,
      },
    ];

    const segs1 = applyAutolinks("fix: PROJ-42 timeout", rules);
    expect(segs1).toEqual([
      { kind: "text", text: "fix: " },
      {
        kind: "link",
        text: "PROJ-42",
        url: "https://tracker.example.com/browse/PROJ-42?ref=PROJ-42",
        ruleId: "r1",
      },
      { kind: "text", text: " timeout" },
    ]);

    const segs2 = applyAutolinks("see KEY:a/b?c#d", rules);
    expect(segs2[1]).toEqual({
      kind: "link",
      text: "KEY:a/b?c#d",
      url: "https://tracker.example.com/item/a%2Fb%3Fc%23d",
      ruleId: "r2",
    });
  });

  it("严格拦截非 HTTP(S) URL 模板、凭据 URL、控制字符、超长模式与 ReDoS 正则", () => {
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
  });

  it("禁用或非法规则不影响正常纯文本渲染，重叠匹配按规则顺序稳定消歧", () => {
    const rules: AutolinkRule[] = [
      { id: "bad", pattern: "(a+)+", urlTemplate: "https://example.com/{0}", enabled: true },
      { id: "bad-url", pattern: "#", urlTemplate: "javascript:alert({num})", enabled: true },
      { id: "off", pattern: "#", urlTemplate: "https://github.com/a/b/issues/{num}", enabled: false },
    ];
    expect(applyAutolinks("fix #123 aaaaa", rules)).toEqual([{ kind: "text", text: "fix #123 aaaaa" }]);

    const overlapping: AutolinkRule[] = [
      { id: "first", pattern: "PROJ-(\\d+)", urlTemplate: "https://first.example.com/{1}", enabled: true },
      { id: "second", pattern: "PROJ-(\\d+)", urlTemplate: "https://second.example.com/{1}", enabled: true },
    ];
    const segs = applyAutolinks("PROJ-7", overlapping);
    expect(segs).toEqual([
      { kind: "link", text: "PROJ-7", url: "https://first.example.com/7", ruleId: "first" },
    ]);

    // previewAutolinkRule 忽略 enabled 直接预览
    const preview = previewAutolinkRule(
      { pattern: "#", urlTemplate: "https://github.com/a/b/issues/{num}" },
      "closes #7",
    );
    expect(preview).toEqual([
      { kind: "text", text: "closes " },
      { kind: "link", text: "#7", url: "https://github.com/a/b/issues/7", ruleId: "__preview__" },
    ]);
  });

  it("从 GitHub / GitLab / Gitea（含自托管 HTTP(S) 与 SSH）远程 URL 推导推荐预设并剥离凭据", () => {
    const presets = suggestAutolinkPresets([
      "https://alice:ghp_secret@github.com/acme/twiglane.git",
      "git@github.com:acme/twiglane.git",
      "https://gitlab.corp.example.com:8443/team/sub/service.git",
      "ssh://git@gitea.example.org:2222/org/tool.git",
      "http://gitea.local:3000/dev/demo.git",
      "file:///tmp/local-repo",
      "/local/path/repo",
    ]);

    expect(presets.map((p) => ({ provider: p.provider, pattern: p.pattern, urlTemplate: p.urlTemplate }))).toEqual([
      {
        provider: "github",
        pattern: "#",
        urlTemplate: "https://github.com/acme/twiglane/issues/{num}",
      },
      {
        provider: "gitlab",
        pattern: "#",
        urlTemplate: "https://gitlab.corp.example.com:8443/team/sub/service/-/issues/{num}",
      },
      {
        provider: "gitlab",
        pattern: "!",
        urlTemplate: "https://gitlab.corp.example.com:8443/team/sub/service/-/merge_requests/{num}",
      },
      {
        provider: "gitea",
        pattern: "#",
        urlTemplate: "https://gitea.example.org/org/tool/issues/{num}",
      },
      {
        provider: "gitea",
        pattern: "#",
        urlTemplate: "http://gitea.local:3000/dev/demo/issues/{num}",
      },
    ]);

    // 凭据绝不出现在任何推荐 URL 模板中。
    for (const preset of presets) {
      expect(preset.urlTemplate).not.toContain("alice");
      expect(preset.urlTemplate).not.toContain("ghp_secret");
    }

    const rule = createAutolinkRuleFromPreset(presets[0], "preset-1");
    expect(rule).toMatchObject({
      id: "preset-1",
      pattern: "#",
      urlTemplate: "https://github.com/acme/twiglane/issues/{num}",
      enabled: true,
    });
  });

  it("buildAutolinkRenderRuns 正确融合自动链接与跨边界搜索高亮", () => {
    const rules: AutolinkRule[] = [
      { id: "r1", pattern: "PROJ-", urlTemplate: "https://tracker.example.com/browse/PROJ-{num}", enabled: true },
    ];
    const runs = buildAutolinkRenderRuns("fix PROJ-42 timeout", rules, "fix PROJ");
    expect(runs).toEqual([
      { kind: "text", parts: [{ text: "fix ", hit: true }] },
      {
        kind: "link",
        text: "PROJ-42",
        url: "https://tracker.example.com/browse/PROJ-42",
        ruleId: "r1",
        parts: [
          { text: "PROJ", hit: true },
          { text: "-42", hit: false },
        ],
      },
      { kind: "text", parts: [{ text: " timeout", hit: false }] },
    ]);
  });
});

describe("AutolinkText.svelte：只读外链渲染与安全打开", () => {
  beforeEach(() => {
    openDocumentUrl.mockReset();
    openDocumentUrl.mockResolvedValue(undefined);
    toasts.clear();
  });

  afterEach(() => {
    document.body.innerHTML = "";
    toasts.clear();
  });

  it("渲染匹配外链并与搜索高亮共存，点击调用 api.openDocumentUrl 且阻止冒泡", async () => {
    const rules: AutolinkRule[] = [
      { id: "jira", pattern: "PROJ-(\\d+)", urlTemplate: "https://tracker.example.com/browse/PROJ-{1}", enabled: true },
    ];

    const host = document.createElement("div");
    const parentClick = vi.fn();
    const parentMouseDown = vi.fn();
    host.addEventListener("click", parentClick);
    host.addEventListener("mousedown", parentMouseDown);
    document.body.appendChild(host);

    render(AutolinkText, {
      target: host,
      props: {
        text: "fix: PROJ-42 timeout",
        rules,
        query: "42",
      },
    });

    const link = host.querySelector("a.autolink") as HTMLAnchorElement;
    expect(link).toBeTruthy();
    expect(link.getAttribute("href")).toBe("https://tracker.example.com/browse/PROJ-42");
    expect(link.getAttribute("title")).toBe("https://tracker.example.com/browse/PROJ-42");
    expect(link.textContent).toBe("PROJ-42");
    expect(link.querySelector("mark")?.textContent).toBe("42");

    await fireEvent.mouseDown(link);
    await fireEvent.click(link);

    expect(parentMouseDown).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
    expect(openDocumentUrl).toHaveBeenCalledExactlyOnceWith("https://tracker.example.com/browse/PROJ-42");
  });

  it("打开链接失败时通过 toasts.error 提示真实原因", async () => {
    openDocumentUrl.mockRejectedValueOnce({ code: "open_failed", message: "系统浏览器未响应" });
    const rules: AutolinkRule[] = [
      { id: "gh", pattern: "#", urlTemplate: "https://github.com/acme/app/issues/{num}", enabled: true },
    ];

    const { container } = render(AutolinkText, {
      props: {
        text: "closes #101",
        rules,
      },
    });

    const link = container.querySelector("a.autolink") as HTMLAnchorElement;
    await fireEvent.click(link);

    await waitFor(() => {
      expect(toasts.items.some((item) => item.tone === "error" && item.message.includes("系统浏览器未响应"))).toBe(true);
    });
  });

  it("无启用规则时回退为纯文本且保留搜索高亮", () => {
    const { container } = render(AutolinkText, {
      props: {
        text: "fix: PROJ-42 timeout",
        rules: [{ id: "off", pattern: "PROJ-", urlTemplate: "https://example.com/{num}", enabled: false }],
        query: "timeout",
      },
    });

    expect(container.querySelector("a.autolink")).toBeNull();
    expect(container.querySelector("mark")?.textContent).toBe("timeout");
    expect(container.textContent).toBe("fix: PROJ-42 timeout");
  });

  it("键盘 Enter 触发外链打开并阻止冒泡，且 props 更新后打开最新目标地址", async () => {
    const rules: AutolinkRule[] = [
      { id: "gh", pattern: "#", urlTemplate: "https://github.com/acme/app/issues/{num}", enabled: true },
    ];
    const host = document.createElement("div");
    const parentKeyDown = vi.fn();
    host.addEventListener("keydown", parentKeyDown);
    document.body.appendChild(host);

    const view = render(AutolinkText, {
      target: host,
      props: { text: "see #10", rules },
    });

    const link1 = host.querySelector("a.autolink") as HTMLAnchorElement;
    await fireEvent.keyDown(link1, { key: "Enter" });
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(openDocumentUrl).toHaveBeenLastCalledWith("https://github.com/acme/app/issues/10");

    await view.rerender({ text: "see #20", rules });
    const link2 = host.querySelector("a.autolink") as HTMLAnchorElement;
    await fireEvent.click(link2);
    expect(openDocumentUrl).toHaveBeenLastCalledWith("https://github.com/acme/app/issues/20");
  });
});
