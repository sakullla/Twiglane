// 界面证据截图：用 Chrome DevTools Protocol 驱动真实浏览器打开 mock 预览，
// 逐个流程截图；正常情况下按「起始页/改动/历史/合并/设置」× 深色/浅色 × 1280×840/900×600 截图，
// 审查工作台（group: "review"：工作台、原位意见编辑展开态、多来源菜单）与它的失败态在四种组合里都采，
// Markdown 阅读样例另存为 files-markdown / files-markdown-toc 两张（group: "markdown"），
// 再用同一套 mock 参数截关键失败状态（group: "failure"，见 FAILURE_STATES）。
//
// 产物命名与已提交证据一致：<theme>-<size>-<view>.png 写到 --out 目录，
// manifest.json 默认写到 --out 的上一级（可用 --manifest 覆盖），逐张记录 bytes 与 sha256，
// 因此提交后的证据可以由这个脚本原样重建与校验。
//
// 用法：node scripts/ui-preview/baseline-shots.mjs [--base http://127.0.0.1:1430] [--out docs/verification/ui-ux-markdown-2026-11-08/after] [--manifest <path>] [--workflow <id> --task <id>] [--failure-targets dark:1280x840,light:1280x840,dark:900x600,light:900x600] [--scale 2]
//
// manifest 的 workflow/task 身份不在本脚本里维护：由调用方（scripts/run-ui-verification.mjs）用
// --workflow/--task 传入，脚本自己不再保留「上一批的默认身份」。两个参数都不传时 manifest 写 null
// 并标注来源，只当图片用（README 截图）；只传一个视为调用错误。
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { LAYOUT_PROBE, SETTLED, pageViews } from "./page-shots.mjs";

const args = process.argv.slice(2);
const readArg = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const projectsOnly = args.includes("--projects");
const workbench = args.includes("--workbench");
const pagesOnly = args.includes("--pages");
/** 只对 --pages 生效：按 view 名片段和「主题:尺寸」缩小范围，便于改动后快速复采。 */
const viewFilter = readArg("--views", "").split(",").map((item) => item.trim()).filter(Boolean);
const targetFilter = readArg("--targets", "").split(",").map((item) => item.trim()).filter(Boolean);
const full = args.includes("--full");
/** 批次身份只能由调用方给：这里没有默认工作流，也不会替调用方猜。 */
const workflowId = readArg("--workflow", "").trim();
const taskId = readArg("--task", "").trim();
const identity = workflowId || taskId
  ? {
      source: "cli",
      note: "由调用方传入：身份只有一处来源（run-ui-verification.mjs），本脚本不维护默认工作流。",
      workflow: workflowId,
      task: taskId,
    }
  : {
      source: "unspecified",
      note: "未传 --workflow/--task：这份 manifest 只说明图片（README 截图用），不作为任何批次的交付证据。",
      workflow: null,
      task: null,
    };
const base = readArg("--base", "http://127.0.0.1:1430");
const outDir = path.resolve(readArg("--out", "") || path.join(fs.mkdtempSync(path.join(os.tmpdir(), "twiglane-shots-")), "after"));
// 与已提交证据一致：图片在 after/，manifest 在验证目录根部，file 字段相对 manifest。
const manifestPath = path.resolve(readArg("--manifest", path.join(path.dirname(outDir), "manifest.json")));

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
];

// README 截图用 --scale 2 取高清图；证据截图保持默认 1。
const SCALE = Number(readArg("--scale", "1"));
const THEMES = ["dark", "light"];
const SIZES = [
  { label: "1280x840", width: 1280, height: 840 },
  { label: "900x600", width: 900, height: 600 },
];
/** 审查工作台（group "review"）与它的关键失败态在四种主题 × 尺寸里都采：R2 要求深浅 × 双尺寸都有证据。 */
const REVIEW_VIEWS = ["review", "review-comment", "review-sources", "review-error", "review-feedback-error"];
/**
 * 主要视图（改动、历史、文件、设置、合并）与审查一样在四种组合里都采：
 * 2026-11-29 重设计要求每个视图都有深浅 × 1280×840/900×600 的证据。其余视图仍按代表组合分摊。
 */
const CORE_VIEWS = ["changes", "history", "files", "settings", "merge"];
const representative = {
  "dark:1280x840": [...CORE_VIEWS, "worktree", "sync-stale", "commit-push-error", "review-return-unknown", ...REVIEW_VIEWS],
  "light:1280x840": [...CORE_VIEWS, "composer", "files-markdown-toc", "doc-large", ...REVIEW_VIEWS],
  "dark:900x600": [...CORE_VIEWS, "start", "review-return-unknown", ...REVIEW_VIEWS],
  "light:900x600": [...CORE_VIEWS, "search-error", ...REVIEW_VIEWS],
};

/**
 * 页面里判断「焦点可见」：与 check-scenarios.mjs 的 FOCUS_PROBE 同一套规则——命中 :focus-visible，
 * 且自身描边/阴影、伪元素焦点条，或两层内的 :focus-within 外壳确实画出了指示。
 */
const FOCUS_PROBE = `(el) => {
  if (!el || el === document.body || !el.matches(':focus-visible')) return false;
  const drawn = (style) => (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) || (style.boxShadow && style.boxShadow !== 'none');
  if (drawn(getComputedStyle(el))) return true;
  for (const pseudo of ['::after', '::before']) {
    const style = getComputedStyle(el, pseudo);
    if (style.content !== 'none' && style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.display !== 'none' && style.opacity !== '0') return true;
  }
  for (let node = el.parentElement, depth = 0; node && depth < 2; node = node.parentElement, depth += 1) {
    if (node.matches(':focus-within') && drawn(getComputedStyle(node))) return true;
  }
  return false;
}`;

/**
 * 关键操作是否被裁切：可见的标题栏控件、完成栏按钮、提交按钮与弹窗底部按钮必须完整落在窗口里，
 * 且按钮自身不被横向截断（scrollWidth 超过 clientWidth）。返回被裁切的控件描述。
 */
const CLIPPED_ACTIONS = `(() => {
  const selectors = ['.titlebar button', '.view-switcher button', '.review-completion button', '.composer-commit', '.modal-foot button', '.review-head button', '.overview .foot button', '.wb-toolbar .sync-btn', '.repo-tab-overview'];
  const out = [];
  for (const el of document.querySelectorAll(selectors.join(','))) {
    if (el.closest('[inert], [aria-hidden="true"]')) continue;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility !== 'visible') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const outside = r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5;
    const cut = el.scrollWidth > el.clientWidth + 1 && style.overflow !== 'visible' && !el.querySelector('.truncate, bdi');
    if (outside || cut) out.push((el.getAttribute('aria-label') || el.textContent || el.className).trim().replace(/\\s+/g, ' ').slice(0, 40) + (outside ? '（越出窗口）' : '（文字被截断）'));
  }
  return out;
})()`;

