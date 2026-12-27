import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { TerminalSnapshot } from "../src/lib/types";

/* ------------------------------------------------------------------ *
 * 终端回归：面板只消费结构化 IPC，会话按仓库保留，一个仓库可以有多个标签页与并排终端。
 * 每个终端挂载时先订阅事件再附着快照，旧序号与其它会话的事件必须丢弃。关窗确认在 App 外壳里，
 * 取消不终止进程，确认先等待 terminateTerminals 成功再关窗口，失败保留对话框与真实错误。
 * ------------------------------------------------------------------ */
const xtermMock = vi.hoisted(() => {
  const instances: FakeTerminalShape[] = [];
  interface FakeTerminalShape {
    options: Record<string, unknown>;
    writes: string[];
    rows: number;
    cols: number;
    selection: string;
    pasted: string[];
    dataHandlers: ((data: string) => void)[];
    resizeHandlers: ((size: { rows: number; cols: number }) => void)[];
    keyHandler: ((event: KeyboardEvent) => boolean) | null;
    disposed: boolean;
  }
  class FakeTerminal implements FakeTerminalShape {
    options: Record<string, unknown>;
    writes: string[] = [];
    /** 与后端默认的 24×80 不同：附着后必须显式把真实尺寸补发给新会话。 */
    rows = 33;
    cols = 121;
    selection = "";
    pasted: string[] = [];
    dataHandlers: ((data: string) => void)[] = [];
    resizeHandlers: ((size: { rows: number; cols: number }) => void)[] = [];
    keyHandler: ((event: KeyboardEvent) => boolean) | null = null;
    disposed = false;
    unicode = { activeVersion: "6" };
    constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options };
      instances.push(this);
    }
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }
    onData(handler: (data: string) => void) {
      this.dataHandlers.push(handler);
    }
    onResize(handler: (size: { rows: number; cols: number }) => void) {
      this.resizeHandlers.push(handler);
    }
    write(data: string) {
      this.writes.push(data);
    }
    paste(data: string) {
      this.pasted.push(data);
    }
    hasSelection() {
      return this.selection.length > 0;
    }
    getSelection() {
      return this.selection;
    }
    clearSelection() {
      this.selection = "";
    }
    selectAll() {}
    clear() {
      this.writes.push("[clear]");
    }
    focus() {}
    dispose() {
      this.disposed = true;
    }
  }
  class FakeAddon {
    fit() {}
    findNext() {
      return true;
    }
    findPrevious() {
      return true;
    }
    clearDecorations() {}
    onContextLoss() {}
    dispose() {}
  }
  const webgls: FakeWebgl[] = [];
  class FakeWebgl extends FakeAddon {
    disposed = false;
    constructor() { super(); webgls.push(this); }
    override dispose() { this.disposed = true; }
  }
  /** 查找插件：记录每次查找的参数，并能像 xterm 一样回报匹配计数。 */
  const searches: FakeSearch[] = [];
  class FakeSearch extends FakeAddon {
    calls: { direction: "next" | "prev"; query: string; options: Record<string, unknown> }[] = [];
    resultHandlers: ((result: { resultIndex: number; resultCount: number }) => void)[] = [];
    found = true;
    constructor() {
      super();
      searches.push(this);
    }
    override findNext(query?: string, options?: Record<string, unknown>) {
      this.calls.push({ direction: "next", query: query ?? "", options: options ?? {} });
      return this.found;
    }
    override findPrevious(query?: string, options?: Record<string, unknown>) {
      this.calls.push({ direction: "prev", query: query ?? "", options: options ?? {} });
      return this.found;
    }
    onDidChangeResults(handler: (result: { resultIndex: number; resultCount: number }) => void) {
      this.resultHandlers.push(handler);
      return { dispose() {} };
    }
    emit(resultIndex: number, resultCount: number) {
      for (const handler of this.resultHandlers) handler({ resultIndex, resultCount });
    }
  }
  return { loadGate: null as Promise<void> | null, instances, searches, webgls, Webgl: FakeWebgl, Terminal: FakeTerminal, Addon: FakeAddon, Search: FakeSearch };
});

