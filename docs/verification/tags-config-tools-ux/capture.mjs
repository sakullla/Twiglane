// T13 集成截图：用 Chrome DevTools Protocol 打开 mock 预览（npm run preview:ui），
// 按 1280×840 与 900×600、深浅两种主题截取标签视图、矮窗口历史、通知队列与身份提示、设置分区（Git 配置 / 身份档案 / 外部工具）、
// 标题栏「打开方式」多工具菜单与「最近放弃」，并记录页面级横向溢出与关键元素的量测。
// 用法：先 `npm run preview:ui`，再 `node docs/verification/tags-config-tools-ux/capture.mjs [--base http://127.0.0.1:1430] [--out <目录>]`
// 只证明浏览器 + mock 数据下的外观与可达性，不代表真实 Git、桌面 WebView 或平台行为。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const base = args.includes("--base") ? args[args.indexOf("--base") + 1] : "http://127.0.0.1:1430";
const outDir = args.includes("--out") ? path.resolve(args[args.indexOf("--out") + 1]) : path.dirname(fileURLToPath(import.meta.url));
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
].filter(Boolean);
const chromePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
const port = 9334;

const SIZES = [
  { name: "1280x840", width: 1280, height: 840 },
  { name: "900x600", width: 900, height: 600 },
];
const THEMES = ["dark", "light"];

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

/** 一个页面会话：封装求值、等待、点击与截图。 */
class Page {
  constructor(cdp, sessionId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
  }
  async evaluate(expression) {
    const result = await this.cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, this.sessionId);
    if (result.exceptionDetails) throw new Error(`${result.exceptionDetails.text}：${result.exceptionDetails.exception?.description ?? ""}`);
    return result.result?.value;
  }
  async until(expression, label, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression)) return;
      await pause(80);
    }
    throw new Error(`等待超时：${label}`);
  }
  /** 点击第一个不在 inert 背景里的匹配元素；text 给出时按文本过滤。 */
  async click(selector, text = null) {
    const ok = await this.evaluate(`(() => {
      const items = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((item) => !item.closest('[inert]'));
      const el = ${text === null ? "items[0]" : `items.find((item) => item.textContent.includes(${JSON.stringify(text)}))`};
      if (!el) return false;
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error(`找不到可点击元素：${selector}${text ? ` / ${text}` : ""}`);
  }
  async contextMenu(selector) {
    const ok = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + rect.height / 2 }));
      return true;
    })()`);
    if (!ok) throw new Error(`找不到右键目标：${selector}`);
  }
  async screenshot(file) {
    await this.evaluate("document.activeElement?.blur?.(), true");
    await pause(350);
    const image = await this.cdp.send("Page.captureScreenshot", { format: "png" }, this.sessionId);
    fs.writeFileSync(path.join(outDir, file), Buffer.from(image.data, "base64"));
  }
}

const OVERFLOW = `(() => ({
  horizontalOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
  toasts: document.querySelectorAll('.toasts .toast').length,
}))()`;

async function openRepo(page) {
  await page.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页");
  await page.click(".welcome-recent button");
  await page.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
}

async function openPaletteCommand(page, title) {
  await page.click(".titlebar-palette");
  await page.until("Boolean(document.querySelector('[role=dialog][aria-label=\"命令面板\"]'))", "命令面板");
  await page.click("[role=dialog][aria-label=\"命令面板\"] [role=option]", title);
}

