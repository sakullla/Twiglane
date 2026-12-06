import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDirectoryListing } from "../src/lib/types";

/*
 * R10 打开前浏览远端目录：Tauri 边界由 invoke 顶替，api 层与面板都是真实实现。
 * 断言建连、安装确认、列目录、面包屑/上一级、仓库标记、无权限行、选择与关闭会话。
 */

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { api } from "../src/lib/api";
import RemoteDirectoryBrowser, {
  remoteBreadcrumbs,
  remoteChildPath,
  remoteCreatePathReason,
} from "../src/lib/components/RemoteDirectoryBrowser.svelte";

const HOST = { hostId: "native:aG9zdA", hostRevision: "7" };

function listing(path: string, extra: Partial<RemoteDirectoryListing> = {}): RemoteDirectoryListing {
  const parent = path === "/" ? null : path.replace(/\/[^/]+$/, "") || "/";
  return {
    path,
    parent,
    home: "/home/dev",
    isRepository: false,
    entries: [],
    truncated: false,
    hiddenCount: 0,
    limit: 2000,
    ...extra,
  };
}

const HOME = listing("/home/dev", {
  hiddenCount: 2,
  entries: [
    { name: "app", isDir: true, isRepository: true, readable: true },
    { name: "locked", isDir: true, isRepository: false, readable: false, reason: "没有读取权限" },
    { name: "work", isDir: true, isRepository: false, readable: true },
    { name: "notes.txt", isDir: false, isRepository: false, readable: true },
  ],
});

type Handler = (args: Record<string, unknown>) => unknown;
let handlers: Record<string, Handler>;

function calls(command: string) {
  return invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args as Record<string, unknown>);
}

beforeEach(() => {
  handlers = {
    remote_ssh_browse_open: () => ({ kind: "browse", browseId: "b-1" }),
    remote_ssh_browse_list: (args) => {
      const path = (args.path as string | undefined) ?? "/home/dev";
      if (path === "/home/dev") return HOME;
      if (path === "/home/dev/app") return listing(path, { isRepository: true, entries: [{ name: "src", isDir: true, isRepository: false, readable: true }] });
      if (path === "/missing") throw { code: "path_not_found", message: "远端目录 /missing 不存在。" };
      if (path === "/home/dev/locked") throw { code: "permission_denied", message: "没有权限读取远端目录 /home/dev/locked。" };
      return listing(path, { entries: [{ name: "dev", isDir: true, isRepository: false, readable: true }] });
    },
    remote_ssh_browse_close: () => undefined,
    remote_worktree_cancel_open: () => undefined,
  };
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    const handler = handlers[command];
    if (!handler) throw new Error("unexpected command " + command);
    return handler(args);
  });
});

afterEach(() => cleanup());

function mount(props: Partial<{ mode: "open" | "parent"; initialPath: string }> = {}) {
  const onSelect = vi.fn();
  const view = render(RemoteDirectoryBrowser, { props: { ...HOST, onSelect, ...props } });
  return { ...view, onSelect };
}

async function rows() {
  const list = await screen.findByRole("list", { name: "远端目录" });
  return list;
}

describe("路径工具", () => {
  it("面包屑覆盖 POSIX 根与 Windows 盘符，子路径只做拼接", () => {
    expect(remoteBreadcrumbs("/")).toEqual([{ label: "/", path: "/" }]);
    expect(remoteBreadcrumbs("/home/dev")).toEqual([
      { label: "/", path: "/" },
      { label: "home", path: "/home" },
      { label: "dev", path: "/home/dev" },
    ]);
    expect(remoteBreadcrumbs("C:/Users/dev")).toEqual([
      { label: "C:", path: "C:/" },
      { label: "Users", path: "C:/Users" },
      { label: "dev", path: "C:/Users/dev" },
    ]);
    expect(remoteChildPath("/", "srv")).toBe("/srv");
    expect(remoteChildPath("C:/", "repo")).toBe("C:/repo");
    expect(remoteChildPath("/home/dev", "app")).toBe("/home/dev/app");
  });

  it("新建模式选中根目录 / 时同样等待输入目录名，不以 / 为目标新建", () => {
    const reason = "请在父目录后输入新仓库的目录名。";
    // 浏览面板选为父目录后填入的路径：根目录、盘符根与普通父目录都以 / 结尾。
    expect(remoteCreatePathReason(remoteChildPath("/", ""))).toBe(reason);
    expect(remoteCreatePathReason(remoteChildPath("C:/", ""))).toBe(reason);
    expect(remoteCreatePathReason(remoteChildPath("/srv/work", ""))).toBe(reason);
    expect(remoteCreatePathReason(" / ")).toBe(reason);
    expect(remoteCreatePathReason("/fresh")).toBe("");
    expect(remoteCreatePathReason("/srv/work/fresh")).toBe("");
  });
});

