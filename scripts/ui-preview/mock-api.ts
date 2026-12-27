import { captureClioraReview, recordClioraCommit, type ClioraReviewSource, type ClioraSourceSnapshot } from "../../src/lib/cliora-review.svelte";
import type { Projects, WorkspacePreview, WorkspaceManifest, WorkspaceCandidate } from "../../src/lib/workspaces";
// 仅用于浏览器里预览界面（npm run preview:ui）。不会进入 Tauri 构建，也不代表真实 Git 行为。
import type {
  AutolinkRule,
  BisectState,
  ChangelogOptions,
  ChangelogProgress,
  ChangelogTarget,
  DiffAlgorithm,
  DiscardBackup,
  IdentityProfilesState,
  IgnoreFileKind,
  BisectVerdict,
  BranchRecord,
  CliLaunchRequest,
  DiffLine,
  DiffResponse,
  ExternalToolsConfig,
  FileChange,
  GitActivityEntry,
  GitConfigEntry,
  HistoryCommit,
  HistoryMenuMode,
  KeybindingOverrides,
  OpenedRepository,
  PatchExportSource,
  PreviewSources,
  RestoreCommitFileMode,
  StatusSnapshot,
  SwitchWithStashMode,
  TagRecord,
  TagSortOrder,
  TerminalSnapshot,
  Theme,
} from "../../src/lib/types";
import { createTextDiff } from "../../src/lib/diff";

/** 预览 mock 的自我标识：健康端点和回归测试靠它确认浏览器拿到的是 mock，而不是真实 Tauri api。 */
export const UI_PREVIEW_MOCK = true;

/* 预览里终端固定走 DOM 渲染器：场景断言靠 DOM 文本核对输出与回显，headless Chrome 的
   SwiftShader WebGL 会让 .xterm-rows 为空。真实 Tauri 窗口没有这个标记，仍按可用性用 WebGL。 */
(window as unknown as { __uiPreviewDomTerminal?: boolean }).__uiPreviewDomTerminal = true;
import { sampleFor } from "./samples";
import {
  mockContentSearch,
  mockCopyEntry,
  mockCreateEntry,
  mockDeleteEntry,
  mockDirectory,
  mockDocument,
  mockDocumentResource,
  mockEditSave,
  mockEditSnapshot,
  mockFileBlame,
  mockFilePage,
  mockMoveEntry,
  mockPathSearch,
} from "./mock-files";

const wait = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));
const now = Math.floor(Date.now() / 1000);

/**
 * 进入预览 mock 平时到不了的状态：?switch=fail 让切换分支失败，?diff=paged 让差异续读挂住 8 秒，
 * ?git=missing / ?git=old 模拟 Git 缺失或低于基线，?recent=empty 清空最近仓库，?recent=many 模拟 500 个最近仓库。
 * ?conflict=none 或 ?commit=error / push 提供无冲突、可以提交的暂存区。
 * ?conflict=modify-delete 把 .css 冲突换成 200 行的修改/删除冲突，?eol=crlf 把冲突文本换成 CRLF，
 * 写回的内容记在 window.__resolved，用来在真实 textarea 上核对字节；window.__mergePreviews 记预检次数。
 * ?doc=error / ?doc=large / ?doc=stale 切换只读文档读取的失败、超限与过期分支；
 * ?commitdoc=1 给提交详情补一个 README.md，用来走「历史差异 → 阅读文档」入口（默认数据不变）。
 * ?remote=unchecked / ?remote=stale 让远程核对状态停在「从未核对」或「缓存已过期」：
 * 折叠状态的同步按钮必须自己写明这件事，不能把缓存计数当成刚刚验证过的远程状态（R3）。
 * ?commit=error 让本地提交被钩子拒绝，?commit=push 让本地提交成功、推送失败；
 * 两者的失败文本都足够长，用来核对提交区的「展开」换行读全与「只重试推送」（R3/R6）。
 * ?task=error / ?task=empty 让任务范围读取失败或成功但为空；?worktree=stale / ?worktree=error
 * 让工作区总览出现「远程过期」的一项或整批失败；?history=hang 让最新的两条提交详情永不返回
 * （复现「旧批次挂住、换选择还要能读」），?history=detail-error 让多选详情全部失败。
 * 轻量编辑：?edit=conflict 让保存一律返回 edit_conflict（草稿保留），?edit=fail 让保存写入失败，
 * ?edit=mixed 让编辑快照判为混合行尾只读。保存成功只改写 mock 内存，不代表真实文件写入。
 * 审查（cliora）：?cliora=1 / nobase / multi 由 mock-deep-link 给出一条、无起点或两条审查链接；
 * ?feedback=fail 让意见交接准备失败，?return=unknown 让返回时工作区状态如实为 unknown。
 * 来源快照带 acceptedAt（只在接受时记录）；提交成功后按当前来源记一个待复核的提交结果，
 * 与 src/lib/api.ts 的包装一致。全部只是浏览器 mock，不代表原生协议、真实 Git 或 Cliora。
 */
const previewParams = new URLSearchParams(location.search);
const healthyGit = { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" };
const previewGit = {
  missing: { available: false, path: null, version: null, overridden: false, belowBaseline: false, message: "没有找到 Git，请安装后重新检测" },
  old: { available: true, path: "/usr/bin/git", version: "2.30.1", overridden: false, belowBaseline: true, message: "Git 2.30.1 低于 2.48 基线，请升级" },
}[previewParams.get("git") ?? ""] ?? healthyGit;

let generation = 1;
let theme: Theme = previewParams.get("theme") === "light" ? "light" : (localStorage.getItem("preview-theme") as Theme) || "dark";
// 「创建 MR / PR」默认关闭；?changeRequests=on 用来预览启用后的设置状态。
// 这里只保存 mock 内存值，不代表原生持久化。
let changeRequestsEnabled = previewParams.get("changeRequests") === "on";
// 左栏标签视图与真实后端一致默认开启（R7）；?tagsView=off 预览设置里显式关闭后的状态，设置里切换后保留在 mock 内存。
let tagsView = previewParams.get("tagsView") !== "off";
// 顶部标题栏后退 / 前进箭头导航默认关闭；?titlebarNavigation=on 预览开启状态。
let titlebarNavigation = previewParams.get("titlebarNavigation") === "on";
// 实验性新工作台架构默认关闭（R2）；?experimentalWorkbench=on 预览开启状态。
let experimentalWorkbench = previewParams.get("experimentalWorkbench") === "on";
let tagSort: TagSortOrder = previewParams.get("tagSort") === "version" ? "version" : "time";
let historyMenuMode: HistoryMenuMode = previewParams.get("historyMenuMode") === "flat" ? "flat" : "nested";
/**
 * 创建流程的预览场景：?changeRequests=on 打开开关后，再用 ?changeRequest= 选一种结果。
 * ready（默认）直接进表单，choice 先选远程，token 显示未配置令牌，
 * created / fallback 分别预览平台创建成功与网页回退，error / unknown 预览普通失败与结果未知。
 * 这些只是前端状态，平台请求、钥匙串和系统浏览器都没有真的发生。
 */
const changeRequestScenario = previewParams.get("changeRequest") ?? "ready";
let changeRequestToken = changeRequestScenario !== "token";
/** 设置里记住的自建 GitLab 实例：预览给一条样例，便于看列表与删除确认。 */
let gitlabInstances = [
  { host: "git.dev.example.com", url: "http://git.dev.example.com", savedAtMs: Date.now() - 86_400_000 * 3, tokenConfigured: true },
];
let recent = [
  { name: "twiglane", path: "C:/Users/dev/project/twiglane", openedAtMs: Date.now() },
  { name: "design-system", path: "C:/Users/dev/work/design-system", openedAtMs: Date.now() - 1000 },
  { name: "api-gateway", path: "D:/code/backend/api-gateway", openedAtMs: Date.now() - 2000 },
  { name: "demo", path: "/work/alpha/demo", openedAtMs: Date.now() - 3000 },
  { name: "demo", path: "/work/beta/demo", openedAtMs: Date.now() - 4000 },
];
if (previewParams.get("recent") === "empty") recent = [];
if (previewParams.get("recent") === "many") {
  // 每 50 个有一组同名仓库，路径够长才能看出完整路径折行。
  for (let index = recent.length; index < 500; index += 1) {
    const name = index % 50 === 0 ? "demo" : `repo-${String(index).padStart(3, "0")}`;
    const group = index % 50 === 0 ? `clients/${index}/a-rather-long-directory-name/that-keeps-going/and-going/for-a-while` : `group-${index % 7}`;
    recent.push({ name, path: `/work/${group}/${name}`, openedAtMs: Date.now() - index * 1000 });
  }
}

function file(path: string, staged: FileChange["staged"], unstaged: FileChange["unstaged"], extra: Partial<FileChange> = {}): FileChange {
  return { path, originalPath: null, staged, unstaged, untracked: false, unmerged: false, ...extra };
}

let files: FileChange[] = [
  file("src/App.svelte", "none", "modified"),
  file("src/app.css", "modified", "modified"),
  file("src/lib/components/Icon.svelte", "none", "none", { untracked: true }),
  file("src/lib/legacy/old-panel.ts", "none", "deleted"),
  file("README.md", "modified", "none"),
  file("docs/guide/getting-started.md", "renamed", "none", { originalPath: "docs/start.md" }),
  file("public/logo.png", "none", "modified", { unstagedLines: { additions: null, deletions: null, oldSize: 18_432, newSize: 21_870 } }),
  file("src-tauri/src/repo.rs", "none", "modified"),
  file("scripts/config.py", "none", "modified"),
  file("docs/fixtures/rows.txt", "none", "modified"),
  file("src/lib/merge.ts", "unmerged", "unmerged", { unmerged: true }),
  file("src/styles/theme.css", "unmerged", "unmerged", { unmerged: true }),
  file("public/hero.png", "unmerged", "unmerged", { unmerged: true }),
];

if (previewParams.get("merge") !== "conflict" &&
    (previewParams.get("conflict") === "none" || ["error", "push"].includes(previewParams.get("commit") ?? ""))) {
  files = files.filter((item) => !item.unmerged);
}

if (previewParams.get("changes") === "many") {
  files = Array.from({ length: 2000 }, (_, index) =>
    file("src/list/row-" + String(index + 1).padStart(4, "0") + ".ts", "none", "modified"));
}

/**
 * 预览用的大冲突文件：约 2 万行、9 处冲突，覆盖逐处处理的各种形态——
 * 多行改写、两侧相同（简单冲突）、仅空白不同、带共同祖先（diff3）且一侧未改动、
 * 超长行、文件末尾的冲突。ours/theirs 是两侧完整版本，result 是带标记的工作区文件。
 */
function bigConflict(): { ours: string; theirs: string; result: string } {
  const ours: string[] = [];
  const theirs: string[] = [];
  const result: string[] = [];
  const common = (count: number, seed: number) => {
    for (let index = 0; index < count; index += 1) {
      const line =
        index % 9 === 0
          ? ""
          : index === 2 && seed === 0
            ? `  // ${"未冲突的超长行：确认结果预览也能滚到行尾，".repeat(16)}CTX-END`
            : `  const value${seed}_${index} = compute("merge.ts", ${seed}, ${index});`;
      ours.push(line);
      theirs.push(line);
      result.push(line);
    }
  };
  const conflict = (a: string[], b: string[], base: string[] | null = null) => {
    ours.push(...a);
    theirs.push(...b);
    result.push("<<<<<<< HEAD", ...a);
    if (base) result.push("||||||| merged common ancestors", ...base);
    result.push("=======", ...b, ">>>>>>> main");
  };
  result.push("// merge.ts —— 预览数据");
  ours.push("// merge.ts —— 预览数据");
  theirs.push("// merge.ts —— 预览数据");
  common(40, 0);
  conflict(
    ["export function createView(options: ViewOptions) {", '  const mode = "workspace";', "  const size = 12;", '  const sidebar = "expanded";', `  // 当前：${"这一侧的中文长行短一些，".repeat(14)}OURS-END`],
    ["export function createView(options: ViewOptions, extra?: ViewExtra) {", '  const mode = "review";', "  const size = 14;", '  const sidebar = "compact";', "  const density = extra?.density ?? 1;", `  // 来源：${"这一侧的中文长行更长一些，用来确认两栏按较宽的一栏计算行程，".repeat(10)}THEIRS-END`],
  );
  common(2400, 1);
  conflict(['import { render } from "./render";'], ['import { render } from "./render";']);
  common(3100, 2);
  conflict(["    return  { ok: true, value };"], ["    return { ok: true, value };"]);
  common(1800, 3);
  conflict(
    ["  retries: 3,", "  timeoutMs: 5000,"],
    ["  retries: 5,", "  timeoutMs: 5000,", "  backoff: \"exponential\","],
    ["  retries: 3,", "  timeoutMs: 5000,"],
  );
  common(4200, 4);
  conflict(
    ['  logger.info("merge finished", { files: result.files.length, conflicts: result.conflicts.length, durationMs: Date.now() - started, source: options.source, target: options.target });'],
    ['  logger.debug("merge finished", { files: result.files.length, conflicts: result.conflicts.length, durationMs: performance.now() - started, source: options.source, target: options.target, strategy: options.strategy });'],
  );
  common(2600, 5);
  conflict(
    ["function resolveAll(entries: Entry[]) {", "  for (const entry of entries) {", "    apply(entry);", "  }", "}"],
    ["async function resolveAll(entries: Entry[], signal: AbortSignal) {", "  for (const entry of entries) {", "    if (signal.aborted) return;", "    await apply(entry);", "  }", "}"],
  );
  common(3300, 6);
  conflict(["export const VERSION = \"2.3.0\";"], ["export const VERSION = \"2.4.0-beta.1\";"], ["export const VERSION = \"2.2.0\";"]);
  common(1500, 7);
  conflict(["  // 合并完成后刷新缓存", "  cache.clear();"], ["  // 合并完成后只失效相关条目", "  cache.invalidate(result.paths);"]);
  common(12, 8);
  conflict(["export default createView;"], ["export default createView;", "export { resolveAll };"]);
  const join = (lines: string[]) => `${lines.join("\n")}\n`;
  return { ours: join(ours), theirs: join(theirs), result: join(result) };
}
const BIG_CONFLICT = bigConflict();

/*
 * 默认数据是「刚核对过远程」；?remote=unchecked 表示从未核对（没有可信时间），
 * ?remote=stale 表示上一次核对已经过期。两者都必须保留原来的计数，界面要说明计数只是记录的对比。
 */
const remoteMode = previewParams.get("remote");
const branch = {
  name: "feature/modern-ui",
  detached: false,
  unborn: false,
  headOid: "8f3c2a1d9b7e6f5a4c3b2a1908f7e6d5c4b3a291",
  upstream: "origin/feature/modern-ui",
  ahead: 2,
  behind: 1,
  liveRemoteChecked: remoteMode !== "unchecked" && remoteMode !== "stale",
  remoteCheckedAtMs: remoteMode === "unchecked"
    ? null
    : remoteMode === "stale"
      ? Date.now() - 3 * 60 * 60_000
      : Date.now() - 60_000,
  remoteCheckStale: remoteMode === "stale",
};

/** ?commit=error / ?commit=push 共用的长失败说明：超过提交区单行阈值，必须能展开读全。 */
const COMMIT_FAILURE = "pre-commit 钩子拒绝提交：scripts/check-commit-msg.mjs 报告提交说明首行超过 72 个字符（实际 96 个），"
  + "并且 tools/lint 与 src/styles/tokens.css 的检查没有通过。请修改说明或修复上述检查后重试；草稿与已暂存内容都还在。";
const PUSH_FAILURE = "无法连接到远程 origin：fatal: unable to access 'https://github.com/example/twiglane.git/': "
  + "Failed to connect to github.com port 443 after 21008 ms: Couldn't connect to server。"
  + "远程可能不可达或需要代理；本地提交已经完成，重试只会再次推送，不会创建第二个提交。";

function snapshot(): StatusSnapshot {
  return { generation, branch: { ...branch }, files: files.map((item) => ({ ...item })) };
}

const commitDrafts = new Map<string, string>();
function opened(path: string): OpenedRepository {
  const name = path.split(/[\\/]/).pop() ?? path;
  return { summary: { name, path }, generation, snapshot: snapshot(), draft: commitDrafts.get(path) ?? "", watchDegraded: false };
}

/** R7 预览用位图样本（带透明边，便于在棋盘格、并排、卷帘与透明叠图下观察像素与尺寸差异）。 */
const MOCK_LOGO_OLD_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHElEQVR4nGNgGDQgOe3jf1LwqAGjBgxXAwYMAADobYggsMPUowAAAABJRU5ErkJggg==";
const MOCK_LOGO_NEW_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAYAAADgdz34AAAAaUlEQVR4nGNgGAWkAH+3p/+pgYe2BRZ7f9DOApDhNLMAZjhNLEA2nOoWoBtOVQuwGU41C3AZThUL8BlOsQWEDKfIAmIMJ9sCYg0nywJSDCfZAlINJ8kCcgwn2gJyDSfKAkoMx2vBKMAGAFt3XmpZLcPJAAAAAElFTkSuQmCC";

/** 与原生 changes/history 同一形状的 Markdown 前后版本来源：非 Markdown 不给。 */
function markdownSides(repo: string, path: string, oldPath: string, staged: boolean, oldRevision = ""): PreviewSources | undefined {
  if (!/\.(md|markdown|mdown|rmd)$/i.test(path)) return undefined;
  return {
    repository: repo,
    old: { revision: oldRevision || (staged ? "HEAD" : "index"), path: oldPath },
    new: { revision: staged ? "index" : "worktree", path },
  };
}

/** 与原生 changes/history/compare 同一形状的图片前后版本来源（R7）。 */
function imageSides(
  repo: string,
  path: string,
  oldPath: string,
  staged: boolean,
  oldRevision?: string,
  newRevision?: string,
): PreviewSources | undefined {
  if (!/\.(png|jpe?g|webp|gif|bmp|ico|svg)$/i.test(path)) return undefined;
  return {
    repository: repo,
    old: { revision: oldRevision ?? (staged ? "HEAD" : "index"), path: oldPath },
    new: { revision: newRevision ?? (staged ? "index:new" : "worktree"), path },
  };
}

function diffFor(path: string, staged: boolean, repo = recent[0]?.path ?? "C:/Users/dev/project/twiglane", oldRevision?: string, newRevision?: string): DiffResponse {
  if (path.endsWith(".png")) {
    return {
      generation,
      path,
      staged,
      binary: true,
      text: null,
      summary: "二进制文件有变化：18 KB → 21 KB。",
      additions: 0,
      deletions: 0,
      complete: true,
      truncated: false,
      snapshot: "s",
      hunks: [],
      lines: [],
      offset: 0,
      totalLines: 0,
      oldSize: 18_432,
      newSize: 21_870,
      preview: imageSides(repo, path, path, staged, oldRevision, newRevision),
    };
  }
  // 有多语言样本的文件用真实感代码，便于看语法高亮与行内改动标记；其余沿用 90 行的长夹具。
  const sample = sampleFor(path);
  if (sample) {
    const diff = createTextDiff(path, sample.before, sample.after, generation);
    const sampleHunks = diff.lines
      .map((line, start) => ({ line, start }))
      .filter(({ line }) => line.kind === "hunk")
      .map(({ line, start }, hunkIndex, all) => ({
        index: hunkIndex,
        header: line.text,
        complete: true,
        stageable: true,
        startLine: start,
        lineCount: (all[hunkIndex + 1]?.start ?? diff.lines.length) - start,
      }));
    let current = -1;
    const lines = diff.lines.map((line) => {
      if (line.kind === "hunk") current += 1;
      return { ...line, hunkIndex: current };
    });
    return { ...diff, staged, hunks: sampleHunks, lines, totalLines: lines.length, snapshot: `sample-${path}` };
  }
  const lines: DiffLine[] = [];
  const hunks = [];
  const name = path.split("/").pop() ?? path;
  let index = 0;
  // 9 段 × 10 行 = 90 行：R3 要求 1280×840 下差异视口完整可见 ≥40 行，
  // 夹具必须多于该阈值，才能在预览里直接数 [data-diff-row]，而不是靠容量推算。
  for (let h = 0; h < 9; h += 1) {
    const start = lines.length;
    const base = h * 40 + 10;
    lines.push({ kind: "hunk", text: `@@ -${base},8 +${base},9 @@ ${path} · section${h}`, oldNo: null, newNo: null, hunkIndex: index });
    for (let i = 0; i < 3; i += 1) lines.push({ kind: "context", text: `   const value${i} = compute("${name}", ${i});`, oldNo: base + i, newNo: base + i, hunkIndex: index });
    // 第一段带超长行（含中文），预览里用来核对横向滚动能到行尾。
    if (h === 0) lines[lines.length - 1].text = `   // ${"长行样本：确认中文全角字符也能滚到行尾，".repeat(16)}CJK-END`;
    lines.push({ kind: "del", text: `-  return legacyRender("${path}", value0);`, oldNo: base + 3, newNo: null, hunkIndex: index });
    lines.push({ kind: "add", text: `+  const view = render("${path}", { theme: "modern" });`, oldNo: null, newNo: base + 3, hunkIndex: index });
    lines.push({ kind: "add", text: `+  return view.mount("${name}");`, oldNo: null, newNo: base + 4, hunkIndex: index });
    for (let i = 0; i < 3; i += 1) lines.push({ kind: "context", text: `   const context${i} = normalize(value${i}, "${name}");`, oldNo: base + 4 + i, newNo: base + 5 + i, hunkIndex: index });
    hunks.push({ index, header: lines[start].text, complete: true, stageable: h < 8, startLine: start, lineCount: lines.length - start });
    index += 1;
  }
  return {
    generation, path, staged, binary: false, text: null,
    summary: "新增 18 行，删除 9 行。", additions: 18, deletions: 9, complete: true, truncated: false,
    snapshot: "snap", hunks, lines, offset: 0, totalLines: lines.length,
  };
}

/** ?task=long 的新增文件：行数取文件名里的规模（workflow.yaml 288 行，其余几十行）。 */
function addedDiff(path: string): DiffResponse {
  const count = path.endsWith("workflow.yaml") ? 288 : path.includes("T1-") || path.includes("T3-") || path.includes("T5-") ? 1 : 40 + (path.length % 30);
  const lines: DiffLine[] = [{ kind: "hunk", text: `@@ -0,0 +1,${count} @@`, oldNo: null, newNo: null, hunkIndex: 0 }];
  for (let i = 1; i <= count; i += 1) lines.push({ kind: "add", text: `+  key_${i}: "value ${i} of ${path.split("/").pop()}"`, oldNo: null, newNo: i, hunkIndex: 0 });
  return {
    generation, path, staged: false, binary: false, text: null,
    summary: `新增 ${count} 行。`, additions: count, deletions: 0, complete: true, truncated: false,
    snapshot: `added-${path}`, hunks: [{ index: 0, header: lines[0].text, complete: true, stageable: true, startLine: 0, lineCount: lines.length }],
    lines, offset: 0, totalLines: lines.length,
  };
}

/** 真实后端的差异带 Git 文件头（diff --git / index / --- / +++），预览也带上，界面负责隐藏。 */
function withHeaders(diff: DiffResponse): DiffResponse {
  if (diff.binary) return diff;
  const head: DiffLine[] = [
    { kind: "meta", text: `diff --git a/${diff.path} b/${diff.path}`, oldNo: null, newNo: null, hunkIndex: null },
    { kind: "meta", text: "index 833f1f8..b476ae7 100644", oldNo: null, newNo: null, hunkIndex: null },
    { kind: "meta", text: `--- a/${diff.path}`, oldNo: null, newNo: null, hunkIndex: null },
    { kind: "meta", text: `+++ b/${diff.path}`, oldNo: null, newNo: null, hunkIndex: null },
  ];
  return {
    ...diff,
    lines: [...head, ...diff.lines],
    hunks: diff.hunks.map((hunk) => ({ ...hunk, startLine: hunk.startLine + head.length })),
    totalLines: diff.totalLines + head.length,
  };
}

const authors = ["林知远", "Ada Lovelace", "陈一鸣", "Grace Hopper", "周小满"];
// ?commits=conventional：约定式提交样例，用来看历史列表的前缀着色与长英文说明的省略。
const summaries = previewParams.get("commits") === "conventional" ? [
  "fix(ui): sync font cache rev across windows, align density padding/heights, promote density tokens",
  "feat(ui): decouple adaptive screen density from text scale, add terminal padding and font cache",
  "fix(mcp): harden ExternalMcpClient teardown, bare-token redaction, stdio exit wait and incremental SSE",
  "refactor(sync)!: reuse full unseal candidate fallback when preserving local secrets",
  "docs: 补充安装与运行说明",
  "Merge branch 'feature/history' into main",
  "chore: 发布 0.3.95",
] : [
  "重做界面：现代化布局与深色模式",
  "修复合并冲突后状态未刷新",
  "提交区支持草稿自动保存",
  "优化长差异的虚拟滚动性能",
  "新增分支搜索与远程分支删除确认",
  "Merge branch 'feature/history' into main",
  "文档：补充安装与运行说明",
];
const commitOid = (i: number) => (i.toString(16).padStart(4, "0") + "a9c3e1f2b4d6".repeat(4)).slice(0, 40);
/* 父提交指向真实存在的下一条提交，拓扑才是连起来的一条主线；第 5 条是合并提交，
   第二父提交落在后面第 8 条，画出一段并行分支后汇回主线。最后一条超出一页的父提交按结果外处理。 */
const commits: HistoryCommit[] = Array.from({ length: 60 }, (_, i) => ({
  oid: commitOid(i),
  parents: i === 5 ? [commitOid(6), commitOid(8)] : [commitOid(i + 1)],
  summary: summaries[i % summaries.length],
  authorName: authors[i % authors.length],
  authorEmail: "dev@example.com",
  authoredAt: now - i * 5400 - 300,
  labels:
    i === 0
      ? [{ name: "feature/modern-ui", kind: "branch", current: true }, { name: "origin/feature/modern-ui", kind: "remote", current: false }]
      : [],
}));

const brief = (commit: HistoryCommit) => ({ oid: commit.oid, summary: commit.summary, authorName: commit.authorName, authoredAt: commit.authoredAt });

/** 操作记录样例：覆盖常见动作；?reflog=blocked 让恢复预览因未提交改动而不可恢复。 */
const mockReflog = [
  { action: "commit", message: "commit: 重做界面：现代化布局与深色模式", at: 0 },
  { action: "rebase", message: "rebase (finish): returning to refs/heads/feature/modern-ui", at: 1 },
  { action: "rebase", message: "rebase (pick): 提交区支持草稿自动保存", at: 2 },
  { action: "checkout", message: "checkout: moving from main to feature/modern-ui", at: 3 },
  { action: "pull", message: "pull: Fast-forward", at: 4 },
  { action: "reset", message: "reset: moving to HEAD~1", at: 5 },
  { action: "amend", message: "commit (amend): 优化长差异的虚拟滚动性能", at: 6 },
  { action: "merge", message: "merge feature/history: Merge made by the 'ort' strategy.", at: 7 },
  { action: "cherry-pick", message: "cherry-pick: 新增分支搜索与远程分支删除确认", at: 8 },
  { action: "branch", message: "branch: Created from HEAD", at: 9 },
  { action: "clone", message: "clone: from https://github.com/sakullla/twiglane.git", at: 10 },
].map((entry, index) => ({
  index,
  oid: commitOid(entry.at),
  action: entry.action,
  message: entry.message,
  at: now - index * 3700 - 60,
  summary: commits[entry.at].summary,
}));

/**
 * 标签样例：按版本从新到旧排列（与后端 -version:refname 一致），覆盖轻量、附注（含多行、超过 6 行的正文）与签名三种。
 * 轻量标签的 message 为空、createdAt 为提交时间；附注标签的 createdAt 为打标签时间。
 * 最后一个（v0.1.0）没有上一个标签，区间从仓库起点算起。
 */
function mockTag(
  name: string,
  at: number,
  annotation: { message: string; body?: string; signed?: boolean; tagger?: string; delay?: number } | null,
): TagRecord {
  const commit = commits[at];
  const committedAt = commit.authoredAt;
  const taggedAt = annotation ? committedAt + (annotation.delay ?? 1800) : null;
  return {
    name,
    targetOid: commit.oid,
    message: annotation?.message ?? "",
    createdAt: taggedAt ?? committedAt,
    annotated: annotation !== null,
    signed: annotation?.signed ?? false,
    tagger: annotation ? (annotation.tagger ?? "林一帆") : null,
    taggedAt,
    body: annotation?.body ?? "",
    commitSubject: commit.summary,
    commitAuthor: commit.authorName,
    committedAt,
  };
}

let mockTags: TagRecord[] = [
  mockTag("v0.3.0-dev", 0, null),
  mockTag("v0.3.0-alpha.1", 1, { message: "0.3 预览：标签视图", body: "仅供内部试用。", delay: 600 }),
  mockTag("v0.2.3", 2, {
    message: "0.2.3 修复版",
    body: "修复：\n- 合并后状态未刷新\n- 长路径截断位置错误",
    signed: true,
  }),
  mockTag("v0.2.2", 5, null),
  mockTag("v0.2.1", 7, {
    message: "0.2.1 稳定版",
    body: [
      "新增：",
      "- 分支搜索与远程分支删除确认",
      "- 长差异虚拟滚动",
      "- 提交区草稿自动保存",
      "",
      "修复：",
      "- 深色模式下的对比度问题",
      "- 窗口缩放后布局错位",
      "",
      "已知问题：大仓库首次打开较慢。",
    ].join("\n"),
    tagger: "周子墓",
  }),
  // 与 git -version:refname（未配置 versionsort.suffix）一致：v0.2.0-rc.1 排在 v0.2.0 前面。
  mockTag("v0.2.0-rc.1", 12, { message: "现代化工作区候选版本" }),
  mockTag("v0.2.0", 9, { message: "0.2.0 正式版", body: "现代化工作区正式发布。\n感谢所有参与测试的同学。", signed: true }),
  mockTag("v0.1.5", 15, null),
  mockTag("v0.1.4", 18, { message: "0.1.4 维护版" }),
  mockTag("v0.1.3", 22, { message: "0.1.3 维护版", body: "只包含缺陷修复。" }),
  mockTag("v0.1.2", 26, null),
  mockTag("v0.1.1", 30, { message: "0.1.1 维护版", tagger: "周子墓" }),
  mockTag("v0.1.0", 35, { message: "首个公开测试版本", body: "第一次对外发布。" }),
];

// 初始顺序与新建/删除后的排序规则保持一致，避免预览中「上一个标签」随操作变化。
sortMockTags();

// 历史里的标签标记与标签样例一致。
for (const tag of mockTags) {
  commits.find((commit) => commit.oid === tag.targetOid)?.labels.push({ name: tag.name, kind: "tag", current: false });
}

/** 标签列表的顺序：版本从新到旧（数字段按数值比较），接近后端的 -version:refname。 */
function sortMockTags(): void {
  mockTags.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
}

const branches: BranchRecord[] = [
  { name: "feature/modern-ui", remote: false, current: true, upstream: "origin/feature/modern-ui", worktree: null },
  { name: "main", remote: false, current: false, upstream: "origin/main", worktree: null },
  { name: "fix/merge-refresh", remote: false, current: false, upstream: null, worktree: "C:/Users/dev/wt/fix" },
  { name: "origin/main", remote: true, current: false, upstream: null, worktree: null },
  { name: "origin/feature/modern-ui", remote: true, current: false, upstream: null, worktree: null },
  // 已合入主干（main 与 origin/main 都包含），本地与远程同名：用来预览「已合入」标记和「同时删除远程分支」。
  { name: "feature/login", remote: false, current: false, upstream: "origin/feature/login", worktree: null, merged: true },
  { name: "origin/feature/login", remote: true, current: false, upstream: null, worktree: null, merged: true },
];

const ok = async <T>(value: T, ms?: number) => {
  await wait(ms);
  return value;
};

/**
 * 文件操作的 mock 场景开关：?entry=duplicate 让新建/复制/移动一律撞上重名，
 * ?entry=special 让符号链接与特殊类型的目标被拒，?entry=trash 让删除报回收站不可用，
 * ?entry=stale 让第一次结构操作按过期代次失败一次。成功路径只改写 mock 内存。
 */
const entryMode = previewParams.get("entry") as "duplicate" | "special" | "trash" | "stale" | null;
let entryStaleServed = false;

function entryStaleFailure(action: string) {
  return { code: "stale", message: `仓库状态已被其它操作更新（代次过期），这次${action}没有执行；请按最新状态重试。` };
}

/** 结构操作成功后的改动列表：新建/复制/移动的目标算未跟踪，删除则连同后代一起移出改动列表。 */
function markEntryChanges(path: string): void {
  if (files.some((item) => item.path === path)) return;
  files = [...files, file(path, "none", "none", { untracked: true })];
}

function dropEntryChanges(path: string): void {
  files = files.filter((item) => item.path !== path && !item.path.startsWith(path + "/"));
}


/**
 * 本地提交在 mock 里的落地效果：已提交的暂存项离开改动列表，领先计数前进一位，代次递增。
 * 「提交到本地」和「提交并推送」的本地那一步共用它，两条路径提交后的界面状态才会一致。
 */
function applyLocalCommit(): void {
  files = files
    .filter((item) => item.unstaged !== "none" || item.untracked || item.unmerged)
    .map((item) => ({ ...item, staged: item.unmerged ? item.staged : "none" }));
  generation += 1;
  branch.ahead += 1;
}

/** 远程操作：可以被 cancelRemote 中途停下，用来预览「取消」。 */
let remoteAbort: (() => void) | null = null;
function slowRemote<T>(finish: () => T, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      remoteAbort = null;
      resolve(finish());
    }, ms);
    remoteAbort = () => {
      clearTimeout(timer);
      remoteAbort = null;
      reject({ code: "cancelled", generation, message: `已取消${label}。远程可能已经收到部分请求，请以刷新后的状态为准。` });
    };
  });
}