vi.mock("@xterm/xterm", async () => {
  await xtermMock.loadGate;
  return { Terminal: xtermMock.Terminal };
});

vi.mock("@xterm/addon-fit", () => ({ FitAddon: xtermMock.Addon }));

vi.mock("@xterm/addon-search", () => ({ SearchAddon: xtermMock.Search }));

vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: xtermMock.Addon }));

vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: xtermMock.Addon }));

vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: xtermMock.Webgl }));

const windowMock = vi.hoisted(() => ({ close: vi.fn() }));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ close: windowMock.close }) }));

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, ((payload: unknown) => void)[]>();
  const api = {
    getSettings: vi.fn(),
    measureProbe: vi.fn(),
    measureSample: vi.fn(),
    measureFinish: vi.fn(),
    measureWait: vi.fn(),
    cancelReads: vi.fn(),
    openRepository: vi.fn(),
    mergeSession: vi.fn(),
    loadDiff: vi.fn(),
    repositoryDirectory: vi.fn(),
    terminalProfiles: vi.fn(),
    terminalList: vi.fn(),
    terminalCreate: vi.fn(),
    terminalAttach: vi.fn(),
    terminalRestart: vi.fn(),
    terminalClose: vi.fn(),
    setTerminalPrefs: vi.fn(),
    terminalWrite: vi.fn(),
    terminalResize: vi.fn(),
    terminateTerminals: vi.fn(),
    openDocumentUrl: vi.fn(),
    // 打开终端与命令面板不应自动触发的 Git 写入/发布接口。
    commitChanges: vi.fn(),
    commitAndPush: vi.fn(),
    pushBranch: vi.fn(),
    pushToRemote: vi.fn(),
    publishBranch: vi.fn(),
    createTag: vi.fn(),
    pushTag: vi.fn(),
    setTheme: vi.fn(),
  };
  const listenEvent = vi.fn(async (name: string, handler: (payload: unknown) => void) => {
    const list = handlers.get(name) ?? [];
    list.push(handler);
    handlers.set(name, list);
    return () => {
      const current = handlers.get(name) ?? [];
      handlers.set(name, current.filter((item) => item !== handler));
    };
  });
  return { api, handlers, listenEvent, pickDirectory: vi.fn(), pickFile: vi.fn() };
});

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";
import TerminalPanel, {
  TERMINAL_CLOSE_REQUESTED_EVENT,
  TERMINAL_EXIT_EVENT,
  TERMINAL_OUTPUT_EVENT,
  terminalEventApplies,
} from "../src/lib/components/TerminalPanel.svelte";
import { formatDroppedPaths, quotePathForShell } from "../src/lib/terminal";

const repoPath = "C:/work/demo";
const otherRepo = "C:/work/other";

function snapshot(overrides: Partial<TerminalSnapshot> = {}): TerminalSnapshot {
  return {
    sessionId: "s1",
    repoPath,
    profile: "pwsh",
    label: "PowerShell",
    shell: "C:/Program Files/PowerShell/7/pwsh.exe",
    cwd: repoPath,
    running: true,
    exitCode: null,
    signal: null,
    seq: 1,
    output: "welcome\r\n$ ",
    ...overrides,
  };
}

/** 模拟后端：按 sessionId 保存快照，create 依次分配 s1、s2…，attach 返回当前快照。 */
let backend: Map<string, TerminalSnapshot>;

let serial: number;

