import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitConfigEntry, GitConfigListAll, GitConfigScope, GitConfigSnapshot } from "../src/lib/types";
import { pickMenu } from "./select-menu-helpers";

const api = vi.hoisted(() => ({
  gitConfigList: vi.fn(),
  gitConfigSet: vi.fn(),
  gitConfigUnset: vi.fn(),
  gitConfigListAll: vi.fn(),
}));
const remoteHasCapability = vi.hoisted(() => vi.fn(() => true));
const pickFile = vi.hoisted(() => vi.fn());
const pickDirectory = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({ api, remoteHasCapability, pickFile, pickDirectory }));

import GitConfigSettings, {
  GIT_CONFIG_FIELDS,
  gitConfigValueError,
  shortenConfigOrigin,
} from "../src/lib/components/settings/GitConfigSettings.svelte";
import { remoteRepositoryKey } from "../src/lib/remote-worktree";
import { toasts } from "../src/lib/toasts.svelte";

const REPO = "/work/app";

type Values = Partial<Record<string, { local?: string | null; global?: string | null; system?: string | null }>>;

function makeSnapshot(values: Values = {}, generation = 5, keys: readonly string[] = GIT_CONFIG_FIELDS.map((field) => field.key)): GitConfigSnapshot {
  const entries: GitConfigEntry[] = keys.map((key) => {
    const v = values[key] ?? {};
    const localValue = v.local ?? null;
    const globalValue = v.global ?? null;
    const systemValue = v.system ?? null;
    const source = localValue !== null ? "local" : globalValue !== null ? "global" : systemValue !== null ? "system" : "unset";
    const effectiveValue = localValue ?? globalValue ?? systemValue;
    return {
      key,
      localValue,
      globalValue,
      systemValue,
      effectiveValue,
      source,
      origins: {
        local: localValue !== null ? ".git/config" : null,
        global: globalValue !== null ? "C:/Users/ada/.gitconfig" : null,
        system: systemValue !== null ? "C:/Program Files/Git/etc/gitconfig" : null,
      },
    } satisfies GitConfigEntry;
  });
  return { hasRepo: true, generation, entries };
}

const BASE: Values = {
  "user.name": { global: "Ada" },
  "user.email": { local: "ada@repo.example", global: "ada@global.example" },
  "user.signingkey": { local: "ABCDEF" },
  "core.autocrlf": { system: "true" },
  "core.editor": { global: "vim" },
};