function chromePath() {
  const found = CHROME_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate));
  if (!found) throw new Error("找不到 Chrome/Edge，请用 CHROME_PATH 指定浏览器可执行文件");
  return found;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function waitForJson(port, urlPath, attempts = 60) {
  return new Promise((resolve, reject) => {
    const tick = (left) => {
      http
        .get({ host: "127.0.0.1", port, path: urlPath }, (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (error) {
              reject(error);
            }
          });
        })
        .on("error", (error) => {
          if (left <= 0) reject(error);
          else setTimeout(() => tick(left - 1), 150);
        });
    };
    tick(attempts);
  });
}

/** 极简 CDP 客户端：单页 + flatten 会话，够用即可，不引入新依赖。 */
class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        clearTimeout(timer);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
        return;
      }
      if (message.method === "Runtime.exceptionThrown" || (message.method === "Runtime.consoleAPICalled" && message.params.type === "error")) {
        this.events.push(message);
      }
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("CDP WebSocket 连接失败")), { once: true });
    });
    return new Cdp(socket);
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时: ${method}`));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    this.socket.close();
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluate(cdp, sessionId, expression) {
  let result;
  try {
    result = await cdp.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
  } catch (error) {
    // 失败时要能看出挂在哪一句上：否则「CDP 超时」无法区分是等待条件还是等待动画。
    throw new Error(`${error.message}｜表达式：${expression.replace(/\s+/g, " ").slice(0, 140)}`);
  }
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "页面脚本异常");
  return result.result?.value;
}

async function waitFor(cdp, sessionId, expression, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, sessionId, expression)) return;
    await pause(60);
  }
  throw new Error(`等待超时：${label}`);
}

const click = (selector) => `(() => {
  const element = document.querySelector(${JSON.stringify(selector)});
  if (!element) return false;
  element.click();
  return true;
})()`;

const typeInto = (selector, text) => `(() => {
  const input = document.querySelector(${JSON.stringify(selector)});
  if (!input) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(input, ${JSON.stringify(text)});
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
})()`;

const typeIntoArea = (selector, text) => `(() => {
  const area = document.querySelector(${JSON.stringify(selector)});
  if (!area) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setter.call(area, ${JSON.stringify(text)});
  area.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
})()`;

const pressEnter = `(() => {
  const input = document.querySelector("#palette-input");
  if (!input) return false;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  return true;
})()`;

const pressEscape = `(() => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  return true;
})()`;

async function navigate(cdp, sessionId, url) {
  const expected = new URL(url).href;
  await cdp.send("Page.navigate", { url: expected }, sessionId);
  await waitFor(cdp, sessionId, `location.href === ${JSON.stringify(expected)} && document.readyState !== "loading"`, expected);
}

async function openCommand(cdp, sessionId, text, readySelector) {
  // 品牌标识不再打开命令面板（ADR-4 #2）：走标题栏搜索框。
  await evaluate(cdp, sessionId, click(".titlebar-palette"));
  await waitFor(cdp, sessionId, "Boolean(document.querySelector('#palette-input'))", "命令面板");
  await evaluate(cdp, sessionId, typeInto("#palette-input", text));
  await waitFor(cdp, sessionId, `document.querySelector('.palette-item[aria-selected="true"][aria-disabled="false"] > span')?.textContent.trim() === ${JSON.stringify(text)}`, "命令可用：" + text);
  await evaluate(cdp, sessionId, pressEnter);
  await waitFor(cdp, sessionId, `Boolean(document.querySelector(${JSON.stringify(readySelector)}))`, text);
}

/** 打开起始页第一条最近仓库，等到调用方给的就绪条件。 */
async function openRepository(cdp, sessionId, ready, label) {
  await waitFor(cdp, sessionId, "Boolean(document.querySelector('.welcome-recent button'))", "起始页");
  await evaluate(cdp, sessionId, click(".welcome-recent button"));
  await waitFor(cdp, sessionId, ready, label);
}

/** 打开 README.md 后按调用方指定的预览、失败或超限状态判断完成。 */
/**
 * 真实指针点击（CDP Input）：截图前的视图切换用它，输入方式按指针算，
 * 应用随后自动聚焦的列表不会因为沿用键盘模式而在图里画出焦点环。只点可见、在活动视图里的那个元素。
 */
async function pointerClick(cdp, sessionId, selector, button = "left") {
  const point = await evaluate(cdp, sessionId, `(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => !item.closest('[inert]') && item.getBoundingClientRect().width > 0);
    if (!el) return null;
    el.scrollIntoView({ block: "nearest" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  if (!point) throw new Error("找不到可点击的元素：" + selector);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, sessionId);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button, clickCount: 1 }, sessionId);
  }
}

async function openReadme(cdp, sessionId, ready, label) {
  const row = `[...document.querySelectorAll('.workbench-view[data-active="true"] .files-view .file-tree-row')]
    .find((item) => item.textContent.includes("README.md"))`;
  await waitFor(cdp, sessionId, `Boolean(${row})`, "README.md 目录树项");
  if (!(await evaluate(cdp, sessionId, ready))) {
    await evaluate(cdp, sessionId, `(${row})?.setAttribute("data-shot-readme", ""), true`);
    await pointerClick(cdp, sessionId, "[data-shot-readme]");
  }
  await waitFor(cdp, sessionId, ready, label);
}

const REVIEW_ACTIVE = '.workbench-view[data-active="true"][data-view-scope="review"]';

/** 等审查视图读完任务并显示第一个文件的净差异。 */
async function openReviewWorkbench(cdp, sessionId) {
  await waitFor(
    cdp,
    sessionId,
    `Boolean(document.querySelector(${JSON.stringify(REVIEW_ACTIVE + " .review-workbench [data-diff-row]")})) && Boolean(document.querySelector('.review-completion'))`,
    "审查工作台的任务净差异",
  );
}

/** 在当前文件第 3 个可评论行上展开原位意见编辑器并写入正文；save 为真时保存。 */
async function writeInlineComment(cdp, sessionId, body, save) {
  await evaluate(cdp, sessionId, `(() => { const button = document.querySelectorAll(${JSON.stringify(REVIEW_ACTIVE + " .line-comment")})[2]; if (!button) return false; button.click(); return true; })()`);
  await waitFor(cdp, sessionId, "Boolean(document.querySelector('.diff-inline-comment .inline-comment-editor textarea'))", "原位意见编辑器");
  await evaluate(cdp, sessionId, typeIntoArea(".diff-inline-comment .inline-comment-editor textarea", body));
  if (!save) {
    // 截图要看到编辑器本身：前面的键盘检查可能已把差异滚到别处，这里把它滚回视野中央。
    await evaluate(cdp, sessionId, "document.querySelector('.diff-inline-comment')?.scrollIntoView({ block: 'center', behavior: 'instant' }); true");
    await pause(200);
    return;
  }
  await evaluate(cdp, sessionId, click(".diff-inline-comment .inline-comment-editor button[type=submit]"));
  await waitFor(cdp, sessionId, "Boolean(document.querySelector('.line-comment.commented'))", "意见已保存");
}

