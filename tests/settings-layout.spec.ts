import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* ------------------------------------------------------------------ *
 * 设置：左侧分区目录 + 搜索收窄；「合并请求」分区管理记住的自建 GitLab 实例。
 * ------------------------------------------------------------------ */

const mocks = vi.hoisted(() => ({
  remoteSshSettings: vi.fn(),
  changeRequestInstances: vi.fn(),
  saveChangeRequestInstance: vi.fn(),
  deleteChangeRequestInstance: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks,
  appVersion: () => Promise.resolve("0.3.48"),
  pickFile: vi.fn(),
}));

import { CODE_FONT_DEFAULT, CODE_FONT_MAX, CODE_FONT_MIN, CODE_PREFS_STORAGE_KEY, codePrefs, resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { ICONS } from "../src/lib/icons";
import SettingsModal from "../src/lib/components/SettingsModal.svelte";

const entry = { host: "git.dev.example.com", url: "http://git.dev.example.com", savedAtMs: 1, tokenConfigured: true };

function show(section: string | null = null) {
  return render(SettingsModal, {
    props: {
      theme: "dark",
      git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
      disabled: false,
      section,
      onClose: vi.fn(),
      onTheme: vi.fn(),
      onRedetect: vi.fn(),
      onChooseGit: vi.fn(),
      onClearGit: vi.fn(),
    } as never,
  });
}

beforeEach(() => {
  localStorage.clear();
  resetCodePrefs();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.remoteSshSettings.mockResolvedValue({ enabled: false, targets: [] });
  mocks.changeRequestInstances.mockResolvedValue([entry]);
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("设置分区目录", () => {
  it("目录列出全部分区，搜索只留下匹配的分区", async () => {
    show();
    const nav = await screen.findByRole("navigation", { name: "设置分区" });
    expect(within(nav).getAllByRole("button").map((button) => button.textContent?.trim())).toEqual([
      "外观", "快捷键", "仓库", "Git 配置", "外部工具", "合并请求", "终端", "远程 SSH", "运行环境", "应用更新",
    ]);
    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "gitlab" } });
    await waitFor(() => expect(within(nav).getAllByRole("button")).toHaveLength(1));
    expect(document.querySelector<HTMLElement>('[data-settings-section="change-request"]')!.hidden).toBe(false);
    expect(document.querySelector<HTMLElement>('[data-settings-section="appearance"]')!.hidden).toBe(true);
  });

  it("section=changeRequest 时首焦点落在合并请求分区", async () => {
    show("changeRequest");
    const section = document.querySelector<HTMLElement>('[data-settings-section="change-request"]')!;
    await waitFor(() => expect(section.contains(document.activeElement)).toBe(true));
  });

  it("section=gitConfig 与 section=externalTools 时首焦点落在对应分区", async () => {
    show("gitConfig");
    const gitSection = document.querySelector<HTMLElement>('[data-settings-section="git-config"]')!;
    await waitFor(() => expect(gitSection.contains(document.activeElement)).toBe(true));
    cleanup();

    show("externalTools");
    const extSection = document.querySelector<HTMLElement>('[data-settings-section="external-tools"]')!;
    await waitFor(() => expect(extSection.contains(document.activeElement)).toBe(true));
  });

  it("搜索没有匹配时就地给出清空入口：设置里的搜索框没有清空按钮，不能让人回去逐字删", async () => {
    show();
    const nav = await screen.findByRole("navigation", { name: "设置分区" });
    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "不存在的设置" } });
    const empty = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(".settings-empty.large");
      expect(found?.textContent).toContain("没有匹配「不存在的设置」的设置");
      return found!;
    });
    await waitFor(() => expect(within(nav).queryAllByRole("button")).toHaveLength(0));

    await fireEvent.click(within(empty).getByRole("button", { name: "清空搜索" }));
    await waitFor(() => expect(within(nav).getAllByRole("button")).toHaveLength(10));
    expect(document.querySelector(".settings-empty.large")).toBeNull();
  });
});

describe("同步：后台自动获取", () => {
  it("仓库分区的「同步」分组提供 关闭/5/10/15/30/60 分钟，默认关闭，点选后交给外壳保存", async () => {
    const onAutoFetch = vi.fn();
    const view = render(SettingsModal, {
      props: {
        theme: "dark",
        git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
        disabled: true,
        onClose: vi.fn(),
        onTheme: vi.fn(),
        onRedetect: vi.fn(),
        onChooseGit: vi.fn(),
        onClearGit: vi.fn(),
        onAutoFetch,
      } as never,
    });
    const group = await screen.findByRole("group", { name: "后台自动获取" });
    expect(group.closest('[data-settings-section="repository"]')).toBeTruthy();
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["关闭", "5 分钟", "10 分钟", "15 分钟", "30 分钟", "60 分钟"]);
    expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "false", "false", "false", "false", "false"]);
    // 不是 Git 写入：写锁期间也可以改。
    await fireEvent.click(within(group).getByRole("button", { name: "15 分钟" }));
    expect(onAutoFetch).toHaveBeenCalledWith(15);
    await view.rerender({ autoFetchMinutes: 15 } as never);
    expect(within(group).getByRole("button", { name: "15 分钟" }).getAttribute("aria-pressed")).toBe("true");

    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "自动获取" } });
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-settings-section="repository"]')!.hidden).toBe(false));
  });
});

