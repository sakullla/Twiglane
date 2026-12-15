import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadDiff: vi.fn(),
  commitFileDiff: vi.fn(),
  commitWorktreeFileDiff: vi.fn(),
  remoteSshSettings: vi.fn(),
  changeRequestInstances: vi.fn(),
  setRepoAutolinks: vi.fn(),
  remoteHasCapability: vi.fn((_repo: string, _cap: string) => true),
  remoteHasFeature: vi.fn((_repo: string, _feat: string) => true),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks,
  appVersion: () => Promise.resolve("0.3.87"),
  pickFile: vi.fn(),
  remoteHasCapability: mocks.remoteHasCapability,
  remoteHasFeature: mocks.remoteHasFeature,
}));

import DiffView from "../src/lib/components/DiffView.svelte";
import MultiFileDiff from "../src/lib/components/MultiFileDiff.svelte";
import CommitDiffList from "../src/lib/components/CommitDiffList.svelte";
import CommitWorktreeDiffModal from "../src/lib/components/CommitWorktreeDiffModal.svelte";
import SettingsModal from "../src/lib/components/SettingsModal.svelte";
import AutolinkSettings from "../src/lib/components/settings/AutolinkSettings.svelte";
import { diffPrefs, resetDiffPrefs, setContextLines } from "../src/lib/diff-prefs.svelte";
import type { CommitDetail, DiffResponse, FileRow, OpenedRepository } from "../src/lib/types";