describe("api 浏览会话", () => {
  it("建连只发主机与显式安装标记，列目录缺省路径交给远端主目录，关闭静默成功", async () => {
    const opened = await api.openRemoteBrowse({ hostId: HOST.hostId, hostRevision: HOST.hostRevision });
    expect(opened).toEqual({ kind: "browse", browseId: "b-1" });
    const [request] = calls("remote_ssh_browse_open");
    expect(request.request).toMatchObject({ targetId: HOST.hostId, targetRevision: "7", allowInstall: false });
    expect((request.request as Record<string, unknown>).installConfirmation).toBeUndefined();

    await api.listRemoteDirectory("b-1", null);
    expect(calls("remote_ssh_browse_list")[0]).toEqual({ browseId: "b-1", showHidden: false });
    await api.listRemoteDirectory("b-1", "/srv", true);
    expect(calls("remote_ssh_browse_list")[1]).toEqual({ browseId: "b-1", path: "/srv", showHidden: true });

    handlers.remote_ssh_browse_close = () => { throw { code: "remote_disconnected", message: "x" }; };
    await expect(api.closeRemoteBrowse("b-1")).resolves.toBeUndefined();
  });

  it("取消建连会请求后端取消，并关闭迟到的浏览会话", async () => {
    let finish!: (value: unknown) => void;
    handlers.remote_ssh_browse_open = () => new Promise((resolve) => { finish = resolve; });
    const controller = new AbortController();
    const pending = api.openRemoteBrowse({ hostId: HOST.hostId, hostRevision: "7" }, { signal: controller.signal });
    await waitFor(() => expect(calls("remote_ssh_browse_open")).toHaveLength(1));
    const requestId = (calls("remote_ssh_browse_open")[0].request as Record<string, unknown>).requestId;
    controller.abort();
    await waitFor(() => expect(calls("remote_worktree_cancel_open")).toEqual([{ requestId }]));
    finish({ kind: "browse", browseId: "late" });
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(calls("remote_ssh_browse_close")).toEqual([{ browseId: "late" }]);
  });
});