// 默认覆盖已推送、未推送、远程不同三种状态；?tags=offline 模拟读不到远程。
// 未推送：v0.3.0-dev、v0.3.0-alpha.1、v0.2.3；远程不同：v0.2.2、v0.2.0-rc.1；其余已推送。
const remoteTagOids = new Map(
  mockTags
    .filter((tag) => !["v0.3.0-dev", "v0.3.0-alpha.1", "v0.2.3"].includes(tag.name))
    .map((tag): [string, string] => [
      tag.name,
      tag.name === "v0.2.0-rc.1" ? commits[0].oid : tag.name === "v0.2.2" ? commits[4].oid : tag.targetOid,
    ]),
);

function branchData() {
  return { generation, branches: branches.map((item) => ({ ...item })), snapshot: snapshot(), defaultBranch: "main", mergeBases: ["main", "origin/main"] };
}

let stashRecords: Array<{ oid: string; message: string; committedAt: number; parentOid?: string | null }> = [
  { oid: "c0ffee1234567890c0ffee1234567890c0ffee12", message: "WIP: 顶栏布局实验", committedAt: now - 7200, parentOid: commits[0].oid },
  { oid: "deadbeef34567890deadbeef34567890deadbeef", message: "", committedAt: now - 86400 * 2, parentOid: commits[2].oid },
];

let mockKeybindings: KeybindingOverrides = {};
let mockDiffAlgorithm: DiffAlgorithm = "myers";
let mockAutolinks: Record<string, AutolinkRule[]> = previewParams.get("autolinks") === "1"
  ? {
      "C:/Users/dev/project/twiglane": [
        { id: "gh-issue", pattern: "#", urlTemplate: "https://github.com/sakullla/twiglane/issues/{num}", enabled: true },
      ],
    }
  : {};
let mockCliLaunch: CliLaunchRequest | null = previewParams.get("cli")
  ? { kind: "openPath", path: previewParams.get("cli")! }
  : null;
let mockBisect: BisectState = {
  active: false,
  generation,
  originalRef: null,
  currentOid: null,
  currentSummary: null,
  badOid: null,
  goodOids: [],
  skipOids: [],
  remainingSteps: null,
  remainingCommits: null,
  culpritOid: null,
  culpritSummary: null,
  statusNote: "当前没有进行中的二分排查。",
};

function stashData(include: boolean, options?: { stagedOnly?: boolean; keepIndex?: boolean; paths?: string[] }) {
  const many = previewParams.get("stash") === "many";
  const allTracked = many
    ? Array.from({ length: 3200 }, (_, index) => `src/generated/feature-${index % 40}/module-${index}.ts`)
    : files.filter((item) => !item.untracked && !item.unmerged).map((item) => item.path);
  const stagedPaths = files.filter((item) => item.staged !== "none" && !item.unmerged).map((item) => item.path);
  const trackedPaths = allTracked.slice(0, 200);
  const untrackedPaths = files.filter((item) => item.untracked).map((item) => item.path);
  const stagedOnly = options?.stagedOnly === true;
  const keepIndex = options?.keepIndex === true;
  const selectedPaths = options?.paths ?? [];
  const willSavePaths = stagedOnly
    ? stagedPaths
    : selectedPaths.length > 0
      ? selectedPaths
      : [...trackedPaths, ...(include ? untrackedPaths : [])];
  const canSave = stagedOnly
    ? stagedPaths.length > 0
    : willSavePaths.length > 0;
  return {
    generation,
    preview: {
      trackedCount: allTracked.length,
      untrackedCount: untrackedPaths.length,
      ignoredCount: 1,
      trackedPaths,
      untrackedPaths,
      ignoredPaths: ["debug.log"],
      includeUntracked: include,
      stagedOnly,
      keepIndex,
      stagedCount: stagedPaths.length,
      stagedPaths,
      selectedPaths,
      willSaveCount: willSavePaths.length,
      willSavePaths,
      canSave,
      summary: stagedOnly
        ? `仅保存已暂存改动 ${stagedPaths.length} 个。`
        : `将保存已跟踪的暂存和未暂存改动 ${allTracked.length} 个。未跟踪文件 ${untrackedPaths.length} 个${include ? "会一并保存" : "这次不保存"}。忽略文件 1 个不会保存。`,
    },
    records: stashRecords.map((item) => ({ ...item })),
    snapshot: snapshot(),
  };
}

// 与真实 Git 会话一致，独立未合并文件用 unmerged。?merge=conflict 模拟分支合并，?conflict=none 模拟普通工作区。
let mergeOperation = new URLSearchParams(location.search).get("merge") === "conflict" ? "merge" : "none";
let mergeSourceName = "main";

function mergeData() {
  const conflicts = files.filter((item) => item.unmerged).map(({ path }) => ({
    path,
    kind: path.endsWith(".png") ? "binary" : previewParams.get("conflict") === "modify-delete" && path.endsWith(".css") ? "modify_delete" : "text",
    summary: path.endsWith(".png") ? "二进制" : "文本",
  }));
  const active = mergeOperation === "merge";
  const sourceName = mergeSourceName;
  return {
    generation,
    operation: !active && conflicts.length ? "unmerged" : mergeOperation,
    canContinue: active && conflicts.length === 0,
    canAbort: active,
    source: active ? sourceName : null,
    target: branch.name,
    headOid: branch.headOid,
    conflicts,
    unresolved: conflicts.length,
    note: active
      ? conflicts.length > 0
        ? `正在把 ${sourceName} 合并到 ${branch.name}，还有 ${conflicts.length} 个文件需要处理。`
        : "所有冲突都已标记，可以检查并完成合并。"
      : conflicts.length > 0 ? "这些文件有冲突。标记后会暂存，当前没有进行中的合并。" : "当前没有进行中的合并。",
    snapshot: snapshot(),
  };
}

/**
 * 预览事件总线：真实后端用 Tauri emit，这里用内存监听表。
 * 终端输出/退出事件因此能在浏览器里驱动同一个 TerminalPanel，而不是只有静态快照。
 */
type PreviewEventListener = (payload: unknown) => void;
const previewListeners = new Map<string, Set<PreviewEventListener>>();

export async function listenEvent<T>(name: string, handler: (payload: T) => void): Promise<() => void> {
  const listeners = previewListeners.get(name) ?? new Set<PreviewEventListener>();
  previewListeners.set(name, listeners);
  listeners.add(handler as PreviewEventListener);
  return () => {
    listeners.delete(handler as PreviewEventListener);
  };
}

function emitPreviewEvent(name: string, payload: unknown) {
  for (const listener of [...(previewListeners.get(name) ?? [])]) listener(payload);
}
/** 预览没有 Tauri 运行时：版本号未知，设置里的应用更新分区按不可用展示。 */
export async function appVersion() {
  return null;
}
export async function pickDirectory() {
  return previewParams.has("projects") ? "/work/discovered" : "C:/Users/dev/project/new-repo";
}
export async function pickFile() {
  return previewParams.has("projects") ? "/work/shared/product.dev-workspace.json" : null;
}
export async function saveWorkspaceFile() { return "/work/shared/new-project.dev-workspace.json"; }
export async function pickDirectories() { return ["/work/discovered/service-one", "/work/discovered/service-two"]; }
export async function pickPatchFile() { return "/work/changes.patch"; }
export async function savePatchFile() { return "/work/exported.patch"; }
export async function saveMarkdownFile() { return "/work/review.md"; }
export function remoteHasCapability() { return true; }
export function remoteHasFeature() { return true; }

let mockExternalTools: ExternalToolsConfig = {
  editor: { presetId: "vscode", executable: "C:/Program Files/Microsoft VS Code/Code.exe", args: ["{repo}", "--goto", "{file}:{line}:{col}"] },
  terminal: { presetId: "windows-terminal", executable: "C:/Windows/System32/wt.exe", args: ["-d", "{repo}"] },
  diffTool: { presetId: null, executable: "", args: [] },
  mergeTool: { presetId: null, executable: "", args: [] },
};

/** 预览用身份档案与「不再提示」列表：只改写 mock 内存。 */
let mockIdentities: IdentityProfilesState = {
  profiles: [
    {
      id: "work",
      label: "工作",
      userName: "林知远",
      userEmail: "dev@twiglane.local",
      signingFormat: "ssh",
      signingKey: "~/.ssh/id_ed25519.pub",
      signCommits: true,
      rules: [{ kind: "remoteHost", pattern: "git.twiglane.local" }],
    },
  ],
  promptDismissed: [],
};

/** 预览用忽略规则文件：?ignore=conflict 让保存一律返回 file_changed。 */
const mockIgnoreFiles: Record<IgnoreFileKind, string> = {
  gitignore: "node_modules/\ndist/\n*.log\n",
  exclude: "# 仅本机生效的忽略规则\n",
};