function sampleDiff(path = "src/app.ts", staged = false): DiffResponse {
  return {
    generation: 3,
    path,
    staged,
    binary: false,
    text: null,
    summary: "",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap-1",
    offset: 0,
    totalLines: 4,
    hunks: [{ index: 0, header: "@@ -1,3 +1,3 @@", complete: true, stageable: true, startLine: 0, lineCount: 4 }],
    lines: [
      { kind: "hunk", text: "@@ -1,3 +1,3 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "context", text: " const a = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
      { kind: "del", text: "-const b = 2;", oldNo: 2, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+const b = 3;", oldNo: null, newNo: 2, hunkIndex: 0 },
    ],
  };
}

function makeOpened(): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 3,
    draft: "",
    watchDegraded: false,
    snapshot: {
      generation: 3,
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
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  resetDiffPrefs();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => sampleDiff(path, staged));
  mocks.commitFileDiff.mockImplementation(async (_repo: string, _oid: string, _parent: string | null, path: string) => sampleDiff(path, false));
  mocks.remoteSshSettings.mockResolvedValue({ enabled: false, targets: [] });
  mocks.changeRequestInstances.mockResolvedValue([]);
  mocks.setRepoAutolinks.mockImplementation(async (_repo: string, rules: unknown) => rules);
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("DiffView 上下文行数工具菜单与 R2/R8 护栏", () => {
  function baseProps(extra: Record<string, unknown> = {}) {
    return {
      selection: { path: "src/app.ts", side: "unstaged" as const },
      diff: sampleDiff(),
      error: null,
      loading: false,
      disabled: false,
      fullFile: false,
      onFullFile: vi.fn(),
      onStageHunk: vi.fn(),
      onLoadMore: vi.fn(),
      ...extra,
    };
  }

  it("工具条主行不出现独立 Diff 算法切换按钮，上下文行数收在「更多差异工具」弹层且支持恢复默认", async () => {
    render(DiffView, { props: baseProps() });

    const toolbar = document.querySelector<HTMLElement>(".diff-toolbar")!;
    expect(within(toolbar).queryByRole("button", { name: /myers|histogram|patience|minimal|算法/i })).toBeNull();
    expect(within(toolbar).queryByRole("group", { name: "上下文行数" })).toBeNull();

    // 打开「更多差异工具」弹层
    await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
    const dialog = screen.getByRole("dialog", { name: "差异工具" });
    const ctxGroup = within(dialog).getByRole("group", { name: "上下文行数" });
    const buttons = within(ctxGroup).getAllByRole("button");
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["1 行", "3 行（默认）", "6 行", "15 行"]);
    expect(within(ctxGroup).getByRole("button", { name: "3 行（默认）" }).getAttribute("aria-pressed")).toBe("true");
    expect(dialog.querySelector("[data-diff-context-custom]")).toBeNull();

    // 切换到 6 行上下文：持久化并在弹层内标示非默认
    await fireEvent.click(within(ctxGroup).getByRole("button", { name: "6 行" }));
    expect(diffPrefs.contextLines).toBe(6);
    expect(JSON.parse(localStorage.getItem("twiglane.diffPrefs") ?? "{}").contextLines).toBe(6);
    expect(dialog.querySelector("[data-diff-context-custom]")?.textContent).toContain("6 行");
    expect(document.querySelector("[data-diff-rule-active]")?.textContent).toContain("上下文 6 行");

    // 弹层内「恢复默认」将上下文复位回 3 行
    await fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-diff-context-reset]")!);
    expect(diffPrefs.contextLines).toBe(3);
    expect(within(ctxGroup).getByRole("button", { name: "3 行（默认）" }).getAttribute("aria-pressed")).toBe("true");
    expect(dialog.querySelector("[data-diff-context-custom]")).toBeNull();

    // 切到 15 行后，通过「比对规则」里的既有「恢复默认比对」也能一并复位回 3 行
    await fireEvent.click(within(ctxGroup).getByRole("button", { name: "15 行" }));
    expect(diffPrefs.contextLines).toBe(15);
    await fireEvent.click(within(dialog).getByRole("option", { name: /^比对规则/ }));
    await fireEvent.click(within(dialog).getByRole("option", { name: /^恢复默认比对/ }));
    expect(diffPrefs.contextLines).toBe(3);
  });

  it("完整文件模式下禁用上下文行数档位并说明原因，关闭完整文件后恢复原记忆档位", async () => {
    setContextLines(6);
    const view = render(DiffView, { props: baseProps({ fullFile: true }) });

    await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
    const dialog = screen.getByRole("dialog", { name: "差异工具" });
    const ctxGroup = within(dialog).getByRole("group", { name: "上下文行数" });
    for (const btn of within(ctxGroup).getAllByRole("button")) {
      expect(btn.hasAttribute("disabled")).toBe(true);
    }
    expect(dialog.querySelector("[data-diff-context-note]")?.textContent).toContain("完整文件模式下不适用");
    expect(diffPrefs.contextLines).toBe(6);

    // 关闭完整文件模式后自动恢复 6 行选中且恢复可用
    await view.rerender(baseProps({ fullFile: false }));
    const resumedBtn = within(ctxGroup).getByRole("button", { name: "6 行" });
    expect(resumedBtn.hasAttribute("disabled")).toBe(false);
    expect(resumedBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("旧版 SSH 远端缺少 diff_options 特性时禁用非 3 行档位并展示升级提示（R7）", async () => {
    const reason = "远端组件版本过旧，请升级后使用自定义上下文行数";
    render(DiffView, { props: baseProps({ contextDisabledReason: reason }) });

    await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
    const dialog = screen.getByRole("dialog", { name: "差异工具" });
    const ctxGroup = within(dialog).getByRole("group", { name: "上下文行数" });
    expect(within(ctxGroup).getByRole("button", { name: "1 行" }).hasAttribute("disabled")).toBe(true);
    expect(within(ctxGroup).getByRole("button", { name: "3 行（默认）" }).hasAttribute("disabled")).toBe(false);
    expect(within(ctxGroup).getByRole("button", { name: "6 行" }).hasAttribute("disabled")).toBe(true);
    expect(within(ctxGroup).getByRole("button", { name: "15 行" }).hasAttribute("disabled")).toBe(true);
    expect(dialog.querySelector("[data-diff-context-note]")?.textContent).toContain(reason);
  });
});

describe("MultiFileDiff 与 CommitDiffList 透传 diffAlgorithm 与 contextLines（R2/R7）", () => {
  it("MultiFileDiff 响应式透传 diffAlgorithm 与 diffPrefs.contextLines，旧版远端回退默认", async () => {
    let seq = 1;
    const rows: FileRow[] = [
      {
        path: "src/a.ts",
        originalPath: null,
        staged: "none",
        unstaged: "modified",
        untracked: false,
        unmerged: false,
        side: "unstaged",
      },
    ];
    const props = {
      opened: makeOpened(),
      rows,
      focus: { path: "src/a.ts", side: "unstaged" as const },
      nav: { index: 0, total: 1, prevReason: "首", nextReason: "尾", onPrev: vi.fn(), onNext: vi.fn() },
      disabled: false,
      fullFile: false,
      fullContext: 1_000_000,
      stageCount: 1,
      unstageCount: 0,
      discardCount: 1,
      conflictCount: 0,
      nextId: () => seq++,
      onFocus: vi.fn(),
      onStale: vi.fn(),
      onStageHunk: vi.fn(),
      onFullFile: vi.fn(),
      onFileHistory: vi.fn(),
      onStage: vi.fn(),
      onUnstage: vi.fn(),
      onDiscard: vi.fn(),
      diffAlgorithm: "histogram" as const,
    };
    setContextLines(6);
    const view = render(MultiFileDiff, { props });

    await waitFor(() => expect(mocks.loadDiff).toHaveBeenCalled());
    const firstCall = mocks.loadDiff.mock.calls.at(-1)!;
    expect(firstCall[8]).toBe(6);
    expect(firstCall[10]).toBe("histogram");

    // 修改 diffPrefs.contextLines 触发重新读取
    setContextLines(15);
    await waitFor(() => expect(mocks.loadDiff.mock.calls.at(-1)?.[8]).toBe(15));
    expect(mocks.loadDiff.mock.calls.at(-1)?.[10]).toBe("histogram");

    // 传入旧版远端降级原因时回退默认（不传非默认 context / algorithm）
    await view.rerender({ ...props, contextDisabledReason: "远端组件版本过旧，请升级后使用" });
    await waitFor(() => expect(mocks.loadDiff.mock.calls.length).toBeGreaterThanOrEqual(3));
    const degradedCall = mocks.loadDiff.mock.calls.at(-1)!;
    expect(degradedCall[8]).toBeUndefined();
    expect(degradedCall[10]).toBeUndefined();
  });

  it("CommitDiffList 默认保持 8 参数签名，非默认算法或上下文时透传并响应式重读", async () => {
    let seq = 1;
    const detail: CommitDetail = {
      generation: 3,
      commit: {
        oid: "b".repeat(40),
        summary: "feat: demo",
        authorName: "Dev",
        authorEmail: "dev@example.com",
        authoredAt: 1_700_000_000,
        parents: ["a".repeat(40)],
        labels: [],
      },
      body: "",
      root: false,
      merge: false,
      selectedParent: "a".repeat(40),
      files: [{ path: "src/a.ts", originalPath: null, status: "modified" }],
    };
    const base = {
      opened: makeOpened(),
      detail,
      parent: "a".repeat(40),
      disabled: false,
      nextId: () => seq++,
      onGeneration: vi.fn(),
      onFailure: vi.fn(),
    };

    const view = render(CommitDiffList, { props: base });
    await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalledTimes(1));
    expect(mocks.commitFileDiff.mock.calls[0]).toHaveLength(8);

    // 切换上下文到 6 行
    setContextLines(6);
    await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalledTimes(2));
    expect(mocks.commitFileDiff.mock.calls[1]?.[8]).toBe(6);

    // 切换 Diff 算法到 patience
    await view.rerender({ ...base, diffAlgorithm: "patience" });
    await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalledTimes(3));
    expect(mocks.commitFileDiff.mock.calls[2]?.[8]).toBe(6);
    expect(mocks.commitFileDiff.mock.calls[2]?.[10]).toBe("patience");
  });

  it("CommitWorktreeDiffModal 透传 diffAlgorithm 与 contextLines，旧版远端缺少 diff_options 时回退默认并灰显上下文", async () => {
    mocks.commitWorktreeFileDiff.mockResolvedValue(sampleDiff());
    mocks.remoteHasCapability.mockReturnValue(true);
    mocks.remoteHasFeature.mockReturnValue(true);
    setContextLines(6);
    let seq = 1;
    const baseProps = {
      opened: makeOpened(),
      commitOid: "b".repeat(40),
      commitSummary: "feat: demo",
      relativePath: "src/app.ts",
      disabled: false,
      diffAlgorithm: "histogram" as const,
      nextId: () => seq++,
      onGeneration: vi.fn(),
      onClose: vi.fn(),
    };

    const view = render(CommitWorktreeDiffModal, { props: baseProps });
    await waitFor(() => expect(mocks.commitWorktreeFileDiff).toHaveBeenCalled());
    const first = mocks.commitWorktreeFileDiff.mock.calls.at(-1)!;
    expect(first[7]).toBe(6);
    expect(first[9]).toBe("histogram");

    // 切换至旧版 SSH 远端（缺少 diff_options）：回退默认参数且灰显上下文选项
    mocks.remoteHasFeature.mockImplementation((_repo: string, feat: string) => feat !== "diff_options");
    mocks.commitWorktreeFileDiff.mockClear();
    const remoteOpened = {
      ...makeOpened(),
      summary: { name: "remote-demo", path: "ssh://host1/srv/repo" },
    };
    await view.rerender({ ...baseProps, opened: remoteOpened });
    await waitFor(() => expect(mocks.commitWorktreeFileDiff).toHaveBeenCalled());
    const degraded = mocks.commitWorktreeFileDiff.mock.calls.at(-1)!;
    expect(degraded[7]).toBeUndefined();
    expect(degraded[9]).toBeUndefined();

    await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
    const dialog = screen.getByRole("dialog", { name: "差异工具" });
    const ctxGroup = within(dialog).getByRole("group", { name: "上下文行数" });
    const ctxBtn = within(ctxGroup).getByRole("button", { name: "6 行" }) as HTMLButtonElement;
    expect(ctxBtn.disabled).toBe(true);
    expect(ctxBtn.getAttribute("title")).toContain("远端组件版本过旧，请升级后使用");
    mocks.remoteHasFeature.mockReturnValue(true);
  });
});

