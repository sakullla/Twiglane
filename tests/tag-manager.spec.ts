import { tick } from "svelte";
import { CheckoutContexts } from "../src/lib/checkout-context";
import type { TagReading } from "../src/lib/tags";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppFailure, HttpCredential, OpenedRepository } from "../src/lib/types";

const tagState = vi.hoisted(() => vi.fn());
const createTag = vi.hoisted(() => vi.fn());
const deleteTag = vi.hoisted(() => vi.fn());
const deleteRemoteTag = vi.hoisted(() => vi.fn());
const pushTag = vi.hoisted(() => vi.fn());
const tagRemoteState = vi.hoisted(() => vi.fn());
const remoteState = vi.hoisted(() => vi.fn());
const tagRange = vi.hoisted(() => vi.fn());
const compareFiles = vi.hoisted(() => vi.fn());
const resolveRevision = vi.hoisted(() => vi.fn());

const tagMove = vi.hoisted(() => vi.fn());
const tagPushForce = vi.hoisted(() => vi.fn());
const tagFetch = vi.hoisted(() => vi.fn());
const checkoutCommit = vi.hoisted(() => vi.fn());
const createBranchFrom = vi.hoisted(() => vi.fn());
/**
 * 可变的 api 替身：compareFilesPage / tagVerify 默认不提供（与旧后端一致，原有用例走 compareFiles、不自动验证），
 * 新用例按需挂上再移除。
 */
const apiMock = vi.hoisted(
  () =>
    ({}) as Record<string, unknown>,
);

vi.mock("../src/lib/api", () => {
  Object.assign(apiMock, {
    tagState,
    tagRemoteState,
    createTag,
    deleteTag,
    deleteRemoteTag,
    pushTag,
    remoteState,
    tagRange,
    compareFiles,
    resolveRevision,
    tagMove,
    tagPushForce,
    tagFetch,
    checkoutCommit,
    createBranchFrom,
  });
  return { api: apiMock };
});

import { formatAuthoredAt } from "../src/lib/history";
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