function row(key: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-git-config-key="${key}"]`);
  if (!found) throw new Error(`没有配置行 ${key}`);
  return found;
}

function input(key: string): HTMLInputElement {
  return document.getElementById(`git-config-${key}`) as HTMLInputElement;
}

async function renderLoaded(props: Record<string, unknown> = {}) {
  const view = render(GitConfigSettings, { props: { repoPath: REPO, repoGeneration: 5, nextId: () => 9, ...props } });
  await waitFor(() => expect(document.querySelector('[data-git-config-key="user.email"]')).toBeTruthy());
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  toasts.clear();
  remoteHasCapability.mockReturnValue(true);
  api.gitConfigList.mockResolvedValue(makeSnapshot(BASE));
  let generation = 5;
  api.gitConfigSet.mockImplementation(async (_path: string | null, scope: GitConfigScope, key: string, value: string) => {
    generation += 1;
    return makeSnapshot({ ...BASE, [key]: { ...BASE[key], [scope]: value } }, generation);
  });
  api.gitConfigUnset.mockImplementation(async (_path: string | null, scope: GitConfigScope, key: string) => {
    generation += 1;
    return makeSnapshot({ ...BASE, [key]: { ...BASE[key], [scope]: null } }, generation);
  });
});

afterEach(() => cleanup());

describe("GitConfigSettings 分组、来源与作用域", () => {
  it("按分组展示全部白名单键，徽标说明值来自哪里，并显示来源文件与系统值", async () => {
    await renderLoaded();
    expect(api.gitConfigList).toHaveBeenCalledWith(REPO, 5, 9);
    const groups = [...document.querySelectorAll<HTMLElement>("[data-git-config-group]")].map((node) => node.dataset.gitConfigGroup);
    expect(groups).toEqual(["identity", "commit", "signing", "sync", "merge", "core"]);
    expect(document.querySelectorAll("[data-git-config-key]")).toHaveLength(20);

    expect(row("user.email").querySelector("[data-git-config-source]")?.textContent).toBe("此值来自：本仓库");
    expect(row("user.name").querySelector("[data-git-config-source]")?.textContent).toBe("此值来自：全局");
    expect(row("core.autocrlf").querySelector("[data-git-config-source]")?.textContent).toBe("此值来自：系统");
    expect(row("push.followTags").querySelector("[data-git-config-source]")?.textContent).toBe("未设置");
    expect(row("user.name").querySelector("[data-git-config-origin]")?.textContent).toContain("~/.gitconfig");
    expect(row("core.autocrlf").querySelector("[data-git-config-origin]")?.textContent).toContain("C:/Program Files/Git/etc/gitconfig");
    expect(input("user.email").value).toBe("ada@repo.example");
  });

  it("全局作用域编辑且当前仓库有本地值时显示覆盖警示", async () => {
    await renderLoaded();
    expect(document.querySelector("[data-git-config-override]")).toBeNull();
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-git-config-scope="global"]')!);
    expect(row("user.email").querySelector("[data-git-config-override]")?.textContent).toContain("修改全局不影响本仓库");
    expect(row("user.name").querySelector("[data-git-config-override]")).toBeNull();
    expect(input("user.email").value).toBe("ada@global.example");
  });

  it("没有仓库时只能编辑全局配置", async () => {
    api.gitConfigList.mockResolvedValue({ ...makeSnapshot(BASE, 0), hasRepo: false, generation: null });
    render(GitConfigSettings, { props: { repoPath: null } });
    await waitFor(() => expect(document.querySelector('[data-git-config-key="user.email"]')).toBeTruthy());
    const local = document.querySelector<HTMLButtonElement>('[data-git-config-scope="local"]')!;
    expect(local.disabled).toBe(true);
    expect(local.title).toContain("先打开一个仓库");
    expect(document.querySelector('[data-git-config-scope="global"]')?.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("GitConfigSettings 统一保存、撤销与空值", () => {
  it("多项修改进草稿，逐项撤销后「保存全部修改」按顺序写入设值、清除与空值", async () => {
    const onDirtyChange = vi.fn();
    const onRepoGeneration = vi.fn();
    await renderLoaded({ onDirtyChange, onRepoGeneration });

    await fireEvent.input(input("user.name"), { target: { value: "Ada Repo" } });
    await pickMenu("拉取整合策略（pull.rebase）", "merges");
    await fireEvent.click(row("user.signingkey").querySelector<HTMLButtonElement>("[data-git-config-unset]")!);
    expect(row("user.signingkey").querySelector('[data-git-config-pending="unset"]')).toBeTruthy();
    await fireEvent.click(row("push.followTags").querySelector<HTMLButtonElement>("[data-git-config-empty]")!);
    expect(row("push.followTags").querySelector('[data-git-config-pending="empty"]')).toBeTruthy();
    await fireEvent.input(input("core.editor"), { target: { value: "code --wait" } });

    expect(document.querySelector("[data-git-config-savebar]")?.textContent).toContain("5 项修改未保存");
    expect(onDirtyChange).toHaveBeenLastCalledWith(5);
    expect(row("user.name").querySelector("[data-git-config-dirty]")).toBeTruthy();

    // 逐项撤销：恢复已保存的值
    await fireEvent.click(row("core.editor").querySelector<HTMLButtonElement>("[data-git-config-revert]")!);
    expect(input("core.editor").value).toBe("");
    expect(document.querySelector("[data-git-config-savebar]")?.textContent).toContain("4 项修改未保存");

    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-git-config-save-all]")!);
    await waitFor(() => expect(document.querySelector("[data-git-config-savebar]")).toBeNull());
    expect(api.gitConfigSet.mock.calls.map((call) => call.slice(0, 4))).toEqual([
      [REPO, "local", "user.name", "Ada Repo"],
      [REPO, "local", "pull.rebase", "merges"],
      [REPO, "local", "push.followTags", ""],
    ]);
    // 按配置表顺序逐项写入，generation 随每次写入推进
    expect(api.gitConfigSet.mock.calls.map((call) => call[4])).toEqual([5, 7, 8]);
    expect(api.gitConfigUnset).toHaveBeenCalledWith(REPO, "local", "user.signingkey", 6, 9);
    expect(onRepoGeneration).toHaveBeenLastCalledWith(9);
    expect(onDirtyChange).toHaveBeenLastCalledWith(0);
    expect(toasts.items.at(-1)?.message).toContain("已保存 4 项");
  });

  it("不允许空值的键禁用「设为空值」；改回原值等于没改", async () => {
    await renderLoaded();
    const empty = row("gpg.format").querySelector<HTMLButtonElement>("[data-git-config-empty]")!;
    expect(empty.disabled).toBe(true);
    expect(empty.title).toContain("不能设为空值");
    // 与后端 CONFIG_KEYS 一致：init.defaultBranch 不允许空值，前端就地拦下而不是等后端拒绝。
    expect(row("init.defaultBranch").querySelector<HTMLButtonElement>("[data-git-config-empty]")!.disabled).toBe(true);
    await fireEvent.input(input("user.email"), { target: { value: "x@repo.example" } });
    expect(document.querySelector("[data-git-config-savebar]")).toBeTruthy();
    await fireEvent.input(input("user.email"), { target: { value: "ada@repo.example" } });
    expect(document.querySelector("[data-git-config-savebar]")).toBeNull();
  });

  it("草稿按作用域分别保留，切换作用域不丢失", async () => {
    await renderLoaded();
    await fireEvent.input(input("user.name"), { target: { value: "Local Ada" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-git-config-scope="global"]')!);
    expect(input("user.name").value).toBe("Ada");
    expect(document.querySelector("[data-git-config-savebar]")?.textContent).toContain("其中 1 项在当前仓库作用域");
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-git-config-scope="local"]')!);
    expect(input("user.name").value).toBe("Local Ada");
  });
});

describe("GitConfigSettings 校验提示", () => {
  it("邮箱格式错误就地显示且不写入", async () => {
    await renderLoaded();
    await fireEvent.input(input("user.email"), { target: { value: "not-an-email" } });
    expect(row("user.email").querySelector("[data-git-config-error]")?.textContent).toContain("邮箱格式不正确");
    expect(input("user.email").getAttribute("aria-invalid")).toBe("true");
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-git-config-save-all]")!);
    await waitFor(() => expect(document.querySelector('[data-git-config-message="error"]')).toBeTruthy());
    expect(api.gitConfigSet).not.toHaveBeenCalled();
    expect(row("user.email").querySelector("[data-git-config-dirty]")).toBeTruthy();
  });

  it("路径不存在时就地提示，可仍然保存；其他项照常写入", async () => {
    api.gitConfigSet.mockImplementation(async (_p: string | null, scope: GitConfigScope, key: string, value: string, _g: number, _r: number, allow?: boolean) => {
      if (key === "core.hooksPath" && !allow) throw { code: "config_path_missing", message: "core.hooksPath 指向的路径不存在：missing-hooks。可以确认后仍然保存。" };
      return makeSnapshot({ ...BASE, [key]: { [scope]: value } }, 6);
    });
    await renderLoaded();
    await fireEvent.input(input("core.hooksPath"), { target: { value: "missing-hooks" } });
    await fireEvent.input(input("user.name"), { target: { value: "Ada Repo" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-git-config-save-all]")!);
    const error = await waitFor(() => {
      const found = row("core.hooksPath").querySelector<HTMLElement>("[data-git-config-error]");
      if (!found) throw new Error("没有错误提示");
      return found;
    });
    expect(error.textContent).toContain("路径不存在");
    expect(document.querySelector('[data-git-config-message="error"]')?.textContent).toContain("已保存 1 项，1 项未保存");
    expect(row("user.name").querySelector("[data-git-config-dirty]")).toBeNull();

    await fireEvent.click(row("core.hooksPath").querySelector<HTMLButtonElement>("[data-git-config-force]")!);
    await waitFor(() => expect(api.gitConfigSet).toHaveBeenLastCalledWith(REPO, "local", "core.hooksPath", "missing-hooks", 6, 9, true));
    await waitFor(() => expect(row("core.hooksPath").querySelector("[data-git-config-error]")).toBeNull());
  });

  it("就地校验函数覆盖布尔、空值与换行", () => {
    const field = (key: string) => GIT_CONFIG_FIELDS.find((item) => item.key === key)!;
    expect(gitConfigValueError(field("push.followTags"), "maybe")).toContain("true 或 false");
    expect(gitConfigValueError(field("push.followTags"), "Yes")).toBeNull();
    expect(gitConfigValueError(field("gpg.program"), "")).toContain("不能设为空值");
    expect(gitConfigValueError(field("core.editor"), "a\nb")).toContain("换行");
    expect(shortenConfigOrigin("/home/ada/.config/git/config")).toBe("~/.config/git/config");
    expect(shortenConfigOrigin("C:\\Users\\ada\\.gitconfig")).toBe("~/.gitconfig");
    expect(shortenConfigOrigin("/etc/gitconfig")).toBe("/etc/gitconfig");
  });
});

describe("GitConfigSettings 离开提示", () => {
  it("没有未保存修改时直接放行；有修改时确认放弃或留下", async () => {
    const { component } = await renderLoaded();
    const settings = component as unknown as { confirmLeave: () => Promise<boolean>; hasUnsavedChanges: () => boolean };
    await expect(settings.confirmLeave()).resolves.toBe(true);

    await fireEvent.input(input("user.name"), { target: { value: "Ada Repo" } });
    expect(settings.hasUnsavedChanges()).toBe(true);
    let stay = settings.confirmLeave();
    await fireEvent.click(await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>("[data-git-config-leave-stay]");
      if (!found) throw new Error("没有离开提示");
      return found;
    }));
    await expect(stay).resolves.toBe(false);
    expect(settings.hasUnsavedChanges()).toBe(true);

    stay = settings.confirmLeave();
    await fireEvent.click(await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>("[data-git-config-leave-discard]");
      if (!found) throw new Error("没有离开提示");
      return found;
    }));
    await expect(stay).resolves.toBe(true);
    expect(settings.hasUnsavedChanges()).toBe(false);
    expect(input("user.name").value).toBe("");
    expect(api.gitConfigSet).not.toHaveBeenCalled();
  });

  it("离开前可以保存全部修改后再离开", async () => {
    const { component } = await renderLoaded();
    const settings = component as unknown as { confirmLeave: () => Promise<boolean> };
    await fireEvent.input(input("user.name"), { target: { value: "Ada Repo" } });
    const leave = settings.confirmLeave();
    const secondary = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "保存全部修改" && !button.hasAttribute("data-git-config-save-all"),
      );
      if (!found) throw new Error("没有离开提示");
      return found;
    });
    await fireEvent.click(secondary);
    await expect(leave).resolves.toBe(true);
    expect(api.gitConfigSet).toHaveBeenCalledWith(REPO, "local", "user.name", "Ada Repo", 5, 9, false);
  });

  it("写入被占用时离开提示不提供保存，只说明原因并允许放弃或留下", async () => {
    const { component, rerender } = await renderLoaded();
    const settings = component as unknown as { confirmLeave: () => Promise<boolean> };
    await fireEvent.input(input("user.name"), { target: { value: "Ada Repo" } });
    await rerender({ disabled: true });
    const leave = settings.confirmLeave();
    const stay = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>("[data-git-config-leave-stay]");
      if (!found) throw new Error("没有离开提示");
      return found;
    });
    const dialog = stay.closest<HTMLElement>("[role=dialog], [role=alertdialog]") ?? document.body;
    expect([...dialog.querySelectorAll("button")].some((button) => button.textContent?.trim() === "保存全部修改")).toBe(false);
    expect(dialog.textContent).toContain("暂时不能保存");
    expect(dialog.textContent).not.toContain("原因见对应配置项");
    await fireEvent.click(stay);
    await expect(leave).resolves.toBe(false);
    expect(api.gitConfigSet).not.toHaveBeenCalled();
  });
});

describe("GitConfigSettings 全部配置视图", () => {
  const ALL: GitConfigListAll = {
    hasRepo: true,
    generation: 5,
    entries: [
      { key: "credential.helper", value: "••••", scope: "system", origin: "C:/Program Files/Git/etc/gitconfig", redacted: true, editable: false },
      { key: "remote.origin.url", value: "https://github.com/a/b.git", scope: "local", origin: ".git/config", redacted: false, editable: false },
      { key: "core.editor", value: "vim", scope: "global", origin: "C:/Users/ada/.gitconfig", redacted: false, editable: true },
    ],
  };

  it("只读显示脱敏值，白名单键可跳回上方编辑并切到对应作用域", async () => {
    api.gitConfigListAll.mockResolvedValue(ALL);
    await renderLoaded();
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-git-config-view="all"]')!);
    await waitFor(() => expect(document.querySelector('[data-git-config-all-key="credential.helper"]')).toBeTruthy());
    expect(api.gitConfigListAll).toHaveBeenCalledWith(REPO, 5, 9);
    const secret = document.querySelector<HTMLElement>('[data-git-config-all-key="credential.helper"]')!;
    expect(secret.hasAttribute("data-redacted")).toBe(true);
    expect(secret.textContent).toContain("••••");
    expect(secret.querySelector("[data-git-config-jump]")).toBeNull();
    expect(document.querySelector("[data-git-config-all] input:not([type=search]), [data-git-config-all] textarea")).toBeNull();

    await fireEvent.input(screen.getByLabelText("筛选全部配置"), { target: { value: "remote" } });
    expect(document.querySelectorAll("[data-git-config-all-key]")).toHaveLength(1);
    await fireEvent.input(screen.getByLabelText("筛选全部配置"), { target: { value: "" } });

    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-git-config-jump="core.editor"]')!);
    await waitFor(() => expect(document.activeElement).toBe(input("core.editor")));
    expect(document.querySelector('[data-git-config-scope="global"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(input("core.editor").value).toBe("vim");
  });

  it("读取失败显示错误与重试", async () => {
    api.gitConfigListAll.mockRejectedValueOnce({ code: "config_read_failed", message: "无法读取仓库的全部 Git 配置。" }).mockResolvedValueOnce(ALL);
    await renderLoaded();
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-git-config-view="all"]')!);
    await screen.findByText("无法读取仓库的全部 Git 配置。");
    await fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    await waitFor(() => expect(document.querySelector('[data-git-config-all-key="core.editor"]')).toBeTruthy());
  });
});

describe("GitConfigSettings 远端旧组件", () => {
  it("缺少 gitConfigListAll 时全部配置入口禁用并提示升级；旧组件不认识的新键禁用编辑", async () => {
    remoteHasCapability.mockReturnValue(false);
    const oldKeys = ["user.name", "user.email", "commit.gpgsign", "gpg.format", "user.signingkey", "commit.template", "core.autocrlf", "pull.rebase"];
    api.gitConfigList.mockResolvedValue(makeSnapshot(BASE, 3, oldKeys));
    const key = remoteRepositoryKey("host-1", "/srv/app");
    render(GitConfigSettings, { props: { repoPath: key, repoGeneration: 3 } });
    await waitFor(() => expect(document.querySelector('[data-git-config-key="user.email"]')).toBeTruthy());

    const allTab = document.querySelector<HTMLButtonElement>('[data-git-config-view="all"]')!;
    expect(allTab.getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(allTab);
    expect(api.gitConfigListAll).not.toHaveBeenCalled();
    expect(document.querySelector("[data-git-config-all]")).toBeNull();

    expect(input("core.editor").disabled).toBe(true);
    expect(input("core.editor").title).toContain("升级远端组件");
    expect(input("user.name").disabled).toBe(false);
    // 远端仓库不提供本机路径选择器
    expect(row("commit.template").textContent).not.toContain("选择文件");
  });
});
