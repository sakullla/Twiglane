import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsModal from "../src/lib/components/SettingsModal.svelte";
import { resetUpdateState, setUpdateOffer, updateState, watchUpdateAvailable } from "../src/lib/update.svelte";

/* ------------------------------------------------------------------ *
 * 应用内更新（R1/R2）：事件 → 共享 offer store → 设置弹窗「应用更新」分区。
 * 手法循 tests/app-shell.spec.ts 的 vi.mock("../src/lib/api") + vi.hoisted
 * 与 tests/modal.spec.ts 的直接 render(SettingsModal)；updater/process 插件
 * 以叶子模块为单位整体 mock，事件负载与下载回调由测试注入。
 * ------------------------------------------------------------------ */

const mocks = vi.hoisted(() => {
  const explicit = {
    getSettings: vi.fn(),
    measureProbe: vi.fn(),
    listenEvent: vi.fn(async (_name: string, _handler: (payload: unknown) => void) => () => {}),
    pickDirectory: vi.fn(async () => null),
    pickFile: vi.fn(async () => null),
    appVersion: vi.fn(async () => "0.2.17"),
    updateInstallSupported: vi.fn(async () => true),
  };
  const extra = new Map<string, ReturnType<typeof vi.fn>>();
  const api = new Proxy(explicit as Record<string, unknown>, {
    get: (target, key: string) => {
      if (key in target) return target[key];
      if (!extra.has(key)) extra.set(key, vi.fn(async () => undefined));
      return extra.get(key);
    },
  });
  return {
    ...explicit,
    api,
    check: vi.fn(),
    relaunch: vi.fn(),
  };
});

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
  appVersion: mocks.appVersion,
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
/* 原生桩加上 App 渲染会让 TitleBar 走进 src/lib/window.ts 的原生分支，进而拉起真实的
   @tauri-apps/api/window；这里整体 mock 窗口模块，标题栏的窗口操作与最大化监听全部空操作。 */
vi.mock("../src/lib/window", () => ({
  WINDOW_PLATFORM: "other",
  startWindowDrag: async () => {},
  minimizeWindow: async () => {},
  toggleMaximizeWindow: async () => {},
  isWindowMaximized: async () => false,
  closeWindow: async () => {},
  watchWindowMaximized: async () => () => {},
}));
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

/** 非原生环境没有 __TAURI_INTERNALS__，原生分支的测试先补上再渲染。 */
function stubNative() {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
}

function unstubNative() {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

/** installUpdate 传给 downloadAndInstall 的回调形状；事件由测试注入。 */
type InstallFn = (onEvent: (event: unknown) => void) => Promise<void>;

function fakeUpdate(overrides: Partial<{ version: string; body: string; downloadAndInstall: InstallFn }> = {}) {
  return {
    version: "0.3.0",
    body: "修复若干问题\n优化大仓库性能",
    downloadAndInstall: vi.fn(async () => {}),
    ...overrides,
  };
}

/** 直接渲染设置弹窗的最小 props（tests/modal.spec.ts 先例）。 */
function renderSettings(options: { section?: "update" | null } = {}) {
  const view = render(SettingsModal, {
    props: {
      theme: "dark" as const,
      git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
      disabled: false,
      onClose: vi.fn(),
      onTheme: vi.fn(),
      onRedetect: vi.fn(),
      onChooseGit: vi.fn(),
      onClearGit: vi.fn(),
      section: options.section === undefined ? "update" : options.section,
    },
  });
  const section = document.querySelector<HTMLElement>('[data-settings-section="update"]')!;
  expect(section, "设置弹窗要有应用更新分区").toBeTruthy();
  return { view, section };
}

const SETTINGS_DTO = {
  theme: "dark",
  panelWidths: { sidebar: 256, files: 360 },
  git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
  recent: [],
  settingsWarning: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  resetUpdateState();
  unstubNative();
  mocks.getSettings.mockResolvedValue(SETTINGS_DTO);
  mocks.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.appVersion.mockResolvedValue("0.2.17");
  mocks.relaunch.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  unstubNative();
});

async function arriveAtOffer(downloadAndInstall: InstallFn) {
  mocks.check.mockResolvedValue(fakeUpdate({ downloadAndInstall }));
  stubNative();
  const { section } = renderSettings();
  await fireEvent.click(within(section).getByRole("button", { name: "检查更新" }));
  await waitFor(() => expect(within(section).getByRole("button", { name: "下载并安装" })).toBeTruthy());
  return { section };
}

