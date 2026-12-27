import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConfiguredExternalTool,
  DetectedExternalTool,
  DiffResponse,
  ExternalToolsConfig,
  OpenedRepository,
  StashState,
} from "../src/lib/types";
import { openSubmenu, pickMenuItem, rootMenu } from "./helpers/menu";

const mocks = vi.hoisted(() => ({
  setExternalTools: vi.fn(),
  detectExternalTools: vi.fn(),
  pickFile: vi.fn(),
  stashState: vi.fn(),
  stashDetail: vi.fn(),
  stashFileDiff: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: {
    setExternalTools: mocks.setExternalTools,
    detectExternalTools: mocks.detectExternalTools,
    stashState: mocks.stashState,
    stashDetail: mocks.stashDetail,
    stashFileDiff: mocks.stashFileDiff,
  },
  pickFile: mocks.pickFile,
}));

import {
  configuredTools,
  externalToolDisabledReason,
  externalToolLabel,
  normalizeExternalTools,
  presetDefaultArgs,
  presetDisplayName,
  resolveTool,
  withRepoDefault,
  EXTERNAL_TOOL_REMOTE_REASON,
  type ExternalToolContext,
} from "../src/lib/external-tools";
import { externalToolMenuEntries, externalToolMenuGroup, openTargetsMenuEntries, repoDefaultSubmenu } from "../src/lib/menu-helpers";
import type { ContextMenuItem } from "../src/lib/components/ContextMenu.svelte";
import ContextMenu from "../src/lib/components/ContextMenu.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";
import ExternalToolsSettings from "../src/lib/components/settings/ExternalToolsSettings.svelte";
import StashModal from "../src/lib/components/StashModal.svelte";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";

/** 提示浮层（use:tooltip）经 aria-describedby 关联的说明文字。 */
function tipText(element: Element): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();
}

const REPO = "C:/work/demo";
const empty = () => ({ presetId: null, executable: "", args: [] });

function tool(id: string, kind: ConfiguredExternalTool["kind"], name: string, extra: Partial<ConfiguredExternalTool> = {}): ConfiguredExternalTool {
  return { id, kind, presetId: null, name, executable: `C:/Tools/${id}.exe`, args: [], version: null, ...extra };
}

function config(overrides: Partial<ExternalToolsConfig> = {}): ExternalToolsConfig {
  return {
    editor: empty(),
    terminal: empty(),
    diffTool: empty(),
    mergeTool: empty(),
    tools: [
      tool("vscode", "editor", "Visual Studio Code", { presetId: "vscode" }),
      tool("jetbrains-idea", "editor", "IntelliJ IDEA", { presetId: "jetbrains-idea", version: "2026.3" }),
      tool("wt", "terminal", "Windows Terminal", { presetId: "windows-terminal" }),
      tool("bc", "diffTool", "Beyond Compare", { presetId: "bcompare" }),
      tool("vscode-diff", "diffTool", "Visual Studio Code", { presetId: "vscode-diff" }),
    ],
    defaults: { editor: "vscode", terminal: "wt", diffTool: "bc" },
    repoDefaults: { [REPO]: { editor: "jetbrains-idea" } },
    ...overrides,
  };
}

function labels(entries: ReturnType<typeof externalToolMenuEntries>): string[] {
  return entries.filter((entry): entry is ContextMenuItem => "id" in entry).map((entry) => entry.label);
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  resetCodePrefs();
  Element.prototype.scrollIntoView = vi.fn();
});

