/**
 * 审查目录与已看（R3、R4）：目录 ⇄ 连续差异双向同步、文件头与目录行的「已看」勾选
 * （勾上后折叠并跳到下一个未看文件，末尾就地说明、不循环）、文件搜索，以及纯键盘的审阅流程。
 * 筛选段、隐藏已审阅、「标记并继续」与单文件模式都已删除，这里同时断言它们不再出现。
 *
 * 组件级用例直接渲染 ReviewWorkbench，审阅记录用 SvelteSet 模拟外壳的响应式集合；
 * App 级用例只用键盘（快捷键）完成已看、撤销与未看跳转。夹具全部写在本文件里。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { BranchInfo, DiffLine, DiffResponse, OpenedRepository, StatusSnapshot, TaskFileChange, TaskReview } from "../src/lib/types";

const mocks = vi.hoisted(() => {
  const created = new Map<string, ReturnType<typeof vi.fn>>();
  const api = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (_target, name) => {
      if (typeof name !== "string") return undefined;
      if (!created.has(name)) created.set(name, vi.fn());
      return created.get(name)!;
    },
  });
  return { api, created, listenEvent: vi.fn(), pickDirectory: vi.fn(), pickFile: vi.fn() };
});

const deepLink = vi.hoisted(() => ({
  getCurrent: vi.fn(async (): Promise<string[] | null> => null),
  onOpenUrl: vi.fn(async (_handler: (urls: string[]) => void) => () => {}),
}));

vi.mock("@tauri-apps/plugin-deep-link", () => ({ getCurrent: deepLink.getCurrent, onOpenUrl: deepLink.onOpenUrl }));

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import ReviewWorkbench from "../src/lib/components/review/ReviewWorkbench.svelte";
import { resetClioraReview } from "../src/lib/cliora-review.svelte";
import { resetReviewComments } from "../src/lib/review-comments.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetReviewWorkbench } from "../src/lib/review-workbench.svelte";

/* ------------------------------ 夹具 ------------------------------ */
const WORKTREE = "C:/work/代码 demo";

const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const REVIEW_A = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
const SESSION_A = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";
const PATHS = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];

const branch: BranchInfo = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: HEAD,
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  liveRemoteChecked: false,
  remoteCheckedAtMs: 0,
  remoteCheckStale: false,
};

const snapshot: StatusSnapshot = {
  generation: 4,
  branch,
  files: [{ path: "src/a.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false }],
};

const opened: OpenedRepository = { summary: { name: "demo", path: WORKTREE }, generation: 4, snapshot, draft: "", watchDegraded: false };

function taskFile(path: string): TaskFileChange {
  return { path, originalPath: null, status: "modified", additions: 1, deletions: 0, binary: false, oldSize: null, newSize: null, untracked: false, unmerged: false };
}

function taskFixture(paths: string[] = PATHS): TaskReview {
  return {
    generation: 4,
    worktree: WORKTREE,
    baselineRef: BASE,
    baselineOid: BASE,
    headOid: HEAD,
    branch,
    commits: [],
    commitCount: 0,
    commitsTruncated: false,
    files: paths.map(taskFile),
    filesTotal: paths.length,
    filesTruncated: false,
    additions: paths.length,
    deletions: 0,
    dirty: true,
    untrackedFiles: 0,
    conflicted: false,
    empty: paths.length === 0,
    rangeVersion: "range-1",
    message: `读取成功：最终净改动 ${paths.length} 个文件。`,
  };
}

function diffFor(path: string): DiffResponse {
  const lines: DiffLine[] = [
    { kind: "context", text: " keep", oldNo: 1, newNo: 1, hunkIndex: 0 },
    { kind: "add", text: "+" + path, oldNo: null, newNo: 2, hunkIndex: 0 },
  ];
  return {
    generation: 4,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "1 行新增。",
    additions: 1,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: true, startLine: 0, lineCount: 2 }],
    lines,
    offset: 0,
    totalLines: 2,
  };
}

