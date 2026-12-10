import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RepoSwitcher from "../src/lib/components/RepoSwitcher.svelte";
import SettingsModal from "../src/lib/components/SettingsModal.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";
import Welcome from "../src/lib/components/Welcome.svelte";
import { shortcutCommand } from "../src/lib/shortcuts";
import type { RecentRepo, RepoSummary } from "../src/lib/types";
import { displayPath, hueOf, repoBadgeLetter, repoBadgeLetters, statusMark } from "../src/lib/ui";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  setPullIntegration: vi.fn(),
  setBranchGroups: vi.fn(),
  setFilesView: vi.fn(),
  setTagsView: vi.fn(),
  setTagSort: vi.fn(),
  setHistoryMenuMode: vi.fn(),
  setTheme: vi.fn(),
  setPanelWidths: vi.fn(),
  openRepository: vi.fn(),
  mergeSession: vi.fn(),
  refreshStatus: vi.fn(),
  cancelReads: vi.fn(),
  loadDiff: vi.fn(),
  commitChanges: vi.fn(),
  measureProbe: vi.fn(),
  measureSample: vi.fn(),
  measureFinish: vi.fn(),
  measureWait: vi.fn(),
  listenEvent: vi.fn(),
  pickDirectory: vi.fn(),
  pickFile: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: { ...mocks },
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";

afterEach(() => {
  cleanup();
});

const webPath = "/work/kite-web";
const apiPath = "/work/kite-api";

function repo(name: string, path: string, openedAtMs = 1): RecentRepo {
  return { name, path, openedAtMs };
}

const pair = [repo("kite-web", webPath, 2), repo("kite-api", apiPath, 1)];

function badges(root: ParentNode = document): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(".repo-badge")];
}

function badgeText(root: ParentNode = document): string[] {
  return badges(root).map((node) => node.textContent?.trim() ?? "");
}

function emptySnapshot() {
  return {
    generation: 1,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: null,
      ahead: 0,
      behind: 0,
      liveRemoteChecked: false,
      remoteCheckedAtMs: null,
      remoteCheckStale: false,
    },
    files: [],
  };
}