function installBackend() {
  backend = new Map();
  serial = 0;
  mocks.api.terminalList.mockImplementation(async (path: string) =>
    [...backend.values()].filter((item) => item.repoPath === path).map((item) => ({ ...item, output: "" })),
  );
  mocks.api.terminalCreate.mockImplementation(async (path: string, profile: string | null) => {
    serial += 1;
    const created = snapshot({
      sessionId: `s${serial}`,
      repoPath: path,
      cwd: path,
      profile: profile ?? "pwsh",
      label: profile === "cmd" ? "命令提示符" : "PowerShell",
      output: `welcome-${serial}\r\n$ `,
    });
    backend.set(created.sessionId, created);
    return created;
  });
  mocks.api.terminalAttach.mockImplementation(async (id: string) => {
    const found = backend.get(id);
    if (!found) throw { code: "terminal_unknown", message: "终端会话不存在" };
    return found;
  });
  mocks.api.terminalRestart.mockImplementation(async (id: string) => {
    const old = backend.get(id)!;
    serial += 1;
    const fresh = { ...old, sessionId: `s${serial}`, running: true, exitCode: null, seq: 1, output: "fresh\r\n$ " };
    backend.delete(id);
    backend.set(fresh.sessionId, fresh);
    return fresh;
  });
  mocks.api.terminalClose.mockImplementation(async (id: string) => {
    backend.delete(id);
  });
}

function emit(name: string, payload: unknown) {
  for (const handler of [...(mocks.handlers.get(name) ?? [])]) handler(payload);
}

async function renderPanel(props: Partial<{ path: string; open: boolean; theme: "light" | "dark"; fontSize: number; remoteConnectionId: string }> = {}) {
  const onClose = vi.fn();
  const onFontSize = vi.fn();
  const view = render(TerminalPanel, {
    props: { path: repoPath, open: true, theme: "dark", onClose, onFontSize, ...props },
  });
  return { view, onClose, onFontSize };
}

async function waitForTerminal(index = 0) {
  await waitFor(() => expect(xtermMock.instances.length).toBeGreaterThan(index));
  const term = xtermMock.instances[index];
  await waitFor(() => expect(term.writes.length).toBeGreaterThan(0));
  return term;
}

function stateOf() {
  return document.querySelector("[data-terminal-state]")?.getAttribute("data-terminal-state");
}

function tabs() {
  return [...document.querySelectorAll<HTMLElement>("[data-terminal-tab]")];
}

/** happy-dom 不做布局：让每个终端格都占 (0,0)-(800,400)，其它元素保持原样。 */
function stubPaneRect() {
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.hasAttribute("data-terminal-pane")) {
      return { left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON() {} } as DOMRect;
    }
    return original.call(this);
  };
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original;
  };
}

/* ------------------------------------------------------------------ *
 * 外壳：展开终端只打开/附着 PTY，不触发任何 Git 写入；关窗确认走完整取消/确认/失败路径。
 * ------------------------------------------------------------------ */
const branch = {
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
};

function openedRepo() {
  return {
    summary: { name: "demo", path: repoPath },
    generation: 4,
    snapshot: {
      generation: 4,
      branch,
      files: [
        {
          path: "README.md",
          originalPath: null,
          staged: "none" as const,
          unstaged: "modified" as const,
          untracked: false,
          unmerged: false,
        },
      ],
    },
    draft: "",
    watchDegraded: false,
  };
}

function simpleDiff(path: string, staged: boolean) {
  return {
    generation: 4,
    path,
    staged,
    binary: false,
    text: null,
    summary: "1 行上下文。",
    additions: 0,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "s",
    hunks: [],
    lines: [{ kind: "context" as const, text: " line", oldNo: 1, newNo: 1, hunkIndex: 0 }],
    offset: 0,
    totalLines: 1,
  };
}

