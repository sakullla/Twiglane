import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDraftSession, draftKey, manualDraft, saveManualDraft } from "../src/lib/change-request-session";
import type { ChangeRequestPrepare, OpenedRepository } from "../src/lib/types";

const api = vi.hoisted(() => ({
  prepareChangeRequest: vi.fn(), changeRequestTokenStatus: vi.fn(), createChangeRequest: vi.fn(),
  mergePreview: vi.fn(), compareFileDiff: vi.fn(), branchList: vi.fn(), openChangeRequestWeb: vi.fn(),
}));
vi.mock("../src/lib/api", () => ({ api }));
import ChangeRequestModal from "../src/lib/components/ChangeRequestModal.svelte";

const ready: ChangeRequestPrepare = {
  status: "ready", provider: "github", providerLabel: "GitHub", host: "github.com", remote: "origin",
  repository: "org/test", repositoryWeb: "https://github.com/org/test", choices: [], sourceBranch: "topic",
  targetBranch: "main", defaultBranch: "main", generation: 4,
};
const root = "/demo/tree";
const sourceOid = "a".repeat(40);
const baseOid = "b".repeat(40);
function range(branch = "main", empty = false) {
  return {
    generation: 4, source: "refs/remotes/origin/topic", target: "refs/remotes/origin/" + branch,
    canStart: false, blocker: "tracking_preview", baseOid, sourceOid, incoming: empty ? 0 : 2,
    filesTotal: empty ? 0 : 2,
    files: empty ? [] : [{ path: "a.txt", status: "modified" }, { path: "b.txt", status: "added" }],
    commits: empty ? [] : [{ summary: "second " + branch }, { summary: "first " + branch }],
  };
}
function show(path = root) {
  const opened = {
    summary: { path, name: "tree" }, generation: 4,
    snapshot: { generation: 4, branch: { name: "topic", upstream: "origin/topic", headOid: "c".repeat(40) }, files: [] },
  } as unknown as OpenedRepository;
  return render(ChangeRequestModal, { props: { opened, nextId: () => 5, onClose: vi.fn() } });
}

const title = () => screen.getByLabelText("标题") as HTMLInputElement;
const body = () => screen.getByLabelText("描述") as HTMLTextAreaElement;
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const input = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });
async function target(name: string) {
  await fireEvent.click(screen.getByLabelText("目标分支"));
  await fireEvent.click(await screen.findByRole("option", { name: new RegExp(name) }));
}

beforeEach(() => {
  clearDraftSession();
  for (const mock of Object.values(api)) mock.mockReset();
  api.prepareChangeRequest.mockResolvedValue(ready);
  api.changeRequestTokenStatus.mockResolvedValue({ configured: true });
  api.openChangeRequestWeb.mockResolvedValue({ status: "fallbackOpened", webPrefilled: true, url: "https://github.com/org/test" });
  api.mergePreview.mockImplementation((_root, _source, ref: string) => Promise.resolve(range(ref.split("/").at(-1))));
  api.branchList.mockResolvedValue({ branches: ["origin/main", "origin/other", "origin/release"].map((name) => ({ name })) });
});
afterEach(() => {
  cleanup();
  clearDraftSession();
});

