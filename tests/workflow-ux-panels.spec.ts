import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompareFiles,
  DetectedExternalTool,
  DiffResponse,
  ExternalToolsConfig,
  GitActivityEntry,
  GitConfigSnapshot,
  OpenedRepository,
} from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  api: {
    remoteSshSettings: vi.fn(),
    changeRequestInstances: vi.fn(),
    gitConfigList: vi.fn(),
    gitConfigSet: vi.fn(),
    gitConfigUnset: vi.fn(),
    detectExternalTools: vi.fn(),
    setExternalTools: vi.fn(),
    gitActivityLog: vi.fn(),
    clearGitActivityLog: vi.fn(),
    taskReview: vi.fn(),
    loadTaskDiff: vi.fn(),
    taskReviewToken: vi.fn(),
    compareFiles: vi.fn(),
    compareFileDiff: vi.fn(),
    loadDiff: vi.fn(),
    saveReviewMarkdown: vi.fn(),
    prepareReviewFeedback: vi.fn(),
    clioraReviewForget: vi.fn(),
  },
  pickFile: vi.fn(),
  saveMarkdownFile: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  remoteHasCapability: () => true,
  appVersion: () => Promise.resolve("0.3.70"),
  pickFile: mocks.pickFile,
  saveMarkdownFile: mocks.saveMarkdownFile,
}));

import SettingsModal from "../src/lib/components/SettingsModal.svelte";
import ActivityLogPanel, { formatActivityDiagnostic } from "../src/lib/components/ActivityLogPanel.svelte";
import StatusBar from "../src/lib/components/StatusBar.svelte";
import ReviewWorkbench from "../src/lib/components/review/ReviewWorkbench.svelte";
import ReviewSourceCard from "../src/lib/components/review/ReviewSourceCard.svelte";
import ReviewCompletionBar from "../src/lib/components/review/ReviewCompletionBar.svelte";
import { beginClioraReview, clioraReview, resetClioraReview } from "../src/lib/cliora-review.svelte";
import {
  closeLocalReview,
  exportLocalReviewMarkdownFile,
  formatLocalReviewMarkdown,
  isLocalReviewId,
  localReview,
  resetLocalReview,
  selectLocalReviewRepo,
  startLocalCompareReview,
  startLocalWorktreeReview,
} from "../src/lib/local-review.svelte";
import { addComment, commentsIn, resetReviewComments, type CommentScope } from "../src/lib/review-comments.svelte";
import { createReviewActions, worktreeFallbackToken, type ReviewActionsHost } from "../src/lib/review-actions.svelte";
import { reviewCompletion } from "../src/lib/review-completion";
import { isReviewedIn, localReviewScope, markReviewedIn, resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetReviewWorkbench } from "../src/lib/review-workbench.svelte";

const REPO_A = "C:/work/repo-a";
const REPO_B = "C:/work/repo-b";
const REMOTE_REPO = "ssh://host-1/srv/repo";
const BASE_OID = "1".repeat(40);
const HEAD_OID = "2".repeat(40);

function makeConfigSnapshot(overrides: Partial<GitConfigSnapshot> = {}): GitConfigSnapshot {
  return {
    hasRepo: true,
    generation: 5,
    entries: [
      { key: "user.name", localValue: null, globalValue: "Alice Global", effectiveValue: "Alice Global", source: "global" },
      { key: "user.email", localValue: "alice@repo.dev", globalValue: "alice@global.dev", effectiveValue: "alice@repo.dev", source: "local" },
      { key: "commit.gpgsign", localValue: null, globalValue: null, effectiveValue: null, source: "unset" },
      { key: "gpg.format", localValue: null, globalValue: "ssh", effectiveValue: "ssh", source: "global" },
      { key: "user.signingkey", localValue: null, globalValue: null, effectiveValue: null, source: "unset" },
      { key: "commit.template", localValue: null, globalValue: null, effectiveValue: null, source: "unset" },
      { key: "core.autocrlf", localValue: null, globalValue: "true", effectiveValue: "true", source: "global" },
      { key: "pull.rebase", localValue: null, globalValue: "false", effectiveValue: "false", source: "global" },
    ],
    ...overrides,
  };
}

function makeOpened(path = REPO_A, headOid: string | null = HEAD_OID): OpenedRepository {
  return {
    summary: { name: "repo-a", path },
    generation: 5,
    draft: "",
    watchDegraded: false,
    snapshot: {
      generation: 5,
      branch: {
        name: "main",
        detached: false,
        unborn: headOid === null,
        headOid,
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        liveRemoteChecked: false,
        remoteCheckedAtMs: null,
        remoteCheckStale: false,
      },
      files: [
        {
          path: "src/app.ts",
          originalPath: null,
          staged: "none",
          unstaged: "modified",
          untracked: false,
          unmerged: false,
          unstagedLines: { additions: 3, deletions: 1 },
        },
      ],
    },
  };
}

function makeDiff(path: string): DiffResponse {
  return {
    generation: 5,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "1 行新增。",
    additions: 1,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: `snap-${path}`,
    hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: false, startLine: 0, lineCount: 2 }],
    lines: [
      { kind: "context", text: " const a = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
      { kind: "add", text: "+const b = 2;", oldNo: null, newNo: 2, hunkIndex: 0 },
    ],
    offset: 0,
    totalLines: 2,
  };
}

