import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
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

/** 后台获取调度：假定时器与默认设置。 */
function prepareScheduler() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-05T08:00:00Z"));
}

afterEach(() => {
  vi.useRealTimers();
});

/** 远程管理窗口的默认响应。 */
function prepareRemoteDialog() {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.remoteState.mockResolvedValue(remoteList([origin], 4));
}

afterEach(() => cleanup());

it("后台自动获取：默认关闭、按间隔、让行写入、失败标记与切仓", async () => {
  await runSteps([
    ["默认关闭：不计时也不获取", async () => {
      prepareScheduler();
      const { auto, run } = scheduler();
      const stop = auto.start();
      auto.setRepo("/repo");
      await vi.advanceTimersByTimeAsync(120 * MINUTE);
      expect(run).not.toHaveBeenCalled();
      stop();
    }],
    ["开启后按间隔获取，开启那一刻不立即获取", async () => {
      prepareScheduler();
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
    }],
    ["写入或手动同步在途时跳过本轮，不排队补跑", async () => {
      prepareScheduler();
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
    }],
    ["失焦暂停；聚焦时已超过间隔立即补一次，未超过则按剩余时间继续", async () => {
      prepareScheduler();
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
    }],
    ["失败只记录标记，下一次成功清除；手动成功同样清除", async () => {
      prepareScheduler();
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
    }],
    ["busy_skipped、过期与没有远程只是跳过，不显示失败", async () => {
      prepareScheduler();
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
    }],
    ["切换仓库清除旧失败并重新计时；在途轮次结束前 idle 一直等待", async () => {
      prepareScheduler();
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
    }],
  ]);
}, 7 * STEP_TIMEOUT);

it("远程管理：重命名、推送地址、删除确认", async () => {
  await runSteps([
    ["重命名：行内编辑后调用 renameRemote，列表与同步菜单远程名随之更新", async () => {
      prepareRemoteDialog();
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
    }],
    ["设置与清除推送地址", async () => {
      prepareRemoteDialog();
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
    }],
    ["删除：确认框列出将失去上游的分支，取消时不删除", async () => {
      prepareRemoteDialog();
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
    }],
  ]);
}, 3 * STEP_TIMEOUT);