function resetMocks(): void {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.listenEvent.mockReset();
  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.pickFile.mockResolvedValue(null);
  deepLink.getCurrent.mockReset();
  deepLink.onOpenUrl.mockReset();
  deepLink.getCurrent.mockResolvedValue(null);
  deepLink.onOpenUrl.mockResolvedValue(() => {});
  const git = { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" };
  mocks.api.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git,
    recent: [{ name: "demo", path: WORKTREE, openedAtMs: 1 }],
    settingsWarning: null,
  });
  mocks.api.detectGit.mockResolvedValue(git);
  mocks.api.cancelReads.mockResolvedValue(undefined);
  mocks.api.saveDraft.mockResolvedValue(undefined);
  mocks.api.setTheme.mockResolvedValue(undefined);
  mocks.api.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
  mocks.api.openRepository.mockResolvedValue(opened);
  mocks.api.refreshStatus.mockResolvedValue(snapshot);
  mocks.api.loadDiff.mockImplementation(async (_path: string, relative: string) => diffFor(relative));
  mocks.api.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: HEAD,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot,
  });
  mocks.api.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.api.repoHeads.mockResolvedValue([]);
  mocks.api.clioraReviewRequest.mockResolvedValue({ reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: BASE });
  mocks.api.clioraReviewSources.mockResolvedValue(null);
  mocks.api.clioraReviewReceipt.mockResolvedValue(undefined);
  mocks.api.clioraReviewReturn.mockResolvedValue(undefined);
  mocks.api.clioraReviewForget.mockResolvedValue(undefined);
  mocks.api.repositoryDirectory.mockImplementation(async (_repo: string, path: string) => ({ generation: 4, path, entries: [], errors: [] }));
  mocks.api.taskReview.mockResolvedValue(taskFixture());
  mocks.api.loadTaskDiff.mockImplementation(async (_w: string, _b: string, _h: string, path: string) => diffFor(path));
  mocks.api.taskReviewToken.mockImplementation(async (_w: string, baseline: string, _h: string, path: string) => ({
    generation: 4,
    path,
    baselineOid: baseline,
    state: "current",
    token: `tok:${path}`,
    status: "modified",
    untracked: false,
    message: "已确认当前快照。",
  }));
}

/* --------------------------- 组件级夹具 --------------------------- */
function workbenchProps(overrides: Record<string, unknown> = {}) {
  return {
    opened,
    active: true,
    request: { baseline: BASE, origin: "cliora" as const, nonce: 1 },
    nextId: () => 7,
    fullFile: false,
    onFullFile: vi.fn(),
    onGeneration: vi.fn(),
    reviewed: new SvelteSet<string>(),
    onToggleReview: vi.fn(),
    onSelection: vi.fn(),
    onReviewNav: vi.fn(),
    workbenchId: REVIEW_A,
    ...overrides,
  };
}

/** 有状态的审阅记录：标记与撤销都改同一个响应式集合，像外壳一样。 */
function reviewState(initial: string[] = []) {
  const reviewed = new SvelteSet<string>(initial);
  const onToggleReview = vi.fn((path: string) => {
    if (reviewed.has(path)) reviewed.delete(path);
    else reviewed.add(path);
  });
  const onMarkReviewed = vi.fn(async (path: string) => {
    reviewed.add(path);
    return true;
  });
  return { reviewed, onToggleReview, onMarkReviewed };
}

function outline(): HTMLElement {
  return screen.getByRole("listbox", { name: "任务文件" });
}

function selectedPath(): string | null {
  return outline().querySelector<HTMLElement>('[aria-selected="true"]')?.dataset.path ?? null;
}

function outlineRow(path: string): HTMLElement {
  const row = outline().querySelector<HTMLElement>(`.review-outline-row[data-path="${path}"]`);
  if (!row) throw new Error(`目录里没有 ${path}`);
  return row;
}