/** 预览用的放弃备份：只在内存里，恢复不改动 mock 文件列表以外的状态。 */
let mockDiscardBackups: DiscardBackup[] = [
  {
    id: `${now - 600}-1`,
    createdAt: now - 600,
    expiresAt: now - 600 + 7 * 24 * 3600,
    files: [{ path: "src/lib/stale-helper.ts", untracked: false, hasWorktree: true, hasIndex: false, size: 1824 }],
  },
];

function recordDiscard(paths: string[]) {
  const createdAt = Math.floor(Date.now() / 1000);
  const id = createdAt + "-" + ++generation;
  mockDiscardBackups.unshift({
    id, createdAt, expiresAt: createdAt + 7 * 86400,
    files: paths.map((path) => ({ path, untracked: false, hasWorktree: true, hasIndex: false, size: 1824 })),
  });
  return id;
}

function mockHash(text: string): string {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  return hash.toString(16).padStart(8, "0").repeat(8);
}

let mockGitConfig: GitConfigEntry[] = [
  { key: "user.name", localValue: null, globalValue: "林知远", effectiveValue: "林知远", source: "global" },
  { key: "user.email", localValue: "dev@twiglane.local", globalValue: "dev@example.com", effectiveValue: "dev@twiglane.local", source: "local" },
  { key: "commit.gpgsign", localValue: null, globalValue: "false", effectiveValue: "false", source: "global" },
  { key: "gpg.format", localValue: null, globalValue: "openpgp", effectiveValue: "openpgp", source: "global" },
  { key: "user.signingkey", localValue: null, globalValue: null, effectiveValue: null, source: "unset" },
  { key: "commit.template", localValue: null, globalValue: null, effectiveValue: null, source: "unset" },
  { key: "core.autocrlf", localValue: null, globalValue: "input", effectiveValue: "input", source: "global" },
  { key: "pull.rebase", localValue: null, globalValue: "false", effectiveValue: "false", source: "global" },
];

/**
 * T13 集成预览场景（只改 mock 内存，默认数据不变）：
 * ?tools=multi 配置多个外部工具（两个编辑器、终端、对比与合并工具），用来看「在 … 中打开」主项、「用…打开」子菜单与「设为本仓库默认」；
 * ?identity=prompt 让当前仓库没有本地提交邮箱、远程主机命中身份档案规则，打开仓库时出现非阻塞的「应用身份」提示。
 */
if (previewParams.get("tools") === "multi") {
  mockExternalTools = {
    editor: { presetId: null, executable: "", args: [] },
    terminal: { presetId: null, executable: "", args: [] },
    diffTool: { presetId: null, executable: "", args: [] },
    mergeTool: { presetId: null, executable: "", args: [] },
    tools: [
      { id: "vscode", kind: "editor", presetId: "vscode", name: "VS Code", executable: "C:/Program Files/Microsoft VS Code/Code.exe", args: ["{repo}", "--goto", "{file}:{line}:{col}"], version: "1.107" },
      { id: "cursor", kind: "editor", presetId: "cursor", name: "Cursor", executable: "C:/Users/dev/AppData/Local/Programs/cursor/Cursor.exe", args: ["{repo}", "--goto", "{file}:{line}:{col}"], version: null },
      { id: "wt", kind: "terminal", presetId: "windows-terminal", name: "Windows Terminal", executable: "C:/Windows/System32/wt.exe", args: ["-d", "{dir}"], version: null },
      { id: "bc", kind: "diffTool", presetId: "beyond-compare", name: "Beyond Compare", executable: "C:/Program Files/Beyond Compare 5/BCompare.exe", args: ["{local}", "{remote}"], version: "5.0" },
      { id: "kdiff3", kind: "mergeTool", presetId: "kdiff3", name: "KDiff3", executable: "C:/Program Files/KDiff3/kdiff3.exe", args: ["{base}", "{local}", "{remote}", "-o", "{merged}"], version: null },
    ],
    defaults: { editor: "vscode", terminal: "wt", diffTool: "bc", mergeTool: "kdiff3" },
    repoDefaults: { "C:/Users/dev/project/twiglane": { editor: "cursor" } },
  };
}
if (previewParams.get("identity") === "prompt") {
  mockGitConfig = mockGitConfig.map((entry) =>
    entry.key === "user.email" ? { ...entry, localValue: null, effectiveValue: entry.globalValue, source: entry.globalValue != null ? "global" : "unset" } : entry,
  );
  mockIdentities = {
    ...mockIdentities,
    profiles: mockIdentities.profiles.map((profile) => ({ ...profile, rules: [...profile.rules, { kind: "remoteHost", pattern: "github.com" }] })),
  };
}

let mockActivityLog: GitActivityEntry[] = [
  {
    id: 1,
    timestampMs: Date.now() - 45_000,
    source: "local",
    kind: "read",
    args: ["status", "--porcelain=v2", "--branch", "-z"],
    durationMs: 14,
    status: "ok",
    exitCode: 0,
    stdoutExcerpt: "# branch.head feature/modern-ui",
    stderrExcerpt: "",
  },
  {
    id: 2,
    timestampMs: Date.now() - 12_000,
    source: "local",
    kind: "write",
    args: ["fetch", "--prune"],
    durationMs: 420,
    status: "ok",
    exitCode: 0,
    stdoutExcerpt: "",
    stderrExcerpt: "From https://github.com/example/twiglane",
  },
];
if (previewParams.get("activity") === "failure") {
  mockActivityLog = [
    {
      id: 4, timestampMs: Date.now() - 2800, kind: "write", source: "local",
      args: ["commit", "-m", "feat: 为长路径的命令增加筛选与诊断操作"],
      status: "error", exitCode: 1, durationMs: 1080, stdoutExcerpt: "",
      stderrExcerpt: "pre-commit 检查未通过\n请先修复 src/lib/components/HistoryPanel.svelte 中的类型错误。",
    },
    {
      id: 3, timestampMs: Date.now() - 7700, kind: "read", source: "local",
      args: ["diff", "--cached", "--stat"], status: "ok", exitCode: 0, durationMs: 25,
      stdoutExcerpt: "3 files changed, 28 insertions(+), 9 deletions(-)", stderrExcerpt: "",
    },
    ...mockActivityLog.reverse(),
  ];
}
const workspaceHost = "11111111-1111-4111-8111-111111111111";
let projectData: Projects = { hostId: workspaceHost, projects: previewParams.has("projects") ? [{
  manifest: { schemaVersion: 1, workspaceId: "22222222-2222-4222-8222-222222222222", name: "北辰业务平台 · 多仓库", revision: 1,
    repositories: Array.from({ length: 60 }, (_, index) => ({ id: `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`, name: index === 5 ? "service-with-a-very-long-name-for-reading-context-and-project-navigation" : index < 2 ? "demo" : `service-${String(index).padStart(2, "0")}`,
      locations: [{ hostId: index === 59 ? "44444444-4444-4444-8444-444444444444" : workspaceHost, path: index === 0 ? "C:/Users/dev/project/twiglane" : index < 2 ? "/work/beta/demo" : `/work/business-platform/independent-services/service-${String(index).padStart(2, "0")}` }] })),
  }, sourcePath: "/work/shared/product.dev-workspace.json", digest: "mock-preview-digest", error: previewParams.get("projects") === "missing" ? "项目清单无法读取：源文件已移动" : null,
  favorites: ["33333333-3333-4333-8333-000000000001"], bindings: {},
}] : [] };
// `?projects=many`：几十个项目，核对项目下拉在规模下的搜索与滚动。
if (previewParams.get("projects") === "many") {
  for (let index = 0; index < 36; index += 1) {
    projectData.projects.push({
      manifest: { schemaVersion: 1, workspaceId: `55555555-5555-4555-8555-${String(index).padStart(12, "0")}`, name: ["支付", "物流", "会员", "风控", "报表", "运营"][index % 6] + `中心 ${index + 1}`, revision: 1,
        repositories: Array.from({ length: 3 + (index % 9) * 7 }, (_, repo) => ({ id: `66666666-6666-4666-8666-${String(index * 100 + repo).padStart(12, "0")}`, name: `svc-${index}-${repo}`, locations: [{ hostId: workspaceHost, path: `/work/p${index}/svc-${repo}` }] })) },
      sourcePath: index % 3 === 0 ? `/work/shared/p${index}.dev-workspace.json` : null, digest: null, error: null, favorites: [], bindings: {},
    });
  }
}
// Synthetic scheme records for the double-product capture; never loaded by the native app.
const previewSources = new Map<string, { version: string; sessionId: string; revision: number; request?: ClioraReviewSource; accepted?: boolean; acceptedAt?: number; result?: ClioraSourceSnapshot["result"]; lastReturn?: ClioraSourceSnapshot["lastReturn"] }>();
const previewReviewEvidence = {
  receipts: [] as string[],
  returns: [] as { url: string; uncommitted: number }[],
  feedback: [] as { url: string; count: number }[],
};
(window as unknown as { __clioraPreviewEvidence: typeof previewReviewEvidence }).__clioraPreviewEvidence = previewReviewEvidence;

const cancelledClones = new Set<string>();
const workspaceResult = () => ok(structuredClone(projectData), 30);
const previewCandidates = (paths: string[]): WorkspaceCandidate[] => paths.map((path) => ({ path, name: path.split("/").at(-1) ?? path, commonDirectory: `${path}/.git`, repositoryId: null, error: null }));

/*
 * 终端预览：只在 mock 内存里模拟按仓库一个会话。
 * ?terminal=error 让启动失败，?terminal=exited 让打开时已是退出状态（可重新启动），
 * ?terminal=write 让写入失败。默认回显输入，输入 exit 回车后给出退出码 0。
 * 这里不执行任何真实命令，也不能替代桌面 PTY 行为。
 */
interface PreviewTerminal {
  sessionId: string;
  repoPath: string;
  profile: string;
  label: string;
  shell: string;
  cwd: string;
  running: boolean;
  exitCode: number | null;
  signal: string | null;
  seq: number;
  output: string;
  line: string;
}

const terminalMode = previewParams.get("terminal") ?? "";
const terminalById = new Map<string, PreviewTerminal>();
let terminalSerial = 0;

function terminalEmitOutput(session: PreviewTerminal, data: string) {
  if (!data) return;
  session.output += data;
  session.seq += 1;
  emitPreviewEvent("terminal-output", { sessionId: session.sessionId, seq: session.seq, data });
}

function terminalEmitExit(session: PreviewTerminal, exitCode: number) {
  if (!session.running) return;
  session.running = false;
  session.exitCode = exitCode;
  session.seq += 1;
  emitPreviewEvent("terminal-exit", { sessionId: session.sessionId, seq: session.seq, exitCode, signal: null });
}

function terminalSnapshot(session: PreviewTerminal): TerminalSnapshot {
  return {
    sessionId: session.sessionId,
    repoPath: session.repoPath,
    profile: session.profile,
    label: session.label,
    shell: session.shell,
    cwd: session.cwd,
    running: session.running,
    exitCode: session.exitCode,
    signal: session.signal,
    seq: session.seq,
    output: session.output,
  };
}

const PREVIEW_LABELS: Record<string, string> = { pwsh: "PowerShell", cmd: "命令提示符", "git-bash": "Git Bash" };

function createPreviewTerminal(path: string, running = true, profile: string | null = null): PreviewTerminal {
  terminalSerial += 1;
  const id = profile && PREVIEW_LABELS[profile] ? profile : "pwsh";
  const session: PreviewTerminal = {
    sessionId: `preview-terminal-${terminalSerial}`,
    repoPath: path,
    profile: id,
    label: PREVIEW_LABELS[id],
    shell: "preview-shell",
    cwd: path,
    running,
    exitCode: running ? null : 1,
    signal: null,
    seq: 0,
    output: "",
    line: "",
  };
  terminalById.set(session.sessionId, session);
  terminalEmitOutput(
    session,
    "Twiglane 终端预览（mock 数据，不执行真实命令）\r\n" +
      `\x1b[2m工作目录：${path}\x1b[0m\r\n` +
      "\x1b[32m✔\x1b[0m \x1b[1mready\x1b[0m  \x1b[33mwarn\x1b[0m  \x1b[31merror\x1b[0m  \x1b[34minfo\x1b[0m  \x1b[35mdebug\x1b[0m  \x1b[36mtrace\x1b[0m  \x1b[93mnpm\x1b[0m  \x1b[90mhint\x1b[0m\r\n" +
      (running ? "$ " : "进程已退出，退出码 1。\r\n$ "),
  );
  return session;
}

function terminalReply(session: PreviewTerminal, data: string) {
  if (!session.running) return;
  if (data.includes("\u0003")) {
    terminalEmitOutput(session, "^C\r\n$ ");
    session.line = "";
    return;
  }
  const text = data.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  terminalEmitOutput(session, text);
  for (const char of text) {
    if (char === "\n") {
      const command = session.line.trim();
      session.line = "";
      if (command === "exit") {
        terminalEmitExit(session, 0);
        return;
      }
      if (command === "clear") continue;
      terminalEmitOutput(session, "$ ");
    } else {
      session.line += char;
    }
  }
}

