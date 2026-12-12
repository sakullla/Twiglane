import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenedRepository } from "../src/lib/types";

/*
 * 后台自动获取（R1）与远程管理（R6）的界面行为：
 * - 调度器：只在聚焦可见时按间隔获取；在途跳过不排队；失焦暂停、聚焦超时补一次；
 *   失败只记在同步按钮上，成功（自动或手动）后清除，跳过类错误不算失败。
 * - 远程窗口：重命名、设置/清除推送地址、删除前列出将失去上游的分支（取消不变）、获取全部远程。
 */

const mocks = vi.hoisted(() => ({
  remoteState: vi.fn(),
  addRemote: vi.fn(),
  setRemoteUrl: vi.fn(),
  renameRemote: vi.fn(),
  removeRemotePreview: vi.fn(),
  removeRemote: vi.fn(),
  setRemotePushUrl: vi.fn(),
  fetchRemote: vi.fn(),
  cloneRepository: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({ api: mocks, pickDirectory: vi.fn() }));

import { AutoFetchScheduler } from "../src/lib/auto-fetch.svelte";
import RepoDialogs from "../src/lib/components/RepoDialogs.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";

const MINUTE = 60_000;

function scheduler(options: { canRun?: () => boolean; run?: () => Promise<"fetched" | "skipped" | void> } = {}) {
  let active = true;
  const run = vi.fn(options.run ?? (async () => "fetched" as const));
  const auto = new AutoFetchScheduler({
    canRun: options.canRun ?? (() => true),
    run,
    isActive: () => active,
    now: () => Date.now(),
  });
  const setActive = (next: boolean) => {
    active = next;
    window.dispatchEvent(new Event(next ? "focus" : "blur"));
  };
  return { auto, run, setActive };
}

describe("后台自动获取调度", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T08:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("默认关闭：不计时也不获取", async () => {
    const { auto, run } = scheduler();
    const stop = auto.start();
    auto.setRepo("/repo");
    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(run).not.toHaveBeenCalled();
    stop();
  });

  it("开启后按间隔获取，开启那一刻不立即获取", async () => {
    const { auto, run } = scheduler();
    const stop = auto.start();
    auto.setRepo("/repo");
    auto.configure(5);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    auto.configure(0);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it("写入或手动同步在途时跳过本轮，不排队补跑", async () => {
    let busy = true;
    const { auto, run } = scheduler({ canRun: () => !busy });
    const stop = auto.start();
    auto.setRepo("/repo");
    auto.configure(5);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(run).not.toHaveBeenCalled();
    busy = false;
    // 在途结束后不会立即补跑，等下一个间隔。
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    stop();
  });

  it("失焦暂停；聚焦时已超过间隔立即补一次，未超过则按剩余时间继续", async () => {
    const { auto, run, setActive } = scheduler();
    const stop = auto.start();
    auto.setRepo("/repo");
    auto.configure(10);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    setActive(false);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(run).not.toHaveBeenCalled();
    setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    // 刚获取过：失焦再聚焦不补跑，剩余时间到了才获取。
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    setActive(false);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it("失败只记录标记，下一次成功清除；手动成功同样清除", async () => {
    let fail: { code: string; message: string } | null = { code: "auth", message: "需要登录" };
    const { auto, run } = scheduler({
      run: async () => {
        if (fail) throw fail;
        return "fetched";
      },
    });
    const stop = auto.start();
    auto.setRepo("/repo");
    auto.configure(5);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(run).toHaveBeenCalledTimes(1);
    expect(auto.failure).toMatchObject({ code: "auth", message: "需要登录" });
    fail = null;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(auto.failure).toBeNull();

    fail = { code: "fetch_failed", message: "网络不可达" };
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(auto.failure?.code).toBe("fetch_failed");
    auto.noteSuccess();
    expect(auto.failure).toBeNull();
    stop();
  });

  it("busy_skipped、过期与没有远程只是跳过，不显示失败", async () => {
    const codes = ["busy_skipped", "stale", "no_remote", "duplicate"];
    const { auto, run } = scheduler({
      run: async () => {
        throw { code: codes.shift(), message: "x" };
      },
    });
    const stop = auto.start();
    auto.setRepo("/repo");
    auto.configure(5);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(run).toHaveBeenCalledTimes(4);
    expect(auto.failure).toBeNull();
    stop();
  });

  it("切换仓库清除旧失败并重新计时；在途轮次结束前 idle 一直等待", async () => {
    let release!: () => void;
    const { auto, run } = scheduler({
      run: () => new Promise((resolve) => {
        release = () => resolve("fetched");
      }),
    });
    const stop = auto.start();
    auto.setRepo("/a");
    auto.configure(5);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(auto.running).toBe(true);
    let idle = false;
    void auto.idle().then(() => (idle = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(idle).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(idle).toBe(true);
    expect(auto.running).toBe(false);

    auto.failure = { code: "auth", message: "x", at: 1 };
    auto.setRepo("/b");
    expect(auto.failure).toBeNull();
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("同步按钮上的自动获取失败标记", () => {
  afterEach(() => cleanup());

  function renderBar(extra: Record<string, unknown> = {}) {
    render(TitleBar, {
      props: {
        repo: { name: "demo", path: "/repo" },
        branch: "main",
        theme: "light",
        platform: "macos",
        upstream: "origin/main",
        onPalette: vi.fn(), onRepo: vi.fn(), onBranch: vi.fn(), onFetch: vi.fn(), onPull: vi.fn(), onPush: vi.fn(),
        onRemote: vi.fn(), onTheme: vi.fn(), onSettings: vi.fn(),
        ...extra,
      } as never,
    });
  }

  it("失败时标记并在提示里说明原因；没有失败时不显示", () => {
    renderBar({ autoFetchFailure: { code: "auth", message: "远程需要登录。", at: Date.now() } });
    const fetchButton = screen.getByRole("button", { name: /^获取更新/ });
    const moreButton = screen.getByRole("button", { name: /^更多同步/ });
    const mark = fetchButton.querySelector("[data-auto-fetch-failed]");
    expect(mark?.getAttribute("data-auto-fetch-failed")).toBe("auth");
    expect(fetchButton.getAttribute("title")).toContain("自动获取失败");
    expect(fetchButton.getAttribute("title")).toContain("远程需要登录。");
    expect(fetchButton.getAttribute("aria-label")).toContain("远程需要登录。");
    expect(moreButton.getAttribute("aria-label")).toContain("远程需要登录。");
    expect(moreButton.getAttribute("title")).toContain("自动获取失败");
    cleanup();
    renderBar();
    expect(document.querySelector("[data-auto-fetch-failed]")).toBeNull();
    expect(screen.getByRole("button", { name: /^获取更新/ }).getAttribute("title")).not.toContain("自动获取失败");
    expect(screen.getByRole("button", { name: /^更多同步/ }).getAttribute("title")).not.toContain("自动获取失败");
  });
});

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  snapshot: {
    generation: 4,
    branch: {
      name: "main", detached: false, unborn: false, headOid: "a".repeat(40), upstream: "origin/main",
      ahead: 0, behind: 0, liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false,
    },
    files: [],
  },
  draft: "",
  watchDegraded: false,
};

function remoteList(remotes: { name: string; fetchUrl: string; pushUrl: string | null }[], generation = 5) {
  return { generation, remotes, snapshot: { ...opened.snapshot, generation } };
}

describe("远程窗口：重命名、推送地址、删除与获取全部", () => {
  const origin = { name: "origin", fetchUrl: "https://e.com/r.git", pushUrl: null };

  function show(extra: Record<string, unknown> = {}) {
    const props = {
      mode: "remote" as const,
      opened,
      disabled: false,
      onClose: vi.fn(),
      onBusy: vi.fn(),
      onSnapshot: vi.fn(),
      onOpened: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onOpenHistory: vi.fn(),
      onRemotes: vi.fn(),
      onAuthRequired: vi.fn(() => true),
      nextId: () => 9,
      ...extra,
    };
    render(RepoDialogs, { props: props as never });
    return props;
  }

  async function openMenu(name: string) {
    const more = await screen.findByRole("button", { name: `${name} 的更多操作` });
    await fireEvent.click(more);
    return screen.getByRole("menu", { name: `${name} 的更多操作` });
  }

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.remoteState.mockResolvedValue(remoteList([origin], 4));
  });

  afterEach(() => cleanup());

  it("更多操作菜单挂在弹窗滚动容器之外，单条远程时不被高度裁切且 Esc 只关菜单", async () => {
    const props = show();
    const more = await screen.findByRole("button", { name: "origin 的更多操作" });
    await fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "origin 的更多操作" });
    expect(menu.closest(".list-box"), "菜单不得落在 overflow:auto 的列表容器内").toBeNull();
    expect(menu.closest(".modal-card"), "菜单不得落在 overflow:hidden 的弹窗卡片内").toBeNull();
    expect(menu.classList.contains("context-menu")).toBe(true);
    expect(within(menu).getByRole("menuitem", { name: "重命名" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "设置推送地址" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "删除…" })).toBeTruthy();

    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "origin 的更多操作" })).toBeNull();
    expect(props.onClose, "按 Esc 先关菜单，不误关远程弹窗").not.toHaveBeenCalled();
    expect(document.activeElement).toBe(more);

    // 指针再次点击同一个触发按钮收起菜单，而不是关了又立刻重开。
    await fireEvent.click(more);
    expect(screen.getByRole("menu", { name: "origin 的更多操作" })).toBeTruthy();
    await fireEvent.pointerDown(more);
    await fireEvent.mouseDown(more);
    await fireEvent.click(more);
    expect(screen.queryByRole("menu", { name: "origin 的更多操作" })).toBeNull();
  });

  it("重命名：行内编辑后调用 renameRemote，列表与同步菜单远程名随之更新", async () => {
    mocks.renameRemote.mockResolvedValue(remoteList([{ ...origin, name: "upstream" }]));
    const props = show();
    const menu = await openMenu("origin");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /重命名/ }));
    const input = screen.getByLabelText("origin 的新名称") as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "upstream" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mocks.renameRemote).toHaveBeenCalledWith("/repo", "origin", "upstream", 4, 9));
    await waitFor(() => expect(props.onRemotes).toHaveBeenLastCalledWith("/repo", ["upstream"]));
    expect(props.onNotice).toHaveBeenLastCalledWith(expect.stringContaining("上游的分支已随之更新"));
    expect(screen.queryByLabelText("origin 的新名称")).toBeNull();
  });

  it("设置与清除推送地址", async () => {
    const mirror = "https://e.com/mirror.git";
    mocks.setRemotePushUrl
      .mockResolvedValueOnce(remoteList([{ ...origin, pushUrl: mirror }]))
      .mockResolvedValueOnce(remoteList([origin], 6));
    const props = show();
    let menu = await openMenu("origin");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /设置推送地址/ }));
    const input = screen.getByLabelText("origin 的推送地址") as HTMLInputElement;
    await fireEvent.input(input, { target: { value: mirror } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-remote-push-save]")!);
    await waitFor(() => expect(mocks.setRemotePushUrl).toHaveBeenCalledWith("/repo", "origin", mirror, 4, 9));
    await waitFor(() => expect(document.querySelector("[data-remote-push-url]")?.textContent).toContain(mirror));

    menu = await openMenu("origin");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /修改或清除推送地址/ }));
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-remote-push-clear]")!);
    await waitFor(() => expect(mocks.setRemotePushUrl).toHaveBeenLastCalledWith("/repo", "origin", null, 4, 9));
    await waitFor(() => expect(document.querySelector("[data-remote-push-url]")).toBeNull());
    expect(props.onNotice).toHaveBeenLastCalledWith(expect.stringContaining("已清除"));
  });

  it("删除：确认框列出将失去上游的分支，取消时不删除", async () => {
    mocks.removeRemotePreview.mockResolvedValue({ generation: 4, name: "origin", branches: ["main", "side"] });
    mocks.removeRemote.mockResolvedValue(remoteList([]));
    const props = show();
    let menu = await openMenu("origin");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /删除/ }));
    const confirm = await waitFor(() => {
      const node = document.querySelector<HTMLElement>("[data-remote-remove-branches]");
      expect(node).toBeTruthy();
      return node!;
    });
    expect([...confirm.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["main", "side"]);
    // 确认框不嵌在远程行里：在对话框内右键 / Shift+F10 不会冒泡打开行菜单。
    expect(confirm.closest(".remote-row")).toBeNull();
    await fireEvent.contextMenu(confirm);
    await fireEvent.keyDown(confirm, { key: "F10", shiftKey: true });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-remote-remove-cancel]")!);
    expect(document.querySelector("[data-remote-remove-confirm]")).toBeNull();
    expect(mocks.removeRemote).not.toHaveBeenCalled();
    expect(screen.getByText("https://e.com/r.git")).toBeTruthy();

    menu = await openMenu("origin");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /删除/ }));
    const button = await waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>("[data-remote-remove-confirm-button]");
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.click(button);
    await waitFor(() => expect(mocks.removeRemote).toHaveBeenCalledWith("/repo", "origin", ["main", "side"], 4, 9));
    await waitFor(() => expect(document.body.textContent).toContain("还没有远程"));
    expect(props.onNotice).toHaveBeenLastCalledWith(expect.stringContaining("main、side 已没有上游"));
  });

  it("获取全部远程：调用 fetch，认证失败交给外壳就地登录", async () => {
    mocks.fetchRemote.mockResolvedValueOnce({ ...opened.snapshot, generation: 7 });
    const props = show();
    const button = await waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>("[data-remote-fetch-all]");
      expect(node?.disabled).toBe(false);
      return node!;
    });
    await fireEvent.click(button);
    await waitFor(() => expect(mocks.fetchRemote).toHaveBeenCalledWith("/repo", 4, 9, null));
    await waitFor(() => expect(props.onSnapshot).toHaveBeenCalledWith(expect.objectContaining({ generation: 7 })));

    const failure = { code: "auth", message: "需要登录", authTarget: { scheme: "https", host: "e.com" } };
    mocks.fetchRemote.mockRejectedValueOnce(failure);
    await fireEvent.click(button);
    await waitFor(() => expect(props.onAuthRequired).toHaveBeenCalledWith(failure, "获取全部远程", expect.any(Function)));
    expect(props.onFailure).not.toHaveBeenCalled();
  });
});
