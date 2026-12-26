import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HistoryCommit,
  OpenedRepository,
  RepositoryDirectory,
  TagRecord,
  TerminalSnapshot,
  WorktreeItem,
  WorktreeOverview,
} from "../src/lib/types";

const xtermMock = vi.hoisted(() => {
  class FakeTerminal {
    options: Record<string, unknown>;
    rows = 24;
    cols = 80;
    unicode = { activeVersion: "6" };
    constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options };
    }
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler() {}
    onData() {}
    onResize() {}
    write() {}
    paste() {}
    hasSelection() { return false; }
    getSelection() { return ""; }
    clearSelection() {}
    selectAll() {}
    clear() {}
    focus() {}
    dispose() {}
  }
  class FakeAddon {
    fit() {}
    findNext() { return true; }
    findPrevious() { return true; }
    clearDecorations() {}
    onContextLoss() {}
    onDidChangeResults() { return { dispose() {} }; }
    dispose() {}
  }
  return { Terminal: FakeTerminal, Addon: FakeAddon };
});

vi.mock("@xterm/xterm", () => ({ Terminal: xtermMock.Terminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: xtermMock.Addon }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: xtermMock.Addon }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: xtermMock.Addon }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: xtermMock.Addon }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: xtermMock.Addon }));

const apiMocks = vi.hoisted(() => ({
  repositoryDirectory: vi.fn(),
  repositoryPathSearch: vi.fn(),
  repositoryContentSearch: vi.fn(),
  historyPage: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  compareFiles: vi.fn(),
  compareFileDiff: vi.fn(),
  fileHistory: vi.fn(),
  stashState: vi.fn(),
  tagState: vi.fn(),
  tagRemoteState: vi.fn(),
  tagVerify: vi.fn(),
  remoteState: vi.fn(),
  tagRange: vi.fn(),
  resolveRevision: vi.fn(),
  terminalList: vi.fn(),
  terminalCreate: vi.fn(),
  terminalAttach: vi.fn(),
  terminalClose: vi.fn(),
  terminalRestart: vi.fn(),
  terminalProfiles: vi.fn(),
  terminalWrite: vi.fn(),
  terminalResize: vi.fn(),
}));

const listenEventMock = vi.hoisted(() => vi.fn(async () => () => {}));

vi.mock("../src/lib/api", () => ({
  api: apiMocks,
  listenEvent: listenEventMock,
  remoteHasCapability: () => true,
  remoteHasFeature: () => true,
}));

import {
  BackgroundTabs,
  DEFAULT_BASE_POLL_MS,
  DEFAULT_MAX_POLL_MS,
} from "../src/lib/background-tabs";
import {
  CheckoutContexts,
  DEFAULT_CHECKOUT_CONTEXT_LIMIT,
} from "../src/lib/checkout-context";
import {
  FILES_READING_CACHE_LIMIT,
  clearFilesReadings,
  createFilesStore,
  evictFilesReading,
} from "../src/lib/files.svelte";
import { createRepoTabsStore } from "../src/lib/repo-tabs.svelte";
import HistoryPanel, {
  HISTORY_READING_CACHE_LIMIT,
  clearHistoryReadings,
  evictHistoryReading,
} from "../src/lib/components/HistoryPanel.svelte";
import TagManager, {
  TAG_VERIFY_CACHE_LIMIT,
  evictTagVerifyCache,
} from "../src/lib/components/TagManager.svelte";
import TerminalPanel from "../src/lib/components/TerminalPanel.svelte";