describe("仓库徽标文字", () => {
  it("每个名称相对其余名称取区分字符，单独名称取首字符，空名是问号", () => {
    expect(repoBadgeLetters(["kite-web"])).toEqual(["K"]);
    expect(repoBadgeLetters(["kite-web", "kite-api"])).toEqual(["W", "A"]);
    expect(repoBadgeLetters(["Kite-web", "kite-api"])).toEqual(["W", "A"]);
    expect(repoBadgeLetters(["docs", "kite-web", "kite-api"])).toEqual(["D", "W", "A"]);
    expect(repoBadgeLetters(["kite-api", "docs", "Kite-web"])).toEqual(["A", "D", "W"]);
    expect(repoBadgeLetters(["docs", "", "kite-web", "kite-api"])).toEqual(["D", "?", "W", "A"]);
    expect(repoBadgeLetters(["kite-web", "kite-api", ""])).toEqual(["W", "A", "?"]);
    expect(repoBadgeLetters([""])).toEqual(["?"]);
    expect(repoBadgeLetters(["   "])).toEqual(["?"]);
    expect(repoBadgeLetters(["demo", "demo"])).toEqual(["D", "D"]);
    expect(repoBadgeLetters(["app", "apple"])).toEqual(["A", "L"]);
    expect(repoBadgeLetter("kite-api", ["docs", "kite-web", "kite-api"])).toBe("A");
    expect(repoBadgeLetter("kite-web", ["kite-web", "kite-api"])).toBe("W");
  });

  it("忽略大小写与前导符号，重复项和 Unicode 大写扩展都保留原字符边界", () => {
    const names = ["..ßab", "ßac", "ssab", "ßAB", "🐙", "🐙X", "🐙x", " "];
    const letters = ["B", "C", "S", "B", "🐙", "X", "X", "?"];
    expect(repoBadgeLetters(names)).toEqual(letters);
    expect(names.map((name) => repoBadgeLetter(name, names))).toEqual(letters);
    expect(repoBadgeLetter("ßad", names)).toBe("D");
  });

  it("颜色只由路径决定，同一路径反复计算不变", () => {
    expect(hueOf(webPath)).toBe(hueOf(webPath));
    expect(hueOf(webPath)).not.toBe(hueOf(apiPath));
  });

  it("文件行状态字母仍是状态，不是仓库徽标", () => {
    expect(statusMark("未跟踪")).toEqual({ letter: "U", tone: "st-new" });
    expect(statusMark("新增").letter).toBe("A");
    expect(statusMark("修改").letter).toBe("M");
    expect(statusMark("删除").letter).toBe("D");
    expect(statusMark("冲突").letter).toBe("!");
  });

  it("欢迎页同时显示 kite-web 与 kite-api 时徽标分别是 W 和 A，颜色跟路径走", () => {
    const { container } = render(Welcome, {
      props: { recent: pair, disabled: false, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen: () => {} },
    });
    expect(badgeText(container)).toEqual(["W", "A"]);
    const nodes = badges(container);
    expect(nodes[0].getAttribute("style")).toContain(String(hueOf(webPath)));
    expect(nodes[1].getAttribute("style")).toContain(String(hueOf(apiPath)));
  });

  it("欢迎页只有一个名称时取首字符，空名称是问号", () => {
    const { container } = render(Welcome, {
      props: {
        recent: [repo("kite-web", webPath), repo("", "/work/empty")],
        disabled: false,
        onAdd: () => {},
        onClone: () => {},
        onCreate: () => {},
        onOpen: () => {},
      },
    });
    expect(badgeText(container)).toEqual(["K", "?"]);
  });

  it("欢迎页还有其它仓库时，kite-web 与 kite-api 仍是 W 和 A", () => {
    const { container } = render(Welcome, {
      props: {
        recent: [repo("docs", "/work/docs", 3), ...pair],
        disabled: false,
        onAdd: () => {},
        onClone: () => {},
        onCreate: () => {},
        onOpen: () => {},
      },
    });
    expect(badgeText(container)).toEqual(["D", "W", "A"]);
    expect(badges(container)[1].getAttribute("style")).toContain(String(hueOf(webPath)));
    expect(badges(container)[2].getAttribute("style")).toContain(String(hueOf(apiPath)));
  });

  it("仓库切换用当前可见名称区分，滤成一个时回到首字符", async () => {
    const anchor = document.createElement("button");
    document.body.append(anchor);
    const { container } = render(RepoSwitcher, {
      props: {
        anchor,
        repos: pair,
        currentPath: webPath,
        blockedReason: null,
        actionReason: null,
        onSelect: () => {},
        onForget: () => {},
        onCopyPath: () => {},
        onContextMenu: () => {},
        onCommand: () => {},
        onClose: () => {},
      } as never,
    });
    expect(badgeText(container)).toEqual(["W", "A"]);
    expect(badges(container)[0].getAttribute("style")).toContain(String(hueOf(webPath)));
    await fireEvent.input(screen.getByRole("combobox", { name: "搜索仓库名称、路径、分支或 worktree" }), { target: { value: "kite-web" } });
    expect(badgeText(container)).toEqual(["K"]);
    await fireEvent.input(screen.getByRole("combobox", { name: "搜索仓库名称、路径、分支或 worktree" }), { target: { value: "" } });
    const withDocs = render(RepoSwitcher, {
      props: {
        anchor,
        repos: [repo("docs", "/work/docs", 3), ...pair],
        currentPath: webPath,
        blockedReason: null,
        actionReason: null,
        onSelect: () => {},
        onForget: () => {},
        onCopyPath: () => {},
        onContextMenu: () => {},
        onCommand: () => {},
        onClose: () => {},
      } as never,
    });
    expect(badgeText(withDocs.container)).toEqual(["D", "W", "A"]);
  });

  it("标题栏使用同时可见的仓库名，只有当前仓库时取首字符", () => {
    const summary: RepoSummary = { name: "kite-web", path: webPath };
    const props = {
      repo: summary,
      branch: "main",
      theme: "dark" as const,
      onPalette: () => {},
      onRepo: () => {},
      onBranch: () => {},
      onFetch: () => {},
      onPull: () => {},
      onPush: () => {},
      onRemote: () => {},
      onTheme: () => {},
      onSettings: () => {},
    };
    const alone = render(TitleBar, { props });
    expect(badgeText(alone.container)).toEqual(["K"]);
    expect(badges(alone.container)[0].getAttribute("style")).toContain(String(hueOf(webPath)));
    alone.unmount();

    const together = render(TitleBar, { props: { ...props, repoNames: ["kite-web", "kite-api"] } });
    expect(badgeText(together.container)).toEqual(["W"]);
    expect(badges(together.container)[0].getAttribute("style")).toContain(String(hueOf(webPath)));
    together.unmount();

    const amongDocs = render(TitleBar, { props: { ...props, repoNames: ["docs", "kite-web", "kite-api"] } });
    expect(badgeText(amongDocs.container)).toEqual(["W"]);
    expect(badges(amongDocs.container)[0].getAttribute("style")).toContain(String(hueOf(webPath)));
  });
});