describe("创建前只读预览与会话草稿", () => {
  it("按跟踪引用预览，仅按共同祖先和已推送来源读取差异，二进制与截断明确标注", async () => {
    api.mergePreview.mockResolvedValue({ ...range(), filesTotal: 300, incoming: 105 });
    api.compareFileDiff.mockResolvedValue({
      path: "a.txt", generation: 4, offset: 0, lines: [], totalLines: 0, hunks: [], snapshot: "x",
      binary: true, complete: true, summary: "binary",
    });
    show();
    expect(await screen.findByText(/净改动 · 300 个文件/)).toBeTruthy();
    expect(api.mergePreview).toHaveBeenCalledWith(root, "refs/remotes/origin/topic", "refs/remotes/origin/main", 4, 5);
    expect(screen.getByText(/提交，仅显示最近 2/)).toBeTruthy();
    expect(screen.getByText(/文件清单已截断/)).toBeTruthy();
    expect(screen.getByText(/本地 HEAD 与来源不同/)).toBeTruthy();
    await fireEvent.click(screen.getByText("a.txt"));
    expect(api.compareFileDiff).toHaveBeenCalledWith(root, baseOid, sourceOid, "a.txt", 4, 5, 0, 400);
    expect(await screen.findByText("二进制文件无法显示逐行文本差异。")).toBeTruthy();
    expect(api.createChangeRequest).not.toHaveBeenCalled();
  });

  it("长路径拆分文件名与目录避免固定行高重叠，并支持收起差异预览", async () => {
    const longPath = "e6-ms-tms-customer-combine/e6-ms-tms-customer-combine-pojo/src/main/java/com/e6yun/WhstCustomerOutboundRulePO.java";
    api.mergePreview.mockResolvedValue({
      ...range(),
      filesTotal: 1,
      files: [{ path: longPath, status: "modified" }],
    });
    api.compareFileDiff.mockResolvedValue({
      path: longPath, generation: 4, offset: 0, lines: [], totalLines: 0, hunks: [], snapshot: "x",
      binary: true, complete: true, summary: "binary",
    });
    show();
    const fileName = await screen.findByText("WhstCustomerOutboundRulePO.java");
    const row = fileName.closest("button")!;
    expect(row.classList.contains("cr-file-row")).toBe(true);
    expect(row.classList.contains("btn-sm")).toBe(false);
    expect(row.title).toContain(longPath);
    expect(row.querySelector(".cr-file-dir")?.textContent).toBe(
      "e6-ms-tms-customer-combine/e6-ms-tms-customer-combine-pojo/src/main/java/com/e6yun",
    );
    await fireEvent.click(row);
    expect(await screen.findByText("二进制文件无法显示逐行文本差异。")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "收起差异预览" }));
    expect(screen.queryByText("二进制文件无法显示逐行文本差异。")).toBeNull();
    expect(row.getAttribute("aria-pressed")).toBe("false");
  });

  it("切换到空目标时立即移除自动说明，迟到的提交和清单响应均失效", async () => {
    let resolve!: (value: ReturnType<typeof range>) => void;
    api.mergePreview.mockResolvedValueOnce(range()).mockReturnValueOnce(new Promise((done) => { resolve = done; }))
      .mockResolvedValueOnce(range("release", true));
    show();
    await screen.findByText("a.txt");
    expect(body().value).toContain("first main");
    await target("other");
    expect(body().value).toBe("");
    expect(title().value).toBe("");
    expect(screen.queryByText("a.txt")).toBeNull();
    await waitFor(() => expect(api.mergePreview).toHaveBeenCalledTimes(2));
    await target("release");
    await screen.findByText(/没有找到 topic 相对 release/);
    resolve(range("other"));
    await tick();
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(body().value).toBe("");
    await click("在浏览器中创建");
    expect(api.openChangeRequestWeb).toHaveBeenCalledWith(root, "origin", "release", "", "", 4, 5, ready);
  });

  it("切换文件后旧差异不会覆盖新文件，切换目标后不展示旧文件", async () => {
    let reject!: (error: Error) => void;
    api.compareFileDiff.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValueOnce({
        path: "b.txt", generation: 4, offset: 0, lines: [], totalLines: 0, hunks: [], snapshot: "b",
        binary: true, complete: true, summary: "binary",
      });
    show();
    await fireEvent.click(await screen.findByText("a.txt"));
    await fireEvent.click(screen.getByText("b.txt"));
    await screen.findByText("二进制文件无法显示逐行文本差异。");
    reject(new Error("迟到的读取失败"));
    await tick();
    expect(screen.queryByText(/迟到的读取失败/)).toBeNull();
    await target("other");
    expect(screen.queryByText("二进制文件无法显示逐行文本差异。")).toBeNull();
  });

  it("读取失败和旧 SSH 组件不能误报零差异，重试保留手动输入", async () => {
    api.mergePreview.mockRejectedValueOnce(new Error("本地历史不足")).mockResolvedValueOnce({ ...range(), blocker: "remote_target" });
    show();
    await screen.findByText(/本地历史不足/);
    await input(title(), "人工标题");
    await click("重新读取预览");
    await screen.findByText(/升级远端组件/);
    expect(screen.queryByText(/没有找到 topic/)).toBeNull();
    await click("重新读取预览");
    await screen.findByText("a.txt");
    expect(title().value).toBe("人工标题");
  });

  it("按分支对与工作树保留人工内容，成功创建后清除", async () => {
    api.createChangeRequest.mockResolvedValue({ status: "created", providerLabel: "GitHub", url: "https://github.com/org/test/pull/1" });
    const first = show();
    await screen.findByText("a.txt");
    await input(title(), "人工标题");
    await input(body(), "人工描述");
    await target("other");
    await screen.findByText("a.txt");
    expect(title().value).toBe("first other");
    await target("main");
    expect(body().value).toBe("人工描述");
    first.unmount();
    const other = show("/other/tree");
    await screen.findByText("a.txt");
    expect(title().value).toBe("first main");
    other.unmount();
    const reopened = show();
    await screen.findByText("a.txt");
    expect(title().value).toBe("人工标题");
    expect(body().value).toBe("人工描述");
    await click("创建 MR / PR");
    await screen.findByText("已在 GitHub 创建");
    reopened.unmount();
    show();
    await screen.findByText("a.txt");
    expect(title().value).toBe("first main");
  });

  it("上次创建结果未知，重新进入后仍先核对，确认后允许清除草稿", async () => {
    api.createChangeRequest.mockRejectedValue({ code: "change_request_unknown", message: "结果未知" });
    const first = show();
    await screen.findByText("a.txt");
    await input(title(), "待核对");
    await click("创建 MR / PR");
    await screen.findByText("结果未知");
    first.unmount();
    show();
    await screen.findByText(/上次创建结果未知/);
    expect(title().value).toBe("待核对");
    expect(screen.queryByRole("button", { name: "创建 MR / PR" })).toBeNull();
    await click("已核对平台，继续编辑");
    await screen.findByText("a.txt");
    await click("清除草稿");
    await click("确认清除");
    expect(title().value).toBe("");
    expect(manualDraft(draftKey(root, ready, "main"))).toBeUndefined();
    expect(api.createChangeRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    "ssh://name:example@host/project", "git+ssh://user:pass@example.org/path",
    "access_token=placeholder", "GITHUB_TOKEN=placeholder", "gitlab_private_token: placeholder",
    '"refresh_token": "placeholder"', "accessToken=placeholder",
  ])("标题或正文含认证信息时清除同一范围的旧草稿（%s）", (value) => {
    const key = draftKey(root, ready, "main");
    for (const field of ["title", "body"]) {
      const draft = { title: "普通标题", body: "ssh://git@host/project" };
      expect(saveManualDraft(key, draft)).toBe(true);
      expect(manualDraft(key)).toEqual(draft);
      expect(saveManualDraft(key, { ...draft, [field]: value })).toBe(false);
      expect(manualDraft(key)).toBeUndefined();
    }
  });

  it("不同远程、平台、来源不串用人工字段，含疑似凭据的文本不缓存", () => {
    const key = draftKey(root, ready, "main");
    saveManualDraft(key, { body: "x" });
    for (const patch of [{ remote: "upstream" }, { host: "elsewhere" }, { sourceBranch: "other" }]) {
      expect(manualDraft(draftKey(root, { ...ready, ...patch }, "main"))).toBeUndefined();
    }
    expect(saveManualDraft(key, { body: "token=example" })).toBe(false);
    expect(manualDraft(key)).toBeUndefined();
  });

  it("提交清单采用统一可折叠按钮替代裸 details，点击展开/收起同步更新 aria-expanded", async () => {
    const { container } = show();
    await screen.findByText("a.txt");
    expect(container.querySelector("details")).toBeNull();
    const toggle = screen.getByRole("button", { name: /包含 2 个提交/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const listId = toggle.getAttribute("aria-controls")!;
    expect(document.getElementById(listId)?.hidden).toBe(true);

    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(listId)?.hidden).toBe(false);
    expect(document.getElementById(listId)?.textContent).toContain("first main");

    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById(listId)?.hidden).toBe(true);
  });
});