/**
 * 同一 mock 数据上的关键失败/未知状态（R3、R4、R6）：每一项都通过 mock 的查询参数进入，
 * 界面证据因此能和具体参数一一对应，不再只靠合成断言。
 */
const FAILURE_STATES = [
  {
    view: "sync-unchecked",
    query: "remote=unchecked",
    state: "远程未核对：折叠的同步按钮显示「未核」，计数只是记录的对比",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.sync-pill'))", "同步按钮");
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.sync-pill [data-sync-remote=\"off\"]'))", "未核标记");
    },
  },
  {
    view: "sync-stale",
    query: "remote=stale",
    state: "远程已过期：折叠的同步按钮显示「过期」并带上次核对时间",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.sync-pill'))", "同步按钮");
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.sync-pill [data-sync-remote=\"stale\"]'))", "过期标记");
    },
  },
  {
    view: "commit-error",
    query: "commit=error",
    state: "本地提交失败：长原因展开换行读全，草稿与暂存保留",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.composer [data-commit-summary]'))", "提交区");
      await evaluate(cdp, sessionId, typeInto(".composer [data-commit-summary]", "修复同步标记与提交失败说明"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.composer-commit:not(:disabled)'))", "提交可用");
      await evaluate(cdp, sessionId, click(".composer-commit"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-commit-error]'))", "提交失败原因");
      await evaluate(cdp, sessionId, click(".composer-meta .composer-expand"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-commit-error].expanded'))", "展开的失败原因");
    },
  },
  {
    view: "commit-push-error",
    query: "commit=push",
    state: "本地提交成功、推送失败：两个阶段分开说明，长原因展开且只重试推送",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.composer [data-commit-summary]'))", "提交区");
      await evaluate(cdp, sessionId, typeInto(".composer [data-commit-summary]", "修复同步标记与提交失败说明"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.composer-push:not(:disabled)'))", "提交并推送可用");
      await evaluate(cdp, sessionId, click(".composer-push"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-push-error]'))", "推送失败原因");
      await evaluate(cdp, sessionId, click("[data-push-error] .composer-expand"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-push-error] [role=status].expanded'))", "展开的推送失败原因");
    },
  },
  {
    view: "doc-error",
    query: "doc=error",
    state: "文档读取失败：就地说明原因，仍给出重新读取与源码退路",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.view-switcher'))", "工作区");
      await evaluate(cdp, sessionId, click('[data-view="files"]'));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.files-view'))", "文件视图");
      await openReadme(cdp, sessionId, "Boolean(document.querySelector('.files-view .doc-state[role=\"alert\"]'))", "文档读取失败");
    },
  },
  {
    view: "doc-large",
    query: "doc=large",
    state: "文档超过排版预览上限：给出真实状态与查看源码的退路",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.view-switcher'))", "工作区");
      await evaluate(cdp, sessionId, click('[data-view="files"]'));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.files-view'))", "文件视图");
      await openReadme(
        cdp,
        sessionId,
        "(() => [...document.querySelectorAll('.files-view .doc-state')].some((node) => node.textContent.includes('排版预览上限')))()",
        "排版预览上限",
      );
    },
  },
  {
    view: "search-error",
    query: "search=error",
    state: "搜索局部失败：显示失败原因而不是「没有匹配」，原因旁就地给出「重试搜索 / 重新读取目录」",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.view-switcher'))", "工作区");
      await evaluate(cdp, sessionId, click('[data-view="files"]'));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.files-view'))", "文件视图");
      await openCommand(cdp, sessionId, "全仓库搜索", "#file-content-search");
      await evaluate(cdp, sessionId, typeInto("#file-content-search", "import"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.file-search-note.danger'))", "搜索失败原因");
      await waitFor(
        cdp,
        sessionId,
        "Boolean(document.querySelector('.file-search-note.danger [data-search-retry=\"content\"]'))",
        "搜索失败的就地重试入口",
      );
    },
  },
  {
    view: "filter-error",
    query: "filter=error",
    state: "树过滤补齐失败：说明补齐失败而不是「没有匹配」，并给「重试补齐」",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.view-switcher'))", "工作区");
      await evaluate(cdp, sessionId, click('[data-view="files"]'));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.files-view'))", "文件视图");
      await evaluate(cdp, sessionId, typeInto('.files-view [aria-label="过滤文件树"]', "part"));
      // 没有可显示的行时，失败说明与「重试补齐」在树体空态里（状态行不重复一遍）。
      await waitFor(
        cdp,
        sessionId,
        "Boolean(document.querySelector('.files-view .empty.compact[role=\"alert\"] [data-search-retry=\"tree\"]'))",
        "补齐失败的就地重试入口",
      );
    },
  },
  {
    view: "find-error",
    query: "search=error",
    state: "文件内查找失败：原因旁就地给出「重试查找 / 重新读取文件」",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.view-switcher'))", "工作区");
      await evaluate(cdp, sessionId, click('[data-view="files"]'));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.files-view'))", "文件视图");
      await openReadme(cdp, sessionId, "Boolean(document.querySelector('.files-view .markdown-preview .md-body'))", "README 打开");
      await evaluate(cdp, sessionId, click('.files-view [aria-label="在文件内搜索"]'));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.files-view [data-search-scope=\"file\"]'))", "文件内查找输入");
      await evaluate(cdp, sessionId, typeInto('.files-view [data-search-scope="file"]', "import"));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.file-note.danger [data-search-retry=\"file\"]'))", "文件内查找的失败原因与重试入口");
    },
  },
  {
    // 审查工作台：任务范围读取失败时整页状态就地说明原因并给出重新读取，不摆出旧结果；完成栏仍在原位。
    view: "review-error",
    query: "cliora=1&task=error",
    state: "审查工作台读取失败：整页状态说明原因、给出重新读取与错误码详情，完成栏不移位",
    run: async (cdp, sessionId) => {
      await waitFor(cdp, sessionId, `Boolean(document.querySelector('${REVIEW_ACTIVE} [data-review-state="read-failed"]'))`, "审查读取失败");
    },
  },
  {
    // 意见交接准备失败：完成栏标出失败分项与「重试送回」，意见与原任务都保留，Cliora 没有被唤起。
    view: "review-feedback-error",
    query: "cliora=1&feedback=fail",
    state: "意见交接失败：完成栏错误分项与重试送回，差异里的意见标记仍在",
    run: async (cdp, sessionId) => {
      await openReviewWorkbench(cdp, sessionId);
      await writeInlineComment(cdp, sessionId, "交接失败时这条意见不能丢。", true);
      await evaluate(cdp, sessionId, click('.review-completion [data-completion-action="feedback"]'));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.review-completion-item[data-status=\"handoff\"][data-tone=\"error\"]'))", "交接失败分项");
    },
  },
  {
    // 返回时原生读不到工作区状态：如实写「按未知处理」，不当成干净。
    view: "review-return-unknown",
    query: "cliora=1&return=unknown",
    state: "返回 Cliora 后工作区状态未知：完成栏分项写明按未知处理，返回结果待 Cliora 复核",
    run: async (cdp, sessionId) => {
      await openReviewWorkbench(cdp, sessionId);
      await evaluate(cdp, sessionId, click('.review-completion [data-completion-action="return"]'));
      await waitFor(cdp, sessionId, "Boolean(document.querySelector('.review-completion-item[data-status=\"return\"][data-tone=\"warn\"]'))", "已返回 Cliora");
    },
  },
  {
    // 多选只看最终结果：两端之间的净文件清单读取失败时不冒充「没有文件变化」，就地给出重新读取。
    view: "history-final-error",
    query: "history=compare-error",
    state: "历史多选：最终结果读取失败时说明原因并给出重新读取",
    run: async (cdp, sessionId) => {
      await openRepository(cdp, sessionId, "Boolean(document.querySelector('.view-switcher'))", "工作区");
      await evaluate(cdp, sessionId, click('[data-view="history"]'));
      await waitFor(cdp, sessionId, "document.querySelectorAll('.history-list [role=option]').length > 0", "提交列表");
      const pick = (index, shift) => `(() => {
        const rows = [...document.querySelectorAll(".history-list [role=option]")];
        const row = rows[${index}];
        if (!row) return false;
        row.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: ${shift} }));
        return true;
      })()`;
      await evaluate(cdp, sessionId, pick(0, false));
      await evaluate(cdp, sessionId, pick(3, true));
      await waitFor(cdp, sessionId, "document.body.textContent.includes('最终变更没有读取成功')", "失败说明");
    },
  },
];

/**
 * 失败态采集组合：默认与已提交证据一致（两主题 1280×840 + 深色 900×600）。
 * 用 --failure-targets 显式指定（逗号分隔的 `<theme>:<size>`），四种组合都采是：
 * --failure-targets dark:1280x840,light:1280x840,dark:900x600,light:900x600
 * 正常视图仍覆盖两主题 × 两尺寸；失败态在 README 里逐张对应需求，不混进同数据对照。
 */
const DEFAULT_FAILURE_TARGETS = ["dark:1280x840", "light:1280x840", "dark:900x600"];
const customFailureTargets = args.includes("--failure-targets");
const failureTargets = new Set(
  readArg("--failure-targets", DEFAULT_FAILURE_TARGETS.join(","))
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
);
/** 拼错的组合不能安静地少采：明确列出可选值，避免「跑完了但少了一组」被当成脚本行为。 */
const KNOWN_TARGETS = new Set(THEMES.flatMap((theme) => SIZES.map((size) => `${theme}:${size.label}`)));
for (const target of failureTargets) {
  if (target !== "none" && !KNOWN_TARGETS.has(target)) {
    console.warn(`忽略未知的失败态组合 ${target}；可选：${[...KNOWN_TARGETS].join(", ")}`);
  }
}

/** flatten 会话下每个 target 的事件都带 sessionId；只统计本次截图所属 target。 */
function targetEvents(cdp, sessionId) {
  return cdp.events.filter((event) => event.sessionId === sessionId);
}

function consoleErrors(cdp, sessionId) {
  return targetEvents(cdp, sessionId)
    .filter((event) => event.method === "Runtime.consoleAPICalled" && event.params.type === "error")
    .map((event) => event.params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(" "));
}

/** 未捕获的运行时异常。只收集 console.error 会把「没有打印错误」误当成「没有运行时错误」。 */
function runtimeExceptions(cdp, sessionId) {
  return targetEvents(cdp, sessionId)
    .filter((event) => event.method === "Runtime.exceptionThrown")
    .map((event) => {
      const details = event.params.exceptionDetails ?? {};
      const description = details.exception?.description ?? details.text ?? "未描述的异常";
      return String(description).split("\n")[0];
    });
}

/** 从同一组三个检出依次进入改动、历史、总览、快进预览，全程不执行写入。 */
async function captureWorkbench(cdp, sessionId, shot, focusCheck) {
  const tabs = ["C:/Users/dev/project/twiglane", "C:/Users/dev/work/design-system", "D:/code/backend/api-gateway"];
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `localStorage.setItem("twiglane.openTabs", JSON.stringify(${JSON.stringify(tabs)}))`,
  }, sessionId);
  await navigate(cdp, sessionId, base + "/?experimentalWorkbench=on&projects=1&conflict=none&batch=many");
  const ready = (condition, label) => waitFor(cdp, sessionId, condition, label);
  const pointer = (selector) => pointerClick(cdp, sessionId, selector);
  const active = '.workbench-view[data-active=true]';
  await ready("document.querySelectorAll('.repo-tab-main').length === 3", "恢复三个仓库标签");
  await pointer(".repo-tab-main");
  await ready(`!!document.querySelector('${active} [data-diff-row]') && !!document.querySelector('[data-commit-summary]')`, "改动差异及提交区");
  await evaluate(cdp, sessionId, typeInto("[data-commit-summary]", "feat: 优化工作台布局与文件导航"));
  await shot("workbench-changes", "workbench", "仓库工具栏、改动列表与提交区");
  await focusCheck("workbench");

  await pointer('[data-workbench-toolbar] [data-view="history"]');
  await ready(`!!document.querySelector('${active} .history-view[aria-busy=false] .history-row[role=option]')`, "历史列表就绪");
  await pointer(active + " .history-row");
  await ready(`!!document.querySelector('${active} .commit-files .file-row') && !!document.querySelector('${active} [data-diff-row]')`, "选中提交的文件和差异");
  await shot("workbench-history", "workbench", "分支图与提交详情");

  await pointer(".repo-tab-overview");
  await ready("!!document.querySelector('.entry[data-project]')", "可用项目");
  if (!await evaluate(cdp, sessionId, "!!document.querySelector('.entry[data-project][aria-current]')")) await pointer(".entry[data-project]");
  await ready("document.querySelectorAll('.overview .location').length === 60", "项目的 60 个仓库");
  for (const path of ["/work/beta/demo", "service-04"]) {
    const selector = `.overview .location input[aria-label*="${path}"]:enabled`;
    await ready(`!!document.querySelector(${JSON.stringify(selector)})`, "可勾选的仓库 " + path);
    await pointer(selector);
  }
  await ready("document.querySelectorAll('.overview .location input:checked').length === 2", "已选位置");
  await shot("workbench-overview", "workbench", "同名仓库与多选范围");
  await pointer(".overview .foot .btn-primary");
  const exclude = '.preview-row input[aria-label*="service-04"]';
  await ready(`!!document.querySelector(${JSON.stringify(exclude)})`, "快进预览");
  await pointer(exclude);
  await pointer(".preview-toggle");
  const search = ".preview-detail-body .field input";
  await ready(`!!document.querySelector('${search}')`, "预览明细搜索");
  await evaluate(cdp, sessionId, typeInto(search, "Legacy"));
  await ready("document.querySelector('.preview-detail-body')?.innerText.includes('LegacyHome.svelte') && document.querySelector('.overview .foot .btn-primary')?.innerText.includes('确认快进 1 项')", "已排除一项并找到重命名");
  await shot("workbench-batch", "workbench", "快进清单与跨页重命名查找");
  await pointer(".overview .foot .btn-secondary");
  await ready("!!document.querySelector('[data-overview-search]')", "取消预览后回到总览");
  await focusCheck("overview");
}