describe("external-tools：多工具模型", () => {
  it("旧单槽位配置迁移为 legacy-<类别> 工具并作为全局默认，chip 用友好名", () => {
    const legacy: ExternalToolsConfig = {
      editor: { presetId: "vscode", executable: "C:/VS Code/Code.exe", args: ["{repo}"] },
      terminal: empty(),
      diffTool: { presetId: null, executable: "C:/Tools/WinMergeU.exe", args: ["/u"] },
      mergeTool: empty(),
    };
    const tools = configuredTools(legacy);
    expect(tools.map((item) => [item.id, item.kind, item.name])).toEqual([
      ["legacy-editor", "editor", "Visual Studio Code"],
      ["legacy-diff-tool", "diffTool", "WinMergeU"],
    ]);
    expect(resolveTool(legacy, "editor")?.id).toBe("legacy-editor");
    const normalized = normalizeExternalTools(legacy);
    expect(normalized.editor.executable).toBe("");
    expect(normalized.defaults).toEqual({ editor: "legacy-editor", diffTool: "legacy-diff-tool" });
    expect(presetDisplayName("jetbrains-rustrover-merge")).toBe("RustRover");
    expect(presetDisplayName("iterm2")).toBe("iTerm2");
  });

  it("解析顺序：显式 toolId → 仓库默认 → 全局默认 → 首个；显式 id 不存在时不悄悄换工具", () => {
    const value = config();
    expect(resolveTool(value, "editor", REPO)?.id).toBe("jetbrains-idea");
    expect(resolveTool(value, "editor", "D:/other")?.id).toBe("vscode");
    expect(resolveTool(value, "editor", REPO, "vscode")?.id).toBe("vscode");
    expect(resolveTool(value, "editor", REPO, "missing")).toBeNull();
    // 仓库默认悬空：回落到全局默认；全局默认也悬空：回落到首个。
    expect(resolveTool(config({ repoDefaults: { [REPO]: { editor: "gone" } } }), "editor", REPO)?.id).toBe("vscode");
    expect(resolveTool(config({ defaults: { diffTool: "gone" } }), "diffTool", null)?.id).toBe("bc");
    expect(externalToolLabel("editor", value, REPO)).toBe("在 IntelliJ IDEA 中打开");
    expect(externalToolLabel("terminal", value, REPO, "repo")).toBe("在 Windows Terminal 中打开仓库");
    expect(externalToolLabel("mergeTool", value, REPO)).toBe("用外部合并工具解决");
    expect(externalToolLabel("editor", null, REPO)).toBe("在外部编辑器中打开");
  });

  it("不可用原因：远端优先，其次外部原因，最后未配置；配置未知时不判为未配置", () => {
    const value = config();
    expect(externalToolDisabledReason({ kind: "editor", config: value, remote: true })).toBe(EXTERNAL_TOOL_REMOTE_REASON);
    expect(externalToolDisabledReason({ kind: "mergeTool", config: value })).toBe("未配置外部合并工具");
    expect(externalToolDisabledReason({ kind: "editor", config: value, reason: "文件已删除" })).toBe("文件已删除");
    expect(externalToolDisabledReason({ kind: "mergeTool", config: null })).toBeNull();
  });

  it("仓库默认的设置与清除；预设参数优先取探测结果", () => {
    let value = withRepoDefault(config(), REPO, "terminal", "wt");
    expect(value.repoDefaults?.[REPO]).toEqual({ editor: "jetbrains-idea", terminal: "wt" });
    value = withRepoDefault(value, REPO, "editor", null);
    value = withRepoDefault(value, REPO, "terminal", null);
    expect(value.repoDefaults?.[REPO]).toBeUndefined();
    const detected: DetectedExternalTool[] = [
      { kind: "terminal", presetId: "windows-terminal", name: "Windows Terminal", executable: "C:/wt.exe", defaultArgs: ["-d", "{dir}"] },
    ];
    expect(presetDefaultArgs("windows-terminal", detected)).toEqual(["-d", "{dir}"]);
    expect(presetDefaultArgs("jetbrains-goland")).toEqual(["{repo}", "--line", "{line}", "--column", "{col0}", "{file}"]);
    expect(presetDefaultArgs("windows-terminal")).toBeNull();
  });
});

