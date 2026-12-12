import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IDENTITY_DISMISSED_LIMIT,
  dismissIdentityPrompt,
  effectiveIdentity,
  hostMatches,
  identityConfigEntries,
  isBasicEmail,
  leftoverLocalSigning,
  matchProfile,
  signingKeyFailureWarning,
  pathPrefixMatches,
  remoteUrlHost,
  validateIdentityDraft,
} from "../src/lib/identity";
import type { GitConfigSnapshot, IdentityApplyResult, IdentityProfile, IdentityProfilesState } from "../src/lib/types";

const api = vi.hoisted(() => ({
  identityProfilesGet: vi.fn(),
  identityProfilesSet: vi.fn(),
  identityProfileApply: vi.fn(),
  gitConfigList: vi.fn(),
  gitConfigUnset: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({ api, remoteHasCapability: () => true }));

import IdentityProfiles from "../src/lib/components/settings/IdentityProfiles.svelte";
import { toasts } from "../src/lib/toasts.svelte";

function profile(extra: Partial<IdentityProfile> = {}): IdentityProfile {
  return {
    id: "work",
    label: "工作",
    userName: "Ada Work",
    userEmail: "ada@corp.example",
    signingFormat: null,
    signingKey: null,
    signCommits: null,
    rules: [{ kind: "remoteHost", pattern: "*.corp.example" }],
    ...extra,
  };
}

function configEntry(key: string, localValue: string | null, globalValue: string | null = null) {
  const effectiveValue = localValue ?? globalValue;
  return {
    key,
    localValue,
    globalValue,
    effectiveValue,
    source: localValue != null ? ("local" as const) : globalValue != null ? ("global" as const) : ("unset" as const),
  };
}

describe("identity 纯函数", () => {
  it("从各种远程 URL 写法取主机名，本机路径返回 null", () => {
    expect(remoteUrlHost("https://github.com/a/b.git")).toBe("github.com");
    expect(remoteUrlHost("https://ada:token@GitLab.Corp.Example:8443/a/b.git")).toBe("gitlab.corp.example");
    expect(remoteUrlHost("ssh://git@git.corp.example:2222/a/b.git")).toBe("git.corp.example");
    expect(remoteUrlHost("git@github.com:a/b.git")).toBe("github.com");
    expect(remoteUrlHost("ssh://[::1]:22/repo")).toBe("::1");
    expect(remoteUrlHost("C:\\repos\\b")).toBeNull();
    expect(remoteUrlHost("/srv/git/b.git")).toBeNull();
    expect(remoteUrlHost("../b.git")).toBeNull();
    expect(remoteUrlHost("file:///srv/git/b.git")).toBeNull();
  });

  it("主机规则大小写不敏感，通配符命中子域但不命中裸域", () => {
    expect(hostMatches("GitHub.com", "github.com")).toBe(true);
    expect(hostMatches("*.corp.example", "git.corp.example")).toBe(true);
    expect(hostMatches("*.corp.example", "a.b.corp.example")).toBe(true);
    expect(hostMatches("*.corp.example", "corp.example")).toBe(false);
    expect(hostMatches("github.com", "github.com.evil.example")).toBe(false);
  });

  it("路径前缀按路径段匹配，分隔符等价，Windows 路径大小写不敏感，~ 需提供主目录", () => {
    expect(pathPrefixMatches("/work", "/work/app")).toBe(true);
    expect(pathPrefixMatches("/work/", "/work")).toBe(true);
    expect(pathPrefixMatches("/work", "/workspace/app")).toBe(false);
    expect(pathPrefixMatches("D:\\Work", "d:/work/app")).toBe(true);
    expect(pathPrefixMatches("/Work", "/work/app")).toBe(false);
    expect(pathPrefixMatches("~/oss", "/home/ada/oss/x")).toBe(false);
    expect(pathPrefixMatches("~/oss", "/home/ada/oss/x", { homeDir: "/home/ada" })).toBe(true);
  });

  it("matchProfile：本地邮箱已设置、已忽略或无规则命中时不提示；按档案顺序取第一个命中", () => {
    const work = profile();
    const oss = profile({ id: "oss", label: "开源", userEmail: "ada@oss.example", rules: [{ kind: "pathPrefix", pattern: "D:/oss" }, { kind: "remoteHost", pattern: "github.com" }] });
    const remotes = ["git@github.com:ada/x.git"];
    const hit = matchProfile("D:\\oss\\x", remotes, null, [], [work, oss]);
    expect(hit?.profile.id).toBe("oss");
    expect(hit?.rule).toEqual({ kind: "pathPrefix", pattern: "D:/oss" });
    expect(matchProfile("/repo", ["https://git.corp.example/a.git"], "", [], [work, oss])?.profile.id).toBe("work");
    expect(matchProfile("/repo", ["https://git.corp.example/a.git"], "me@x.example", [], [work])).toBeNull();
    expect(matchProfile("D:\\oss\\x", remotes, null, ["d:/oss/x/"], [oss])).toBeNull();
    expect(matchProfile("/repo", ["https://gitlab.com/a.git"], null, [], [work])).toBeNull();
    expect(matchProfile("/repo", [], null, [], [])).toBeNull();
  });

  it("不再提示列表去重并移到末尾，超过上限淘汰最早的", () => {
    const state: IdentityProfilesState = { profiles: [], promptDismissed: ["/a", "/b"] };
    expect(dismissIdentityPrompt(state, "/a/").promptDismissed).toEqual(["/b", "/a"]);
    const full: IdentityProfilesState = { profiles: [], promptDismissed: Array.from({ length: IDENTITY_DISMISSED_LIMIT }, (_, i) => `/r${i}`) };
    const next = dismissIdentityPrompt(full, "/new").promptDismissed;
    expect(next).toHaveLength(IDENTITY_DISMISSED_LIMIT);
    expect(next[0]).toBe("/r1");
    expect(next.at(-1)).toBe("/new");
  });

  it("Windows 路径不再提示去重时大小写不敏感，与匹配一致", () => {
    const state: IdentityProfilesState = { profiles: [], promptDismissed: ["C:/Repos/App", "/srv/A"] };
    expect(dismissIdentityPrompt(state, "c:\\repos\\app\\").promptDismissed).toEqual(["/srv/A", "c:/repos/app"]);
    // POSIX 路径大小写敏感，/srv/a 与 /srv/A 是两个仓库。
    expect(dismissIdentityPrompt(state, "/srv/a").promptDismissed).toEqual(["C:/Repos/App", "/srv/A", "/srv/a"]);
  });

  it("应用后列出档案未覆盖、仍留在 local 配置里的签名设置", () => {
    const entry = (key: string, localValue: string | null) => ({ key, localValue, globalValue: null, effectiveValue: localValue, source: localValue == null ? ("unset" as const) : ("local" as const) });
    const snapshot: GitConfigSnapshot = {
      hasRepo: true,
      entries: [entry("user.email", "ada@corp.example"), entry("gpg.format", "ssh"), entry("user.signingkey", "~/.ssh/old.pub"), entry("commit.gpgsign", null)],
    };
    expect(leftoverLocalSigning(profile(), snapshot)).toEqual([["gpg.format", "ssh"], ["user.signingkey", "~/.ssh/old.pub"]]);
    expect(leftoverLocalSigning(profile({ signingFormat: "ssh", signingKey: "~/.ssh/new.pub" }), snapshot)).toEqual([]);
    expect(leftoverLocalSigning(profile(), null)).toEqual([]);
  });

  it("签名密钥写入失败时提醒可能沿用旧密钥", () => {
    const signer = profile({ signingKey: "NEWKEY", signCommits: true });
    const snapshot: GitConfigSnapshot = { hasRepo: true, entries: [configEntry("user.signingkey", "OLDKEY"), configEntry("commit.gpgsign", "true")] };
    const warning = signingKeyFailureWarning(signer, ["user.signingkey"], snapshot)!;
    expect(warning).toContain("仍会默认签名");
    expect(warning).toContain("旧密钥 OLDKEY");
    expect(warning).toContain("本仓库");
    const globalOnly: GitConfigSnapshot = { hasRepo: true, entries: [configEntry("user.signingkey", null, "GLOBALKEY")] };
    expect(signingKeyFailureWarning(signer, ["user.signingkey"], globalOnly)).toContain("GLOBALKEY（来自全局配置）");
    expect(signingKeyFailureWarning(signer, ["user.signingkey"], { hasRepo: true, entries: [] })).toContain("没有可用的签名密钥");
    expect(signingKeyFailureWarning(signer, ["gpg.format"], snapshot)).toBeNull();
    expect(signingKeyFailureWarning(profile(), ["user.signingkey"], snapshot)).toBeNull();
  });

  it("应用项顺序与后端一致，可选签名字段只在有值时写入", () => {
    expect(identityConfigEntries(profile())).toEqual([["user.name", "Ada Work"], ["user.email", "ada@corp.example"]]);
    expect(identityConfigEntries(profile({ signingFormat: "ssh", signingKey: "~/.ssh/id.pub", signCommits: false }))).toEqual([
      ["user.name", "Ada Work"],
      ["user.email", "ada@corp.example"],
      ["gpg.format", "ssh"],
      ["user.signingkey", "~/.ssh/id.pub"],
      ["commit.gpgsign", "false"],
    ]);
  });

  it("草稿校验与生效身份文案", () => {
    expect(isBasicEmail("a@b.example")).toBe(true);
    expect(isBasicEmail("a@@b")).toBe(false);
    expect(isBasicEmail("a b@c.d")).toBe(false);
    const errors = validateIdentityDraft(profile({ label: " ", userEmail: "bad", rules: [{ kind: "remoteHost", pattern: "https://x" }, { kind: "pathPrefix", pattern: "" }] }));
    expect(Object.keys(errors).sort()).toEqual(["label", "rule-0", "rule-1", "userEmail"]);
    const snapshot: GitConfigSnapshot = {
      hasRepo: true,
      generation: 1,
      entries: [
        { key: "user.name", localValue: null, globalValue: "Ada", effectiveValue: "Ada", source: "global" },
        { key: "user.email", localValue: "ada@corp.example", globalValue: "ada@x.example", effectiveValue: "ada@corp.example", source: "local" },
      ],
    };
    expect(effectiveIdentity(snapshot).label).toBe("Ada <ada@corp.example> · 本仓库");
    expect(effectiveIdentity({ hasRepo: false, entries: [] }).label).toBe("未设置提交身份");
  });
});

describe("IdentityProfiles 档案管理", () => {
  let saved: IdentityProfilesState;

  beforeEach(() => {
    vi.clearAllMocks();
    toasts.clear();
    saved = { profiles: [profile()], promptDismissed: ["/x"] };
    api.identityProfilesGet.mockImplementation(async () => saved);
    api.identityProfilesSet.mockImplementation(async (next: IdentityProfilesState) => {
      saved = next;
      return next;
    });
    api.gitConfigList.mockResolvedValue({ hasRepo: true, generation: 3, entries: [] });
  });

  afterEach(() => cleanup());

  it("新建档案：就地校验后连同规则一起保存", async () => {
    const onChange = vi.fn();
    render(IdentityProfiles, { props: { repoPath: "/repo", repoGeneration: 3, onChange } });
    await screen.findByText("工作");
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-identity-new]")!);
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-identity-save]")!);
    expect(document.querySelector('[data-identity-error="label"]')).toBeTruthy();
    expect(api.identityProfilesSet).not.toHaveBeenCalled();

    await fireEvent.input(screen.getByLabelText(/档案名称/), { target: { value: "开源" } });
    await fireEvent.input(screen.getByLabelText(/提交作者名/), { target: { value: "Ada" } });
    await fireEvent.input(screen.getByLabelText(/提交邮箱/), { target: { value: "not-an-email" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-identity-add-rule="pathPrefix"]')!);
    await fireEvent.input(screen.getByLabelText("第 1 条规则内容"), { target: { value: " D:/oss " } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-identity-save]")!);
    expect(document.querySelector('[data-identity-error="userEmail"]')?.textContent).toContain("邮箱格式不正确");

    await fireEvent.input(screen.getByLabelText(/提交邮箱/), { target: { value: "ada@oss.example" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-identity-save]")!);
    await waitFor(() => expect(api.identityProfilesSet).toHaveBeenCalledTimes(1));
    const sent = api.identityProfilesSet.mock.calls[0][0] as IdentityProfilesState;
    expect(sent.promptDismissed).toEqual(["/x"]);
    expect(sent.profiles).toHaveLength(2);
    expect(sent.profiles[1]).toMatchObject({ label: "开源", userName: "Ada", userEmail: "ada@oss.example", rules: [{ kind: "pathPrefix", pattern: "D:/oss" }] });
    expect(sent.profiles[1].id).toMatch(/^[A-Za-z0-9_-]+$/);
    await waitFor(() => expect(document.querySelector("[data-identity-editor]")).toBeNull());
    expect(onChange).toHaveBeenCalledWith(sent);
  });

  it("后端拒绝（如疑似私钥）时保留编辑器并显示原因", async () => {
    api.identityProfilesSet.mockRejectedValueOnce({ code: "identity_profile_invalid", message: "签名密钥疑似私钥内容，未保存。" });
    render(IdentityProfiles, { props: { repoPath: "/repo", repoGeneration: 3 } });
    await screen.findByText("工作");
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-identity-edit="work"]')!);
    await fireEvent.input(screen.getByLabelText(/签名密钥/), { target: { value: "-----BEGIN OPENSSH PRIVATE KEY-----" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-identity-save]")!);
    await waitFor(() => expect(document.querySelector("[data-identity-save-error]")?.textContent).toContain("疑似私钥"));
    expect(document.querySelector('[data-identity-editor="work"]')).toBeTruthy();
  });

  it("应用到当前仓库：部分失败时分别列出已写入与失败项", async () => {
    const onApplied = vi.fn();
    const onRepoGeneration = vi.fn();
    const result: IdentityApplyResult = {
      generation: 5,
      profileId: "work",
      written: ["user.name", "user.email"],
      failed: [{ key: "gpg.format", code: "config_write_failed", message: "配置文件只读" }],
      config: { hasRepo: true, generation: 5, entries: [] },
    };
    api.identityProfileApply.mockResolvedValue(result);
    render(IdentityProfiles, { props: { repoPath: "/repo", repoGeneration: 3, onApplied, onRepoGeneration, nextId: () => 77 } });
    await screen.findByText("工作");
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-identity-apply="work"]')!);
    await waitFor(() => expect(api.identityProfileApply).toHaveBeenCalledWith("/repo", "work", 3, 77));
    const box = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-identity-apply-result="partial"]');
      if (!found) throw new Error("结果尚未显示");
      return found;
    });
    expect(box.querySelector("[data-identity-written]")?.textContent).toContain("user.name、user.email");
    expect(box.querySelector('[data-identity-failed="gpg.format"]')?.textContent).toContain("配置文件只读");
    expect(onApplied).toHaveBeenCalledWith(result);
    expect(onRepoGeneration).toHaveBeenCalledWith(5);
  });

  it("SSH 远端仓库：按钮、提示与结果注明写入远端仓库的 local 配置，并提醒残留签名设置", async () => {
    const remoteRepo = "ssh://host-1/srv/app";
    const result: IdentityApplyResult = {
      generation: 4,
      profileId: "work",
      written: ["user.name", "user.email"],
      failed: [],
      config: {
        hasRepo: true,
        generation: 4,
        entries: [{ key: "commit.gpgsign", localValue: "true", globalValue: null, effectiveValue: "true", source: "local" }],
      },
    };
    api.identityProfileApply.mockResolvedValue(result);
    render(IdentityProfiles, { props: { repoPath: remoteRepo, repoGeneration: 3, nextId: () => 8 } });
    await screen.findByText("工作");
    expect(document.querySelector("[data-identity-remote-note]")?.textContent).toContain("远端主机");
    const apply = document.querySelector<HTMLButtonElement>('[data-identity-apply="work"]')!;
    expect(apply.textContent).toContain("应用到远端仓库");
    expect(apply.title).toContain("SSH 远端仓库的 local 配置");
    await fireEvent.click(apply);
    await waitFor(() => expect(api.identityProfileApply).toHaveBeenCalledWith(remoteRepo, "work", 3, 8));
    const box = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-identity-apply-result="ok"]');
      if (!found) throw new Error("结果尚未显示");
      return found;
    });
    expect(box.textContent).toContain("写入SSH 远端仓库");
    expect(box.querySelector("[data-identity-result-remote]")).toBeTruthy();
    expect(box.querySelector("[data-identity-leftover-signing]")?.textContent).toContain("commit.gpgsign");
    expect(toasts.items.at(-1)?.message ?? "").toContain("SSH 远端仓库");
  });

  it("应用前发现档案未声明的 local 签名设置：默认保留并明确提示", async () => {
    api.gitConfigList.mockResolvedValue({ hasRepo: true, generation: 3, entries: [configEntry("gpg.format", "ssh"), configEntry("commit.gpgsign", "true")] });
    api.identityProfileApply.mockResolvedValue({
      generation: 5,
      profileId: "work",
      written: ["user.name", "user.email"],
      failed: [],
      config: { hasRepo: true, generation: 5, entries: [configEntry("gpg.format", "ssh"), configEntry("commit.gpgsign", "true")] },
    } satisfies IdentityApplyResult);
    render(IdentityProfiles, { props: { repoPath: "/repo", repoGeneration: 3, nextId: () => 6 } });
    await screen.findByText("工作");
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-identity-apply="work"]')!);
    const confirm = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>("[data-identity-apply-confirm]");
      if (!found) throw new Error("没有应用预览");
      return found;
    });
    expect(api.identityProfileApply).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("将保留现有签名设置：gpg.format=ssh、commit.gpgsign=true");
    expect(confirm.textContent).toContain("保留签名设置");
    await fireEvent.click(confirm);
    await waitFor(() => expect(api.identityProfileApply).toHaveBeenCalledWith("/repo", "work", 3, 6));
    const box = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-identity-apply-result]");
      if (!found) throw new Error("结果尚未显示");
      return found;
    });
    expect(api.gitConfigUnset).not.toHaveBeenCalled();
    expect(box.querySelector("[data-identity-leftover-signing]")?.textContent).toContain("已保留现有签名设置");
  });

  it("勾选同时清除：应用后逐项 unset 残留签名设置并沿用最新 generation", async () => {
    api.gitConfigList.mockResolvedValue({ hasRepo: true, generation: 3, entries: [configEntry("gpg.format", "ssh"), configEntry("user.signingkey", "OLD")] });
    api.identityProfileApply.mockResolvedValue({
      generation: 5,
      profileId: "work",
      written: ["user.name", "user.email"],
      failed: [],
      config: { hasRepo: true, generation: 5, entries: [configEntry("gpg.format", "ssh"), configEntry("user.signingkey", "OLD")] },
    } satisfies IdentityApplyResult);
    api.gitConfigUnset
      .mockResolvedValueOnce({ hasRepo: true, generation: 6, entries: [configEntry("gpg.format", null), configEntry("user.signingkey", "OLD")] })
      .mockRejectedValueOnce({ code: "config_write_failed", message: "配置文件被锁定", generation: 6 });
    const onApplied = vi.fn();
    const onRepoGeneration = vi.fn();
    render(IdentityProfiles, { props: { repoPath: "/repo", repoGeneration: 3, nextId: () => 6, onApplied, onRepoGeneration } });
    await screen.findByText("工作");
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-identity-apply="work"]')!);
    const checkbox = await waitFor(() => {
      const found = document.querySelector<HTMLInputElement>("[data-identity-clear-signing]");
      if (!found) throw new Error("没有清除选项");
      return found;
    });
    await fireEvent.click(checkbox);
    expect(document.body.textContent).toContain("将清除现有签名设置");
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-identity-apply-confirm]")!);
    await waitFor(() => expect(api.gitConfigUnset).toHaveBeenCalledTimes(2));
    expect(api.gitConfigUnset).toHaveBeenNthCalledWith(1, "/repo", "local", "gpg.format", 5, 6);
    expect(api.gitConfigUnset).toHaveBeenNthCalledWith(2, "/repo", "local", "user.signingkey", 6, 6);
    const box = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-identity-apply-result="partial"]');
      if (!found) throw new Error("结果尚未显示");
      return found;
    });
    expect(box.querySelector("[data-identity-cleared]")?.textContent).toContain("gpg.format");
    expect(box.querySelector('[data-identity-clear-failed="user.signingkey"]')?.textContent).toContain("配置文件被锁定");
    expect(box.querySelector("[data-identity-leftover-signing]")?.textContent).toContain("user.signingkey");
    expect(onRepoGeneration).toHaveBeenLastCalledWith(6);
    expect(onApplied.mock.calls[0][0]).toMatchObject({ generation: 6 });
  });

  it("签名密钥写入失败时结果明确提示可能使用旧密钥", async () => {
    saved = { profiles: [profile({ signingFormat: "openpgp", signingKey: "NEWKEY", signCommits: true })], promptDismissed: [] };
    api.gitConfigList.mockResolvedValue({ hasRepo: true, generation: 3, entries: [configEntry("user.signingkey", "OLDKEY")] });
    api.identityProfileApply.mockResolvedValue({
      generation: 5,
      profileId: "work",
      written: ["user.name", "user.email", "gpg.format", "commit.gpgsign"],
      failed: [{ key: "user.signingkey", code: "config_path_missing", message: "路径不存在" }],
      config: { hasRepo: true, generation: 5, entries: [configEntry("user.signingkey", "OLDKEY"), configEntry("commit.gpgsign", "true")] },
    } satisfies IdentityApplyResult);
    render(IdentityProfiles, { props: { repoPath: "/repo", repoGeneration: 3 } });
    await screen.findByText("工作");
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-identity-apply="work"]')!);
    const warning = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-identity-signing-warning]");
      if (!found) throw new Error("没有签名提醒");
      return found;
    });
    expect(document.querySelector("[data-identity-apply-confirm]")).toBeNull();
    expect(warning.textContent).toContain("签名可能使用旧密钥 OLDKEY");
    expect(document.querySelector('[data-identity-apply-result="partial"]')).toBeTruthy();
  });

  it("本机仓库不显示远端说明", async () => {
    render(IdentityProfiles, { props: { repoPath: "/repo", repoGeneration: 3 } });
    await screen.findByText("工作");
    expect(document.querySelector("[data-identity-remote-note]")).toBeNull();
    expect(document.querySelector<HTMLButtonElement>('[data-identity-apply="work"]')!.title).toContain("写入当前仓库的 local 配置");
  });

  it("未打开仓库时应用按钮禁用并说明原因；删除经确认对话框", async () => {
    render(IdentityProfiles, { props: { repoPath: null } });
    await screen.findByText("工作");
    const apply = document.querySelector<HTMLButtonElement>('[data-identity-apply="work"]')!;
    expect(apply.disabled).toBe(true);
    expect(apply.title).toContain("先打开一个仓库");
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-identity-delete="work"]')!);
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-identity-delete-confirm]")!);
    await waitFor(() => expect(api.identityProfilesSet).toHaveBeenCalledWith({ profiles: [], promptDismissed: ["/x"] }));
  });

  it("恢复不再提示的仓库", async () => {
    render(IdentityProfiles, { props: { repoPath: "/repo", repoGeneration: 1 } });
    await screen.findByText("工作");
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-identity-clear-dismissed]")!);
    await waitFor(() => expect(api.identityProfilesSet).toHaveBeenCalledWith({ profiles: [profile()], promptDismissed: [] }));
  });
});