/** 经典布局与工作台的全部页面和弹窗。单页打不开时记入 skipped 并继续，最后由 runner 判失败。 */
async function capturePages(cdp, sessionId, theme, target, shot, manifest) {
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `try { localStorage.clear(); localStorage.setItem("preview-theme", ${JSON.stringify(theme)}); } catch (error) {}`,
  }, sessionId);
  const ready = (condition, label) => waitFor(cdp, sessionId, condition, label);
  const run = (expression) => evaluate(cdp, sessionId, expression);
  const context = {
    ready,
    evaluate: run,
    pointer: (selector) => pointerClick(cdp, sessionId, selector),
    rightClick: (selector) => pointerClick(cdp, sessionId, selector, "right"),
    command: (text, selector) => openCommand(cdp, sessionId, text, selector),
    comment: (body) => writeInlineComment(cdp, sessionId, body, true),
    menuItem: async (text) => {
      const found = await run(`(() => { const item = [...document.querySelectorAll('.context-item')].find((el) => el.textContent.includes(${JSON.stringify(text)})); item?.setAttribute('data-shot-item', ''); return !!item; })()`);
      if (!found) throw new Error("菜单里没有：" + text);
      await pointerClick(cdp, sessionId, "[data-shot-item]");
    },
  };
  for (const item of pageViews(context)) {
    if (viewFilter.length && !viewFilter.some((part) => item.view.includes(part))) continue;
    const query = [item.params, item.layout === "workbench" ? "experimentalWorkbench=on" : ""].filter(Boolean).join("&");
    try {
      cdp.events = [];
      await navigate(cdp, sessionId, base + "/?" + query);
      await item.run();
      // 指针停在按钮上会带出悬停样式和提示，截图前移到左上角。
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, sessionId);
      await waitFor(cdp, sessionId, SETTLED, "加载提示消失", 15_000);
      await shot(item.view, item.layout, item.state);
    } catch (error) {
      manifest.skipped.push({ view: item.view, group: item.layout, target, reason: error.message });
      console.log("跳过", target, item.view, error.message);
    }
  }
}

