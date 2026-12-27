import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { useComposerItem } from "./helpers/composer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffResponse, FileChange, HistoryCommit, OpenedRepository } from "../src/lib/types";
import type { Projects } from "../src/lib/workspaces";

const historyMocks = vi.hoisted(() => ({
  historyPage: vi.fn(),
  fileHistory: vi.fn(),
  branchList: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  commitBranches: vi.fn(),
  stashState: vi.fn(),
  tagState: vi.fn(),
  repoHeads: vi.fn(),
  changeRequestInstances: vi.fn(),
  remoteSshSettings: vi.fn(),
  remoteHasCapability: vi.fn(),
  remoteHasFeature: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: historyMocks,
  appVersion: vi.fn().mockResolvedValue(null),
  pickDirectory: vi.fn(),
  pickDirectories: vi.fn(),
  pickFile: vi.fn(),
  saveWorkspaceFile: vi.fn(),
  remoteHasCapability: historyMocks.remoteHasCapability,
  remoteHasFeature: historyMocks.remoteHasFeature,
}));

import CommitDraft from "../src/lib/components/CommitDraft.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";
import FileList from "../src/lib/components/FileList.svelte";
import HistoryPanel, { clearHistoryReadings, evictHistoryReading } from "../src/lib/components/HistoryPanel.svelte";
import ProjectManager from "../src/lib/components/ProjectManager.svelte";
import SettingsModal from "../src/lib/components/SettingsModal.svelte";
import Welcome from "../src/lib/components/Welcome.svelte";
import { resetListViewPrefs } from "../src/lib/list-view-prefs.svelte";

function makeFile(overrides: Partial<FileChange> & { path: string }): FileChange {
  return {
    path: overrides.path,
    originalPath: overrides.originalPath ?? null,
    staged: overrides.staged ?? "none",
    unstaged: overrides.unstaged ?? "none",
    untracked: overrides.untracked ?? false,
    unmerged: overrides.unmerged ?? false,
    submodule: overrides.submodule ?? null,
    stagedLines: overrides.stagedLines ?? null,
    unstagedLines: overrides.unstagedLines ?? null,
    rebuilt: overrides.rebuilt ?? false,
  };
}

function makeCommit(index: number, overrides: Partial<HistoryCommit> = {}): HistoryCommit {
  const oid = `${index.toString(16).padStart(4, "0")}${"a".repeat(36)}`;
  return {
    oid,
    summary: `commit ${index}`,
    authorName: "Alice",
    authorEmail: "alice@example.com",
    authoredAt: 1_700_000_000 - index * 60,
    parents: index === 0 ? [`${(1).toString(16).padStart(4, "0")}${"a".repeat(36)}`] : [],
    labels: index === 0 ? [{ kind: "head", name: "feature/modern-ui", current: true }] : [],
    ...overrides,
  };
}

function makeOpened(headOid: string): OpenedRepository {
  return {
    summary: { path: "/repo/classic-polish", name: "classic-polish", branch: "feature/modern-ui", openedAtMs: 1_700_000_000_000 },
    generation: 3,
    snapshot: {
      branch: {
        name: "feature/modern-ui",
        headOid,
        upstream: "origin/feature/modern-ui",
        ahead: 1,
        behind: 0,
        detached: false,
        unborn: false,
      },
      files: [],
      merge: null,
      truncated: false,
      untrackedTruncated: false,
      conflictTruncated: false,
    },
  } as unknown as OpenedRepository;
}

beforeEach(() => {
  localStorage.clear();
  resetListViewPrefs();
  clearHistoryReadings();
  for (const fn of Object.values(historyMocks)) fn.mockReset();
  historyMocks.remoteHasCapability.mockReturnValue(true);
  historyMocks.remoteHasFeature.mockReturnValue(true);
  historyMocks.stashState.mockResolvedValue({ generation: 3, records: [] });
  historyMocks.tagState.mockResolvedValue({ generation: 3, tags: [] });
  historyMocks.repoHeads.mockResolvedValue([]);
  historyMocks.changeRequestInstances.mockResolvedValue([]);
  historyMocks.remoteSshSettings.mockResolvedValue({ enabled: false, targets: [] });
});

afterEach(() => {
  cleanup();
});