export const api: Record<string, (...args: never[]) => Promise<unknown>> = {
  workspaceList: workspaceResult,
  workspaceCreate: (name: string) => { projectData.projects.push({ manifest: { schemaVersion: 1, workspaceId: crypto.randomUUID(), name, revision: 1, repositories: [] }, sourcePath: null, digest: null, error: null, favorites: [], bindings: {} }); return workspaceResult(); },
  workspacePreview: (path: string) => ok({ path, manifest: projectData.projects[0]?.manifest, digest: "mock-preview-digest", conflict: previewParams.get("projects") === "conflict", sourceRepositoryId: null, attached: false }),
  // 预览对象来自页面里的响应式代理，直接存进 mock 项目表会让 workspaceResult 的
  // structuredClone 报「could not be cloned」；复制成普通对象再落库。
  workspaceAttach: (preview: WorkspacePreview, _adopt: boolean) => { const existing = projectData.projects.find((p) => p.manifest.workspaceId === preview.manifest.workspaceId); if (existing) { existing.manifest = JSON.parse(JSON.stringify(preview.manifest)) as WorkspaceManifest; existing.error = null; } return workspaceResult(); },
  workspaceUpdate: (manifest: WorkspaceManifest, expectedRevision: number) => { const p = projectData.projects.find((p) => p.manifest.workspaceId === manifest.workspaceId); if (!p || p.manifest.revision !== expectedRevision) return Promise.reject({ code: "workspace_conflict", message: "项目名单已变化，请刷新后重试" }); p.manifest = { ...manifest, revision: expectedRevision + 1 }; return workspaceResult(); },
  workspaceRefresh: (_id: string) => workspaceResult(),
  workspacePublish: (id: string, _revision: number, path: string) => { const p = projectData.projects.find((p) => p.manifest.workspaceId === id); if (p) p.sourcePath = path; return workspaceResult(); },
  workspaceFavorite: (id: string, repo: string, enabled: boolean) => { const p = projectData.projects.find((p) => p.manifest.workspaceId === id); if (p) p.favorites = enabled ? [...p.favorites, repo] : p.favorites.filter((r) => r !== repo); return workspaceResult(); },
  workspaceCandidates: (paths: string[]) => ok(previewCandidates(paths)),
  workspaceDiscover: (root: string) => ok({ candidates: previewCandidates(previewParams.has("projects")
    ? Array.from({ length: 120 }, (_, index) => `${root}/${index === 108 ? "a-long-platform-directory-for-candidate-preview/" : ""}team-${index}/service-${index}`)
    : ["/work/discovered/service-one", "/work/discovered/service-two"]), partial: false, cancelled: false }),
  workspaceCancelDiscovery: () => ok(undefined),
  workspaceDelete: (id: string) => {
    const index = projectData.projects.findIndex((p) => p.manifest.workspaceId === id);
    if (index < 0) return Promise.reject({ code: "workspace", message: "项目不存在" });
    projectData.projects.splice(index, 1);
    return workspaceResult();
  },
  workspacePreviewLink: (url: string) => {
    // 与 Rust 侧同一份规则：v/file/repository 各一次且版本至少为 2，未知参数忽略；
    // repository 必须是成员。
    if (!url.startsWith("twiglane://workspace?") && !url.startsWith("twiglane://workspace/?")) {
      return Promise.reject({ code: "workspace", message: "项目清单链接格式无效" });
    }
    const query = url.slice(url.indexOf("?") + 1);
    const params = new URLSearchParams(query);
    const file = params.get("file");
    const repository = params.get("repository");
    const version = Number(params.get("v"));
    if (!Number.isInteger(version) || version < 2 || !file || !file.endsWith(".dev-workspace.json") || !repository) {
      return Promise.reject({ code: "workspace", message: "仅支持 v=2 及更新的项目清单链接，旧版项目链接请重新发起" });
    }
    if (["v", "file", "repository"].some((key) => params.getAll(key).length > 1)) {
      return Promise.reject({ code: "workspace", message: "项目清单链接含重复参数" });
    }
    const shared = projectData.projects.find((project) => project.manifest.workspaceId === "22222222-2222-4222-8222-222222222222") ?? projectData.projects[0];
    if (!shared) return Promise.reject({ code: "workspace", message: "项目清单里没有链接指定的仓库，未打开任何项目" });
    if (!shared.manifest.repositories.some((repo) => repo.id === repository)) {
      return Promise.reject({ code: "workspace", message: "项目清单里没有链接指定的仓库，未打开任何项目" });
    }
    return ok({
      path: file,
      manifest: shared.manifest,
      digest: "mock-preview-digest",
      conflict: previewParams.get("projects") === "conflict",
      sourceRepositoryId: repository,
      attached: previewParams.get("projects") === "attached",
    });
  },
  workspaceOpenInCliora: (_path: string, _repositoryId: string) => ok(undefined, 20),
  detectGit: () => ok(previewGit),
  setGitExecutable: () => ok({}),
  clearGitExecutable: () => ok({}),
  getSettings: () =>
    ok({
      theme,
      panelWidths: { sidebar: 264, files: 360 },
      git: previewGit,
      recent,
      settingsWarning: null,
      terminal: { profile: null, fontSize: 13 },
      externalTools: structuredClone(mockExternalTools),
      keybindings: { ...mockKeybindings },
      diffAlgorithm: mockDiffAlgorithm,
      autolinks: structuredClone(mockAutolinks),
      changeRequestsEnabled,
      tagsView,
      titlebarNavigation,
      experimentalWorkbench,
      tagSort,
      historyMenuMode,
    }),
  addRepository: () => ok(opened(recent[0].path)),
  createRepository: (path: string) => ok(opened(path)),
  openRepository: (path: string) => ok(opened(path), 300),
  closeRepository: () => ok(undefined),
  forgetRecent: (path: string) => {
    recent = recent.filter((item) => item.path !== path);
    return ok(recent);
  },
  cancelReads: () => ok(undefined),
  terminalProfiles: () =>
    ok([
      { id: "pwsh", label: "PowerShell", path: "C:/Program Files/PowerShell/7/pwsh.exe" },
      { id: "cmd", label: "命令提示符", path: "C:/Windows/System32/cmd.exe" },
      { id: "git-bash", label: "Git Bash", path: "C:/Program Files/Git/bin/bash.exe" },
    ]),
  terminalList: (path: string) =>
    ok(
      [...terminalById.values()].filter((session) => session.repoPath === path).map((session) => ({ ...terminalSnapshot(session), output: "" })),
      40,
    ),
  terminalCreate: (path: string, profile: string | null) => {
    if (terminalMode === "error") {
      return Promise.reject({ code: "terminal_start", message: "无法启动终端 shell：预览 mock 模拟启动失败。" });
    }
    return ok(terminalSnapshot(createPreviewTerminal(path, terminalMode !== "exited", profile)), 140);
  },
  terminalAttach: (sessionId: string) => {
    const session = terminalById.get(sessionId);
    if (!session) return Promise.reject({ code: "terminal_unknown", message: "终端会话不存在，请重新附着。" });
    return ok(terminalSnapshot(session), 30);
  },
  terminalRestart: (sessionId: string) => {
    const old = terminalById.get(sessionId);
    if (!old) return Promise.reject({ code: "terminal_unknown", message: "终端会话不存在，请重新附着。" });
    terminalById.delete(sessionId);
    return ok(terminalSnapshot(createPreviewTerminal(old.repoPath, true, old.profile)), 120);
  },
  terminalClose: (sessionId: string) => {
    terminalById.delete(sessionId);
    return ok(undefined, 60);
  },
  terminalCloseRepo: (repoPath: string) => {
    const key = repoPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    let closed = 0;
    for (const [id, session] of [...terminalById.entries()]) {
      const sessionKey = session.repoPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      if (sessionKey !== key) continue;
      if (session.running) {
        terminalEmitOutput(session, "\r\n终端已结束。\r\n");
        terminalEmitExit(session, 0);
      }
      terminalById.delete(id);
      closed += 1;
    }
    return ok(closed, 60);
  },
  setTerminalPrefs: (prefs: never) => ok(prefs),
  terminalWrite: (sessionId: string, data: string) => {
    if (terminalMode === "write") {
      return Promise.reject({ code: "terminal_write", message: "无法写入终端：预览 mock 模拟写入失败。" });
    }
    const session = terminalById.get(sessionId);
    if (!session) {
      return Promise.reject({ code: "terminal_unknown", message: "终端会话不存在，请重新附着。" });
    }
    if (!session.running) {
      return Promise.reject({ code: "terminal_closed", message: "终端已退出，无法继续输入。" });
    }
    terminalReply(session, data);
    return ok(undefined, 10);
  },
  terminalResize: () => ok(undefined, 0),
  terminateTerminals: () => {
    const stopped = [...terminalById.values()].filter((session) => session.running);
    for (const session of stopped) {
      terminalEmitOutput(session, "\r\n终端已结束。\r\n");
      terminalEmitExit(session, 0);
    }
    return ok(stopped.map((session) => ({ sessionId: session.sessionId, repoPath: session.repoPath })), 120);
  },
  updateInstallSupported: () => ok(true),
  repoHeads: (paths: string[]) =>
    ok(paths.map((path, index) => ({
      path,
      branch: index % 4 === 3 ? null : ["feature/modern-ui", "main", "develop", ""][index % 4] || "main",
      detached: index % 4 === 3 ? "1a2b3c4" : null,
      missing: previewParams.has("projects") ? path.endsWith("service-02") : index === 2 && !path.includes("/wt/"),
      // 预览里 /wt/ 下的目录扮演 git worktree add 建的附属工作区。
      worktree: path.includes("/wt/"),
      mainPath: path.includes("/wt/") ? "C:/Users/dev/project/twiglane" : null,
    })), 60),
  projectBatchSession: async (path: string) => ({
    overview: () => (api.worktreeOverview as (paths: string[]) => Promise<unknown>)([path]),
    preview: (fetch: boolean) => ok({
      generation, commonId: path, branch: path.includes("twiglane") ? branch.name : "main",
      upstream: path.includes("twiglane") ? branch.upstream : "origin/main",
      headOid: commits[2].oid, targetOid: commits[0].oid, token: "mock-plan",
      blocker: !fetch && path.includes("twiglane") ? "工作区有改动，请先处理。" : null,
      commits: fetch ? [] : commits.slice(0, 2),
      files: fetch ? [] : previewParams.get("batch") === "many" && path.endsWith("/beta/demo")
        ? Array.from({ length: 70 }, (_, index) => index === 69
          ? { status: "renamed", path: "src/views/Dashboard.svelte", originalPath: "src/views/LegacyHome.svelte" }
          : { status: index % 3 ? "modified" : "added", path: "src/features/view-" + (index + 1) + ".ts", originalPath: null })
        : [{ status: "modified", path: "src/App.svelte", originalPath: null }],
    }),
    apply: () => ok(undefined, 100),
    close: async () => {},
  }),
  /**
   * 逐项 worktree 状态总览（R3）。默认数据里就带三类真实状态：正常、未知（读不到未提交状态）、
   * 缺失（目录已经不在）；?worktree=stale 让主仓库落成「远程未核对且已过期」，
   * ?worktree=error 让整批读取失败（界面应说明整批失败而不是把旧数字当新鲜结果）。
   */
  worktreeOverview: (paths: string[]) => {
    const mode = previewParams.get("worktree") ?? "";
    if (mode === "error") return Promise.reject({ code: "overview_failed", message: "读取工作区状态失败：git 命令超时。" });
    const linked = (path: string) => path.includes("/wt/");
    const items = paths.map((path, index) => {
      const main = previewParams.has("projects") ? path.endsWith("/twiglane") : index === 0;
      const incoming = previewParams.has("projects") && (path.endsWith("/beta/demo")
        || (previewParams.get("batch") === "many" && path.endsWith("service-04")));
      // 场景可写入 window.__missingRepo，模拟仓库在两次读取之间被移走。
      const gone = (window as unknown as { __missingRepo?: string }).__missingRepo;
      const missing = (previewParams.has("projects") ? path.endsWith("service-02") : index === 2) && !linked(path)
        || !!gone && path.endsWith(gone);
      const stale = mode === "stale" && main;
      return {
        path,
        mainPath: linked(path) ? "C:/Users/dev/project/twiglane" : null,
        branch: main ? branch.name : incoming ? "main" : index % 4 === 3 ? null : ["feature/modern-ui", "main", "develop", "main"][index % 4],
        detached: index % 4 === 3 ? "1a2b3c4" : null,
        missing,
        linked: linked(path),
        locked: false,
        recent: true,
        dirty: missing ? null : main ? true : index % 3 === 0 ? null : false,
        changed: missing ? null : main ? files.length : index % 3 === 0 ? null : 0,
        staged: missing ? null : main ? 1 : 0,
        unstaged: missing ? null : main ? 9 : index % 3 === 0 ? null : 0,
        untracked: missing ? null : main ? 3 : 0,
        conflicted: missing ? null : main ? files.filter((file) => file.unmerged).length : 0,
        upstream: incoming ? "origin/main" : index % 4 === 3 ? null : "origin/feature/modern-ui",
        ahead: missing ? null : main ? 2 : 0,
        behind: missing ? null : main ? 1 : incoming ? 2 : 0,
        liveRemoteChecked: main ? !stale : false,
        remoteCheckedAtMs: main ? (stale ? Date.now() - 3 * 60 * 60_000 : Date.now() - 60_000) : null,
        remoteCheckStale: main ? stale : false,
        status: missing ? "missing" : index % 3 === 0 && !main && !incoming ? "unknown" : "ready",
        note: missing
          ? "目录已经不在了；这一项只保留最近记录。"
          : index % 3 === 0 && !main
            ? "读取未提交状态失败：索引被另一个进程占用。"
            : "",
        checkedAtMs: missing || (index % 3 === 0 && !main) ? null : Date.now() - 60_000,
      };
    });
    // 枚举出来的附属工作区不一定在最近列表里：这两项只由总览返回，用来核对分组与缺失项。
    items.push(
      {
        path: "C:/Users/dev/project/twiglane/wt/review", mainPath: "C:/Users/dev/project/twiglane",
        branch: "feature/task-review", detached: null, missing: false, linked: true, locked: false, recent: false,
        dirty: true, changed: 4, staged: 0, unstaged: 4, untracked: 1, conflicted: 0,
        upstream: "origin/feature/task-review", ahead: 1, behind: 0,
        liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false,
        status: "ready", note: "未核对远程：领先/落后只反映本地记录。", checkedAtMs: Date.now() - 90_000,
      },
      {
        path: "C:/Users/dev/project/twiglane/wt/locked", mainPath: "C:/Users/dev/project/twiglane",
        branch: "release/2026.11", detached: null, missing: false, linked: true, locked: true, recent: false,
        dirty: null, changed: null, staged: null, unstaged: null, untracked: null, conflicted: null,
        upstream: null, ahead: null, behind: null,
        liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false,
        status: "unknown", note: "这个工作区被锁定，未提交状态没有读取。", checkedAtMs: null,
      },
    );
    return ok({ items, checkedAtMs: Date.now() }, 80);
  },
  tabStatusPoll: async (paths: string[], _requestId?: number) => {
    const overview = (await (api.worktreeOverview as (paths: string[]) => Promise<{ items: Array<{ path: string }>; checkedAtMs: number }>)(paths));
    const wanted = new Set(paths.map((item) => item.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()));
    return {
      ...overview,
      items: overview.items.filter((item) => wanted.has(item.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase())),
    };
  },
  removeWorktree: (path: string, _force?: boolean, _requestId?: number, _mainPath?: string | null) => {
    for (const branch of branches) if (branch.worktree === path) branch.worktree = null;
    recent = recent.filter((item) => item.path !== path);
    generation += 1;
    return ok(recent, 400);
  },
  cancelRemote: () => {
    remoteAbort?.();
    return ok(undefined, 0);
  },
  refreshStatus: () => ok(snapshot()),
  loadDiff: (
    _repo: string,
    path: string,
    staged: boolean,
    _generation: number,
    _request: number,
    _original: string | null,
    offset = 0,
    _limit = 0,
    _context?: number,
    _asText?: boolean,
    _diffAlgorithm?: DiffAlgorithm,
  ) => {
    const result = withHeaders(diffFor(path, staged, _repo));
    // Markdown 差异带上前后版本来源，界面才有「阅读文档」入口；重命名用旧路径读改动前。
    const document = markdownSides(_repo, path, _original || path, staged);
    if (document) result.document = document;
    if (previewParams.get("diff") !== "paged") return ok(result);
    if (offset === 0) return ok({ ...result, totalLines: result.lines.length + 400 });
    return ok({ ...result, lines: [], hunks: [], offset }, 8000);
  },
  diffContextLines: (_repo: string, path: string, staged: boolean, startLine: number, count: number) => {
    const sample = sampleFor(path);
    const allLines = sample
      ? sample.after.split(/\r?\n/)
      : Array.from({ length: 120 }, (_, i) => `  // ${path} 上下文第 ${i + 1} 行`);
    const start = Math.max(1, startLine);
    const slice = allLines.slice(start - 1, start - 1 + Math.min(count, 500));
    return ok({
      generation,
      path,
      staged,
      startLine: start,
      totalLines: allLines.length,
      lines: slice,
    });
  },
  stageFiles: (_repo: string, paths: string[]) => {
    files = files.map((item) =>
      paths.includes(item.path) && !item.unmerged
        ? { ...item, staged: item.untracked ? "added" : item.unstaged !== "none" ? item.unstaged : item.staged, unstaged: "none", untracked: false }
        : item,
    );
    generation += 1;
    return ok(snapshot());
  },
  unstageFiles: (_repo: string, paths: string[]) => {
    files = files.map((item) =>
      paths.includes(item.path) ? { ...item, unstaged: item.staged === "added" ? "none" : item.staged, untracked: item.staged === "added", staged: "none" } : item,
    );
    generation += 1;
    return ok(snapshot());
  },
  stageHunks: () => ok(snapshot()),
  stageLines: () => ok(snapshot()),
  discardHunks: (_repo: string, path: string) => ok({ backupId: recordDiscard([path]), ...snapshot() }),
  discardLines: (_repo: string, path: string) => ok({ backupId: recordDiscard([path]), ...snapshot() }),
  saveDraft: (path: string, message: string) => { commitDrafts.set(path, message); return ok(undefined); },
  commitChanges: async (repo: string, message: string) => {
    if (previewParams.get("commit") === "error") {
      return Promise.reject({ code: "commit_hook", generation, message: COMMIT_FAILURE });
    }
    // 与 src/lib/api.ts 的包装一致：提交开始时捕获当前来源，成功后只给这条来源记一个待复核的提交结果。
    const reviewId = captureClioraReview(repo);
    applyLocalCommit();
    const result = await ok({ oid: "abcdef1234567", generation, branch: branch.name, summary: `已提交 abcdef1：${message.split("\n")[0]}`, files: [], pushed: false, snapshot: snapshot() }, 400);
    recordClioraCommit(repo, result.oid, reviewId);
    // 原生侧随提交命令登记同一条结果，之后的来源快照（返回后会重读）也带着它。
    const source = reviewId ? previewSources.get(reviewId) : undefined;
    if (source) source.result = { outcome: "committed", headOid: result.oid, recordedAt: Date.now() };
    return result;
  },
  commitAndPush: () => {
    if (previewParams.get("commit") === "error") {
      return Promise.reject({ code: "commit_hook", generation, message: COMMIT_FAILURE });
    }
    // 「先提交再推送」和「只提交」在本地那一步是同一件事：不落地这一步，推送失败的界面
    // 就会一边说「本地提交 abc 已完成」、一边留着 3 个文件与旧的领先计数。
    applyLocalCommit();
    return ok({
      committed: true,
      pushed: false,
      retryPush: true,
      oid: "abc",
      branch: branch.name,
      summary: "本地提交已完成，推送失败。",
      pushError: previewParams.get("commit") === "push" ? PUSH_FAILURE : "网络不可用：无法连接到远程。可以稍后只重试推送。",
      generation,
      snapshot: snapshot(),
    }, 500);
  },
  cloneTaskProgress: () => ok({ phase: "receiving", percent: 42, path: null, cancelling: false }, 10),
  cancelCloneTask: (id: string) => {
    cancelledClones.add(id);
    return ok(true, 10);
  },
  cloneRepository: async (_url: string, parent: string, name: string, requestId: number) => {
    const path = `${parent}/${name || "clone"}`;
    await ok(null, location.search.includes("clone=slow") ? 8000 : 800);
    if (cancelledClones.delete(`local:${requestId}`)) throw { code: "cancelled", message: "已取消克隆。" };
    return { path, opened: opened(path) };
  },
  remoteState: () => ok({ generation, remotes: [
    { name: "origin", fetchUrl: "https://github.com/example/twiglane.git", pushUrl: null },
    ...(previewParams.get("remotes") === "1" ? [] : [{ name: "upstream", fetchUrl: "https://github.com/upstream/twiglane.git", pushUrl: null }]),
  ], snapshot: snapshot() }),
  pushToRemote: (_repo: string, remote: string) => slowRemote(() => snapshot(), 900, `推送到 ${remote}`),
  addRemote: () => ok({ generation, remotes: [], snapshot: snapshot() }),
  setRemoteUrl: () => ok({ generation, remotes: [], snapshot: snapshot() }),
  // ?sync=auth：获取在没有凭据时报 HTTP(S) 认证失败，用来预览就地登录；带凭据重试即成功。
  fetchRemote: (...args: unknown[]) =>
    previewParams.get("sync") === "auth" && !args.some((arg) => arg && typeof arg === "object" && "username" in (arg as object))
      ? wait(500).then(() => Promise.reject({ code: "auth", message: "远程 github.com 拒绝了认证：需要用户名和密码或访问令牌。", authTarget: { scheme: "https", host: "github.com" } }))
      : ok(snapshot(), 900),
  pullFastForward: () => {
    branch.behind = 0;
    return ok(snapshot(), 700);
  },
  pushBranch: () =>
    slowRemote(() => {
      branch.ahead = 0;
      return snapshot();
    }, previewParams.get("remote") === "slow" ? 30_000 : 700, "推送"),
  publishBranch: () => ok(snapshot()),
  associateUpstream: () => ok(snapshot()),
  branchList: () => ok(branchData()),
  branchState: () => ok(branchData()),
  fetchBranches: () => ok(branchData(), 900),
  branchTracking: () =>
    ok({
      generation,
      branches: branches
        .filter((item) => !item.remote)
        .map((item, index) => ({
          name: item.name,
          upstream: item.upstream,
          ahead: item.upstream ? (item.current ? branch.ahead ?? 0 : index % 3 === 1 ? 2 : 0) : 0,
          behind: item.upstream ? (item.current ? branch.behind ?? 0 : index % 2 === 1 ? 3 : 0) : 0,
          gone: false,
        })),
    }),
  updateBranch: (_repo: string, name: string) => {
    if (name.includes("diverge")) {
      return Promise.reject({ code: "branch_not_fast_forward", generation, message: `${name} 与上游已经分叉，不能快进。分支保持原样；请切换到它后合并或变基。` });
    }
    return ok(branchData(), 600);
  },
  pushLocalBranch: () => ok(branchData(), 600),
  createBranch: (_repo: string, name: string) => {
    if (!branches.some((item) => item.name === name)) {
      branches.push({ name, remote: false, current: false, upstream: null, worktree: null });
    }
    generation += 1;
    return ok(branchData());
  },
  createBranchFrom: (_repo: string, name: string, _start: string, checkout: boolean) => {
    if (!branches.some((item) => !item.remote && item.name === name)) {
      branches.push({ name, remote: false, current: false, upstream: null, worktree: null });
    }
    if (checkout) {
      for (const item of branches) item.current = !item.remote && item.name === name;
      branch.name = name;
      branch.upstream = null;
      branch.ahead = 0;
      branch.behind = 0;
    }
    generation += 1;
    return ok(branchData());
  },
  renameBranch: (_repo: string, oldName: string, newName: string) => {
    const target = branches.find((item) => !item.remote && item.name === oldName);
    if (target) target.name = newName;
    if (branch.name === oldName) branch.name = newName;
    generation += 1;
    return ok(branchData());
  },
  revealPath: () => ok(undefined),
  openPath: () => ok(undefined),
  ignorePath: (_repo: string, pattern: string, local = false) => {
    const needle = pattern.replace(/^\//, "").replace(/^\*/, "");
    const tracked = files.some((item) => !item.untracked && item.path === needle);
    if (!tracked) {
      files = files.filter((item) => item.unmerged || !(item.untracked && item.path.endsWith(needle)));
    }
    generation += 1;
    const note = tracked
      ? local
        ? "已把规则写入本地排除。规则只对未跟踪文件生效，该文件仍留在改动中，索引和文件内容未改。"
        : "已把规则写入 .gitignore。规则只对未跟踪文件生效，该文件仍留在改动中，索引和文件内容未改。"
      : local
        ? "已把规则写入本地排除。该文件不再进入改动列表，这条规则也不会进入提交。"
        : "已把规则写入 .gitignore。这次修改会出现在改动列表里。";
    return ok({ snapshot: snapshot(), note });
  },
  switchBranch: async (_repo: string, name: string) => {
    if (previewParams.get("switch") === "fail") {
      await wait(250);
      throw { code: "switch_failed", generation, message: "此操作会覆盖未提交的修改，已停止。这些修改仍留在工作区。请先提交，或先临时保存，然后再继续。" };
    }
    const selected = branches.find((item) => item.name === name);
    const localName = selected?.remote ? name.slice(name.indexOf("/") + 1) : name;
    let local = branches.find((item) => !item.remote && item.name === localName);
    if (!local) {
      local = { name: localName, remote: false, current: false, upstream: selected?.remote ? name : null, worktree: null };
      branches.push(local);
    }
    for (const item of branches) item.current = item === local;
    branch.name = localName;
    branch.upstream = local.upstream;
    branch.ahead = 0;
    branch.behind = 0;
    generation += 1;
    return ok(branchData(), 250);
  },
  deleteBranch: (_repo: string, name: string) => {
    const index = branches.findIndex((item) => !item.remote && !item.current && item.name === name);
    if (index >= 0) branches.splice(index, 1);
    generation += 1;
    return ok(branchData());
  },
  deleteRemoteBranch: (_repo: string, remote: string, name: string) =>
    slowRemote(() => {
      const index = branches.findIndex((item) => item.remote && (item.name === name || item.name === `${remote}/${name}`));
      if (index >= 0) branches.splice(index, 1);
      generation += 1;
      return branchData();
    }, previewParams.get("remote") === "slow" ? 30_000 : 400, "删除远程分支"),
  setUpstream: (_repo: string, upstream: string, _generation?: number, _requestId?: number, create = false) => {
    if (create && !branches.some((item) => item.remote && item.name === upstream)) {
      branches.push({ ...branches.find((item) => !item.remote && item.current)!, name: upstream, remote: true, current: false, upstream: null });
    }
    if (!branches.some((item) => item.remote && item.name === upstream)) {
      return Promise.reject({ code: "upstream_missing", generation, message: `没有远程分支 ${upstream}。上游没有修改。` });
    }
    for (const item of branches) if (!item.remote && item.current) item.upstream = upstream;
    branch.upstream = upstream;
    generation += 1;
    return ok(branchData(), 250);
  },
  trackRemoteAs: (_repo: string, remoteBranch: string, local: string) => {
    if (branches.some((item) => !item.remote && item.name === local)) {
      return Promise.reject({ code: "branch_duplicate", generation, message: "已有同名分支，未再创建一个。" });
    }
    branches.push({ name: local, remote: false, current: false, upstream: remoteBranch, worktree: null });
    for (const item of branches) item.current = !item.remote && item.name === local;
    branch.name = local;
    branch.upstream = remoteBranch;
    generation += 1;
    return ok(branchData(), 250);
  },
  tagState: () => ok({ generation, tags: mockTags.map((item) => ({ ...item })), snapshot: snapshot() }),
  createTag: (_repo: string, name: string, target: string, message: string) => {
    const targetOid = target === "HEAD" ? commits[0].oid : (commits.find((item) => item.oid.startsWith(target))?.oid ?? commits[0].oid);
    const commit = commits.find((item) => item.oid === targetOid) ?? commits[0];
    const nowSeconds = Math.floor(Date.now() / 1000);
    const [subject, ...rest] = message.split("\n");
    const annotated = message.trim() !== "";
    mockTags = mockTags.filter((item) => item.name !== name);
    mockTags.push({
      name,
      targetOid,
      message: annotated ? subject : "",
      createdAt: annotated ? nowSeconds : commit.authoredAt,
      annotated,
      signed: false,
      tagger: annotated ? "林一帆" : null,
      taggedAt: annotated ? nowSeconds : null,
      body: annotated ? rest.join("\n").trim() : "",
      commitSubject: commit.summary,
      commitAuthor: commit.authorName,
      committedAt: commit.authoredAt,
    });
    sortMockTags();
    generation += 1;
    return ok({ generation, tags: mockTags.map((item) => ({ ...item })), snapshot: snapshot() });
  },
  deleteTag: (_repo: string, name: string) => {
    mockTags = mockTags.filter((item) => item.name !== name);
    generation += 1;
    return ok({ generation, tags: mockTags.map((item) => ({ ...item })), snapshot: snapshot() });
  },
  tagRemoteState: () => {
    if (previewParams.get("tags") === "offline") return Promise.reject({ code: "tag_remote_failed", message: "无法读取远程标签。 fatal: unable to access remote" });
    return ok([...remoteTagOids].map(([name, oid]) => ({ name, oid, objectOid: oid })));
  },
  /**
   * 标签区间：mock 的提交是一条线性主线，head 到 base（不含）之间就是区间；没有 base 时到仓库起点。
   * ?tagRange=unsupported 模拟旧远端组件，?tagRange=error 模拟读取失败，?tagRange=hang 一直加载。
   */
  tagRange: (_repo: string, headOid: string, baseOid: string | null, offset: number) => {
    const mode = previewParams.get("tagRange");
    if (mode === "unsupported") {
      return Promise.reject({ code: "remote_unsupported", generation, message: "当前远端组件不支持读取标签区间，请更新远端组件。" });
    }
    if (mode === "error") {
      return Promise.reject({ code: "git_failed", generation, message: "读取标签区间失败。 fatal: bad object" });
    }
    if (mode === "hang") return new Promise(() => {});
    const headIndex = commits.findIndex((item) => item.oid === headOid);
    const baseIndex = baseOid ? commits.findIndex((item) => item.oid === baseOid) : commits.length;
    if (headIndex < 0 || baseIndex < 0) {
      return Promise.reject({ code: "invalid_revision", generation, message: "找不到这个提交。" });
    }
    const range = baseIndex > headIndex ? commits.slice(headIndex, baseIndex) : [];
    const pageSize = 100;
    return ok({
      generation,
      headOid,
      baseOid,
      total: range.length,
      offset,
      pageSize,
      hasMore: offset + pageSize < range.length,
      commits: range.slice(offset, offset + pageSize),
      inCurrentBranch: offset === 0 ? true : null,
    }, 220);
  },
  pushTag: (_repo: string, _remote: string, name: string) => {
    const tag = mockTags.find((item) => item.name === name);
    if (tag) remoteTagOids.set(tag.name, tag.targetOid);
    generation += 1;
    return ok({ generation, tags: mockTags.map((item) => ({ ...item })), snapshot: snapshot() });
  },
  historyPage: (
    _repo: string,
    query: string,
    offset: number,
    _generation?: number,
    _requestId?: number,
    filters?: { scope?: string; author?: string; path?: string; branches?: string[] },
  ) => {
    const needle = query.trim().toLowerCase();
    const author = filters?.author?.trim().toLowerCase() ?? "";
    // 任务范围 range:<起点>：只列起点之后到 HEAD 的提交（mock 里是线性的前几条）。
    const rangeBase = filters?.scope?.startsWith("range:") ? filters.scope.slice("range:".length) : null;
    const rangeEnd = rangeBase ? commits.findIndex((item) => item.oid === rangeBase) : -1;
    const scoped = rangeBase ? commits.slice(0, rangeEnd < 0 ? 0 : rangeEnd) : commits;
    const matched = scoped.filter((item) => {
      const text = !needle || item.summary.toLowerCase().includes(needle) || item.oid.toLowerCase().startsWith(needle);
      const who = !author || item.authorName.toLowerCase().includes(author);
      return text && who;
    });
    const activeBranches = filters?.branches && filters.branches.length > 0 ? [...filters.branches] : branch.name ? [branch.name] : [];
    return ok({
      generation,
      query,
      offset,
      pageSize: 100,
      hasMore: false,
      state: matched.length ? "ok" : "no_match",
      commits: matched,
      scope: filters?.branches && filters.branches.length > 0 ? "branches" : (filters?.scope ?? "current"),
      branches: activeBranches,
      head: branch.name,
    });
  },
  blameView: (_repo: string, path: string, revision: string | null, generation: number, _request?: number, options?: { ignoreWhitespace: boolean; detectMoves: boolean; ignoreRevs: boolean }) => {
    // 预览：有固定样例的文件按样例给内容；其余文件按差异样例的新侧拼出一份 120 行左右的正文。
    const sample = sampleFor(path);
    const text = (sample ? (revision ? sample.before : sample.after) : Array.from({ length: 120 }, (_, index) => `   const value${index} = compute("${path}", ${index}); // 预览行 ${index + 1}`).join("\n")).split("\n");
    const base = mockFileBlame("src/App.svelte", generation)!;
    const ranges: { start: number; count: number; commit: number; origStart: number }[] = [];
    // 第一段故意很长（一次初始化写下的大段内容）：段标题必须吸顶，滚到段中间也看得见是谁写的。
    let line = 1;
    let step = 0;
    while (line <= text.length) {
      const count = Math.min(text.length - line + 1, step === 0 ? Math.min(36, text.length) : 2 + (step % 5));
      ranges.push({ start: line, count, commit: revision ? step % 3 : [0, 1, 2, 3][step % 4], origStart: line });
      line += count;
      step += 1;
    }
    const wanted = options ?? { ignoreWhitespace: false, detectMoves: false, ignoreRevs: true };
    return ok({
      blame: { ...base, path, lines: text.length, ranges },
      text,
      revision,
      ignoreRevsAvailable: true,
      options: wanted,
    }, 160);
  },
  fileBlame: (_repo: string, path: string, generation: number) => {
    const blame = mockFileBlame(path, generation);
    return blame ? ok(blame, 120) : Promise.reject({ code: "blame_untracked", message: "这个文件还没有提交过，没有可以追溯的历史。" });
  },
  fileHistory: (_repo: string, path: string, offset: number, _generation?: number, _requestId?: number, filters?: { scope?: string; query?: string }) =>
    ok({
      generation,
      path,
      offset,
      pageSize: 100,
      hasMore: false,
      state: "ok",
      commits: commits.slice(0, 8).filter((item) => !filters?.query || item.summary.toLowerCase().includes(filters.query.toLowerCase())),
      scope: filters?.scope ?? "current",
      branches: ["main"],
      head: "main",
    }),
  commitBranches: (_repo: string, oid: string) => {
    const index = Math.max(0, commits.findIndex((item) => item.oid === oid));
    const list = [
      ...(index < 40 ? [{ name: branch.name, remote: false, current: true }] : []),
      ...(index > 2 ? [{ name: "main", remote: false, current: false }, { name: "origin/main", remote: true, current: false }] : []),
      ...(index % 2 === 0 ? [{ name: "origin/feature/modern-ui", remote: true, current: false }, { name: "upstream/feature/modern-ui", remote: true, current: false }] : []),
      ...(index > 6 ? Array.from({ length: 14 }, (_, n) => ({ name: `release/2026.${n + 1}`, remote: false, current: false })) : []),
    ];
    return ok({ generation, oid, branches: list, total: list.length, current: branch.name }, 40);
  },
  compareFileDiff: (
    _repo: string,
    _base: string,
    _head: string,
    path: string,
    _generation?: number,
    _requestId?: number,
    _offset = 0,
    _limit = 0,
    _context?: number,
    _asText?: boolean,
    _diffAlgorithm?: DiffAlgorithm,
  ) => ok(withHeaders(diffFor(path, false, _repo, _base, _head)), 200),
  /** 多选提交的最终结果：两点之间的净文件清单（mock 固定一份，含改名与删除）。 */
  compareFiles: (_repo: string, base: string | null, head: string) => previewParams.get("history") === "compare-error"
    ? Promise.reject({ code: "history_failed", message: "无法读取提交中的文件： git 命令返回非零状态。" })
    : ok({
    generation,
    base,
    head,
    files: [
      { path: "src/App.svelte", originalPath: null, status: "modified", additions: 21, deletions: 9 },
      { path: "src/app.css", originalPath: null, status: "modified", additions: 12, deletions: 4 },
      { path: "src/lib/components/Icon.svelte", originalPath: null, status: "added", additions: 29, deletions: 0 },
      { path: "docs/guide/start.md", originalPath: "docs/start.md", status: "renamed", additions: 3, deletions: 1 },
      { path: "src/lib/old.ts", originalPath: null, status: "deleted", additions: 0, deletions: 41 },
    ],
  }, 220),
  /** ?cliora=1：预览里的 cliora 审查链接，起点是第 5 条提交（范围内 4 个提交）。 */
  clioraReviewRequest: (url: string) => {
    const params = new URL(url).searchParams;
    const reviewId = params.get("reviewId") ?? "preview-review";
    const sessionId = params.get("sessionId") ?? "preview-session";
    if (!previewSources.has(reviewId) && previewSources.size >= 8) return Promise.reject({ code: "source_capacity", message: "已保留 8 个审查来源，请明确关闭一项后重新发起。" });
    previewSources.set(reviewId, previewSources.get(reviewId) ?? { version: params.get("v") ?? "3", sessionId, revision: 0 });
    const request: ClioraReviewSource = { protocolVersion: params.get("v") === "2" ? 2 : 3,
      reviewId, sessionId, worktreePath: params.get("worktreePath") ?? recent[0]?.path ?? "C:/Users/dev/project/twiglane",
      baseline: params.get("nobase") === "1" ? null : params.get("baseline") ?? commits[4].oid,
      workspaceId: params.get("workspaceId"), repositoryId: params.get("repositoryId"), workspaceName: params.get("workspaceName"),
    };
    previewSources.get(reviewId)!.request = request;
    return ok(request, 80);
  },
  clioraReviewReceipt: (reviewId: string, sessionId: string, accepted: boolean, reason: string | null) => {
    const source = previewSources.get(reviewId);
    if (!source || source.sessionId !== sessionId) return Promise.reject({ code: "source_expired", message: "审查来源已失效，请重新发起。" });
    const params = new URLSearchParams({ v: source.version, event: accepted ? "accepted" : "rejected", reviewId, sessionId });
    source.accepted = accepted;
    // 与原生一致：只在接受时记录 acceptedAt，用来显示「刚刚接受 / 最新发起」。
    if (accepted) source.acceptedAt = Date.now();
    if (!accepted) { params.set("reason", reason ?? "open_failed"); previewSources.delete(reviewId); }
    previewReviewEvidence.receipts.push("cliora://review?" + params.toString());
    return ok(undefined);
  },
  clioraReviewSources: () => ok({ sources: [...previewSources.values()].filter((entry) => entry.accepted && entry.request).map((entry) => ({ source: entry.request!, result: entry.result ?? null, lastReturn: entry.lastReturn ?? null, acceptedAt: entry.acceptedAt ?? null })), expiredPending: 0 }),
  clioraReviewForget: (reviewId: string) => { previewSources.delete(reviewId); return ok(undefined); },
  clioraReviewReturn: (reviewId: string, sessionId: string, outcome: string, headOid: string | null) => {
    const source = previewSources.get(reviewId);
    if (!source || source.sessionId !== sessionId) return Promise.reject({ code: "source_expired", message: "审查来源已失效，请重新发起。" });
    // ?return=unknown：原生读不到来源工作树状态时如实回送 unknown（不当成干净）。
    const unknown = previewParams.get("return") === "unknown";
    const uncommitted = snapshot().files.length;
    const worktreeState = unknown ? "unknown" : uncommitted ? "dirty" : "clean";
    const params = new URLSearchParams({ v: source.version, event: "returned", reviewId, sessionId, outcome, worktreeState });
    if (headOid) params.set("headOid", headOid);
    if (source.version === "3") params.set("resultRevision", String(++source.revision));
    source.lastReturn = { revision: source.revision, declaration: { reviewId, sessionId, outcome: outcome as "reviewed" | "committed" | "merged", headOid, worktreeState, meta: [] } };
    previewReviewEvidence.returns.push({ url: "cliora://review?" + params.toString(), uncommitted: unknown ? -1 : uncommitted });
    return ok(unknown ? { worktreeState, uncommitted: null } : { worktreeState, uncommitted });
  },
  /**
   * feedback-v1 的准备路径：?feedback=fail 模拟原生校验/写入失败。成功时只返回标识与 digest，
   * 深链里没有正文、路径或代码。浏览器预览没有真实文件、ACL 或系统 scheme 路由。
   */
  prepareReviewFeedback: (request: {
    reviewId: string;
    sessionId: string;
    resultRevision: number;
    worktreePath: string;
    rangeVersion: string;
    baselineOid: string;
    headOid: string;
    comments: { id: string; body: string }[];
  }) => {
    const source = previewSources.get(request.reviewId);
    if (!source || !source.accepted || source.sessionId !== request.sessionId) {
      return Promise.reject({ code: "source_expired", message: "审查来源已失效，请从 Cliora 重新发起。" });
    }
    if (request.resultRevision !== source.revision) {
      return Promise.reject({ code: "stale_result", message: "这批意见对应的结果版本已经变化，请重新读取任务后再准备。" });
    }
    if (request.comments.length === 0 || request.comments.length > 64) {
      return Promise.reject({ code: "feedback_invalid", message: "这批意见的条数不合法，未准备交接。" });
    }
    if (previewParams.get("feedback") === "fail") {
      return Promise.reject({ code: "feedback_write_failed", message: "无法写入意见交接文件，未打开 cliora。" });
    }
    const feedbackId = "9b8c7d6e-5f40-4213-8495-b6c7d8e9f0a2";
    const digest = "d".repeat(64);
    const url =
      "cliora://review-feedback?v=1&feedbackId=" + feedbackId + "&reviewId=" + request.reviewId +
      "&sessionId=" + request.sessionId + "&resultRevision=" + request.resultRevision + "&digest=" + digest;
    previewReviewEvidence.feedback.push({ url, count: request.comments.length });
    return ok({ feedbackId, digest, commentCount: request.comments.length, url }, 60);
  },
  cherryPickCommits: () => ok({ generation, created: 1, headOid: branch.headOid, conflicted: false, skipped: [], note: "已按从旧到新拣选到当前分支。没有推送。", snapshot: snapshot() }),
  /**
   * 预览/确认还原。只模拟成功路径；冲突仍由 ?merge=conflict 的合并 mock 覆盖。
   * 这不是真实 Git 行为，只用于打开还原弹层与核对还原文案。
   */
  revertCommits: (_repo: string, oids: string[], expectedHead: string, confirm: boolean) => {
    const targets = oids.map((oid) => {
      const commit = commits.find((item) => item.oid === oid) ?? commits[0];
      return { oid: commit.oid, summary: commit.summary, authorName: commit.authorName, authoredAt: commit.authoredAt };
    });
    if (!confirm) {
      return ok({
        generation, code: "ok", eligible: true, wrote: false, headOid: expectedHead, targets,
        created: 0, conflicted: false,
        note: `将按由新到旧的顺序还原 ${targets.length} 个提交。不会推送。取消不会写入。`,
        snapshot: snapshot(),
      });
    }
    generation += 1;
    branch.ahead += 1;
    branch.headOid = "e".repeat(40);
    return ok({
      generation, code: "ok", eligible: true, wrote: true, headOid: branch.headOid, targets,
      created: targets.length, conflicted: false,
      note: "已按由新到旧的顺序创建逆向提交。原提交仍在历史中。没有推送。",
      snapshot: snapshot(),
    });
  },
  /**
   * 预览/确认修订最近提交。只模拟成功路径；失败、无变化和过期确认由前端测试覆盖。
   */
  amendCommit: (_repo: string, expectedHead: string, message: string | null, includeStaged: boolean, _token: string | null, confirm: boolean) => {
    const commit = commits.find((item) => item.oid === expectedHead) ?? commits[0];
    const original = `${commit.summary}\n\n这次提交重新组织了主界面：\n- 顶栏集中同步操作\n- 改动列表分组并支持全部暂存`;
    const stagedPaths = files.filter((item) => !item.untracked && item.staged !== "none").map((item) => item.path);
    const changed = [
      { path: "src/App.svelte", originalPath: null, status: "modified", additions: 9, deletions: 7 },
      { path: "src/app.css", originalPath: null, status: "modified", additions: 12, deletions: 4 },
    ];
    if (!confirm) {
      return ok({
        generation, code: "ok", eligible: true, wrote: false, headOid: commit.oid,
        parentOid: commit.parents[0] ?? null, summary: commit.summary, message: original,
        files: changed, stagedPaths, stagedToken: "f".repeat(64),
        note: "已核对唯一远程的分支、tag 与本地推送记录，没有发现这个提交。确认时会再次核对。不会推送。",
        snapshot: snapshot(),
      });
    }
    const next = (message ?? original).trim() || original.trim();
    generation += 1;
    branch.ahead += 1;
    branch.headOid = "d".repeat(40);
    return ok({
      generation, code: "ok", eligible: true, wrote: true, headOid: branch.headOid,
      parentOid: commit.parents[0] ?? null, summary: next.split("\n")[0], message: next,
      files: changed, stagedPaths, stagedToken: "f".repeat(64),
      note: includeStaged
        ? "已用新的修订提交替换最近提交，当前暂存改动已纳入；未暂存和未跟踪文件没有加入。没有推送。"
        : "已用新的修订提交替换最近提交，只更新了说明；原提交树和当前暂存区保持不变。没有推送。",
      snapshot: snapshot(),
    });
  },
  checkoutCommit: () => ok({ ...snapshot(), branch: { ...snapshot().branch, detached: true, name: null } }),
  commitDetail: (_repo: string, oid: string) => {
    // ?history=hang：最新的两条提交详情永不返回，用来复现「旧批次在途请求不结束、新选择还要能读」。
    // ?history=detail-error：所有详情都失败，用来核对失败说明与「重新读取」恢复入口。
    const historyMode = previewParams.get("history") ?? "";
    if (historyMode === "hang" && commits.slice(0, 2).some((item) => item.oid === oid)) return new Promise(() => {});
    if (historyMode === "detail-error") {
      return Promise.reject({ code: "detail_failed", message: "提交详情读取失败： git 命令返回非零状态。" });
    }
    const commit = commits.find((item) => item.oid === oid) ?? commits[0];
    return ok({
      generation,
      commit,
      body: commit.summary + "\n\n这次提交重新组织了主界面：\n- 顶栏集中同步操作\n- 改动列表分组并支持全部暂存\n- 统一的对话框与提示样式" + (previewParams.get("body") === "long" ? "\n- 长说明的一行".repeat(30) : ""),
      root: false,
      merge: commit.parents.length > 1,
      selectedParent: commit.parents[0],
      files: previewParams.has("preview") ? [{ path: previewParams.get("preview") === "archive" ? "assets/images.zip" : "assets/logo.png", originalPath: null, status: "modified", additions: null, deletions: null, binary: true, oldSize: 81920, newSize: 146752 }] : previewParams.get("files") === "many" ? Array.from({ length: 24 }, (_, index) => ({ path: `src/generated/file-${index}.ts`, originalPath: null, status: "modified", additions: index + 1, deletions: index % 3 })) : [
        // ?commitdoc=1 给这次提交加一个 Markdown 文件：历史/提交差异里的「阅读文档」入口
        // 需要一份真实存在的 Markdown 版本才能验证，默认数据保持不变（不影响既有对照截图）。
        ...(previewParams.get("commitdoc") === "1"
          ? [{ path: "README.md", originalPath: null, status: "modified" as const, additions: 6, deletions: 2 }]
          : []),
        { path: "src/App.svelte", originalPath: null, status: "modified", additions: 9, deletions: 7 },
        { path: "src/app.css", originalPath: null, status: "modified", additions: 12, deletions: 4 },
        { path: "src/lib/components/Icon.svelte", originalPath: null, status: "added", additions: 29, deletions: 0 },
        { path: "src/lib/old.ts", originalPath: null, status: "deleted", additions: 0, deletions: 41 },
      ],
    });
  },
  /**
   * 任务只读范围（R1）。?task=error 让起点校验失败，?task=empty 返回成功但空的任务，
   * 默认返回「提交 + 未提交改动」都有的净结果：起点、提交数、文件队列与净差异一次给全。
   */
  taskReview: (_repo: string, baseline: string, generation: number) => {
    const mode = previewParams.get("task") ?? "";
    if (mode === "error") {
      return Promise.reject({
        code: "baseline_missing",
        message: `起点 ${baseline} 不是当前分支的祖先，任务范围没有建立。`,
      });
    }
    const empty = mode === "empty";
    // ?task=long：一个 288 行的新增长文件夹在一串短文件中间，复现「长块后面滚不下去 / 点不过去」。
    const longFiles = mode === "long"
      ? [
          ...Array.from({ length: 7 }, (_, i) => ({ path: `docs/flow/0${i}-step.md`, originalPath: null, status: "added", additions: 40 + i * 13, deletions: 0 })),
          { path: "docs/flow/workflow.yaml", originalPath: null, status: "added", additions: 288, deletions: 0 },
          ...Array.from({ length: 6 }, (_, i) => ({ path: `docs/flow/task-runs/T${i}-run.md`, originalPath: null, status: "added", additions: i % 2 ? 1 : 42, deletions: 0 })),
        ]
      : null;
    const files = longFiles ?? [
      { path: "src/App.svelte", originalPath: null, status: "modified", additions: 18, deletions: 6 },
      { path: "src/lib/components/FileList.svelte", originalPath: null, status: "modified", additions: 42, deletions: 11 },
      { path: "src/lib/components/TaskReview.svelte", originalPath: null, status: "added", additions: 96, deletions: 0 },
      { path: "src/lib/review-progress.svelte.ts", originalPath: null, status: "modified", additions: 7, deletions: 3 },
      { path: "docs/guide/task-review.md", originalPath: "docs/task-review.md", status: "renamed", additions: 12, deletions: 4 },
      { path: "src/lib/legacy-panel.ts", originalPath: null, status: "deleted", additions: 0, deletions: 58 },
      { path: "src/assets/screenshot.png", originalPath: null, status: "modified", additions: null, deletions: null, binary: true, oldSize: 81_920, newSize: 146_752 },
      { path: "src/lib/scratch.ts", originalPath: null, status: "added", additions: 9, deletions: 0, untracked: true },
    ];
    return ok({
      generation,
      worktree: _repo,
      baselineRef: baseline,
      baselineOid: /^[0-9a-f]{40}$/.test(baseline) ? baseline : "3d1c8f0a2b4e6d8c0a1f3b5d7e9c2a4b6d8e0f1a",
      headOid: branch.headOid,
      branch: { ...branch },
      commits: empty ? [] : commits.slice(0, 4),
      commitCount: empty ? 0 : 4,
      commitsTruncated: false,
      files: empty ? [] : files,
      filesTotal: empty ? 0 : files.length,
      filesTruncated: false,
      additions: empty ? 0 : 184,
      deletions: empty ? 0 : 82,
      dirty: !empty,
      untrackedFiles: empty ? 0 : 1,
      conflicted: false,
      empty,
      rangeVersion: `task:${baseline}:${branch.headOid}:dirty`,
      message: empty ? "起点之后没有任何提交，也没有净改动。" : "任务范围包含 4 个提交，工作区还有未提交改动；任务范围与本次提交范围是两件事。",
    }, 260);
  },
  loadTaskDiff: (
    _repo: string,
    _baseline: string,
    _head: string,
    path: string,
    _generation: number,
    _request: number,
    _original: string | null,
    offset = 0,
    _limit = 0,
    _context?: number,
    _asText?: boolean,
    _diffAlgorithm?: DiffAlgorithm,
  ) => {
    const diff = withHeaders(path.startsWith("docs/flow/") ? addedDiff(path) : diffFor(path, false));
    // ?task=long 模拟远端读取的慢响应：块先以读取占位出现，再撑开到真实高度。
    return ok(offset > 0 ? { ...diff, offset, lines: [], hunks: [] } : diff, previewParams.get("task") === "long" ? 900 : 120);
  },
  taskReviewToken: (_repo: string, baselineOid: string, _head: string, relative: string, generation: number) => ok({
    generation,
    path: relative,
    baselineOid,
    state: "current",
    token: `task:${baselineOid}:${relative}`,
    status: "modified",
    untracked: false,
    unmerged: false,
    baselineVersion: `blob:${relative}`,
    contentVersion: `worktree:${relative}`,
    truncated: false,
    message: "",
  }, 60),
  commitFileDiff: (
    _repo: string,
    _oid: string,
    _parent: string,
    path: string,
    _generation?: number,
    _requestId?: number,
    _offset = 0,
    _limit = 0,
    _context?: number,
    _asText?: boolean,
    _diffAlgorithm?: DiffAlgorithm,
  ) => {
    const base = withHeaders(diffFor(path, false));
    // 提交差异同样给出两个固定提交的来源：改动前是父提交，改动后是这次提交。
    const document = markdownSides(_repo, path, path, false, _parent);
    if (document) {
      document.new = { revision: _oid, path };
      base.document = document;
    }
    return ok(previewParams.has("preview") ? {
      ...base, binary: true, lines: [], hunks: [], oldSize: 81920, newSize: 146752,
      preview: { repository: _repo, old: { revision: _parent, path }, new: { revision: _oid, path } },
    } : base);
  },
  repositoryCreateEntry: async (_repo: string, relative: string, kind: "file" | "directory", _generation: number, _request: number) => {
    await wait(150);
    if (entryMode === "stale" && !entryStaleServed) {
      entryStaleServed = true;
      return Promise.reject(entryStaleFailure("新建"));
    }
    const result = mockCreateEntry(relative, kind, entryMode);
    if ("error" in result) return Promise.reject(result.error);
    generation += 1;
    markEntryChanges(result.path);
    return snapshot();
  },
  repositoryCopyEntry: async (_repo: string, source: string, target: string, _generation: number, _request: number) => {
    await wait(150);
    if (entryMode === "stale" && !entryStaleServed) {
      entryStaleServed = true;
      return Promise.reject(entryStaleFailure("复制"));
    }
    const result = mockCopyEntry(source, target, entryMode);
    if ("error" in result) return Promise.reject(result.error);
    generation += 1;
    markEntryChanges(result.path);
    return snapshot();
  },
  repositoryMoveEntry: async (_repo: string, source: string, target: string, _generation: number, _request: number) => {
    await wait(150);
    if (entryMode === "stale" && !entryStaleServed) {
      entryStaleServed = true;
      return Promise.reject(entryStaleFailure("移动"));
    }
    const result = mockMoveEntry(source, target, entryMode);
    if ("error" in result) return Promise.reject(result.error);
    generation += 1;
    dropEntryChanges(source);
    markEntryChanges(result.path);
    return snapshot();
  },
  repositoryDeleteEntry: async (_repo: string, relative: string, _generation: number, _request: number) => {
    await wait(150);
    if (entryMode === "stale" && !entryStaleServed) {
      entryStaleServed = true;
      return Promise.reject(entryStaleFailure("删除"));
    }
    const result = mockDeleteEntry(relative, entryMode);
    if ("error" in result) return Promise.reject(result.error);
    generation += 1;
    dropEntryChanges(relative);
    return snapshot();
  },
  // 批量删除：真实后端一次取锁、一次刷新；mock 只模拟"逐条处理、缺失记 skipped"的结果形状。
  repositoryDeleteEntries: async (_repo: string, relatives: string[], _permanent: boolean, _generation: number, _request: number) => {
    await wait(200);
    const deleted: string[] = [];
    const skipped: string[] = [];
    const failures: { path: string; code: string; message: string }[] = [];
    for (const relative of relatives) {
      const result = mockDeleteEntry(relative, entryMode);
      if ("error" in result) {
        if (result.error.code === "entry_missing") skipped.push(relative);
        else failures.push({ path: relative, ...result.error });
        continue;
      }
      deleted.push(relative);
      dropEntryChanges(relative);
    }
    if (deleted.length > 0) generation += 1;
    return { snapshot: await snapshot(), deleted, skipped, failures };
  },
  repositoryDirectory: (_repo: string, relative: string, includeIgnored: boolean, generation: number) => {
    if (relative === "broken") {
      return Promise.reject({ code: "path_unreadable", message: "无法读取这个目录：权限不足。" });
    }
    return ok(mockDirectory(relative, includeIgnored, generation), 40);
  },
  repositoryFileContent: (_repo: string, relative: string, offset: number, limit: number | undefined, generation: number) => {
    if (relative === "assets/permission.txt") {
      return Promise.reject({ code: "path_unreadable", message: "无法读取这个文件：权限不足。" });
    }
    return ok(mockFilePage(relative, offset, limit, generation), 40);
  },
  repositoryEditSnapshot: (_repo: string, relative: string, generation: number) =>
    ok(mockEditSnapshot(relative, generation, previewParams.get("edit")), 60),
  repositoryEditSave: async (_repo: string, relative: string, expectedDigest: string, content: string, _generation: number) => {
    await wait(160);
    // 保存成功推进代次，与真实后端一致：随后的状态刷新按新代次读取。
    const result = mockEditSave(relative, expectedDigest, content, generation + 1, previewParams.get("edit"));
    if ("error" in result) return Promise.reject(result.error);
    generation += 1;
    return result.snapshot;
  },
  /**
   * 只读文档正文：?doc=error 演示读取失败，?doc=large 演示超过排版预览上限时仍可读源码，
   * ?doc=stale 让第一次请求报 stale，用来核对按新代次重读。
   */
  repositoryDocument: (
    _repo: string,
    source: { revision: string; path: string },
    generation: number,
    _request: number,
    mode: "document" | "source" = "document",
    offset = 0,
    limit: number | undefined,
  ) => {
    if (previewParams.get("doc") === "error") {
      return Promise.reject({ code: "document_read", message: "无法读取这个版本的正文。" });
    }
    if (previewParams.get("doc") === "large" && mode === "document") {
      return ok({
        ...mockDocument(source, "document", 0, limit, generation),
        kind: "tooLarge",
        text: null,
        truncated: true,
        message: "文档超过 2 MiB 排版预览上限，请查看源码。",
      });
    }
    const document = mockDocument(source, mode, offset, limit, generation);
    // 改动前一侧（暂存区）在预览里也要和改动后不同，否则看不出「读的是哪个版本」。
    if (document.kind === "text" && source.revision === "index") {
      if (document.text !== null) {
        document.text = `> 预览 mock：这是暂存区版本，正文与工作区可能不同。\n\n${document.text}`;
      }
      if (document.lines.length > 0) {
        document.lines = ["> 预览 mock：这是暂存区版本。", "", ...document.lines];
      }
    }
    return ok(document, 40);
  },
  documentResource: (_repo: string, source: { revision: string; path: string }, generation: number) =>
    ok(mockDocumentResource(source, generation), 40),
  documentRemoteImage: () =>
    ok({
      generation: 0,
      kind: "image",
      size: 68,
      dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      entries: [],
      truncated: false,
      message: "",
      lfsOid: null,
      canDownload: false,
    }, 300),
  openDocumentUrl: () => ok(undefined, 0),
  cancelDocumentResources: () => ok(undefined, 0),
  repositoryContentSearch: (
    _repo: string,
    query: string,
    scope: { kind?: string; path?: string } | undefined,
    _includeIgnored: boolean,
    limit: number | undefined,
    generation: number,
  ) => {
    // ?search=error 用来演示搜索的局部失败：界面必须显示原因，而不是「没有匹配」。
    if (previewParams.get("search") === "error") {
      return Promise.reject({ code: "io", message: "搜索时有一个目录读取失败。" });
    }
    return ok(mockContentSearch(query, scope, limit, generation), 60);
  },
  repositoryPathSearch: (
    _repo: string,
    query: string,
    directory: string | null,
    includeIgnored: boolean,
    _limit: number | undefined,
    generation: number,
  ) => {
    // ?filter=truncated 演示树过滤的全仓补齐被截断：界面必须说结果不完整，而不是「没有更多匹配」。
    // ?filter=error 演示补齐整体失败：界面要给原因和就地重试，而不是只说「没有匹配的路径」。
    if (previewParams.get("filter") === "error") {
      return Promise.reject({ code: "io", message: "无法遍历 vendor 目录。" });
    }
    if (previewParams.get("filter") === "truncated") {
      const entries = Array.from({ length: 70 }, (_item, index) => ({
        path: `vendor/generated/part-${String(index).padStart(2, "0")}.ts`,
        kind: "file" as const,
        ignored: false,
      }));
      return ok(
        { generation, query, directory, includeIgnored, scanned: 320, entries, truncated: true, message: "路径结果达到上限。" },
        60,
      );
    }
    return ok(mockPathSearch(query, directory, includeIgnored, generation), 60);
  },
  filePreview: (_repo: string, source: { revision?: string; path?: string } | null | undefined, _generation: number, download = false) => {
    const rev = source?.revision ?? "";
    const isOld = rev === "HEAD" || rev === "index" || rev.startsWith("000") || rev.endsWith("~1");
    return ok({
      generation,
      kind: previewParams.get("preview") === "archive" ? "archive" : previewParams.get("preview") === "lfs" && !download ? "lfs" : "image",
      size: isOld ? 18_432 : 21_870,
      dataUrl: isOld ? MOCK_LOGO_OLD_DATA_URL : MOCK_LOGO_NEW_DATA_URL,
      entries: Array.from({ length: 2000 }, (_, index) => ({ name: `assets/images/photo-${String(index).padStart(4, "0")}.png`, size: 2048 + index, directory: false })),
      message: previewParams.get("preview") === "lfs" && !download ? "LFS 内容尚未下载。" : "",
      truncated: false,
      lfsOid: previewParams.get("preview") === "lfs" ? "a".repeat(64) : null,
      canDownload: previewParams.get("preview") === "lfs" && !download,
    });
  },
  stashState: (_repo: string, include: boolean) => ok(stashData(include)),
  saveStash: (_repo: string, include: boolean, message: string) => {
    const oid = "12345678abcdef12345678abcdef12345678abcd";
    stashRecords.unshift({ oid, message, committedAt: now, parentOid: branch.headOid });
    files = [];
    generation += 1;
    return ok({ oid, note: "当前改动已临时保存，工作区已恢复干净。", state: stashData(include) });
  },
  applyStash: (_repo: string, oid: string) => {
    if (files.length === 0) files = [file("src/lib/restored.ts", "none", "none", { untracked: true })];
    generation += 1;
    return ok({ generation, oid, kept: true, operation: "stash", conflicted: false, conflictPaths: [], canAbortMerge: false, note: "临时保存已恢复，原记录仍保留。", snapshot: snapshot() });
  },
  popStash: (_repo: string, oid: string) => {
    if (previewParams.get("stash") === "conflict") {
      generation += 1;
      return ok({
        generation,
        oid,
        kept: true,
        operation: "stash",
        conflicted: true,
        conflictPaths: ["src/App.svelte"],
        canAbortMerge: false,
        note: "恢复发生冲突，原保存记录仍保留。这不是分支合并，没有可中止的合并。",
        snapshot: snapshot(),
      });
    }
    stashRecords = stashRecords.filter((item) => item.oid !== oid);
    if (files.length === 0) files = [file("src/lib/restored.ts", "none", "none", { untracked: true })];
    generation += 1;
    return ok({
      generation,
      oid,
      kept: false,
      operation: "stash",
      conflicted: false,
      conflictPaths: [],
      canAbortMerge: false,
      note: "临时保存已恢复并删除原记录。",
      snapshot: snapshot(),
    });
  },
  stashDetail: (_repo: string, oid: string) => {
    const record = stashRecords.find((item) => item.oid === oid) ?? { oid, message: "", committedAt: now };
    return ok({
      generation,
      oid: record.oid,
      message: record.message,
      committedAt: record.committedAt,
      files: [
        { path: "src/App.svelte", originalPath: null, status: "modified", untracked: false, additions: 4, deletions: 2, binary: false },
        { path: "src/lib/components/ScratchNote.svelte", originalPath: null, status: "added", untracked: true, additions: 12, deletions: 0, binary: false },
      ],
    });
  },
  stashFileDiff: (
    _repo: string,
    _oid: string,
    path: string,
    untracked: boolean,
    _generation?: number,
    _requestId?: number,
    _original: string | null = null,
    _offset = 0,
    _limit = 0,
    _context?: number,
    _asText?: boolean,
    _diffAlgorithm?: DiffAlgorithm,
  ) => {
    if (untracked) {
      const content = ["<script lang=\"ts\">", "  export let title = \"草稿\";", "</script>", "<p>{title}</p>"];
      const diffLines: DiffLine[] = [
        { kind: "hunk", text: `@@ -0,0 +1,${content.length} @@`, oldNo: null, newNo: null, hunkIndex: 0 },
        ...content.map((text, idx) => ({ kind: "add", text: `+${text}`, oldNo: null, newNo: idx + 1, hunkIndex: 0 })),
      ];
      return ok({
        generation,
        path,
        staged: false,
        binary: false,
        text: null,
        summary: `未跟踪文件，新增 ${content.length} 行。`,
        additions: content.length,
        deletions: 0,
        complete: true,
        truncated: false,
        snapshot: "stash-untracked",
        hunks: [{ index: 0, header: `@@ -0,0 +1,${content.length} @@`, complete: true, stageable: false, startLine: 0, lineCount: diffLines.length }],
        lines: diffLines,
        offset: 0,
        totalLines: diffLines.length,
      });
    }
    return ok(withHeaders(diffFor(path, false)));
  },
  stashCount: () =>
    ok({
      generation,
      count: stashRecords.length,
      records: stashRecords.map((item) => ({ ...item })),
    }, 30),
  stashRestoreFilePreview: (_repo: string, oid: string, relative: string, untracked: boolean) => {
    const existing = files.find((item) => item.path === relative);
    const worktreeDirty = Boolean(existing && (existing.unstaged !== "none" || existing.untracked));
    const stagedDirty = Boolean(existing && existing.staged !== "none");
    const worktreeExists = Boolean(existing) || !relative.includes("deleted");
    return ok({
      generation,
      stashOid: oid,
      path: relative,
      untracked,
      action: "write" as const,
      worktreeExists,
      worktreeDirty,
      stagedDirty,
      willOverwriteWorktree: worktreeExists,
      note: worktreeExists
        ? `将从临时保存恢复 ${relative} 并覆盖工作区当前内容（保留原临时保存，不修改暂存区与 HEAD）。`
        : `将从临时保存写出 ${relative} 到工作区（保留原临时保存，不修改暂存区与 HEAD）。`,
    }, 60);
  },
  stashRestoreFile: (_repo: string, oid: string, relative: string, untracked: boolean) => {
    generation += 1;
    if (!files.some((item) => item.path === relative)) {
      files = [...files, file(relative, "none", untracked ? "none" : "modified", { untracked })];
    }
    return ok({
      generation,
      stashOid: oid,
      path: relative,
      untracked,
      action: "write" as const,
      note: `已将 ${relative} 从临时保存恢复到工作区，原临时保存记录保留。`,
      snapshot: snapshot(),
    }, 120);
  },
  deleteStash: (_repo: string, oid: string) => {
    stashRecords = stashRecords.filter((item) => item.oid !== oid);
    generation += 1;
    return ok(stashData(false));
  },
  mergePreview: (_repo: string, source: string, target: string | null) => {
    const calls = window as unknown as { __mergePreviews?: number };
    calls.__mergePreviews = (calls.__mergePreviews ?? 0) + 1;
    const check = new URLSearchParams(location.search).get("mergeCheck");
    if (check === "fail") return Promise.reject({ code: "git_failed", message: "没有读到两个分支的共同祖先，仓库没有改动。" });
    const into = target ?? branch.name;
    const localPaths = files.filter((item) => !item.untracked && !item.unmerged).map((item) => item.path);
    const dirty = localPaths.length > 0 && new URLSearchParams(location.search).get("dirty") === "1";
    const tracking = source.startsWith("refs/remotes/") && into?.startsWith("refs/remotes/");
    const upToDate = tracking ? !into?.endsWith("/main") : source === "origin/feature/modern-ui";
    const fastForward = into === "main" && source === "feature/modern-ui";
    const conflictPaths = source === "main" && check !== "unknown" ? ["src/lib/merge.ts", "src/styles/theme.css"] : [];
    const blocker = tracking ? "tracking_preview" : upToDate ? "up_to_date" : dirty ? "dirty" : null;
    const incoming = upToDate ? 0 : source === "main" ? 6 : 3;
    return ok({
      generation, source, target: into, headOid: branch.headOid, dirty, localPaths: dirty ? localPaths : [],
      canStart: !blocker, operation: "none",
      note: upToDate ? `${into} 已经包含 ${source} 的全部提交，不需要合并。` : dirty ? `工作区有 ${localPaths.length} 处未提交改动，合并前请先提交或临时保存，避免覆盖。未开始合并。` : into !== branch.name ? `将先切换到 ${into}，再把 ${source} 合并进去。当前没有未提交改动。` : `将把 ${source} 合并到 ${into}。当前没有未提交改动。`,
      current: branch.name, needsSwitch: into !== branch.name, incoming, outgoing: fastForward ? 0 : 2, upToDate, fastForward,
      commits: upToDate ? [] : commits.slice(1, 1 + incoming),
      files: upToDate ? [] : [
        { path: "src/lib/merge.ts", originalPath: null, status: "modified" },
        { path: "src/styles/theme.css", originalPath: null, status: "modified" },
        { path: "src/lib/components/BranchPicker.svelte", originalPath: null, status: "added" },
        { path: "docs/guide/merge.md", originalPath: "docs/merge.md", status: "renamed" },
        { path: "src/lib/legacy.ts", originalPath: null, status: "deleted" },
      ],
      filesTotal: upToDate ? 0 : 5,
      conflictCheck: check === "unknown" ? "unknown" : upToDate || fastForward ? "clean" : conflictPaths.length ? "conflicts" : "clean",
      conflictPaths,
      blocker,
      baseOid: upToDate ? (tracking ? commits[1].oid : null) : commits[20].oid,
      sourceOid: upToDate && !tracking ? null : commits[1].oid,
    }, 260);
  },
  startMerge: (_repo: string, source: string, target: string | null, mode: string) => {
    const from = branch.name;
    if (target && target !== branch.name) {
      for (const item of branches) item.current = !item.remote && item.name === target;
      branch.name = target;
    }
    generation += 1;
    mergeSourceName = source;
    if (mode === "ff-only") {
      mergeOperation = "none";
      return ok({ ...mergeData(), switchedFrom: target && target !== from ? from : null, fastForwarded: true }, 400);
    }
    if (mode === "squash") {
      mergeOperation = "none";
      return ok({
        ...mergeData(),
        switchedFrom: target && target !== from ? from : null,
        fastForwarded: false,
        squashed: true,
        squashMessage: `Squashed commit of ${source}\n\n- 汇总来源分支净改动到暂存区`,
      }, 400);
    }
    mergeOperation = "merge";
    if (source !== "main") files = files.filter((item) => !item.unmerged);
    return ok({ ...mergeData(), switchedFrom: target && target !== from ? from : null, fastForwarded: false }, 400);
  },
  mergeSession: () => ok(mergeData()),
  conflictView: (_repo: string, path: string) => {
    if (previewParams.get("conflict") === "modify-delete" && path.endsWith(".css")) {
      const text = Array.from({ length: 200 }, (_, index) => `.rule-${index + 1} { padding: ${index}px; }\n`).join("");
      return ok({
        generation, path, kind: "modify_delete", editable: false,
        ours: { present: true, binary: false, truncated: false, text, summary: "本地修改了这个文件。" },
        theirs: { present: false, binary: false, truncated: false, text: null, summary: "另一分支删除了这个文件。" },
        result: { present: true, binary: false, truncated: false, text, summary: "工作区保留了本地版本。" },
        note: "另一分支删除了这个文件。选择保留本地版本，或接受删除。",
      });
    }
    const crlf = (view: Record<string, unknown>) => {
      if (previewParams.get("eol") !== "crlf") return view;
      const side = (part: { text: string | null }) => ({ ...part, text: part.text?.replace(/\n/g, "\r\n") ?? null });
      type Side = { text: string | null };
      return { ...view, ours: side(view.ours as Side), theirs: side(view.theirs as Side), result: side(view.result as Side) };
    };
    if (path.endsWith(".png")) {
      return ok({
        generation, path, kind: "binary", editable: false,
        ours: { present: true, binary: true, truncated: false, text: null, summary: "本地工作区的图片", size: 250_880 },
        theirs: { present: true, binary: true, truncated: false, text: null, summary: "来源版本的图片", size: 319_488 },
        result: { present: true, binary: true, truncated: false, text: null, summary: "图片需要整份保留。" },
        note: "这是二进制冲突，不能按文本合并。请明确保留本地版本或另一分支版本。",
      });
    }
    if (path.endsWith(".css")) {
      const ours = ":root {\n  --accent: #0e7c55;\n  --radius: 11px;\n}\n\n.button {\n  padding: 0 14px;\n}\n";
      const theirs = ":root {\n  --accent: #10a37f;\n  --radius: 12px;\n}\n\n.button {\n  padding: 0 16px;\n}\n";
      const result = ":root {\n<<<<<<< HEAD\n  --accent: #0e7c55;\n  --radius: 11px;\n||||||| base\n  --accent: #0e7c55;\n  --radius: 10px;\n=======\n  --accent: #10a37f;\n  --radius: 12px;\n>>>>>>> main\n}\n\n.button {\n<<<<<<< HEAD\n  padding: 0 14px;\n=======\n  padding: 0 16px;\n>>>>>>> main\n}\n";
      return ok(crlf({
        generation, path, kind: "text", editable: true,
        ours: { present: true, binary: false, truncated: false, text: ours, summary: "本地" },
        theirs: { present: true, binary: false, truncated: false, text: theirs, summary: "另一侧" },
        result: { present: true, binary: false, truncated: false, text: result, summary: "结果" },
        note: "可以编辑合并结果。标记后只解决这个文件，其他冲突保持不变。",
      }));
    }
    return ok(crlf({
      generation, path, kind: "text", editable: true,
      ours: { present: true, binary: false, truncated: false, text: BIG_CONFLICT.ours, summary: "本地" },
      theirs: { present: true, binary: false, truncated: false, text: BIG_CONFLICT.theirs, summary: "另一侧" },
      result: { present: true, binary: false, truncated: false, text: BIG_CONFLICT.result, summary: "结果" },
      note: "可以编辑合并结果。标记后只解决这个文件，其他冲突保持不变。",
    }));
  },
  resolveConflict: (...args: never[]) => {
    const [, path, , content] = args as unknown as [string, string, string, string | undefined];
    const log = window as unknown as { __resolved?: unknown[] };
    (log.__resolved ??= []).push({ path, content });
    files = files.map((item) => item.path === path ? { ...item, staged: "modified", unstaged: "none", untracked: false, unmerged: false } : item);
    generation += 1;
    return ok(mergeData());
  },
  completeMerge: () => {
    mergeOperation = "none";
    branch.ahead += 1;
    generation += 1;
    return ok({
      operation: "merge",
      oid: "merge1234567890",
      generation,
      summary: "已完成合并 merge123",
      files: [
        "src/lib/merge.ts",
        "src/styles/theme.css",
        "src/lib/components/BranchPicker.svelte",
        "docs/guide/merge.md",
        "src/lib/legacy.ts",
      ],
      snapshot: snapshot(),
    });
  },
  abortMerge: (_repo: string, confirm: boolean) => {
    if (confirm) {
      files = files.filter((item) => !item.unmerged);
      mergeOperation = "none";
      generation += 1;
    }
    return ok({ generation, wrote: confirm, paths: ["src/lib/merge.ts"], stashOids: [], note: confirm ? "已中止合并并恢复合并前状态。" : "中止将撤销本次合并中的冲突编辑，其他仓库内容保持不变。", snapshot: snapshot() });
  },
  undoCommit: (_repo: string, head: string) =>
    ok({ generation, code: "ok", eligible: true, wrote: false, headOid: head, parentOid: "b".repeat(40), summary: "重做界面：现代化布局", reason: "这个提交只在本地，可以撤销并保留改动。", snapshot: snapshot() }),
  discardChanges: (_repo: string, paths: string[], confirm: boolean) =>
    ok({
      backupId: confirm ? recordDiscard(paths) : null, backupSkipped: [],
      generation, wrote: confirm, boundary: "确认只影响所选文件。取消不写入，未选择的文件保持原内容。", snapshot: snapshot(),
      files: paths.map((path) => ({ path, originalPath: null, staged: "none", unstaged: "modified", untracked: false, impact: "未暂存的修改会回到当前提交。", recovery: "备份可在撤销与恢复中查看。" })),
    }),
  setTheme: (next: Theme) => {
    theme = next;
    localStorage.setItem("preview-theme", next);
    return ok(undefined, 0);
  },
  setPullIntegration: () => ok(undefined, 0),
  setBranchGroups: () => ok(undefined, 0),
  setFilesView: () => ok(undefined, 0),
  setTagsView: (enabled: boolean) => {
    tagsView = enabled;
    return ok(undefined, 0);
  },
  setTitlebarNavigation: (enabled: boolean) => {
    titlebarNavigation = enabled;
    return ok(undefined, 0);
  },
  setExperimentalWorkbench: (enabled: boolean) => {
    experimentalWorkbench = enabled;
    return ok(undefined, 0);
  },
  setTagSort: (order: TagSortOrder) => {
    tagSort = order;
    return ok(undefined, 0);
  },
  setHistoryMenuMode: (mode: HistoryMenuMode) => {
    historyMenuMode = mode;
    return ok(undefined, 0);
  },
  setChangeRequestsEnabled: (enabled: boolean) => {
    changeRequestsEnabled = enabled;
    return ok(undefined, 0);
  },
  // 创建 MR / PR：结构照原生 DTO。prepare 不向任何实例发请求，create 也不会真的发出去。
  prepareChangeRequest: (_path: string, remote: string | null) => {
    if (changeRequestScenario === "choice" && !remote) {
      return ok({
        status: "remoteChoice",
        choices: [
          { remote: "origin", host: "github.com", repository: "sakullla/twiglane", provider: "GitHub" },
          { remote: "gitea", host: "git.example.com", repository: "dev/twiglane", provider: null },
        ],
        provider: "",
        providerLabel: "",
        remote: "",
        host: "",
        repository: "",
        repositoryWeb: "",
        sourceBranch: "",
        targetBranch: "",
        defaultBranch: null,
        generation,
      });
    }
    const remoteName = remote ?? "origin";
    return ok({
      status: "ready",
      choices: [],
      provider: remoteName === "origin" ? "github" : "gitea",
      providerLabel: remoteName === "origin" ? "GitHub" : "Gitea",
      remote: remoteName,
      host: remoteName === "origin" ? "github.com" : "git.example.com",
      repository: remoteName === "origin" ? "sakullla/twiglane" : "dev/twiglane",
      repositoryWeb: remoteName === "origin" ? "https://github.com/sakullla/twiglane" : "https://git.example.com/dev/twiglane",
      sourceBranch: "feature/modern-ui",
      targetBranch: "main",
      defaultBranch: "main",
      generation,
    });
  },
  createChangeRequest: (
    _path: string,
    remote: string,
    targetBranch: string,
    _title: string,
    _body: string,
  ) => {
    if (changeRequestScenario === "error") {
      return Promise.reject({
        code: "change_request_rate_limited",
        message: "平台限流（429）。请稍后再由你手动重试；应用不会自动重试。",
      });
    }
    if (changeRequestScenario === "unknown") {
      return Promise.reject({
        code: "change_request_unknown",
        message: "请求已发出但未拿到完整响应，创建结果未知。请先在平台核对，不要直接重复创建。",
      });
    }
    if (changeRequestScenario === "fallback") {
      return ok({
        status: "fallbackOpened",
        url: "https://github.com/sakullla/twiglane/compare/main...feature/modern-ui?quick_pull=1",
        provider: "github",
        providerLabel: "GitHub",
        repository: "sakullla/twiglane",
        sourceBranch: "feature/modern-ui",
        targetBranch,
        webPrefilled: true,
      });
    }
    return ok({
      status: "created",
      url: "https://github.com/sakullla/twiglane/pull/128",
      provider: remote === "origin" ? "github" : "gitea",
      providerLabel: remote === "origin" ? "GitHub" : "Gitea",
      repository: remote === "origin" ? "sakullla/twiglane" : "dev/twiglane",
      sourceBranch: "feature/modern-ui",
      targetBranch,
      webPrefilled: false,
    });
  },
  changeRequestDraft: (_path: string, _remote: string, _source: string, target: string) =>
    ok({
      commits: target === "main"
        ? [
            { subject: "fix: 修复深色主题下的对比度", body: "" },
            { subject: "feat: 设置改为分区目录 + 单页滚动", body: "" },
            { subject: "feat: 创建 MR 时根据提交自动生成标题与描述", body: "" },
          ]
        : [],
      truncated: false,
    }),
  openChangeRequestWeb: (_path: string, _remote: string, targetBranch: string) =>
    ok({
      status: "fallbackOpened",
      url: `https://github.com/sakullla/twiglane/compare/${targetBranch}...feature/modern-ui?quick_pull=1`,
      provider: "github",
      providerLabel: "GitHub",
      repository: "sakullla/twiglane",
      sourceBranch: "feature/modern-ui",
      targetBranch,
      webPrefilled: true,
    }),
  changeRequestInstances: () => ok(gitlabInstances, 0),
  saveChangeRequestInstance: (host: string, url: string) => {
    const key = host.trim().toLowerCase();
    gitlabInstances = [...gitlabInstances.filter((entry) => entry.host !== key), { host: key, url: url.trim().replace(/\/+$/, ""), savedAtMs: Date.now(), tokenConfigured: false }]
      .sort((a, b) => a.host.localeCompare(b.host));
    return ok(gitlabInstances, 0);
  },
  deleteChangeRequestInstance: (host: string) => {
    gitlabInstances = gitlabInstances.filter((entry) => entry.host !== host);
    return ok(gitlabInstances, 0);
  },
  changeRequestTokenStatus: () => ok({ configured: changeRequestToken }, 0),
  setChangeRequestToken: () => {
    changeRequestToken = true;
    return ok({ configured: true }, 0);
  },
  deleteChangeRequestToken: () => {
    changeRequestToken = false;
    return ok({ configured: false }, 0);
  },
  // 同步增强、操作记录、交互式变基与子模块：只给界面呈现用的样例数据，不代表真实 Git 行为。
  forcePushPreview: () => ok({
    generation,
    branch: branch.name,
    upstream: branch.upstream,
    remote: "origin",
    remoteRef: `refs/heads/${branch.name}`,
    expectedOid: commitOid(7),
    headOid: commitOid(0),
    overwritten: [commits[7], commits[8]].map(brief),
    overwrittenTruncated: false,
    pushing: commits.slice(0, 3).map(brief),
    pushingTruncated: false,
  }, 400),
  forcePushWithLease: () => slowRemote(() => snapshot(), 900, "强制推送"),
  pullConfigHint: () => ok({ generation, integration: null }, 0),
  reflogList: () => ok({
    generation,
    headOid: commitOid(0),
    branch: branch.name,
    detached: false,
    entries: mockReflog,
    truncated: false,
  }, 300),
  reflogRestorePreview: (_path: string, target: string) => {
    const at = commits.findIndex((commit) => commit.oid === target);
    const blocked = previewParams.get("reflog") === "blocked";
    return ok({
      generation,
      target,
      headOid: commitOid(0),
      branch: branch.name,
      dropped: at > 0 ? commits.slice(0, Math.min(at, 4)).map(brief) : [],
      droppedTruncated: at > 4,
      recovered: at === 0 ? [] : [brief(commits[at + 10] ?? commits[12])],
      recoveredTruncated: false,
      canRestore: !blocked && at !== 0,
      blocker: blocked ? "local_changes" : at === 0 ? "same" : null,
      note: blocked
        ? "有未提交的改动会被恢复覆盖：先提交或临时保存再恢复。"
        : at === 0 ? "当前分支已经在这一步，无需恢复。" : "恢复会把当前分支移到所选提交。",
      localPaths: blocked ? ["src/App.svelte", "src/app.css"] : [],
    }, 250);
  },
  reflogRestore: (_path: string, target: string) => {
    generation += 1;
    return ok({ generation, previousHead: commitOid(0), headOid: target, branch: branch.name, snapshot: snapshot() }, 500);
  },
  interactiveRebasePlan: (_path: string, base: string) => {
    const at = commits.findIndex((commit) => commit.oid === base);
    const picked = commits.slice(0, at > 0 ? Math.min(at, 12) : 5).reverse();
    return ok({
      generation,
      base,
      headOid: commitOid(0),
      branch: branch.name,
      commits: picked.map((commit) => ({
        oid: commit.oid,
        summary: commit.summary,
        message: `${commit.summary}\n\n补充说明：${commit.summary}`,
        authorName: commit.authorName,
        authoredAt: commit.authoredAt,
      })),
      published: previewParams.get("rebase") !== "local",
      publishedRefs: ["origin/feature/modern-ui"],
      note: previewParams.get("rebase") === "local"
        ? "这些提交还没有推送，变基只改写本地历史。"
        : "其中有提交已推送到 origin/feature/modern-ui：变基后需要强制推送（安全）才能更新远程。",
    }, 300);
  },
  interactiveRebaseStart: () => {
    generation += 1;
    return ok({ generation, completed: true, previousHead: commitOid(0), headOid: commitOid(0), branch: branch.name, note: "变基完成。", snapshot: snapshot() }, 700);
  },
  submoduleList: () => ok({
    generation,
    entries: previewParams.get("submodule") === "1"
      ? [
          { path: "vendor/libgit-helpers", oid: commitOid(20), state: "uninitialized", recordedOid: null, describe: null },
          { path: "third_party/icons", oid: commitOid(21), state: "pointerChanged", recordedOid: commitOid(22), describe: "v2.4.1-3-g" + commitOid(21).slice(0, 7) },
          { path: "docs/theme", oid: commitOid(23), state: "checkedOut", recordedOid: null, describe: "v1.0.0" },
        ]
      : [],
  }, 200),
  submoduleUpdate: () => ok(snapshot(), 900),
  setAutoFetch: (value: unknown) => ok(value, 0),
  // SSH 远端：只供「打开远端仓库 → 浏览」预览目录列表；不建立任何连接。
  remoteTargets: () => ok([
    { targetId: "build-a", targetRevision: "r1", name: "构建主机 A", host: "build-a.internal", user: "dev", port: 22, authMethod: "agent", defaultPath: "/srv" },
    { targetId: "win-b", targetRevision: "r1", name: "Windows 开发机", host: "win-b.internal", user: "dev", port: 22, authMethod: "password", defaultPath: null },
  ], 100),
  openRemoteBrowse: () => ok({ kind: "browse", browseId: "mock-browse" }, 600),
  closeRemoteBrowse: () => ok(undefined, 0),
  listRemoteDirectory: (_id: string, path: string | null, showHidden: boolean) => {
    const at = (path ?? "/home/dev").replace(/\/+$/, "") || "/";
    const dirs: Record<string, { name: string; isRepository?: boolean; readable?: boolean; reason?: string }[]> = {
      "/": [{ name: "home" }, { name: "srv" }, { name: "opt" }, { name: "root", readable: false, reason: "没有读取权限" }],
      "/home": [{ name: "dev" }],
      "/home/dev": [{ name: "projects" }, { name: "twiglane", isRepository: true }, { name: "notes" }, { name: "private", readable: false, reason: "没有读取权限" }],
      "/home/dev/projects": [{ name: "api-gateway", isRepository: true }, { name: "design-system", isRepository: true }, { name: "scratch" }],
      "/srv": [{ name: "repo", isRepository: true }, { name: "data" }],
    };
    const hidden = [{ name: ".cache" }, { name: ".config" }];
    const entries = [...(dirs[at] ?? []), ...(showHidden ? hidden : [])].map((entry) => ({
      name: entry.name, isDir: true, isRepository: entry.isRepository ?? false, readable: entry.readable ?? true, reason: entry.reason,
    }));
    const files = [{ name: "README.md", isDir: false, isRepository: false, readable: true }];
    const parent = at === "/" ? null : at.slice(0, at.lastIndexOf("/")) || "/";
    return ok({ path: at, parent, home: "/home/dev", isRepository: at === "/home/dev/twiglane", entries: [...entries, ...files], truncated: false, hiddenCount: showHidden ? 0 : 2, limit: 500 }, 250);
  },
  setPanelWidths: (widths: unknown) => ok(widths, 0),
  measureProbe: () => ok({ enabled: false, elapsedMs: 0, script: null }, 0),
  measureSample: () => ok(undefined, 0),
  measureFinish: () => ok(undefined, 0),
  measureWait: () => ok(undefined, 0),
  resetPreview: (_path: string, target: string) => {
    const index = Math.max(1, commits.findIndex((item) => item.oid === target));
    const targetCommit = commits[index] ?? commits[1];
    const stagedPaths = files.filter((item) => item.staged !== "none" && !item.unmerged).map((item) => item.path);
    const unstagedPaths = files.filter((item) => item.unstaged !== "none" && !item.untracked && !item.unmerged).map((item) => item.path);
    const untrackedPaths = files.filter((item) => item.untracked).map((item) => item.path);
    return ok({
      generation,
      target: targetCommit.oid,
      targetSummary: targetCommit.summary,
      targetAuthorName: targetCommit.authorName,
      targetAuthoredAt: targetCommit.authoredAt,
      headOid: commits[0].oid,
      headSummary: commits[0].summary,
      branch: branch.name,
      dropped: commits.slice(0, Math.min(index, 5)).map(brief),
      droppedTruncated: index > 5,
      recovered: [],
      recoveredTruncated: false,
      stagedPaths,
      unstagedPaths,
      untrackedPaths,
      stagedCount: stagedPaths.length,
      unstagedCount: unstagedPaths.length,
      untrackedCount: untrackedPaths.length,
      hasDirtyTracked: stagedPaths.length > 0 || unstagedPaths.length > 0,
      canReset: true,
      blocker: null,
      note: `将把 ${branch.name} 重置到 ${targetCommit.oid.slice(0, 7)}。`,
    }, 180);
  },
  resetBranch: (_path: string, target: string, mode: string) => {
    generation += 1;
    return ok({
      generation,
      mode,
      previousHead: commits[0].oid,
      headOid: target,
      branch: branch.name,
      note: `已对 ${branch.name} 执行${mode === "soft" ? "软重置" : mode === "hard" ? "硬重置" : "混合重置"}。`,
      snapshot: snapshot(),
    }, 240);
  },
  stashBranch: (_path: string, oid: string, branchName: string) => {
    stashRecords = stashRecords.filter((item) => item.oid !== oid);
    branch.name = branchName;
    generation += 1;
    return ok({
      generation,
      oid,
      branch: branchName,
      kept: false,
      conflicted: false,
      conflictPaths: [],
      note: `已从临时保存创建并切换到分支 ${branchName}。`,
      snapshot: snapshot(),
    }, 220);
  },
  commitTemplate: () => ok({ configured: false, path: null, content: null, warning: null }, 60),
  lineHistory: (_path: string, filePath: string, startLine: number, endLine: number, rev: string | null) =>
    ok({
      generation,
      path: filePath,
      startLine,
      endLine,
      rev,
      entries: [
        {
          commit: commits[0],
          filePath,
          patch: `@@ -${startLine},2 +${startLine},3 @@\n-const prev = true;\n+const next = true;`,
          lines: [
            { kind: "hunk", text: `@@ -${startLine},2 +${startLine},3 @@`, oldNo: null, newNo: null, hunkIndex: 0 },
            { kind: "del", text: "const prev = true;", oldNo: startLine, newNo: null, hunkIndex: 0 },
            { kind: "add", text: "const next = true;", oldNo: null, newNo: startLine, hunkIndex: 0 },
          ],
        },
      ],
      hasMore: false,
    }, 180),
  resolveRevision: (_path: string, rev: string) => {
    const matched = commits.find((item) => item.oid.startsWith(rev.trim())) ?? commits[0];
    return ok({
      generation,
      input: rev,
      oid: matched.oid,
      summary: matched.summary,
      authorName: matched.authorName,
      authoredAt: matched.authoredAt,
    }, 80);
  },
  deleteRemoteTag: (_path: string, _remote: string, name: string, deleteLocal: boolean) => {
    remoteTagOids.delete(name);
    if (deleteLocal) mockTags = mockTags.filter((tag) => tag.name !== name);
    generation += 1;
    return ok({ generation, tags: mockTags.map((tag) => ({ ...tag })), snapshot: snapshot() }, 200);
  },
  worktreePrunePreview: () =>
    ok({
      generation,
      entries: [{ path: "C:/Users/dev/wt/stale-branch", reason: "gitdir file points to non-existent location" }],
      note: "发现 1 条可清理的失效工作区记录。",
    }, 120),
  worktreePrune: () => {
    generation += 1;
    return ok({
      generation,
      pruned: [{ path: "C:/Users/dev/wt/stale-branch", reason: "gitdir file points to non-existent location" }],
      note: "已清理 1 条失效工作区记录。",
    }, 180);
  },
  lockWorktree: (_path: string, targetPath: string, reason: string | null) => {
    generation += 1;
    return ok({ generation, path: targetPath, locked: true, reason: reason ?? null, note: "已锁定工作区。" }, 120);
  },
  unlockWorktree: (_path: string, targetPath: string) => {
    generation += 1;
    return ok({ generation, path: targetPath, locked: false, reason: null, note: "已解锁工作区。" }, 120);
  },
  exportPatch: (_path?: string, source?: PatchExportSource) => {
    if (source?.kind === "stash") {
      const patchText =
        "diff --git a/src/App.svelte b/src/App.svelte\n--- a/src/App.svelte\n+++ b/src/App.svelte\n@@ -1 +1 @@\n-old\n+new\n"
        + "diff --git a/src/lib/components/ScratchNote.svelte b/src/lib/components/ScratchNote.svelte\nnew file mode 100644\n--- /dev/null\n+++ b/src/lib/components/ScratchNote.svelte\n@@ -0,0 +1 @@\n+<p>草稿</p>\n";
      const byteLen = new TextEncoder().encode(patchText).length;
      return ok({
        generation,
        patchText,
        byteLen,
        fileCount: 2,
        untrackedCount: 1,
        note: `已生成临时保存补丁（共 2 个文件，含 1 个未跟踪新文件，${byteLen} 字节）。`,
      }, 140);
    }
    return ok({
      generation,
      patchText: "diff --git a/src/App.svelte b/src/App.svelte\n--- a/src/App.svelte\n+++ b/src/App.svelte\n@@ -1 +1 @@\n-old\n+new\n",
      byteLen: 112,
      fileCount: 1,
      note: "已导出 1 个文件的补丁。",
    }, 140);
  },
  readPatchFile: (filePath: string) =>
    ok({
      path: filePath,
      content: "diff --git a/src/App.svelte b/src/App.svelte\n--- a/src/App.svelte\n+++ b/src/App.svelte\n@@ -1 +1 @@\n-old\n+new\n",
      byteLen: 112,
    }, 60),
  applyPatchPreview: () =>
    ok({
      generation,
      files: [{ path: "src/App.svelte", additions: 1, deletions: 1, binary: false }],
      additions: 1,
      deletions: 1,
      canApplyClean: true,
      canApplyIndex: true,
      canApplyThreeWay: true,
      note: "补丁可干净应用到工作区（1 个文件）。",
      errorDetail: null,
    }, 140),
  applyPatch: (_path: string, _patchText: string, mode: string) => {
    generation += 1;
    return ok({
      generation,
      mode,
      appliedFiles: ["src/App.svelte"],
      hasConflicts: false,
      conflictPaths: [],
      note: "补丁已应用。",
      snapshot: snapshot(),
    }, 200);
  },
  gitConfigList: (path: string | null) =>
    ok({ hasRepo: Boolean(path), generation: path ? generation : null, entries: structuredClone(mockGitConfig) }, 80),
  gitConfigSet: (path: string | null, scope: "local" | "global", key: string, value: string) => {
    mockGitConfig = mockGitConfig.map((entry) => {
      if (entry.key !== key) return entry;
      const next = { ...entry, ...(scope === "local" ? { localValue: value } : { globalValue: value }) };
      const effectiveValue = next.localValue ?? next.globalValue;
      const source = next.localValue != null ? "local" : next.globalValue != null ? "global" : "unset";
      return { ...next, effectiveValue, source };
    });
    if (path && scope === "local") generation += 1;
    return ok({ hasRepo: Boolean(path), generation: path ? generation : null, entries: structuredClone(mockGitConfig) }, 100);
  },
  gitConfigUnset: (path: string | null, scope: "local" | "global", key: string) => {
    mockGitConfig = mockGitConfig.map((entry) => {
      if (entry.key !== key) return entry;
      const next = { ...entry, ...(scope === "local" ? { localValue: null } : { globalValue: null }) };
      const effectiveValue = next.localValue ?? next.globalValue;
      const source = next.localValue != null ? "local" : next.globalValue != null ? "global" : "unset";
      return { ...next, effectiveValue, source };
    });
    if (path && scope === "local") generation += 1;
    return ok({ hasRepo: Boolean(path), generation: path ? generation : null, entries: structuredClone(mockGitConfig) }, 100);
  },
  detectExternalTools: () =>
    ok([
      { kind: "editor", presetId: "vscode", name: "Visual Studio Code", executable: "C:/Program Files/Microsoft VS Code/Code.exe", defaultArgs: ["{repo}", "--goto", "{file}:{line}:{col}"] },
      { kind: "terminal", presetId: "windows-terminal", name: "Windows Terminal", executable: "C:/Windows/System32/wt.exe", defaultArgs: ["-d", "{repo}"] },
    ], 120),
  setExternalTools: (config: ExternalToolsConfig) => {
    mockExternalTools = structuredClone(config);
    return ok(structuredClone(mockExternalTools), 60);
  },
  openExternalTool: (request: { kind: string }) =>
    ok({ kind: request.kind, executable: "mock-tool", launchedArgs: [], note: "已在预览 mock 中模拟启动外部工具。" }, 80),
  saveReviewMarkdown: (filePath: string, content: string) =>
    ok({ path: filePath, byteLen: new TextEncoder().encode(content).length }, 60),
  gitActivityLog: () => ok(structuredClone(mockActivityLog), 40),
  clearGitActivityLog: () => {
    mockActivityLog = [];
    return ok(undefined, 20);
  },
  switchBranchWithStash: (
    _repo: string,
    name: string,
    trackAsName: string | null,
    mode: SwitchWithStashMode,
    includeUntracked: boolean,
  ) => {
    const stashOid = "57a541234567890abcdef1234567890abcdef123";
    const selected = branches.find((item) => item.name === name);
    const localName = trackAsName || (selected?.remote ? name.slice(name.indexOf("/") + 1) : name);
    stashRecords.unshift({
      oid: stashOid,
      message: `twiglane: 切换至 ${localName} 前临时保存`,
      committedAt: now,
      parentOid: branch.headOid,
    });
    let local = branches.find((item) => !item.remote && item.name === localName);
    if (!local) {
      local = { name: localName, remote: false, current: false, upstream: selected?.remote ? name : null, worktree: null };
      branches.push(local);
    }
    for (const item of branches) item.current = item === local;
    branch.name = localName;
    branch.upstream = local.upstream;
    branch.ahead = 0;
    branch.behind = 0;
    if (mode === "keep") {
      files = includeUntracked ? [] : files.filter((item) => item.untracked);
    }
    generation += 1;
    const nextBranches = branchData();
    return ok({
      generation,
      branchState: nextBranches,
      snapshot: nextBranches.snapshot,
      stashOid,
      mode,
      applied: mode === "apply",
      kept: true,
      conflicted: false,
      conflictPaths: [],
      note: mode === "apply"
        ? `已临时保存改动并切换到 ${localName}，并尝试带回改动（原临时保存记录已保留）。`
        : `已临时保存改动并切换到 ${localName}，原改动保留在临时保存列表中。`,
    }, 220);
  },
  restoreCommitFilePreview: (
    _repo: string,
    commitOid: string,
    parentOid: string | null,
    mode: RestoreCommitFileMode,
    relative: string,
  ) => {
    if (mode === "before" && !parentOid) {
      return Promise.reject({ code: "restore_no_parent", message: "首个提交没有父提交，无法恢复到此提交之前。" });
    }
    const sourceOid = mode === "before" ? parentOid! : commitOid;
    const dirtyEntry = files.find((item) => item.path === relative);
    const worktreeDirty = Boolean(dirtyEntry && (dirtyEntry.unstaged !== "none" || dirtyEntry.untracked));
    const stagedDirty = Boolean(dirtyEntry && dirtyEntry.staged !== "none");
    return ok({
      generation,
      commitOid,
      sourceOid,
      mode,
      path: relative,
      action: "write" as const,
      worktreeExists: true,
      worktreeDirty,
      stagedDirty,
      willOverwriteWorktree: worktreeDirty,
      note: `将把 ${relative} 恢复为 ${sourceOid.slice(0, 7)} 中的版本（仅写工作区，不改索引与 HEAD）。`,
    }, 100);
  },
  restoreCommitFile: (
    _repo: string,
    commitOid: string,
    parentOid: string | null,
    mode: RestoreCommitFileMode,
    relative: string,
  ) => {
    if (mode === "before" && !parentOid) {
      return Promise.reject({ code: "restore_no_parent", message: "首个提交没有父提交，无法恢复到此提交之前。" });
    }
    const sourceOid = mode === "before" ? parentOid! : commitOid;
    if (!files.some((item) => item.path === relative)) {
      files.unshift(file(relative, "none", "modified"));
    }
    generation += 1;
    return ok({
      generation,
      commitOid,
      sourceOid,
      mode,
      path: relative,
      action: "write" as const,
      note: `已将 ${relative} 恢复到工作区（来源 ${sourceOid.slice(0, 7)}），索引与 HEAD 未改变。`,
      snapshot: snapshot(),
    }, 140);
  },
  commitWorktreeFileDiff: (
    repo: string,
    commitOid: string,
    relative: string,
    _generation?: number,
    _requestId?: number,
    _offset = 0,
    _limit = 0,
    _context?: number,
    _asText?: boolean,
    _diffAlgorithm?: DiffAlgorithm,
  ) => {
    const base = withHeaders(diffFor(relative, false));
    base.preview = {
      repository: repo,
      old: { revision: commitOid, path: relative },
      new: { revision: "worktree", path: relative },
    };
    return ok(base, 140);
  },
  bisectState: () => ok({ ...mockBisect, generation }, 60),
  bisectStart: (_repo: string, badRev: string, goodRev: string) => {
    const bad = commits.find((item) => item.oid.startsWith(badRev)) ?? commits[0];
    const good = commits.find((item) => item.oid.startsWith(goodRev)) ?? commits[6];
    const mid = commits[3];
    generation += 1;
    mockBisect = {
      active: true,
      generation,
      originalRef: branch.name,
      currentOid: mid.oid,
      currentSummary: mid.summary,
      badOid: bad.oid,
      goodOids: [good.oid],
      skipOids: [],
      remainingSteps: 2,
      remainingCommits: 3,
      culpritOid: null,
      culpritSummary: null,
      statusNote: `正在排查 ${mid.oid.slice(0, 7)}，预计还需约 2 步。`,
    };
    return ok({ generation, bisectState: { ...mockBisect }, snapshot: snapshot(), note: mockBisect.statusNote }, 160);
  },
  bisectMark: (_repo: string, verdict: BisectVerdict, oid: string | null) => {
    if (!mockBisect.active) {
      return Promise.reject({ code: "bisect_not_active", message: "当前没有进行中的二分排查。" });
    }
    const targetOid = oid ?? mockBisect.currentOid ?? commits[3].oid;
    generation += 1;
    const nextGood = verdict === "good" ? [...mockBisect.goodOids, targetOid] : [...mockBisect.goodOids];
    const nextSkip = verdict === "skip" ? [...mockBisect.skipOids, targetOid] : [...mockBisect.skipOids];
    const nextBad = verdict === "bad" ? targetOid : mockBisect.badOid;
    const stepsLeft = Math.max(0, (mockBisect.remainingSteps ?? 1) - 1);
    const culprit = stepsLeft === 0 ? commits[2] : null;
    const nextCurrent = culprit ?? commits[2];
    mockBisect = {
      ...mockBisect,
      generation,
      badOid: nextBad,
      goodOids: nextGood,
      skipOids: nextSkip,
      currentOid: nextCurrent.oid,
      currentSummary: nextCurrent.summary,
      remainingSteps: stepsLeft,
      remainingCommits: stepsLeft,
      culpritOid: culprit ? culprit.oid : null,
      culpritSummary: culprit ? culprit.summary : null,
      statusNote: culprit
        ? `已定位首个坏提交 ${culprit.oid.slice(0, 7)}：${culprit.summary}`
        : `已标记为 ${verdict}，预计还需约 ${stepsLeft} 步。`,
    };
    return ok({ generation, bisectState: { ...mockBisect }, snapshot: snapshot(), note: mockBisect.statusNote }, 140);
  },
  bisectReset: () => {
    generation += 1;
    mockBisect = {
      active: false,
      generation,
      originalRef: null,
      currentOid: null,
      currentSummary: null,
      badOid: null,
      goodOids: [],
      skipOids: [],
      remainingSteps: null,
      remainingCommits: null,
      culpritOid: null,
      culpritSummary: null,
      statusNote: "已结束二分排查并回到原分支。",
    };
    return ok({ generation, bisectState: { ...mockBisect }, snapshot: snapshot(), note: mockBisect.statusNote }, 140);
  },
  cleanPreview: (_repo: string, includeDirectories: boolean, includeIgnored: boolean) => {
    const entries = [
      ...files.filter((item) => item.untracked).map((item) => ({ path: item.path, isDir: false, ignored: false })),
      ...(includeDirectories ? [{ path: "tmp/preview-cache/", isDir: true, ignored: false }] : []),
      ...(includeIgnored ? [{ path: "dist/bundle.js", isDir: false, ignored: true }] : []),
    ];
    return ok({
      generation,
      includeDirectories,
      includeIgnored,
      entries,
      totalCount: entries.length,
      truncated: false,
      note: entries.length > 0 ? `发现 ${entries.length} 个可清理的未跟踪条目。` : "没有可清理的未跟踪条目。",
    }, 100);
  },
  cleanUntracked: (_repo: string, paths: string[]) => {
    const removed = new Set(paths);
    files = files.filter((item) => !(item.untracked && removed.has(item.path)));
    generation += 1;
    return ok({
      generation,
      removedPaths: [...paths],
      note: `已永久删除 ${paths.length} 个未跟踪条目。`,
      snapshot: snapshot(),
    }, 160);
  },
  tagMove: (_repo: string, name: string, _expectedOid: string, target: string, message: string | null) => {
    const commit = commits.find((item) => item.oid === target || item.oid.startsWith(target)) ?? commits[0];
    mockTags = mockTags.map((tag) => tag.name === name
      ? { ...tag, targetOid: commit.oid, objectOid: commit.oid, message: message ?? tag.message, commitSubject: commit.summary }
      : tag);
    generation += 1;
    return ok({ generation, tags: mockTags.map((tag) => ({ ...tag })), snapshot: snapshot() }, 180);
  },
  tagPushForce: (_repo: string, _remote: string, name: string) => {
    const local = mockTags.find((tag) => tag.name === name);
    if (local) remoteTagOids.set(name, local.targetOid);
    generation += 1;
    return ok({ generation, tags: mockTags.map((tag) => ({ ...tag })), snapshot: snapshot() }, 320);
  },
  tagFetch: (_repo: string, remote: string, names: string[] | null) => {
    const wanted = names ?? [...remoteTagOids.keys()];
    const issues = wanted
      .filter((name) => {
        const local = mockTags.find((tag) => tag.name === name);
        return local && local.targetOid !== remoteTagOids.get(name);
      })
      .map((name) => ({ name, reason: "conflict", localOid: mockTags.find((tag) => tag.name === name)?.targetOid ?? null, remoteOid: remoteTagOids.get(name) ?? null, message: "本地已有同名标签且指向不同提交，未覆盖。" }));
    const fetched = wanted.filter((name) => remoteTagOids.has(name) && !issues.some((issue) => issue.name === name));
    generation += 1;
    return ok({
      generation,
      remote,
      all: names === null,
      fetched,
      issues,
      state: { generation, tags: mockTags.map((tag) => ({ ...tag })), snapshot: snapshot() },
    }, 300);
  },
  tagVerify: (_repo: string, names: string[]) =>
    ok({
      generation,
      results: names.map((name) => {
        const tag = mockTags.find((item) => item.name === name);
        const signed = Boolean(tag?.signed);
        return {
          name,
          tagOid: tag?.objectOid ?? tag?.targetOid ?? "",
          status: signed ? "valid" : "unsigned",
          signer: signed ? "林知远 <dev@twiglane.local>" : null,
          format: signed ? "ssh" : null,
          note: signed ? "签名有效。" : "该标签没有签名。",
        };
      }),
    }, 220),
  tagChangelogExport: async (
    _repo: string,
    base: string | null,
    head: string,
    _options: ChangelogOptions,
    target: ChangelogTarget,
    jobId: string,
    onProgress: (progress: ChangelogProgress) => void,
  ) => {
    const total = commits.length;
    onProgress({ jobId, phase: "counting", done: 0 });
    await wait(120);
    onProgress({ jobId, phase: "writing", done: Math.floor(total / 2), total });
    await wait(120);
    onProgress({ jobId, phase: "done", done: total, total });
    const content = commits.map((commit) => `- ${commit.summary} (${commit.oid.slice(0, 7)})`).join("\n") + "\n";
    return {
      jobId,
      baseOid: base,
      headOid: head,
      total,
      written: total,
      bytes: new TextEncoder().encode(content).length,
      ...(target.kind === "file" ? { path: target.path } : { content }),
    };
  },
  cancelJob: () => ok(false, 20),
  compareFilesPage: (_repo: string, base: string | null, head: string, offset: number, limit: number | null) => {
    const all = commits.flatMap((commit, index) => [{ path: `src/module-${index}/index.ts`, originalPath: null, status: "M", additions: 3, deletions: 1 }]);
    const size = limit ?? 2000;
    const files = all.slice(offset, offset + size);
    return ok({ generation, base, head, files, total: all.length, offset, hasMore: offset + files.length < all.length, statsScope: "page", renameDetection: true }, 120);
  },
  gitConfigListAll: (path: string | null) =>
    ok({
      hasRepo: Boolean(path),
      generation: path ? generation : null,
      entries: [
        ...mockGitConfig.filter((entry) => entry.globalValue != null).map((entry) => ({ key: entry.key, value: entry.globalValue!, scope: "global", origin: "file:~/.gitconfig", redacted: false, editable: true })),
        { key: "credential.helper", value: "••••", scope: "global", origin: "file:~/.gitconfig", redacted: true, editable: false },
        ...(path ? mockGitConfig.filter((entry) => entry.localValue != null).map((entry) => ({ key: entry.key, value: entry.localValue!, scope: "local", origin: "file:.git/config", redacted: false, editable: true })) : []),
      ],
    }, 100),
  identityProfilesGet: () => ok(structuredClone(mockIdentities), 40),
  identityProfilesSet: (config: IdentityProfilesState) => {
    mockIdentities = structuredClone(config);
    return ok(structuredClone(mockIdentities), 60);
  },
  identityProfileApply: (path: string, profileId: string) => {
    const profile = mockIdentities.profiles.find((item) => item.id === profileId);
    if (!profile) return Promise.reject({ code: "identity_profile_missing", message: "找不到这个身份档案，可能已被删除。" });
    const written = ["user.name", "user.email"];
    mockGitConfig = mockGitConfig.map((entry) => {
      const value = entry.key === "user.name" ? profile.userName : entry.key === "user.email" ? profile.userEmail : null;
      return value == null ? entry : { ...entry, localValue: value, effectiveValue: value, source: "local" };
    });
    generation += 1;
    return ok({ generation, profileId, written, failed: [], config: { hasRepo: Boolean(path), generation, entries: structuredClone(mockGitConfig) } }, 140);
  },
  ignoreFileRead: (_repo: string, kind: IgnoreFileKind) =>
    ok({ generation, kind, path: kind === "gitignore" ? ".gitignore" : ".git/info/exclude", exists: true, content: mockIgnoreFiles[kind], hash: mockHash(mockIgnoreFiles[kind]) }, 60),
  ignoreFileWrite: (_repo: string, kind: IgnoreFileKind, content: string, expectedHash: string | null) => {
    if (previewParams.get("ignore") === "conflict" || (expectedHash && expectedHash !== mockHash(mockIgnoreFiles[kind]))) {
      return Promise.reject({ code: "file_changed", generation, message: "忽略规则文件在编辑期间已被修改，未保存。请重新加载后再试。" });
    }
    mockIgnoreFiles[kind] = content;
    generation += 1;
    return ok({
      generation,
      file: { generation, kind, path: kind === "gitignore" ? ".gitignore" : ".git/info/exclude", exists: true, content, hash: mockHash(content) },
      snapshot: snapshot(),
    }, 120);
  },
  ignoredTrackedFiles: () => ok({ generation, paths: ["dist/bundle.js"], total: 1, truncated: false }, 80),
  untrackPaths: (_repo: string, paths: string[]) => {
    generation += 1;
    return ok({ generation, untracked: [...paths], snapshot: snapshot() }, 120);
  },
  discardBackupsList: () => ok({ generation, backups: structuredClone(mockDiscardBackups) }, 60),
  discardBackupRestore: (_repo: string, id: string, paths: string[] | null) => {
    const backup = mockDiscardBackups.find((item) => item.id === id);
    if (!backup) return Promise.reject({ code: "discard_backup_missing", generation, message: "这份备份已过期或不存在。" });
    const restored = paths ?? backup.files.map((item) => item.path);
    for (const path of restored) markEntryChanges(path);
    generation += 1;
    return ok({ generation, id, restored, conflicts: [], skipped: [], snapshot: snapshot() }, 160);
  },
  setKeybindings: (keybindings: KeybindingOverrides) => {
    mockKeybindings = { ...keybindings };
    return ok({ ...mockKeybindings }, 40);
  },
  setDiffAlgorithm: (diffAlgorithm: DiffAlgorithm) => {
    mockDiffAlgorithm = diffAlgorithm;
    return ok(undefined, 20);
  },
  setRepoAutolinks: (repoKey: string, rules: AutolinkRule[]) => {
    const next = rules.map((rule) => ({ ...rule }));
    if (next.length === 0) {
      delete mockAutolinks[repoKey];
    } else {
      mockAutolinks[repoKey] = next;
    }
    return ok(next, 30);
  },
  takeCliLaunch: () => {
    const current = mockCliLaunch;
    mockCliLaunch = null;
    return ok(current, 20);
  },
};