describe("SettingsModal「仓库」分区 Diff 算法与 AutolinkSettings（R2/R5）", () => {
  it("SettingsModal 仓库分区支持切换 Diff 算法与关键词搜索，且不破坏搜索 git 的分区匹配", async () => {
    const onDiffAlgorithm = vi.fn();
    render(SettingsModal, {
      props: {
        theme: "dark",
        git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
        disabled: false,
        repoPath: "/repo",
        diffAlgorithm: "myers",
        onDiffAlgorithm,
        onClose: vi.fn(),
        onTheme: vi.fn(),
        onRedetect: vi.fn(),
        onChooseGit: vi.fn(),
        onClearGit: vi.fn(),
      },
    });

    const nav = await screen.findByRole("navigation", { name: "设置分区" });
    await fireEvent.click(within(nav).getByRole("button", { name: "仓库" }));

    const diffAlgRow = document.querySelector<HTMLElement>("[data-settings-diff-algorithm]")!;
    expect(diffAlgRow.textContent).toContain("Git 默认标准算法");

    const selectTrigger = within(diffAlgRow).getByRole("button", { name: "Diff 算法" });
    await fireEvent.click(selectTrigger);
    await fireEvent.click(screen.getByRole("option", { name: /histogram/ }));
    expect(onDiffAlgorithm).toHaveBeenCalledWith("histogram");

    // 关键词搜索：搜索 histogram 与 自动链接 命中仓库分区
    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "histogram" } });
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-settings-section="repository"]')!.hidden).toBe(false));

    await fireEvent.input(screen.getByLabelText("搜索设置"), { target: { value: "自动链接" } });
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-settings-section="repository"]')!.hidden).toBe(false));
  });

  it("AutolinkSettings 未打开仓库时展示明确提示", () => {
    render(AutolinkSettings, { props: { repoPath: null } });
    expect(screen.getByText("先打开一个仓库后即可为该仓库配置提交说明自动链接")).toBeTruthy();
    expect(document.querySelector("[data-autolink-add]")).toBeNull();
  });

  it("AutolinkSettings 支持推荐预设、实时校验拦截非法协议/正则、实时预览与保存失败保草稿", async () => {
    const onSave = vi.fn();
    render(AutolinkSettings, {
      props: {
        repoPath: "/repo",
        rules: [],
        remoteUrls: ["git@github.com:octocat/hello-world.git"],
        onSave,
      },
    });

    // 推荐预设：点击「添加推荐规则」仅加入草稿，不自动保存
    const presetBtn = document.querySelector<HTMLButtonElement>('[data-autolink-preset-add="github"]')!;
    expect(presetBtn).toBeTruthy();
    await fireEvent.click(presetBtn);
    expect(onSave).not.toHaveBeenCalled();
    expect(presetBtn.hasAttribute("disabled")).toBe(true);
    expect(document.querySelector("[data-autolink-preview-urls]")?.textContent).toContain(
      "https://github.com/octocat/hello-world/issues/123",
    );

    // 新增一条自定义规则：输入 javascript:alert(1) 与 ReDoS 正则，应立即报错且禁止保存
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-autolink-add]")!);
    const pattern2 = screen.getByLabelText("匹配模式 2") as HTMLInputElement;
    const url2 = screen.getByLabelText("目标 URL 模板 2") as HTMLInputElement;
    const saveBtn = document.querySelector<HTMLButtonElement>("[data-autolink-save]")!;

    await fireEvent.input(pattern2, { target: { value: "(a+)+" } });
    await fireEvent.input(url2, { target: { value: "javascript:alert(1)" } });
    expect(document.querySelector("[data-autolink-pattern-error]")?.textContent).toContain("ReDoS");
    expect(document.querySelector("[data-autolink-url-error]")?.textContent).toContain("http://");
    expect(saveBtn.hasAttribute("disabled")).toBe(true);

    // 修正为合法规则并验证实时预览
    await fireEvent.input(pattern2, { target: { value: "PROJ-(\\d+)" } });
    await fireEvent.input(url2, { target: { value: "https://tracker.example.com/browse/PROJ-{1}" } });
    expect(document.querySelector("[data-autolink-pattern-error]")).toBeNull();
    expect(document.querySelector("[data-autolink-url-error]")).toBeNull();
    expect(saveBtn.hasAttribute("disabled")).toBe(false);

    const sampleInput = screen.getByLabelText("示例提交说明");
    await fireEvent.input(sampleInput, { target: { value: "fix: PROJ-42 and #99" } });
    const urlsList = document.querySelector("[data-autolink-preview-urls]")!.textContent ?? "";
    expect(urlsList).toContain("https://tracker.example.com/browse/PROJ-42");
    expect(urlsList).toContain("https://github.com/octocat/hello-world/issues/99");

    // 模拟保存失败：保留草稿与未保存态并就地提示错误
    onSave.mockRejectedValueOnce(new Error("写盘失败"));
    await fireEvent.click(saveBtn);
    await waitFor(() => expect(document.querySelector("[data-autolink-message]")?.textContent).toContain("写盘失败"));
    expect((screen.getByLabelText("匹配模式 2") as HTMLInputElement).value).toBe("PROJ-(\\d+)");
    expect(saveBtn.hasAttribute("disabled")).toBe(false);

    // 保存成功
    onSave.mockResolvedValueOnce(undefined);
    await fireEvent.click(saveBtn);
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1][0]).toHaveLength(2);
    expect(document.querySelector("[data-autolink-message]")?.textContent).toContain("已保存");
  });
});