describe("RemoteDirectoryBrowser", () => {
  it("连上后列主目录：只列目录，标出仓库与无权限行，并提示被省略的文件与隐藏项", async () => {
    mount();
    const list = await rows();
    const items = within(list).getAllByRole("listitem");
    expect(items.map((item) => item.getAttribute("data-remote-entry"))).toEqual(["app", "locked", "work"]);
    expect(within(items[0]).getByText("Git 仓库")).toBeTruthy();
    expect(within(items[2]).queryByText("Git 仓库")).toBeNull();
    expect(items[1].classList.contains("unreadable")).toBe(true);
    expect(within(items[1]).getByText("没有读取权限")).toBeTruthy();
    expect((within(items[1]).getByRole("button", { name: "进入 locked" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/1 个文件未列出/)).toBeTruthy();
    expect(screen.getByText(/2 个隐藏项/)).toBeTruthy();
    expect(calls("remote_ssh_browse_list")[0]).toEqual({ browseId: "b-1", showHidden: false });
  });

  it("进入、面包屑与上一级都按绝对路径重新列目录", async () => {
    mount();
    const list = await rows();
    await fireEvent.click(within(list).getByRole("button", { name: "进入 work" }));
    await waitFor(() => expect(calls("remote_ssh_browse_list").at(-1)?.path).toBe("/home/dev/work"));
    const crumbs = await screen.findByRole("navigation", { name: "远端路径" });
    await waitFor(() => expect(within(crumbs).getByRole("button", { name: "work" }).getAttribute("aria-current")).toBe("location"));

    await fireEvent.click(within(crumbs).getByRole("button", { name: "home" }));
    await waitFor(() => expect(calls("remote_ssh_browse_list").at(-1)?.path).toBe("/home"));
    await fireEvent.click(await screen.findByRole("button", { name: "上一级" }));
    await waitFor(() => expect(calls("remote_ssh_browse_list").at(-1)?.path).toBe("/"));
    await waitFor(() => expect((screen.getByRole("button", { name: "上一级" }) as HTMLButtonElement).disabled).toBe(true));
  });

  it("键盘：↓ 在目录间移动焦点，→ 进入焦点目录，← 回到上一级；不可读目录按 → 不进入；主目录按钮回到 home", async () => {
    mount();
    const list = await rows();
    const names = () => [...list.querySelectorAll<HTMLButtonElement>(".remote-browser-name")];
    names()[0].focus();
    await fireEvent.keyDown(names()[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(names()[1]);
    const before = calls("remote_ssh_browse_list").length;
    await fireEvent.keyDown(names()[1], { key: "ArrowRight" });
    expect(calls("remote_ssh_browse_list"), "locked 不可读，不进入").toHaveLength(before);
    await fireEvent.keyDown(names()[1], { key: "ArrowDown" });
    await fireEvent.keyDown(names()[2], { key: "ArrowRight" });
    await waitFor(() => expect(calls("remote_ssh_browse_list").at(-1)?.path).toBe("/home/dev/work"));
    await waitFor(() => expect(names()[0]?.textContent).toContain("dev"));
    await fireEvent.keyDown(names()[0], { key: "ArrowLeft" });
    await waitFor(() => expect(calls("remote_ssh_browse_list").at(-1)?.path).toBe("/home/dev"));
    await waitFor(() => expect((screen.getByRole("button", { name: "主目录" }) as HTMLButtonElement).disabled).toBe(true));
  });

  it("双击进入目录；无权限目录列举失败时显示原因并保留当前列表", async () => {
    handlers.remote_ssh_browse_list = (args) => {
      const path = (args.path as string | undefined) ?? "/home/dev";
      if (path === "/home/dev") {
        return listing(path, { entries: [{ name: "locked", isDir: true, isRepository: false, readable: true }] });
      }
      throw { code: "permission_denied", message: "没有权限读取远端目录 /home/dev/locked。" };
    };
    mount();
    const list = await rows();
    await fireEvent.dblClick(within(list).getByText("locked"));
    expect((await screen.findByRole("alert")).textContent).toContain("没有权限读取远端目录 /home/dev/locked");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("显示隐藏项会带 showHidden 重新列当前目录", async () => {
    mount();
    await rows();
    await fireEvent.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(calls("remote_ssh_browse_list").at(-1)).toEqual({
      browseId: "b-1", path: "/home/dev", showHidden: true,
    }));
  });

  it("切换隐藏项失败时恢复复选框，保留已读取的列表", async () => {
    handlers.remote_ssh_browse_list = ({ showHidden }) => {
      if (showHidden) throw { code: "browse_failed", message: "无法读取目录。" };
      return HOME;
    };
    mount();
    const list = await rows();
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox");
    await fireEvent.click(checkbox);
    await screen.findByRole("alert");
    expect(checkbox.checked).toBe(false);
    expect(within(list).getByText("app")).toBeTruthy();
    expect(screen.getByText(/2 个隐藏项/)).toBeTruthy();
  });

  it("读取子目录期间不会再次发出导航请求", async () => {
    let complete!: (result: RemoteDirectoryListing) => void;
    handlers.remote_ssh_browse_list = ({ path }) => path
      ? new Promise<RemoteDirectoryListing>((resolve) => { complete = resolve; })
      : HOME;
    mount();
    const list = await rows();
    await fireEvent.click(within(list).getByRole("button", { name: "进入 app" }));
    await fireEvent.dblClick(within(list).getByText("work"));
    expect(calls("remote_ssh_browse_list")).toHaveLength(2);
    complete(listing("/home/dev/app"));
    await screen.findByText("这里没有子目录。");
  });

  it("打开模式：选中仓库可填入路径或直接打开，非仓库目录不能直接打开", async () => {
    const { onSelect } = mount();
    const list = await rows();
    const open = () => screen.getByRole("button", { name: "打开此仓库" }) as HTMLButtonElement;
    expect(open().disabled).toBe(true);
    await fireEvent.click(within(list).getByText("work"));
    expect(open().disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "填入路径" }));
    expect(onSelect).toHaveBeenLastCalledWith("/home/dev/work", false);

    await fireEvent.click(within(list).getByText("app"));
    expect(open().disabled).toBe(false);
    await fireEvent.click(open());
    expect(onSelect).toHaveBeenLastCalledWith("/home/dev/app", true);
  });

  it("进入仓库目录后未选子目录时，当前目录本身可直接打开", async () => {
    const { onSelect } = mount({ initialPath: "/home/dev/app" });
    await waitFor(() => expect(screen.getByRole("button", { name: "dev" })).toBeTruthy());
    expect(calls("remote_ssh_browse_list")[0]).toEqual({ browseId: "b-1", path: "/home/dev/app", showHidden: false });
    await fireEvent.click(await screen.findByRole("button", { name: "打开此仓库" }));
    expect(onSelect).toHaveBeenLastCalledWith("/home/dev/app", true);
  });

  it("父目录模式只提供选为父目录；预填路径不存在时退回主目录并说明原因", async () => {
    const { onSelect } = mount({ mode: "parent", initialPath: "/missing" });
    await rows();
    expect((await screen.findByRole("alert")).textContent).toContain("无法打开 /missing");
    expect(screen.queryByRole("button", { name: "打开此仓库" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "选为父目录" }));
    expect(onSelect).toHaveBeenLastCalledWith("/home/dev", false);
  });

  it("需要安装组件时停在确认，确认后带 confirmationId 与 allowInstall 再建连", async () => {
    handlers.remote_ssh_browse_open = (args) => {
      const request = args.request as Record<string, unknown>;
      return request.allowInstall
        ? { kind: "browse", browseId: "b-2" }
        : { kind: "install_required", version: "0.3.66", size: 4096, confirmationId: "offer-1" };
    };
    mount();
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("0.3.66"));
    expect(calls("remote_ssh_browse_list")).toHaveLength(0);
    await fireEvent.click(screen.getByRole("button", { name: "确认安装并浏览" }));
    await rows();
    const second = calls("remote_ssh_browse_open")[1].request as Record<string, unknown>;
    expect(second).toMatchObject({ allowInstall: true, installConfirmation: "offer-1" });
    expect(calls("remote_ssh_browse_list")[0].browseId).toBe("b-2");
  });

  it("卸载面板（关闭选择器）即关闭浏览会话；建连中卸载会取消并关闭迟到的会话", async () => {
    const first = mount();
    await rows();
    first.unmount();
    await waitFor(() => expect(calls("remote_ssh_browse_close")).toEqual([{ browseId: "b-1" }]));

    let finish!: (value: unknown) => void;
    handlers.remote_ssh_browse_open = () => new Promise((resolve) => { finish = resolve; });
    const second = mount();
    await waitFor(() => expect(calls("remote_ssh_browse_open")).toHaveLength(2));
    second.unmount();
    await waitFor(() => expect(calls("remote_worktree_cancel_open")).toHaveLength(1));
    finish({ kind: "browse", browseId: "late" });
    await waitFor(() => expect(calls("remote_ssh_browse_close")).toContainEqual({ browseId: "late" }));
    expect(calls("remote_ssh_browse_list")).toHaveLength(1);
  });

  it("建连失败显示原因，不发列目录请求", async () => {
    handlers.remote_ssh_browse_open = () => { throw { code: "ssh_auth_failed", message: "SSH 认证失败。" }; };
    mount();
    expect((await screen.findByRole("alert")).textContent).toContain("SSH 认证失败");
    expect(calls("remote_ssh_browse_list")).toHaveLength(0);
  });

  it("截断时提示最多显示 2000 项", async () => {
    handlers.remote_ssh_browse_list = () => listing("/home/dev", {
      truncated: true,
      entries: [{ name: "a", isDir: true, isRepository: false, readable: true }],
    });
    mount();
    await rows();
    expect(screen.getByText(/最多显示 2000 项/)).toBeTruthy();
  });
});