/** 打开标签详情工具栏的「更多」，返回菜单。 */
async function openDetailMore(name?: string): Promise<HTMLElement> {
  await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-tag-detail] [data-tag-detail-more]")!);
  return screen.getByRole("menu", name ? { name: `标签 ${name} 的操作` } : undefined);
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
      await waitFor(() => expect(statusOf("v2.0.0")).toBeNull());
      expect(tagRemoteState).toHaveBeenCalledWith("/repo", "origin");
      expect(statusOf("v3.0.0")).toBe("远程不同");
      expect(statusOf("v4.0.0")).toBe("未推送");
      expect(pushButtonOf("v2.0.0")).toBeNull();
      expect(pushButtonOf("v3.0.0")).toBeNull();
      expect(pushButtonOf("v4.0.0")?.textContent).toContain("推送");
      const conflict = screen.getByText("v3.0.0").closest(".tag-row")?.querySelector("[data-remote-status]");
      expect(conflict?.getAttribute("title")).toContain("普通推送不会覆盖");
    });

    it("推送成功后变为已推送并重新核对远程", async () => {
      tagRemoteState.mockResolvedValueOnce([]).mockResolvedValue([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      pushTag.mockResolvedValue({ generation: 5, tags: [existing], snapshot: { ...opened.snapshot, generation: 5 } });
      mountTags();
      await waitFor(() => expect(statusOf("v1.0.0")).toBe("未推送"));
      await fireEvent.click(screen.getByRole("button", { name: "推送" }));
      await waitFor(() => expect(statusOf("v1.0.0")).toBeNull());
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("button", { name: "推送" })).toBeNull();
    });

    it("读不到远程时标签照常显示为未知，推送按钮保留，也不报错打断", async () => {
      tagRemoteState.mockRejectedValue({ code: "tag_remote_failed", message: "无法读取远程标签。 fatal: no remote" });
      const onFailure = vi.fn();
      mountTags({ onFailure });
      await waitFor(() => expect(statusOf("v1.0.0")).toBe("远程状态未知"));
      expect(screen.getByRole("button", { name: "推送" })).toBeTruthy();
      expect(screen.getByText("远程状态未知").getAttribute("title")).toContain("无法读取远程标签");
      expect(onFailure).not.toHaveBeenCalled();
    });

    it("远程迟迟不返回时列表先显示，不阻塞操作", async () => {
      tagRemoteState.mockReturnValue(new Promise(() => {}));
      mountTags();
      await waitFor(() => expect(statusOf("v1.0.0")).toBe("正在检查远程"));
      expect(screen.getByRole("button", { name: "推送" }).hasAttribute("disabled")).toBe(false);
      expect(screen.getByRole("button", { name: "新建标签" })).toBeTruthy();
    });

    it("generation 变化不重跑 ls-remote，手动刷新才重跑", async () => {
      const view = mountTags();
      await waitFor(() => expect(statusOf("v1.0.0")).toBe("未推送"));
      for (const generation of [4, 5, 6]) {
        await view.rerender({ opened: { ...opened, generation } });
        await waitFor(() => expect(tagState.mock.lastCall?.[1]).toBe(generation));
      }
      expect(tagRemoteState).toHaveBeenCalledTimes(1);

      tagRemoteState.mockResolvedValue([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      await fireEvent.click(screen.getByRole("button", { name: "刷新远程状态" }));
      await waitFor(() => expect(statusOf("v1.0.0")).toBeNull());
      expect(tagRemoteState).toHaveBeenCalledTimes(2);
    });

    it.each(["保留", "卸载"])("远程查询在途时不报错，%s面板决定是否重试", async (action) => {
      tagRemoteState
        .mockRejectedValueOnce({ code: "duplicate", message: "该操作正在执行，未重复启动。" })
        .mockResolvedValueOnce([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      const onFailure = vi.fn();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const view = mountTags({ onFailure });
        await vi.advanceTimersByTimeAsync(0);
        expect(tagRemoteState).toHaveBeenCalledTimes(1);
        expect(statusOf("v1.0.0")).toBe("正在检查远程");
        if (action === "卸载") view.unmount();
        await vi.advanceTimersByTimeAsync(800);
        expect(tagRemoteState).toHaveBeenCalledTimes(action === "卸载" ? 1 : 2);
        if (action === "保留") expect(statusOf("v1.0.0")).toBeNull();
        expect(onFailure).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("切换仓库或远程时丢弃过期响应", async () => {
      let late: (value: unknown) => void = () => {};
      tagRemoteState.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
      const view = mountTags();
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(1));

      tagRemoteState.mockResolvedValueOnce([]);
      const other = { ...opened, summary: { name: "other", path: "/other" } };
      await view.rerender({ opened: other });
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledWith("/other", "origin"));
      await waitFor(() => expect(statusOf("v1.0.0")).toBe("未推送"));

      late([{ name: "v1.0.0", oid: "a".repeat(40) }]);
      await tick();
      await tick();
      expect(statusOf("v1.0.0")).toBe("未推送");

      tagRemoteState.mockResolvedValueOnce([{ name: "v1.0.0", oid: "f".repeat(40) }]);
      const upstream = { ...other.snapshot.branch, upstream: "fork/main" };
      await view.rerender({ opened: { ...other, snapshot: { ...other.snapshot, branch: upstream } } });
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledWith("/other", "fork"));
      await waitFor(() => expect(statusOf("v1.0.0")).toBe("远程不同"));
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
    await waitFor(() => expect(pushTag).toHaveBeenCalledWith("/repo", "origin", "v1.0.0", 3, 7));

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
    await waitFor(() => expect(createTag).toHaveBeenCalledWith("/repo", "v2.0.0", "HEAD", "second release", 3, 7));
    expect(props.onFailure).not.toHaveBeenCalled();
  });

  it("新建表单按需展开：打开时不显示，创建或取消后收起，焦点回到新建按钮", async () => {
    createTag.mockResolvedValue({ generation: 4, tags: [existing], snapshot: { ...opened.snapshot, generation: 4 } });
    renderTags();
    await screen.findByText("v1.0.0");
    expect(screen.queryByLabelText("标签名称")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("标签名称")));
    expect(screen.queryByText("v1.0.0"), "表单替换列表，不同时铺开").toBeNull();
    await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "draft" } });
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "新建标签" })));
    expect(screen.queryByLabelText("标签名称")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    // 取消后不留草稿：重新打开时与 pane 一致，只预填推荐的下一个版本号。
    expect((screen.getByLabelText("标签名称") as HTMLInputElement).value, "取消后不留草稿").toBe("v1.0.1");
    await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v2.0.0" } });
    await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));
    await waitFor(() => expect(screen.queryByLabelText("标签名称")).toBeNull());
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
    await waitFor(() => expect(document.querySelector("[data-tag-create]")).toBeNull());
  });

  it("创建失败时表单留着，焦点回到名称", async () => {
    createTag.mockRejectedValue({ code: "unknown", message: "已存在" });
    const props = renderTags();
    await screen.findByText("v1.0.0");
    await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
    await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v1.0.5" } });
    await fireEvent.click(screen.getByRole("button", { name: "创建标签" }));
    await waitFor(() => expect(props.onFailure).toHaveBeenCalled());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("标签名称")));
    expect((screen.getByLabelText("标签名称") as HTMLInputElement).value).toBe("v1.0.5");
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
    await waitFor(() => expect(createTag).toHaveBeenCalled());
    await tick();
    expect((screen.getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.keyDown(input, { key: "Escape" });
    await tick();
    expect(screen.queryByLabelText("标签名称")).toBeTruthy();
    finish({ generation: 4, tags: [existing], snapshot: { ...opened.snapshot, generation: 4 } });
    await waitFor(() => expect(screen.queryByLabelText("标签名称")).toBeNull());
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
    await waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
    expect(within(dialog).getByRole("list", { name: "要删除的标签" }).textContent).toContain("v1.0.0");
    expect(dialog.textContent).toContain("远程上的同名标签不会删除");
    expect(list.hidden, "列表留在原处").toBe(false);
    await fireEvent.click(document.activeElement!);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("dialog")).toBeNull();

    await fireEvent.click(trigger);
    await fireEvent.click(within(screen.getByRole("menu", { name: "标签 v1.0.0 的操作" })).getByRole("menuitem", { name: "删除本地标签…" }));
    await waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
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
    await waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
    await fireEvent.click(screen.getByRole("button", { name: /^删除标签$/ }));
    await waitFor(() => expect(deleteTag).toHaveBeenCalled());
    await tick();
    expect((screen.getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await tick();
    expect(screen.getByRole("dialog", { name: "删除本地标签" }), "写入在途不收起").toBeTruthy();
    fail({ code: "unknown", message: "删不掉" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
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
    await waitFor(() => expect(deleteTag).toHaveBeenCalledWith("/repo", "v1.0.0", true, 3, 7));
    await waitFor(() => expect(screen.queryByText("v1.0.0")).toBeNull());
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

    await waitFor(() =>
      expect(createTag).toHaveBeenCalledWith("/repo", "v2.0.0", "b".repeat(40), "signed release", 3, 7, true),
    );

    // 切换目标远程为 upstream。
    const remoteSelect = await waitFor(() => {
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

    await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
    await waitFor(() =>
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

  describe("R4 排序切换与时间显示（dialog 布局）", () => {
    const T = 1_700_000_000;
    const olderHigh = {
      name: "2.1.0",
      targetOid: "b".repeat(40),
      message: "backend release",
      createdAt: T + 100,
      annotated: false,
      taggedAt: null,
    };
    const newerLow = {
      name: "1.2.0",
      targetOid: "a".repeat(40),
      message: "frontend release",
      createdAt: T + 50,
      annotated: true,
      taggedAt: T + 500,
    };
    const zeroTime = {
      name: "0.9.0",
      targetOid: "c".repeat(40),
      message: "legacy",
      createdAt: 0,
      annotated: false,
      taggedAt: null,
    };

    const rowNames = () =>
      Array.from(document.querySelectorAll<HTMLElement>(".tag-row .lr-title > span:first-child")).map(
        (el) => el.textContent?.trim(),
      );

    it("默认按时间倒序（优先 taggedAt、0 时间置后），行时间使用 tagTimestamp，并支持切换版本号倒序", async () => {
      tagState.mockResolvedValue({
        generation: 3,
        tags: [olderHigh, newerLow, zeroTime],
        snapshot: opened.snapshot,
      });
      renderTags();
      await waitFor(() => expect(rowNames()).toEqual(["1.2.0", "2.1.0", "0.9.0"]));

      const timeBtn = document.querySelector<HTMLButtonElement>('[data-tag-sort="time"]')!;
      const versionBtn = document.querySelector<HTMLButtonElement>('[data-tag-sort="version"]')!;
      expect(timeBtn.getAttribute("aria-pressed")).toBe("true");
      expect(versionBtn.getAttribute("aria-pressed")).toBe("false");

      // Dialog 行时间统一取 tagTimestamp（优先 taggedAt 而非 createdAt）
      const newerRow = screen.getByText("1.2.0").closest(".tag-row")!;
      expect(newerRow.textContent).toContain(formatAuthoredAt(T + 500));
      expect(newerRow.textContent).not.toContain(formatAuthoredAt(T + 50));

      await fireEvent.click(versionBtn);
      expect(rowNames()).toEqual(["2.1.0", "1.2.0", "0.9.0"]);
      expect(versionBtn.getAttribute("aria-pressed")).toBe("true");
      expect(timeBtn.getAttribute("aria-pressed")).toBe("false");
    });

    it("受控 sortOrder / onSortOrder 支持与外部状态同步", async () => {
      tagState.mockResolvedValue({
        generation: 3,
        tags: [olderHigh, newerLow],
        snapshot: opened.snapshot,
      });
      const onSortOrder = vi.fn();
      const baseProps = {
        opened,
        disabled: false,
        onBusy: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenHistory: vi.fn(),
        nextId: () => 7,
        sortOrder: "time" as const,
        onSortOrder,
      };
      const view = render(TagManager, { props: baseProps });
      await waitFor(() => expect(rowNames()).toEqual(["1.2.0", "2.1.0"]));

      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-sort="version"]')!);
      expect(onSortOrder).toHaveBeenCalledWith("version");
      // 受控模式以父级 sortOrder 为准
      expect(rowNames()).toEqual(["1.2.0", "2.1.0"]);

      await view.rerender({ ...baseProps, sortOrder: "version" as const });
      expect(rowNames()).toEqual(["2.1.0", "1.2.0"]);
      expect(document.querySelector('[data-tag-sort="version"]')?.getAttribute("aria-pressed")).toBe("true");
    });
  });
});

describe("标签视图（pane 布局）", () => {
  const T = 1_700_000_000;
  /** 列表按版本从新到旧：v2.0.0 是附注标签，v1.0.0 是轻量标签（上一个标签）。 */
  const annotatedTag = {
    name: "v2.0.0",
    targetOid: "b".repeat(40),
    message: "second release",
    createdAt: T + 200,
    annotated: true,
    signed: false,
    tagger: "Alice",
    taggedAt: T + 200,
    body: "",
    commitSubject: "feat: second",
    commitAuthor: "Bob",
    committedAt: T + 100,
  };
  const lightweightTag = {
    name: "v1.0.0",
    targetOid: "a".repeat(40),
    message: "",
    createdAt: T,
    annotated: false,
    signed: false,
    tagger: null,
    taggedAt: null,
    body: "",
    commitSubject: "chore: init",
    commitAuthor: "Bob",
    committedAt: T,
  };

  function commit(oid: string, summary: string) {
    return { oid, parents: [], summary, authorName: "Bob", authorEmail: "bob@example.com", authoredAt: T, labels: [] };
  }

  function rangeOf(headOid: string, baseOid: string | null, commits = [commit(headOid, `commit ${headOid.slice(0, 1)}`)], extra: Record<string, unknown> = {}) {
    return { generation: 3, headOid, baseOid, total: commits.length, offset: 0, pageSize: 100, hasMore: false, commits, inCurrentBranch: true, ...extra };
  }

  beforeEach(() => {
    tagState.mockReset();
    createTag.mockReset();
    deleteTag.mockReset();
    deleteRemoteTag.mockReset();
    pushTag.mockReset();
    tagRemoteState.mockReset();
    tagRange.mockReset();
    compareFiles.mockReset();
    resolveRevision.mockReset();
    tagRemoteState.mockResolvedValue([{ name: "v1.0.0", oid: "a".repeat(40) }]);
    remoteState.mockReset();
    remoteState.mockResolvedValue({ remotes: [{ name: "origin" }] });
    tagState.mockResolvedValue({ generation: 3, tags: [annotatedTag, lightweightTag], snapshot: opened.snapshot });
    tagRange.mockImplementation(async (_path: string, headOid: string, baseOid: string | null) => rangeOf(headOid, baseOid));
    compareFiles.mockResolvedValue({
      generation: 3,
      base: "a".repeat(40),
      head: "b".repeat(40),
      files: [{ path: "src/main.ts", originalPath: null, status: "modified", additions: 4, deletions: 1 }],
    });
    resolveRevision.mockResolvedValue({ generation: 3, input: "HEAD", oid: "a".repeat(40), summary: "head commit", authorName: "Bob", authoredAt: T });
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
  const heading = () => within(detail()).getByRole("heading", { level: 2 });
  const rowOf = (name: string) => document.querySelector<HTMLElement>(`[data-tag-row="${name}"]`)!;

  async function listReady(count = 2) {
    const list = await screen.findByRole("listbox", { name: "标签" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(count));
    return list;
  }

  async function openDangerMenu(name: string) {
    await fireEvent.click(within(detail()).getByRole("button", { name: `标签 ${name} 的更多操作` }));
    return screen.getByRole("menu", { name: `标签 ${name} 的操作` });
  }

  it("左栏列出全部标签，默认选中第一项；详情区由标签头、事实区和变更区组成", async () => {
    mountPane();
    const list = await listReady();
    const options = within(list).getAllByRole("option");
    expect(options.map((option) => option.dataset.tagRow)).toEqual(["v2.0.0", "v1.0.0"]);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(heading().textContent).toContain("v2.0.0");
    expect(detail().textContent).toContain("b".repeat(40));
    await waitFor(() => expect(within(detail()).getByRole("button", { name: /推送到 origin/ })).toBeTruthy());
    // 危险操作不再行内平铺，收进「⋯」。
    expect(within(detail()).queryByRole("button", { name: /删除本地标签/ })).toBeNull();
    expect(within(detail()).queryByRole("button", { name: /从远程删除/ })).toBeNull();
    expect(detail().querySelector("[data-tag-changes]")).toBeTruthy();
  });

  it("点击或方向键切换选中，详情随之更新；查看提交交给宿主", async () => {
    const { props } = mountPane();
    const list = await listReady();
    await fireEvent.click(within(list).getAllByRole("option")[1]);
    expect(heading().textContent).toContain("v1.0.0");
    // 已推送是正常状态，不再标注；推送按钮随之消失。
    await waitFor(() => expect(detail().querySelector("[data-remote-status]")).toBeNull());
    expect(within(detail()).queryByRole("button", { name: /推送到/ })).toBeNull();

    await fireEvent.keyDown(within(list).getAllByRole("option")[1], { key: "ArrowUp" });
    expect(heading().textContent).toContain("v2.0.0");
    await waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v2.0.0"));

    await fireEvent.click(within(detail()).getByRole("button", { name: /查看提交/ }));
    expect(props.onOpenHistory).toHaveBeenCalledWith("b".repeat(40));
  });

  describe("换仓与连续操作", () => {
    it("按作者、哈希前缀和附注组合搜索，详情只操作可见的版本，无匹配时不提供推送", async () => {
      mountPane();
      await listReady();
      await fireEvent.click(rowOf(lightweightTag.name));
      const search = screen.getByRole("textbox", { name: "搜索标签" });
      search.focus();
      await fireEvent.input(search, { target: { value: "aLice bbb RELEase" } });
      expect(heading().textContent).toContain(annotatedTag.name);
      expect(rowOf(annotatedTag.name).getAttribute("aria-selected")).toBe("true");
      expect(document.querySelector("[data-tag-push-all]")).toBeNull();
      await fireEvent.input(search, { target: { value: "Bob 未命中" } });
      expect(detail().querySelector("[role=toolbar]")).toBeNull();
      expect(detail().textContent).toContain("没有匹配");
      await fireEvent.keyDown(search, { key: "Escape", isComposing: true });
      expect((search as HTMLInputElement).value).toBe("Bob 未命中");
      await fireEvent.keyDown(search, { key: "Escape" });
      expect(heading().textContent).toContain(lightweightTag.name);
      await fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() => expect(document.activeElement).toBe(rowOf(lightweightTag.name)));
      await fireEvent.keyDown(rowOf(lightweightTag.name), { key: "PageUp" });
      await waitFor(() => expect(document.activeElement).toBe(rowOf(annotatedTag.name)));
    });

    it("点击别的版本或按 Esc 只收起草稿，换仓恢复草稿时历史目标须经确认", async () => {
      const contexts = new CheckoutContexts<TagReading>();
      const first = mountPane({ contexts });
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v3.0.0" } });
      await fireEvent.input(screen.getByLabelText("标签附注"), { target: { value: "仅属于第一个工作树" } });
      await fireEvent.click(rowOf(lightweightTag.name));
      expect(screen.queryByLabelText("标签名称")).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      expect((screen.getByLabelText("标签名称") as HTMLInputElement).value).toBe("v3.0.0");
      await fireEvent.keyDown(screen.getByLabelText("标签名称"), { key: "Escape", isComposing: true });
      expect(screen.getByLabelText("标签名称")).toBeTruthy();
      await fireEvent.keyDown(screen.getByLabelText("标签名称"), { key: "Escape" });
      first.view.unmount();
      const second = mountPane({ contexts, opened: { ...opened, summary: { ...opened.summary, path: "/different" } } });
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      expect((screen.getByLabelText("标签附注") as HTMLTextAreaElement).value).toBe("");
      second.view.unmount();
      const oid = "c".repeat(40);
      mountPane({ contexts, initialTarget: oid, initialTargetSummary: "新目标" });
      await listReady();
      expect((screen.getByLabelText("标签附注") as HTMLTextAreaElement).value).toBe("仅属于第一个工作树");
      expect((screen.getByRole("button", { name: "创建标签" }) as HTMLButtonElement).disabled).toBe(true);
      await fireEvent.submit(document.querySelector("[data-tag-create]")!);
      expect(createTag).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByRole("button", { name: "改用选中提交" }));
      expect((screen.getByLabelText("目标提交") as HTMLInputElement).value).toBe(oid);
      await fireEvent.click(screen.getByRole("button", { name: "取消" }));
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      expect((screen.getByLabelText("标签附注") as HTMLTextAreaElement).value).toBe("");
    });

    it("晚到的旧代次失败不覆盖新标签，已卸载的成功也不交回快照", async () => {
      let rejectOld!: (error: unknown) => void;
      tagState.mockReturnValueOnce(new Promise((_, reject) => (rejectOld = reject)));
      const { view, props } = mountPane();
      await waitFor(() => expect(tagState).toHaveBeenCalledTimes(1));
      const newer = { ...opened, generation: 4, snapshot: { ...opened.snapshot, generation: 4 } };
      tagState.mockResolvedValueOnce({ generation: 4, tags: [lightweightTag], snapshot: newer.snapshot });
      await view.rerender({ opened: newer });
      await listReady(1);
      rejectOld({ code: "stale", message: "旧标签" });
      await tick();
      await tick();
      expect(heading().textContent).toContain(lightweightTag.name);
      expect(props.onFailure).not.toHaveBeenCalled();
      let resolveOld!: (value: unknown) => void;
      tagState.mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)));
      await view.rerender({ opened: { ...newer, generation: 5 } });
      await waitFor(() => expect(tagState).toHaveBeenCalledTimes(3));
      view.unmount();
      resolveOld({ tags: [annotatedTag], snapshot: { ...opened.snapshot, generation: 7 } });
      await tick();
      await tick();
      expect(props.onSnapshot).not.toHaveBeenCalled();
    });

    it("重读撤销上一代的删除确认，失败不保留可写详情，重试重新取得标签", async () => {
      const { view } = mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf(annotatedTag.name), { key: "Delete" });
      expect(screen.getByRole("dialog")).toBeTruthy();
      tagState.mockRejectedValueOnce({ code: "git_failed", message: "无法读取本地标签" });
      await view.rerender({ opened: { ...opened, generation: 4 } });
      await screen.findByText("无法读取本地标签");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(detail().querySelector("[role=toolbar]")).toBeNull();
      expect(document.querySelector("[data-tag-push-all]")).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await listReady();
      expect(deleteTag).not.toHaveBeenCalled();
    });

    it("切换版本后旧日志即使成功生成也不改写剪贴板", async () => {
      let finish!: (result: unknown) => void;
      const generate = vi.fn().mockReturnValue(new Promise((resolve) => (finish = resolve)));
      apiMock.tagChangelogExport = generate;
      const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      try {
        const { props } = mountPane();
        await listReady();
        await waitFor(() => expect(detail().querySelector("[data-copy-changelog]")).toBeTruthy());
        await fireEvent.click(detail().querySelector("[data-copy-changelog]")!);
        expect(generate).toHaveBeenCalledTimes(1);
        await fireEvent.click(rowOf(lightweightTag.name));
        finish({ content: "旧版", written: 1 });
        await tick();
        expect(writeText).not.toHaveBeenCalled();
        writeText.mockRejectedValueOnce(new Error("拒绝访问剪贴板"));
        const copy = screen.getByRole("button", { name: "复制标签名" });
        await fireEvent.click(copy);
        await waitFor(() => expect(props.onFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "clipboard" })));
        expect(copy.getAttribute("title")).toBe("复制标签名");
      } finally {
        delete apiMock.tagChangelogExport;
        if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    });

    it("单标签推送在等待登录期间仓库代次变化，不使用新代次续写", async () => {
      const login = vi.fn().mockReturnValue(true);
      pushTag.mockRejectedValueOnce({ code: "auth", message: "需要登录", authTarget: { scheme: "https", host: "example.com" } });
      const { view, props } = mountPane({ onAuthRequired: login });
      await listReady();
      await fireEvent.click(within(detail()).getByRole("button", { name: "推送到 origin" }));
      await waitFor(() => expect(login).toHaveBeenCalledTimes(1));
      await view.rerender({ opened: { ...opened, generation: 4 } });
      await login.mock.calls[0][2]({ username: "dev", password: "", remember: false });
      expect(pushTag).toHaveBeenCalledTimes(1);
      expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("重新核对"));
    });

    it("收起标签信息后可用方向键切换文件和提交页签", async () => {
      mountPane();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "收起标签信息" }));
      expect(detail().querySelector("[data-tag-note]")).toBeNull();
      expect(detail().querySelector("[data-tag-commit-subject]")).toBeTruthy();
      await fireEvent.keyDown(screen.getByRole("tab", { name: /提交/ }), { key: "ArrowRight" });
      const files = screen.getByRole("tab", { name: /文件/ });
      expect(files.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(files);
      await fireEvent.keyDown(files, { key: "Home" });
      expect(screen.getByRole("tab", { name: /提交/ }).getAttribute("tabindex")).toBe("0");
    });
  });

  describe("R1 类型显示", () => {
    it("附注标签显示类型、打标签人和附注，超过 6 行折叠可展开", async () => {
      const body = ["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7"].join("\n");
      tagState.mockResolvedValue({ generation: 3, tags: [{ ...annotatedTag, signed: true, body }, lightweightTag], snapshot: opened.snapshot });
      mountPane();
      await listReady();
      expect(within(detail()).getByText("附注标签")).toBeTruthy();
      expect(within(detail()).getByText("已签名")).toBeTruthy();
      expect(detail().textContent).toContain("Alice");
      const note = detail().querySelector("[data-tag-note]")!;
      expect(note.textContent).toContain("second release");
      expect(note.textContent).not.toContain("line 7");
      await fireEvent.click(within(detail()).getByRole("button", { name: /展开/ }));
      expect(detail().querySelector("[data-tag-note]")!.textContent).toContain("line 7");
    });

    it("轻量标签不显示附注区，显示目标提交标题并注明「提交」", async () => {
      mountPane();
      await listReady();
      expect(rowOf("v1.0.0").textContent).toContain("提交：chore: init");
      expect(rowOf("v2.0.0").textContent).toContain("second release");
      await fireEvent.click(rowOf("v1.0.0"));
      expect(within(detail()).getByText("轻量标签")).toBeTruthy();
      expect(detail().querySelector("[data-tag-note]")).toBeNull();
      expect(detail().querySelector("[data-tag-commit-subject]")?.textContent).toBe("chore: init");
      expect(detail().textContent).toContain("提交");
      expect(detail().textContent).not.toContain("轻量标签没有打标签人");
    });

    it("旧后端缺字段时显示「类型未知」，不冒充附注标签", async () => {
      tagState.mockResolvedValue({ generation: 3, tags: [{ ...existing }], snapshot: opened.snapshot });
      mountPane();
      await listReady(1);
      expect(rowOf("v1.0.0").dataset.tagKind).toBe("unknown");
      expect(within(detail()).getByText("类型未知")).toBeTruthy();
      expect(within(detail()).queryByText("附注标签")).toBeNull();
      expect(detail().querySelector("[data-tag-note]")).toBeNull();
    });
  });

  describe("R2 列表降噪", () => {
    it("已推送的标签不显示远程 chip，未推送才显示；时间悬停给出绝对时间", async () => {
      mountPane();
      await listReady();
      await waitFor(() => expect(rowOf("v2.0.0").querySelector("[data-remote-status]")?.textContent).toBe("未推送"));
      expect(rowOf("v1.0.0").querySelector("[data-remote-status]")).toBeNull();
      expect(rowOf("v1.0.0").querySelector(".tag-row-icon.pushed")).toBeTruthy();
      const time = rowOf("v1.0.0").querySelector(".tpr-time")!;
      expect(time.getAttribute("title")).toBeTruthy();
    });

    it("检查远程中不显示任何 chip", async () => {
      tagRemoteState.mockReturnValue(new Promise(() => {}));
      mountPane();
      await listReady();
      await tick();
      expect(document.querySelectorAll(".tag-pane-row [data-remote-status]")).toHaveLength(0);
    });

    it("远程不可达时显示未知 chip，刷新按钮给出原因", async () => {
      tagRemoteState.mockRejectedValue({ code: "tag_remote_failed", message: "无法读取远程标签" });
      mountPane();
      await listReady();
      await waitFor(() => expect(rowOf("v2.0.0").querySelector("[data-remote-status]")?.textContent).toBe("远程状态未知"));
      expect(screen.getByRole("button", { name: "刷新远程状态" }).getAttribute("title")).toContain("无法读取远程标签");
    });
  });

  describe("R3 筛选与批量推送", () => {
    const diverged = { ...lightweightTag, name: "v3.0.0", targetOid: "c".repeat(40) };
    const unpushedA = { ...annotatedTag, name: "v5.0.0", targetOid: "e".repeat(40) };
    const unpushedB = { ...annotatedTag, name: "v4.0.0", targetOid: "d".repeat(40) };

    beforeEach(() => {
      tagState.mockResolvedValue({ generation: 3, tags: [unpushedA, unpushedB, diverged, lightweightTag], snapshot: opened.snapshot });
      tagRemoteState.mockResolvedValue([
        { name: "v1.0.0", oid: "a".repeat(40) },
        { name: "v3.0.0", oid: "f".repeat(40) },
      ]);
    });

    const filterButton = (id: string) => document.querySelector<HTMLButtonElement>(`[data-tag-filter="${id}"]`)!;

    it("分段筛选带数量，可与搜索叠加；无匹配时可一键清除", async () => {
      mountPane();
      await listReady(4);
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      expect(filterButton("all").textContent).toContain("4");
      expect(filterButton("unpushed").textContent).toContain("2");
      expect(filterButton("diverged").textContent).toContain("1");

      await fireEvent.click(filterButton("unpushed"));
      const list = screen.getByRole("listbox", { name: "标签" });
      expect(within(list).getAllByRole("option").map((row) => row.dataset.tagRow)).toEqual(["v5.0.0", "v4.0.0"]);
      await fireEvent.input(screen.getByRole("textbox", { name: "搜索标签" }), { target: { value: "v4" } });
      expect(within(list).getAllByRole("option").map((row) => row.dataset.tagRow)).toEqual(["v4.0.0"]);
      await fireEvent.input(screen.getByRole("textbox", { name: "搜索标签" }), { target: { value: "v1" } });
      expect(within(list).queryAllByRole("option")).toHaveLength(0);
      await fireEvent.click(within(list).getByRole("button", { name: "清除搜索 / 筛选" }));
      expect(within(list).getAllByRole("option")).toHaveLength(4);
      expect(filterButton("all").getAttribute("aria-pressed")).toBe("true");
    });

    it("远程状态未知时后两项禁用并说明原因", async () => {
      tagRemoteState.mockRejectedValue({ code: "tag_remote_failed", message: "无法读取远程标签" });
      mountPane();
      await listReady(4);
      await waitFor(() => expect(filterButton("unpushed").title).toContain("无法读取远程标签"));
      expect(filterButton("unpushed").disabled).toBe(true);
      expect(filterButton("diverged").disabled).toBe(true);
      expect(filterButton("all").disabled).toBe(false);
    });

    it("批量推送先确认、串行推送、部分失败后汇报并刷新远程；远程不同的不在范围内", async () => {
      pushTag
        .mockResolvedValueOnce({ generation: 4, tags: [unpushedA, unpushedB, diverged, lightweightTag], snapshot: { ...opened.snapshot, generation: 4 } })
        .mockRejectedValueOnce({ code: "push_rejected", message: "远程拒绝" });
      const { props } = mountPane();
      await listReady(4);
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(filterButton("unpushed"));
      await fireEvent.click(screen.getByRole("button", { name: "推送全部 2 个未推送标签" }));
      const dialog = await screen.findByRole("dialog", { name: "推送未推送的标签" });
      const targets = within(dialog).getByRole("list", { name: "要推送的标签" }).textContent ?? "";
      expect(targets).toContain("v5.0.0");
      expect(targets).toContain("v4.0.0");
      expect(targets).not.toContain("v3.0.0");
      expect(pushTag).not.toHaveBeenCalled();
      await fireEvent.click(within(dialog).getByRole("button", { name: "推送 2 个标签" }));

      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 1，失败 1"));
      expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("v4.0.0：远程拒绝");
      expect(pushTag.mock.calls.map((call) => call[2])).toEqual(["v5.0.0", "v4.0.0"]);
      expect(pushTag.mock.calls[1][3], "第二次用第一次推送后的 generation").toBe(4);
      expect(props.onNotice).toHaveBeenCalledWith("批量推送结束：成功 1，失败 1。");
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(2));
    });

    it("认证失败时交给就地登录，登录后继续推送剩余标签", async () => {
      let retry: ((credential: HttpCredential) => Promise<AppFailure | null>) | null = null;
      const onAuthRequired = vi.fn((_failure: AppFailure, _action: string, next: (credential: HttpCredential) => Promise<AppFailure | null>) => {
        retry = next;
        return true;
      });
      const state = { generation: 4, tags: [unpushedA, unpushedB, diverged, lightweightTag], snapshot: { ...opened.snapshot, generation: 4 } };
      pushTag
        .mockRejectedValueOnce({ code: "auth", message: "需要认证", authTarget: { scheme: "https", host: "example.com" } })
        .mockResolvedValue(state);
      const { props } = mountPane({ onAuthRequired });
      await listReady(4);
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(filterButton("unpushed"));
      await fireEvent.click(screen.getByRole("button", { name: "推送全部 2 个未推送标签" }));
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "推送 2 个标签" }));
      await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
      expect(pushTag).toHaveBeenCalledTimes(1);

      const credential = { username: "alice", password: "tok", remember: false };
      await expect(retry!(credential)).resolves.toBeNull();
      expect(pushTag.mock.calls.slice(1).map((call) => [call[2], call[5]])).toEqual([
        ["v5.0.0", credential],
        ["v4.0.0", credential],
      ]);
      expect(props.onNotice).toHaveBeenCalledWith("已推送 2 个标签到 origin，没有强制覆盖。");
    });

    it("认证暂停后取消登录：汇报已完成与未推送的部分并刷新远程状态", async () => {
      let cancel: (() => void) | undefined;
      const onAuthRequired = vi.fn((_failure: AppFailure, _action: string, _retry: unknown, onCancel?: () => void) => {
        cancel = onCancel;
        return true;
      });
      pushTag
        .mockResolvedValueOnce({ generation: 4, tags: [unpushedA, unpushedB, diverged, lightweightTag], snapshot: { ...opened.snapshot, generation: 4 } })
        .mockRejectedValueOnce({ code: "auth", message: "需要认证", authTarget: { scheme: "https", host: "example.com" } });
      const { props } = mountPane({ onAuthRequired });
      await listReady(4);
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(filterButton("unpushed"));
      await fireEvent.click(screen.getByRole("button", { name: "推送全部 2 个未推送标签" }));
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "推送 2 个标签" }));
      await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(document.body.textContent).toContain("登录后将继续推送剩余 1 个标签"));
      expect(document.querySelector("[data-tag-batch-report]")).toBeNull();
      expect(cancel).toBeTypeOf("function");

      cancel!();
      await tick();
      const report = document.querySelector("[data-tag-batch-report]")?.textContent ?? "";
      expect(report).toContain("成功 1，失败 0");
      expect(report).toContain("未推送 1 个（v4.0.0）");
      expect(document.body.textContent).not.toContain("登录后将继续推送");
      expect(props.onNotice).toHaveBeenCalledWith("已取消登录，批量推送停止：成功 1，失败 0，未推送 1。");
      await waitFor(() => expect(tagRemoteState).toHaveBeenCalledTimes(2));
      expect(pushTag).toHaveBeenCalledTimes(2);
    });
  });

  describe("R4 变更区", () => {
    it("显示自上一个标签以来的提交，点击提交交给历史；文件页签复用已读取的文件统计", async () => {
      tagRange.mockResolvedValue(rangeOf("b".repeat(40), "a".repeat(40), [commit("b".repeat(40), "feat: second"), commit("9".repeat(40), "fix: bug")]));
      const { props } = mountPane();
      await listReady();
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自 v1.0.0 以来 · 2 个提交"));
      expect(tagRange).toHaveBeenCalledWith("/repo", "b".repeat(40), "a".repeat(40), 0, 3, 7);
      expect(detail().querySelector("[data-tag-in-branch]")?.textContent).toContain("已包含");
      await fireEvent.click(within(detail()).getByRole("button", { name: /fix: bug/ }));
      expect(props.onOpenHistory).toHaveBeenCalledWith("9".repeat(40));

      await fireEvent.click(within(detail()).getByRole("tab", { name: /文件/ }));
      await waitFor(() => expect(within(detail()).getByText("main.ts")).toBeTruthy());
      expect(compareFiles).toHaveBeenCalledWith("/repo", "a".repeat(40), "b".repeat(40), 3, 7);
      expect(compareFiles).toHaveBeenCalledTimes(1);
      expect(within(detail()).getByRole("tab", { name: /文件/ }).textContent?.trim()).toBe("文件");
    });

    it("选中标签后标题行直接显示文件数和增删行合计，不必点击或切到文件页签", async () => {
      compareFiles.mockResolvedValue({
        generation: 3,
        base: "a".repeat(40),
        head: "b".repeat(40),
        files: [
          { path: "src/main.ts", originalPath: null, status: "modified", additions: 4, deletions: 1 },
          { path: "src/util.ts", originalPath: null, status: "added", additions: 2, deletions: 2 },
          { path: "logo.png", originalPath: null, status: "modified", binary: true },
        ],
      });
      mountPane();
      await listReady();
      const stats = () => detail().querySelector<HTMLElement>("[data-tag-range-stats]")!;
      await waitFor(() => expect(stats().textContent).toContain("3 个文件"));
      expect(stats().textContent).toContain("+6");
      expect(stats().textContent).toContain("−3");
      expect(stats().textContent).toContain("1 个未计行数");
      expect(within(stats()).queryByRole("button")).toBeNull();
      expect(compareFiles).toHaveBeenCalledTimes(1);
      expect(compareFiles).toHaveBeenCalledWith("/repo", "a".repeat(40), "b".repeat(40), 3, 7);
      expect(within(detail()).getByRole("tab", { name: /提交/ }).getAttribute("aria-selected")).toBe("true");

      // 切到文件页签复用同一次读取。
      await fireEvent.click(within(detail()).getByRole("tab", { name: /文件/ }));
      expect(within(detail()).getByText("main.ts")).toBeTruthy();
      expect(compareFiles).toHaveBeenCalledTimes(1);
    });

    it("文件统计读取中显示占位；失败时只在标题行提示并可重试，提交列表不受影响", async () => {
      let rejectFirst: (reason: unknown) => void = () => {};
      compareFiles.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectFirst = reject)));
      mountPane();
      await listReady();
      const stats = () => detail().querySelector<HTMLElement>("[data-tag-range-stats]")!;
      await waitFor(() => expect(stats().querySelector('[data-tag-stats-state="loading"]')?.textContent).toContain("正在统计文件"));

      rejectFirst({ code: "git_failed", message: "fatal: diff failed" });
      await waitFor(() => expect(stats().querySelector('[data-tag-stats-state="error"]')?.textContent).toContain("文件统计失败"));
      expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("1 个提交");
      expect(detail().querySelector("[data-tag-range-error]")).toBeNull();

      await fireEvent.click(within(stats()).getByRole("button", { name: "重试" }));
      await waitFor(() => expect(stats().textContent).toContain("1 个文件"));
      expect(compareFiles).toHaveBeenCalledTimes(2);
    });

    it("远端组件不支持文件统计时标题行说明不可用，不给重试", async () => {
      compareFiles.mockRejectedValue({ code: "remote_unsupported", message: "unsupported" });
      mountPane();
      await listReady();
      const stats = () => detail().querySelector<HTMLElement>("[data-tag-range-stats]")!;
      await waitFor(() => expect(stats().querySelector('[data-tag-stats-state="unsupported"]')?.textContent).toContain("远端组件不支持"));
      expect(within(stats()).queryByRole("button")).toBeNull();
      expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("1 个提交");
    });

    it("第一个标签自仓库起点，「打开完整对比」不可用", async () => {
      mountPane({ onCompare: vi.fn() });
      await listReady();
      await fireEvent.click(rowOf("v1.0.0"));
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自仓库起点 · 1 个提交"));
      expect(tagRange).toHaveBeenLastCalledWith("/repo", "a".repeat(40), null, 0, 3, 7);
      expect((within(detail()).getByRole("button", { name: /打开完整对比/ }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("与上一个标签指向同一提交时说明 0 个提交", async () => {
      tagRange.mockResolvedValue(rangeOf("b".repeat(40), "a".repeat(40), []));
      mountPane();
      await listReady();
      await waitFor(() => expect(detail().querySelector("[data-tag-range-empty]")?.textContent).toContain("与上一个标签指向同一提交"));
    });

    it("详情「更多」可与当前分支或上一个标签对比，工具栏不再单独占位", async () => {
      const onCompare = vi.fn();
      mountPane({ onCompare });
      await listReady();
      const actions = within(detail()).getByRole("toolbar", { name: "标签 v2.0.0 的主要操作" });
      expect(within(actions).queryByRole("button", { name: /对比|检出|验证签名/ })).toBeNull();
      const menu = await openDetailMore("v2.0.0");
      await fireEvent.click(within(menu).getByRole("menuitem", { name: "与上一个标签 v1.0.0 对比…" }));
      expect(onCompare).toHaveBeenCalledWith(
        { kind: "tag", name: "v2.0.0", oid: "b".repeat(40) },
        { kind: "tag", name: "v1.0.0", oid: "a".repeat(40) },
      );
      await fireEvent.click(within(await openDetailMore("v2.0.0")).getByRole("menuitem", { name: "与当前分支对比…" }));
      expect(onCompare).toHaveBeenLastCalledWith({ kind: "tag", name: "v2.0.0", oid: "b".repeat(40) });
    });

    it("读取失败只影响变更区，可重试", async () => {
      tagRange.mockRejectedValueOnce({ code: "git_failed", message: "fatal: bad object" });
      mountPane();
      await listReady();
      await waitFor(() => expect(detail().querySelector("[data-tag-range-error]")?.textContent).toContain("fatal: bad object"));
      expect(heading().textContent).toContain("v2.0.0");
      await fireEvent.click(within(detail()).getByRole("button", { name: "重试" }));
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("1 个提交"));
    });
  });

  describe("R5 局部快捷键", () => {
    it("列表上 Enter 查看提交、Delete 打开删除确认（焦点在取消），n 新建，/ 聚焦搜索", async () => {
      const { props } = mountPane();
      await listReady();
      const row = rowOf("v2.0.0");
      row.focus();
      await fireEvent.keyDown(row, { key: "Enter" });
      expect(props.onOpenHistory).toHaveBeenCalledWith("b".repeat(40));

      await fireEvent.keyDown(row, { key: "Delete" });
      const dialog = await screen.findByRole("dialog", { name: "删除本地标签" });
      await waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));
      await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(document.activeElement).toBe(rowOf("v2.0.0")));

      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "/" });
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "搜索标签" })));

      rowOf("v2.0.0").focus();
      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "n" });
      await waitFor(() => expect(detail().querySelector("[data-tag-create]")).toBeTruthy());
    });

    it("新建表单打开时按 / 只聚焦搜索，表单和已填内容保留", async () => {
      mountPane();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      const input = screen.getByLabelText("标签名称") as HTMLInputElement;
      await fireEvent.input(input, { target: { value: "v9.9.9" } });
      const clear = screen.getByRole("button", { name: "清空标签名称" });
      clear.focus();
      await fireEvent.keyDown(clear, { key: "/" });
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "搜索标签" })));
      expect(detail().querySelector("[data-tag-create]")).toBeTruthy();
      expect((screen.getByLabelText("标签名称") as HTMLInputElement).value).toBe("v9.9.9");

      rowOf("v2.0.0").focus();
      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "/" });
      expect(detail().querySelector("[data-tag-create]")).toBeTruthy();
      expect((screen.getByLabelText("标签名称") as HTMLInputElement).value).toBe("v9.9.9");
    });

    it("焦点在输入框里或 IME 组字时都不触发", async () => {
      const { props } = mountPane();
      await listReady();
      const search = screen.getByRole("textbox", { name: "搜索标签" });
      search.focus();
      await fireEvent.keyDown(search, { key: "Delete" });
      await fireEvent.keyDown(search, { key: "Backspace" });
      await fireEvent.keyDown(search, { key: "n" });
      await fireEvent.keyDown(search, { key: "Enter" });
      await tick();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(detail().querySelector("[data-tag-create]")).toBeNull();
      expect(props.onOpenHistory).not.toHaveBeenCalled();

      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "Delete", isComposing: true });
      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "Enter", keyCode: 229 });
      await tick();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(props.onOpenHistory).not.toHaveBeenCalled();
    });

    it("「⋯」与右键菜单条目一致，删除本地标签仍需确认", async () => {
      deleteTag.mockResolvedValue({ generation: 4, tags: [lightweightTag], snapshot: { ...opened.snapshot, generation: 4 } });
      mountPane({ onCompare: vi.fn() });
      const list = await listReady();
      const more = await openDangerMenu("v2.0.0");
      const moreItems = within(more).getAllByRole("menuitem").map((item) => item.textContent?.trim());
      await fireEvent.keyDown(more, { key: "Escape" });
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      const context = screen.getByRole("menu", { name: "标签 v2.0.0 的操作" });
      expect(within(context).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(moreItems);
      await fireEvent.keyDown(context, { key: "Escape" });

      const menu = await openDangerMenu("v2.0.0");
      await fireEvent.click(within(menu).getByRole("menuitem", { name: "删除本地标签…" }));
      expect(deleteTag).not.toHaveBeenCalled();
      const dialog = await screen.findByRole("dialog");
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除标签" }));
      await waitFor(() => expect(deleteTag).toHaveBeenCalledWith("/repo", "v2.0.0", true, 3, 7));
      await waitFor(() => expect(within(list).getAllByRole("option").map((option) => option.dataset.tagRow)).toEqual(["v1.0.0"]));
      expect(heading().textContent).toContain("v1.0.0");
    });
  });

  describe("R6 过期响应与降级", () => {
    it("快速切换 A→B 时 A 的区间响应迟到被丢弃，切换时立即清空旧数据", async () => {
      let lateA: (value: unknown) => void = () => {};
      tagRange.mockImplementation((_path: string, headOid: string, baseOid: string | null) => {
        if (headOid === "b".repeat(40)) return new Promise((resolve) => (lateA = resolve));
        return Promise.resolve(rangeOf(headOid, baseOid, [commit("1".repeat(40), "B 的提交")]));
      });
      mountPane();
      await listReady();
      await waitFor(() => expect(tagRange).toHaveBeenCalledTimes(1));
      expect(detail().querySelector("[data-tag-range-loading]")).toBeTruthy();

      await fireEvent.click(rowOf("v1.0.0"));
      await waitFor(() => expect(within(detail()).getByText("B 的提交")).toBeTruthy());
      lateA(rangeOf("b".repeat(40), "a".repeat(40), [commit("2".repeat(40), "A 的提交")]));
      await tick();
      await tick();
      expect(within(detail()).queryByText("A 的提交")).toBeNull();
      expect(within(detail()).getByText("B 的提交")).toBeTruthy();

      // 切回 A：不沿用 B 的数据，重新读取。
      tagRange.mockImplementation(() => new Promise(() => {}));
      await fireEvent.click(rowOf("v2.0.0"));
      expect(within(detail()).queryByText("B 的提交")).toBeNull();
      expect(detail().querySelector("[data-tag-range-loading]")).toBeTruthy();
    });

    it("快速切换 A→B 时 A 的文件统计迟到被丢弃，不覆盖 B 的统计", async () => {
      let lateA: (value: unknown) => void = () => {};
      compareFiles.mockImplementation((_path: string, _base: string | null, head: string) => {
        if (head === "b".repeat(40)) return new Promise((resolve) => (lateA = resolve));
        return Promise.resolve({ generation: 3, base: null, head, files: [{ path: "b-only.ts", originalPath: null, status: "added", additions: 7, deletions: 0 }] });
      });
      mountPane();
      await listReady();
      const stats = () => detail().querySelector<HTMLElement>("[data-tag-range-stats]")!;
      await waitFor(() => expect(compareFiles).toHaveBeenCalledTimes(1));
      expect(stats().querySelector('[data-tag-stats-state="loading"]')).toBeTruthy();

      await fireEvent.click(rowOf("v1.0.0"));
      await waitFor(() => expect(stats().textContent).toContain("1 个文件"));
      expect(stats().textContent).toContain("+7");
      lateA({
        generation: 3,
        base: "a".repeat(40),
        head: "b".repeat(40),
        files: [
          { path: "a1.ts", originalPath: null, status: "added", additions: 50, deletions: 0 },
          { path: "a2.ts", originalPath: null, status: "added", additions: 50, deletions: 0 },
        ],
      });
      await tick();
      await tick();
      expect(stats().textContent).toContain("1 个文件");
      expect(stats().textContent).toContain("+7");
      expect(stats().textContent).not.toContain("2 个文件");
      await fireEvent.click(within(detail()).getByRole("tab", { name: /文件/ }));
      expect(within(detail()).getByText("b-only.ts")).toBeTruthy();
      expect(within(detail()).queryByText("a1.ts")).toBeNull();
    });

    it("隐藏时不随仓库变化重读标签、远程与区间，重新显示时补读一次", async () => {
      remoteState.mockResolvedValue({ generation: 3, remotes: [{ name: "origin", fetchUrl: "", pushUrl: null }], snapshot: opened.snapshot });
      const { view } = mountPane();
      await listReady();
      await waitFor(() => expect(tagRange).toHaveBeenCalledTimes(1));
      const counts = () => [tagState, tagRemoteState, remoteState, tagRange, compareFiles].map((mock) => mock.mock.calls.length);
      const before = counts();

      await view.rerender({ active: false });
      for (const generation of [4, 5]) {
        const moved = { ...opened.snapshot, generation, branch: { ...opened.snapshot.branch, headOid: String(generation).repeat(40) } };
        await view.rerender({ opened: { ...opened, generation, snapshot: moved } });
      }
      await view.rerender({ opened: { ...opened, summary: { name: "other", path: "/other" }, generation: 6 } });
      await tick();
      await tick();
      expect(counts(), "隐藏期间不发任何读取").toEqual(before);

      await view.rerender({ active: true });
      await waitFor(() => expect(tagState.mock.lastCall?.slice(0, 2)).toEqual(["/other", 6]));
      await waitFor(() => expect(tagRemoteState.mock.lastCall).toEqual(["/other", "origin"]));
      expect(tagState.mock.calls.length).toBe(before[0] + 1);
      expect(tagRemoteState.mock.calls.length).toBe(before[1] + 1);
    });

    it("只读刷新拿到同一 generation 的快照时不交回宿主", async () => {
      const { props, view } = mountPane();
      await listReady();
      expect(props.onSnapshot).not.toHaveBeenCalled();
      const newer = { ...opened.snapshot, generation: 5 };
      tagState.mockResolvedValue({ generation: 5, tags: [annotatedTag, lightweightTag], snapshot: newer });
      await view.rerender({ opened: { ...opened, generation: 4, snapshot: { ...opened.snapshot, generation: 4 } } });
      await waitFor(() => expect(props.onSnapshot).toHaveBeenCalledWith(newer));
    });

    it("只有工作区变化（generation）时不重读区间与文件统计", async () => {
      const { view } = mountPane();
      await listReady();
      await waitFor(() => expect(tagRange).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(compareFiles).toHaveBeenCalledTimes(1));
      for (const generation of [4, 5, 6]) {
        await view.rerender({ opened: { ...opened, generation, snapshot: { ...opened.snapshot, generation } } });
        await waitFor(() => expect(tagState.mock.lastCall?.[1]).toBe(generation));
      }
      await tick();
      expect(tagRange).toHaveBeenCalledTimes(1);
      expect(compareFiles).toHaveBeenCalledTimes(1);
    });

    it("HEAD 变化后重读期间不能「加载更多」，追加页不会替换首页", async () => {
      const head = "b".repeat(40);
      const base = "a".repeat(40);
      const first = [commit("1".repeat(40), "c1"), commit("2".repeat(40), "c2")];
      const second = [commit("3".repeat(40), "c3"), commit("4".repeat(40), "c4")];
      let resolveReload: (value: unknown) => void = () => {};
      tagRange.mockImplementation((_path: string, h: string, b: string | null, offset: number, generation: number) => {
        if (h !== head) return Promise.resolve(rangeOf(h, b));
        if (generation === 3) return Promise.resolve(rangeOf(h, b, first, { total: 4, hasMore: true }));
        if (offset === 0) return new Promise((resolve) => (resolveReload = resolve));
        return Promise.resolve(rangeOf(h, b, second, { generation, offset, total: 4, hasMore: false }));
      });
      const { view } = mountPane();
      await listReady();
      const loadMore = () => within(detail()).getByRole("button", { name: /加载更多/ }) as HTMLButtonElement;
      await waitFor(() => expect(loadMore().textContent).toContain("已显示 2 / 4"));

      const moved = { ...opened.snapshot, generation: 4, branch: { ...opened.snapshot.branch, headOid: "c".repeat(40) } };
      await view.rerender({ opened: { ...opened, generation: 4, snapshot: moved } });
      await waitFor(() => expect(tagRange.mock.calls.some((call) => call[4] === 4 && call[3] === 0)).toBe(true));
      // 旧数据仍显示，但正在按新 HEAD 重读：加载更多被禁用，点击也不发请求。
      expect(loadMore().disabled).toBe(true);
      await fireEvent.click(loadMore());
      expect(tagRange.mock.calls.some((call) => call[3] === 2)).toBe(false);

      resolveReload(rangeOf(head, base, first, { generation: 4, total: 4, hasMore: true }));
      await waitFor(() => expect(loadMore().disabled).toBe(false));
      await fireEvent.click(loadMore());
      await waitFor(() => expect(within(detail()).getByText("c4")).toBeTruthy());
      expect(tagRange).toHaveBeenLastCalledWith("/repo", head, base, 2, 4, 7);
      const rows = within(within(detail()).getByRole("list", { name: "区间内的提交" })).getAllByRole("listitem");
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringContaining("c1"),
        expect.stringContaining("c2"),
        expect.stringContaining("c3"),
        expect.stringContaining("c4"),
      ]);
    });

    it("远端组件不支持时只降级变更区", async () => {
      tagRange.mockRejectedValue({ code: "remote_unsupported", message: "unsupported" });
      mountPane();
      await listReady();
      await waitFor(() => expect(detail().querySelector('[data-tag-range-error="remote_unsupported"]')?.textContent).toContain("请更新远端组件"));
      expect(within(detail()).queryByRole("button", { name: "重试" })).toBeNull();
      expect(heading().textContent).toContain("v2.0.0");
      expect(detail().textContent).toContain("b".repeat(40));
    });

    it("没有标签时两处都给出新建入口", async () => {
      tagState.mockResolvedValue({ generation: 3, tags: [], snapshot: opened.snapshot });
      mountPane();
      await waitFor(() => expect(document.querySelector("[data-tag-empty]")).toBeTruthy());
      await fireEvent.click(within(detail()).getByRole("button", { name: "新建标签" }));
      await waitFor(() => expect(detail().querySelector("[data-tag-create]")).toBeTruthy());
    });
  });

  describe("R7 新建表单", () => {
    it("预填下一个版本号并全选，可一键清空；HEAD 显示摘要", async () => {
      mountPane();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      const input = screen.getByLabelText("标签名称") as HTMLInputElement;
      await waitFor(() => expect(input.value).toBe("v2.0.1"));
      await waitFor(() => expect(document.activeElement).toBe(input));
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe("v2.0.1".length);
      await waitFor(() => expect(detail().querySelector('[data-tag-target-preview="ok"]')?.textContent).toContain("head commit"));
      expect(resolveRevision).toHaveBeenCalledWith("/repo", "HEAD", 3, 7);
      await fireEvent.click(screen.getByRole("button", { name: "清空标签名称" }));
      expect(input.value).toBe("");
      expect((screen.getByRole("button", { name: "创建标签" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("重名和非法名称即时提示原因并禁用「创建」", async () => {
      mountPane();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      const input = screen.getByLabelText("标签名称");
      const createButton = () => screen.getByRole("button", { name: "创建标签" }) as HTMLButtonElement;

      await fireEvent.input(input, { target: { value: "v1.0.0" } });
      expect(detail().querySelector("[data-tag-name-error]")?.textContent).toContain("已有名为 v1.0.0 的标签");
      expect(createButton().disabled).toBe(true);

      await fireEvent.input(input, { target: { value: "bad name" } });
      expect(detail().querySelector("[data-tag-name-error]")?.textContent).toContain("空白");
      expect(createButton().disabled).toBe(true);
      await fireEvent.submit(document.querySelector("[data-tag-create]")!);
      expect(createTag).not.toHaveBeenCalled();

      await fireEvent.input(input, { target: { value: "v3.0.0" } });
      expect(detail().querySelector("[data-tag-name-error]")).toBeNull();
      expect(createButton().disabled).toBe(false);
    });

    it("其他目标防抖后解析，找不到时提示", async () => {
      resolveRevision.mockRejectedValue({ code: "invalid_revision", message: "unknown revision" });
      mountPane();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      await waitFor(() => expect(resolveRevision).toHaveBeenCalledTimes(1));
      await fireEvent.input(screen.getByLabelText("目标提交"), { target: { value: "deadbeef" } });
      await waitFor(() => expect(detail().querySelector('[data-tag-target-preview="error"]')?.textContent).toBe("找不到这个提交"));
      expect(resolveRevision).toHaveBeenLastCalledWith("/repo", "deadbeef", 3, 7);
    });

    it("仓库没有 HEAD 时提示并禁用创建", async () => {
      const unborn: OpenedRepository = { ...opened, snapshot: { ...opened.snapshot, branch: { ...opened.snapshot.branch, unborn: true, headOid: null } } };
      tagState.mockResolvedValue({ generation: 3, tags: [], snapshot: unborn.snapshot });
      mountPane({ opened: unborn });
      await waitFor(() => expect(document.querySelector("[data-tag-empty]")).toBeTruthy());
      await fireEvent.click(document.querySelector<HTMLElement>("[data-tag-new]")!);
      await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v0.1.0" } });
      expect(detail().querySelector('[data-tag-target-preview="error"]')?.textContent).toBe("仓库还没有提交");
      expect((screen.getByRole("button", { name: "创建标签" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("创建后选中新标签", async () => {
      const created = { ...lightweightTag, name: "v3.0.0" };
      createTag.mockResolvedValue({ generation: 4, tags: [created, annotatedTag, lightweightTag], snapshot: { ...opened.snapshot, generation: 4 } });
      const { props } = mountPane();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      const form = detail().querySelector("[data-tag-create]") as HTMLElement;
      await fireEvent.input(within(form).getByLabelText("标签名称"), { target: { value: "v3.0.0" } });
      await fireEvent.click(within(form).getByRole("button", { name: "创建标签" }));
      await waitFor(() => expect(createTag).toHaveBeenCalledWith("/repo", "v3.0.0", "HEAD", "", 3, 7));
      await waitFor(() => expect(heading().textContent).toContain("v3.0.0"));
      expect(detail().querySelector("[data-tag-create]")).toBeNull();
      expect(props.onNotice).toHaveBeenCalledWith("已创建标签 v3.0.0。");
    });

    it("从提交预填目标时直接展开表单，并通知宿主已消费请求", async () => {
      const onInitialTargetConsumed = vi.fn();
      mountPane({ initialTarget: "c".repeat(40), initialTargetSummary: "fix bug", onInitialTargetConsumed });
      await waitFor(() => expect(detail().querySelector("[data-tag-target-summary]")?.textContent).toContain("fix bug"));
      expect(onInitialTargetConsumed).toHaveBeenCalled();
      expect((screen.getByLabelText("目标提交") as HTMLInputElement).value).toBe("c".repeat(40));
      await waitFor(() => expect((screen.getByLabelText("标签名称") as HTMLInputElement).value).toBe("v2.0.1"));
    });

    it("未推送标签将「推送」提升为主操作，已推送时「查看提交」回落为次级按钮", async () => {
      mountPane();
      await listReady();
      const pushBtn = await waitFor(() => within(detail()).getByRole("button", { name: /推送到 origin/ }));
      expect(pushBtn.classList.contains("btn-primary")).toBe(true);
      expect(within(detail()).getByRole("button", { name: /查看提交/ }).classList.contains("btn-secondary")).toBe(true);

      await fireEvent.click(rowOf("v1.0.0"));
      await waitFor(() => expect(within(detail()).queryByRole("button", { name: /推送到/ })).toBeNull());
      expect(within(detail()).getByRole("button", { name: /查看提交/ }).classList.contains("btn-secondary")).toBe(true);
    });

    it("新建表单提供补丁/次版本/主版本快捷候选芯片，一键切换目标版本号", async () => {
      mountPane();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      const nameInput = screen.getByLabelText("标签名称") as HTMLInputElement;
      await waitFor(() => expect(nameInput.value).toBe("v2.0.1"));
      const minorPick = detail().querySelector<HTMLButtonElement>('[data-version-pick="minor"]')!;
      const majorPick = detail().querySelector<HTMLButtonElement>('[data-version-pick="major"]')!;
      expect(minorPick.textContent).toContain("v2.1.0");
      expect(majorPick.textContent).toContain("v3.0.0");
      await fireEvent.click(minorPick);
      expect(nameInput.value).toBe("v2.1.0");
      expect(minorPick.getAttribute("aria-pressed")).toBe("true");
      await fireEvent.click(majorPick);
      expect(nameInput.value).toBe("v3.0.0");
      expect(majorPick.getAttribute("aria-pressed")).toBe("true");
    });
  });

  describe("R4 排序切换与上一标签联动（pane 布局）", () => {
    // 后端 -version:refname 顺序为 [2.1.0, 1.2.0, 0.9.0]，但 1.2.0 创建时间更晚、0.9.0 时间缺失为 0
    const tag21 = {
      ...annotatedTag,
      name: "2.1.0",
      targetOid: "2".repeat(40),
      createdAt: T + 100,
      taggedAt: T + 100,
      message: "backend 2.1",
    };
    const tag12 = {
      ...annotatedTag,
      name: "1.2.0",
      targetOid: "1".repeat(40),
      createdAt: T + 50,
      taggedAt: T + 500,
      message: "frontend 1.2",
    };
    const tag09 = {
      ...lightweightTag,
      name: "0.9.0",
      targetOid: "9".repeat(40),
      createdAt: 0,
      taggedAt: null,
      committedAt: 0,
    };

    beforeEach(() => {
      tagState.mockResolvedValue({ generation: 3, tags: [tag21, tag12, tag09], snapshot: opened.snapshot });
      tagRemoteState.mockResolvedValue([{ name: "2.1.0", oid: "2".repeat(40) }]);
    });

    const optionNames = () =>
      within(screen.getByRole("listbox", { name: "标签" }))
        .getAllByRole("option")
        .map((option) => option.dataset.tagRow);

    it("默认按时间倒序，切换排序保持已选标签并联动详情变更区、提示文案与右键上一标签对比", async () => {
      const onCompare = vi.fn();
      mountPane({ onCompare });
      await listReady(3);

      // 默认时间倒序：1.2.0 在最前，2.1.0 次之，0.9.0（时间戳 0）置后
      expect(optionNames()).toEqual(["1.2.0", "2.1.0", "0.9.0"]);
      expect(document.querySelector('[data-tag-sort="time"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(heading().textContent).toContain("1.2.0");
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自 2.1.0 以来"));
      expect(detail().querySelector(".tag-range-basis")?.getAttribute("title")).toContain("按时间倒序");
      expect(tagRange).toHaveBeenLastCalledWith("/repo", "1".repeat(40), "2".repeat(40), 0, 3, 7);

      // 右键 1.2.0：上一标签为 2.1.0
      await fireEvent.contextMenu(rowOf("1.2.0"), { clientX: 20, clientY: 20 });
      const timeMenu = screen.getByRole("menu", { name: "标签 1.2.0 的操作" });
      expect(within(timeMenu).getByRole("menuitem", { name: "与上一个标签 2.1.0 对比…" })).toBeTruthy();
      await fireEvent.keyDown(timeMenu, { key: "Escape" });

      // 切换为按版本号倒序：顺序变为 [2.1.0, 1.2.0, 0.9.0]，1.2.0 保持选中并滚入可视区
      const scrollSpy = vi.fn();
      rowOf("1.2.0").scrollIntoView = scrollSpy;
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-sort="version"]')!);
      expect(optionNames()).toEqual(["2.1.0", "1.2.0", "0.9.0"]);
      expect(rowOf("1.2.0").getAttribute("aria-selected")).toBe("true");
      expect(heading().textContent).toContain("1.2.0");
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" }));

      // 详情区「自上一标签的变更」与提示文案同步切换为 0.9.0（版本号排序下紧邻下一项）
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自 0.9.0 以来"));
      expect(detail().querySelector(".tag-range-basis")?.getAttribute("title")).toContain("按版本号倒序");
      expect(tagRange).toHaveBeenLastCalledWith("/repo", "1".repeat(40), "9".repeat(40), 0, 3, 7);

      // 右键 1.2.0：上一标签同步更新为 0.9.0，点击触发 0.9.0..1.2.0 对比
      await fireEvent.contextMenu(rowOf("1.2.0"), { clientX: 20, clientY: 20 });
      const versionMenu = screen.getByRole("menu", { name: "标签 1.2.0 的操作" });
      await fireEvent.click(within(versionMenu).getByRole("menuitem", { name: "与上一个标签 0.9.0 对比…" }));
      expect(onCompare).toHaveBeenCalledWith(
        { kind: "tag", name: "1.2.0", oid: "1".repeat(40) },
        { kind: "tag", name: "0.9.0", oid: "9".repeat(40) },
      );

      // 选中最后一项 0.9.0：打开完整对比禁用且提示随当前排序动态变化
      await fireEvent.click(rowOf("0.9.0"));
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自仓库起点"));
      const fullCompareBtn = within(detail()).getByRole("button", { name: /打开完整对比/ }) as HTMLButtonElement;
      expect(fullCompareBtn.disabled).toBe(true);
      expect(fullCompareBtn.title).toContain("按版本号排序");

      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-sort="time"]')!);
      expect(fullCompareBtn.title).toContain("按时间排序");
    });

    it("搜索与远程状态筛选在当前排序基础上执行，且新建标签版本号建议仍取最高语义版本", async () => {
      mountPane();
      await listReady(3);
      await waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-tag-filter="unpushed"]')!.disabled).toBe(false));

      // 未推送包含 1.2.0 与 0.9.0：时间倒序下 1.2.0 在前
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-filter="unpushed"]')!);
      expect(optionNames()).toEqual(["1.2.0", "0.9.0"]);

      // 清除筛选后点击新建标签：即使 1.2.0 排在第一，仍建议 2.1.1（最高版本号递增）
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-filter="all"]')!);
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      const nameInput = screen.getByLabelText("标签名称") as HTMLInputElement;
      await waitFor(() => expect(nameInput.value).toBe("2.1.1"));
    });

    it("受控 sortOrder / onSortOrder 与外部持久化回滚保持一致", async () => {
      const onSortOrder = vi.fn();
      const { view } = mountPane({ sortOrder: "time", onSortOrder });
      await listReady(3);
      expect(optionNames()).toEqual(["1.2.0", "2.1.0", "0.9.0"]);

      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-sort="version"]')!);
      expect(onSortOrder).toHaveBeenCalledWith("version");

      await view.rerender({ sortOrder: "version" });
      expect(optionNames()).toEqual(["2.1.0", "1.2.0", "0.9.0"]);

      // 模拟写盘失败后父级回滚 sortOrder
      await view.rerender({ sortOrder: "time" });
      expect(optionNames()).toEqual(["1.2.0", "2.1.0", "0.9.0"]);
    });

    it("标签左栏将筛选与排序合并在同一个 .tag-pane-bar，且无批量操作时不占额外空行", async () => {
      const syncedRemote = new Map<string, string>([
        ["1.2.0", "1".repeat(40)],
        ["2.1.0", "2".repeat(40)],
        ["0.9.0", "9".repeat(40)],
      ]);
      tagRemoteState.mockResolvedValue([...syncedRemote].map(([name, oid]) => ({ name, oid })));
      mountPane();
      await listReady(3);
      await waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-tag-filter="unpushed"]')!.disabled).toBe(false));

      const bar = document.querySelector(".tag-pane-bar")!;
      expect(bar).toBeTruthy();
      expect(bar.querySelector(".tag-filter-tabs")).toBeTruthy();
      expect(bar.querySelector(".tag-sort-toggle")).toBeTruthy();
      expect(document.querySelector(".tag-pane-order")).toBeNull();
      expect(document.querySelector(".tag-batch")).toBeNull();
    });

    it("Monorepo 多系列：同系列匹配上一标签、屏蔽重复附注、支持系列筛选、基准切换与提交按类型分组", async () => {
      const v150 = {
        ...annotatedTag,
        name: "v1.5.0",
        targetOid: "5".repeat(40),
        message: "v1.5.0",
        commitSubject: "docs: add v1.5.0 release notes versus v1.4.1",
        createdAt: T + 300,
        taggedAt: T + 300,
      };
      const sdk012 = {
        ...annotatedTag,
        name: "plugin-sdk/v0.12.0",
        targetOid: "6".repeat(40),
        message: "plugin-sdk v0.12.0",
        commitSubject: "feat(sdk): expose hooks",
        createdAt: T + 200,
        taggedAt: T + 200,
      };
      const v141 = {
        ...annotatedTag,
        name: "v1.4.1",
        targetOid: "4".repeat(40),
        message: "Release 1.4.1 with stability fixes",
        commitSubject: "fix: minor patch",
        createdAt: T + 100,
        taggedAt: T + 100,
      };
      tagState.mockResolvedValue({ generation: 3, tags: [v150, sdk012, v141], snapshot: opened.snapshot });
      tagRemoteState.mockResolvedValue([
        { name: "v1.5.0", oid: "5".repeat(40) },
        { name: "plugin-sdk/v0.12.0", oid: "6".repeat(40) },
        { name: "v1.4.1", oid: "4".repeat(40) },
      ]);
      tagRange.mockImplementation(async (_repo, headOid, baseOid) =>
        rangeOf(headOid, baseOid, [
          commit("5".repeat(40), "feat(ui): new tag view"),
          commit("8".repeat(40), "Merge pull request #233 from sakullla/develop"),
          commit("7".repeat(40), "fix(panel): fix crash"),
        ]),
      );

      mountPane();
      await listReady(3);

      // 1. v1.5.0 自动跳过 plugin-sdk/v0.12.0，精准与同系列 v1.4.1 对比
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自 v1.4.1 以来"));
      expect(tagRange).toHaveBeenCalledWith("/repo", "5".repeat(40), "4".repeat(40), 0, 3, 7);

      // 2. 重复附注 v1.5.0 不占右栏附注块，左栏回落展示提交标题
      expect(detail().querySelector("[data-tag-note]")).toBeNull();
      expect(rowOf("v1.5.0").textContent).toContain("docs: add v1.5.0 release notes versus v1.4.1");

      // 3. 左栏自动出现系列筛选条，可只看 plugin-sdk
      expect(document.querySelector("[data-tag-series-bar]")).toBeTruthy();
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-series="plugin-sdk"]')!);
      expect(optionNames()).toEqual(["plugin-sdk/v0.12.0"]);
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-series="all"]')!);
      await fireEvent.click(rowOf("v1.5.0"));

      // 4. 变更区支持按类型分组与隐藏合并提交
      await fireEvent.click(detail().querySelector<HTMLButtonElement>('[data-commit-view="grouped"]')!);
      expect(detail().querySelector('[data-commit-group="feat"]')).toBeTruthy();
      expect(detail().querySelector('[data-commit-group="fix"]')).toBeTruthy();
      await fireEvent.click(detail().querySelector<HTMLButtonElement>("[data-hide-merges]")!);
      expect(detail().textContent).not.toContain("Merge pull request #233");

      // 5. 就地切换对比基准到 plugin-sdk/v0.12.0 并可一键恢复默认
      await fireEvent.click(detail().querySelector<HTMLButtonElement>("[data-tag-base-picker]")!);
      const baseList = screen.getByRole("listbox", { name: "可选对比基准" });
      await fireEvent.click(within(baseList).getByRole("option", { name: /plugin-sdk\/v0\.12\.0/ }));
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自 plugin-sdk/v0.12.0 以来"));
      expect(tagRange).toHaveBeenLastCalledWith("/repo", "5".repeat(40), "6".repeat(40), 0, 3, 7);

      await fireEvent.click(detail().querySelector<HTMLButtonElement>("[data-tag-base-reset]")!);
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自 v1.4.1 以来"));
    });

    it("菜单提供「删除本地和远程」一键入口，且后缀变体标签按系列分组且不标预发布", async () => {
      const his71 = {
        ...annotatedTag,
        name: "2.1.71-his",
        targetOid: "a".repeat(40),
        message: "2.1.71-his",
        commitSubject: "feat: his 71",
        createdAt: 1_700_005_000,
        taggedAt: 1_700_005_000,
      };
      const electron82 = {
        ...annotatedTag,
        name: "2.0.82-hiselectron",
        targetOid: "b".repeat(40),
        message: "2.0.82-hiselectron",
        commitSubject: "feat: electron 82",
        createdAt: 1_700_004_000,
        taggedAt: 1_700_004_000,
      };
      const his70 = {
        ...annotatedTag,
        name: "2.1.70-his",
        targetOid: "c".repeat(40),
        message: "2.1.70-his",
        commitSubject: "feat: his 70",
        createdAt: 1_700_003_000,
        taggedAt: 1_700_003_000,
      };
      tagState.mockResolvedValue({ generation: 3, tags: [his71, electron82, his70], snapshot: opened.snapshot });
      tagRemoteState.mockResolvedValue([
        { name: "2.1.71-his", oid: "a".repeat(40) },
        { name: "2.0.82-hiselectron", oid: "b".repeat(40) },
        { name: "2.1.70-his", oid: "c".repeat(40) },
      ]);
      deleteRemoteTag.mockResolvedValue({
        generation: 4,
        tags: [electron82, his70],
        snapshot: { ...opened.snapshot, generation: 4 },
      });

      mountPane();
      await listReady(3);

      // 后缀变体自动归入独立系列且不误标「预发布」，文本顺序保持 2.1.71-his
      expect(document.querySelector('[data-tag-series="his"]')).toBeTruthy();
      expect(document.querySelector('[data-tag-series="hiselectron"]')).toBeTruthy();
      expect(rowOf("2.1.71-his").querySelector("[data-tag-prerelease]")).toBeNull();
      expect(rowOf("2.1.71-his").querySelector(".tpr-name")?.textContent?.trim()).toBe("2.1.71-his");
      await waitFor(() => expect(detail().querySelector("[data-tag-range-title]")?.textContent).toContain("自 2.1.70-his 以来"));

      // 右键菜单直接提供「删除本地和远程（origin）…」并默认勾选同时删除本地
      await fireEvent.contextMenu(rowOf("2.1.71-his"));
      const menu = screen.getByRole("menu", { name: "标签 2.1.71-his 的操作" });
      await fireEvent.click(within(menu).getByRole("menuitem", { name: "删除本地和远程（origin）…" }));
      const dialog = await screen.findByRole("dialog", { name: "删除本地和远程标签" });
      const checkbox = dialog.querySelector<HTMLInputElement>("[data-delete-remote-tag-local]")!;
      expect(checkbox.checked).toBe(true);
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除本地和远程标签" }));
      await waitFor(() =>
        expect(deleteRemoteTag).toHaveBeenCalledWith("/repo", "origin", "2.1.71-his", true, true, 3, 7),
      );
    });
  });
});

describe("标签补强（R1–R7）", () => {
  const T = 1_700_000_000;
  function mk(name: string, oid: string, extra: Record<string, unknown> = {}) {
    return {
      name,
      targetOid: oid,
      objectOid: oid,
      message: "",
      createdAt: T,
      annotated: false,
      signed: false,
      tagger: null,
      taggedAt: null,
      body: "",
      commitSubject: `subject ${name}`,
      commitAuthor: "Bob",
      committedAt: T,
      ...extra,
    };
  }
  const v3 = mk("v3.0.0", "c".repeat(40), { createdAt: T + 300, committedAt: T + 300 });
  const v2 = mk("v2.0.0", "b".repeat(40), { createdAt: T + 200, committedAt: T + 200 });
  const v1 = mk("v1.0.0", "a".repeat(40), { createdAt: T + 100, committedAt: T + 100 });
  const stateOf = (tags: unknown[], generation = 3) => ({ generation, tags, snapshot: { ...opened.snapshot, generation } });

  beforeEach(() => {
    for (const mock of [tagState, createTag, deleteTag, deleteRemoteTag, pushTag, tagRemoteState, remoteState, tagRange, compareFiles, resolveRevision, tagMove, tagPushForce, tagFetch, checkoutCommit, createBranchFrom]) mock.mockReset();
    tagState.mockResolvedValue(stateOf([v3, v2, v1]));
    tagRemoteState.mockResolvedValue([
      { name: "v1.0.0", oid: "a".repeat(40), objectOid: "e".repeat(40) },
      { name: "v0.9.0", oid: "9".repeat(40), objectOid: "8".repeat(40) },
    ]);
    remoteState.mockResolvedValue({ remotes: [{ name: "origin" }] });
    tagRange.mockImplementation(async (_path: string, headOid: string, baseOid: string | null) => ({
      generation: 3, headOid, baseOid, total: 0, offset: 0, pageSize: 100, hasMore: false, commits: [], inCurrentBranch: true,
    }));
    compareFiles.mockResolvedValue({ generation: 3, base: null, head: "c".repeat(40), files: [] });
    resolveRevision.mockResolvedValue({ generation: 3, input: "HEAD", oid: "a".repeat(40), summary: "head commit", authorName: "Bob", authoredAt: T });
  });

  afterEach(() => {
    delete apiMock.compareFilesPage;
    delete apiMock.tagVerify;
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

  function mountDialog(extra: Record<string, unknown> = {}) {
    return mountPane({ layout: "dialog", ...extra });
  }

  const rowOf = (name: string) => document.querySelector<HTMLElement>(`[data-tag-row="${name}"]`)!;
  const detail = () => document.querySelector<HTMLElement>("[data-tag-detail]")!;
  const selectedRows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-tag-row][aria-selected="true"]')).map((row) => row.dataset.tagRow);
  const filterButton = (id: string) => document.querySelector<HTMLButtonElement>(`[data-tag-filter="${id}"]`)!;

  async function listReady(count = 3) {
    const list = await screen.findByRole("listbox", { name: "标签" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(count));
    return list;
  }

  describe("R4 多选与批量", () => {
    it("Ctrl 切换、Shift 区间、Ctrl+A 全选、Space 切换；多选时出现批量工具条", async () => {
      mountPane();
      await listReady();
      await fireEvent.click(rowOf("v3.0.0"));
      expect(selectedRows()).toEqual(["v3.0.0"]);
      await fireEvent.click(rowOf("v1.0.0"), { ctrlKey: true });
      expect(selectedRows()).toEqual(["v3.0.0", "v1.0.0"]);
      expect(document.querySelector("[data-tag-selected-count]")?.textContent).toContain("已选 2 个");

      await fireEvent.click(rowOf("v2.0.0"));
      expect(selectedRows()).toEqual(["v2.0.0"]);
      expect(document.querySelector("[data-tag-multi-bar]")).toBeNull();
      await fireEvent.click(rowOf("v1.0.0"), { shiftKey: true });
      expect(selectedRows()).toEqual(["v2.0.0", "v1.0.0"]);

      await fireEvent.keyDown(rowOf("v1.0.0"), { key: " " });
      expect(selectedRows()).toEqual(["v2.0.0"]);
      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "a", ctrlKey: true });
      expect(selectedRows()).toEqual(["v3.0.0", "v2.0.0", "v1.0.0"]);
      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "Escape" });
      expect(selectedRows()).toEqual(["v2.0.0"]);

      // Shift+方向键扩展区间
      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "ArrowUp", shiftKey: true });
      expect(selectedRows()).toEqual(["v3.0.0", "v2.0.0"]);
      await waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v3.0.0"));
    });

    it("批量删除本地先确认，串行执行，结束后逐条列出结果，失败项可单独重试", async () => {
      deleteTag
        .mockResolvedValueOnce(stateOf([v2, v1], 4))
        .mockRejectedValueOnce({ code: "git_failed", message: "引用被锁定" })
        .mockResolvedValueOnce(stateOf([v2], 6))
        .mockResolvedValueOnce(stateOf([], 7));
      const { props } = mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteLocal"]')!);
      const dialog = await screen.findByRole("dialog", { name: "批量删除本地标签" });
      expect(within(dialog).getByRole("list", { name: "要处理的标签" }).textContent).toContain("v2.0.0");
      expect(deleteTag).not.toHaveBeenCalled();
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除本地标签（3 个）" }));

      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 2，失败 1"));
      expect(deleteTag.mock.calls.map((call) => [call[1], call[3]])).toEqual([
        ["v3.0.0", 3],
        ["v2.0.0", 4],
        ["v1.0.0", 4],
      ]);
      const failed = document.querySelector<HTMLElement>('[data-tag-batch-result="v2.0.0"]')!;
      expect(failed.textContent).toContain("v2.0.0：引用被锁定");
      expect(props.onNotice).toHaveBeenCalledWith("批量删除本地标签结束：成功 2，失败 1。");

      await fireEvent.click(within(failed).getByRole("button", { name: "重试 v2.0.0" }));
      await waitFor(() => expect(document.querySelector('[data-tag-batch-result="v2.0.0"]')?.getAttribute("data-status")).toBe("ok"));
      expect(deleteTag).toHaveBeenCalledTimes(4);
      expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 3，失败 0");
    });

    it("批量删除中文件监听推进仓库版本：重新核对后继续；目标已变的标签不删，只让它失败", async () => {
      // 模拟真实后端：每次写入后监听再推进一次版本，拿旧版本的请求一律 stale 且不执行。
      let generation = 3;
      let live = [v3, v2, v1];
      const guard = (given: number) => {
        if (given !== generation) throw { code: "stale", message: "仓库状态已变化，请查看刷新后的结果。", generation };
      };
      tagState.mockImplementation(async (_path: string, given: number) => {
        guard(given);
        return stateOf(live, generation);
      });
      const deleted: string[] = [];
      deleteTag.mockImplementation(async (_path: string, name: string, _confirm: boolean, given: number) => {
        guard(given);
        deleted.push(name);
        live = live.filter((tag) => tag.name !== name);
        generation += 1;
        const state = stateOf(live, generation);
        generation += 1;
        // 第一次删除后，v2.0.0 被外部移动到别的提交。
        if (name === "v3.0.0") live = live.map((tag) => (tag.name === "v2.0.0" ? { ...tag, targetOid: "f".repeat(40) } : tag));
        return state;
      });
      mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteLocal"]')!);
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除本地标签（3 个）" }));

      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 2，失败 1"));
      expect(deleted).toEqual(["v3.0.0", "v1.0.0"]);
      expect(document.querySelector('[data-tag-batch-result="v2.0.0"]')?.textContent).toContain("标签在确认后已被修改或删除");
    });

    it("批量删除中宿主先收到版本变化时同样继续；版本一直变化则有限次重试后停止", async () => {
      const mounted: { current?: ReturnType<typeof mountPane> } = {};
      let live = [v3, v2, v1];
      tagState.mockImplementation(async (_path: string, given: number) => stateOf(live, given));
      deleteTag.mockImplementation(async (_path: string, name: string) => {
        if (name === "v1.0.0") throw { code: "stale", message: "仓库状态已变化", generation: 6 };
        live = live.filter((tag) => tag.name !== name);
        if (name === "v2.0.0") return stateOf(live, 6);
        // 监听事件先于本次删除的结果到达宿主。
        const { props, view } = mounted.current!;
        await view.rerender({ ...props, opened: { ...opened, generation: 5 } });
        return stateOf(live, 4);
      });
      mounted.current = mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteLocal"]')!);
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除本地标签（3 个）" }));

      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 2，失败 1"));
      expect(deleteTag.mock.calls[1].slice(1, 4)).toEqual(["v2.0.0", true, 5]);
      expect(document.querySelector('[data-tag-batch-result="v1.0.0"]')?.textContent).toContain("仓库状态持续变化");
      expect(deleteTag).toHaveBeenCalledTimes(2 + 7);
    });

    it("结果列表单项重试遇到认证：登录后的重试同样占写锁，写锁被占时不执行", async () => {
      tagRemoteState.mockResolvedValue([{ name: "v3.0.0", oid: "c".repeat(40) }]);
      deleteRemoteTag
        .mockRejectedValueOnce({ code: "git_failed", message: "远程拒绝" })
        .mockRejectedValueOnce({ code: "auth", message: "需要登录", authTarget: { scheme: "https", host: "example.com" } })
        .mockResolvedValueOnce(stateOf([v3, v2, v1], 5));
      let login: ((credential: HttpCredential) => Promise<AppFailure | null>) | null = null;
      const onAuthRequired = vi.fn((_failure: AppFailure, _action: string, next: (credential: HttpCredential) => Promise<AppFailure | null>) => {
        login = next;
        return true;
      });
      const { props, view } = mountPane({ onAuthRequired });
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteRemote"]')!);
      await fireEvent.click(within(await screen.findByRole("dialog", { name: "批量删除远程标签" })).getByRole("button", { name: "删除远程标签（1 个）" }));
      const failed = await waitFor(() => {
        const element = document.querySelector<HTMLElement>('[data-tag-batch-result="v3.0.0"]');
        expect(element?.getAttribute("data-status")).toBe("failed");
        return element!;
      });
      await fireEvent.click(within(failed).getByRole("button", { name: "重试 v3.0.0" }));
      await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
      expect(deleteRemoteTag).toHaveBeenCalledTimes(2);

      const credential = { username: "u", password: "p", remember: false };
      await view.rerender({ ...props, disabled: true });
      expect(await login!(credential)).toMatchObject({ code: "busy" });
      expect(deleteRemoteTag, "写锁被占时不执行").toHaveBeenCalledTimes(2);

      await view.rerender({ ...props, disabled: false });
      props.onBusy.mockClear();
      expect(await login!(credential)).toBeNull();
      expect(deleteRemoteTag).toHaveBeenCalledTimes(3);
      expect(props.onBusy).toHaveBeenCalledWith("tag");
      expect(props.onBusy).toHaveBeenLastCalledWith(null);
      await waitFor(() => expect(document.querySelector('[data-tag-batch-result="v3.0.0"]')?.getAttribute("data-status")).toBe("ok"));
    });

    it("批量执行中可取消：当前这一项完成后停止，剩余标记为已取消", async () => {
      let finish: (value: unknown) => void = () => {};
      deleteTag.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      mountPane();
      await listReady();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteLocal"]')!);
      await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除本地标签（3 个）" }));
      await waitFor(() => expect(document.querySelector("[data-tag-batch-progress]")?.textContent).toContain("0 / 3"));
      await fireEvent.click(screen.getByRole("button", { name: "取消" }));
      finish(stateOf([v2, v1], 4));
      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("已取消"));
      expect(deleteTag).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-tag-batch-result="v1.0.0"]')?.getAttribute("data-status")).toBe("cancelled");
    });

    it("批量删除远程只针对远程存在的标签，可勾选同时删除本地", async () => {
      tagRemoteState.mockResolvedValue([
        { name: "v3.0.0", oid: "c".repeat(40) },
        { name: "v1.0.0", oid: "a".repeat(40) },
      ]);
      deleteRemoteTag.mockResolvedValueOnce(stateOf([v2, v1], 4)).mockResolvedValueOnce(stateOf([v2], 5));
      mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "a", ctrlKey: true });
      await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-tag-batch="deleteRemote"]')!);
      const dialog = await screen.findByRole("dialog", { name: "批量删除远程标签" });
      const targets = within(dialog).getByRole("list", { name: "要处理的标签" }).textContent ?? "";
      expect(targets).toContain("origin / v3.0.0");
      expect(targets).not.toContain("v2.0.0");
      await fireEvent.click(dialog.querySelector<HTMLInputElement>("[data-batch-delete-local]")!);
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除远程标签（2 个）" }));
      await waitFor(() => expect(deleteRemoteTag).toHaveBeenCalledTimes(2));
      expect(deleteRemoteTag.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([
        ["origin", "v3.0.0", true],
        ["origin", "v1.0.0", true],
      ]);
    });
  });

  describe("R3 仅远程与清理", () => {
    it("仅远程筛选列出远程独有标签：可拉取全部，详情只提供拉取、复制、删除远程", async () => {
      tagFetch.mockResolvedValue({ generation: 4, remote: "origin", all: false, fetched: ["v0.9.0"], issues: [], state: stateOf([v3, v2, v1, mk("v0.9.0", "9".repeat(40))], 4) });
      const { props } = mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("remoteOnly").disabled).toBe(false));
      expect(filterButton("remoteOnly").textContent).toContain("1");
      await fireEvent.click(filterButton("remoteOnly"));
      const list = screen.getByRole("listbox", { name: "标签" });
      expect(within(list).getAllByRole("option").map((row) => row.dataset.tagRow)).toEqual(["v0.9.0"]);
      expect(detail().querySelector("[data-tag-remote-only-detail]")).toBeTruthy();
      expect(tagRange).not.toHaveBeenCalledWith("/repo", "9".repeat(40), expect.anything(), expect.anything(), expect.anything(), expect.anything());

      await fireEvent.contextMenu(rowOf("v0.9.0"), { clientX: 10, clientY: 10 });
      const menu = screen.getByRole("menu", { name: "标签 v0.9.0 的操作" });
      expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
        "从 origin 拉取到本地",
        "复制标签名",
        "复制目标哈希",
        "从远程删除（origin）…",
      ]);
      await fireEvent.keyDown(menu, { key: "Escape" });

      await fireEvent.click(screen.getByRole("button", { name: "拉取全部 1 个仅远程标签" }));
      await waitFor(() => expect(tagFetch).toHaveBeenCalledWith("/repo", "origin", ["v0.9.0"], 3, 7, null));
      await waitFor(() => expect(document.querySelector("[data-tag-batch-report]")?.textContent).toContain("成功 1，失败 0"));
      expect(props.onSnapshot).toHaveBeenCalled();
    });

    it("拉取冲突逐条报告，不覆盖本地同名不同指向的标签", async () => {
      tagFetch.mockResolvedValue({
        generation: 4, remote: "origin", all: false, fetched: [],
        issues: [{ name: "v0.9.0", reason: "conflict", localOid: "1".repeat(40), remoteOid: "9".repeat(40), message: "本地同名标签指向不同提交，未覆盖" }],
        state: stateOf([v3, v2, v1], 4),
      });
      mountDialog();
      await listReady();
      await waitFor(() => expect(filterButton("remoteOnly").disabled).toBe(false));
      await fireEvent.click(filterButton("remoteOnly"));
      await fireEvent.click(within(rowOf("v0.9.0")).getByRole("button", { name: /拉取/ }));
      await waitFor(() => expect(document.querySelector('[data-tag-batch-result="v0.9.0"]')?.textContent).toContain("未覆盖"));
    });

    it("清理本地多余：预览勾选后只删除勾选的本地标签，不碰远程", async () => {
      deleteTag.mockResolvedValue(stateOf([v3, v1], 4));
      mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(filterButton("unpushed"));
      await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-tag-cleanup]")!);
      const dialog = await screen.findByRole("dialog", { name: "清理本地多余标签" });
      expect(within(dialog).getByRole("list", { name: "本地多余的标签" }).textContent).toContain("v3.0.0");
      const confirm = within(dialog).getByRole("button", { name: /删除 0 个本地标签/ }) as HTMLButtonElement;
      expect(confirm.disabled || confirm.getAttribute("aria-disabled") === "true").toBe(true);
      await fireEvent.click(dialog.querySelector<HTMLInputElement>('[data-tag-cleanup-item="v2.0.0"]')!);
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除 1 个本地标签" }));
      await waitFor(() => expect(deleteTag).toHaveBeenCalledTimes(1));
      expect(deleteTag.mock.calls[0][1]).toBe("v2.0.0");
      expect(deleteRemoteTag).not.toHaveBeenCalled();
    });
  });

  describe("R2 移动与强制推送", () => {
    it("同名创建提供移动入口；移动确认显示新旧目标与远程状态，强制推送需二次确认且以远程引用值作 lease", async () => {
      tagMove.mockResolvedValue(stateOf([v3, v2, { ...v1, targetOid: "f".repeat(40), objectOid: "f".repeat(40) }], 4));
      tagPushForce.mockResolvedValue(stateOf([v3, v2, v1], 5));
      const { props } = mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "v1.0.0" } });
      expect(document.querySelector("[data-tag-name-error]")?.textContent).toContain("已有名为 v1.0.0 的标签");
      await fireEvent.click(screen.getByRole("button", { name: /移动现有标签到此提交/ }));

      const dialog = await screen.findByRole("dialog", { name: "移动标签" });
      expect(dialog.querySelector("[data-tag-move-old]")?.textContent).toContain("aaaaaaa");
      expect(dialog.querySelector("[data-tag-move-remote]")?.textContent).toContain("origin 上的同名标签指向原目标");
      await fireEvent.click(dialog.querySelector<HTMLInputElement>("[data-tag-move-force]")!);
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-tag-move-confirm]")!);
      expect(tagMove).not.toHaveBeenCalled();
      const force = await screen.findByRole("dialog", { name: "强制推送标签" });
      await fireEvent.click(within(force).getByRole("button", { name: "移动并强制推送" }));

      await waitFor(() => expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("已强制推送标签 v1.0.0 到 origin")));
      expect(tagMove).toHaveBeenCalledWith("/repo", "v1.0.0", "a".repeat(40), "HEAD", null, false, 3, 7);
      expect(tagPushForce).toHaveBeenCalledWith("/repo", "origin", "v1.0.0", "e".repeat(40), 3, 7);
    });

    it("外部已修改时移动被拒，原因留在移动对话框里", async () => {
      tagMove.mockRejectedValue({ code: "tag_changed", message: "这个标签在别处已被修改，未移动。" });
      mountPane();
      await listReady();
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "移动到其它提交…" }));
      const dialog = await screen.findByRole("dialog", { name: "移动标签" });
      // 「移动到其它提交」从空目标开始，填写前不能确认。
      expect((within(dialog).getByLabelText("新目标") as HTMLInputElement).value).toBe("");
      expect(dialog.querySelector<HTMLButtonElement>("[data-tag-move-confirm]")?.disabled).toBe(true);
      await fireEvent.input(within(dialog).getByLabelText("新目标"), { target: { value: "c".repeat(40) } });
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-tag-move-confirm]")!);
      await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("已被修改"));
      expect(tagPushForce).not.toHaveBeenCalled();
    });

    it("多远程：移动确认逐个列出其它远程上同名标签的状态，强制推送只针对所选远程", async () => {
      remoteState.mockResolvedValue({ remotes: [{ name: "origin" }, { name: "upstream" }, { name: "mirror" }, { name: "backup" }] });
      let upstreamCalls = 0;
      tagRemoteState.mockImplementation(async (_path: string, remoteName: string) => {
        if (remoteName === "origin") return [{ name: "v2.0.0", oid: "b".repeat(40), objectOid: "b".repeat(40) }];
        if (remoteName === "upstream") {
          upstreamCalls += 1;
          // 同一仓库同时只有一个 ls-remote：撞上在途的读取时稍后再问。
          if (upstreamCalls === 1) throw { code: "duplicate", message: "正在读取" };
          return [{ name: "v2.0.0", oid: "d".repeat(40) }];
        }
        if (remoteName === "mirror") return [{ name: "v1.0.0", oid: "a".repeat(40) }];
        throw { code: "tag_remote_failed", message: "无法连接" };
      });
      mountPane();
      await listReady();
      await waitFor(() => expect(filterButton("unpushed").disabled).toBe(false));
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "移动到其它提交…" }));
        await vi.advanceTimersByTimeAsync(800);
      } finally {
        vi.useRealTimers();
      }
      const dialog = await screen.findByRole("dialog", { name: "移动标签" });
      expect(dialog.querySelector("[data-tag-move-remote]")?.textContent).toContain("origin 上的同名标签指向原目标");
      const item = (name: string) => dialog.querySelector<HTMLElement>(`[data-tag-move-remote-item="${name}"]`)!;
      expect(Array.from(dialog.querySelectorAll<HTMLElement>("[data-tag-move-remote-item]")).map((el) => el.dataset.tagMoveRemoteItem)).toEqual(["upstream", "mirror", "backup"]);
      expect(item("backup").dataset.state).toBe("unknown");
      expect(item("backup").textContent).toContain("无法读取 backup 上的标签：无法连接");
      expect(item("upstream").dataset.state).toBe("different");
      expect(item("upstream").textContent).toContain("指向不同");
      expect(item("mirror").dataset.state).toBe("absent");
      expect(item("mirror").textContent).toContain("未推送");
      expect(upstreamCalls).toBe(2);
      expect(dialog.querySelector("[data-tag-move-others-note]")?.textContent).toContain("强制推送只针对 origin；upstream 上的同名标签不会改变");
      expect(dialog.querySelector("[data-tag-move-force]")?.parentElement?.textContent).toContain("强制推送到 origin");
    });

    it("附注标签单独提供「编辑附注…」：目标预设为原目标", async () => {
      const annotated = { ...v2, annotated: true, objectOid: "6".repeat(40), message: "release 2" };
      tagState.mockResolvedValue(stateOf([v3, annotated, v1]));
      tagMove.mockResolvedValue(stateOf([v3, { ...annotated, message: "release 2.0" }, v1], 4));
      mountPane();
      await listReady();
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      const menu = screen.getByRole("menu");
      expect(within(menu).getByRole("menuitem", { name: "移动到其它提交…" })).toBeTruthy();
      await fireEvent.click(within(menu).getByRole("menuitem", { name: "编辑附注…" }));
      const dialog = await screen.findByRole("dialog", { name: "编辑标签附注" });
      expect((within(dialog).getByLabelText("新目标") as HTMLInputElement).value).toBe("b".repeat(40));
      await fireEvent.input(within(dialog).getByLabelText(/标签附注/), { target: { value: "release 2.0" } });
      await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-tag-move-confirm]")!);
      await waitFor(() => expect(tagMove).toHaveBeenCalledWith("/repo", "v2.0.0", "6".repeat(40), "b".repeat(40), "release 2.0", false, 3, 7));
    });

    it("远程不同的标签可强制推送：先确认，lease 为远程当前值", async () => {
      tagRemoteState.mockResolvedValue([{ name: "v2.0.0", oid: "d".repeat(40), objectOid: "d".repeat(40) }]);
      tagPushForce.mockResolvedValue(stateOf([v3, v2, v1], 4));
      mountPane();
      await listReady();
      await waitFor(() => expect(rowOf("v2.0.0").textContent).toContain("远程不同"));
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /强制推送到 origin/ }));
      const dialog = await screen.findByRole("dialog", { name: "强制推送标签" });
      expect(tagPushForce).not.toHaveBeenCalled();
      await fireEvent.click(within(dialog).getByRole("button", { name: "强制推送" }));
      await waitFor(() => expect(tagPushForce).toHaveBeenCalledWith("/repo", "origin", "v2.0.0", "d".repeat(40), 3, 7));
    });
  });

  describe("R1 检出与基于标签新建", () => {
    it("检出确认说明游离 HEAD，以目标提交 oid 调用；可改为新建分支（起点显示标签名）", async () => {
      checkoutCommit.mockResolvedValue({ ...opened.snapshot, generation: 4 });
      createBranchFrom.mockResolvedValue({ generation: 5, branches: [], snapshot: { ...opened.snapshot, generation: 5 } });
      const { props } = mountPane();
      await listReady();
      await fireEvent.contextMenu(rowOf("v2.0.0"), { clientX: 10, clientY: 10 });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "检出此标签…" }));
      let dialog = await screen.findByRole("dialog", { name: "检出标签" });
      expect(dialog.textContent).toContain("游离 HEAD");
      await fireEvent.click(within(dialog).getByRole("button", { name: "检出" }));
      await waitFor(() => expect(checkoutCommit).toHaveBeenCalledWith("/repo", "b".repeat(40), 3, 7));
      await waitFor(() => expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("已检出标签 v2.0.0")));

      await fireEvent.click(within(await openDetailMore()).getByRole("menuitem", { name: "检出此标签…" }));
      dialog = await screen.findByRole("dialog", { name: "检出标签" });
      await fireEvent.click(within(dialog).getByRole("button", { name: "改为新建分支…" }));
      const branch = await screen.findByRole("dialog", { name: "基于标签新建分支" });
      // 右键过的 v2.0.0 仍是详情里的标签。
      expect(branch.querySelector("[data-tag-branch-start]")?.textContent).toContain("v2.0.0");
      await fireEvent.input(within(branch).getByLabelText("分支名称"), { target: { value: "hotfix/v2" } });
      await fireEvent.click(branch.querySelector<HTMLButtonElement>("[data-tag-branch-confirm]")!);
      await waitFor(() => expect(createBranchFrom).toHaveBeenCalledWith("/repo", "hotfix/v2", "b".repeat(40), true, 3, 7));
    });

    it("宿主接管时，新建分支与新建工作区交给 onCreateBranchFrom（起点为标签目标 oid）", async () => {
      const onCreateBranchFrom = vi.fn();
      mountPane({ onCreateBranchFrom });
      await listReady();
      const menu = await openDetailMore("v3.0.0");
      await fireEvent.click(within(menu).getByRole("menuitem", { name: "基于此标签新建工作区…" }));
      expect(onCreateBranchFrom).toHaveBeenCalledWith({ oid: "c".repeat(40), label: "标签 v3.0.0", tag: "v3.0.0", worktree: true });
      expect(createBranchFrom).not.toHaveBeenCalled();
    });

    it("检出确认改为交给宿主新建分支后，后续弹窗关闭时焦点回到各自的触发处，不复用旧起点", async () => {
      const onCreateBranchFrom = vi.fn();
      mountPane({ onCreateBranchFrom });
      await listReady();
      await fireEvent.click(within(await openDetailMore()).getByRole("menuitem", { name: "检出此标签…" }));
      const checkout = await screen.findByRole("dialog", { name: "检出标签" });
      await fireEvent.click(within(checkout).getByRole("button", { name: "改为新建分支…" }));
      expect(onCreateBranchFrom).toHaveBeenCalledWith({ oid: "c".repeat(40), label: "标签 v3.0.0", tag: "v3.0.0", worktree: false });

      const row = rowOf("v1.0.0");
      row.focus();
      await fireEvent.keyDown(row, { key: "F10", shiftKey: true });
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "移动到其它提交…" }));
      const move = await screen.findByRole("dialog", { name: "移动标签" });
      await fireEvent.click(within(move).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "移动标签" })).toBeNull());
      await waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v1.0.0"));
    });

    it("dialog 布局的行菜单同样提供检出与新建（能力一致）", async () => {
      mountDialog();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "标签 v2.0.0 的更多操作" }));
      const labels = within(screen.getByRole("menu")).getAllByRole("menuitem").map((item) => item.textContent?.trim());
      expect(labels).toEqual(expect.arrayContaining(["检出此标签…", "基于此标签新建分支…", "移动到其它提交…", "添加附注 / 签名…"]));
    });
  });

  describe("R5 签名验证", () => {
    const signed = { ...v3, annotated: true, signed: true, objectOid: "7".repeat(40), message: "release" };

    it("没有验证能力时只显示中性「已签名」", async () => {
      tagState.mockResolvedValue(stateOf([signed, v2, v1]));
      mountPane();
      await listReady();
      const chip = detail().querySelector<HTMLElement>("[data-tag-signed]")!;
      expect(chip.textContent).toContain("已签名");
      expect(chip.dataset.tagVerify).toBe("unverified");
      expect(chip.className).not.toContain("ok");
    });

    it("打开详情自动验证一次，显示有效与签名者；按 (名称, 标签对象) 缓存", async () => {
      const tagVerify = vi.fn().mockResolvedValue({
        generation: 3,
        results: [{ name: "v3.0.0", tagOid: "7".repeat(40), status: "valid", signer: "Alice <alice@example.com>", note: "" }],
      });
      apiMock.tagVerify = tagVerify;
      tagState.mockResolvedValue(stateOf([signed, v2, v1]));
      mountPane();
      await listReady();
      await waitFor(() => expect(detail().querySelector("[data-tag-signed]")?.textContent).toContain("签名有效"));
      expect(tagVerify).toHaveBeenCalledWith("/repo", ["v3.0.0"], 3, 7);
      expect(detail().querySelector<HTMLElement>("[data-tag-signed]")?.title).toContain("Alice <alice@example.com>");
      expect(rowOf("v3.0.0").querySelector("[data-tag-sign-chip]")).toBeNull();

      await fireEvent.click(rowOf("v2.0.0"));
      await fireEvent.click(rowOf("v3.0.0"));
      expect(tagVerify, "已缓存，不重复验证").toHaveBeenCalledTimes(1);
    });

    it("无法验证时显示原因", async () => {
      apiMock.tagVerify = vi.fn().mockResolvedValue({
        generation: 3,
        results: [{ name: "v3.0.0", tagOid: "7".repeat(40), status: "unverifiable", reason: "missing_key", note: "" }],
      });
      tagState.mockResolvedValue(stateOf([signed, v2, v1]));
      mountPane();
      await listReady();
      await waitFor(() => expect(detail().querySelector("[data-tag-signed]")?.textContent).toContain("无法验证"));
      expect(detail().querySelector<HTMLElement>("[data-tag-signed]")?.title).toContain("没有签名者的公钥");
      // 原因以可见文字显示，不只在 title 里。
      const line = detail().querySelector<HTMLElement>("[data-tag-verify-detail]")!;
      expect(line.dataset.tagVerifyDetail).toBe("warn");
      expect(line.querySelector("[data-tag-verify-reason]")?.textContent).toBe("本机没有签名者的公钥，无法验证");
      expect(line.querySelector("[data-tag-verify-env]")).toBeNull();
    });

    it("有效时详情里可见地列出签名者，列表行不标注正常签名", async () => {
      apiMock.tagVerify = vi.fn().mockResolvedValue({
        generation: 3,
        results: [{ name: "v3.0.0", tagOid: "7".repeat(40), status: "valid", signer: "Alice <alice@example.com>", note: "" }],
      });
      tagState.mockResolvedValue(stateOf([signed, v2, v1]));
      mountPane();
      await listReady();
      await waitFor(() => expect(detail().querySelector("[data-tag-verify-detail]")?.getAttribute("data-tag-verify-detail")).toBe("ok"));
      const line = detail().querySelector<HTMLElement>("[data-tag-verify-detail]")!;
      expect(line.textContent).toContain("签名有效");
      expect(line.querySelector("[data-tag-verify-signer]")?.textContent).toBe("签名者：Alice <alice@example.com>");
    });

    it("SSH 远端仓库：结果注明按远端主机的密钥环境验证，原因里的「本机」改为远端主机", async () => {
      apiMock.tagVerify = vi.fn().mockResolvedValue({
        generation: 3,
        results: [{ name: "v3.0.0", tagOid: "7".repeat(40), status: "unverifiable", reason: "missing_key", note: "" }],
      });
      tagState.mockResolvedValue(stateOf([signed, v2, v1]));
      const remoteOpened = { ...opened, summary: { name: "demo", path: "ssh://host-1/srv/repo" } };
      const { props } = mountPane({ opened: remoteOpened });
      await listReady();
      await waitFor(() => expect(detail().querySelector("[data-tag-verify-detail]")?.getAttribute("data-tag-verify-detail")).toBe("warn"));
      const line = detail().querySelector<HTMLElement>("[data-tag-verify-detail]")!;
      expect(line.querySelector("[data-tag-verify-reason]")?.textContent).toBe("远端主机没有签名者的公钥，无法验证");
      expect(line.querySelector("[data-tag-verify-env]")?.textContent).toContain("按远端主机上的 gpg / ssh-keygen 与密钥环境验证");
      // 手动重新验证的通知同样注明。
      await fireEvent.click(within(await openDetailMore("v3.0.0")).getByRole("menuitem", { name: "验证签名" }));
      await waitFor(() => expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("远端主机")));
    });
  });

  describe("R6 / R7 区间分页与列表虚拟化", () => {
    it("区间文件分页读取，统计标注已加载 N / 共 M 与部分统计，可加载下一页", async () => {
      const file = (path: string) => ({ path, originalPath: null, status: "modified", additions: 1, deletions: 0 });
      const compareFilesPage = vi.fn(async (_path: string, _base: string | null, head: string, offset: number) =>
        offset === 0
          ? { generation: 3, base: null, head, files: [file("a.ts"), file("b.ts")], total: 5, offset: 0, hasMore: true, statsScope: "page", renameDetection: true }
          : { generation: 3, base: null, head, files: [file("c.ts"), file("d.ts"), file("e.ts")], total: 5, offset, hasMore: false, statsScope: "page", renameDetection: false },
      );
      apiMock.compareFilesPage = compareFilesPage;
      mountPane();
      await listReady();
      const stats = () => detail().querySelector<HTMLElement>("[data-tag-range-stats]")!;
      await waitFor(() => expect(stats().textContent).toContain("已加载 2 / 共 5 个文件 · 部分统计"));
      expect(compareFiles).not.toHaveBeenCalled();
      expect(compareFilesPage).toHaveBeenCalledWith("/repo", "b".repeat(40), "c".repeat(40), 0, 1000, null, 3, 7);

      await fireEvent.click(within(detail()).getByRole("tab", { name: /文件/ }));
      expect(document.querySelector("[data-tag-files-footer]")?.textContent).toContain("已加载 2 / 共 5 个文件");
      await fireEvent.click(within(detail()).getByRole("button", { name: /加载更多文件/ }));
      await waitFor(() => expect(stats().textContent).toContain("5 个文件"));
      expect(compareFilesPage).toHaveBeenLastCalledWith("/repo", "b".repeat(40), "c".repeat(40), 2, 1000, null, 3, 7);
      expect(within(within(detail()).getByRole("list", { name: "区间内改动的文件" })).getAllByRole("listitem")).toHaveLength(5);
      expect(document.querySelector("[data-tag-files-no-renames]")).toBeTruthy();
    });

    it("区间提交未全部加载时「复制日志」交给后端生成完整日志，超过剪贴板上限则不可用", async () => {
      const commits = Array.from({ length: 3 }, (_, index) => ({ oid: `${index}`.repeat(40), parents: [], summary: `c${index}`, authorName: "Bob", authorEmail: "b@x", authoredAt: T, labels: [] }));
      tagRange.mockResolvedValue({ generation: 3, headOid: "c".repeat(40), baseOid: "b".repeat(40), total: 9000, offset: 0, pageSize: 100, hasMore: true, commits, inCurrentBranch: true });
      mountPane();
      await listReady();
      const copy = await waitFor(() => {
        const button = detail().querySelector<HTMLButtonElement>("[data-copy-changelog]");
        expect(button).toBeTruthy();
        return button!;
      });
      expect(copy.getAttribute("aria-disabled")).toBe("true");
      expect(detail().querySelector("[data-export-changelog]")).toBeTruthy();
      await fireEvent.click(detail().querySelector<HTMLButtonElement>("[data-export-changelog]")!);
      const dialog = await screen.findByRole("dialog", { name: "导出变更日志" });
      expect(dialog.querySelector("[data-changelog-scale]")?.textContent).toContain("共 9000 个提交");
      expect(within(dialog).getByRole("button", { name: /复制到剪贴板/ }).getAttribute("aria-disabled")).toBe("true");
    });

    it("区间提交未全部加载但在剪贴板上限内：「复制日志」由后端生成全部提交，不截断", async () => {
      const commits = Array.from({ length: 2 }, (_, index) => ({ oid: `${index + 1}`.repeat(40), parents: [], summary: `c${index}`, authorName: "Bob", authorEmail: "b@x", authoredAt: T, labels: [] }));
      tagRange.mockResolvedValue({ generation: 3, headOid: "c".repeat(40), baseOid: "b".repeat(40), total: 300, offset: 0, pageSize: 100, hasMore: true, commits, inCurrentBranch: true });
      const tagChangelogExport = vi.fn().mockResolvedValue({ jobId: "j", baseOid: "b".repeat(40), headOid: "c".repeat(40), total: 300, written: 300, bytes: 1000, content: "## full" });
      apiMock.tagChangelogExport = tagChangelogExport;
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const { props } = mountPane();
      await listReady();
      const copy = await waitFor(() => {
        const button = detail().querySelector<HTMLButtonElement>("[data-copy-changelog]");
        expect(button).toBeTruthy();
        return button!;
      });
      expect(copy.getAttribute("aria-disabled")).toBeNull();
      await fireEvent.click(copy);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("## full"));
      expect(tagChangelogExport.mock.calls[0].slice(0, 5)).toEqual([
        "/repo",
        "b".repeat(40),
        "c".repeat(40),
        { grouping: "time", includeMerges: true, format: "markdown" },
        { kind: "clipboard" },
      ]);
      expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("300 个提交"));
      delete apiMock.tagChangelogExport;
    });

    it("区间已全部加载时「复制日志」同样用后端正文，与导出文件的标题与区间说明一致；旧远端不支持时就地生成", async () => {
      const commits = Array.from({ length: 2 }, (_, index) => ({ oid: `${index + 1}`.repeat(40), parents: [], summary: `c${index}`, authorName: "Bob", authorEmail: "b@x", authoredAt: T, labels: [] }));
      tagRange.mockResolvedValue({ generation: 3, headOid: "c".repeat(40), baseOid: "b".repeat(40), total: 2, offset: 0, pageSize: 100, hasMore: false, commits, inCurrentBranch: true });
      const tagChangelogExport = vi.fn().mockResolvedValue({ jobId: "j", baseOid: "b".repeat(40), headOid: "c".repeat(40), total: 2, written: 2, bytes: 100, content: "## v3.0.0\n\n> 区间：v2.0.0..v3.0.0" });
      apiMock.tagChangelogExport = tagChangelogExport;
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      mountPane();
      await listReady();
      const copy = await waitFor(() => {
        const button = detail().querySelector<HTMLButtonElement>("[data-copy-changelog]");
        expect(button).toBeTruthy();
        return button!;
      });
      await fireEvent.click(copy);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("## v3.0.0\n\n> 区间：v2.0.0..v3.0.0"));
      expect(tagChangelogExport.mock.calls[0][4]).toEqual({ kind: "clipboard" });

      tagChangelogExport.mockRejectedValueOnce({ code: "remote_unsupported", message: "旧组件" });
      writeText.mockClear();
      await waitFor(() => expect(copy.textContent).toContain("复制日志"), { timeout: 3000 });
      await fireEvent.click(copy);
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(writeText.mock.calls[0][0]).toContain("- c0");
      delete apiMock.tagChangelogExport;
    });

    it("1500 个标签只渲染可见行；End 跳到最后一项并聚焦，滚动后渲染对应位置的行", async () => {
      const many = Array.from({ length: 1500 }, (_, index) => mk(`v1.0.${1499 - index}`, `${(index % 9) + 1}`.repeat(40), { createdAt: T + 1500 - index }));
      tagState.mockResolvedValue(stateOf(many));
      tagRemoteState.mockResolvedValue([]);
      mountPane();
      const list = await screen.findByRole("listbox", { name: "标签" });
      await waitFor(() => expect(within(list).getAllByRole("option").length).toBeGreaterThan(0));
      const rendered = within(list).getAllByRole("option").length;
      expect(rendered).toBeLessThan(100);
      expect(rendered).toBeGreaterThan(5);

      const first = rowOf("v1.0.1499");
      await fireEvent.keyDown(first, { key: "End" });
      await waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v1.0.0"));
      expect(within(list).getAllByRole("option").length).toBeLessThan(100);

      list.scrollTop = 52 * 700;
      await fireEvent.scroll(list);
      await waitFor(() => expect(rowOf("v1.0.799")).toBeTruthy());
    });
  });

  describe("pane / dialog 一致与键盘", () => {
    it("dialog：读取失败显示原因；刷新远程失败给出错误态", async () => {
      tagState.mockRejectedValue({ code: "git_failed", message: "fatal: bad object" });
      tagRemoteState.mockRejectedValue({ code: "tag_remote_failed", message: "无法连接远程" });
      mountDialog();
      await waitFor(() => expect(document.querySelector("[data-tag-load-failure]")?.textContent).toContain("fatal: bad object"));
      await waitFor(() => expect(document.querySelector<HTMLElement>("[data-tag-remote-refresh]")?.title).toContain("无法连接远程"));
    });

    it("dialog：行可聚焦，上下键 / Home / End 移动，Enter 查看提交，Shift+F10 打开菜单", async () => {
      const { props } = mountDialog();
      await listReady();
      expect(rowOf("v3.0.0").tabIndex).toBe(0);
      expect(rowOf("v2.0.0").tabIndex).toBe(-1);
      rowOf("v3.0.0").focus();
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "ArrowDown" });
      await waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v2.0.0"));
      await fireEvent.keyDown(rowOf("v2.0.0"), { key: "End" });
      await waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v1.0.0"));
      await fireEvent.keyDown(rowOf("v1.0.0"), { key: "Home" });
      await waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v3.0.0"));
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "Enter" });
      expect(props.onOpenHistory).toHaveBeenCalledWith("c".repeat(40));
      await fireEvent.keyDown(rowOf("v3.0.0"), { key: "F10", shiftKey: true });
      expect(screen.getByRole("menu", { name: "标签 v3.0.0 的操作" })).toBeTruthy();
    });

    it("dialog 新建表单同样有名称校验、推荐版本号与目标预览", async () => {
      mountDialog();
      await listReady();
      await fireEvent.click(screen.getByRole("button", { name: "新建标签" }));
      expect((screen.getByLabelText("标签名称") as HTMLInputElement).value).toBe("v3.0.1");
      expect(document.querySelector('[data-version-pick="minor"]')?.textContent).toContain("v3.1.0");
      await waitFor(() => expect(document.querySelector('[data-tag-target-preview="ok"]')?.textContent).toContain("head commit"));
      await fireEvent.input(screen.getByLabelText("标签名称"), { target: { value: "bad name" } });
      expect(document.querySelector("[data-tag-name-error]")?.textContent).toContain("空格");
      expect((screen.getByRole("button", { name: "创建标签" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("外部请求定位标签时选中并聚焦该行", async () => {
      const onRevealTagConsumed = vi.fn();
      mountPane({ revealTag: "v1.0.0", onRevealTagConsumed });
      await listReady();
      await waitFor(() => expect(within(detail()).getByRole("heading", { level: 2 }).textContent).toContain("v1.0.0"));
      expect(onRevealTagConsumed).toHaveBeenCalled();
      await waitFor(() => expect(document.activeElement?.getAttribute("data-tag-row")).toBe("v1.0.0"));
    });
  });
});
