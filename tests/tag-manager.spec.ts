import { tick } from "svelte";
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppFailure, HttpCredential, OpenedRepository } from "../src/lib/types";

const tagState = vi.hoisted(() => vi.fn());
const createTag = vi.hoisted(() => vi.fn());
const deleteTag = vi.hoisted(() => vi.fn());
const deleteRemoteTag = vi.hoisted(() => vi.fn());
const pushTag = vi.hoisted(() => vi.fn());
const tagRemoteState = vi.hoisted(() => vi.fn());
const remoteState = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { tagState, tagRemoteState, createTag, deleteTag, deleteRemoteTag, pushTag, remoteState },
}));

import TagManager from "../src/lib/components/TagManager.svelte";

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 3,
  snapshot: {
    generation: 3,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      liveRemoteChecked: true,
      remoteCheckedAtMs: 1,
      remoteCheckStale: false,
    },
    files: [],
  },
  draft: "",
  watchDegraded: false,
};

const existing = {
  name: "v1.0.0",
  targetOid: "a".repeat(40),
  message: "release",
  createdAt: 1_700_000_000,
};

function renderTags(onOpenHistory = vi.fn()) {
  const props = {
    opened,
    disabled: false,
    onBusy: vi.fn(),
    onSnapshot: vi.fn(),
    onFailure: vi.fn(),
    onNotice: vi.fn(),
    onOpenHistory,
    nextId: () => 7,
  };
  render(TagManager, { props });
  return props;
}