describe("下载并安装", () => {
  it("更新安装成功、失败可重试、不支持时没有安装动作", async () => {
    await runSteps([
      ["下载时累加进度并防止重复安装，完成后重启", async () => {
        let finish!: () => void;
        const downloadAndInstall = vi.fn(async (onEvent: (event: unknown) => void) => {
          onEvent({ event: "Started", data: { contentLength: 20_000_000 } });
          onEvent({ event: "Progress", data: { chunkLength: 10_000_000 } });
          onEvent({ event: "Progress", data: { chunkLength: 5_000_000 } });
          await new Promise<void>((resolve) => { finish = resolve; });
        });
        const { section } = await arriveAtOffer(downloadAndInstall);
        await fireEvent.click(within(section).getByRole("button", { name: "下载并安装" }));
        const bar = await waitFor(() => within(section).getByRole("progressbar", { name: "下载进度" }));
        await waitFor(() => expect(bar.getAttribute("aria-valuenow")).toBe("75"));
        expect(within(section).getByText(/75%/)).toBeTruthy();
        expect(within(section).getByText(/14\.3 MB \/ 19\.1 MB/)).toBeTruthy();
        expect(within(section).queryByRole("button", { name: "下载并安装" })).toBeNull();
        expect((within(section).getByRole("button", { name: /检查更新|正在检查/ }) as HTMLButtonElement).disabled).toBe(true);
        expect(downloadAndInstall).toHaveBeenCalledTimes(1);
        expect(mocks.relaunch).not.toHaveBeenCalled();
        finish();
        await waitFor(() => expect(mocks.relaunch).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(within(section).getByText("已安装新版本，即将重启…")).toBeTruthy());
      }],
      ["relaunch 失败保留已安装提示", async () => {
        mocks.relaunch.mockRejectedValue(new Error("重启失败"));
        const { section } = await arriveAtOffer(vi.fn(async () => {}));
        await fireEvent.click(within(section).getByRole("button", { name: "下载并安装" }));
        await waitFor(() => expect(mocks.relaunch).toHaveBeenCalledTimes(1));
        expect(within(section).getByText("已安装新版本，即将重启…"), "重启失败仍显示已安装").toBeTruthy();
      }],
      ["安装失败显示原因，当前版本保持可用且可重试", async () => {
        const downloadAndInstall = vi.fn()
          .mockRejectedValueOnce(new Error("验签失败"))
          .mockResolvedValueOnce(undefined);
        const { section } = await arriveAtOffer(downloadAndInstall as unknown as InstallFn);
        await fireEvent.click(within(section).getByRole("button", { name: "下载并安装" }));
        await waitFor(() => expect(within(section).getByText("更新失败：验签失败")).toBeTruthy());
        expect(within(section).getByText("0.2.17"), "当前版本号仍展示").toBeTruthy();
        expect(downloadAndInstall).toHaveBeenCalledTimes(1);

        // 重试路径：再检查一次拿到句柄，安装第二次成功
        mocks.check.mockResolvedValue(fakeUpdate({ downloadAndInstall: downloadAndInstall as unknown as InstallFn }));
        await fireEvent.click(within(section).getByRole("button", { name: "检查更新" }));
        await waitFor(() => expect(within(section).getByRole("button", { name: "下载并安装" })).toBeTruthy());
        await fireEvent.click(within(section).getByRole("button", { name: "下载并安装" }));
        await waitFor(() => expect(downloadAndInstall).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(within(section).getByText("已安装新版本，即将重启…")).toBeTruthy());
      }],
      ["安装前句柄已失效（更新消失）时按已是最新处理", async () => {
        // 共享 offer 由事件写入（不带句柄），安装时重新检查发现已无更新
        setUpdateOffer({ version: "0.3.0", notes: "事件带来的" });
        mocks.check.mockResolvedValue(null);
        stubNative();
        const { section } = renderSettings();
        const install = await waitFor(() => within(section).getByRole("button", { name: "下载并安装" }));
        await fireEvent.click(install);
        await waitFor(() => expect(within(section).getByText("已是最新版本。")).toBeTruthy());
        expect(mocks.relaunch).not.toHaveBeenCalled();
      }],
      ["事件 installSupported=false：不出现安装动作，显示不支持说明", async () => {
        stubNative();
        const handlers = new Map<string, (payload: unknown) => void>();
        mocks.listenEvent.mockImplementation(async (name: string, handler: (payload: unknown) => void) => {
          handlers.set(name, handler);
          return () => {};
        });
        await watchUpdateAvailable();
        handlers.get("twiglane:update-available")!({ version: "0.3.0", notes: "修复", installSupported: false });
        await tick();
        expect(updateState.installSupported).toBe(false);

        const { section } = renderSettings();
        expect(within(section).getByText("发现新版本 0.3.0。")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "下载并安装" }), "deb 安装不渲染安装动作").toBeNull();
        expect(within(section).getByText(/不支持应用内安装/)).toBeTruthy();
        expect(within(section).getByRole("button", { name: "检查更新" }), "手动检查仍可用").toBeTruthy();
      }],
      ["事件未到（离线启动）且命令判定不支持：手动检查后仍无安装动作并显示不支持说明", async () => {
        stubNative();
        mocks.updateInstallSupported.mockResolvedValue(false);
        mocks.check.mockResolvedValue(fakeUpdate());
        const { section } = renderSettings();
        expect(updateState.installSupported, "事件未到时判定为空").toBeNull();
        await fireEvent.click(within(section).getByRole("button", { name: "检查更新" }));
        await waitFor(() => expect(within(section).getByText("发现新版本 0.3.0。")).toBeTruthy());
        await waitFor(() => expect(updateState.installSupported, "手动检查经命令补上判定").toBe(false));
        expect(screen.queryByRole("button", { name: "下载并安装" }), "deb 上即使事件未到也不给安装动作").toBeNull();
        expect(within(section).getByText(/不支持应用内安装/)).toBeTruthy();
      }],
    ]);
  }, 6 * STEP_TIMEOUT);
});