async function renderShell() {
  mocks.api.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: {
      available: true,
      path: "git",
      version: "2.49.0",
      overridden: false,
      belowBaseline: false,
      message: "Git 2.49.0 可用",
    },
    recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
    settingsWarning: null,
    terminal: { profile: null, fontSize: 13 },
  });
  mocks.api.openRepository.mockResolvedValue(openedRepo());
  mocks.api.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: branch.headOid,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot: openedRepo().snapshot,
  });
  mocks.api.loadDiff.mockImplementation(async (_path: string, relative: string, staged: boolean) => simpleDiff(relative, staged));
  mocks.api.repositoryDirectory.mockResolvedValue({ generation: 4, path: "", entries: [], errors: [] });
  render(App);
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
  await waitFor(() => expect(document.querySelector("[data-terminal-toggle]")).toBeTruthy());
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handlers.clear();
  xtermMock.instances.length = 0;
  xtermMock.searches.length = 0;
  xtermMock.webgls.length = 0;
  localStorage.clear();
  windowMock.close.mockReset();
  windowMock.close.mockResolvedValue(undefined);
  mocks.api.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: {
      available: true,
      path: "git",
      version: "2.49.0",
      overridden: false,
      belowBaseline: false,
      message: "Git 2.49.0 可用",
    },
    recent: [],
    settingsWarning: null,
    terminal: { profile: null, fontSize: 13 },
  });
  mocks.api.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.api.cancelReads.mockResolvedValue(undefined);
  mocks.api.terminalProfiles.mockResolvedValue([
    { id: "pwsh", label: "PowerShell", path: "C:/Program Files/PowerShell/7/pwsh.exe" },
    { id: "cmd", label: "命令提示符", path: "C:/Windows/System32/cmd.exe" },
  ]);
  mocks.api.setTerminalPrefs.mockImplementation(async (prefs: unknown) => prefs);
  mocks.api.terminalWrite.mockResolvedValue(undefined);
  mocks.api.terminalResize.mockResolvedValue(undefined);
  mocks.api.terminateTerminals.mockResolvedValue([]);
  installBackend();
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-terminal-open");
  document.documentElement.style.removeProperty("--terminal-toast-offset");
  vi.useRealTimers();
});