describe("标签管理", () => {
  beforeEach(() => {
    tagState.mockReset();
    createTag.mockReset();
    deleteTag.mockReset();
    pushTag.mockReset();
    tagRemoteState.mockReset();
    tagRemoteState.mockResolvedValue([]);
    tagState.mockResolvedValue({ generation: 3, tags: [existing], snapshot: opened.snapshot });
  });

  describe("远程状态", () => {
    const annotated = { ...existing, name: "v2.0.0" };
    const moved = { ...existing, name: "v3.0.0", targetOid: "b".repeat(40) };
    const localOnly = { ...existing, name: "v4.0.0", message: "" };

    function statusOf(name: string): string | null {
      const row = screen.getByText(name).closest(".tag-row");
      return row?.querySelector("[data-remote-status]")?.textContent ?? null;
    }

    function pushButtonOf(name: string): Element | null {
      const row = screen.getByText(name).closest(".tag-row") as HTMLElement;
      return row.querySelector(".lr-actions .btn-secondary");
    }

    function mountTags(extra: Record<string, unknown> = {}) {
      return render(TagManager, {
        props: {
          opened,
          disabled: false,
          onBusy: vi.fn(),
          onSnapshot: vi.fn(),
          onFailure: vi.fn(),
          onNotice: vi.fn(),
          onOpenHistory: vi.fn(),
          nextId: () => 7,
          ...extra,
        },
      });
    }

    it("区分已推送、未推送、远程不同，只有未推送的保留推送按钮", async () => {
      tagState.mockResolvedValue({ generation: 3, tags: [annotated, moved, localOnly], snapshot: opened.snapshot });
      tagRemoteState.mockResolvedValue([
        { name: "v2.0.0", oid: "a".repeat(40) },
        { name: "v3.0.0", oid: "c".repeat(40) },
      ]);
      mountTags();
      await vi.waitFor(() => expect(statusOf("v2.0.0")).toBe("已推送"));
      expect(tagRemoteState).toHaveBeenCalledWith("/repo", "origin");
      expect(statusOf("v3.0.0")).toBe("远程不同");
      expect(statusOf("v4.0.0")).toBe("未推送");
      expect(pushButtonOf("v2.0.0")).toBeNull();
      expect(pushButtonOf("v3.0.0")).toBeNull();
      expect(pushButtonOf("v4.0.0")?.textContent).toContain("推送");
      const conflict = screen.getByText("v3.0.0").closest(".tag-row")?.querySelector("[data-remote-status]");
      expect(conflict?.getAttribute("title")).toContain("不提供覆盖");
    });

    it("推送成功后变为已推送并重新核对远程", async () => {
      tagRemoteState.mockResolvedValueOnce([]).mockResolvedValue([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      pushTag.mockResolvedValue({ generation: 5, tags: [existing], snapshot: { ...opened.snapshot, generation: 5 } });
      mountTags();
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("未推送"));
      await fireEvent.click(screen.getByRole("button", { name: "推送" }));
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("已推送"));
      await vi.waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("button", { name: "推送" })).toBeNull();
    });

    it("读不到远程时标签照常显示为未知，推送按钮保留，也不报错打断", async () => {
      tagRemoteState.mockRejectedValue({ code: "tag_remote_failed", message: "无法读取远程标签。 fatal: no remote" });
      const onFailure = vi.fn();
      mountTags({ onFailure });
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("远程状态未知"));
      expect(screen.getByRole("button", { name: "推送" })).toBeTruthy();
      expect(screen.getByText("远程状态未知").getAttribute("title")).toContain("无法读取远程标签");
      expect(onFailure).not.toHaveBeenCalled();
    });

    it("远程迟迟不返回时列表先显示，不阻塞操作", async () => {
      tagRemoteState.mockReturnValue(new Promise(() => {}));
      mountTags();
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("正在检查远程"));
      expect(screen.getByRole("button", { name: "推送" }).hasAttribute("disabled")).toBe(false);
      expect(screen.getByRole("button", { name: "新建标签" })).toBeTruthy();
    });

    it("generation 变化不重跑 ls-remote，手动刷新才重跑", async () => {
      const view = mountTags();
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("未推送"));
      for (const generation of [4, 5, 6]) {
        await view.rerender({ opened: { ...opened, generation } });
        await vi.waitFor(() => expect(tagState.mock.lastCall?.[1]).toBe(generation));
      }
      expect(tagRemoteState).toHaveBeenCalledTimes(1);

      tagRemoteState.mockResolvedValue([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      await fireEvent.click(screen.getByRole("button", { name: "刷新远程状态" }));
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("已推送"));
      expect(tagRemoteState).toHaveBeenCalledTimes(2);
    });

    it("上一次查询还在途时不算失败，稍后重问", async () => {
      tagRemoteState
        .mockRejectedValueOnce({ code: "duplicate", message: "该操作正在执行，未重复启动。" })
        .mockResolvedValueOnce([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      const onFailure = vi.fn();
      mountTags({ onFailure });
      await vi.waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("正在检查远程"));
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("已推送"), { timeout: 2000 });
      expect(tagRemoteState).toHaveBeenCalledTimes(2);
      expect(onFailure).not.toHaveBeenCalled();
    });

    it("等待重问期间卸载后不再发起查询", async () => {
      tagRemoteState.mockRejectedValue({ code: "duplicate", message: "该操作正在执行，未重复启动。" });
      const view = mountTags();
      await vi.waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(1));
      await tick();
      view.unmount();
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(tagRemoteState).toHaveBeenCalledTimes(1);
    });

    it("切换仓库或远程时丢弃过期响应", async () => {
      let late: (value: unknown) => void = () => {};
      tagRemoteState.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
      const view = mountTags();
      await vi.waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(1));

      tagRemoteState.mockResolvedValueOnce([]);
      const other = { ...opened, summary: { name: "other", path: "/other" } };
      await view.rerender({ opened: other });
      await vi.waitFor(() => expect(tagRemoteState).toHaveBeenCalledWith("/other", "origin"));
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("未推送"));

      late([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      await tick();
      await tick();
      expect(statusOf("v1.0.0")).toBe("未推送");

      tagRemoteState.mockResolvedValueOnce([{ name: "v1.0.0", oid: "f".repeat(40) }]);
      const upstream = { ...other.snapshot.branch, upstream: "fork/main" };
      await view.rerender({ opened: { ...other, snapshot: { ...other.snapshot, branch: upstream } } });
      await vi.waitFor(() => expect(tagRemoteState).toHaveBeenCalledWith("/other", "fork"));
      await vi.waitFor(() => expect(statusOf("v1.0.0")).toBe("远程不同"));
    });
  });

  it("创建标签、推送并跳转到完整目标 Hash；行尾只保留主动作与「⋯」，支持整行右键菜单", async () => {
    createTag.mockResolvedValue({ generation: 4, tags: [existing, { ...existing, name: "v2.0.0" }], snapshot: { ...opened.snapshot, generation: 4 } });
    pushTag.mockResolvedValue({ generation: 5, tags: [existing], snapshot: { ...opened.snapshot, generation: 5 } });
    const onOpenHistory = vi.fn();
    const props = renderTags(onOpenHistory);

    // 未推送标签行尾仅留「推送」+「⋯」两枚按钮。
    await screen.findByText("v1.0.0");
    const row = screen.getByText("v1.0.0").closest(".tag-row") as HTMLElement;
    expect(row.querySelectorAll(".lr-actions button")).toHaveLength(2);

    await fireEvent.click(screen.getByRole("button", { name: "推送" }));
    await vi.waitFor(() => expect(pushTag).toHaveBeenCalledWith("/repo", "origin", "v1.0.0", 3, 7));

    // 通过整行右键菜单可查看提交、复制标签名等全部动作。
    await fireEvent.contextMenu(row, { clientX: 60, clientY: 60 });
    const menu = screen.getByRole("menu", { name: "标签 v1.0.0 的操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "查看提交" }));
    expect(onOpenHistory).toHaveBeenCalledWith("a".repeat(40));

    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    const signLabel = document.querySelector("[data-tag-sign]")?.closest("label");
    expect(signLabel?.textContent?.trim()).toBe("对标签进行签名");
    expect(signLabel?.textContent).not.toContain("-s");
    await fireEvent.input(await screen.findByLabelText("标签名称"), { target: { value: "v2.0.0" } });
    await fireEvent.input(screen.getByLabelText("标签附注"), { target: { value: "second release" } });
    await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));
    await vi.waitFor(() => expect(createTag).toHaveBeenCalledWith("/repo", "v2.0.0", "HEAD", "second release", 3, 7));
    expect(props.onFailure).not.toHaveBeenCalled();
  });

  it("新建表单按需展开：打开时不显示，创建或取消后收起，焦点回到新建按钮", async () => {
    createTag.mockResolvedValue({ generation: 4, tags: [existing], snapshot: { ...opened.snapshot, generation: 4 } });
    renderTags();
    await screen.findByText("v1.0.0");
    expect(screen.queryByLabelText("标签名称")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("标签名称")));
    expect(screen.queryByText("v1.0.0"), "表单替换列表，不同时铺开").toBeNull();
    await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "draft" } });
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "新建标签" })));
    expect(screen.queryByLabelText("标签名称")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    expect((screen.getByLabelText("标签名称") as HTMLInputElement).value, "取消后不留草稿").toBe("");
    await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v2.0.0" } });
    await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));
    await vi.waitFor(() => expect(screen.queryByLabelText("标签名称")).toBeNull());
    expect(createTag).toHaveBeenCalledTimes(1);
  });

  it("创建在途再次提交不会复位写入状态", async () => {
    let finish: (value: unknown) => void = () => {};
    createTag.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderTags();
    await screen.findByText("v1.0.0");
    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    await fireEvent.input(await screen.findByLabelText("标签名称"), { target: { value: "v2" } });
    const form = document.querySelector<HTMLFormElement>("[data-tag-create]")!;
    await fireEvent.submit(form);
    await tick();
    await fireEvent.submit(form);
    await tick();
    expect(createTag).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "取消" }).hasAttribute("disabled")).toBe(true);
    finish({ generation: 4, tags: [existing], snapshot: opened.snapshot });
    await vi.waitFor(() => expect(document.querySelector("[data-tag-create]")).toBeNull());
  });

  it("创建失败时表单留着，焦点回到名称", async () => {
    createTag.mockRejectedValue({ code: "unknown", message: "已存在" });
    const props = renderTags();
    await screen.findByText("v1.0.0");
    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v1.0.0" } });
    await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));
    await vi.waitFor(() => expect(props.onFailure).toHaveBeenCalled());
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("标签名称")));
    expect((screen.getByLabelText("标签名称") as HTMLInputElement).value).toBe("v1.0.0");
  });

  it("创建写入在途时取消禁用、Esc 不收起", async () => {
    let finish: (value: unknown) => void = () => {};
    createTag.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    renderTags();
    await screen.findByText("v1.0.0");
    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    const input = screen.getByLabelText("标签名称");
    await fireEvent.input(input, { target: { value: "v2.0.0" } });
    await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));
    await vi.waitFor(() => expect(createTag).toHaveBeenCalled());
    await tick();
    expect((screen.getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.keyDown(input, { key: "Escape" });
    await tick();
    expect(screen.queryByLabelText("标签名称")).toBeTruthy();
    finish({ generation: 4, tags: [existing], snapshot: { ...opened.snapshot, generation: 4 } });
    await vi.waitFor(() => expect(screen.queryByLabelText("标签名称")).toBeNull());
  });

  it("删除确认是对话框：列出标签和后果，焦点在取消上；Esc 和取消后回到触发按钮", async () => {
    renderTags();
    await screen.findByText("v1.0.0");
    const trigger = screen.getByRole("button", { name: "标签 v1.0.0 的更多操作" });
    const list = document.querySelector<HTMLElement>(".tag-list")!;
    trigger.focus();
    await fireEvent.click(trigger);
    await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
    const dialog = await screen.findByRole("dialog", { name: "删除本地标签" });
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
    expect(within(dialog).getByRole("list", { name: "要删除的标签" }).textContent).toContain("v1.0.0");
    expect(dialog.textContent).toContain("远程上的同名标签不会删除");
    expect(list.hidden, "列表留在原处").toBe(false);
    await fireEvent.click(document.activeElement!);
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("dialog")).toBeNull();

    await fireEvent.click(trigger);
    await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("删除写入在途时取消禁用、Esc 不收起，失败后回到触发按钮", async () => {
    let fail: (reason: unknown) => void = () => {};
    deleteTag.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    renderTags();
    await screen.findByText("v1.0.0");
    const trigger = screen.getByRole("button", { name: "标签 v1.0.0 的更多操作" });
    trigger.focus();
    await fireEvent.click(trigger);
    await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
    await fireEvent.click(screen.getByRole("button", { name: /^删除标签$/ }));
    await vi.waitFor(() => expect(deleteTag).toHaveBeenCalled());
    await tick();
    expect((screen.getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await tick();
    expect(screen.getByRole("dialog", { name: "删除本地标签" }), "写入在途不收起").toBeTruthy();
    fail({ code: "unknown", message: "删不掉" });
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("重试后焦点落在搜索框，不随按钮一起消失", async () => {
    tagState.mockReset();
    tagState.mockRejectedValueOnce({ code: "unknown", message: "读不到" });
    renderTags();
    const retry = await screen.findByRole("button", { name: "重试" });
    retry.focus();
    tagState.mockResolvedValueOnce({ generation: 3, tags: [existing], snapshot: opened.snapshot });
    await fireEvent.click(retry);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "搜索标签" }));
    await screen.findByText("v1.0.0");
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "搜索标签" }));
  });

  it("确认后才删除本地标签", async () => {
    deleteTag.mockResolvedValue({ generation: 4, tags: [], snapshot: { ...opened.snapshot, generation: 4 } });
    renderTags();
    await fireEvent.click(await screen.findByRole("button", { name: "标签 v1.0.0 的更多操作" }));
    await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(deleteTag).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "标签 v1.0.0 的更多操作" }));
    await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
    await fireEvent.click(screen.getByRole("button", { name: /^删除标签$/ }));
    await vi.waitFor(() => expect(deleteTag).toHaveBeenCalledWith("/repo", "v1.0.0", true, 3, 7));
    await vi.waitFor(() => expect(screen.queryByText("v1.0.0")).toBeNull());
  });

  it("自身不创建 dialog，因此可以嵌在分支 modal 的同一层里", async () => {
    renderTags();
    await screen.findByText("v1.0.0");
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
  });

  it("提供「与当前分支对比」入口，无 HEAD 或缺少 targetOid 时灰显说明原因", async () => {
    const onCompare = vi.fn();
    tagState.mockResolvedValue({
      generation: 3,
      tags: [existing, { ...existing, name: "v-broken", targetOid: "" }],
      snapshot: opened.snapshot,
    });
    const view = render(TagManager, {
      props: {
        opened,
        disabled: false,
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenHistory: vi.fn(),
        onCompare,
        nextId: () => 7,
      },
    });

    await fireEvent.click(await screen.findByRole("button", { name: "标签 v1.0.0 的更多操作" }));
    const compareGood = within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "与当前分支对比…" });
    expect(compareGood.getAttribute("aria-disabled")).toBeNull();
    await fireEvent.click(compareGood);
    expect(onCompare).toHaveBeenCalledWith({ kind: "tag", name: "v1.0.0", oid: existing.targetOid });

    await fireEvent.click(screen.getByRole("button", { name: "标签 v-broken 的更多操作" }));
    const brokenMenu = screen.getByRole("menu", { name: "标签 v-broken 的操作" });
    const compareBroken = within(brokenMenu).getByRole("menuitem", { name: "与当前分支对比…" });
    expect(compareBroken.getAttribute("aria-disabled")).toBe("true");
    expect(compareBroken.getAttribute("title")).toContain("缺少该标签的目标提交号");
    await fireEvent.keyDown(brokenMenu, { key: "Escape" });

    const unbornOpened: OpenedRepository = {
      ...opened,
      snapshot: { ...opened.snapshot, branch: { ...opened.snapshot.branch, unborn: true, headOid: null } },
    };
    await view.rerender({
      opened: unbornOpened,
      disabled: false,
      onBusy: vi.fn(),
      onSnapshot: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onOpenHistory: vi.fn(),
      onCompare,
      nextId: () => 7,
    });
    await fireEvent.click(screen.getByRole("button", { name: "标签 v1.0.0 的更多操作" }));
    const compareUnborn = within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "与当前分支对比…" });
    expect(compareUnborn.getAttribute("aria-disabled")).toBe("true");
    expect(compareUnborn.getAttribute("title")).toContain("无 HEAD");
  });

  it("R6：支持签名标签（去除 -s 裸参数）、指定初始目标提交、多远程选择、受保护删除远程标签与 HTTP(S) 凭据重试", async () => {
    remoteState.mockResolvedValue({
      generation: 3,
      remotes: [
        { name: "origin", fetchUrl: "https://example.com/a.git", pushUrl: "https://example.com/a.git" },
        { name: "upstream", fetchUrl: "https://example.com/u.git", pushUrl: "https://example.com/u.git" },
      ],
      snapshot: opened.snapshot,
    });
    tagRemoteState.mockResolvedValue([{ name: "v1.0.0", oid: existing.targetOid }]);
    createTag.mockResolvedValue({
      generation: 4,
      tags: [{ name: "v2.0.0", targetOid: "b".repeat(40), message: "signed release", createdAt: 1_700_000_100 }, existing],
      snapshot: { ...opened.snapshot, generation: 4 },
    });
    deleteRemoteTag
      .mockRejectedValueOnce({
        code: "auth",
        message: "需要认证",
        authTarget: { scheme: "https", host: "example.com" },
      })
      .mockResolvedValueOnce({
        generation: 5,
        tags: [existing],
        snapshot: { ...opened.snapshot, generation: 5 },
      });
    const onAuthRequired = vi.fn(
      (_failure: AppFailure, _title: string, retry: (cred: HttpCredential) => Promise<AppFailure | null>) => {
        void retry({ username: "alice", password: "tok", remember: false });
        return true;
      },
    );
    const onNotice = vi.fn();

    render(TagManager, {
      props: {
        opened,
        disabled: false,
        initialTarget: "b".repeat(40),
        initialTargetSummary: "release: cut v2.0.0",
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice,
        onOpenHistory: vi.fn(),
        onAuthRequired,
        nextId: () => 7,
      },
    });

    // 传入 initialTarget 时自动展开新建表单并展示目标摘要。
    expect(await screen.findByText("release: cut v2.0.0")).toBeTruthy();
    await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v2.0.0" } });
    await fireEvent.input(screen.getByLabelText("标签附注"), { target: { value: "signed release" } });
    await fireEvent.click(document.querySelector("[data-tag-sign]")!);
    await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));

    await vi.waitFor(() =>
      expect(createTag).toHaveBeenCalledWith("/repo", "v2.0.0", "b".repeat(40), "signed release", 3, 7, true),
    );

    // 切换目标远程为 upstream。
    const remoteSelect = await vi.waitFor(() => {
      const el = document.querySelector<HTMLSelectElement>("[data-tag-remote-select]");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.change(remoteSelect, { target: { value: "upstream" } });

    // 删除远程标签通过行尾「⋯」菜单触发，遇 auth 失败自动触发 onAuthRequired 并携凭据重试；默认不删除本地标签。
    const moreBtn = await screen.findByRole("button", { name: "标签 v1.0.0 的更多操作" });
    await fireEvent.click(moreBtn);
    const delRemoteItem = await within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).findByRole("menuitem", {
      name: "从远程删除（upstream）…",
    });
    await fireEvent.click(delRemoteItem);
    const dialog = await screen.findByRole("dialog", { name: /删除远程标签/ });
    expect(dialog.textContent).toContain("upstream");
    await fireEvent.click(within(dialog).getByRole("button", { name: /^删除远程标签$/ }));

    await vi.waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(deleteRemoteTag).toHaveBeenLastCalledWith(
        "/repo",
        "upstream",
        "v1.0.0",
        false,
        true,
        3,
        7,
        { username: "alice", password: "tok", remember: false },
      ),
    );
    expect(deleteTag).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("upstream"));
  });
});

