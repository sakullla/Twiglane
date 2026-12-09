// 标签视图截图：用 Chrome DevTools Protocol 打开 mock 预览（npm run preview:ui），
// 进入「标签」视图后按 1280×840、1920×1080、900×700 三种尺寸截图，并量出详情区的空白比例。
// 用法：先 `npm run preview:ui`，再 `node docs/verification/tags-view-ux/capture.mjs [--base http://127.0.0.1:1430]`
// 改版前对照：在 base 版本的预览上加 `--before`，文件名前缀变为 tags-view-before，指标写入 metrics-before.json，
// 不等待改版后才有的变更区，缺失的块在指标里记为 null。
// --out <目录> 指定输出目录（在临时 worktree 里跑本脚本时指回主工作区的证据目录）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const base = args.includes("--base") ? args[args.indexOf("--base") + 1] : "http://127.0.0.1:1430";
const before = args.includes("--before");
const outDir = args.includes("--out") ? path.resolve(args[args.indexOf("--out") + 1]) : path.dirname(new URL(import.meta.url).pathname);
const prefix = before ? "tags-view-before" : "tags-view";
const metricsFile = before ? "metrics-before.json" : "metrics.json";
const chromePath = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9333;

const SIZES = [
  { name: "1280x840", width: 1280, height: 840 },
  { name: "1920x1080", width: 1920, height: 1080 },
  { name: "900x700", width: 900, height: 700 },
];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      const entry = message.id && this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    });
  }
  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    return new Cdp(socket);
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result?.value;
}

async function waitFor(cdp, sessionId, expression, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, sessionId, expression)) return;
    await pause(80);
  }
  throw new Error(`等待超时：${label}`);
}

const click = (selector) => `(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => !item.closest('[inert]')); if (!el) return false; el.click(); return true; })()`;

/** 详情区里没有内容的高度占比：用最后一个子块的底边与详情区底边之差衡量。 */
const MEASURE = `(() => {
  const detail = document.querySelector('[data-tag-detail]');
  const body = detail.querySelector('.tag-detail-body');
  const changes = detail.querySelector('[data-tag-changes]');
  const d = detail.getBoundingClientRect();
  const b = body.getBoundingClientRect();
  const c = changes?.getBoundingClientRect();
  const facts = detail.querySelector('.tag-facts-grid');
  // 详情正文最后一个子块的底边：衡量正文下方的空白。
  const last = [...body.children].filter((el) => el.getBoundingClientRect().height > 0).pop();
  const contentBottom = last ? last.getBoundingClientRect().bottom : b.top;
  return {
    detail: { width: Math.round(d.width), height: Math.round(d.height) },
    body: { width: Math.round(b.width), height: Math.round(b.height) },
    changes: c ? { top: Math.round(c.top - d.top), height: Math.round(c.height), bottomGap: Math.round(d.bottom - c.bottom) } : null,
    rightGap: Math.round(d.right - b.right),
    contentBottomGap: Math.round(d.bottom - contentBottom),
    factColumns: facts ? getComputedStyle(facts).gridTemplateColumns.split(' ').length : null,
    rangeTitle: detail.querySelector('[data-tag-range-title]')?.textContent.replace(/\\s+/g, ' ').trim() ?? null,
    rangeStats: detail.querySelector('[data-tag-range-stats]')?.textContent.replace(/\\s+/g, ' ').trim() ?? null,
  };
})()`;

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "twiglane-tags-shots-"));
  const chrome = spawn(chromePath, [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--hide-scrollbars",
    "--force-device-scale-factor=1",
    "about:blank",
  ], { stdio: "ignore" });
  try {
    let version = null;
    for (let i = 0; i < 100 && !version; i += 1) {
      try {
        version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      } catch {
        await pause(100);
      }
    }
    const cdp = await Cdp.connect(version.webSocketDebuggerUrl);
    const report = [];
    for (const size of SIZES) {
      const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Runtime.enable", {}, sessionId);
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false }, sessionId);
      await cdp.send("Page.navigate", { url: `${base}/?tagsView=on` }, sessionId);
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.welcome-recent button'))", "起始页");
      await evaluate(cdp, sessionId, click(".welcome-recent button"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-view=\"tags\"]'))", "视图切换");
      await evaluate(cdp, sessionId, click('[data-view="tags"]'));
      await waitFor(cdp, sessionId, "document.querySelectorAll('[data-tag-row]').length > 5", "标签列表");
      // 选一个有上一个标签、区间内有多条提交的附注标签（v0.2.0）。
      await evaluate(cdp, sessionId, `(() => { const rows = [...document.querySelectorAll('[data-tag-row]')]; const row = rows.find((r) => r.dataset.tagRow === 'v0.2.0') ?? rows.find((r) => r.dataset.tagKind === 'annotated') ?? rows[0]; row.click(); return true; })()`);
      if (before) await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-tag-detail] .tag-detail-body'))", "详情区");
      else {
        await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-tag-range-title]')?.textContent.includes('个提交'))", "变更区");
        // 文件统计在选中标签时自动读取，标题行应直接显示「N 个文件 +x −y」。
        await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-tag-range-stats]')?.textContent.includes('个文件'))", "文件统计");
      }
      await evaluate(cdp, sessionId, "document.activeElement?.blur(), true");
      await pause(400);
      const metrics = await evaluate(cdp, sessionId, MEASURE);
      const image = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
      const file = `${prefix}-${size.name}.png`;
      fs.writeFileSync(path.join(outDir, file), Buffer.from(image.data, "base64"));
      report.push({ size: size.name, file, ...metrics });
      await cdp.send("Target.closeTarget", { targetId });
    }
    fs.writeFileSync(path.join(outDir, metricsFile), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report, null, 2));
    cdp.socket.close();
  } finally {
    chrome.kill();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