/** 截图场景：url 为预览参数；run 把界面带到要截的状态并返回额外量测。 */
const SCENARIOS = [
  {
    name: "tags-view",
    url: "/",
    async run(page) {
      await openRepo(page);
      // R7：新用户默认开启标签视图，不需要 ?tagsView=on。
      await page.until("Boolean(document.querySelector('[data-view=\"tags\"]'))", "标签视图入口默认可见");
      await page.click('[data-view="tags"]');
      await page.until("document.querySelectorAll('[data-tag-row]').length > 3", "标签列表");
      await page.evaluate(`(() => { const rows = [...document.querySelectorAll('[data-tag-row]')]; (rows.find((r) => r.dataset.tagRow === 'v0.2.0') ?? rows[0]).click(); return true; })()`);
      await page.until("Boolean(document.querySelector('[data-tag-detail]'))", "标签详情");
      return page.evaluate("({ tagRows: document.querySelectorAll('[data-tag-row]').length })");
    },
  },
  {
    name: "history-short-window",
    url: "/",
    async run(page) {
      await openRepo(page);
      await page.click('.workbench-view[data-active="true"] [data-view="history"]');
      await page.until("document.querySelectorAll('.history-row, [data-history-row]').length > 3", "提交历史");
      await page.until("[...document.querySelectorAll('.commit-head')].some((node) => node.getBoundingClientRect().height > 0)", "提交详情头部");
      // R19：窗口高度 ≤720 时历史头部紧凑、引用胶囊折叠。
      return page.evaluate(`(() => {
        const head = [...document.querySelectorAll('.commit-head')].find((node) => node.getBoundingClientRect().height > 0);
        const pills = document.querySelectorAll('.workbench-view[data-active="true"] .history-row, .workbench-view[data-active="true"] [data-history-row]');
        return {
          viewportHeight: window.innerHeight,
          commitHeadHeight: head ? Math.round(head.getBoundingClientRect().height) : null,
          historyRows: pills.length,
        };
      })()`);
    },
  },
  {
    name: "toast-queue-identity",
    url: "/?identity=prompt",
    async run(page) {
      await openRepo(page);
      // 身份提示：仓库没有本地提交邮箱、远程主机命中档案规则时非阻塞提示。
      await page.until("[...document.querySelectorAll('.toasts .toast')].some((t) => t.textContent.includes('要应用身份'))", "身份提示");
      // 再叠加「全部暂存」的撤销通知，形成队列。
      await page.click("button", "全部暂存");
      await page.until("document.querySelectorAll('.toasts .toast').length >= 2", "通知队列");
      return page.evaluate("({ toastTexts: [...document.querySelectorAll('.toasts .toast-message')].map((n) => n.textContent) })");
    },
  },
  {
    name: "settings-git-config",
    url: "/",
    async run(page) {
      await openRepo(page);
      await openPaletteCommand(page, "Git 配置…");
      await page.until("Boolean(document.querySelector('[data-settings-section=\"git-config\"]:not([hidden]) [data-git-config-key=\"user.email\"]'))", "Git 配置分区");
      return page.evaluate("({ groups: document.querySelectorAll('[data-git-config-group]').length, keys: document.querySelectorAll('[data-git-config-key]').length })");
    },
  },
  {
    name: "settings-identity",
    url: "/",
    async run(page) {
      await openRepo(page);
      await openPaletteCommand(page, "身份档案…");
      await page.until("Boolean(document.querySelector('[data-settings-section=\"identity\"]:not([hidden])'))", "身份档案分区");
      await pause(300);
      return page.evaluate("({ text: (document.querySelector('[data-settings-section=\"identity\"]')?.innerText || '').slice(0, 80) })");
    },
  },
  {
    name: "settings-external-tools",
    url: "/?tools=multi",
    async run(page) {
      await openRepo(page);
      await openPaletteCommand(page, "外部工具配置…");
      await page.until("Boolean(document.querySelector('[data-settings-section=\"external-tools\"]:not([hidden]) [data-external-tool-kind=\"editor\"]'))", "外部工具分区");
      return page.evaluate("({ tools: document.querySelectorAll('[data-external-tool-id]').length })");
    },
  },
  {
    name: "open-with-menu",
    url: "/?tools=multi",
    async run(page) {
      await openRepo(page);
      await page.contextMenu(".titlebar .repo-switch");
      await page.until("Boolean(document.querySelector('[role=menu]'))", "仓库菜单");
      await page.click("[role=menu] [role=menuitem][aria-haspopup=menu]", "用…打开");
      await page.until("document.querySelectorAll('[role=menu]').length >= 2", "打开方式子菜单");
      return page.evaluate("({ items: [...document.querySelectorAll('[role=menu] [role^=menuitem]')].map((n) => n.textContent.replace(/\\s+/g, ' ').trim()).slice(0, 16) })");
    },
  },
  {
    name: "discard-backups",
    url: "/",
    async run(page) {
      await openRepo(page);
      await openPaletteCommand(page, "最近放弃…");
      await page.until("Boolean(document.querySelector('[role=dialog]')) && document.body.innerText.includes('stale-helper.ts')", "最近放弃列表");
      return page.evaluate("({ dialog: document.querySelector('[role=dialog]')?.getAttribute('aria-label') ?? document.querySelector('[role=dialog] h2')?.textContent })");
    },
  },
];

async function main() {
  if (!chromePath) throw new Error("没有找到 Chrome / Edge，可用 CHROME_PATH 指定");
  fs.mkdirSync(outDir, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "twiglane-t13-shots-"));
  const chrome = spawn(chromePath, [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--hide-scrollbars",
    "--force-device-scale-factor=1",
    "about:blank",
  ], { stdio: "ignore" });
  const report = [];
  let failed = 0;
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
    for (const theme of THEMES) {
      for (const size of SIZES) {
        for (const scenario of SCENARIOS) {
          const file = `${scenario.name}-${theme}-${size.name}.png`;
          const { browserContextId } = await cdp.send("Target.createBrowserContext");
          const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
          const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
          const page = new Page(cdp, sessionId);
          try {
            await cdp.send("Page.enable", {}, sessionId);
            await cdp.send("Runtime.enable", {}, sessionId);
            await cdp.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false }, sessionId);
            await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] }, sessionId);
            await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("preview-theme", ${JSON.stringify(theme)});` }, sessionId);
            await cdp.send("Page.navigate", { url: `${base}${scenario.url}` }, sessionId);
            const extra = await scenario.run(page);
            const layout = await page.evaluate(OVERFLOW);
            await page.screenshot(file);
            report.push({ scenario: scenario.name, theme, size: size.name, file, ok: true, ...layout, ...extra });
          } catch (error) {
            failed += 1;
            report.push({ scenario: scenario.name, theme, size: size.name, file: null, ok: false, error: String(error?.message ?? error) });
          } finally {
            await cdp.send("Target.closeTarget", { targetId });
            await cdp.send("Target.disposeBrowserContext", { browserContextId });
          }
        }
      }
    }
    fs.writeFileSync(path.join(outDir, "metrics.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report.map(({ scenario, theme, size, ok, horizontalOverflow, error }) => ({ scenario, theme, size, ok, horizontalOverflow, error })), null, 1));
    cdp.socket.close();
  } finally {
    chrome.kill();
  }
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