beforeEach(() => {
  localStorage.clear();
  resetClioraReview();
  resetLocalReview();
  resetReviewProgress();
  resetReviewComments();
  resetReviewWorkbench();
  for (const fn of Object.values(mocks.api)) fn.mockReset();
  mocks.pickFile.mockReset();
  mocks.saveMarkdownFile.mockReset();
  mocks.api.remoteSshSettings.mockResolvedValue({ enabled: false, targets: [] });
  mocks.api.changeRequestInstances.mockResolvedValue([]);
  mocks.api.gitConfigList.mockResolvedValue(makeConfigSnapshot());
  mocks.api.gitActivityLog.mockResolvedValue([]);
  mocks.api.clearGitActivityLog.mockResolvedValue(undefined);
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

/** Git 配置行（GitConfigSettings 渲染）。 */
function configRow(key: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-git-config-key="${key}"]`);
  if (!found) throw new Error(`没有配置行 ${key}`);
  return found;
}

function configInput(key: string): HTMLInputElement {
  return document.getElementById(`git-config-${key}`) as HTMLInputElement;
}

const SETTINGS_BASE_PROPS = {
  theme: "dark" as const,
  git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
  disabled: false,
  onClose: vi.fn(),
  onTheme: vi.fn(),
  onRedetect: vi.fn(),
  onChooseGit: vi.fn(),
  onClearGit: vi.fn(),
};

describe("R8 SettingsModal Git 配置可视化管理", () => {
  it("有仓库时默认编辑当前仓库作用域：显示值来源，经设置页保存写入 --local 并回报 generation，清除本地值后回退继承全局", async () => {
    const onRepoGeneration = vi.fn();
    mocks.api.gitConfigSet.mockResolvedValue(
      makeConfigSnapshot({
        generation: 6,
        entries: makeConfigSnapshot().entries.map((entry) =>
          entry.key === "user.name"
            ? { ...entry, localValue: "Alice Repo", effectiveValue: "Alice Repo", source: "local" }
            : entry,
        ),
      }),
    );
    mocks.api.gitConfigUnset.mockResolvedValue(
      makeConfigSnapshot({
        generation: 7,
        entries: makeConfigSnapshot().entries.map((entry) =>
          entry.key === "user.name"
            ? { ...entry, localValue: "Alice Repo", effectiveValue: "Alice Repo", source: "local" }
            : entry.key === "user.email"
              ? { ...entry, localValue: null, effectiveValue: "alice@global.dev", source: "global" }
              : entry,
        ),
      }),
    );

    render(SettingsModal, {
      props: { ...SETTINGS_BASE_PROPS, section: "gitConfig", repoPath: REPO_A, repoGeneration: 5, onRepoGeneration },
    });

    await waitFor(() => expect(mocks.api.gitConfigList).toHaveBeenCalledWith(REPO_A, 5, expect.any(Number)));
    await waitFor(() => expect(document.querySelector('[data-git-config-key="user.email"]')).toBeTruthy());
    // 有 repoPath：当前仓库作用域可用且默认选中。
    const localBtn = document.querySelector<HTMLButtonElement>('[data-git-config-scope="local"]')!;
    expect(localBtn.disabled).toBe(false);
    expect(localBtn.getAttribute("aria-pressed")).toBe("true");

    expect(configRow("user.email").querySelector("[data-git-config-source]")?.textContent).toBe("此值来自：本仓库");
    expect(configRow("user.email").textContent).toContain("alice@repo.dev");
    expect(configRow("user.email").textContent).toContain("alice@global.dev");
    expect(configRow("user.name").querySelector("[data-git-config-source]")?.textContent).toBe("此值来自：全局");

    // 在当前仓库覆写 user.name：草稿在设置页导航上标出未保存，保存全部修改后写入 --local。
    await fireEvent.input(configInput("user.name"), { target: { value: "Alice Repo" } });
    await waitFor(() => expect(document.querySelector("[data-settings-nav-dirty]"), "设置页导航标出未保存修改").toBeTruthy());
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-git-config-save-all]")!);
    await waitFor(() => expect(mocks.api.gitConfigSet).toHaveBeenCalledTimes(1));
    expect(mocks.api.gitConfigSet.mock.calls[0].slice(0, 5)).toEqual([REPO_A, "local", "user.name", "Alice Repo", 5]);
    await waitFor(() => expect(onRepoGeneration).toHaveBeenCalledWith(6));
    await waitFor(() => expect(configRow("user.name").querySelector("[data-git-config-source]")?.textContent).toBe("此值来自：本仓库"));
    await waitFor(() => expect(document.querySelector("[data-settings-nav-dirty]")).toBeNull());

    // 清除 user.email 的本地值（--unset），保存后回退继承全局。
    await fireEvent.click(configRow("user.email").querySelector<HTMLButtonElement>("[data-git-config-unset]")!);
    expect(configRow("user.email").querySelector('[data-git-config-pending="unset"]')).toBeTruthy();
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-git-config-save-all]")!);
    await waitFor(() =>
      expect(mocks.api.gitConfigUnset).toHaveBeenCalledWith(REPO_A, "local", "user.email", 6, expect.any(Number)),
    );
    await waitFor(() => expect(onRepoGeneration).toHaveBeenCalledWith(7));
    await waitFor(() => expect(configRow("user.email").querySelector("[data-git-config-source]")?.textContent).toBe("此值来自：全局"));
    expect(configRow("user.email").textContent).toContain("alice@global.dev");
  });

  it("未打开仓库时禁用 --local 作用域并仅读写 --global；保存失败保留用户输入并就地提示", async () => {
    mocks.api.gitConfigList.mockResolvedValue(
      makeConfigSnapshot({
        hasRepo: false,
        generation: null,
        entries: makeConfigSnapshot().entries.map((entry) => ({
          ...entry,
          localValue: null,
          effectiveValue: entry.globalValue,
          source: entry.globalValue ? "global" : "unset",
        })),
      }),
    );
    mocks.api.gitConfigSet.mockRejectedValue({ code: "config_write_failed", message: "配置文件只读，无法写入。" });

    render(SettingsModal, { props: { ...SETTINGS_BASE_PROPS, section: "gitConfig", repoPath: null } });

    await waitFor(() => expect(mocks.api.gitConfigList).toHaveBeenCalledWith(null, null, expect.any(Number)));
    await waitFor(() => expect(document.querySelector('[data-git-config-key="user.name"]')).toBeTruthy());
    const localBtn = document.querySelector<HTMLButtonElement>('[data-git-config-scope="local"]')!;
    const globalBtn = document.querySelector<HTMLButtonElement>('[data-git-config-scope="global"]')!;
    expect(localBtn.disabled).toBe(true);
    expect(localBtn.title).toContain("先打开一个仓库");
    expect(globalBtn.getAttribute("aria-pressed")).toBe("true");

    const input = configInput("user.name");
    await fireEvent.input(input, { target: { value: "Bob Global" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-git-config-save-all]")!);

    await waitFor(() => expect(mocks.api.gitConfigSet).toHaveBeenCalledTimes(1));
    expect(mocks.api.gitConfigSet.mock.calls[0].slice(0, 4)).toEqual([null, "global", "user.name", "Bob Global"]);
    const alert = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-git-config-message="error"]');
      expect(node?.textContent).toContain("1 项未保存");
      return node!;
    });
    expect(alert.getAttribute("role")).toBe("alert");
    expect(configRow("user.name").querySelector("[data-git-config-error]")?.textContent).toContain("配置文件只读");
    // 失败时用户输入保留，仍是未保存修改。
    expect(configInput("user.name").value).toBe("Bob Global");
    expect(configRow("user.name").querySelector("[data-git-config-dirty]")).toBeTruthy();
  });

  it("SSH 远端仓库读写远端作用域且不提供本机路径选择；下拉遇到非预设合法值（pull.rebase=interactive）时保留当前值", async () => {
    mocks.api.gitConfigList.mockResolvedValue(
      makeConfigSnapshot({
        entries: makeConfigSnapshot().entries.map((entry) =>
          entry.key === "pull.rebase"
            ? { ...entry, localValue: "interactive", effectiveValue: "interactive", source: "local" }
            : entry,
        ),
      }),
    );
    render(SettingsModal, {
      props: { ...SETTINGS_BASE_PROPS, section: "gitConfig", repoPath: REMOTE_REPO, repoGeneration: 5 },
    });
    await waitFor(() => expect(mocks.api.gitConfigList).toHaveBeenCalledWith(REMOTE_REPO, 5, expect.any(Number)));
    const row = await waitFor(() => configRow("pull.rebase"));

    // 远端仓库：仍可编辑仓库作用域，但说明修改作用于远端；本机文件选择器不出现。
    expect(document.querySelector('[data-git-config-scope="local"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-git-config-panel]")?.textContent).toContain("当前为 SSH 远端仓库");
    expect(within(configRow("commit.template")).queryByRole("button", { name: "选择文件" })).toBeNull();

    // 非预设值保留为当前选项，而不是显示空白。
    const trigger = within(row).getByRole("button", { name: "拉取整合策略（pull.rebase）" });
    await waitFor(() => expect(trigger.dataset.value).toBe("interactive"));
    expect(trigger.textContent).toContain("interactive");
  });
});

describe("R9 SettingsModal 外部工具配置", () => {
  it("本地仓库：自动探测并一键加入预设、手动选择可执行文件并插入占位符，经设置页保存为纯参数数组并回报外壳", async () => {
    const detected: DetectedExternalTool[] = [
      {
        kind: "editor",
        presetId: "vscode",
        name: "Visual Studio Code",
        executable: "C:/Programs/Code.exe",
        defaultArgs: ["{repo}", "--goto", "{file}:{line}:{col}"],
      },
    ];
    mocks.api.detectExternalTools.mockResolvedValue(detected);
    mocks.api.setExternalTools.mockImplementation(async (cfg: ExternalToolsConfig) => cfg);
    mocks.pickFile.mockResolvedValue("C:/Tools/WinMergeU.exe");
    const onExternalTools = vi.fn();

    render(SettingsModal, {
      props: { ...SETTINGS_BASE_PROPS, section: "externalTools", repoPath: REPO_A, onExternalTools },
    });

    // 本地仓库不显示「仅支持本地仓库」的降级提示。
    expect(document.querySelector("[data-external-tools-remote-note]")).toBeNull();

    // 自动探测并一键加入探测到的编辑器预设。
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-external-tools-detect]")!);
    await waitFor(() => expect(mocks.api.detectExternalTools).toHaveBeenCalledTimes(1));
    const presetBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-apply-detected="editor:vscode"]');
      expect(btn).toBeTruthy();
      return btn!;
    });
    await fireEvent.click(presetBtn);

    // 手动添加外部对比工具：选择可执行文件并点击占位符芯片。
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-external-tool-add="diffTool"]')!);
    const diffCard = document.querySelector<HTMLElement>('[data-external-tool-kind="diffTool"]')!;
    await fireEvent.click(within(diffCard).getByRole("button", { name: "选择…" }));
    await waitFor(() => expect(mocks.pickFile).toHaveBeenCalled());
    await waitFor(() =>
      expect((within(diffCard).getByRole("textbox", { name: "外部对比工具可执行文件路径" }) as HTMLInputElement).value).toBe(
        "C:/Tools/WinMergeU.exe",
      ),
    );
    await fireEvent.click(within(diffCard).getByRole("button", { name: "{local}" }));
    await fireEvent.click(within(diffCard).getByRole("button", { name: "{remote}" }));
    await waitFor(() => expect(document.querySelector("[data-settings-nav-dirty]"), "设置页导航标出未保存修改").toBeTruthy());

    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-external-tools-save]")!);
    await waitFor(() => expect(mocks.api.setExternalTools).toHaveBeenCalledTimes(1));
    const savedPayload = mocks.api.setExternalTools.mock.calls[0][0] as ExternalToolsConfig;
    const editor = savedPayload.tools?.find((tool) => tool.kind === "editor");
    expect(editor).toMatchObject({
      presetId: "vscode",
      executable: "C:/Programs/Code.exe",
      args: ["{repo}", "--goto", "{file}:{line}:{col}"],
    });
    const diff = savedPayload.tools?.find((tool) => tool.kind === "diffTool");
    expect(diff).toMatchObject({ executable: "C:/Tools/WinMergeU.exe", args: ["{local}", "{remote}"] });
    expect(savedPayload.defaults).toMatchObject({ editor: editor!.id, diffTool: diff!.id });
    // 保存结果经 SettingsModal 回报外壳，未保存标记随之清除。
    await waitFor(() => expect(onExternalTools).toHaveBeenCalledWith(expect.objectContaining({ tools: savedPayload.tools })));
    await waitFor(() => expect(document.querySelector("[data-settings-nav-dirty]")).toBeNull());
  });

  it("SSH 远端仓库与未打开仓库：远端显示仅本地可用的降级提示，配置仍可编辑并保存（作用于本机全局配置）", async () => {
    mocks.api.setExternalTools.mockImplementation(async (cfg: ExternalToolsConfig) => cfg);
    const onExternalTools = vi.fn();
    const remote = render(SettingsModal, {
      props: { ...SETTINGS_BASE_PROPS, section: "externalTools", repoPath: REMOTE_REPO, onExternalTools },
    });
    expect(document.querySelector("[data-external-tools-remote-note]")?.textContent).toContain("仅支持本地仓库");

    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-external-tool-add="terminal"]')!);
    const terminalCard = document.querySelector<HTMLElement>('[data-external-tool-kind="terminal"]')!;
    await fireEvent.input(within(terminalCard).getByRole("textbox", { name: "外部终端可执行文件路径" }), {
      target: { value: "C:/Tools/wt.exe" },
    });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-external-tools-save]")!);
    await waitFor(() => expect(mocks.api.setExternalTools).toHaveBeenCalledTimes(1));
    const payload = mocks.api.setExternalTools.mock.calls[0][0] as ExternalToolsConfig;
    expect(payload.tools?.find((tool) => tool.kind === "terminal")?.executable).toBe("C:/Tools/wt.exe");
    await waitFor(() => expect(onExternalTools).toHaveBeenCalledTimes(1));
    remote.unmount();

    // 未打开仓库：没有远端降级提示。
    render(SettingsModal, { props: { ...SETTINGS_BASE_PROPS, section: "externalTools", repoPath: null } });
    expect(document.querySelector('[data-external-tool-kind="editor"]')).toBeTruthy();
    expect(document.querySelector("[data-external-tools-remote-note]")).toBeNull();
  });
});

describe("R11 本地独立审阅工作台与 Cliora 隔离", () => {
  it("本地审阅会话按仓库隔离，支持工作区与范围审阅并导出结构化 Markdown", async () => {
    const worktreeSession = startLocalWorktreeReview(REPO_A);
    expect(isLocalReviewId(worktreeSession.reviewId)).toBe(true);
    expect(localReview.session?.reviewId).toBe(worktreeSession.reviewId);

    // 切换仓库时不会串出 Repo A 的会话。
    selectLocalReviewRepo(REPO_B);
    expect(localReview.session).toBeNull();
    const compareSession = startLocalCompareReview({
      repoPath: REPO_B,
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      baseLabel: "main",
      headLabel: "feature/x",
    });
    expect(localReview.session?.label).toBe("main..feature/x");

    const scope: CommentScope = {
      reviewId: compareSession.reviewId,
      sessionId: compareSession.reviewId,
      worktree: REPO_B,
      baselineOid: BASE_OID,
      headOid: HEAD_OID,
      rangeVersion: `compare:${BASE_OID}..${HEAD_OID}`,
      generation: 5,
    };
    addComment(
      scope,
      { path: "src/app.ts", hunkIndex: 0, kind: "add", oldNo: null, newNo: 2, quote: "+const b = 2;" },
      "建议把常量命名更具体一些。",
    );

    const markdown = formatLocalReviewMarkdown({
      session: compareSession,
      repoName: "repo-b",
      files: [
        { path: "src/app.ts", status: "modified", additions: 1, deletions: 0, reviewed: true },
        { path: "README.md", status: "modified", additions: 2, deletions: 1, reviewed: false },
      ],
      comments: commentsIn(scope),
      exportedAt: new Date("2026-12-06T12:00:00.000Z"),
    });
    expect(markdown).toContain("# 本地代码审阅：main..feature/x");
    expect(markdown).toContain("- [x] `src/app.ts` (modified, +1 / -0)");
    expect(markdown).toContain("- [ ] `README.md` (modified, +2 / -1)");
    expect(markdown).toContain("### `src/app.ts`");
    expect(markdown).toContain("新增第 2 行");
    expect(markdown).toContain("建议把常量命名更具体一些。");

    mocks.saveMarkdownFile.mockResolvedValue("C:/export/review.md");
    mocks.api.saveReviewMarkdown.mockResolvedValue({ path: "C:/export/review.md", byteLen: markdown.length });
    const exported = await exportLocalReviewMarkdownFile({
      session: compareSession,
      repoName: "repo-b",
      files: [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 0, reviewed: true }],
      comments: commentsIn(scope),
    });
    expect(exported.saved).toBe(true);
    expect(mocks.api.saveReviewMarkdown).toHaveBeenCalledWith("C:/export/review.md", expect.stringContaining("# 本地代码审阅：main..feature/x"));

    // 同一仓库直接从 worktree 切到 compare 不会在 localReview.sessions 残留孤立旧会话。
    selectLocalReviewRepo(REPO_A);
    const sessionsBefore = localReview.sessions.length;
    const replaced = startLocalCompareReview({
      repoPath: REPO_A,
      baseOid: BASE_OID,
      headOid: HEAD_OID,
    });
    expect(localReview.sessions.some((item) => item.reviewId === worktreeSession.reviewId)).toBe(false);
    expect(localReview.sessions.some((item) => item.reviewId === replaced.reviewId)).toBe(true);
    expect(localReview.sessions).toHaveLength(sessionsBefore);

    closeLocalReview(compareSession.reviewId);
    closeLocalReview(replaced.reviewId);
    expect(localReview.session).toBeNull();
  });

  it("ReviewWorkbench 支持本地 compare 范围加载与「仅看未审阅」筛选，且不触发 Cliora 接口", async () => {
    const compareSession = startLocalCompareReview({
      repoPath: REPO_A,
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      baseLabel: "main",
      headLabel: "feat",
    });
    const compared: CompareFiles = {
      generation: 5,
      base: BASE_OID,
      head: HEAD_OID,
      files: [
        { path: "src/a.ts", originalPath: null, status: "modified", additions: 2, deletions: 1 },
        { path: "src/b.ts", originalPath: null, status: "added", additions: 5, deletions: 0 },
      ],
    };
    mocks.api.compareFiles.mockResolvedValue(compared);
    mocks.api.compareFileDiff.mockImplementation(async (_p: string, _b: string, _h: string, path: string) => makeDiff(path));
    const onSnapshot = vi.fn();

    render(ReviewWorkbench, {
      props: {
        opened: makeOpened(REPO_A),
        request: null,
        localSession: compareSession,
        workbenchId: compareSession.reviewId,
        reviewed: new Set(["src/a.ts"]),
        nextId: () => 1,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
        onSnapshot,
        onToggleReview: vi.fn(),
      },
    });

    await waitFor(() => expect(mocks.api.compareFiles).toHaveBeenCalledWith(REPO_A, BASE_OID, HEAD_OID, 5, expect.any(Number)));
    expect(mocks.api.taskReview).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(onSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          worktree: REPO_A,
          baselineOid: BASE_OID,
          headOid: HEAD_OID,
          rangeVersion: `compare:${BASE_OID}..${HEAD_OID}`,
        }),
      ),
    );

    // 两个文件都出现在目录里，且本地审阅头部与目录不残留 Cliora / 任务范围 / 任务净差异 / 任务文件措辞。
    const list = await screen.findByRole("listbox", { name: "文件" });
    expect(list.querySelectorAll(".review-outline-row")).toHaveLength(2);
    expect(screen.getByLabelText("搜索文件")).toBeTruthy();
    const head = document.querySelector(".review-head")!;
    expect(head.getAttribute("aria-label")).toBe("本地审阅范围");
    expect(head.textContent).not.toContain("任务净差异");
    expect(head.querySelector(".review-progress")?.getAttribute("title")).not.toContain("Cliora");
    expect(head.querySelector(".review-progress")?.getAttribute("aria-label")).toBe("已看 1 个，共 2 个文件");

    // 点击「仅看未审阅」后隐藏已审阅的 src/a.ts，仅留 src/b.ts。
    const filterBtn = document.querySelector<HTMLButtonElement>("[data-filter-unreviewed]")!;
    await fireEvent.click(filterBtn);
    await waitFor(() => expect(list.querySelectorAll(".review-outline-row")).toHaveLength(1));
    expect(list.querySelector('.review-outline-row[data-path="src/b.ts"]')).toBeTruthy();
  });

  it("ReviewWorkbench 支持本地 worktree 模式（含 unborn 回退）与批注抽屉 Markdown 导出按钮", async () => {
    const worktreeSession = startLocalWorktreeReview(REPO_A);
    mocks.api.loadDiff.mockImplementation(async (_p: string, rel: string) => makeDiff(rel));
    const onCopyMarkdown = vi.fn();
    const onExportMarkdown = vi.fn();

    render(ReviewWorkbench, {
      props: {
        opened: makeOpened(REPO_A, null),
        request: null,
        localSession: worktreeSession,
        workbenchId: worktreeSession.reviewId,
        reviewed: new Set<string>(),
        nextId: () => 1,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
        onAddComment: vi.fn(),
        onCopyMarkdown,
        onExportMarkdown,
      },
    });

    const list = await screen.findByRole("listbox", { name: "文件" });
    expect(list.querySelector('.review-outline-row[data-path="src/app.ts"]')).toBeTruthy();

    // 打开批注抽屉并验证本地审阅模式的复制/导出 Markdown 入口。
    await fireEvent.click(screen.getByRole("button", { name: "查看意见列表" }));
    const drawer = await screen.findByLabelText("意见列表");
    await fireEvent.click(within(drawer).getByRole("button", { name: "复制 Markdown" }));
    await fireEvent.click(within(drawer).getByRole("button", { name: "导出 Markdown…" }));
    expect(onCopyMarkdown).toHaveBeenCalledTimes(1);
    expect(onExportMarkdown).toHaveBeenCalledTimes(1);
  });

  it("SSH 远端仓库本地 worktree 审阅走 worktreeFallback + loadDiff（不调 taskReview），且部分暂存文件重验覆盖两侧快照", async () => {
    const remoteSession = startLocalWorktreeReview(REMOTE_REPO);
    const remoteOpened = makeOpened(REMOTE_REPO, HEAD_OID);
    remoteOpened.snapshot.files = [
      {
        path: "src/partial.ts",
        originalPath: null,
        staged: "modified",
        unstaged: "modified",
        untracked: false,
        unmerged: false,
        stagedLines: { additions: 1, deletions: 0 },
        unstagedLines: { additions: 2, deletions: 0 },
      },
    ];
    mocks.api.loadDiff.mockImplementation(async (_p: string, rel: string, staged: boolean) => ({
      ...makeDiff(rel),
      staged,
      snapshot: staged ? "staged-v1" : "unstaged-v1",
    }));
    const onSnapshot = vi.fn();

    render(ReviewWorkbench, {
      props: {
        opened: remoteOpened,
        request: null,
        localSession: remoteSession,
        workbenchId: remoteSession.reviewId,
        reviewed: new Set<string>(),
        nextId: () => 1,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
        onSnapshot,
      },
    });

    const list = await screen.findByRole("listbox", { name: "文件" });
    expect(list.querySelector('.review-outline-row[data-path="src/partial.ts"]')).toBeTruthy();
    expect(mocks.api.taskReview).not.toHaveBeenCalled();
    expect(mocks.api.loadTaskDiff).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(onSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          worktree: REMOTE_REPO,
          baselineOid: HEAD_OID,
          headOid: HEAD_OID,
          rangeVersion: expect.stringMatching(/^worktree:/),
        }),
      ),
    );

    // 验证部分暂存文件的 worktreeFallbackToken 与 reverifyTaskReviewed：两侧未变时保留，任一侧变化即撤销。
    const initialToken = await worktreeFallbackToken(REMOTE_REPO, remoteOpened.snapshot.files[0], 5, () => 1);
    expect(initialToken).toBe("staged:staged-v1|unstaged:unstaged-v1");
    const target = { worktree: REMOTE_REPO, scope: localReviewScope(remoteSession.reviewId) };
    markReviewedIn(target, "src/partial.ts", initialToken!);

    const setTaskReviewNote = vi.fn();
    const setTaskReviewInvalidations = vi.fn();
    const worktreeScope = onSnapshot.mock.calls.at(-1)![0];
    const actions = createReviewActions({
      opened: () => remoteOpened,
      taskScope: () => worktreeScope,
      taskTarget: () => target,
      commentScope: () => null,
      commentScopeOutdated: () => false,
      nextId: () => 2,
      notice: vi.fn(),
      showError: vi.fn(),
      setTaskReviewNote,
      setTaskReviewInvalidations,
      confirmEditorLeave: vi.fn(async () => true),
      refresh: vi.fn(async () => true),
      switchBlocked: () => false,
      openRecent: vi.fn(async () => undefined),
      openTaskReview: vi.fn(),
      closeTask: vi.fn(),
      closeReviewManager: vi.fn(),
      clearSourcesNotice: vi.fn(),
    });

    await actions.reverifyTaskReviewed();
    expect(mocks.api.taskReviewToken).not.toHaveBeenCalled();
    expect(isReviewedIn(target, "src/partial.ts")).toBe(true);

    // 模拟未暂存侧快照变化：已审阅标记应被自动撤销。
    mocks.api.loadDiff.mockImplementation(async (_p: string, rel: string, staged: boolean) => ({
      ...makeDiff(rel),
      staged,
      snapshot: staged ? "staged-v1" : "unstaged-v2",
    }));
    await actions.reverifyTaskReviewed();
    expect(isReviewedIn(target, "src/partial.ts")).toBe(false);
    expect(setTaskReviewInvalidations).toHaveBeenCalledWith([
      expect.objectContaining({ path: "src/partial.ts", kind: "changed" }),
    ]);
  });

  it("不可变 compare 范围在工作区代次推进（commentScopeOutdated=true）后仍允许添加批注；定位已审阅文件的批注自动取消「仅看未审阅」", async () => {
    const compareSession = startLocalCompareReview({
      repoPath: REPO_A,
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      baseLabel: "main",
      headLabel: "feat",
    });
    const compareScope: CommentScope = {
      reviewId: compareSession.reviewId,
      sessionId: compareSession.reviewId,
      worktree: REPO_A,
      baselineOid: BASE_OID,
      headOid: HEAD_OID,
      rangeVersion: `compare:${BASE_OID}..${HEAD_OID}`,
      generation: 5,
    };
    const actions = createReviewActions({
      opened: () => makeOpened(REPO_A),
      taskScope: () => null,
      taskTarget: () => null,
      commentScope: () => compareScope,
      commentScopeOutdated: () => true,
      nextId: () => 1,
      notice: vi.fn(),
      showError: vi.fn(),
      setTaskReviewNote: vi.fn(),
      confirmEditorLeave: vi.fn(async () => true),
      refresh: vi.fn(async () => true),
      switchBlocked: () => false,
      openRecent: vi.fn(async () => undefined),
      openTaskReview: vi.fn(),
      closeTask: vi.fn(),
      closeReviewManager: vi.fn(),
      clearSourcesNotice: vi.fn(),
    });

    // compare: 范围即使 commentScopeOutdated() 为 true 也能正常添加行内批注。
    actions.addComment(
      { path: "src/a.ts", hunkIndex: 0, kind: "add", oldNo: null, newNo: 2, quote: "+const b = 2;" },
      "compare 范围批注不受工作区代次影响。",
    );
    expect(commentsIn(compareScope)).toHaveLength(1);

    // 启用「仅看未审阅」后，在意见抽屉点「定位」已审阅文件 src/a.ts，应自动取消筛选并展示该文件。
    mocks.api.compareFiles.mockResolvedValue({
      generation: 5,
      base: BASE_OID,
      head: HEAD_OID,
      files: [
        { path: "src/a.ts", originalPath: null, status: "modified", additions: 1, deletions: 0 },
        { path: "src/b.ts", originalPath: null, status: "added", additions: 1, deletions: 0 },
      ],
    });
    mocks.api.compareFileDiff.mockImplementation(async (_p: string, _b: string, _h: string, path: string) => makeDiff(path));
    render(ReviewWorkbench, {
      props: {
        opened: makeOpened(REPO_A),
        request: null,
        localSession: compareSession,
        workbenchId: compareSession.reviewId,
        reviewed: new Set(["src/a.ts"]),
        comments: commentsIn(compareScope),
        nextId: () => 1,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
        onAddComment: vi.fn(),
      },
    });
    const list = await screen.findByRole("listbox", { name: "文件" });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-filter-unreviewed]")!);
    await waitFor(() => expect(list.querySelectorAll(".review-outline-row")).toHaveLength(1));

    await fireEvent.click(screen.getByRole("button", { name: "查看意见列表" }));
    const drawer = await screen.findByLabelText("意见列表");
    await fireEvent.click(within(drawer).getByRole("button", { name: "定位" }));
    await waitFor(() => expect(list.querySelectorAll(".review-outline-row")).toHaveLength(2));
    expect(document.querySelector<HTMLButtonElement>("[data-filter-unreviewed]")?.getAttribute("aria-pressed")).toBe("false");
  });

  it("ReviewSourceCard 在 SSH 远端 Cliora 来源（remote）与本地独立审阅（standalone）共存时支持菜单内切回远程 Cliora 来源", async () => {
    const onChoose = vi.fn();
    render(ReviewSourceCard, {
      props: {
        entries: [],
        remote: { host: "dev@box", path: "/srv/repo", reviewId: "remote-cliora-1" },
        standalone: {
          reviewId: "local:worktree-1",
          kind: "worktree",
          label: "工作区改动",
          repoName: "repo",
          active: true,
        },
        onChoose,
        onClose: vi.fn(),
        onCloseStandalone: vi.fn(),
      },
    });

    const trigger = screen.getByRole("button", { name: "选择审查来源" });
    expect(trigger.textContent).toContain("共 2 个");
    await fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "审查来源" });
    expect(dialog.textContent).toContain("本地审阅");
    expect(dialog.textContent).toContain("Cliora 远程审查来源");
    const remoteItem = dialog.querySelector<HTMLElement>('[data-remote-review-source="remote-cliora-1"]')!;
    expect(remoteItem).toBeTruthy();
    await fireEvent.click(remoteItem.querySelector<HTMLButtonElement>(".review-source-switch")!);
    expect(onChoose).toHaveBeenCalledWith("remote-cliora-1");
  });

  it("ReviewSourceCard 与 ReviewActions 严格隔离本地审阅与 Cliora 来源（关闭本地审阅不碰 Cliora，prepareFeedback 拒绝 local:）", async () => {
    beginClioraReview({
      reviewId: "cliora-uuid-1",
      sessionId: "sess-1",
      worktreePath: REPO_A,
      baseline: BASE_OID,
    });
    const localSession = startLocalWorktreeReview(REPO_A);
    const localTarget = { worktree: REPO_A, scope: localReviewScope(localSession.reviewId) };
    markReviewedIn(localTarget, "src/app.ts", "tok-1");

    const notice = vi.fn();
    const localScope: CommentScope = {
      reviewId: localSession.reviewId,
      sessionId: localSession.reviewId,
      worktree: REPO_A,
      baselineOid: HEAD_OID,
      headOid: HEAD_OID,
      rangeVersion: "local-v1",
      generation: 5,
    };
    const host: ReviewActionsHost = {
      opened: () => makeOpened(REPO_A),
      taskScope: () => null,
      taskTarget: () => localTarget,
      commentScope: () => localScope,
      commentScopeOutdated: () => false,
      nextId: () => 1,
      notice,
      showError: vi.fn(),
      setTaskReviewNote: vi.fn(),
      confirmEditorLeave: vi.fn(async () => true),
      refresh: vi.fn(async () => true),
      switchBlocked: () => false,
      openRecent: vi.fn(async () => undefined),
      openTaskReview: vi.fn(),
      closeTask: vi.fn(),
      closeReviewManager: vi.fn(),
      clearSourcesNotice: vi.fn(),
    };
    const actions = createReviewActions(host);

    // 本地审阅严禁触发 Cliora feedback IPC。
    await actions.prepareFeedback();
    expect(mocks.api.prepareReviewFeedback).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining("Markdown"), "warn");

    // ReviewSourceCard 共存展示本地审阅与 Cliora 来源，并允许显式关闭本地审阅。
    const onCloseStandalone = vi.fn();
    const onChoose = vi.fn();
    render(ReviewSourceCard, {
      props: {
        entries: [
          {
            reviewId: "cliora-uuid-1",
            repoName: "repo-a",
            projectLabel: "独立仓库",
            active: true,
            inCurrentRepo: true,
            order: null,
            acceptedLabel: "刚刚",
            acceptedAt: Date.now(),
            comments: 0,
            unsent: 0,
            drafts: 0,
            reviewed: 0,
            total: 1,
            hue: 200,
            badge: "R",
            details: [],
          },
        ],
        standalone: {
          reviewId: localSession.reviewId,
          kind: "worktree",
          label: "工作区改动",
          repoName: "repo-a",
          reviewed: 1,
          total: 2,
          comments: 1,
          active: true,
        },
        onChoose,
        onClose: vi.fn(),
        onCloseStandalone,
      },
    });

    await fireEvent.click(screen.getByRole("button", { name: "选择审查来源" }));
    const dialog = await screen.findByRole("dialog", { name: "审查来源" });
    expect(dialog.textContent).toContain("本地审阅");
    expect(dialog.textContent).toContain("Cliora 审查来源");
    await fireEvent.click(within(dialog).getByRole("button", { name: "关闭本地审阅" }));
    expect(onCloseStandalone).toHaveBeenCalledTimes(1);

    // 显式关闭本地独立审阅只清理 local: 状态，不触碰 Cliora 来源。
    actions.closeLocalSession(localSession.reviewId);
    expect(mocks.api.clioraReviewForget).not.toHaveBeenCalled();
    expect(clioraReview.sources).toHaveLength(1);
    expect(isReviewedIn(localTarget, "src/app.ts")).toBe(false);

    // ReviewCompletionBar 在 standalone 模型下分发导出与复制 Markdown 回调。
    cleanup();
    const onCopyMarkdown = vi.fn();
    const onExportMarkdown = vi.fn();
    const onCloseLocal = vi.fn();
    render(ReviewCompletionBar, {
      props: {
        model: reviewCompletion({
          source: "standalone",
          commentCount: 1,
          draftCount: 0,
          staleCount: 0,
          handoff: { state: "idle" },
          gitResult: { kind: "none" },
          worktree: { state: "clean" },
          returnState: { state: "idle" },
          writeLocked: false,
          canFeedback: false,
        }),
        onCopyMarkdown,
        onExportMarkdown,
        onCloseLocal,
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "复制 Markdown" }));
    await fireEvent.click(screen.getByRole("button", { name: "导出 Markdown…" }));
    await fireEvent.click(screen.getByRole("button", { name: "关闭本地审阅" }));
    expect(onCopyMarkdown).toHaveBeenCalledTimes(1);
    expect(onExportMarkdown).toHaveBeenCalledTimes(1);
    expect(onCloseLocal).toHaveBeenCalledTimes(1);
  });
});

describe("R12 ActivityLogPanel 与 StatusBar", () => {
  const sampleEntries: GitActivityEntry[] = [
    {
      id: 3,
      timestampMs: Date.UTC(2026, 11, 6, 10, 0, 5),
      source: "local",
      kind: "write",
      args: ["commit", "-m", "feat: demo"],
      durationMs: 42,
      status: "error",
      exitCode: 1,
      stdoutExcerpt: "",
      stderrExcerpt: "pre-commit hook rejected",
    },
    {
      id: 2,
      timestampMs: Date.UTC(2026, 11, 6, 10, 0, 2),
      source: "remote",
      kind: "write",
      args: ["push", "origin", "main"],
      durationMs: 1250,
      status: "ok",
      exitCode: 0,
      stdoutExcerpt: "Everything up-to-date",
      stderrExcerpt: "",
    },
    {
      id: 1,
      timestampMs: Date.UTC(2026, 11, 6, 10, 0, 0),
      source: "local",
      kind: "read",
      args: ["status", "--porcelain=v2"],
      durationMs: 12,
      status: "ok",
      exitCode: 0,
      stdoutExcerpt: "1 .M N...",
      stderrExcerpt: "",
    },
  ];

  it("StatusBar 提供活动日志入口按钮，无仓库时禁用，有失败记录时展示计数", async () => {
    const onToggleActivityLog = vi.fn();
    const view = render(StatusBar, {
      props: {
        hasRepo: false,
        activityLogOpen: false,
        activityErrorCount: 2,
        onToggleActivityLog,
      },
    });
    const btn = document.querySelector<HTMLButtonElement>("[data-activity-log-toggle]")!;
    expect(btn.disabled).toBe(true);
    expect(document.querySelector("[data-activity-error-count]")).toBeNull();

    await view.rerender({ hasRepo: true, activityLogOpen: true, activityErrorCount: 2, onToggleActivityLog });
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector("[data-activity-error-count]")?.textContent?.trim()).toBe("2");
    await fireEvent.click(btn);
    expect(onToggleActivityLog).toHaveBeenCalledTimes(1);
  });

  it("ActivityLogPanel 支持全部/仅写入/仅失败筛选、关键字过滤、展开脱敏参数与输出、复制诊断、清空与高度回报，且不抢焦点", async () => {
    mocks.api.gitActivityLog.mockResolvedValue(sampleEntries);
    const onCopyText = vi.fn();
    const onHeightChange = vi.fn();
    const onErrorCountChange = vi.fn();

    // 在页面上放一个聚焦中的输入框，验证展开日志不抢夺输入焦点。
    const focusInput = document.createElement("input");
    document.body.appendChild(focusInput);
    focusInput.focus();

    const view = render(ActivityLogPanel, {
      props: {
        path: REPO_A,
        open: true,
        generation: 1,
        onClose: vi.fn(),
        onCopyText,
        onHeightChange,
        onErrorCountChange,
      },
    });

    await waitFor(() => expect(mocks.api.gitActivityLog).toHaveBeenCalledWith(REPO_A));
    await waitFor(() => expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(3));
    expect(document.activeElement).toBe(focusInput);
    expect(onErrorCountChange).toHaveBeenCalledWith(1);
    expect(onHeightChange).toHaveBeenCalled();
    expect(onHeightChange.mock.calls.at(-1)?.[0]).toBeGreaterThan(0);

    // 切换「仅写入」筛选。
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-activity-filter="write"]')!);
    expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(2);

    // 切换「仅失败」筛选，精准定位钩子失败记录并展开查看脱敏参数数组与 stderr 摘要。
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-activity-filter="error"]')!);
    expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(1);
    const failedRow = document.querySelector<HTMLElement>('[data-activity-id="3"]')!;
    await fireEvent.click(failedRow.querySelector<HTMLButtonElement>(".activity-row-toggle")!);
    const detail = document.querySelector<HTMLElement>('[data-activity-detail="3"]')!;
    expect(detail.textContent).toContain("pre-commit hook rejected");
    expect(detail.textContent).toContain("feat: demo");
    expect(detail.textContent).toContain("命令参数");
    expect(detail.textContent).not.toContain("脱敏参数数组");
    // 头部工具按钮收拢为单行紧凑图标按钮，适配 900px 窄窗。
    expect(document.querySelector("[data-activity-header]")).toBeTruthy();
    expect(document.querySelector<HTMLButtonElement>("[data-activity-refresh]")?.getAttribute("aria-label")).toBe("刷新活动日志");
    expect(document.querySelector<HTMLButtonElement>("[data-activity-copy-all]")?.getAttribute("aria-label")).toBe("复制诊断详情");
    expect(document.querySelector<HTMLButtonElement>("[data-activity-clear]")?.getAttribute("aria-label")).toBe("清空活动日志");

    // 关键字过滤。
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-activity-filter="all"]')!);
    await fireEvent.input(screen.getByLabelText("过滤 Git 活动日志"), { target: { value: "origin" } });
    expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(1);
    expect(document.querySelector('[data-activity-id="2"]')).toBeTruthy();

    // 复制诊断详情。
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-activity-copy-all]")!);
    expect(onCopyText).toHaveBeenCalledWith(expect.stringContaining('args: ["git","push","origin","main"]'), expect.any(String));

    // 清空记录。
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-activity-clear]")!);
    expect(mocks.api.clearGitActivityLog).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole("button", { name: "清空 3 条记录" }));
    await waitFor(() => expect(mocks.api.clearGitActivityLog).toHaveBeenCalledWith(REPO_A));
    expect(document.querySelector("[data-activity-empty]")).toBeTruthy();

    // 收起面板回报 0 高度。
    await view.rerender({ path: REPO_A, open: false, generation: 1, onClose: vi.fn(), onCopyText, onHeightChange, onErrorCountChange });
    expect(onHeightChange.mock.calls.at(-1)?.[0]).toBe(0);
  });

  it("切换仓库立即清空旧仓记录并丢弃旧仓迟到响应，formatActivityDiagnostic 输出脱敏结构", async () => {
    let resolveOld!: (entries: GitActivityEntry[]) => void;
    const oldPromise = new Promise<GitActivityEntry[]>((resolve) => {
      resolveOld = resolve;
    });
    mocks.api.gitActivityLog.mockReturnValueOnce(oldPromise).mockResolvedValueOnce([]);

    const view = render(ActivityLogPanel, {
      props: {
        path: REPO_A,
        open: true,
        generation: 1,
        onClose: vi.fn(),
      },
    });
    await waitFor(() => expect(mocks.api.gitActivityLog).toHaveBeenCalledWith(REPO_A));

    // 在 Repo A 响应返回前切换到 Repo B。
    await view.rerender({ path: REPO_B, open: true, generation: 1, onClose: vi.fn() });
    await waitFor(() => expect(mocks.api.gitActivityLog).toHaveBeenCalledWith(REPO_B));

    // 旧仓迟到结果不应污染 Repo B。
    resolveOld(sampleEntries);
    await Promise.resolve();
    await waitFor(() => expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(0));

    const diag = formatActivityDiagnostic([sampleEntries[0]], REPO_A);
    expect(diag).toContain("pre-commit hook rejected");
    expect(diag).toContain('args: ["git","commit","-m","feat: demo"]');
  });

  it("组合筛选、键盘展开和清空范围提示只属于当前仓库", async () => {
    mocks.api.gitActivityLog.mockResolvedValue(sampleEntries);
    const view = render(ActivityLogPanel, { props: { path: REPO_A, open: true, onClose: vi.fn() } });
    await waitFor(() => expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(3));
    const input = screen.getByLabelText("过滤 Git 活动日志");
    await fireEvent.input(input, { target: { value: "WRITE Hook DEMO" } });
    expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(1);
    await fireEvent.keyDown(input, { key: "Enter" });
    const hit = document.querySelector<HTMLElement>(".activity-row-toggle")!;
    expect(document.activeElement).toBe(hit);
    await fireEvent.keyDown(hit, { key: "ArrowRight" });
    expect(document.querySelector("[data-activity-detail]")?.textContent).toContain("pre-commit");
    await fireEvent.click(document.querySelector("[data-activity-clear]")!);
    const prompt = await screen.findByRole("dialog", { name: "清空 Git 活动日志" });
    expect(prompt.textContent).toContain("包括筛选外的 2 条");
    await view.rerender({ path: REPO_B });
    await waitFor(() => expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(3));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.api.clearGitActivityLog).not.toHaveBeenCalled();
    expect((input as HTMLInputElement).value).toBe("");
    expect(document.querySelector("[data-activity-detail]")).toBeNull();
  });

  it("清空期间的新代次只在结束后重读一次，既有记录不会复活", async () => {
    let finish!: () => void;
    mocks.api.gitActivityLog.mockResolvedValueOnce(sampleEntries).mockResolvedValueOnce([sampleEntries[1]]);
    mocks.api.clearGitActivityLog.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    const view = render(ActivityLogPanel, { props: { path: REPO_A, open: true, generation: 1, onClose: vi.fn() } });
    await waitFor(() => expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(3));
    await fireEvent.click(document.querySelector("[data-activity-clear]")!);
    await fireEvent.click(await screen.findByRole("button", { name: "清空 3 条记录" }));
    await view.rerender({ generation: 2 });
    await view.rerender({ generation: 3 });
    expect(mocks.api.gitActivityLog).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(1));
    expect(mocks.api.gitActivityLog).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-activity-id="2"]')).toBeTruthy();
  });

  it("刷新在途期间点击清空会作废旧刷新请求，迟到的旧日志不会回填已清空列表", async () => {
    let resolveRefresh!: (entries: GitActivityEntry[]) => void;
    const inflightRefresh = new Promise<GitActivityEntry[]>((resolve) => {
      resolveRefresh = resolve;
    });
    mocks.api.gitActivityLog
      .mockResolvedValueOnce(sampleEntries)
      .mockReturnValueOnce(inflightRefresh);

    render(ActivityLogPanel, {
      props: {
        path: REPO_A,
        open: true,
        generation: 1,
        onClose: vi.fn(),
      },
    });
    await waitFor(() => expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(3));

    // 触发一次未返回的刷新，紧接着点击清空。
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-activity-refresh]")!);
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-activity-clear]")!);
    expect(mocks.api.clearGitActivityLog).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole("button", { name: "清空 3 条记录" }));
    await waitFor(() => expect(mocks.api.clearGitActivityLog).toHaveBeenCalledWith(REPO_A));
    expect(document.querySelector("[data-activity-empty]")).toBeTruthy();

    // 旧刷新迟到返回，不应把旧记录写回已清空面板。
    resolveRefresh(sampleEntries);
    await Promise.resolve();
    await waitFor(() => expect(document.querySelectorAll("[data-activity-id]")).toHaveLength(0));
  });
});