async function main() {
  // 身份只许成套给：只有一半的 workflow/task 说明调用方拼错了参数，不能拿它生成一份半新半空的 manifest。
  if (identity.source === "cli" && (!identity.workflow || !identity.task)) {
    throw new Error("--workflow 与 --task 必须同时提供（当前 " + JSON.stringify({ workflow: identity.workflow, task: identity.task }) + "）");
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "twiglane-ui-preview-"));
  const browser = spawn(
    chromePath(),
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--force-device-scale-factor=1",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  const browserClosed = new Promise((resolve) => browser.once("close", resolve));

  const manifest = {
    // 当前批次身份：来自调用方（--workflow/--task），这里不存默认值，也不沿用上一批证据的 ID。
    workflow: identity.workflow,
    task: identity.task,
    identity,
    capturedAt: new Date().toISOString(),
    environment: {
      browser: "",
      userAgent: "",
      devicePixelRatio: SCALE,
      platform: os.platform(),
      node: process.version,
    },
    // 证据性质：全部来自浏览器 + mock API（含 mock 深链与 mock 交接/返回），不是桌面应用或真实 Cliora 联动。
    nature: "mock",
    natureNote: "浏览器 Chrome headless + scripts/ui-preview mock API：不代表真实 Git、桌面 WebView、系统深链或 Cliora 实机联动。",
    page: {
      url: base,
      build: "scripts/ui-preview/vite.config.mjs（mock API）",
      data: workbench ? "多仓工作台、三个标签、60 个项目成员与 70 个变更文件" : projectsOnly ? "?projects=1/missing：60 个项目成员、长名称、同名路径、收藏、外机/缺源快照与项目外仓库" : "scripts/ui-preview/mock-api.ts + mock-files.ts + samples.ts（与 01 基线同一组数据）",
      worker: "预览页的 Markdown 解析在工作线程里进行；失败态由 ?remote= / ?commit= / ?doc= / ?search= 参数进入",
    },
    groups: pagesOnly ? {
      classic: "经典布局的页面、弹层与弹窗",
      workbench: "多仓工作台的总览、页面与主要弹窗",
    } : workbench ? { workbench: "改动、历史、总览和快进明细在两种主题和两种窗口下分别采集" } : {
      ...(projectsOnly || !full ? { projects: "桌面展示项目管理和项目外仓库，窄窗口展示候选选择和来源失效；每个状态采集一次" } : {}),
      baseline: "changes/history/files/settings/merge 在深浅 × 1280×840/900×600 四种组合都采；start/worktree/composer 按代表组合分摊",
      review: "review/review-comment/review-sources：顶级「审查」视图（mock 深链进入），深浅主题 × 1280×840 与 900×600 各一张",
      markdown: "files-markdown/files-markdown-toc：Markdown 排版预览与目录工具行，单独成组，不参与优化前后对照",
      failure:
        "关键失败/未知状态：sync-unchecked/sync-stale/commit-error/commit-push-error/doc-error/doc-large/" +
        "search-error/filter-error/find-error/review-error/review-feedback-error/review-return-unknown/history-final-error，逐张对应需求",
    },
    profile: pagesOnly ? "pages" : workbench ? "workbench" : full && !projectsOnly ? "full" : "curated",
    shots: [],
    // 键盘焦点可见性：每种主题 × 尺寸在工作区与审查工作台里真实按 Tab，逐个记录拿到焦点的控件是否画出了焦点指示。
    focusChecks: [],
    // 没有采集到的视图与原因：证据清单必须能解释「为什么少了一张」，不能安静跳过。
    skipped: [],
  };
  let cdp;
  try {
    const version = await waitForJson(port, "/json/version");
    const browserLabel = String(version.Browser ?? "").replace(/^Chrome\//, "").trim() || "未知版本";
    manifest.environment.browser = `Chrome ${browserLabel}（DevTools 协议驱动）`;
    manifest.environment.userAgent = version["User-Agent"] ?? "";
    cdp = await Cdp.connect(version.webSocketDebuggerUrl);

    let warmed = false;
    for (const theme of THEMES) {
      for (const size of SIZES) {
        const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        await cdp.send("Page.enable", {}, sessionId);
        await cdp.send("Runtime.enable", {}, sessionId);
        await cdp.send(
          "Emulation.setDeviceMetricsOverride",
          { width: size.width, height: size.height, deviceScaleFactor: SCALE, mobile: false },
          sessionId,
        );
        await cdp.send(
          "Page.addScriptToEvaluateOnNewDocument",
          { source: `try { localStorage.setItem("preview-theme", ${JSON.stringify(theme)}); } catch (error) {}` },
          sessionId,
        );
        const target = `${theme}:${size.label}`;
        if (targetFilter.length && !targetFilter.includes(target)) {
          await cdp.send("Target.closeTarget", { targetId });
          continue;
        }
        // 首次访问要等 Vite 转换全部模块，机器繁忙时会超过单页等待上限，先预热一次。
        if (!warmed) {
          await navigate(cdp, sessionId, base + "/");
          await waitFor(cdp, sessionId, "!!document.querySelector('.welcome')", "预览首次加载", 90_000);
          cdp.events = [];
          warmed = true;
        }
        const wants = (view) => full || representative[target].includes(view);
        const shouldCaptureFailure = (view) => full || customFailureTargets ? failureTargets.has(target) : wants(view);
        const skipped = manifest.skipped;
        const shot = async (view, group = "baseline", state = "normal") => {
          await waitFor(cdp, sessionId, `document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, "实际主题已应用");
          // Capture the settled state. The frame-by-frame scenario exercises real transitions separately.
          await evaluate(cdp, sessionId, `(async () => {
            await document.fonts.ready;
            for (const animation of document.getAnimations()) {
              if (animation.playState === 'running' && animation.playbackRate !== 0 &&
                  Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
            }
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          })()`);
          const paint = await evaluate(cdp, sessionId, `({ theme:document.documentElement.dataset.theme, surface:getComputedStyle(document.documentElement).getPropertyValue('--surface').trim(), modalOpacity:document.querySelector('.modal-card') ? getComputedStyle(document.querySelector('.modal-card')).opacity : null, backdropOpacity:document.querySelector('.modal-backdrop') ? getComputedStyle(document.querySelector('.modal-backdrop')).opacity : null })`);
          if (paint.theme !== theme || [paint.modalOpacity, paint.backdropOpacity].some((opacity) => opacity !== null && opacity !== "1")) {
            throw new Error(`${view}: paint not ready ${JSON.stringify(paint)}`);
          }
          const overflow = await evaluate(cdp, sessionId, "Math.max(0, document.documentElement.scrollWidth - innerWidth)");
          if ((projectsOnly || !full) && !pagesOnly && overflow > 1) throw new Error(`${view}: horizontal overflow ${overflow}px`);
          const clipped = await evaluate(cdp, sessionId, CLIPPED_ACTIONS);
          const layoutIssues = await evaluate(cdp, sessionId, LAYOUT_PROBE);
          if (!projectsOnly && !pagesOnly && !full && clipped.length > 0) throw new Error(`${view}: 关键操作被裁切 ${JSON.stringify(clipped)}`);
          const image = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
          const buffer = Buffer.from(image.data, "base64");
          const file = `${theme}-${size.label}-${view}.png`;
          fs.writeFileSync(path.join(outDir, file), buffer);
          manifest.shots.push({
            file: path.relative(path.dirname(manifestPath), path.join(outDir, file)).split(path.sep).join("/"),
            theme,
            size: size.label,
            view,
            // group 逐张写进 manifest：尾部的 counts() 与文档的「对照 / Markdown / 失败态」都按它统计，
            // 只写 state 文字时分组无法逐条校验。
            group,
            state,
            ...(projectsOnly ? { paint } : {}),
            horizontalOverflow: overflow,
            clippedActions: clipped,
            layoutIssues,
            bytes: buffer.length,
            sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
          });
          const errors = [...consoleErrors(cdp, sessionId), ...runtimeExceptions(cdp, sessionId)];
          if ((projectsOnly || workbench || pagesOnly) && errors.length) throw new Error(`${view}: ${JSON.stringify(errors)}`);
          console.log("captured", file, `group=${group}`, errors.length > 0 ? `控制台错误 ${errors.length} 条` : "");
        };

        /** 从页面起点真实按 Tab（CDP Input），逐个记录拿到焦点的控件是否画出焦点指示。 */
        const focusCheck = async (surface, steps = 30) => {
          await evaluate(cdp, sessionId, "document.activeElement?.blur(); true");
          const trail = [];
          for (let step = 0; step < steps; step += 1) {
            for (const type of ["rawKeyDown", "keyUp"]) {
              await cdp.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }, sessionId);
            }
            await pause(60);
            trail.push(await evaluate(cdp, sessionId, `(() => { const el = document.activeElement; if (!el || el === document.body) return { label: '', visible: false }; return { label: (el.getAttribute('aria-label') || el.textContent || el.tagName || '').trim().replace(/\\s+/g, ' ').slice(0, 32) || el.tagName, visible: (${FOCUS_PROBE})(el) }; })()`));
          }
          const focused = trail.filter((item) => item.label);
          const hidden = [...new Set(focused.filter((item) => !item.visible).map((item) => item.label))];
          manifest.focusChecks.push({ theme, size: size.label, surface, tabs: steps, focused: focused.length, hidden });
          await evaluate(cdp, sessionId, "document.activeElement?.blur(); true");
          // 把输入方式切回指针：否则后面的截图里，应用自动聚焦的列表/弹窗按钮会沿用键盘模式画出焦点环。
          // 点在状态栏中间的空白处，不触发任何操作。
          const blank = await evaluate(cdp, sessionId, "(() => { const bar = document.querySelector('.statusbar, footer[aria-label]'); const r = bar ? bar.getBoundingClientRect() : { left: 0, width: innerWidth, top: innerHeight - 10, height: 8 }; const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2); const hit = document.elementFromPoint(x, y); return hit && !hit.closest('button, a, input, [role=button], [tabindex]') ? { x, y } : null; })()");
          if (blank) {
            for (const type of ["mousePressed", "mouseReleased"]) {
              await cdp.send("Input.dispatchMouseEvent", { type, x: blank.x, y: blank.y, button: "left", clickCount: 1 }, sessionId);
            }
          }
          console.log("focus", `${theme}-${size.label}`, surface, `${focused.length} 个焦点`, hidden.length ? `不可见：${hidden.join(" / ")}` : "全部可见");
        };

        const captureProjects = async () => {
          const selectProjectMenu = async (index = 1) => {
            await waitFor(cdp, sessionId, 'Boolean(document.querySelector(\'[aria-label="业务项目"]\'))', "项目菜单入口");
            await evaluate(cdp, sessionId, click('[aria-label="业务项目"]'));
            await waitFor(cdp, sessionId, `document.querySelectorAll('.popover[aria-label="业务项目"] [role="option"]').length > ${index}`, "项目名单");
            await evaluate(cdp, sessionId, click(`.popover[aria-label="业务项目"] [role="option"][data-index="${index}"]`));
            await waitFor(cdp, sessionId, '!document.querySelector(\'.popover[aria-label="业务项目"]\')', "项目已选中");
          };
          const openManageProjects = async () => {
            await evaluate(cdp, sessionId, click('[aria-label="业务项目"]'));
            await waitFor(cdp, sessionId, 'Boolean(document.querySelector(\'.popover[aria-label="业务项目"] .select-menu-action\'))', "管理项目动作");
            await evaluate(cdp, sessionId, click('.popover[aria-label="业务项目"] .select-menu-action'));
            await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-workspace-manager]'))", "项目管理");
          };
          const narrow = size.width === 900;
          const missing = narrow && theme === "dark";
          if (!narrow && theme === "dark") {
            await navigate(cdp, sessionId, base + "/?projects=1");
            await waitFor(
              cdp,
              sessionId,
              'Boolean(document.querySelector(\'.welcome-recent button[title="C:/Users/dev/work/design-system"]\'))',
              "项目外仓库入口",
            );
            await evaluate(cdp, sessionId, click('.welcome-recent button[title="C:/Users/dev/work/design-system"]'));
            await waitFor(cdp, sessionId, "Boolean(document.querySelector('.file-list'))", "项目外仓库打开");
            await selectProjectMenu(1);
            await waitFor(
              cdp,
              sessionId,
              "document.querySelector('.project-chip-tag')?.textContent.includes('项目外')",
              "标题栏项目外标记",
            );
            await evaluate(cdp, sessionId, click('[aria-label^="当前仓库"]'));
            await waitFor(
              cdp,
              sessionId,
              "Boolean(document.querySelector('.popover [data-project-scope=\"outside\"]'))",
              "仓库弹层里的范围说明",
            );
            await shot("project-outside", "projects", "当前仓库不属于所选项目：标题栏「项目外」标签与仓库弹层顶部的范围说明、改看全部仓库入口");
          } else {
            await navigate(cdp, sessionId, base + (missing ? "/?projects=missing" : "/?projects=1"));
            await selectProjectMenu(1);
            await openManageProjects();
            if (missing) {
              await shot("project-source-missing", "projects", "来源失效仍显示快照与修复入口");
            } else if (narrow) {
              await evaluate(cdp, sessionId, "[...document.querySelectorAll('[data-workspace-manager] button')].find((button) => button.textContent === '从目录发现').click()");
              await waitFor(cdp, sessionId, "document.querySelector('.candidate-panel [role=status]')?.innerText.includes('匹配 120 / 120') && document.querySelector('.candidate-panel')?.innerText.includes('纳入 120 个位置') && !!document.querySelector('.candidate-panel nav[aria-label=候选仓库分页]') && !!document.querySelector('.candidate-results input:checked')", "120 个发现候选已分页并全部选中");
              await evaluate(cdp, sessionId, typeInto('[aria-label="搜索候选仓库"]', "service-108"));
              await waitFor(cdp, sessionId, "document.querySelectorAll('.candidate-results input').length === 1", "候选搜索结果");
              await evaluate(cdp, sessionId, click('.candidate-results input'));
              await waitFor(cdp, sessionId, "document.querySelector('.candidate-panel [role=status]')?.innerText.includes('匹配 1 / 120') && document.querySelector('.candidate-panel')?.innerText.includes('保存时还会纳入筛选外的 119 个位置') && document.querySelector('.candidate-panel')?.innerText.includes('纳入 119 个位置') && !document.querySelector('.candidate-results input:checked')", "只取消匹配项并保留其他页的 119 项");
              await evaluate(cdp, sessionId, "document.querySelector('[aria-label=搜索候选仓库]').closest('section').scrollIntoView({ block: 'center' })");
              await shot("project-candidates", "projects", "120 个发现候选名称/完整路径搜索，取消匹配项后仍保留筛选外的 119 项选择");
            } else {
              await shot("project-manager", "projects", "60 仓名单、批量纳入与目录修复入口");
            }
          }
        };
        if (projectsOnly || workbench || pagesOnly) {
          if (pagesOnly) await capturePages(cdp, sessionId, theme, target, shot, manifest);
          else if (workbench) await captureWorkbench(cdp, sessionId, shot, focusCheck);
          else await captureProjects();
          await cdp.send("Target.closeTarget", { targetId });
          continue;
        }

        // A requested normal view only opens the surfaces needed for its own capture.
        const openWorkspace = full || ["changes", "history", "files", "merge", "settings", "files-markdown-toc"].some(wants);
        if (openWorkspace || wants("start")) {
          await navigate(cdp, sessionId, base + "/");
          await waitFor(cdp, sessionId, "Boolean(document.querySelector('.welcome-recent button'))", "起始页");
          if (wants("start")) await shot("start", "baseline", "起始页");
          if (openWorkspace) {
            await evaluate(cdp, sessionId, click(".welcome-recent button"));
            await waitFor(cdp, sessionId, "Boolean(document.querySelector('.view-switcher'))", "工作区");
          }
        }

        if (wants("changes")) {
          await waitFor(cdp, sessionId, "Boolean(document.querySelector('.file-list .file-row'))", "改动文件列表");
          await shot("changes", "baseline", "改动视图");
          await focusCheck("workspace");
        }
        if (wants("history")) {
          await pointerClick(cdp, sessionId, '[data-view="history"]');
          await waitFor(cdp, sessionId, "Boolean(document.querySelector('.history-view[aria-busy=false] .history-row[role=option]'))", "提交历史");
          await pointerClick(cdp, sessionId, '.workbench-view[data-active="true"] .history-view .history-row');
          await waitFor(cdp, sessionId, "Boolean(document.querySelector('.commit-files .file-row'))", "提交文件列表");
          await waitFor(cdp, sessionId, "!document.querySelector('.workbench-view[data-active=\"true\"]')?.innerText.includes('正在读取差异')", "选中文件的差异读完");
          await shot("history", "baseline", "历史列表与选中提交的文件");
        }

        if (["review", "review-comment", "worktree", "composer"].some(wants)) {
          // cliora 深链（mock）进入顶级「审查」视图：来源卡、文件队列、任务净差异与完成栏。
          await navigate(cdp, sessionId, base + "/?cliora=1");
          await openReviewWorkbench(cdp, sessionId);
          if (wants("review")) {
            await shot("review", "review", "审查工作台：单行头部（来源、文件数与行数、已看进度、意见、详情）、文件目录、只读连续差异与单行完成栏");
            await focusCheck("review");
          }
          if (wants("review-comment")) {
            await writeInlineComment(cdp, sessionId, "旧入口删掉后补一条迁移说明，并附上回滚步骤。", false);
            await shot("review-comment", "review", "原位意见编辑展开态：锚点行下方的引用、正文、保存/取消与草稿未保存提示");
            // 不保存草稿：放弃后继续采后面的视图，避免草稿确认框挡住切换。
            await evaluate(cdp, sessionId, typeIntoArea(".diff-inline-comment .inline-comment-editor textarea", ""));
            await evaluate(cdp, sessionId, `(() => { const cancel = [...document.querySelectorAll('.diff-inline-comment .inline-comment-editor button')].find((button) => button.textContent.trim() === '取消'); cancel?.click(); return true; })()`);
            await waitFor(cdp, sessionId, "!document.querySelector('.diff-inline-comment .inline-comment-editor')", "收起意见编辑器");
          }
          if (wants("worktree")) {
            await evaluate(cdp, sessionId, click('[aria-label^="当前仓库"]'));
            await waitFor(cdp, sessionId, "Boolean(document.querySelector('.rs-option[data-worktree-path]'))", "工作区总览");
            await shot("worktree", "baseline", "按主仓库分组的工作区总览");
            await evaluate(cdp, sessionId, pressEscape);
            await waitFor(cdp, sessionId, "!document.querySelector('[role=dialog]')", "关闭工作区总览");
          }
          if (wants("composer")) {
            await evaluate(cdp, sessionId, click('[data-view="changes"]'));
            await waitFor(cdp, sessionId, "Boolean(document.querySelector('.composer [data-commit-summary]'))", "提交区");
            await evaluate(cdp, sessionId, typeInto(".composer [data-commit-summary]", "审阅任务范围并提交"));
            await evaluate(cdp, sessionId, click(".composer [data-body-toggle]"));
            await waitFor(cdp, sessionId, "Boolean(document.querySelector('.composer [data-commit-body]'))", "提交正文框");
            await evaluate(cdp, sessionId, typeIntoArea(".composer [data-commit-body]", "- 起点 main~2\n- 净差异只读，提交只按真实暂存范围"));
            await waitFor(cdp, sessionId, "Boolean(document.querySelector('[data-view-scope=changes] .file-row'))", "待提交文件");
            await shot("composer", "baseline", "真实暂存范围与提交草稿");
          }
        }

        if (wants("review-sources")) {
          await navigate(cdp, sessionId, base + "/?cliora=multi");
          await waitFor(cdp, sessionId, `(document.querySelector('${REVIEW_ACTIVE} .review-source-card')?.innerText || '').includes('共 2 个')`, "两个审查来源");
          await openReviewWorkbench(cdp, sessionId);
          await evaluate(cdp, sessionId, click(".review-source-trigger"));
          await waitFor(cdp, sessionId, "Boolean(document.querySelector('.review-source-menu[role=dialog]'))", "来源菜单");
          await shot("review-sources", "review", "多来源菜单：当前/最新发起/较早发起标签、阅读进度与关闭入口");
          // 来源菜单是 role=dialog：收起后再采后面的弹窗，免得「关闭弹窗」的等待把它算进去。
          await evaluate(cdp, sessionId, pressEscape);
          await waitFor(cdp, sessionId, "!document.querySelector('.review-source-menu')", "收起来源菜单");
        }
        if (wants("merge")) {
          // 默认数据已经有未合并文件。先进入无冲突的仓库才能实际预检新的分支合并。
          await navigate(cdp, sessionId, base + "/?conflict=none");
          await openRepository(cdp, sessionId, "!!document.querySelector('.file-list .file-row') && !document.querySelector('[data-merge-banner]')", "无冲突的工作区");
          await openCommand(cdp, sessionId, "分支合并", "#merge-modal-title");
          await waitFor(cdp, sessionId, "Boolean(document.querySelector('.merge-check[aria-busy=false] .merge-verdict:not(.idle)'))", "合并检查完成");
          await shot("merge", "baseline", "合并弹窗");
          await evaluate(cdp, sessionId, pressEscape);
          await waitFor(cdp, sessionId, "!document.querySelector('[role=dialog]')", "关闭合并弹窗");
        }
        if (wants("settings")) {
          // 按需加载期间等待层也会占用对话框，只有设置本身挂载后才可截图。
          await openCommand(cdp, sessionId, "设置", "#settings-modal-title");
          await shot("settings", "baseline", "设置弹窗");
          await evaluate(cdp, sessionId, pressEscape);
          await waitFor(cdp, sessionId, "!document.querySelector('[role=dialog]')", "关闭设置弹窗");
        }
        if (wants("files") || wants("files-markdown-toc")) {
          await pointerClick(cdp, sessionId, '[data-view="files"]');
          await waitFor(cdp, sessionId, "Boolean(document.querySelector('.files-view'))", "文件视图");
          await openReadme(cdp, sessionId, "Boolean(document.querySelector('.files-view .markdown-preview .md-body [data-markdown-anchor]'))", "Markdown 正文");
          if (wants("files")) await shot("files", "baseline", "文件视图：目录树与打开的 README（默认排版预览）");
        }
        if (wants("files-markdown-toc")) {
          if (full) await shot("files-markdown", "markdown", "Markdown 默认排版预览");
          try {
            const more = '.files-view button[aria-label="更多文件操作"]';
            const item = '.context-menu [aria-label="文档目录"]';
            await waitFor(cdp, sessionId, `Boolean(document.querySelector(${JSON.stringify(more)}))`, "文件更多菜单");
            await evaluate(cdp, sessionId, click(more));
            await waitFor(cdp, sessionId, `Boolean(document.querySelector(${JSON.stringify(item)}))`, "文档目录入口");
            await evaluate(cdp, sessionId, click(item));
            await waitFor(cdp, sessionId, "Boolean(document.querySelector('.files-view .md-outline button'))", "文档目录");
            await shot("files-markdown-toc", "markdown", "Markdown 正文与展开的标题目录");
          } catch (error) {
            if (!full) throw error;
            skipped.push({ view: "files-markdown-toc", group: "markdown", reason: error.message });
            console.log("跳过 files-markdown-toc：", error.message);
          }
        }

        for (const failure of FAILURE_STATES) {
          if (!shouldCaptureFailure(failure.view)) continue;
          await navigate(cdp, sessionId, `${base}/?${failure.query}`);
          await failure.run(cdp, sessionId);
          await shot(failure.view, "failure", failure.state);
        }
        if (!full) await captureProjects();

        await cdp.send("Target.closeTarget", { targetId });
      }
    }
  } finally {
    cdp?.close();
    const killTimer = setTimeout(() => browser.kill("SIGKILL"), 2000);
    browser.kill();
    await browserClosed;
    clearTimeout(killTimer);
    // 浏览器退出后再清理 profile。
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (error) {
      console.warn("临时 profile 未清理:", error.message);
    }
  }

  const counts = (group) => manifest.shots.filter((item) => item.group === group).length;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  const figures = manifest.shots.map(({ file, view, theme, size }) => {
    const href = file.split("/").map(encodeURIComponent).join("/");
    const label = `${view} · ${theme} · ${size}`;
    return `<figure><a href="${href}"><img loading="lazy" src="${href}" alt="${label}"></a><figcaption>${label}</figcaption></figure>`;
  });
  fs.writeFileSync(path.join(path.dirname(manifestPath), "index.html"),
    `<!doctype html><meta charset="utf-8"><title>Twiglane UI 捕获</title><style>body{font:14px system-ui;margin:2rem;background:#16181c;color:#eee}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:1rem}figure{margin:0}img{display:block;width:100%;height:auto}</style><h1>Twiglane UI 捕获</h1><p>${manifest.shots.length} 张 · 浏览器 + mock 数据（不代表真实 Git、桌面应用或 Cliora 实机联动）</p><main>${figures.join("")}</main>`);

  console.log(
    `完成：${manifest.shots.length} 张截图（${Object.keys(manifest.groups).filter(counts).map((key) => key + " " + counts(key)).join(" / ")}），` +
      `输出目录 ${outDir}，manifest ${manifestPath}`,
  );
}

main().catch((error) => {
  console.error("基线截图失败:", error.message);
  process.exit(1);
});