it("终端事件：按会话与序号接收，加载期间补齐，旧回执不进新会话", async () => {
  await runSteps([
    ["只接受当前 sessionId 且序号更大的事件", () => {
      expect(terminalEventApplies("s1", "s1", 2, 1)).toBe(true);
      expect(terminalEventApplies("s1", "s1", 1, 1)).toBe(false);
      expect(terminalEventApplies("s1", "s1", 0, 1)).toBe(false);
      expect(terminalEventApplies("s1", "s2", 9, 1)).toBe(false);
      expect(terminalEventApplies(null, "s1", 2, 1)).toBe(false);
    }],
    ["xterm 加载期间并行附着快照，期间的输出与退出事件按序补齐", async () => {
      let loaded!: () => void;
      xtermMock.loadGate = new Promise<void>((resolve) => { loaded = resolve; });
      try {
        await renderPanel();
        await waitFor(() => expect(mocks.api.terminalAttach).toHaveBeenCalledWith("s1"));
        expect(xtermMock.instances).toHaveLength(0);
        emit(TERMINAL_OUTPUT_EVENT, { sessionId: "s1", seq: 1, data: "duplicate" });
        emit(TERMINAL_OUTPUT_EVENT, { sessionId: "s1", seq: 2, data: "during-load\r\n" });
        emit(TERMINAL_EXIT_EVENT, { sessionId: "s1", seq: 3, exitCode: 0, signal: null });
      } finally {
        loaded();
        xtermMock.loadGate = null;
      }
      const term = await waitForTerminal();
      expect(term.writes).toEqual(["welcome-1\r\n$ ", "during-load\r\n"]);
      await waitFor(() => expect(stateOf()).toBe("exited"));
    }],
    ["首次展开在仓库根目录新建会话；附着快照、丢弃旧序号与其他会话、显示退出码", async () => {
      await renderPanel();
      const term = await waitForTerminal();
      expect(mocks.api.terminalList).toHaveBeenCalledWith(repoPath);
      expect(mocks.api.terminalCreate).toHaveBeenCalledWith(repoPath, null);
      await waitFor(() => expect(term.writes).toContain("welcome-1\r\n$ "));
      await waitFor(() => expect(stateOf()).toBe("running"));
      expect(tabs()).toHaveLength(1);
      expect(tabs()[0].textContent).toContain("PowerShell");

      emit(TERMINAL_OUTPUT_EVENT, { sessionId: "s1", seq: 2, data: "next-line\r\n" });
      await tick();
      expect(term.writes.at(-1)).toBe("next-line\r\n");

      const written = term.writes.length;
      emit(TERMINAL_OUTPUT_EVENT, { sessionId: "s1", seq: 2, data: "duplicate\r\n" });
      emit(TERMINAL_OUTPUT_EVENT, { sessionId: "old-session", seq: 99, data: "other\r\n" });
      await tick();
      expect(term.writes, "快照覆盖的旧事件与其它会话都不能重复写入").toHaveLength(written);

      emit(TERMINAL_EXIT_EVENT, { sessionId: "s1", seq: 3, exitCode: 7, signal: null });
      await waitFor(() => expect(stateOf()).toBe("exited"));
      expect(document.querySelector("[data-terminal-state]")?.textContent).toContain("退出码 7");
      expect(document.querySelector("[data-terminal-exit]")?.textContent).toContain("退出码 7");
      expect(tabs()[0].getAttribute("data-state")).toBe("exited");
      // 退出后输入不再写入，并就地说明；已有输出保留。
      term.dataHandlers[0]("echo ignored\r");
      await waitFor(() => expect(screen.getByText(/终端已退出，无法继续输入/)).toBeTruthy());
      expect(mocks.api.terminalWrite).not.toHaveBeenCalled();
    }],
    ["挂载前到达的输出由附着快照覆盖，快照之后的事件按序补上", async () => {
      let releaseAttach!: () => void;
      mocks.api.terminalAttach.mockImplementationOnce(
        (id: string) =>
          new Promise((resolve) => {
            releaseAttach = () => resolve({ ...backend.get(id)!, seq: 4, output: "early\r\n" });
          }),
      );
      await renderPanel();
      await waitFor(() => expect(mocks.api.terminalAttach).toHaveBeenCalledWith("s1"));
      // 附着返回前到达：seq 4 已在快照里，seq 5 只能在快照之后写入一次。
      emit(TERMINAL_OUTPUT_EVENT, { sessionId: "s1", seq: 4, data: "early\r\n" });
      emit(TERMINAL_OUTPUT_EVENT, { sessionId: "s1", seq: 5, data: "late\r\n" });
      releaseAttach();
      const term = await waitForTerminal();
      await waitFor(() => expect(term.writes).toEqual(["early\r\n", "late\r\n"]));
    }],
    ["SSH 输入按 UTF-8 字节限制积压，写入结果不明时丢弃后续输入", async () => {
      await renderPanel({ path: "ssh://host/srv/demo", remoteConnectionId: "ssh-1" });
      const term = await waitForTerminal();
      let fail!: (reason: unknown) => void;
      mocks.api.terminalWrite.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      term.dataHandlers[0]("a");
      term.dataHandlers[0]("中文");
      term.dataHandlers[0]("🎉".repeat(256 * 1024));
      await screen.findByText(/终端输入队列已满/);
      fail({ code: "terminal_write", message: "写入回执中断。" });
      await screen.findByText(/写入回执中断。 排队的后续输入未发送/);
      expect(mocks.api.terminalWrite.mock.calls).toEqual([["s1", "a"]]);
      term.dataHandlers[0]("新输入");
      expect(mocks.api.terminalWrite.mock.calls[1]).toEqual(["s1", "新输入"]);
    }],
    ["SSH 终端退出并重新启动后，旧回执不能把积压输入送入新会话", async () => {
      await renderPanel({ path: "ssh://host/srv/demo", remoteConnectionId: "ssh-1" });
      const term = await waitForTerminal();
      let finish!: () => void;
      mocks.api.terminalWrite.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
      term.dataHandlers[0]("a");
      term.dataHandlers[0]("\r");
      emit(TERMINAL_EXIT_EVENT, { sessionId: "s1", seq: 2, exitCode: 0, signal: null });
      await waitFor(() => expect(document.querySelector("[data-terminal-restart]")).toBeTruthy());
      await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-terminal-restart]")!);
      const fresh = await waitForTerminal(1);
      fresh.dataHandlers[0]("b");
      finish();
      await tick();
      expect(mocks.api.terminalWrite.mock.calls).toEqual([["s1", "a"], ["s2", "b"]]);
    }],
  ]);
}, 6 * STEP_TIMEOUT);