describe("menu-helpers：带工具名的精简入口与统一「打开方式 ▸」", () => {
  it("2 个工具直接平铺，≥3 个工具才收进「用其他编辑器打开」子菜单，1 个工具绝不生成子菜单", () => {
    const run = vi.fn();
    const onOpenSettings = vi.fn();
    const context: ExternalToolContext = { config: config(), repoKey: REPO, onOpenSettings };
    const two = externalToolMenuEntries(context, { kind: "editor", id: "ed", run });
    expect(labels(two)).toEqual(["在 IntelliJ IDEA 中打开", "在 Visual Studio Code 中打开"]);
    (two[0] as ContextMenuItem).run!();
    expect(run).toHaveBeenLastCalledWith(null);
    (two[1] as ContextMenuItem).run!();
    expect(run).toHaveBeenLastCalledWith("vscode");

    const one = externalToolMenuEntries({ config: config({ tools: [tool("vscode", "editor", "Visual Studio Code")], defaults: { editor: "vscode" }, repoDefaults: {} }), repoKey: REPO, onOpenSettings }, { kind: "editor", id: "ed", run });
    expect(labels(one)).toEqual(["在 Visual Studio Code 中打开"]);

    const threeConfig = config({
      tools: [
        ...config().tools!,
        tool("cursor", "editor", "Cursor", { presetId: "cursor" }),
      ],
    });
    const three = externalToolMenuEntries({ config: threeConfig, repoKey: REPO, onOpenSettings }, { kind: "editor", id: "ed", run });
    expect(labels(three)).toEqual(["在 IntelliJ IDEA 中打开", "用其他编辑器打开"]);
    const submenu = (three[1] as ContextMenuItem).submenu!;
    expect(labels(submenu)).toEqual(["Visual Studio Code", "Cursor", "外部工具设置…"]);
    (submenu[1] as ContextMenuItem).run!();
    expect(run).toHaveBeenLastCalledWith("cursor");
  });

  it("未配置默认不占顶层；显式 showWhenUnconfigured 才置灰并追加设置；openTargetsMenuEntries 严格单层且不重复设置", () => {
    const onOpenSettings = vi.fn();
    const emptyCtx: ExternalToolContext = { config: config({ tools: [], defaults: {}, repoDefaults: {} }), repoKey: REPO, onOpenSettings };
    const silent = externalToolMenuGroup(emptyCtx, [
      { kind: "editor", id: "ed", run: vi.fn() },
      { kind: "terminal", id: "term", run: vi.fn() },
    ]);
    expect(silent).toEqual([]);

    const explicit = externalToolMenuGroup(emptyCtx, [
      { kind: "editor", id: "ed", showWhenUnconfigured: true, run: vi.fn() },
      { kind: "terminal", id: "term", showWhenUnconfigured: true, run: vi.fn() },
    ]);
    const items = explicit.filter((entry): entry is ContextMenuItem => "id" in entry);
    expect(items.map((item) => [item.label, item.disabledReason ?? null])).toEqual([
      ["在外部编辑器中打开", "未配置外部编辑器"],
      ["在外部终端中打开", "未配置外部终端"],
      ["外部工具设置…", null],
    ]);
    items[2].run!();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 单工具目录场景（截图场景）：顶层只留 1 条直达 + 1 层「打开方式 ▸」，绝无重复工具与重复「外部工具设置…」。
    const singleEditorCtx: ExternalToolContext = {
      config: config({ tools: [tool("jetbrains-idea", "editor", "IntelliJ IDEA 2026.2.3")], defaults: { editor: "jetbrains-idea" }, repoDefaults: {} }),
      repoKey: REPO,
      onOpenSettings,
    };
    const dirEntries = openTargetsMenuEntries({
      context: singleEditorCtx,
      target: "dir",
      platform: "MacIntel",
      onOpenEditor: vi.fn(),
      onOpenTerminal: vi.fn(),
      onReveal: vi.fn(),
    });
    expect(labels(dirEntries)).toEqual(["在 IntelliJ IDEA 2026.2.3 中打开", "打开方式"]);
    const openSub = (dirEntries[1] as ContextMenuItem).submenu!;
    expect(labels(openSub)).toEqual(["在访达中显示", "外部工具设置…"]);
    // 严格单层：子菜单内不存在二级 submenu。
    expect(openSub.some((entry) => "submenu" in entry && entry.submenu)).toBe(false);

    // 远端场景：不输出本地外部工具与设置，单条显示项自动拍平（不出单项子菜单）。
    const remoteEntries = openTargetsMenuEntries({
      context: singleEditorCtx,
      target: "repo",
      remote: true,
      onOpenEditor: vi.fn(),
      onOpenTerminal: vi.fn(),
      onReveal: vi.fn(),
      revealLabel: "在远端文件树中显示",
    });
    expect(labels(remoteEntries)).toEqual(["在远端文件树中显示"]);
  });

  it("仓库菜单「设为本仓库默认」只列出有 ≥2 个工具的类别，单工具类别不出现", async () => {
    const onSetRepoDefault = vi.fn();
    const item = repoDefaultSubmenu({ context: { config: config(), repoKey: REPO }, repoKey: REPO, onSetRepoDefault })!;
    render(ContextMenu, { props: { request: { x: 10, y: 10, label: "仓库", entries: [item] }, onClose: vi.fn() } });
    const submenu = await openSubmenu(rootMenu(), "设为本仓库默认");
    const idea = within(submenu).getAllByRole("menuitemcheckbox", { name: /IntelliJ IDEA/ })[0];
    expect(idea.getAttribute("aria-checked")).toBe("true");
    // terminal 只有 1 个工具（wt），不出现在「设为本仓库默认」里；diffTool 有 2 个工具，可选。
    expect(within(submenu).queryByRole("menuitemcheckbox", { name: "Windows Terminal" })).toBeNull();
    await fireEvent.click(within(submenu).getByRole("menuitemcheckbox", { name: "Beyond Compare" }));
    expect(onSetRepoDefault).toHaveBeenCalledWith("diffTool", "bc");
  });
});