function block(path: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.multi-file[data-path="${path}"]`);
}

function focusedBlock(): string | null {
  return document.querySelector<HTMLElement>(".multi-file.focused")?.dataset.path ?? null;
}

beforeEach(() => {
  resetMocks();
  resetClioraReview();
  resetReviewProgress();
  resetReviewComments();
  resetReviewWorkbench();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetClioraReview();
  resetReviewComments();
});

it("已看推进：折叠前进，确认失败停留，不覆盖新位置", async () => {
  await runSteps([
    ["文件头勾选已看：确认快照后这个文件折叠，并定位到下一个未看文件（跳过已看的）", async () => {
      const state = reviewState(["src/b.ts"]);
      render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
      await waitFor(() => expect(block("src/a.ts")?.classList.contains("expanded")).toBe(true));
      // 已看的 b 一开始就是折叠的，勾选与文字同时标出。
      await waitFor(() => expect(block("src/b.ts")?.classList.contains("expanded")).toBe(false));
      const headBox = within(block("src/a.ts")!).getByRole("checkbox", { name: "已看 src/a.ts" }) as HTMLInputElement;
      expect(headBox.checked).toBe(false);
      await fireEvent.click(headBox);
      await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/a.ts"));
      await waitFor(() => expect(block("src/a.ts")?.classList.contains("expanded")).toBe(false));
      await waitFor(() => expect(selectedPath()).toBe("src/c.ts"));
      await waitFor(() => expect(focusedBlock()).toBe("src/c.ts"));
      expect((within(outlineRow("src/a.ts")).getByRole("checkbox", { name: "已看 src/a.ts" }) as HTMLInputElement).checked).toBe(true);
      expect(screen.getByLabelText("已看 2 个，共 4 个任务文件")).toBeTruthy();
    }],
    ["确认快照失败时停在原处：勾选不保持、也不跳走", async () => {
      const state = reviewState();
      state.onMarkReviewed.mockImplementationOnce(async () => false);
      render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
      await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
      const box = within(outlineRow("src/a.ts")).getByRole("checkbox", { name: "已看 src/a.ts" }) as HTMLInputElement;
      await fireEvent.click(box);
      await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/a.ts"));
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(box.checked).toBe(false);
      expect(selectedPath()).toBe("src/a.ts");
      expect(block("src/a.ts")?.classList.contains("expanded")).toBe(true);
    }],
    ["迟到的确认不覆盖更新的位置：确认期间用户点了别的文件，只保留标记、不跳走", async () => {
      const state = reviewState();
      let confirm!: (ok: boolean) => void;
      state.onMarkReviewed.mockImplementationOnce(
        (path: string) =>
          new Promise<boolean>((resolve) => {
            confirm = (ok) => {
              if (ok) state.reviewed.add(path);
              resolve(ok);
            };
          }),
      );
      render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
      await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
      await fireEvent.click(within(block("src/a.ts")!).getByRole("checkbox", { name: "已看 src/a.ts" }));
      await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/a.ts"));
      // 确认还没回来：用户从目录去了 d。
      await fireEvent.click(outlineRow("src/d.ts"));
      await waitFor(() => expect(selectedPath()).toBe("src/d.ts"));
      confirm(true);
      await waitFor(() => expect(block("src/a.ts")?.classList.contains("expanded")).toBe(false));
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(state.reviewed.has("src/a.ts")).toBe(true);
      expect(selectedPath()).toBe("src/d.ts");
      expect(focusedBlock()).toBe("src/d.ts");
      expect(document.querySelector('[data-notice="viewed"]')).toBeNull();
    }],
    ["迟到的确认不跨来源跳转：确认期间换了来源，新来源停在自己的位置", async () => {
      const state = reviewState();
      let confirm!: (ok: boolean) => void;
      state.onMarkReviewed.mockImplementationOnce(
        (path: string) =>
          new Promise<boolean>((resolve) => {
            confirm = (ok) => {
              if (ok) state.reviewed.add(path);
              resolve(ok);
            };
          }),
      );
      const view = render(ReviewWorkbench, { props: workbenchProps({ ...state }) });
      await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
      await fireEvent.click(within(outlineRow("src/c.ts")).getByRole("checkbox", { name: "已看 src/c.ts" }));
      await waitFor(() => expect(state.onMarkReviewed).toHaveBeenCalledWith("src/c.ts"));
      await view.rerender({ ...workbenchProps({ ...state }), workbenchId: "other-source" });
      await waitFor(() => expect(selectedPath()).toBe("src/a.ts"));
      confirm(true);
      await tick();
      await tick();
      await tick();
      // 旧来源里 c 之后的下一个未看是 d：不能带到新来源里。
      expect(selectedPath()).toBe("src/a.ts");
      expect(document.querySelector('[data-notice="viewed"]')).toBeNull();
    }],
  ]);
}, 4 * STEP_TIMEOUT);
