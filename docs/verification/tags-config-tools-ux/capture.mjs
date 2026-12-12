// T13 集成截图：用 Chrome DevTools Protocol 打开 mock 预览（npm run preview:ui），
// 按 1280×840 与 900×600、深浅两种主题截取标签视图、矮窗口历史、通知队列与身份提示、设置分区（Git 配置 / 身份档案 / 外部工具）、
// 标题栏「打开方式」多工具菜单与「最近放弃」，并记录页面级横向溢出与关键元素的量测。
// 以及 Git 配置「全部配置」只读视图、合并弹窗（配置区矮窗口折叠与冲突处理）。
// 用法：先 `npm run preview:ui`，再 `node docs/verification/tags-config-tools-ux/capture.mjs [--base http://127.0.0.1:1430] [--out <目录>] [--only a,b]`
// --only 只重拍指定场景，metrics.json 中其余场景的记录保留。
// 只证明浏览器 + mock 数据下的外观与可达性，不代表真实 Git、桌面 WebView 或平台行为。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const base = args.includes("--base") ? args[args.indexOf("--base") + 1] : "http://127.0.0.1:1430";
const outDir = args.includes("--out") ? path.resolve(args[args.indexOf("--out") + 1]) : path.dirname(fileURLToPath(import.meta.url));
const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1].split(",")) : null;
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
    name: "settings-git-config-all",
    url: "/",
    async run(page) {
      await openRepo(page);
      await openPaletteCommand(page, "Git 配置…");
      await page.until("Boolean(document.querySelector('[data-settings-section=\"git-config\"]:not([hidden]) [data-git-config-view=\"all\"]'))", "全部配置页签");
      await page.click('[data-settings-section="git-config"] [data-git-config-view="all"]');
      // R8：只读列出全部键值，凭据类值脱敏为 ••••。
      await page.until("Boolean(document.querySelector('[data-git-config-all] [data-git-config-all-key=\"credential.helper\"]'))", "全部配置列表");
      return page.evaluate(`(() => {
        const rows = [...document.querySelectorAll('[data-git-config-all-key]')];
        const redacted = rows.filter((row) => row.hasAttribute('data-redacted'));
        return {
          allRows: rows.length,
          redactedKeys: redacted.map((row) => row.dataset.gitConfigAllKey),
          redactedShowsMask: redacted.every((row) => row.textContent.includes('••••')),
          editableInputs: document.querySelectorAll('[data-git-config-all] input:not([aria-label="筛选全部配置"]), [data-git-config-all] textarea').length,
        };
      })()`);
    },
  },
  {
    name: "merge-setup",
    url: "/",
    async run(page) {
      await openRepo(page);
      await openPaletteCommand(page, "分支合并");
      await page.until("Boolean(document.querySelector('[role=dialog] #merge-setup-host'))", "合并弹窗");
      // 等入场动画结束、预检完成：底栏主操作出现在视口内。
      await page.until(`(() => { const b = [...document.querySelectorAll('[role=dialog] button')].find((n) => n.textContent.includes('开始合并')); if (!b) return false; const r = b.getBoundingClientRect(); return r.height > 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth; })()`, "合并主操作可见");
      await pause(400);
      // R19：高度 ≤720px 时配置区折叠为摘要条（隐藏 ms-top），其余尺寸照常展开。
      return page.evaluate(`(() => {
        const dialog = document.querySelector('[role=dialog]');
        const host = dialog.querySelector('#merge-setup-host');
        const top = host.querySelector('.ms-top');
        const rect = dialog.getBoundingClientRect();
        const inView = (node) => { if (!node) return false; const r = node.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth; };
        const byText = (text) => [...dialog.querySelectorAll('button')].find((b) => b.textContent.includes(text));
        return {
          viewportHeight: window.innerHeight,
          setupSummary: Boolean(dialog.querySelector('[data-merge-setup-summary]')),
          setupCollapsed: host.hasAttribute('data-setup-collapsed'),
          setupTopVisible: Boolean(top) && top.getBoundingClientRect().height > 0,
          dialogFits: rect.top >= 0 && rect.bottom <= window.innerHeight + 1,
          startMergeVisible: inView(byText('开始合并')),
          // 折叠时「修改配置」可见可点，展开时配置区本身可见。
          setupReachable: host.hasAttribute('data-setup-collapsed') ? inView(byText('修改配置')) : inView(top),
        };
      })()`);
    },
  },
  {
    name: "merge-conflict",
    url: "/?merge=conflict&tools=multi",
    async run(page) {
      await openRepo(page);
      await openPaletteCommand(page, "分支合并");
      await page.until("Boolean(document.querySelector('[role=dialog] [aria-label=\"冲突文件列表\"]'))", "冲突处理");
      await pause(600);
      return page.evaluate(`(() => {
        const dialog = document.querySelector('[role=dialog]');
        const rect = dialog.getBoundingClientRect();
        const sidebar = dialog.querySelector('[aria-label="冲突文件列表"]');
        const buttons = [...dialog.querySelectorAll('button')].filter((b) => {
          const r = b.getBoundingClientRect();
          return r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight;
        });
        // 工具条与底栏里被裁到可见范围外的控件（页面级横向溢出为 0 并不代表内部没有裁切）。
        const clipped = (selector) => {
          const bar = dialog.querySelector(selector);
          if (!bar) return null;
          const box = bar.getBoundingClientRect();
          return [...bar.querySelectorAll('button, label, input')]
            .filter((node) => node.getBoundingClientRect().width > 0)
            .filter((node) => { const r = node.getBoundingClientRect(); return r.right > Math.min(box.right, rect.right) + 1 || r.left < box.left - 1; })
            .map((node) => (node.getAttribute('aria-label') || node.textContent || node.className || '').replace(/\\s+/g, ' ').trim());
        };
        return {
          viewportHeight: window.innerHeight,
          dialogFits: rect.top >= 0 && rect.bottom <= window.innerHeight + 1,
          toolbarClipped: clipped('.cr-toolbar'),
          footClipped: clipped('.cr-foot') ?? clipped('.mp-foot'),
          conflictFiles: sidebar ? sidebar.querySelectorAll('button, [role=option], li').length : 0,
          visibleButtonLabels: buttons.map((b) => (b.getAttribute('aria-label') || b.textContent || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 24),
        };
      })()`);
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
          if (only && !only.has(scenario.name)) continue;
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
    let merged = report;
    const metricsPath = path.join(outDir, "metrics.json");
    if (only && fs.existsSync(metricsPath)) {
      const previous = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
      const order = SCENARIOS.map((scenario) => scenario.name);
      merged = [...previous.filter((entry) => !only.has(entry.scenario)), ...report].sort(
        (a, b) => THEMES.indexOf(a.theme) - THEMES.indexOf(b.theme)
          || SIZES.findIndex((s) => s.name === a.size) - SIZES.findIndex((s) => s.name === b.size)
          || order.indexOf(a.scenario) - order.indexOf(b.scenario),
      );
    }
    fs.writeFileSync(metricsPath, `${JSON.stringify(merged, null, 2)}\n`);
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