describe("DiffView：外部对比与编辑器条目带工具名", () => {
  const diff: DiffResponse = {
    generation: 4,
    path: "src/app.ts",
    staged: false,
    binary: false,
    text: null,
    summary: "",
    additions: 1,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "s",
    hunks: [{ index: 0, header: "@@ -1 +1,2 @@", complete: true, stageable: false, startLine: 0, lineCount: 2 }],
    lines: [
      { kind: "hunk", text: "@@ -1 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "const value = 1;", oldNo: null, newNo: 1, hunkIndex: 0 },
    ],
    offset: 0,
    totalLines: 2,
  } as unknown as DiffResponse;

  it("主项用默认工具，其余工具逐个列出并带 toolId", async () => {
    const onOpenExternalDiff = vi.fn();
    render(DiffView, {
      props: {
        selection: { path: "src/app.ts", side: "unstaged" },
        diff,
        error: null,
        loading: false,
        disabled: false,
        readOnly: true,
        onStageHunk: vi.fn(),
        onLoadMore: vi.fn(),
        onOpenExternalDiff,
        externalTools: { config: config(), repoKey: REPO },
      } as never,
    });
    await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
    await fireEvent.click(await screen.findByRole("option", { name: /用 Beyond Compare 对比/ }));
    expect(onOpenExternalDiff).toHaveBeenLastCalledWith(null);
    await fireEvent.click(screen.getByRole("button", { name: /更多差异工具/ }));
    await fireEvent.click(await screen.findByRole("option", { name: /用 Visual Studio Code 对比/ }));
    expect(onOpenExternalDiff).toHaveBeenLastCalledWith("vscode-diff");
  });
});

describe("StashModal：临时保存文件行用外部对比查看两个版本", () => {
  const STASH = "c".repeat(40);
  const opened = {
    summary: { name: "demo", path: REPO },
    generation: 5,
    snapshot: {
      generation: 5,
      branch: { name: "main", detached: false, unborn: false, headOid: "a".repeat(40), upstream: null, ahead: 0, behind: 0, liveRemoteChecked: true, remoteCheckedAtMs: 1, remoteCheckStale: false },
      files: [],
    },
    draft: "",
    watchDegraded: false,
  } as unknown as OpenedRepository;

  it("已跟踪文件传 <oid>^1 / <oid>，未跟踪文件传空旧版与 <oid>^3，子菜单可选工具", async () => {
    mocks.stashState.mockResolvedValue({
      generation: 5,
      preview: { includeUntracked: false, canSave: false, trackedCount: 0, untrackedCount: 0, ignoredCount: 0, trackedPaths: [], untrackedPaths: [], ignoredPaths: [], summary: "工作区干净" },
      records: [{ oid: STASH, message: "wip", committedAt: 1_700_000_000, parentOid: "a".repeat(40) }],
      snapshot: opened.snapshot,
    } as unknown as StashState);
    mocks.stashDetail.mockResolvedValue({
      generation: 5,
      oid: STASH,
      message: "wip",
      committedAt: 1_700_000_000,
      files: [
        { path: "src/new.ts", originalPath: "src/old.ts", status: "renamed", untracked: false, additions: 1, deletions: 0 },
        { path: "notes.txt", originalPath: null, status: "added", untracked: true, additions: 1, deletions: 0 },
      ],
    });
    mocks.stashFileDiff.mockResolvedValue({ generation: 5, path: "src/new.ts", staged: false, binary: false, text: null, summary: "", additions: 0, deletions: 0, complete: true, truncated: false, snapshot: "s", hunks: [], lines: [], offset: 0, totalLines: 0 });
    const onOpenExternalDiff = vi.fn();
    render(StashModal, {
      props: {
        opened,
        disabled: false,
        nextId: () => 1,
        initialOid: STASH,
        onClose: vi.fn(),
        onGeneration: vi.fn(),
        onSnapshot: vi.fn(),
        onFailure: vi.fn(),
        onNotice: vi.fn(),
        onOpenChanges: vi.fn(),
        onOpenExternalDiff,
        externalTools: { config: config(), repoKey: REPO },
      },
    });
    const files = await waitFor(() => {
      const list = document.querySelector<HTMLElement>(".stash-preview-files");
      expect(list).toBeTruthy();
      return list!;
    });
    const tracked = within(files).getByText("new.ts").closest("button")!;
    await fireEvent.contextMenu(tracked, { clientX: 20, clientY: 20 });
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "用 Beyond Compare 对比" }));
    expect(onOpenExternalDiff).toHaveBeenLastCalledWith({
      kind: "diffTool",
      relativePath: "src/new.ts",
      originalPath: "src/old.ts",
      oldRev: `${STASH}^1`,
      newRev: STASH,
      toolId: null,
    });

    const untracked = within(files).getByText("notes.txt").closest("button")!;
    untracked.focus();
    await fireEvent.keyDown(untracked, { key: "F10", shiftKey: true });
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: /用 Visual Studio Code 对比/ }));
    expect(onOpenExternalDiff).toHaveBeenLastCalledWith({
      kind: "diffTool",
      relativePath: "notes.txt",
      oldRev: null,
      newRev: `${STASH}^3`,
      toolId: "vscode-diff",
    });
  });
});