describe("设置里的拉取方式与分支分组", () => {
  function open(overrides: Record<string, unknown> = {}) {
    return render(SettingsModal, {
      props: {
        theme: "dark",
        git: null,
        disabled: false,
        onClose: () => {},
        onTheme: () => {},
        onRedetect: () => {},
        onChooseGit: () => {},
        onClearGit: () => {},
        ...overrides,
      },
    });
  }

  it("缺省是合并且分组开启，两项都可以改", async () => {
    const onPullIntegration = vi.fn();
    const onBranchGroups = vi.fn();
    open({ onPullIntegration, onBranchGroups });
    const dialog = await screen.findByRole("dialog");
    expect(within(screen.getByRole("group", { name: "外观" })).getAllByRole("button")[0]).toBe(document.activeElement);
    await fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
    const pull = screen.getByRole("group", { name: "分叉时的拉取" });
    expect(within(pull).getByRole("button", { name: "合并" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(pull).getByRole("button", { name: "变基" }).getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByRole("checkbox", { name: /按斜杠分组分支/ }) as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(within(pull).getByRole("button", { name: "变基" }));
    expect(onPullIntegration).toHaveBeenCalledWith("rebase");
    await fireEvent.click(screen.getByRole("checkbox", { name: /按斜杠分组分支/ }));
    expect(onBranchGroups).toHaveBeenCalledWith(false);
  });

  it("已保存的变基和关闭分组会显示出来", async () => {
    open({ pullIntegration: "rebase", branchGroups: false });
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
    const pull = screen.getByRole("group", { name: "分叉时的拉取" });
    expect(within(pull).getByRole("button", { name: "变基" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("checkbox", { name: /按斜杠分组分支/ }) as HTMLInputElement).checked).toBe(false);
  });
});

describe("窗口快捷键层", () => {
  it("不把全选、复制、剪切、粘贴和撤销当成已登记命令", () => {
    for (const key of ["a", "c", "x", "v", "z"]) {
      expect(shortcutCommand({ key, ctrlKey: true })).toBeNull();
      expect(shortcutCommand({ key, metaKey: true })).toBeNull();
    }
    expect(shortcutCommand({ key: "k", ctrlKey: true })).toBe("palette.open");
    expect(shortcutCommand({ key: "Enter", metaKey: true })).toBe("commit.local");
  });
});

describe("外壳接线", () => {
  const snapshot = emptySnapshot();
  const savedSettings = {
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 可用" },
    recent: pair,
    settingsWarning: null,
    pullIntegration: "rebase" as const,
    branchGroups: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listenEvent.mockResolvedValue(() => {});
    mocks.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
    mocks.getSettings.mockResolvedValue(savedSettings);
    mocks.setPullIntegration.mockResolvedValue(undefined);
    mocks.setBranchGroups.mockResolvedValue(undefined);
    mocks.setTheme.mockResolvedValue(undefined);
    mocks.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
    mocks.cancelReads.mockResolvedValue(undefined);
    mocks.openRepository.mockResolvedValue({
      summary: { name: "kite-web", path: webPath },
      generation: 1,
      snapshot,
      draft: "",
      watchDegraded: false,
    });
    mocks.mergeSession.mockResolvedValue({
      generation: 1,
      operation: "none",
      canContinue: false,
      canAbort: false,
      source: null,
      target: null,
      headOid: null,
      conflicts: [],
      unresolved: 0,
      note: "",
      snapshot,
    });
    mocks.refreshStatus.mockResolvedValue(snapshot);
    mocks.loadDiff.mockResolvedValue(null);
    mocks.commitChanges.mockResolvedValue(null);
  });

  function key(target: EventTarget, name: string, mods: { ctrl?: boolean; meta?: boolean } = {}) {
    const event = new KeyboardEvent("keydown", {
      key: name,
      ctrlKey: mods.ctrl ?? false,
      metaKey: mods.meta ?? false,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);
    return event;
  }

  it("打开仓库后，搜索与提交快捷键在编辑时让路，离开输入框后恢复", async () => {
    const menu = new Map<string, () => void>();
    mocks.listenEvent.mockImplementation(async (name: string, handler: () => void) => {
      if (name === "menu-search" || name === "menu-commit") menu.set(name, handler);
      return () => {};
    });
    render(App);
    await fireEvent.click(await screen.findByText(webPath));
    const draft = await screen.findByRole("textbox", { name: "提交说明草稿" });
    await waitFor(() => expect(menu.get("menu-search")).toBeTypeOf("function"));
    expect(menu.get("menu-commit")).toBeTypeOf("function");

    const field = document.createElement("input");
    document.body.append(field);
    for (const entry of [draft, field]) {
      entry.focus();
      for (const name of ["a", "c", "x", "v", "z", "k"]) {
        const event = key(entry, name, { ctrl: true });
        expect(event.defaultPrevented, `${entry.tagName} ${name}`).toBe(false);
      }
      for (const mods of [{ ctrl: true }, { meta: true }]) {
        expect(key(entry, "Enter", mods).defaultPrevented, entry.tagName).toBe(false);
      }
      menu.get("menu-search")!();
      menu.get("menu-commit")!();
      expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(mocks.commitChanges).not.toHaveBeenCalled();
    }

    field.remove();
    const repo = screen.getByRole("button", { name: "当前仓库 kite-web" });
    repo.focus();
    menu.get("menu-commit")!();
    expect((await screen.findByRole("alert")).textContent).toContain("请先填写提交摘要。");
    expect(mocks.commitChanges).not.toHaveBeenCalled();

    expect(key(repo, "k", { ctrl: true }).defaultPrevented).toBe(true);
    const palette = await screen.findByRole("dialog", { name: "命令面板" });
    await fireEvent.keyDown(palette, { key: "Escape" });
    await waitFor(() => expect(palette.isConnected).toBe(false));
    repo.focus();
    menu.get("menu-search")!();
    expect(await screen.findByRole("dialog", { name: "命令面板" })).toBeTruthy();
  });

  it("三处徽标能区分同前缀仓库，设置修改会按 camelCase 写回", async () => {
    render(App);
    await screen.findByText("kite-api");
    const welcome = document.querySelector(".welcome");
    expect(welcome).toBeTruthy();
    expect(badgeText(welcome!)).toEqual(["W", "A"]);
    expect(badges(welcome!)[0].getAttribute("style")).toContain(String(hueOf(webPath)));
    expect(badges(welcome!)[1].getAttribute("style")).toContain(String(hueOf(apiPath)));

    await fireEvent.click(screen.getByText(webPath));
    await waitFor(() => expect(document.querySelector(".titlebar .repo-badge")?.textContent?.trim()).toBe("W"));
    expect(document.querySelector(".titlebar .repo-badge")?.getAttribute("style")).toContain(String(hueOf(webPath)));
    await fireEvent.click(screen.getByRole("button", { name: "当前仓库 kite-web" }));
    await waitFor(() => expect(badgeText(document.querySelector(".popover") ?? document)).toEqual(["W", "A"]));

    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = await screen.findByRole("dialog", { name: "设置" });
    await fireEvent.click(settingsDialog.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
    const pull = await screen.findByRole("group", { name: "分叉时的拉取" });
    await waitFor(() => expect(within(pull).getByRole("button", { name: "变基" }).getAttribute("aria-pressed")).toBe("true"));
    expect((screen.getByRole("checkbox", { name: /按斜杠分组分支/ }) as HTMLInputElement).checked).toBe(false);
    await fireEvent.click(within(pull).getByRole("button", { name: "合并" }));
    await fireEvent.click(screen.getByRole("checkbox", { name: /按斜杠分组分支/ }));
    await waitFor(() => expect(mocks.setPullIntegration).toHaveBeenCalledWith("merge"));
    expect(mocks.setBranchGroups).toHaveBeenCalledWith(true);
    const apiSource = readFileSync("src/lib/api.ts", "utf8");
    expect(apiSource).toContain('invoke<void>("set_pull_integration", { pullIntegration })');
    expect(apiSource).toContain('invoke<void>("set_branch_groups", { branchGroups })');
  });

  it("设置里关闭文件视图后左栏没有「文件」，快捷键也不切过去；重新打开会写回", async () => {
    mocks.getSettings.mockResolvedValue({ ...savedSettings, filesView: false });
    mocks.setFilesView.mockResolvedValue(undefined);
    render(App);
    await screen.findByText("kite-api");
    await fireEvent.click(screen.getByText(webPath));
    await waitFor(() => expect(document.querySelector('.view-switcher [data-view="changes"]')).toBeTruthy());
    expect(document.querySelector('.view-switcher [data-view="files"]')).toBeNull();
    await fireEvent.keyDown(window, { key: "3", ctrlKey: true });
    expect(document.querySelector('.view-switcher [data-view="changes"]')?.getAttribute("aria-current")).toBe("page");

    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = await screen.findByRole("dialog", { name: "设置" });
    await fireEvent.click(settingsDialog.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
    const toggle = (await screen.findByRole("checkbox", { name: /显示文件视图/ })) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await fireEvent.click(toggle);
    expect(mocks.setFilesView).toHaveBeenCalledWith(true);
    await waitFor(() => expect(document.querySelector('.view-switcher [data-view="files"]')).toBeTruthy());
    expect(readFileSync("src/lib/api.ts", "utf8")).toContain('invoke<void>("set_files_view", { filesView })');
  });

  it("标签视图默认关闭；在设置里开启后「标签」出现在「文件」右侧并写回，关闭后回到改动", async () => {
    mocks.getSettings.mockResolvedValue({ ...savedSettings });
    mocks.setTagsView.mockResolvedValue(undefined);
    render(App);
    await screen.findByText("kite-api");
    await fireEvent.click(screen.getByText(webPath));
    await waitFor(() => expect(document.querySelector('.view-switcher [data-view="changes"]')).toBeTruthy());
    expect(document.querySelector('.view-switcher [data-view="tags"]')).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = await screen.findByRole("dialog", { name: "设置" });
    await fireEvent.click(settingsDialog.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
    const toggle = (await screen.findByRole("checkbox", { name: /显示标签视图/ })) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await fireEvent.click(toggle);
    expect(mocks.setTagsView).toHaveBeenCalledWith(true);
    await waitFor(() =>
      expect([...document.querySelectorAll<HTMLElement>('.workbench-view[data-active="true"] .view-switcher button')].map((item) => item.dataset.view)).toEqual([
        "changes",
        "history",
        "files",
        "tags",
      ]),
    );
    await fireEvent.click(toggle);
    expect(mocks.setTagsView).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(document.querySelector('.view-switcher [data-view="tags"]')).toBeNull());
    expect(readFileSync("src/lib/api.ts", "utf8")).toContain('invoke<void>("set_tags_view", { tagsView })');
  });

  it("旧设置响应没有这两项时仍按合并和开启分组显示", async () => {
    mocks.getSettings.mockResolvedValue({
      theme: "dark",
      panelWidths: { sidebar: 256, files: 360 },
      git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 可用" },
      recent: [],
      settingsWarning: null,
    });
    render(App);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = await screen.findByRole("dialog", { name: "设置" });
    await fireEvent.click(settingsDialog.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
    const pull = await screen.findByRole("group", { name: "分叉时的拉取" });
    await waitFor(() => expect(within(pull).getByRole("button", { name: "合并" }).getAttribute("aria-pressed")).toBe("true"));
    expect((screen.getByRole("checkbox", { name: /按斜杠分组分支/ }) as HTMLInputElement).checked).toBe(true);
    const historyMenu = screen.getByRole("group", { name: "历史右键菜单模式" });
    expect(within(historyMenu).getByRole("button", { name: "折叠" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("历史右键菜单模式：切换写回后端，写盘失败时回滚并提示错误", async () => {
    mocks.getSettings.mockResolvedValue({ ...savedSettings, historyMenuMode: "nested" });
    mocks.setHistoryMenuMode.mockReset().mockResolvedValueOnce(undefined).mockRejectedValueOnce({ code: "io", message: "磁盘只读，设置未保存。" });
    render(App);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = await screen.findByRole("dialog", { name: "设置" });
    await fireEvent.click(settingsDialog.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
    const group = await screen.findByRole("group", { name: "历史右键菜单模式" });
    const nestedBtn = within(group).getByRole("button", { name: "折叠" });
    const flatBtn = within(group).getByRole("button", { name: "平铺" });
    expect(nestedBtn.getAttribute("aria-pressed")).toBe("true");

    await fireEvent.click(flatBtn);
    expect(mocks.setHistoryMenuMode).toHaveBeenCalledWith("flat");
    await waitFor(() => expect(flatBtn.getAttribute("aria-pressed")).toBe("true"));

    await fireEvent.click(nestedBtn);
    expect(mocks.setHistoryMenuMode).toHaveBeenLastCalledWith("nested");
    await waitFor(() => expect(flatBtn.getAttribute("aria-pressed")).toBe("true"));
    expect(nestedBtn.getAttribute("aria-pressed")).toBe("false");
    await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("磁盘只读"));
    expect(readFileSync("src/lib/api.ts", "utf8")).toContain('invoke<void>("set_history_menu_mode", { historyMenuMode })');
  });
});

describe("显示路径", () => {
  it("去掉 Windows 扩展长度前缀，其他路径原样", () => {
    expect(displayPath("\\\\?\\E:\\Project\\huainan\\e6-ms-omp")).toBe("E:\\Project\\huainan\\e6-ms-omp");
    expect(displayPath("\\\\?\\UNC\\server\\share\\repo")).toBe("\\\\server\\share\\repo");
    expect(displayPath("\\\\server\\share\\repo")).toBe("\\\\server\\share\\repo");
    expect(displayPath("/Users/dev/repo")).toBe("/Users/dev/repo");
    expect(displayPath("C:/Users/dev/repo")).toBe("C:/Users/dev/repo");
  });
});
