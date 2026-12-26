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
import SettingsModal from "../src/lib/components/SettingsModal.svelte";

const entry = { host: "git.dev.example.com", url: "http://git.dev.example.com", savedAtMs: 1, tokenConfigured: true };

function show(section: string | null = null, overrides: Record<string, unknown> = {}) {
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
      ...overrides,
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

  it("默认焦点、上下方向键、首尾与回车直达命中的设置，输入法选字不跳转", async () => {
    const onClose = vi.fn();
    const onExperimentalWorkbench = vi.fn();
    show(null, { onClose, onExperimentalWorkbench });
    const search = await screen.findByLabelText("搜索设置");
    expect(document.activeElement).toBe(search);
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("data-settings-nav")).toBe("appearance");
    await fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement?.getAttribute("data-settings-nav")).toBe("update");
    await fireEvent.keyDown(document.activeElement!, { ctrlKey: true, key: "f" });
    expect(document.activeElement).toBe(search);
    await fireEvent.input(search, { target: { value: "工作台" } });
    await fireEvent.compositionStart(search);
    await fireEvent.keyDown(search, { key: "Enter" });
    await fireEvent.keyDown(search, { key: "Escape" });
    expect((search as HTMLInputElement).value).toBe("工作台");
    expect(document.activeElement).toBe(search);
    await fireEvent.compositionEnd(search);
    await fireEvent.keyDown(search, { key: "Enter" });
    const toggle = screen.getByRole("checkbox", { name: "实验性新工作台架构" });
    await waitFor(() => expect(document.activeElement).toBe(toggle));
    expect(toggle.closest("[data-setting-hit=true]")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(onExperimentalWorkbench).not.toHaveBeenCalled();
  });

  it("工作台深链只定位开关，保留当前布局", async () => {
    const onExperimentalWorkbench = vi.fn();
    show("workbench", { onExperimentalWorkbench, experimentalWorkbench: true });
    const toggle = await screen.findByRole("checkbox", { name: "实验性新工作台架构" });
    expect(document.activeElement).toBe(toggle);
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(onExperimentalWorkbench).not.toHaveBeenCalled();
  });

  it("关闭时明确核对自动链接草稿，取消或 Esc 继续编辑时背景仍不可用", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    show("repository", { onClose, repoPath: "/work/demo" });
    await fireEvent.click(await screen.findByRole("button", { name: "添加规则" }));
    const pattern = screen.getByLabelText("匹配模式 1");
    await fireEvent.input(pattern, { target: { value: "ABC-([0-9]+)" } });
    const settings = screen.getByRole("dialog", { name: "设置" });
    await fireEvent.click(within(settings).getByRole("button", { name: "关闭对话框" }));
    const prompt = await screen.findByRole("dialog", { name: "自动链接规则还有未保存的修改" });
    expect(document.activeElement).toBe(within(prompt).getByRole("button", { name: "继续编辑" }));
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(pattern));
    expect(opener.hasAttribute("inert")).toBe(true);
    expect(settings.closest("[inert]")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect((pattern as HTMLInputElement).value).toBe("ABC-([0-9]+)");
    await fireEvent.mouseDown(settings.parentElement!);
    await fireEvent.click(await screen.findByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(opener.hasAttribute("inert")).toBe(false);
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

  it("设置深链支持同名和驼峰分区，聚焦并只显示目标分区", async () => {
    const cases = [["gitConfig", "git-config"], ["runtime", "runtime"]] as const;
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

describe("外观与代码字号调节", () => {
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

  it("外观分区提供「实验性新工作台架构」开关、说明、搜索命中与写入在途禁用原因", async () => {
    const onExperimentalWorkbench = vi.fn();
    const view = render(SettingsModal, {
      props: {
        theme: "dark",
        git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
        disabled: false,
        experimentalWorkbench: false,
        onExperimentalWorkbench,
        onClose: vi.fn(),
        onTheme: vi.fn(),
        onRedetect: vi.fn(),
        onChooseGit: vi.fn(),
        onClearGit: vi.fn(),
      } as never,
    });

    const toggle = (await screen.findByRole("checkbox", { name: "实验性新工作台架构" })) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    expect(document.querySelector("[data-experimental-workbench-state]")?.textContent?.trim()).toBe("默认关闭");
    expect(document.querySelector("[data-settings-experimental-workbench]")?.textContent).toContain("多仓库标签栏");
    expect(document.querySelector("[data-settings-experimental-workbench]")?.textContent).toContain("宽画布图谱");

    // 点击受控开关：通知外壳开启，未收到新 prop 前维持受控值。
    await fireEvent.click(toggle);
    expect(onExperimentalWorkbench).toHaveBeenCalledWith(true);
    expect(toggle.checked).toBe(false);

    // 宿主持久化并更新 prop 后状态同步为已开启。
    await view.rerender({ experimentalWorkbench: true } as never);
    expect(toggle.checked).toBe(true);
    expect(document.querySelector("[data-experimental-workbench-state]")?.textContent?.trim()).toBe("已开启");

    await fireEvent.click(toggle);
    expect(onExperimentalWorkbench).toHaveBeenCalledWith(false);

    // 写入在途（disabled=true）时禁止切换并就地说明原因。
    await view.rerender({ disabled: true, experimentalWorkbench: true } as never);
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toContain("写入操作");
    expect(document.querySelector("[data-experimental-workbench-blocked]")?.textContent).toContain("写入操作");

    // 宿主显式传入自定义禁用原因时优先展示该原因。
    await view.rerender({
      disabled: false,
      experimentalWorkbench: true,
      experimentalWorkbenchBlockedReason: "请先完成正在进行的合并操作后再切换。",
    } as never);
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe("请先完成正在进行的合并操作后再切换。");
    expect(document.querySelector("[data-experimental-workbench-blocked]")?.textContent).toContain("正在进行的合并操作");

    // 搜索关键词命中外观分区。
    for (const term of ["实验性", "宽画布", "标签栏"]) {
      await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: term } });
      expect(document.querySelector<HTMLElement>('[data-settings-section="appearance"]')!.hidden).toBe(false);
    }
  });

  it("R9 次级设置组件消除未定义令牌、错用单行 .input 的 textarea 与不可达媒体查询", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const readComp = (rel: string) => readFileSync(path.resolve(__dirname, "../src/lib/components", rel), "utf8");

    const autolink = readComp("settings/AutolinkSettings.svelte");
    expect(autolink).not.toContain("--radius-md");
    expect(autolink).not.toContain("--surface-1");
    expect(autolink).not.toContain("@media (max-width: 720px)");
    expect(autolink).toContain("@container modal-body (max-width: 720px)");
    expect(autolink).toMatch(/type="checkbox"\s+class="checkbox"/);

    const extTools = readComp("settings/ExternalToolsSettings.svelte");
    expect(extTools).not.toMatch(/<textarea[^>]*class="input\b/);
    expect(extTools).toMatch(/<textarea[^>]*class="textarea\b/);

    const gitConfig = readComp("settings/GitConfigSettings.svelte");
    expect(gitConfig).not.toMatch(/z-index:\s*1\s*;/);
    expect(gitConfig).toContain("z-index: var(--z-sticky)");

    const identity = readComp("settings/IdentityProfiles.svelte");
    expect(identity).toMatch(/type="checkbox"\s+class="checkbox"/);

    const settings = readComp("SettingsModal.svelte");
    expect(settings).not.toContain("@media (max-width: 760px)");
    expect(settings).toContain("@container modal-body (max-width: 760px)");
  });
});