describe("标签视图（pane 布局）", () => {
  const second = { ...existing, name: "v2.0.0", targetOid: "b".repeat(40), message: "" };

  beforeEach(() => {
    tagState.mockReset();
    createTag.mockReset();
    deleteTag.mockReset();
    pushTag.mockReset();
    tagRemoteState.mockReset();
    tagRemoteState.mockResolvedValue([{ name: "v1.0.0", oid: "a".repeat(40) }]);
    remoteState.mockReset();
    remoteState.mockResolvedValue({ remotes: [{ name: "origin" }] });
    tagState.mockResolvedValue({ generation: 3, tags: [existing, second], snapshot: opened.snapshot });
  });

  function mountPane(extra: Record<string, unknown> = {}) {
    const props = {
      opened,
      disabled: false,
      onBusy: vi.fn(),
      onSnapshot: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onOpenHistory: vi.fn(),
      nextId: () => 7,
      layout: "pane" as const,
      ...extra,
    };
    const view = render(TagManager, { props });
    return { props, view };
  }

  const detail = () => document.querySelector<HTMLElement>("[data-tag-detail]")!;

  it("左栏列出全部标签，默认选中第一项并在右侧显示详情", async () => {
    mountPane();
    const list = await screen.findByRole("listbox", { name: "标签" });
    await vi.waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
    const options = within(list).getAllByRole("option");
    expect(options.map((option) => option.dataset.tagRow)).toEqual(["v1.0.0", "v2.0.0"]);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(within(detail()).getByRole("heading").textContent).toContain("v1.0.0");
    expect(detail().textContent).toContain("a".repeat(40));
    expect(detail().textContent).toContain("release");
    await vi.waitFor(() => expect(within(detail()).getByText("已推送")).toBeTruthy());
    expect(within(detail()).queryByRole("button", { name: /推送到/ })).toBeNull();
    expect(within(detail()).getByRole("button", { name: /从远程删除/ })).toBeTruthy();
  });

  it("点击或方向键切换选中，详情随之更新；查看提交交给宿主", async () => {
    const { props } = mountPane();
    const list = await screen.findByRole("listbox", { name: "标签" });
    await vi.waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
    await fireEvent.click(within(list).getAllByRole("option")[1]);
    expect(within(detail()).getByRole("heading").textContent).toContain("v2.0.0");
    await vi.waitFor(() => expect(within(detail()).getByRole("button", { name: /推送到 origin/ })).toBeTruthy());

    await fireEvent.keyDown(within(list).getAllByRole("option")[1], { key: "ArrowUp" });
    expect(within(detail()).getByRole("heading").textContent).toContain("v1.0.0");
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v1.0.0"));

    await fireEvent.click(within(detail()).getByRole("button", { name: /查看提交/ }));
    expect(props.onOpenHistory).toHaveBeenCalledWith("a".repeat(40));
  });

  it("搜索只筛左栏列表", async () => {
    mountPane();
    const list = await screen.findByRole("listbox", { name: "标签" });
    await vi.waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
    await fireEvent.input(screen.getByRole("textbox", { name: "搜索标签" }), { target: { value: "v2" } });
    expect(within(list).getAllByRole("option").map((option) => option.dataset.tagRow)).toEqual(["v2.0.0"]);
    expect(within(detail()).getByRole("heading").textContent).toContain("v2.0.0");
  });

  it("新建表单展开在右侧，创建后选中新标签", async () => {
    const created = { ...existing, name: "v3.0.0", message: "" };
    createTag.mockResolvedValue({ generation: 4, tags: [existing, second, created], snapshot: { ...opened.snapshot, generation: 4 } });
    const { props } = mountPane();
    const list = await screen.findByRole("listbox", { name: "标签" });
    await vi.waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    const form = detail().querySelector("[data-tag-create]") as HTMLElement;
    expect(form).toBeTruthy();
    await fireEvent.input(within(form).getByLabelText("标签名称"), { target: { value: "v3.0.0" } });
    await fireEvent.click(within(form).getByRole("button", { name: "创建标签" }));
    await vi.waitFor(() => expect(createTag).toHaveBeenCalledWith("/repo", "v3.0.0", "HEAD", "", 3, 7));
    await vi.waitFor(() => expect(within(detail()).getByRole("heading").textContent).toContain("v3.0.0"));
    expect(detail().querySelector("[data-tag-create]")).toBeNull();
    expect(props.onNotice).toHaveBeenCalledWith("已创建标签 v3.0.0。");
  });

  it("从提交预填目标时直接展开表单，并通知宿主已消费请求", async () => {
    const onInitialTargetConsumed = vi.fn();
    mountPane({ initialTarget: "c".repeat(40), initialTargetSummary: "fix bug", onInitialTargetConsumed });
    await vi.waitFor(() => expect(detail().querySelector("[data-tag-target-summary]")?.textContent).toContain("fix bug"));
    expect(onInitialTargetConsumed).toHaveBeenCalled();
    expect((screen.getByLabelText("目标提交") as HTMLInputElement).value).toBe("c".repeat(40));
  });

  it("删除本地标签仍需确认", async () => {
    deleteTag.mockResolvedValue({ generation: 4, tags: [second], snapshot: { ...opened.snapshot, generation: 4 } });
    mountPane();
    const list = await screen.findByRole("listbox", { name: "标签" });
    await vi.waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
    await fireEvent.click(within(detail()).getByRole("button", { name: /删除本地标签/ }));
    expect(deleteTag).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "删除标签" }));
    await vi.waitFor(() => expect(deleteTag).toHaveBeenCalledWith("/repo", "v1.0.0", true, 3, 7));
    await vi.waitFor(() => expect(within(list).getAllByRole("option").map((option) => option.dataset.tagRow)).toEqual(["v2.0.0"]));
    expect(within(detail()).getByRole("heading").textContent).toContain("v2.0.0");
  });
});