function makeOpened(path: string, generation = 1): OpenedRepository {
  return {
    summary: { name: path.split("/").pop() ?? path, path },
    generation,
    snapshot: {
      generation,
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
}

function makeCommit(oid: string, summary: string): HistoryCommit {
  return {
    oid,
    summary,
    authorName: "Dev",
    authorEmail: "dev@example.com",
    authoredAt: 1_700_000_000,
    parents: [],
    labels: [],
  };
}

function makeWorktreeItem(overrides: Partial<WorktreeItem> & { path: string }): WorktreeItem {
  const changed = overrides.changed ?? 0;
  return {
    linked: false,
    mainPath: null,
    branch: "main",
    detached: null,
    missing: false,
    locked: false,
    recent: true,
    dirty: changed !== null ? changed > 0 : null,
    changed,
    staged: 0,
    unstaged: changed,
    untracked: 0,
    conflicted: 0,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    liveRemoteChecked: true,
    remoteCheckedAtMs: Date.now(),
    remoteCheckStale: false,
    status: "ready",
    checkedAtMs: Date.now(),
    note: "",
    ...overrides,
  };
}

function makeOverview(...items: WorktreeItem[]): WorktreeOverview {
  return { items, checkedAtMs: Date.now() };
}

function makeTerminalSnapshot(sessionId: string, repo: string, label = "bash"): TerminalSnapshot {
  return {
    sessionId,
    repoPath: repo,
    cwd: repo,
    shell: label,
    label,
    profile: "bash",
    running: true,
    exitCode: null,
    signal: null,
    output: "",
    seq: 0,
  };
}

let seq = 1;
const nextId = () => seq++;

beforeEach(() => {
  vi.clearAllMocks();
  seq = 1;
  clearFilesReadings();
  clearHistoryReadings();
  evictTagVerifyCache();
});

afterEach(() => {
  cleanup();
  clearFilesReadings();
  clearHistoryReadings();
  evictTagVerifyCache();
});

describe("CheckoutContexts bounded LRU", () => {
  it("caps entries at default limit (16) and evicts least recently used keys", () => {
    expect(DEFAULT_CHECKOUT_CONTEXT_LIMIT).toBe(16);
    const cache = new CheckoutContexts<{ idx: number }>();
    for (let i = 0; i < 20; i += 1) {
      cache.save(`/repo/${i}`, { idx: i });
    }
    expect(cache.size).toBe(16);
    expect(cache.restore("/repo/0")).toBeUndefined();
    expect(cache.restore("/repo/3")).toBeUndefined();
    expect(cache.restore("/repo/4")).toEqual({ idx: 4 });
    expect(cache.restore("/repo/19")).toEqual({ idx: 19 });
  });

  it("refreshes LRU recency on restore and save, normalizes paths, and supports evict/clear", () => {
    const cache = new CheckoutContexts<string>(3);
    cache.save("/work/a/", "A");
    cache.save("/work/b", "B");
    cache.save("/work/c", "C");

    // Touch /work/a via restore so /work/b becomes oldest.
    expect(cache.restore("/work/a")).toBe("A");
    cache.save("/work/d", "D");

    expect(cache.size).toBe(3);
    expect(cache.has("/work/b")).toBe(false);
    expect(cache.has("/work/a")).toBe(true);
    expect(cache.has("/work/c")).toBe(true);
    expect(cache.has("/work/d")).toBe(true);

    // Updating /work/c refreshes it; adding /work/e evicts /work/a.
    cache.save("/work/c/", "C2");
    cache.save("/work/e", "E");
    expect(cache.restore("/work/a")).toBeUndefined();
    expect(cache.restore("/work/c")).toBe("C2");

    // Explicit evict uses checkoutKey normalization.
    expect(cache.evict("/work/c/")).toBe(true);
    expect(cache.evict("/work/c")).toBe(false);
    expect(cache.size).toBe(2);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.restore("/work/e")).toBeUndefined();
  });

  it("respects maxEntries = 0 without retaining entries", () => {
    const cache = new CheckoutContexts<string>(0);
    cache.save("/work/a", "A");
    expect(cache.size).toBe(0);
    expect(cache.restore("/work/a")).toBeUndefined();
  });
});

describe("FilesStore bounded LRU reading cache", () => {
  function setupDirMock() {
    apiMocks.repositoryDirectory.mockImplementation(async (repo: string, _path: string, _ignored: boolean, generation: number): Promise<RepositoryDirectory> => ({
      generation,
      path: "",
      entries: [
        { name: `${repo.split("/").pop()}.ts`, path: `${repo.split("/").pop()}.ts`, kind: "file", ignored: false, size: 12, error: null },
      ],
      errors: [],
    }));
  }

  it("bounds cached repos with LRU, protects incoming active target, and supports explicit eviction", async () => {
    expect(FILES_READING_CACHE_LIMIT).toBe(6);
    setupDirMock();

    let currentRepo: string | null = "/repos/r1";
    let generation = 1;
    const store = createFilesStore({
      repo: () => currentRepo,
      generation: () => generation,
      active: () => true,
      nextId,
      onGeneration: (g) => { generation = g; },
      maxReadings: 3,
    });

    const switchTo = async (next: string, query?: string) => {
      currentRepo = next;
      await store.sync(next);
      if (query !== undefined) store.setQuery(query);
    };

    await switchTo("/repos/r1", "q1");
    await switchTo("/repos/r2", "q2");
    await switchTo("/repos/r3", "q3");
    await switchTo("/repos/r4", "q4");
    await switchTo("/repos/r5", "q5");

    // Cap is 3: r1 was evicted when r4 was saved upon entering r5.
    expect(store.cachedRepoCount).toBe(3);

    // Switch back to r2 (oldest cached entry) while active is r5:
    // r2 MUST be protected from eviction during saveReading(r5), evicting r3 instead.
    await switchTo("/repos/r2");
    expect(store.query).toBe("q2");
    expect(store.cachedRepoCount).toBe(3);

    // r3 was evicted -> switching to r3 starts fresh without q3.
    await switchTo("/repos/r3");
    expect(store.query).toBe("");

    // Explicit store.evict on inactive cached repo drops it without affecting active repo.
    expect(store.evict("/repos/r2/")).toBe(true);
    expect(store.evict("/repos/r2")).toBe(false);
    expect(store.repo).toBe("/repos/r3");

    // Evicting the CURRENT active repo via module-level evictFilesReading prevents re-caching on switch.
    store.setQuery("keep-me-out");
    evictFilesReading("/repos/r3");
    await switchTo("/repos/r4");
    await switchTo("/repos/r3");
    expect(store.query).toBe("");
  });
});

describe("HistoryPanel bounded LRU reading cache & eviction", () => {
  it("caps readings to HISTORY_READING_CACHE_LIMIT (6) and supports evictHistoryReading", async () => {
    expect(HISTORY_READING_CACHE_LIMIT).toBe(6);
    apiMocks.stashState.mockResolvedValue({ entries: [], generation: 1 });
    apiMocks.historyPage.mockImplementation(async (repo: string) => ({
      generation: 1,
      commits: [makeCommit("1".repeat(40), `commit in ${repo}`)],
      hasMore: false,
      totalHint: 1,
    }));
    apiMocks.commitDetail.mockImplementation(async () => ({
      commit: makeCommit("1".repeat(40), "detail"),
      body: "detail",
      files: [],
      signature: null,
    }));

    const baseProps = (path: string, searchQuery = "") => ({
      opened: makeOpened(path, 1),
      active: true,
      filePath: null,
      searchQuery,
      disabled: false,
      nextId,
      onGeneration: vi.fn(),
      onFailure: vi.fn(),
      onFilePath: vi.fn(),
      onClearFile: vi.fn(),
    });

    const view = render(HistoryPanel, { props: baseProps("/hist/r1", "needle-1") });
    await waitFor(() => expect(apiMocks.historyPage).toHaveBeenCalled());

    // Visit 7 more repos (r2..r8) so total prior repos = 7 > cap 6, evicting r1.
    for (let i = 2; i <= 8; i += 1) {
      await view.rerender(baseProps(`/hist/r${i}`, `needle-${i}`));
      await tick();
    }

    // Returning to r1 (evicted) with empty searchQuery should not retain "needle-1".
    await view.rerender(baseProps("/hist/r1", ""));
    await tick();
    const searchInput = screen.getByRole("textbox", { name: "搜索说明或提交哈希" }) as HTMLInputElement;
    expect(searchInput.value).toBe("");

    // Evict inactive cached repo r7 explicitly -> returning to r7 resets filter state.
    expect(evictHistoryReading("/hist/r7/")).toBe(true);
    expect(evictHistoryReading("/hist/r7")).toBe(false);

    // Evict currently active repo r1 right before switching -> r1 must not be re-saved.
    await fireEvent.input(searchInput, { target: { value: "ephemeral" } });
    expect(searchInput.value).toBe("ephemeral");
    evictHistoryReading("/hist/r1");
    await view.rerender(baseProps("/hist/r8", "needle-8"));
    await tick();
    await view.rerender(baseProps("/hist/r1", ""));
    await tick();
    expect((screen.getByRole("textbox", { name: "搜索说明或提交哈希" }) as HTMLInputElement).value).toBe("");
  });
});

describe("TagManager bounded LRU verifyCache & cleanup", () => {
  function makeSignedTags(count: number): TagRecord[] {
    return Array.from({ length: count }, (_, idx) => {
      const n = String(idx + 1).padStart(3, "0");
      return {
        name: `v0.0.${n}`,
        targetOid: `${idx.toString(16).padStart(40, "0")}`,
        objectOid: `${(idx + 1000).toString(16).padStart(40, "0")}`,
        message: `signed ${n}`,
        createdAt: 1_700_000_000 - idx,
        signed: true,
      };
    });
  }

  it("caps verifyCache at TAG_VERIFY_CACHE_LIMIT (128), protects selected tag, and clears on evict/repo switch", async () => {
    expect(TAG_VERIFY_CACHE_LIMIT).toBe(128);
    const signedTags = makeSignedTags(135);
    apiMocks.remoteState.mockResolvedValue({ remotes: [{ name: "origin", url: "https://example.com/repo.git" }] });
    apiMocks.tagRemoteState.mockResolvedValue([]);
    apiMocks.tagState.mockImplementation(async (repo: string) => ({
      generation: 1,
      snapshot: makeOpened(repo, 1).snapshot,
      tags: repo === "/tags/a" ? signedTags : signedTags.slice(0, 2),
    }));
    apiMocks.tagRange.mockResolvedValue({ commits: [], ahead: 0, total: 0 });
    apiMocks.compareFiles.mockResolvedValue({ files: [] });
    // First verification returns all 135 results to exercise the 128-entry LRU cap + selected-tag protection.
    apiMocks.tagVerify.mockImplementationOnce(async () => ({
      results: signedTags.map((tag) => ({
        name: tag.name,
        tagOid: tag.objectOid ?? tag.targetOid,
        status: "valid",
        reason: null,
        note: "ok",
      })),
    }));
    apiMocks.tagVerify.mockImplementation(async (_repo: string, names: string[]) => ({
      results: names.map((name) => {
        const tag = signedTags.find((item) => item.name === name)!;
        return { name, tagOid: tag.objectOid ?? tag.targetOid, status: "valid", reason: null, note: "ok" };
      }),
    }));

    const baseProps = (repo: string) => ({
      opened: makeOpened(repo, 1),
      disabled: false,
      layout: "pane" as const,
      active: true,
      onBusy: vi.fn(),
      onSnapshot: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onOpenHistory: vi.fn(),
      nextId,
    });

    const view = render(TagManager, { props: baseProps("/tags/a") });

    // Auto-verifies initially selected signed tag v0.0.001 (which loads 135 results -> pruned to 128).
    await waitFor(() => expect(apiMocks.tagVerify).toHaveBeenCalledWith("/tags/a", ["v0.0.001"], 1, expect.any(Number)));
    await tick();

    // v0.0.002 was the oldest non-selected entry and MUST have been evicted; selecting it re-triggers tagVerify.
    const row2 = document.querySelector<HTMLElement>("[data-tag-row='v0.0.002']");
    expect(row2).toBeTruthy();
    await fireEvent.click(row2!);
    await waitFor(() => expect(apiMocks.tagVerify).toHaveBeenCalledWith("/tags/a", ["v0.0.002"], 1, expect.any(Number)));

    // Returning to v0.0.001 (protected as active selection during pruning) hits cache without re-verifying.
    const callsAfterRow2 = apiMocks.tagVerify.mock.calls.length;
    const row1 = document.querySelector<HTMLElement>("[data-tag-row='v0.0.001']");
    await fireEvent.click(row1!);
    await tick();
    expect(apiMocks.tagVerify).toHaveBeenCalledTimes(callsAfterRow2);

    // Calling evictTagVerifyCache for an unrelated repo must NOT clear /tags/a's cache.
    expect(evictTagVerifyCache("/tags/unrelated")).toBe(false);

    // Calling evictTagVerifyCache for /tags/a clears its verifyCache.
    expect(evictTagVerifyCache("/tags/a/")).toBe(true);
    expect(evictTagVerifyCache("/tags/a")).toBe(false);

    // Switching repo clears verifyCache and verifies again on new repo.
    const callsBeforeSwitch = apiMocks.tagVerify.mock.calls.length;
    await view.rerender(baseProps("/tags/b"));
    await waitFor(() => expect(apiMocks.tagVerify.mock.calls.length).toBeGreaterThan(callsBeforeSwitch));
    expect(apiMocks.tagVerify).toHaveBeenLastCalledWith("/tags/b", ["v0.0.001"], 1, expect.any(Number));
  });
});

describe("TerminalPanel per-repo cleanupRepo", () => {
  it("clears closed repo metadata without disrupting other open repos", async () => {
    const sessionsByRepo = new Map<string, TerminalSnapshot[]>();
    apiMocks.terminalList.mockImplementation(async (repo: string) => sessionsByRepo.get(repo) ?? []);
    apiMocks.terminalCreate.mockImplementation(async (repo: string) => {
      const snap = makeTerminalSnapshot(`s-${repo}-${nextId()}`, repo);
      sessionsByRepo.set(repo, [...(sessionsByRepo.get(repo) ?? []), snap]);
      return snap;
    });
    apiMocks.terminalAttach.mockImplementation(async (sessionId: string) => ({
      sessionId,
      cwd: "/repos/work",
      output: "",
      seq: 0,
      running: true,
      exitCode: null,
      signal: null,
      replayTruncated: false,
    }));
    apiMocks.terminalProfiles.mockResolvedValue([{ id: "bash", label: "Bash" }]);
    apiMocks.terminalClose.mockResolvedValue(undefined);
    apiMocks.terminalResize.mockResolvedValue(undefined);

    const onCountChange = vi.fn();
    const view = render(TerminalPanel, {
      props: {
        path: "/repos/a",
        open: true,
        theme: "dark",
        onClose: vi.fn(),
        onCountChange,
      },
    });

    await waitFor(() => expect(apiMocks.terminalCreate).toHaveBeenCalledWith("/repos/a", null));
    await waitFor(() => expect(onCountChange).toHaveBeenCalledWith(1, "/repos/a"));

    // Switch to repo B (with an existing session) and repo C (remote with its own connection + profiles).
    sessionsByRepo.set("/repos/b", [makeTerminalSnapshot("s-b-1", "/repos/b", "zsh")]);
    await view.rerender({ path: "/repos/b", open: true, theme: "dark", onClose: vi.fn(), onCountChange });
    await waitFor(() => expect(onCountChange).toHaveBeenCalledWith(1, "/repos/b"));

    sessionsByRepo.set("ssh://host1/srv/c", [makeTerminalSnapshot("s-c-1", "ssh://host1/srv/c", "sh")]);
    await view.rerender({
      path: "ssh://host1/srv/c",
      remoteConnectionId: "conn-1",
      remoteConnected: true,
      open: true,
      theme: "dark",
      onClose: vi.fn(),
      onCountChange,
    });
    await waitFor(() => expect(onCountChange).toHaveBeenCalledWith(1, "ssh://host1/srv/c"));

    // Open profile menu on remote repo C to populate profiles cache for conn-1.
    await fireEvent.click(screen.getByRole("button", { name: "选择终端类型" }));
    await waitFor(() => expect(apiMocks.terminalProfiles).toHaveBeenCalledWith("ssh://host1/srv/c"));

    // Switch back to repo A (local -> clear remoteConnectionId) and clean up closed tabs B and C.
    await view.rerender({
      path: "/repos/a",
      remoteConnectionId: undefined,
      remoteConnected: true,
      open: true,
      theme: "dark",
      onClose: vi.fn(),
      onCountChange,
    });
    await tick();

    const panelComponent = view.component as unknown as { cleanupRepo: (repoPath: string) => void };
    panelComponent.cleanupRepo("/repos/b");
    panelComponent.cleanupRepo("ssh://host1/srv/c");

    expect(onCountChange).toHaveBeenCalledWith(0, "/repos/b");
    expect(onCountChange).toHaveBeenCalledWith(0, "ssh://host1/srv/c");

    // Repo A's tab is still intact and did not re-bootstrap.
    expect(screen.getByRole("tab")).toBeTruthy();

    // Switching back to remote repo C re-fetches profiles because conn-1 cache was cleared.
    const profileCallsBefore = apiMocks.terminalProfiles.mock.calls.length;
    await view.rerender({
      path: "ssh://host1/srv/c",
      remoteConnectionId: "conn-1",
      remoteConnected: true,
      open: true,
      theme: "dark",
      onClose: vi.fn(),
      onCountChange,
    });
    await waitFor(() => expect(apiMocks.terminalList).toHaveBeenCalledWith("ssh://host1/srv/c"));
    await fireEvent.click(screen.getByRole("button", { name: "选择终端类型" }));
    await waitFor(() => expect(apiMocks.terminalProfiles.mock.calls.length).toBeGreaterThan(profileCallsBefore));
  });
});

describe("BackgroundTabs adaptive idle backoff & injectable reader", () => {
  it("backs off 30s -> 60s -> 120s max on consecutive zero-change polls and ignores checkedAtMs-only updates", async () => {
    expect(DEFAULT_BASE_POLL_MS).toBe(30_000);
    expect(DEFAULT_MAX_POLL_MS).toBe(120_000);

    const tabs = createRepoTabsStore(null);
    tabs.openTab({ path: "/repo/bg" }, { activate: false });
    tabs.openTab({ path: "/repo/active" });

    let nowMs = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const read = vi.fn(async (paths: string[]) =>
      makeOverview(...paths.map((path) => makeWorktreeItem({ path, changed: 2, checkedAtMs: nowMs }))),
    );
    const bg = new BackgroundTabs(tabs, read);

    try {
      // Poll 1 at t=100s: initial population (null -> 2) is a status change -> stays at 30s.
      await bg.poll(nextId);
      expect(read).toHaveBeenCalledTimes(1);
      expect(bg.intervalMs).toBe(30_000);
      expect(bg.idlePolls).toBe(0);

      // Poll 2 at t=130s (+30s): same status (only checkedAtMs changed) -> steps up to 60s.
      nowMs = 130_000;
      await bg.poll(nextId);
      expect(read).toHaveBeenCalledTimes(2);
      expect(bg.intervalMs).toBe(60_000);
      expect(bg.idlePolls).toBe(1);

      // t=160s (+30s): skipped under 60s backoff.
      nowMs = 160_000;
      await bg.poll(nextId);
      expect(read).toHaveBeenCalledTimes(2);

      // Poll 3 at t=190s (+60s): still zero change -> steps up to 120s.
      nowMs = 190_000;
      await bg.poll(nextId);
      expect(read).toHaveBeenCalledTimes(3);
      expect(bg.intervalMs).toBe(120_000);
      expect(bg.idlePolls).toBe(2);

      // t=250s (+60s) and t=280s (+90s): skipped under 120s backoff.
      nowMs = 250_000;
      await bg.poll(nextId);
      nowMs = 280_000;
      await bg.poll(nextId);
      expect(read).toHaveBeenCalledTimes(3);

      // Poll 4 at t=310s (+120s): still zero change -> remains capped at 120s.
      nowMs = 310_000;
      await bg.poll(nextId);
      expect(read).toHaveBeenCalledTimes(4);
      expect(bg.intervalMs).toBe(120_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("resets backoff immediately on status change, manual refresh, tab switch, and batch sync (invalidate)", async () => {
    const tabs = createRepoTabsStore(null);
    tabs.openTab({ path: "/repo/a", status: { branch: "main", dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0 } }, { activate: false });
    tabs.openTab({ path: "/repo/b", status: { branch: "main", dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0 } }, { activate: false });
    tabs.openTab({ path: "/repo/active" });

    let nowMs = 100_000;
    let dirtyForA = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const read = vi.fn(async (paths: string[]) =>
      makeOverview(...paths.map((path) => makeWorktreeItem({
        path,
        changed: path === "/repo/a" ? dirtyForA : 0,
        checkedAtMs: nowMs,
      }))),
    );
    const bg = new BackgroundTabs(tabs, read);

    try {
      // Drive backoff up to 120s.
      await bg.poll(nextId);
      nowMs += 60_000;
      await bg.poll(nextId);
      expect(bg.intervalMs).toBe(120_000);

      // 1. Observed status change resets to 30s.
      dirtyForA = 4;
      nowMs += 120_000;
      await bg.poll(nextId);
      expect(bg.intervalMs).toBe(30_000);
      expect(bg.idlePolls).toBe(0);

      // Drive backoff back up to 60s.
      nowMs += 30_000;
      await bg.poll(nextId);
      expect(bg.intervalMs).toBe(60_000);

      // 2. Manual refresh via readLocal resets backoff immediately.
      nowMs += 10_000;
      await bg.readLocal(["/repo/a"], nextId());
      expect(bg.intervalMs).toBe(30_000);
      expect(bg.idlePolls).toBe(0);

      // Drive backoff up to 60s again.
      nowMs += 30_000;
      await bg.poll(nextId);
      expect(bg.intervalMs).toBe(60_000);

      // 3. Tab switch resets backoff immediately on next poll.
      tabs.activateTab("/repo/a");
      nowMs += 30_000;
      await bg.poll(nextId);
      expect(bg.intervalMs).toBe(30_000);

      // Drive backoff up to 60s again.
      nowMs += 30_000;
      await bg.poll(nextId);
      expect(bg.intervalMs).toBe(60_000);

      // 4. Batch sync (invalidate) resets backoff immediately.
      bg.invalidate();
      expect(bg.intervalMs).toBe(30_000);
      expect(bg.idlePolls).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves local-only isolation and supports swapping reader callback via setReader", async () => {
    const tabs = createRepoTabsStore(null);
    tabs.openTab({ path: "/repo/local" }, { activate: false });
    tabs.openTab({ path: "ssh://prod/srv/app" }, { activate: false });
    tabs.openTab({ path: "/repo/active" });

    let nowMs = 500_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const primaryReader = vi.fn(async (paths: string[]) => makeOverview(...paths.map((path) => makeWorktreeItem({ path, changed: 1 }))));
    const lightweightReader = vi.fn(async (paths: string[]) => makeOverview(...paths.map((path) => makeWorktreeItem({ path, changed: 7 }))));
    const bg = new BackgroundTabs(tabs, primaryReader);

    try {
      await bg.poll(nextId);
      expect(primaryReader).toHaveBeenCalledWith(["/repo/local"], expect.any(Number));
      expect(tabs.findTab("ssh://prod/srv/app")?.dirtyCount).toBeNull();

      // Step into backoff then reject remote readLocal without resetting backoff.
      nowMs += 30_000;
      await bg.poll(nextId);
      expect(bg.intervalMs).toBe(60_000);
      await expect(bg.readLocal(["ssh://prod/srv/app"], nextId())).rejects.toThrow("后台刷新仅支持本机仓库");
      expect(bg.intervalMs).toBe(60_000);

      // Swap to lightweight reader (e.g. tab_status_poll) and verify next poll uses it.
      bg.setReader(lightweightReader);
      nowMs += 60_000;
      await bg.poll(nextId);
      expect(lightweightReader).toHaveBeenCalledWith(["/repo/local"], expect.any(Number));
      expect(tabs.findTab("/repo/local")?.dirtyCount).toBe(7);
      expect(bg.intervalMs).toBe(30_000);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