it("终端路径插入：按终端加引号，插入但不回车", async () => {
  await runSteps([
    ["按终端类型加引号：不需要时保持原样，特殊字符不会被 shell 展开", () => {
      expect(quotePathForShell("C:\\work\\demo\\a.txt", "pwsh")).toBe("C:\\work\\demo\\a.txt");
      expect(quotePathForShell("C:\\Program Files\\it's.txt", "pwsh")).toBe("'C:\\Program Files\\it''s.txt'");
      expect(quotePathForShell("C:\\a $b.txt", "powershell")).toBe("'C:\\a $b.txt'");
      expect(quotePathForShell("C:\\Program Files\\x", "cmd")).toBe('"C:\\Program Files\\x"');
      expect(quotePathForShell("C:\\100%\\x", "cmd")).toBe('"C:\\100%\\x"');
      expect(quotePathForShell("/home/me/src", "bash")).toBe("/home/me/src");
      expect(quotePathForShell("/home/me/it's $x", "zsh")).toBe("'/home/me/it'\\''s $x'");
      expect(quotePathForShell("/home/me/it's", "fish")).toBe("'/home/me/it\\'s'");
    }],
    ["Git Bash 与 WSL 把盘符路径换成各自的写法", () => {
      expect(quotePathForShell("C:\\work\\demo", "git-bash")).toBe("/c/work/demo");
      expect(quotePathForShell("D:\\My Docs\\a.md", "wsl")).toBe("'/mnt/d/My Docs/a.md'");
    }],
    ["多个路径空格连接并补一个尾随空格；空列表不插入任何内容", () => {
      expect(formatDroppedPaths(["/a", "/b c"], "bash")).toBe("/a '/b c' ");
      expect(formatDroppedPaths([], "bash")).toBe("");
    }],
    ["插入路径：等终端附着后按类型加引号插入、不回车；还没有终端时先启动一个", async () => {
      const { view } = await renderPanel();
      const panel = view.component as unknown as { insertPaths: (paths: string[]) => Promise<boolean> };
      const inserted = panel.insertPaths(["C:\\work\\my file.txt"]);
      const term = await waitForTerminal();
      expect(await inserted).toBe(true);
      expect(term.pasted.at(-1)).toBe(formatDroppedPaths(["C:\\work\\my file.txt"], "pwsh"));
      expect(term.pasted.at(-1)).not.toContain("\r");
      expect(await panel.insertPaths([])).toBe(false);
    }],
    ["拖入文件：经过时高亮目标终端，放下按终端类型插入带引号的路径且不回车；终端外交还外壳", async () => {
      const { view } = await renderPanel();
      const term = await waitForTerminal();
      await waitFor(() => expect(stateOf()).toBe("running"));
      const restore = stubPaneRect();
      try {
        const panel = view.component as unknown as {
          dragOver: (x: number, y: number) => boolean;
          dropPaths: (paths: string[], x: number, y: number) => boolean;
        };
        expect(panel.dragOver(50, 50)).toBe(true);
        await waitFor(() => expect(document.querySelector("[data-terminal-drop-hint]")).toBeTruthy());
        expect(panel.dragOver(5000, 5000)).toBe(false);
        await waitFor(() => expect(document.querySelector("[data-terminal-drop-hint]")).toBeNull());

        expect(panel.dropPaths(["C:\\Program Files\\demo", "C:\\work\\a.txt"], 50, 50)).toBe(true);
        expect(term.pasted).toEqual(["'C:\\Program Files\\demo' C:\\work\\a.txt "]);
        expect(document.querySelector("[data-terminal-drop-hint]")).toBeNull();
        expect(panel.dropPaths(["C:\\x"], 5000, 5000), "终端之外的放下由外壳处理").toBe(false);

        // 已退出的终端不插入，就地说明。
        emit(TERMINAL_EXIT_EVENT, { sessionId: "s1", seq: 2, exitCode: 0, signal: null });
        await waitFor(() => expect(stateOf()).toBe("exited"));
        expect(panel.dropPaths(["C:\\y"], 50, 50)).toBe(true);
        expect(term.pasted).toHaveLength(1);
        await waitFor(() => expect(screen.getByText(/终端已退出，无法插入路径/)).toBeTruthy());
      } finally {
        restore();
      }
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("关闭终端：失败保留，切仓保留会话，多窗格与关窗先确认", async () => {
  await runSteps([
    ["关闭失败保留标签页并说明真实错误", async () => {
      await renderPanel();
      await waitForTerminal();
      mocks.api.terminalClose.mockRejectedValueOnce({ code: "terminal_stop", message: "无法确认终端 shell 及其子进程已退出。" });
      await fireEvent.click(tabs()[0].querySelector<HTMLButtonElement>(".terminal-tab-close")!);
      await waitFor(() => expect(screen.getByText("无法确认终端 shell 及其子进程已退出。")).toBeTruthy());
      expect(tabs()).toHaveLength(1);
    }],
    ["切换仓库各自一组终端；切回原仓库重新附着原会话并重放输出", async () => {
      const { view } = await renderPanel();
      await waitForTerminal();

      // 面板开着时切到另一个仓库不会悄悄新建 shell：先停在空状态，由用户决定。
      await view.rerender({ path: otherRepo, open: true, theme: "dark" });
      const create = await screen.findByRole("button", { name: /在此仓库新建终端/ });
      expect(mocks.api.terminalCreate).toHaveBeenCalledTimes(1);
      await fireEvent.click(create);
      await waitFor(() => expect(mocks.api.terminalCreate).toHaveBeenCalledWith(otherRepo, null));
      const other = await waitForTerminal(1);
      await waitFor(() => expect(other.writes).toContain("welcome-2\r\n$ "));
      expect(xtermMock.instances[0].disposed, "离开仓库时卸载画面，会话仍在后端").toBe(true);

      await view.rerender({ path: repoPath, open: true, theme: "dark" });
      const back = await waitForTerminal(2);
      await waitFor(() => expect(back.writes).toContain("welcome-1\r\n$ "));
      expect(mocks.api.terminalCreate, "回到原仓库不新建 shell").toHaveBeenCalledTimes(2);
      expect(mocks.api.terminalAttach.mock.calls.filter(([id]) => id === "s1")).toHaveLength(2);
    }],
    ["启动期间离开仓库，不把迟到的会话数量算给新仓库，也不弹出旧的类型菜单", async () => {
      const counts = vi.fn();
      const view = render(TerminalPanel, { props: {
        path: repoPath, open: true, theme: "dark", onClose: vi.fn(), onCountChange: counts,
      } });
      await waitForTerminal();
      let finish!: (snapshot: TerminalSnapshot) => void;
      let show!: (profiles: unknown[]) => void;
      mocks.api.terminalCreate.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      mocks.api.terminalProfiles.mockReturnValueOnce(new Promise((resolve) => (show = resolve)));
      await fireEvent.click(document.querySelector("[data-terminal-new]")!);
      await fireEvent.click(document.querySelector("[data-terminal-profiles]")!);
      await view.rerender({ path: otherRepo });
      await screen.findByRole("button", { name: /在此仓库新建终端/ });
      show([]);
      finish(snapshot({ sessionId: "other-terminal" }));
      await waitFor(() => expect(counts).toHaveBeenCalledWith(2, repoPath));
      expect(counts).not.toHaveBeenCalledWith(2, otherRepo);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(tabs()).toHaveLength(0);
    }],
    ["关闭包含两个窗格的标签先确认，取消保持完整，再次确认只关闭原会话", async () => {
      const { onClose } = await renderPanel();
      await waitForTerminal();
      await fireEvent.click(document.querySelector("[data-terminal-split]")!);
      await waitForTerminal(1);
      const close = tabs()[0].querySelector(".terminal-tab-close")!;
      await fireEvent.click(close);
      const prompt = await screen.findByRole("dialog", { name: "关闭多个终端" });
      const cancel = within(prompt).getByRole("button", { name: "取消" });
      await waitFor(() => expect(document.activeElement).toBe(cancel));
      await fireEvent.click(cancel);
      expect(mocks.api.terminalClose).not.toHaveBeenCalled();
      await fireEvent.click(close);
      await fireEvent.click(await screen.findByRole("button", { name: "结束 2 个终端" }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(mocks.api.terminalClose.mock.calls.map(([id]) => id)).toEqual(["s1", "s2"]);
    }],
    ["关窗取消保持进程；确认先等待终止成功再关闭；失败保留对话框与错误", async () => {
      await renderShell();
      await waitFor(() => expect(mocks.handlers.has(TERMINAL_CLOSE_REQUESTED_EVENT)).toBe(true));
      const sessions = [{ sessionId: "s1", repoPath }];

      emit(TERMINAL_CLOSE_REQUESTED_EVENT, { sessions });
      const dialog = await screen.findByRole("dialog", { name: /结束终端并关闭应用/ });
      expect(within(dialog).getByText(repoPath)).toBeTruthy();
      await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: /结束终端并关闭应用/ })).toBeNull());
      expect(mocks.api.terminateTerminals).not.toHaveBeenCalled();
      expect(windowMock.close).not.toHaveBeenCalled();

      mocks.api.terminateTerminals.mockRejectedValueOnce({ code: "terminal_stop", message: "部分终端未能终止：无法确认 shell 已退出。" });
      emit(TERMINAL_CLOSE_REQUESTED_EVENT, { sessions });
      const failed = await screen.findByRole("dialog", { name: /结束终端并关闭应用/ });
      await fireEvent.click(within(failed).getByRole("button", { name: "结束终端并关闭" }));
      await waitFor(() => expect(screen.getByText("部分终端未能终止：无法确认 shell 已退出。")).toBeTruthy());
      expect(screen.getByRole("dialog", { name: /结束终端并关闭应用/ })).toBeTruthy();
      expect(windowMock.close).not.toHaveBeenCalled();

      emit(TERMINAL_CLOSE_REQUESTED_EVENT, { sessions });
      const confirmed = await screen.findByRole("dialog", { name: /结束终端并关闭应用/ });
      await fireEvent.click(within(confirmed).getByRole("button", { name: "结束终端并关闭" }));
      await waitFor(() => expect(windowMock.close).toHaveBeenCalled());
      expect(mocks.api.terminateTerminals.mock.invocationCallOrder.at(-1)).toBeLessThan(
        windowMock.close.mock.invocationCallOrder[0],
      );
    }],
    ["终止进行中再次收到原生关窗请求不会重置忙碌状态", async () => {
      await renderShell();
      await waitFor(() => expect(mocks.handlers.has(TERMINAL_CLOSE_REQUESTED_EVENT)).toBe(true));
      const sessions = [{ sessionId: "s1", repoPath }];
      let resolveTerminate!: (value: typeof sessions) => void;
      mocks.api.terminateTerminals.mockImplementationOnce(
        () => new Promise<typeof sessions>((resolve) => {
          resolveTerminate = resolve;
        }),
      );

      emit(TERMINAL_CLOSE_REQUESTED_EVENT, { sessions });
      const dialog = await screen.findByRole("dialog", { name: /结束终端并关闭应用/ });
      const confirm = within(dialog).getByRole("button", { name: "结束终端并关闭" }) as HTMLButtonElement;
      await fireEvent.click(confirm);
      await waitFor(() => expect(confirm.disabled).toBe(true));
      expect(confirm.getAttribute("aria-busy")).toBe("true");

      emit(TERMINAL_CLOSE_REQUESTED_EVENT, { sessions });
      await tick();
      expect(confirm.disabled).toBe(true);
      expect(confirm.getAttribute("aria-busy")).toBe("true");
      expect(windowMock.close).not.toHaveBeenCalled();

      resolveTerminate([]);
      await waitFor(() => expect(windowMock.close).toHaveBeenCalled());
    }],
  ]);
}, 6 * STEP_TIMEOUT);