describe("记住的自建 GitLab 实例", () => {
  it("列出实例，删除时可以选择是否连同令牌删除", async () => {
    mocks.deleteChangeRequestInstance.mockResolvedValue([]);
    show();
    const list = await screen.findByRole("list", { name: "记住的 GitLab 实例" });
    expect(list.textContent).toContain("git.dev.example.com");
    expect(list.textContent).toContain("令牌已保存");

    await fireEvent.click(within(list).getByRole("button", { name: "删除 git.dev.example.com" }));
    await fireEvent.click(within(list).getByRole("button", { name: "连同令牌删除" }));
    await waitFor(() => expect(mocks.deleteChangeRequestInstance).toHaveBeenCalledWith("git.dev.example.com", true));
    await waitFor(() => expect(screen.queryByRole("list", { name: "记住的 GitLab 实例" })).toBeNull());
  });

  it("可以手动添加实例", async () => {
    mocks.changeRequestInstances.mockResolvedValue([]);
    mocks.saveChangeRequestInstance.mockResolvedValue([entry]);
    show();
    await fireEvent.click(await screen.findByRole("button", { name: "添加实例" }));
    await fireEvent.input(screen.getByLabelText(/远程主机名/), { target: { value: "git.dev.example.com" } });
    await fireEvent.input(screen.getByLabelText(/实例地址/), { target: { value: "http://git.dev.example.com" } });
    await fireEvent.click(screen.getByRole("button", { name: "保存实例" }));
    await waitFor(() => expect(mocks.saveChangeRequestInstance).toHaveBeenCalledWith("git.dev.example.com", "http://git.dev.example.com"));
    expect(await screen.findByRole("list", { name: "记住的 GitLab 实例" })).toBeTruthy();
  });
});

describe("外观：跟随系统图标与代码字号调节", () => {
  it("跟随系统主题按钮使用 monitor 图标（与标题栏一致）", async () => {
    show();
    const systemButton = await screen.findByRole("button", { name: "跟随系统" });
    const paths = [...systemButton.querySelectorAll("svg path")].map((node) => node.getAttribute("d"));
    expect(paths).toEqual([...ICONS.monitor]);
  });

  it("支持代码与差异字号步进调节、边界保护、恢复默认、持久化与 CSS 变量同步", async () => {
    show();
    const stepper = await screen.findByRole("group", { name: "代码与差异字号" });
    const dec = within(stepper).getByRole("button", { name: "减小代码字号" }) as HTMLButtonElement;
    const inc = within(stepper).getByRole("button", { name: "增大代码字号" }) as HTMLButtonElement;
    const reset = within(stepper).getByRole("button", { name: "恢复默认" }) as HTMLButtonElement;
    const output = stepper.querySelector("output")!;

    expect(output.textContent?.trim()).toBe(`${CODE_FONT_DEFAULT} px`);
    expect(reset.disabled).toBe(true);

    // 增大 2 次到 14px，验证持久化与 CSS 变量同步。
    await fireEvent.click(inc);
    await fireEvent.click(inc);
    expect(codePrefs.fontSize).toBe(14);
    expect(output.textContent?.trim()).toBe("14 px");
    expect(reset.disabled).toBe(false);
    expect(JSON.parse(localStorage.getItem(CODE_PREFS_STORAGE_KEY) ?? "{}").fontSize).toBe(14);
    expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("14px");
    expect(document.documentElement.style.getPropertyValue("--diff-row-height")).toBe("21px");
    expect(document.documentElement.style.getPropertyValue("--code-row-height")).toBe("23px");

    // 恢复默认回到 12px 且按钮重新禁用。
    await fireEvent.click(reset);
    expect(codePrefs.fontSize).toBe(CODE_FONT_DEFAULT);
    expect(output.textContent?.trim()).toBe(`${CODE_FONT_DEFAULT} px`);
    expect(reset.disabled).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("12px");

    // 步进到下限与上限时按钮正确禁用。
    for (let i = CODE_FONT_DEFAULT; i > CODE_FONT_MIN; i -= 1) await fireEvent.click(dec);
    expect(codePrefs.fontSize).toBe(CODE_FONT_MIN);
    expect(dec.disabled).toBe(true);
    for (let i = CODE_FONT_MIN; i < CODE_FONT_MAX; i += 1) await fireEvent.click(inc);
    expect(codePrefs.fontSize).toBe(CODE_FONT_MAX);
    expect(inc.disabled).toBe(true);

    // 搜索「字号」可命中外观分区。
    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "字号" } });
    expect(document.querySelector<HTMLElement>('[data-settings-section="appearance"]')!.hidden).toBe(false);
  });
});