describe("CommitDraft UX craft: 50/72 subject counter, conventional prefixes, and Amend pushed warning", () => {
  it("highlights 50-char warning tone and 72-char overflow state cleanly", async () => {
    const onInput = vi.fn();
    const { rerender } = render(CommitDraft, {
      props: {
        branch: "main",
        scope: "1 file",
        paths: ["src/a.ts"],
        value: "a".repeat(42),
        disabled: false,
        onInput,
        onBlur: () => {},
        onCommit: () => {},
      },
    });

    const count = () => document.querySelector<HTMLElement>(".composer-count")!;
    expect(count().dataset.summaryTone).toBe("ok");
    expect(document.querySelector(".composer-box.summary-over")).toBeNull();

    await rerender({
      branch: "main",
      scope: "1 file",
      paths: ["src/a.ts"],
      value: "a".repeat(55),
      disabled: false,
      onInput,
      onBlur: () => {},
      onCommit: () => {},
    });
    expect(count().dataset.summaryTone).toBe("near");
    expect(count().classList.contains("near")).toBe(true);
    expect(document.querySelector(".composer-box.summary-over")).toBeNull();

    await rerender({
      branch: "main",
      scope: "1 file",
      paths: ["src/a.ts"],
      value: "a".repeat(75),
      disabled: false,
      onInput,
      onBlur: () => {},
      onCommit: () => {},
    });
    expect(count().dataset.summaryTone).toBe("over");
    expect(count().classList.contains("over")).toBe(true);
    expect(document.querySelector(".composer-box.summary-over")).toBeTruthy();
  });

  it("reveals conventional prefix pills in 1 click via inline prefix trigger and marks active prefix cleanly", async () => {
    let draft = "feat: 优化经典布局";
    const onInput = vi.fn((next: string) => {
      draft = next;
    });
    const { rerender } = render(CommitDraft, {
      props: {
        branch: "main",
        scope: "1 file",
        paths: ["src/a.ts"],
        value: draft,
        disabled: false,
        onInput,
        onBlur: () => {},
        onCommit: () => {},
      },
    });

    // Resting state keeps prefix bar collapsed, with an unobtrusive 1-click trigger
    expect(screen.queryByRole("group", { name: "快捷规范前缀" })).toBeNull();
    await useComposerItem("data-prefix-toggle");

    const featBtn = screen.getByRole("button", { name: "插入前缀 feat:" });
    const fixBtn = screen.getByRole("button", { name: "插入前缀 fix:" });
    expect(featBtn.getAttribute("aria-pressed")).toBe("true");
    expect(fixBtn.getAttribute("aria-pressed")).toBe("false");

    await fireEvent.click(fixBtn);
    expect(onInput).toHaveBeenLastCalledWith("fix: 优化经典布局");

    await rerender({
      branch: "main",
      scope: "1 file",
      paths: ["src/a.ts"],
      value: draft,
      disabled: false,
      onInput,
      onBlur: () => {},
      onCommit: () => {},
    });
    expect(screen.getByRole("button", { name: "插入前缀 fix:" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "插入前缀 feat:" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("shows calm inline warning when amending a commit that appears already pushed", async () => {
    const baseProps = {
      branch: "main",
      scope: "1 file",
      paths: ["src/a.ts"],
      value: "fix: 修订摘要",
      disabled: false,
      onInput: () => {},
      onBlur: () => {},
      onCommit: () => {},
      amending: true,
      amendTargetSummary: "abc1234 原提交",
    };

    // ahead === 1 (local unpushed commit): no pushed warning
    const { rerender } = render(CommitDraft, {
      props: { ...baseProps, hasUpstream: true, ahead: 1 },
    });
    expect(document.querySelector("[data-commit-amend-pushed-warning]")).toBeNull();

    // hasUpstream && ahead === 0: likely already pushed -> warn calmly
    await rerender({ ...baseProps, hasUpstream: true, ahead: 0 });
    const warn = document.querySelector("[data-commit-amend-pushed-warning]");
    expect(warn).toBeTruthy();
    expect(warn?.textContent).toContain("此提交可能已推送到远端，修订后需强推同步");

    // Explicit amendAlreadyPushed prop also triggers warning
    await rerender({ ...baseProps, hasUpstream: false, ahead: 2, amendAlreadyPushed: true });
    expect(document.querySelector("[data-commit-amend-pushed-warning]")).toBeTruthy();

    // Exiting amend hides warning
    await rerender({ ...baseProps, amending: false, hasUpstream: true, ahead: 0 });
    expect(document.querySelector("[data-commit-amend-pushed-warning]")).toBeNull();
  });
});

describe("FileList staged jump indicator when staged section is scrolled out of view", () => {
  it("shows pinned staged jump pill at short viewport and smoothly scrolls to staged section on click", async () => {
    const files: FileChange[] = [
      makeFile({ path: "src/c1.ts", unmerged: true, unstaged: "unmerged" }),
      ...Array.from({ length: 8 }, (_, idx) => makeFile({ path: `src/u${idx}.ts`, unstaged: "modified" })),
      makeFile({ path: "src/s1.ts", staged: "modified" }),
      makeFile({ path: "src/s2.ts", staged: "added" }),
    ];

    render(FileList, {
      props: {
        files,
        selected: { path: "src/u0.ts", side: "unstaged" },
        query: "",
        disabled: false,
        onQuery: () => {},
        onSelect: () => {},
        onStage: () => {},
        onUnstage: () => {},
      },
    });

    const listbox = screen.getByRole("listbox", { name: "改动文件" });
    Object.defineProperty(listbox, "clientHeight", { configurable: true, value: 150 });
    const scrollToSpy = vi.fn();
    listbox.scrollTo = scrollToSpy;

    // Trigger scroll measurement so viewport/scrollTop reactive path sees short height (staged header at index 11 * 30 = 330px)
    listbox.scrollTop = 1;
    await fireEvent.scroll(listbox);
    listbox.scrollTop = 0;
    await fireEvent.scroll(listbox);

    const bar = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>("[data-staged-jump]");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(bar.classList.contains("staged-jump-bar")).toBe(true);
    expect(listbox.contains(bar)).toBe(false);
    expect(bar.textContent).toContain("已暂存");
    expect(bar.textContent, "数量只在分组标题").not.toMatch(/\d/);
    expect(bar.textContent).toContain("跳转");

    await fireEvent.click(bar);
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(listbox.scrollTop).toBeGreaterThanOrEqual(300);

    // Once scrolled down to staged section, bar disappears cleanly
    await fireEvent.scroll(listbox);
    expect(document.querySelector("[data-staged-jump]")).toBeNull();
  });
});

describe("DiffView reading polish: rename header pill and large/truncated diff controls", () => {
  it("displays rename source badge in diff header and clear remaining count + size for large diffs", async () => {
    const onLoadMore = vi.fn();
    const diff: DiffResponse = {
      generation: 1,
      path: "src/new-name.ts",
      staged: false,
      binary: false,
      text: null,
      summary: "+12 -3",
      complete: false,
      truncated: false,
      oldSize: 4096,
      newSize: 5120,
      additions: 12,
      deletions: 3,
      snapshot: "s1",
      offset: 0,
      totalLines: 120,
      hunks: [
        {
          index: 0,
          header: "@@ -1,2 +1,2 @@",
          complete: true,
          stageable: true,
          startLine: 2,
          lineCount: 3,
        },
      ],
      lines: [
        { kind: "meta", text: "rename from src/old-name.ts", oldNo: null, newNo: null, hunkIndex: null },
        { kind: "meta", text: "rename to src/new-name.ts", oldNo: null, newNo: null, hunkIndex: null },
        { kind: "hunk", text: "@@ -1,2 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
        { kind: "del", text: "-old", oldNo: 1, newNo: null, hunkIndex: 0 },
        { kind: "add", text: "+new", oldNo: null, newNo: 1, hunkIndex: 0 },
      ],
    };

    const { rerender } = render(DiffView, {
      props: {
        selection: { path: "src/new-name.ts", side: "unstaged" },
        diff,
        error: null,
        loading: false,
        disabled: false,
        onStageHunk: () => {},
        onLoadMore,
      },
    });

    const renamePill = document.querySelector("[data-diff-rename]");
    expect(renamePill?.textContent).toContain("src/old-name.ts");

    const moreBar = document.querySelector("[data-diff-more]");
    expect(moreBar?.textContent).toContain("已显示 5 / 120 行");
    expect(moreBar?.textContent).toContain("剩余 115 行");

    await fireEvent.click(screen.getByRole("button", { name: "继续加载" }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    // Truncated diff at end of page renders calm truncation banner
    await rerender({
      selection: { path: "src/new-name.ts", side: "unstaged" },
      diff: { ...diff, truncated: true, totalLines: diff.lines.length },
      error: null,
      loading: false,
      disabled: false,
      onStageHunk: () => {},
      onLoadMore,
    });
    expect(document.querySelector("[data-diff-truncated-banner]")?.textContent).toContain("差异过大已截断");
  });
});

describe("Welcome Multi-Repo Workbench discovery, ProjectManager hierarchy, and SettingsModal version footer", () => {
  it("renders Multi-Repo Workbench discovery card on Welcome only when disabled and callback is provided", async () => {
    const onEnableWorkbench = vi.fn();
    const baseProps = {
      recent: [],
      disabled: false,
      onAdd: () => {},
      onClone: () => {},
      onCreate: () => {},
      onOpen: () => {},
    };

    const { rerender } = render(Welcome, {
      props: { ...baseProps, experimentalWorkbench: false, onEnableWorkbench },
    });

    const card = document.querySelector("[data-welcome-workbench-card]");
    expect(card).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "开启多仓工作台" }));
    expect(onEnableWorkbench).toHaveBeenCalledTimes(1);

    // Hidden when workbench is already enabled
    await rerender({ ...baseProps, experimentalWorkbench: true, onEnableWorkbench });
    expect(document.querySelector("[data-welcome-workbench-card]")).toBeNull();
  });

  it("demotes ProjectManager scope button from primary fill to calm secondary action", async () => {
    const onSelect = vi.fn();
    const data: Projects = {
      hostId: "local-host",
      projects: [
        {
          sourcePath: "/work/shared/product.dev-workspace.json",
          digest: "sha256:abc",
          favorites: [],
          bindings: {},
          error: null,
          manifest: {
            schemaVersion: 1,
            workspaceId: "ws-1",
            name: "北辰业务平台",
            revision: 1,
            repositories: [
              { id: "r1", name: "twiglane", locations: [{ hostId: "local-host", path: "/work/twiglane" }] },
            ],
          },
        },
      ],
    };

    render(ProjectManager, {
      props: {
        data,
        selectedId: null,
        nextId: () => 1,
        onData: () => {},
        onSelect,
        onClose: () => {},
      },
    });

    const setScopeBtn = await screen.findByRole("button", { name: "设为当前范围" });
    expect(setScopeBtn.classList.contains("btn-secondary")).toBe(true);
    expect(setScopeBtn.classList.contains("btn-primary")).toBe(false);
    await fireEvent.click(setScopeBtn);
    expect(onSelect).toHaveBeenCalledWith("ws-1");
  });

  it("displays app version alongside Twiglane in SettingsModal sidebar footer", () => {
    render(SettingsModal, {
      props: {
        theme: "dark",
        git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
        disabled: false,
        onClose: () => {},
        onTheme: () => {},
        onRedetect: () => {},
        onChooseGit: () => {},
        onClearGit: () => {},
      },
    });

    const versionEl = document.querySelector("[data-settings-version]");
    expect(versionEl).toBeTruthy();
    expect(versionEl?.textContent).toMatch(/^v\d+\.\d+\.\d+/);
  });
});

describe("HistoryPanel jump-to-HEAD button and branch-contains spinner cleanup", () => {
  it("shows contextual 定位到 HEAD button on non-HEAD commit and cleanly resolves empty branch-contains without spinning", async () => {
    const c0 = makeCommit(0, { summary: "head commit" });
    const c1 = makeCommit(1, { summary: "older commit" });

    historyMocks.historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c1],
      scope: "current",
      branches: ["feature/modern-ui", "main"],
      head: "feature/modern-ui",
    });
    historyMocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 3,
      commit: oid === c0.oid ? c0 : c1,
      body: "",
      root: false,
      merge: false,
      selectedParent: null,
      files: [],
    }));
    historyMocks.commitBranches.mockResolvedValue({
      generation: 3,
      oid: c0.oid,
      branches: [],
      total: 0,
      current: "feature/modern-ui",
    });

    render(HistoryPanel, {
      props: {
        opened: makeOpened(c0.oid),
        filePath: null,
        disabled: false,
        nextId: () => 1,
        onGeneration: () => {},
        onFailure: () => {},
        onFilePath: () => {},
        onClearFile: () => {},
      },
    });

    await screen.findByRole("heading", { name: "head commit" });

    // Branch-contains finishes cleanly with fallback text and no leftover spinner
    await waitFor(() => {
      expect(document.querySelector("[data-commit-branches-loading]")).toBeNull();
      expect(document.querySelector("[data-commit-branches-empty]")?.textContent).toContain("无所属分支");
    });

    // At HEAD & top: contextual jump button is not shown
    expect(document.querySelector("[data-history-locate-head]")).toBeNull();

    // Selecting older commit reveals crisp 定位到 HEAD button
    await fireEvent.click(screen.getByRole("option", { name: /older commit/ }));
    await screen.findByRole("heading", { name: "older commit" });

    const locateBtn = document.querySelector<HTMLButtonElement>("[data-history-locate-head]");
    expect(locateBtn).toBeTruthy();
    expect(locateBtn?.textContent).toContain("定位到 HEAD");

    // Clicking it jumps back to HEAD and hides the button again
    await fireEvent.click(locateBtn!);
    await screen.findByRole("heading", { name: "head commit" });
    expect(document.querySelector("[data-history-locate-head]")).toBeNull();

    // Verify LRU reading cache eviction API remains intact
    expect(typeof evictHistoryReading).toBe("function");
  });

  it("hides 定位到 HEAD in wide-canvas mode when HEAD-labeled commit is selected and resolves branch-contains in parallel", async () => {
    const c0 = makeCommit(0, {
      summary: "wide head commit",
      labels: [{ kind: "head", name: "feature/modern-ui", current: true }],
    });
    const c1 = makeCommit(1, { summary: "wide older commit", labels: [] });

    historyMocks.historyPage.mockResolvedValue({
      generation: 3,
      query: "",
      offset: 0,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: [c0, c1],
      scope: "current",
      branches: ["feature/modern-ui", "main"],
      head: "feature/modern-ui",
    });
    historyMocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 3,
      commit: oid === c0.oid ? c0 : c1,
      body: "",
      root: false,
      merge: false,
      selectedParent: null,
      files: [],
    }));
    historyMocks.commitBranches.mockImplementation(async (_repo: string, oid: string) => ({
      generation: 3,
      oid,
      branches: [
        { name: "feature/modern-ui", remote: false, current: true },
        { name: "upstream/feature/modern-ui", remote: true, current: false },
      ],
      total: 2,
      current: "feature/modern-ui",
    }));

    // Simulate snapshot headOid lagging/differing from the HEAD-labeled row (as in mock preview)
    render(HistoryPanel, {
      props: {
        opened: makeOpened("8f3c2a1d9b7e6f5a4c3b2a1908f7e6d5c4b3a291"),
        wideCanvas: true,
        filePath: null,
        disabled: false,
        nextId: () => 1,
        onGeneration: () => {},
        onFailure: () => {},
        onFilePath: () => {},
        onClearFile: () => {},
      },
    });

    await screen.findByRole("heading", { name: "wide head commit" });

    // HEAD-labeled commit is already selected at top -> 定位到 HEAD must stay hidden
    expect(document.querySelector("[data-history-locate-head]")).toBeNull();

    // Branch-contains resolves cleanly in wide layout with zero leftover spinner
    await waitFor(() => {
      expect(document.querySelector("[data-commit-branches-loading]")).toBeNull();
      expect(document.querySelector("[data-commit-branches]")?.textContent).toContain("upstream/feature/modern-ui");
    });

    // Selecting older commit reveals 定位到 HEAD, and clicking it jumps right back to HEAD
    await fireEvent.click(screen.getByRole("option", { name: /wide older commit/ }));
    await screen.findByRole("heading", { name: "wide older commit" });
    const locateBtn = document.querySelector<HTMLButtonElement>("[data-history-locate-head]");
    expect(locateBtn).toBeTruthy();

    await fireEvent.click(locateBtn!);
    await screen.findByRole("heading", { name: "wide head commit" });
    expect(document.querySelector("[data-history-locate-head]")).toBeNull();
  });
});
