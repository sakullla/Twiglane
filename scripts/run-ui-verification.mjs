// 可独立复跑的 UI 验证入口：起 mock 预览 → 核验健康端点 → 跑场景自检 → 出双主题/双尺寸截图。
//
// 用法：node scripts/run-ui-verification.mjs [--skip-shots | --shots-only] [--full] [--only <场景名片段>] [--out <目录>]
//       [--workflow <id>] [--task <id>]
// 产物：<out>/manifest.json + <out>/after/*.png（截图）、<out>/report.json（本次汇总）。
// 默认写到操作系统临时目录：正式交付验证不得改写候选输入。只有显式 --out 才写调用者目录（归档证据）。
// 结论边界：这里全部是浏览器 + mock 数据，不代表真实 Git、桌面 WebView 或安装包。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer as createViteServer } from "vite";

const args = process.argv.slice(2);
const has = (name) => args.includes(name);
if (has("--help") || has("-h")) {
  console.log([
    "用法  node scripts/run-ui-verification.mjs [选项]",
    "默认启动本地模拟预览，执行浏览器场景与双主题、双尺寸截图，产物写入系统临时目录。",
    "  --only <片段>      只运行名称包含该片段的场景，截图范围不变",
    "  --skip-shots       只检查交互场景",
    "  --shots-only       只生成和检查截图",
    "  --projects         限定到项目管理场景和截图",
    "  --workbench        多仓工作台交互、双主题和双尺寸图集",
    "  --pages            经典布局与工作台的全部页面、弹窗截图（只截图，不跑场景）",
    "  --views <片段,…>   只采名称包含这些片段的页面，配合 --pages",
    "  --targets <组合,…> 只采这些主题与尺寸，例如 dark:900x600，配合 --pages",
    "  --layout-report    工具栏折行与内部溢出只记录不判失败，用于采集改动前基线",
    "  --full             生成完整的截图矩阵",
    "  --out <目录>       指定报告与截图目录",
    "  --workflow <id>    指定验证批次",
    "  --task <id>        指定验证任务",
    "  --base <URL>       为本次预览指定空闲的本机端口",
  ].join("\n"));
  process.exit(0);
}
const readArg = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
/**
 * 本次批次身份：唯一来源就在这里。runner 把它显式传给截图脚本（--workflow/--task），
 * 截图脚本不再自带上一个批次的默认 ID；下面的核对读 manifest 并与这里的期望值逐项比较，
 * 因此「manifest 写了别的批次」会直接失败，而不是由同一个常量自己对自己成立。
 * --workflow/--task 可按批次覆盖；跨多个 task 的交付图集应显式传 --task delivery，
 * 不要借某个实现 task 的名义归档。
 */
const workbench = has("--workbench");
const pages = has("--pages");
if ([workbench, pages, has("--projects")].filter(Boolean).length > 1) throw new Error("请选择 --workbench、--projects 或 --pages 中的一种图集");
const IDENTITY = {
  workflow: readArg(
    "--workflow",
    pages ? "2026-12-27-ui-simplification" : workbench ? "2026-12-26-workbench-polish" : has("--projects") ? "2026-11-20-project-ui-ux-optimization" : "2026-11-13-modern-ui-ux-redesign",
  ),
  task: readArg("--task", workbench || pages || has("--projects") ? "delivery" : "T6"),
};
let base = readArg("--base", null);
const explicitOut = has("--out");
// 没有 --out 时绝不落到仓库里的归档目录：临时目录每次新建，跑完把路径打在终端与 report 里。
const outDir = explicitOut
  ? path.resolve(readArg("--out"))
  : fs.mkdtempSync(path.join(os.tmpdir(), "twiglane-ui-verification-"));
const only = readArg("--only", workbench ? "工作台：" : has("--projects") ? "项目：" : null);
const skipShots = has("--skip-shots");
const shotsOnly = has("--shots-only") || pages;
if (skipShots && shotsOnly) throw new Error("--skip-shots 和 --shots-only 只能选一个");
const startedAt = new Date();
/** 终端与 report 里展示路径：仓库内的写相对路径，临时目录写绝对路径。 */
const show = (target) => {
  const relative = path.relative(process.cwd(), target);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : target;
};

function portOf(url) {
  const parsed = new URL(url);
  return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
}

