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

describe("设置分区目录与聚焦架构", () => {
  it("侧栏按 3 个心智分组列出全部 11 个分区，默认仅展示当前聚焦分区", async () => {
    show();
    const nav = await screen.findByRole("navigation", { name: "设置分区" });
    expect(within(nav).getAllByRole("button").map((button) => button.textContent?.trim())).toEqual([
      "外观", "快捷键", "仓库", "Git 配置", "身份档案", "外部工具", "合并请求", "终端", "远程 SSH", "运行环境", "应用更新",
    ]);

    const groups = [...nav.querySelectorAll<HTMLElement>("[data-settings-nav-group]")].map((group) => ({
      id: group.dataset.settingsNavGroup,
      label: group.getAttribute("aria-label"),
      items: within(group).getAllByRole("button").map((button) => button.textContent?.trim()),
    }));
    expect(groups).toEqual([
      { id: "general", label: "通用", items: ["外观", "快捷键"] },
      { id: "repo", label: "仓库与 Git", items: ["仓库", "Git 配置", "身份档案", "外部工具"] },
      { id: "environment", label: "集成与环境", items: ["合并请求", "终端", "远程 SSH", "运行环境", "应用更新"] },
    ]);

    // 默认聚焦外观分区，其余 10 个分区均 hidden。
    const allSections = [...document.querySelectorAll<HTMLElement>("[data-settings-section]")];
    expect(allSections).toHaveLength(11);
    expect(allSections.filter((node) => !node.hidden).map((node) => node.dataset.settingsSection)).toEqual(["appearance"]);

    // 点击侧栏切换到「仓库」分区，聚焦态随之切换。
    await fireEvent.click(within(nav).getByRole("button", { name: "仓库" }));
    expect(within(nav).getByRole("button", { name: "仓库" }).getAttribute("aria-current")).toBe("true");
    expect(allSections.filter((node) => !node.hidden).map((node) => node.dataset.settingsSection)).toEqual(["repository"]);
  });

  it("搜索可跨分组聚合展示全部命中分区，一键清空回归聚焦单分区态", async () => {
    show();
    const nav = await screen.findByRole("navigation", { name: "设置分区" });

    // 搜索 git 跨「仓库与 Git」「集成与环境」聚合命中多个分区。
    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "git" } });
    await waitFor(() => expect(document.querySelector('[data-settings-search-banner]')).toBeTruthy());
    const shownIds = [...document.querySelectorAll<HTMLElement>("[data-settings-section]")]
      .filter((node) => !node.hidden)
      .map((node) => node.dataset.settingsSection);
    expect(shownIds).toEqual(["git-config", "change-request", "runtime"]);
    expect(document.querySelector<HTMLElement>('[data-settings-section="appearance"]')!.hidden).toBe(true);

    // 窄化搜索 gitlab 仅命中合并请求分区。
    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "gitlab" } });
    await waitFor(() => expect(within(nav).getAllByRole("button")).toHaveLength(1));
    expect(document.querySelector<HTMLElement>('[data-settings-section="change-request"]')!.hidden).toBe(false);
    expect(document.querySelector<HTMLElement>('[data-settings-section="appearance"]')!.hidden).toBe(true);

    // 点击搜索条一键清空，回归默认聚焦态（仅外观分区可见），且焦点回到搜索输入框。
    const searchInput = screen.getByLabelText("搜索设置");
    const banner = document.querySelector<HTMLElement>("[data-settings-search-banner]")!;
    await fireEvent.click(within(banner).getByRole("button", { name: "清空搜索" }));
    await waitFor(() => expect(within(nav).getAllByRole("button")).toHaveLength(11));
    expect(document.querySelector("[data-settings-search-banner]")).toBeNull();
    expect(document.activeElement).toBe(searchInput);
    expect(
      [...document.querySelectorAll<HTMLElement>("[data-settings-section]")]
        .filter((node) => !node.hidden)
        .map((node) => node.dataset.settingsSection),
    ).toEqual(["appearance"]);
  });

  it("所有外部 section 深链入参准确落到目标分区、隐藏其余分区并聚焦", async () => {
    const cases: [string, string][] = [
      ["appearance", "appearance"],
      ["shortcuts", "shortcuts"],
      ["gitConfig", "git-config"],
      ["externalTools", "external-tools"],
      ["changeRequest", "change-request"],
      ["terminal", "terminal"],
      ["runtime", "runtime"],
      ["update", "update"],
    ];

    for (const [propSection, domId] of cases) {
      show(propSection);
      const target = document.querySelector<HTMLElement>(`[data-settings-section="${domId}"]`)!;
      expect(target, `section=${propSection} 应存在`).toBeTruthy();
      expect(target.hidden, `section=${propSection} 应可见`).toBe(false);
      const visibleIds = [...document.querySelectorAll<HTMLElement>("[data-settings-section]")]
        .filter((node) => !node.hidden)
        .map((node) => node.dataset.settingsSection);
      expect(visibleIds, `section=${propSection} 应仅展示目标分区`).toEqual([domId]);
      expect(
        document.querySelector<HTMLElement>(`[data-settings-nav="${domId}"]`)?.getAttribute("aria-current"),
        `section=${propSection} 对应导航应激活`,
      ).toBe("true");
      await waitFor(() => expect(target.contains(document.activeElement), `section=${propSection} 应聚焦`).toBe(true));
      cleanup();
    }
  });

  it("搜索没有匹配时就地给出清空入口，点击清空或搜索框内清除按钮均可恢复", async () => {
    show();
    const nav = await screen.findByRole("navigation", { name: "设置分区" });
    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "不存在的设置" } });
    const empty = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(".settings-empty.large");
      expect(found?.textContent).toContain("没有匹配「不存在的设置」的设置");
      return found!;
    });
    await waitFor(() => expect(within(nav).queryAllByRole("button")).toHaveLength(0));

    const searchInput = screen.getByLabelText("搜索设置");
    await fireEvent.click(within(empty).getByRole("button", { name: "清空搜索" }));
    await waitFor(() => expect(within(nav).getAllByRole("button")).toHaveLength(11));
    expect(document.querySelector(".settings-empty.large")).toBeNull();
    expect(document.activeElement).toBe(searchInput);

    // 搜索框内嵌清空按钮同样一键回归聚焦态，且焦点保留在搜索输入框。
    await fireEvent.input(searchInput, { target: { value: "终端" } });
    const inlineClear = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-settings-search-clear]");
      expect(btn).toBeTruthy();
      return btn!;
    });
    await fireEvent.click(inlineClear);
    await waitFor(() => expect(within(nav).getAllByRole("button")).toHaveLength(11));
    expect(document.activeElement).toBe(searchInput);
    expect(document.querySelector<HTMLElement>('[data-settings-section="appearance"]')!.hidden).toBe(false);
    expect(document.querySelector<HTMLElement>('[data-settings-section="terminal"]')!.hidden).toBe(true);
  });

  it("Git 配置与外部工具分区去除工程实现黑话", async () => {
    show("gitConfig");
    const gitSection = document.querySelector<HTMLElement>('[data-settings-section="git-config"]')!;
    expect(gitSection.textContent).not.toContain("通过参数数组调用 git config");
    expect(gitSection.textContent).not.toContain("--local");
    expect(gitSection.textContent).not.toContain("--global");
    cleanup();

    show("externalTools");
    const extSection = document.querySelector<HTMLElement>('[data-settings-section="external-tools"]')!;
    expect(extSection.textContent).not.toContain("零 shell 启动");
    expect(extSection.textContent).not.toContain("不经 shell 分词");
    expect(extSection.textContent).not.toContain("自由 shell 片段");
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
    const nav = await screen.findByRole("navigation", { name: "设置分区" });
    await fireEvent.click(within(nav).getByRole("button", { name: "仓库" }));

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

  it("仓库分区提供历史右键菜单模式（折叠 / 平铺），默认折叠、写锁期间可切换并支持关键词搜索", async () => {
    const onHistoryMenuMode = vi.fn();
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
        onHistoryMenuMode,
      } as never,
    });
    const nav = await screen.findByRole("navigation", { name: "设置分区" });
    await fireEvent.click(within(nav).getByRole("button", { name: "仓库" }));

    const group = await screen.findByRole("group", { name: "历史右键菜单模式" });
    expect(group.closest('[data-settings-section="repository"]')).toBeTruthy();
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["折叠", "平铺"]);
    expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "false"]);

    // 不是 Git 写入：写锁期间也可以改。
    await fireEvent.click(within(group).getByRole("button", { name: "平铺" }));
    expect(onHistoryMenuMode).toHaveBeenCalledWith("flat");

    await view.rerender({ historyMenuMode: "flat" } as never);
    expect(within(group).getByRole("button", { name: "折叠" }).getAttribute("aria-pressed")).toBe("false");
    expect(within(group).getByRole("button", { name: "平铺" }).getAttribute("aria-pressed")).toBe("true");

    await fireEvent.click(within(group).getByRole("button", { name: "折叠" }));
    expect(onHistoryMenuMode).toHaveBeenCalledWith("nested");

    for (const term of ["右键菜单", "平铺", "折叠"]) {
      await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: term } });
      await waitFor(() =>
        expect(document.querySelector<HTMLElement>('[data-settings-section="repository"]')!.hidden).toBe(false),
      );
    }
  });
});

describe("记住的自建 GitLab 实例", () => {
  it("列出实例，删除时可以选择是否连同令牌删除", async () => {
    mocks.deleteChangeRequestInstance.mockResolvedValue([]);
    show("changeRequest");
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
    show("changeRequest");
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