describe("ExternalToolsSettings：多工具设置页", () => {
  const detected: DetectedExternalTool[] = [
    { kind: "editor", presetId: "jetbrains-idea", name: "IntelliJ IDEA 2026.3", executable: "C:/JB/IDEA-2026.3/bin/idea64.exe", defaultArgs: ["{repo}", "--line", "{line}", "--column", "{col0}", "{file}"], version: "2026.3", buildNumber: "263.1", recommended: true },
    { kind: "editor", presetId: "jetbrains-idea", name: "IntelliJ IDEA 2025.2", executable: "C:/JB/IDEA-2025.2/bin/idea64.exe", defaultArgs: ["{repo}", "--line", "{line}", "--column", "{col0}", "{file}"], version: "2025.2", buildNumber: "252.9", recommended: false },
    { kind: "terminal", presetId: "windows-terminal", name: "Windows Terminal", executable: "C:/wt.exe", defaultArgs: ["-d", "{dir}"] },
  ];

  it("旧单槽位按多工具显示；探测结果显示版本与推荐并一键加入；设为默认、恢复预设参数后保存新结构", async () => {
    const legacy: ExternalToolsConfig = {
      editor: { presetId: "nvim", executable: "C:/nvim/nvim.exe", args: ["{file}"] },
      terminal: { presetId: "windows-terminal", executable: "C:/wt.exe", args: ["-d", "{repo}"] },
      diffTool: empty(),
      mergeTool: empty(),
    };
    mocks.detectExternalTools.mockResolvedValue(detected);
    mocks.setExternalTools.mockImplementation(async (value: ExternalToolsConfig) => value);
    const onSaved = vi.fn();
    render(ExternalToolsSettings, { props: { config: legacy, onSaved, repoKey: REPO } });

    const editor = document.querySelector<HTMLElement>('[data-external-tool-kind="editor"]')!;
    expect(within(editor).getByDisplayValue("C:/nvim/nvim.exe")).toBeTruthy();
    expect(editor.querySelector('[data-external-tool-retired="nvim"]')?.textContent).toContain("该预设已不推荐");
    // 名称与预设名相同时只在名称输入框里出现一次。
    expect(within(editor).getByDisplayValue("Neovim")).toBeTruthy();
    expect(within(editor).queryByText("Neovim")).toBeNull();
    expect(document.querySelector('[data-external-tool-empty="mergeTool"]')).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: /自动探测本机工具/ }));
    await waitFor(() => expect(mocks.detectExternalTools).toHaveBeenCalledTimes(1));
    const found = await waitFor(() => {
      const node = editor.querySelector<HTMLElement>('[data-external-tool-detected="editor"]');
      expect(node).toBeTruthy();
      return node!;
    });
    const rows = [...found.querySelectorAll("li")];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector("[data-detected-recommended]")).toBeTruthy();
    expect(rows[1].querySelector("[data-detected-recommended]")).toBeNull();
    // 终端已在列表里：探测结果显示为已加入。
    const termDetected = document.querySelector<HTMLButtonElement>('[data-apply-detected="terminal:windows-terminal"]')!;
    expect(termDetected.getAttribute("aria-disabled")).toBe("true");
    expect(tipText(termDetected)).toBe("已在列表中");

    await fireEvent.click(within(rows[0]).getByRole("button", { name: "加入" }));
    const idea = await waitFor(() => {
      const node = editor.querySelector<HTMLElement>('[data-external-tool-id="jetbrains-idea"]');
      expect(node).toBeTruthy();
      return node!;
    });
    expect(idea.querySelector("[data-external-tool-version]")?.textContent).toBe("2026.3");
    await fireEvent.click(within(idea).getByRole("button", { name: "设为默认" }));
    expect(idea.querySelector("[data-external-tool-default]")).toBeTruthy();

    // 终端参数恢复为本平台预设（取探测结果）。
    const terminal = document.querySelector<HTMLElement>('[data-external-tool-id="legacy-terminal"]')!;
    await fireEvent.click(within(terminal).getByRole("button", { name: "恢复预设参数" }));
    expect((within(terminal).getByRole("textbox", { name: /启动参数/ }) as HTMLTextAreaElement).value).toBe("-d\n{dir}");

    await fireEvent.click(screen.getByRole("button", { name: "保存外部工具配置" }));
    await waitFor(() => expect(mocks.setExternalTools).toHaveBeenCalledTimes(1));
    const payload = mocks.setExternalTools.mock.calls[0][0] as ExternalToolsConfig;
    expect(payload.editor.executable).toBe("");
    expect(payload.tools?.map((item) => item.id)).toEqual(["legacy-editor", "legacy-terminal", "jetbrains-idea"]);
    expect(payload.tools?.find((item) => item.id === "jetbrains-idea")).toMatchObject({ name: "IntelliJ IDEA 2026.3", version: "2026.3", presetId: "jetbrains-idea" });
    expect(payload.tools?.find((item) => item.id === "legacy-terminal")?.args).toEqual(["-d", "{dir}"]);
    expect(payload.defaults).toMatchObject({ editor: "jetbrains-idea", terminal: "legacy-terminal" });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ defaults: payload.defaults })));
  });

  it("手动添加未填可执行文件不能保存；删除工具同时清掉指向它的默认与仓库默认", async () => {
    mocks.setExternalTools.mockImplementation(async (value: ExternalToolsConfig) => value);
    render(ExternalToolsSettings, { props: { config: config(), repoKey: REPO } });
    const repoRow = document.querySelector<HTMLElement>(`[data-repo-default="${REPO}"]`)!;
    expect(repoRow.textContent).toContain("IntelliJ IDEA 2026.3");
    expect(document.querySelector('[data-external-tool-id="jetbrains-idea"]')?.textContent).toContain("本仓库默认");

    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-external-tool-add="mergeTool"]')!);
    const save = screen.getByRole("button", { name: "保存外部工具配置" }) as HTMLButtonElement;
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(tipText(save)).toBe("有工具还没有填写可执行文件");
    // aria-disabled 只是不可用的样式：点击不应保存。
    await fireEvent.click(save);
    expect(mocks.setExternalTools).not.toHaveBeenCalled();
    const merge = document.querySelector<HTMLElement>('[data-external-tool-kind="mergeTool"] [data-external-tool-id]')!;
    await fireEvent.input(within(merge).getByRole("textbox", { name: "外部合并工具可执行文件路径" }), { target: { value: "C:/Tools/kdiff3.exe" } });
    expect(save.getAttribute("aria-disabled")).toBeNull();

    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-external-tool-remove="jetbrains-idea"]')!);
    expect(document.querySelector(`[data-repo-default="${REPO}"]`)).toBeNull();
    await fireEvent.click(save);
    await waitFor(() => expect(mocks.setExternalTools).toHaveBeenCalledTimes(1));
    const payload = mocks.setExternalTools.mock.calls[0][0] as ExternalToolsConfig;
    expect(payload.tools?.some((item) => item.id === "jetbrains-idea")).toBe(false);
    expect(payload.repoDefaults).toEqual({});
    expect(payload.defaults).toMatchObject({ mergeTool: "mergetool" });
  });
});