/** 跑一个子进程并把输出同时回显与收集：失败要能落进 report，不能只打在终端上。 */
function run(command, commandArgs) {
  return new Promise((resolve) => {
    const child = spawn(command, commandArgs, { stdio: ["ignore", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      process.stderr.write(chunk);
    });
    child.on("error", (error) => resolve({ code: 1, stdout, stderr: stderr + String(error.message) }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

const failures = [];
const report = {
  format: "ui_verification_report",
  workflow: IDENTITY.workflow,
  task: IDENTITY.task,
  createdAt: new Date().toISOString(),
  startedAt: startedAt.toISOString(),
  base,
  runner: "scripts/run-ui-verification.mjs",
  // 证据性质：浏览器 + mock，不是桌面应用、真实 Git 或 Cliora 实机结果（manifest 里同样标注）。
  nature: "mock",
  natureNote: "Chrome headless 真实 DOM 键鼠 + scripts/ui-preview mock API；不代表真实 Git、桌面 WebView、安装包或 Cliora 实机联动。",
  output: {
    dir: show(outDir),
    kind: explicitOut ? "explicit" : "temp",
    note: explicitOut ? "显式 --out：写入调用者目录（归档证据）" : "默认写操作系统临时目录，不改写候选输入",
  },
  environment: {
    node: process.version,
    platform: process.platform + " " + process.arch,
    temp: os.tmpdir(),
  },
  health: null,
  scenarios: { skipped: shotsOnly, total: 0, passed: 0, failed: 0, failures: [], exitCode: null, output: "" },
  shots: { manifest: null, workflow: null, task: null, nature: null, capturedAt: null, fresh: false, groups: {}, files: 0, exitCode: null },
  // 截图时逐张做的布局与可达性检查：页面级横向溢出、关键操作裁切、按 Tab 时焦点是否可见。
  checks: { overflow: null, clipped: null, layout: null, focus: null },
  limits: [
    "浏览器 + mock 数据：不代表真实 Git 行为、桌面 WebView、安装包或其它平台。",
    has("--projects") ? "项目模式只验证项目导航、草稿和关联快照；不验证审查协议或系统深链往返。" : "审查场景的 Cliora 深链、回执、意见交接与返回都由 scripts/ui-preview/mock-deep-link.ts 与 mock-api.ts 模拟（只写 window.__clioraPreviewEvidence），只证明界面接线、状态与文案；系统 scheme 路由、原生协议与两端实机联动不在这里验证，由 tests/cliora-integration.spec.ts、Rust 测试与实机记录覆盖。",
    "截图与场景都跑在 Chrome headless，与 Tauri 窗口的标题栏/原生弹层存在差异。",
  ],
  failures,
  status: "unknown",
};

let vite;
let server;
try {
  // 由操作系统原子分配端口，监听事件与健康端点分别确认服务和 mock 接线。
  vite = await createViteServer({
    configFile: "scripts/ui-preview/vite.config.mjs",
    cacheDir: "node_modules/.vite-ui-verification",
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  server = http.createServer(vite.middlewares);
  const listening = once(server, "listening");
  server.listen(base ? portOf(base) : 0, "127.0.0.1");
  await listening;
  base ??= `http://127.0.0.1:${server.address().port}`;
  report.base = base;
  const response = await fetch(new URL("/__ui-preview/health", base), { signal: AbortSignal.timeout(2000) });
  const healthBody = await response.json();
  if (!response.ok || healthBody.mockApi !== true) throw new Error("健康端点没有确认 mockApi=true");
  report.health = {
    mockApi: healthBody.mockApi === true,
    resolvedApi: path.relative(process.cwd(), String(healthBody.resolvedApi ?? "")).split(path.sep).join("/"),
    realApi: path.relative(process.cwd(), String(healthBody.realModule ?? "")).split(path.sep).join("/"),
  };
  console.log("健康端点确认：" + JSON.stringify(report.health));

  // ---- 场景自检 ----
  if (!shotsOnly) {
    const scenarioArgs = ["scripts/ui-preview/check-scenarios.mjs", "--base", base];
    if (only) scenarioArgs.push("--only", only);
    const scenarios = await run(process.execPath, scenarioArgs);
    report.scenarios.exitCode = scenarios.code;
    report.scenarios.output = scenarios.stdout.trim();
    const summary = /场景自检：(\d+)\/(\d+) 通过/.exec(scenarios.stdout);
    if (summary) {
      report.scenarios.passed = Number(summary[1]);
      report.scenarios.total = Number(summary[2]);
      report.scenarios.failed = report.scenarios.total - report.scenarios.passed;
    }
    report.scenarios.failures = scenarios.stdout
      .split("\n")
      .filter((line) => line.startsWith("FAIL"))
      .map((line) => line.trim());
    if (scenarios.code !== 0) failures.push("场景子进程退出码 " + scenarios.code + "（有失败场景或自检没跑完）");
    if (report.scenarios.total === 0) failures.push("场景自检没有产出任何场景结果（零场景不算通过）");
    else if (report.scenarios.failed !== 0) failures.push("失败场景 " + report.scenarios.failed + " 个");
  }

  // ---- 截图与 manifest ----
  if (!skipShots) {
    const manifestPath = path.join(outDir, "manifest.json");
    let previousFiles = [];
    if (fs.existsSync(manifestPath)) {
      try {
        const previous = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (previous.workflow === IDENTITY.workflow && previous.task === IDENTITY.task) previousFiles = previous.shots
          .filter((shot) => (pages ? !has("--views") && !has("--targets") : workbench ? shot.group === "workbench" : shot.group !== "workbench" && (!has("--projects") || shot.group === "projects")) && /^after\/(dark|light)-\d+x\d+-[a-z0-9-]+\.png$/.test(shot.file))
          .map((shot) => shot.file);
      } catch { /* An incomplete prior gallery has no file list to clean up. */ }
    }
    // 先移走旧 manifest：这次运行必须自己写出新的一份，不能拿上一批的结果冒充。
    fs.rmSync(manifestPath, { force: true });
    const shots = await run(process.execPath, [
      "scripts/ui-preview/baseline-shots.mjs",
      ...(has("--projects") ? ["--projects"] : []),
      ...(workbench ? ["--workbench"] : []),
      ...(pages ? ["--pages", "--views", readArg("--views", ""), "--targets", readArg("--targets", "")] : []),
      "--base", base,
      // 身份只由 runner 提供：截图脚本没有默认工作流，manifest 不允许出现别的批次。
      "--workflow", IDENTITY.workflow,
      "--task", IDENTITY.task,
      "--out", path.join(outDir, "after"),
      "--manifest", manifestPath,
      ...(has("--full") ? ["--full"] : []),
      ...(has("--failure-targets")
        ? ["--failure-targets", readArg("--failure-targets", "none")]
        : has("--full") ? ["--failure-targets", "dark:1280x840,light:1280x840,dark:900x600,light:900x600"] : []),
    ]);
    report.shots.exitCode = shots.code;
    if (shots.code !== 0) {
      failures.push("截图子进程退出码 " + shots.code + "：" + shots.stderr.split("\n").filter(Boolean).slice(-2).join(" "));
    }
    if (!fs.existsSync(manifestPath)) {
      failures.push("没有生成 manifest：" + (shots.stderr.split("\n").filter(Boolean).slice(-2).join(" ") || "原因未记录"));
    } else {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      report.shots.manifest = show(manifestPath);
      report.shots.workflow = manifest.workflow ?? null;
      report.shots.task = manifest.task ?? null;
      report.shots.capturedAt = manifest.capturedAt ?? null;
      report.shots.files = manifest.shots?.length ?? 0;
      for (const shot of manifest.shots ?? []) {
        report.shots.groups[shot.group] = (report.shots.groups[shot.group] ?? 0) + 1;
      }
      // 布局与焦点检查：只认 manifest 里逐张/逐组合写下的结果，没写就是没检查，不算通过。
      const shotList = manifest.shots ?? [];
      const measured = shotList.filter((shot) => typeof shot.horizontalOverflow === "number");
      const overflowing = measured.filter((shot) => shot.horizontalOverflow > 1).map((shot) => shot.file + "（" + shot.horizontalOverflow + "px）");
      report.checks.overflow = { measured: measured.length, of: shotList.length, overflowing };
      const clipMeasured = shotList.filter((shot) => Array.isArray(shot.clippedActions));
      const clipped = clipMeasured.filter((shot) => shot.clippedActions.length > 0).map((shot) => shot.file + "：" + shot.clippedActions.join(" / "));
      report.checks.clipped = { measured: clipMeasured.length, of: shotList.length, clipped };
      // 工具栏折行与内部溢出：--pages 判失败，其余图集只写进报告，不改变它们原有的通过条件。
      const layout = shotList.flatMap((shot) => (shot.layoutIssues ?? []).map((issue) => `${shot.file}：${issue.kind} ${issue.where} ${issue.detail}`));
      report.checks.layout = { measured: shotList.filter((shot) => Array.isArray(shot.layoutIssues)).length, of: shotList.length, gated: pages && !has("--layout-report"), issues: layout };
      if (layout.length > 0) console.log("布局问题 " + layout.length + " 项：\n" + layout.join("\n"));
      if (report.checks.layout.gated && layout.length > 0) failures.push("工具栏折行或内部溢出 " + layout.length + " 项，见 checks.layout");
      report.shots.skipped = manifest.skipped ?? [];
      if (pages && report.shots.skipped.length > 0) failures.push("有页面没有采到：" + report.shots.skipped.map((item) => `${item.target} ${item.view}（${item.reason}）`).join("；"));
      if (!has("--projects")) {
        if (measured.length !== shotList.length) failures.push("有截图没有记录横向溢出检查");
        if (overflowing.length > 0) failures.push("页面级横向溢出：" + overflowing.join("；"));
        if (clipMeasured.length !== shotList.length) failures.push("有截图没有记录关键操作裁切检查");
        if (clipped.length > 0) failures.push("关键操作被裁切：" + clipped.join("；"));
        const focusChecks = Array.isArray(manifest.focusChecks) ? manifest.focusChecks : [];
        report.checks.focus = focusChecks;
        if (!pages && focusChecks.length === 0) failures.push("manifest 没有焦点可见性检查记录");
        for (const check of focusChecks) {
          if (check.focused === 0) failures.push(`焦点检查没有拿到任何焦点：${check.theme}-${check.size} ${check.surface}`);
          if (check.hidden.length > 0) failures.push(`焦点不可见：${check.theme}-${check.size} ${check.surface}：${check.hidden.join(" / ")}`);
        }
      }
      const capturedMs = Date.parse(String(manifest.capturedAt ?? ""));
      report.shots.fresh = Number.isFinite(capturedMs) && capturedMs >= startedAt.getTime();
      if (!report.shots.fresh) failures.push("manifest 的 capturedAt 不是本次运行写出的（旧 manifest 不算证据）");
      // 读 manifest 的字段与 runner 的期望值比较：截图脚本拿到的身份就是这里传下去的，
      // 任何一边写错、或截图脚本改回自己的常量，都会在这里失败。
      if (manifest.workflow !== IDENTITY.workflow) {
        failures.push("manifest workflow 是 " + JSON.stringify(manifest.workflow ?? null) + "，不是本次 " + JSON.stringify(IDENTITY.workflow));
      }
      if (manifest.task !== IDENTITY.task) {
        failures.push("manifest task 是 " + JSON.stringify(manifest.task ?? null) + "，不是本次 " + JSON.stringify(IDENTITY.task));
      }
      if (report.shots.files === 0) failures.push("manifest 里没有任何截图");
      report.shots.nature = manifest.nature ?? null;
      if (manifest.nature !== "mock") failures.push("manifest 没有标注 mock 性质（nature 应为 \"mock\"）");
      const files = new Set();
      for (const shot of manifest.shots ?? []) {
        if (typeof shot.file !== "string" || !/^after\/(dark|light)-\d+x\d+-[a-z0-9-]+\.png$/.test(shot.file) || files.has(shot.file)) {
          failures.push("manifest 截图路径无效或重复：" + shot.file);
          continue;
        }
        files.add(shot.file);
        try {
          const buffer = fs.readFileSync(path.join(outDir, shot.file));
          if (buffer.length !== shot.bytes || createHash("sha256").update(buffer).digest("hex") !== shot.sha256) {
            failures.push("截图的字节数或 SHA-256 不一致：" + shot.file);
          }
        } catch (error) {
          failures.push("截图无法读取：" + shot.file + "（" + error.code + "）");
        }
      }
      if (!failures.length && previousFiles.length) {
        const written = new Set(manifest.shots.map((shot) => shot.file));
        for (const file of previousFiles) {
          if (!written.has(file)) fs.rmSync(path.join(outDir, file), { force: true });
        }
      }
    }
  }

  report.status = failures.length === 0 ? "passed" : "failed";
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(
    "UI 验证：" + report.status + (shotsOnly ? "｜仅截图" : "｜场景 " + report.scenarios.passed + "/" + report.scenarios.total) +
      "｜截图 " + report.shots.files + "（" + JSON.stringify(report.shots.groups) + "）" +
      "｜输出 " + report.output.dir,
  );
  if (failures.length > 0) {
    if (report.scenarios.failures.length > 0) console.log("失败场景：\n" + report.scenarios.failures.join("\n"));
    console.log("失败原因：\n- " + failures.join("\n- "));
    process.exitCode = 1;
  }
} catch (error) {
  report.status = "failed";
  report.error = error.message;
  if (failures.length === 0) failures.push(error.message);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.error("UI 验证失败：", error.message);
  process.exitCode = 1;
} finally {
  try {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
  } finally {
    await vite?.close();
  }
}
