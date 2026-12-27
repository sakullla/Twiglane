// 预览的异常 / 大规模参数自检：确认 mock 预览仍能进入异常与大数据场景，
// 而不是只有“正常起始页”能看。用法：node scripts/ui-preview/check-scenarios.mjs [--base ...]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { workbenchScenarios } from "./workbench-scenarios.mjs";

const args = process.argv.slice(2);
const baseIndex = args.indexOf("--base");
const base = baseIndex >= 0 && args[baseIndex + 1] ? args[baseIndex + 1] : "http://127.0.0.1:1430";
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
];

/**
 * 进入文件视图并打开 README.md 的公共前缀（Markdown 阅读场景共用）。
 * 普通打开 Markdown 默认进排版预览，所以这里等的是 .document-reader。
 * 但「README 已打开」有两种形态：排版预览（.document-reader）与源码（[data-file-line]）——
 * 预览/源码往返之后只剩源码形态，只认 .document-reader 会把已打开当成没打开（ready 永远不成立）。
 */
const OPEN_README_VIEW =
  "(function () { " +
  'if (!window.__filesOpened) { const recent = document.querySelector(".welcome-recent button"); if (recent) { window.__filesOpened = true; recent.click(); return false; } } ' +
  'if (!document.querySelector(\'.workbench-view[data-active="true"] .files-view\')) { const sw = document.querySelector(\'.workbench-view[data-active="true"] [data-view="files"]\'); if (sw) { sw.click(); return false; } return false; } ' +
  'if (window.__readmeOpened) return true; ' +
  'if (document.querySelector(".files-view .document-reader") || document.querySelectorAll(".files-view [data-file-line]").length > 0) { window.__readmeOpened = true; return true; } ' +
  'if (!window.__readmeClicked) { const row = [...document.querySelectorAll(".file-tree-row")].find((item) => item.textContent.includes("README.md")); if (row) { window.__readmeClicked = true; row.click(); } return false; } ' +
  "return false; })()";
/** 前缀 + 「排版预览已经解析出正文」：只看预览形态的场景用它（解析在工作线程里，元素出现不等于正文已经上屏）。 */
const OPEN_README =
  "(" +
  OPEN_README_VIEW +
  " && Boolean(document.querySelector('.files-view .markdown-preview .md-body [data-markdown-anchor]')))";

/**
 * 轻量编辑场景的公共前缀：打开 README.md，切到「编辑」，等编辑器拿到完整快照后写入一份草稿并点保存。
 * 草稿用原生 setter + input 事件写入（与浏览器输入同一条事件链），保存只改 mock 内存，不代表真实写入。
 */
const EDIT_README_AND_SAVE =
  "(function () { " +
  'if (!window.__filesOpened) { const recent = document.querySelector(".welcome-recent button"); if (recent) { window.__filesOpened = true; recent.click(); return false; } } ' +
  'if (!document.querySelector(\'.workbench-view[data-active="true"] .files-view\')) { const sw = document.querySelector(\'.workbench-view[data-active="true"] [data-view="files"]\'); if (sw) { sw.click(); return false; } return false; } ' +
  'if (!window.__readmeClicked) { const row = [...document.querySelectorAll(".file-tree-row")].find((item) => item.textContent.includes("README.md")); if (row) { window.__readmeClicked = true; row.click(); } return false; } ' +
  'if (!window.__editClicked) { const edit = document.querySelector(\'.files-view [aria-label="编辑这个工作区文件"]\'); if (!edit) return false; window.__editClicked = true; edit.click(); return false; } ' +
  'if (document.querySelector(".files-view [data-edit-readonly]")) return true; ' +
  'const box = document.querySelector(".files-view .text-editor-input"); if (!box || !box.value) return false; ' +
  'if (!window.__drafted) { const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; setter.call(box, "# 预览编辑草稿\\n\\n" + box.value); box.dispatchEvent(new Event("input", { bubbles: true })); window.__drafted = true; return false; } ' +
  'if (!window.__saved) { const save = document.querySelector(\'.files-view [aria-label="保存修改到工作区"]\'); if (!save || save.disabled) return false; window.__saved = true; save.click(); return false; } ' +
  'const status = document.querySelector(".files-view [data-edit-status]")?.textContent || ""; ' +
  'return status.includes("已保存") || Boolean(document.querySelector(".files-view [data-edit-conflict], .files-view [data-edit-error]")); ' +
  "})()";

/**
 * 文件操作场景共用步骤：它们只核对浏览器 mock 内存里的界面接线与失败分支，
 * 不代表真实磁盘写入、真实系统回收站或 Windows 行为。
 */
async function openFilesView(d) {
  await d.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页出现");
  await d.click(".welcome-recent button");
  await d.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
  await d.until("Boolean(document.querySelector('.workbench-view[data-active=\"true\"] [data-view=\"files\"]'))", "文件视图切换出现");
  await d.click('.workbench-view[data-active="true"] [data-view="files"]');
  await d.until("document.querySelectorAll('.file-tree-row').length > 0", "根目录树出现");
}

async function clickRow(d, text) {
  const index = await d.evaluate(
    `[...document.querySelectorAll('.file-tree-row')].findIndex((row) => row.textContent.includes(${JSON.stringify(text)}))`,
  );
  if (index < 0) throw new Error("找不到文件树行：" + text);
  await d.clickNth(".file-tree-row", index);
}

async function rightClickRow(d, text) {
  const index = await d.evaluate(
    `[...document.querySelectorAll('.file-tree-row')].findIndex((row) => row.textContent.includes(${JSON.stringify(text)}))`,
  );
  if (index < 0) throw new Error("找不到文件树行：" + text);
  await d.rightClick(".file-tree-row", index);
  await d.until("Boolean(document.querySelector('[role=\"menu\"]'))", "目录树右键菜单出现");
}

async function clickMenuItem(d, label, depth = 0) {
  const selector = `[role="menu"][data-depth="${depth}"] .context-item`;
  const index = await d.evaluate(
    `[...document.querySelectorAll(${JSON.stringify(selector)})].findIndex((item) => (item.getAttribute('aria-label') || item.textContent || '').includes(${JSON.stringify(label)}))`,
  );
  if (index < 0) throw new Error("菜单里没有：" + label);
  await d.clickNth(selector, index);
  await d.until("!document.querySelector('[role=\"menu\"]')", "菜单关闭");
}

/** 目录树空白处右键 → 新建文件…（仓库根目录）→ 填名字 → 提交；失败分支由页面的 ?entry= 决定。 */
async function createFileFlow(d, name) {
  await d.rightClickBlank(".files-view .file-tree", ".file-tree-row");
  await d.until("Boolean(document.querySelector('[role=\"menu\"]'))", "目录树空白处右键菜单出现");
  await clickMenuItem(d, "新建文件…");
  await d.until("Boolean(document.querySelector('[data-entry-form=\"createFile\"]'))", "新建文件表单出现");
  await d.typeInto("#entry-name", name);
  // 仓库仍在读取时提交按钮是禁用的：等它可用再点，避免把「点不动」误判成失败。
  await d.until("(() => { const button = document.querySelector('[data-entry-submit]'); return Boolean(button) && !button.disabled; })()", "提交按钮可用");
  await d.click("[data-entry-submit]");
}

/** 右键 README.md → 删除… → 在确认框里真的点一次危险按钮。 */
async function deleteReadmeFlow(d) {
  await rightClickRow(d, "README.md");
  await clickMenuItem(d, "删除…");
  await d.until("Boolean(document.querySelector('[data-modal-impact=\"entry-delete\"]'))", "删除确认框出现");
  await d.until("(() => { const button = document.querySelector('.modal-foot .btn-danger'); return Boolean(button) && !button.disabled; })()", "确认按钮可用");
  // 点一次后等确认框给出结果：失败会留下原因，成功则关闭确认框。
  await d.clickUntil(
    ".modal-foot .btn-danger",
    "Boolean(document.querySelector('.confirm-body .callout.error')) || !document.querySelector('[data-modal-impact=\"entry-delete\"]')",
    "点击删除确认",
  );
}

async function selectBusinessProject(d, index = 1) {
  await d.until('Boolean(document.querySelector(\'[aria-label="业务项目"]\'))', "项目菜单入口出现");
  await d.click('[aria-label="业务项目"]');
  await d.until(
    `document.querySelectorAll('.popover[aria-label="业务项目"] [role="option"]').length > ${index} && Boolean(document.querySelector('.popover[aria-label="业务项目"] .select-menu-action'))`,
    "项目名单",
  );
  await d.click(`.popover[aria-label="业务项目"] [role="option"][data-index="${index}"]`);
  await d.until('!document.querySelector(\'.popover[aria-label="业务项目"]\')', "项目选择完成");
}

async function openProjectManagerMenu(d) {
  await d.until('Boolean(document.querySelector(\'[aria-label="业务项目"]\'))', "项目菜单入口出现");
  await d.click('[aria-label="业务项目"]');
  await d.until('Boolean(document.querySelector(\'.popover[aria-label="业务项目"] .select-menu-action\'))', "管理项目动作出现");
  await d.click('.popover[aria-label="业务项目"] .select-menu-action');
  await d.until("Boolean(document.querySelector('[data-workspace-manager]'))", "项目管理");
}

/**
 * 按帧记录共用弹层的矩形（R1）：点开之前就开始采样，动画期间与异步内容到达之后的每一帧都算。
 * 贴住触发按钮的那条边（向下展开时的上边、向上展开时的下边）必须从第一帧起就不动，
 * 否则就是「先摆一个位置、动画结束后再跳回来」。
 */
async function startPopoverFrames(d, anchorSelector) {
  await d.evaluate(`(() => {
    const anchor = document.querySelector(${JSON.stringify(anchorSelector)});
    if (!anchor) return false;
    window.__frames = [];
    window.__sampling = true;
    const start = performance.now();
    const tick = () => {
      const pop = document.querySelector('.popover[role="dialog"]');
      if (pop) {
        const box = pop.getBoundingClientRect();
        const base = anchor.getBoundingClientRect();
        window.__frames.push({
          side: pop.dataset.side || '',
          top: Math.round(box.top * 100) / 100,
          bottom: Math.round(box.bottom * 100) / 100,
          left: Math.round(box.left * 100) / 100,
          height: Math.round(box.height * 100) / 100,
          gap: Math.round((box.top - base.bottom) * 100) / 100,
        });
      }
      if (window.__sampling && performance.now() - start < 3000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return true;
  })()`);
}

/** 停止采样并汇总：同一条边的最大跳变（edgeSpan）与间隙跳变（gapSpan），以及高度是否随后增长过。 */
async function collectPopoverFrames(d, key) {
  await d.evaluate("window.__sampling = false");
  await d.evaluate(`(() => {
    const frames = window.__frames || [];
    const sides = [...new Set(frames.map((frame) => frame.side))];
    const down = sides.length === 1 && sides[0] === 'down';
    const span = (values) => (values.length === 0 ? 0 : Math.round((Math.max(...values) - Math.min(...values)) * 100) / 100);
    const gaps = frames.filter((frame) => frame.side === 'down').map((frame) => frame.gap);
    window[${JSON.stringify(key)}] = {
      frames: frames.length,
      sides,
      edgeSpan: span(frames.map((frame) => (down ? frame.top : frame.bottom))),
      gapSpan: span(gaps),
      gap: gaps.length > 0 ? gaps[0] : null,
      first: frames[0] ?? null,
      last: frames[frames.length - 1] ?? null,
      heightGrew: frames.length > 1 && frames[frames.length - 1].height > frames[0].height + 0.5,
    };
    return window[${JSON.stringify(key)}];
  })()`);
}

/* ---------- 审查工作台（cliora 审查）场景的公共步骤 ----------
 * 全部跑在浏览器 + mock 上：?cliora=1/nobase/multi 由 mock-deep-link 模拟系统深链，
 * 回执、交接与返回只写进 window.__clioraPreviewEvidence，不代表原生协议、真实 Git 或 Cliora。
 * 操作一律走 CDP 真实键鼠（driver.click / press / typeText），不调用 element.click()。 */
const REVIEW_ACTIVE = ".workbench-view[data-active=\"true\"][data-view-scope=\"review\"]";
const NO_PAGE_OVERFLOW = "document.documentElement.scrollWidth <= innerWidth + 1";
/** 储藏入口是否真的画在屏幕上（非活动视图仍在 DOM 里，只是 visibility: hidden）。 */
const STASH_VISIBLE = "[...document.querySelectorAll('.workbench-view[data-active=\"true\"] [data-pane-stash]')].some((el) => getComputedStyle(el).visibility === 'visible' && el.getBoundingClientRect().width > 0)";
/**
 * 页面里判断「焦点可见」：元素命中 :focus-visible，且实际画出了指示——自身的描边或阴影、
 * 伪元素上的焦点条（分隔条），或输入框外壳在 :focus-within 时的描边/阴影（搜索框）。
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

async function openReview(d, label = "审查工作台出现任务净差异") {
  await d.until(
    `Boolean(document.querySelector(${JSON.stringify(REVIEW_ACTIVE + " .review-workbench [data-diff-row]")})) && Boolean(document.querySelector('.review-completion'))`,
    label,
  );
}

/** 打开完成栏的「详情」浮层：常驻一行只说最关键的一句，其余分项在这里。 */
async function openCompletionDetails(d) {
  await d.click(REVIEW_ACTIVE + " .review-completion .review-completion-more");
  await d.until("Boolean(document.querySelector('#review-completion-details'))", "完成详情已展开");
}

/** 审查目录里已勾选「已看」的行数。 */
const VIEWED_COUNT = `document.querySelectorAll('${REVIEW_ACTIVE} .review-outline-row .viewed-box:checked').length`;

/** 按文字找第 n 个匹配元素并真实点击。 */
async function clickText(d, selector, text) {
  const index = await d.evaluate(
    `[...document.querySelectorAll(${JSON.stringify(selector)})].findIndex((item) => (item.getAttribute('aria-label') || '').includes(${JSON.stringify(text)}) || (item.textContent || '').includes(${JSON.stringify(text)}))`,
  );
  if (index < 0) throw new Error("找不到「" + text + "」：" + selector);
  await d.clickNth(selector, index);
}

/** 在当前文件第 index 个可评论行上原位写一条意见并保存。 */
async function addInlineComment(d, body, index = 2) {
  await d.clickNth(REVIEW_ACTIVE + " .line-comment", index);
  await d.until(`Boolean(document.querySelector(${JSON.stringify(REVIEW_ACTIVE + " .diff-inline-comment .inline-comment-editor textarea")}))`, "原位意见编辑器展开");
  await d.until("document.activeElement?.matches('.inline-comment-editor textarea')", "编辑器拿到焦点");
  await d.typeText(body);
  await d.click(REVIEW_ACTIVE + " .diff-inline-comment .inline-comment-editor button[type=submit]");
  await d.until(`(document.querySelector('.review-comment-feedback')?.textContent || '').includes('已添加意见')`, "意见已添加的就地反馈");
}

/** 按帧记录主要布局盒子：完成栏上沿、主区左沿与宽度、差异/状态区上沿。 */
async function startLayoutFrames(d) {
  await d.evaluate(`(() => {
    window.__layout = [];
    window.__layoutOn = true;
    const tick = () => {
      const bar = document.querySelector('${REVIEW_ACTIVE} .review-completion');
      const main = document.querySelector('${REVIEW_ACTIVE} .review-main');
      const stage = document.querySelector('${REVIEW_ACTIVE} .review-stage');
      if (bar && main && stage) {
        const b = bar.getBoundingClientRect(), m = main.getBoundingClientRect(), s = stage.getBoundingClientRect();
        window.__layout.push({ bar: b.top, barH: b.height, left: m.left, width: m.width, stage: s.top, state: document.querySelector('${REVIEW_ACTIVE} [data-review-state]')?.dataset.reviewState || (document.querySelector('${REVIEW_ACTIVE} [data-diff-row]') ? 'diff' : 'blank') });
      }
      if (window.__layoutOn) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return true;
  })()`);
}

async function collectLayoutFrames(d, key) {
  await d.evaluate("window.__layoutOn = false");
  await d.evaluate(`(() => {
    const frames = window.__layout || [];
    const span = (values) => values.length ? Math.round((Math.max(...values) - Math.min(...values)) * 100) / 100 : 0;
    window[${JSON.stringify(key)}] = {
      frames: frames.length,
      states: [...new Set(frames.map((frame) => frame.state))],
      barSpan: span(frames.map((frame) => frame.bar)),
      leftSpan: span(frames.map((frame) => frame.left)),
      widthSpan: span(frames.map((frame) => frame.width)),
      stageSpan: span(frames.map((frame) => frame.stage)),
    };
    return window[${JSON.stringify(key)}];
  })()`);
}

/**
 * 审查工作台场景（R1–R9 的浏览器 mock 证据）：有效进入、无起点、空任务、读取失败、纯键盘连续审阅、
 * 原位意见增改删、意见失效、交接成功/失败、返回结果（committed+dirty、unknown）、多来源切换、含意见关闭保护。
 * 每个场景都核对没有页面级横向溢出；读取/失败态核对完成栏与主区不跳动；键盘场景核对焦点可见。
 */
const REVIEW_SCENARIOS = [
  {
    name: "审查：有效进入显示单行头部、目录与完成栏，读取过程中主要布局不跳",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await d.until(`Boolean(document.querySelector(${JSON.stringify(REVIEW_ACTIVE + " .review-completion")}))`, "审查视图与完成栏出现");
      await startLayoutFrames(d);
      await openReview(d);
      await d.pause(400);
      await collectLayoutFrames(d, "__enterLayout");
    },
    check: `(() => {
      const card = document.querySelector('${REVIEW_ACTIVE} .review-source-card')?.innerText || '';
      const head = document.querySelector('${REVIEW_ACTIVE} .review-head');
      const layout = window.__enterLayout;
      const receipts = window.__clioraPreviewEvidence?.receipts || [];
      return card.includes('twiglane') && Boolean(head) && head.getBoundingClientRect().height <= 48
        && document.querySelector('${REVIEW_ACTIVE} .review-progress')?.getAttribute('aria-label') === '已看 0 个，共 8 个任务文件'
        && Boolean(document.querySelector('${REVIEW_ACTIVE} .review-details-btn'))
        && !document.querySelector('.cliora-badge') && !document.querySelector('.review-queue .file-list')
        && Boolean(document.querySelector('${REVIEW_ACTIVE} .review-completion [data-completion-action="return"]'))
        && document.querySelectorAll('${REVIEW_ACTIVE} .review-outline-row').length === 8
        && receipts.length === 1 && receipts[0].includes('event=accepted')
        && layout && layout.frames >= 2 && layout.barSpan <= 1 && layout.leftSpan <= 1 && layout.widthSpan <= 1 && layout.stageSpan <= 4
        && !layout.states.includes('no-baseline')
        && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "({ card: (document.querySelector('.review-source-card')?.innerText || '').replace(/\\s+/g, ' '), progress: document.querySelector('.review-progress')?.getAttribute('aria-label'), head: Math.round(document.querySelector('.review-head')?.getBoundingClientRect().height || 0), details: Boolean(document.querySelector('.review-details-btn')), rows: document.querySelectorAll('.review-outline-row').length, receipts: (window.__clioraPreviewEvidence?.receipts || []).length, layout: window.__enterLayout })",
  },
  {
    name: "审查：无起点不补 HEAD，给出普通历史与返回入口",
    url: "/?cliora=nobase",
    viewport: { width: 900, height: 600 },
    steps: async (d) => {
      await d.until(`Boolean(document.querySelector('${REVIEW_ACTIVE} [data-review-state="no-baseline"]'))`, "无起点整页状态");
    },
    check: `(() => {
      const panel = document.querySelector('${REVIEW_ACTIVE} [data-review-state="no-baseline"]');
      const actions = [...panel.querySelectorAll('[data-review-state-action]')].map((button) => button.dataset.reviewStateAction);
      return panel.innerText.includes('不会用 HEAD') && actions.includes('history') && actions.includes('return')
        && !document.querySelector('${REVIEW_ACTIVE} [data-diff-row]') && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "(document.querySelector('[data-review-state=\"no-baseline\"]')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 120)",
  },
  {
    name: "审查：空任务说明没有净改动，完成栏仍可返回",
    url: "/?cliora=1&task=empty",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await d.until(`Boolean(document.querySelector('${REVIEW_ACTIVE} [data-review-state="empty"]'))`, "空任务整页状态");
    },
    check: `(() => {
      const panel = document.querySelector('${REVIEW_ACTIVE} [data-review-state="empty"]');
      const ret = document.querySelector('${REVIEW_ACTIVE} .review-completion [data-completion-action="return"]');
      return panel.innerText.includes('没有净改动') && Boolean(ret) && !ret.disabled
        && !document.querySelector('${REVIEW_ACTIVE} .review-outline') && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "(document.querySelector('[data-review-state=\"empty\"]')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 120)",
  },
  {
    name: "审查：读取失败就地说明，重新读取时完成栏与主区不跳",
    url: "/?cliora=1&task=error",
    viewport: { width: 900, height: 600 },
    steps: async (d) => {
      await d.until(`Boolean(document.querySelector('${REVIEW_ACTIVE} [data-review-state="read-failed"]'))`, "读取失败整页状态");
      await startLayoutFrames(d);
      await d.click(`${REVIEW_ACTIVE} [data-review-state-action="reload"]`);
      await d.pause(900);
      await d.until(`Boolean(document.querySelector('${REVIEW_ACTIVE} [data-review-state="read-failed"]'))`, "重新读取后仍如实失败");
      await collectLayoutFrames(d, "__failLayout");
    },
    check: `(() => {
      const panel = document.querySelector('${REVIEW_ACTIVE} [data-review-state="read-failed"]');
      const layout = window.__failLayout;
      return panel.getAttribute('role') === 'alert' && panel.innerText.includes('读取任务范围失败') && panel.innerText.includes('不是当前分支的祖先')
        && Boolean(panel.querySelector('details')) && layout.frames >= 10 && layout.barSpan <= 1 && layout.stageSpan <= 1 && layout.widthSpan <= 1
        && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "({ text: (document.querySelector('[data-review-state=\"read-failed\"]')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 80), layout: window.__failLayout })",
  },
  {
    name: "审查：纯键盘连续阅读（焦点可见、Alt+M 勾已看并跳到下一个未看、Alt+Shift+←/→、空格切换已看）",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      // 从页面起点按 Tab 走一遍：每个拿到焦点的控件都必须画出可见焦点。
      await d.evaluate("document.activeElement?.blur(); window.__focusTrail = []; true");
      for (let step = 0; step < 40; step += 1) {
        await d.press("Tab");
        await d.evaluate(`(() => { const el = document.activeElement; window.__focusTrail.push({ label: (el?.getAttribute('aria-label') || el?.textContent || el?.tagName || '').trim().slice(0, 24), visible: (${FOCUS_PROBE})(el) }); return true; })()`);
      }
      // Tab 走进第二个文件的差异时，当前文件跟着焦点换过去；回到顶部，让目录从第一个文件开始。
      const selectedFirst = `(document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.textContent || '').includes('task-review')`;
      await d.evaluate(`(() => { const host = document.querySelector('${REVIEW_ACTIVE} .multi-stack-scroll'); host.scrollTop = 0; host.dispatchEvent(new Event('scroll')); return true; })()`);
      await d.until(selectedFirst, "回到第一个文件");
      // 键盘进入目录：搜索框 ↓ 把焦点交给列表并前进一行。
      await d.until("Boolean(document.getElementById('task-file-search'))", "任务文件搜索框");
      await d.evaluate("document.getElementById('task-file-search').focus(); true");
      await d.press("ArrowDown");
      await d.until("document.activeElement?.closest('.review-outline-list') !== null", "焦点进入目录");
      await d.evaluate(`window.__listFocus = (${FOCUS_PROBE})(document.activeElement); true`);
      const selectedIs = (name) => `(document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.textContent || '').includes(${JSON.stringify(name)})`;
      // 目录按目录 → 文件名排序：docs/guide/task-review.md、src/App.svelte、src/assets/screenshot.png …
      await d.until(selectedIs("App.svelte"), "↓ 选中下一个文件");
      // Alt+M：勾上已看，这个文件折叠，跳到它之后的下一个未看文件。
      await d.press("m", ["Alt"]);
      await d.until(`${VIEWED_COUNT} === 1`, "Alt+M 勾上已看");
      await d.until(selectedIs("screenshot.png"), "勾上后跳到下一个未看文件");
      await d.until(`document.querySelector('${REVIEW_ACTIVE} .multi-file[data-path="src/App.svelte"]')?.classList.contains('expanded') === false`, "已看的文件折叠");
      // Alt+Shift+←：只在未看文件之间往回走（跳过已看的 App.svelte）。
      await d.press("ArrowLeft", ["Alt", "Shift"]);
      await d.until(selectedIs("task-review"), "Alt+Shift+← 回到未看文件");
      await d.press("m", ["Alt"]);
      await d.until(`${VIEWED_COUNT} === 2`, "Alt+M 勾上第二个文件");
      await d.until(selectedIs("screenshot.png"), "再次跳到下一个未看文件");
      // 目录里空格切换当前文件的已看：只改本地阅读记录。
      await d.evaluate("document.querySelector('.review-outline-list').focus(); true");
      await d.press(" ");
      await d.until(`${VIEWED_COUNT} === 3`, "空格勾上已看");
    },
    check: `(() => {
      const trail = window.__focusTrail || [];
      const focused = trail.filter((item) => item.label);
      const progress = document.querySelector('${REVIEW_ACTIVE} .review-progress')?.getAttribute('aria-label') || '';
      return focused.length >= 30 && focused.every((item) => item.visible) && window.__listFocus === true
        && progress === '已看 3 个，共 8 个任务文件' && document.querySelectorAll('${REVIEW_ACTIVE} .review-outline-row').length === 8
        && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "({ hidden: (window.__focusTrail || []).filter((item) => !item.visible).map((item) => item.label), progress: document.querySelector('.review-progress')?.getAttribute('aria-label') })",
  },
  {
    name: "审查：原位新增、编辑与删除意见",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      await addInlineComment(d, "旧入口删掉后补一条迁移说明。");
      await d.until("document.querySelector('.review-completion [data-completion-action=\"feedback\"]')?.textContent.includes('送回 1 条意见')", "完成栏出现送回动作");
      // 点已有意见的标记：打开线程，编辑并保存。
      await d.click(`${REVIEW_ACTIVE} .line-comment.commented`);
      await d.until(`Boolean(document.querySelector('${REVIEW_ACTIVE} .inline-comment-thread'))`, "意见线程展开");
      await clickText(d, `${REVIEW_ACTIVE} .inline-comment-thread .inline-comment-item button`, "编辑");
      await d.until(`document.activeElement?.matches('.inline-comment-thread textarea')`, "编辑框拿到焦点");
      await d.typeText("（并附上回滚步骤）");
      await d.press("Enter", [process.platform === "darwin" ? "Meta" : "Ctrl"]);
      await d.until("(document.querySelector('.review-comment-feedback')?.textContent || '').includes('已保存')", "修改已保存");
      await d.until(`(document.querySelector('${REVIEW_ACTIVE} .inline-comment-thread .inline-comment-body')?.textContent || '').includes('回滚步骤')`, "线程显示修改后的正文");
      await d.evaluate("window.__edited = document.querySelector('.inline-comment-thread .inline-comment-body')?.textContent; true");
      await clickText(d, `${REVIEW_ACTIVE} .inline-comment-thread .inline-comment-item button`, "删除");
      await d.until("(document.querySelector('.review-comment-feedback')?.textContent || '').includes('已删除')", "删除反馈");
      await openCompletionDetails(d);
    },
    check: `(() => window.__edited.includes('迁移说明') && window.__edited.includes('回滚步骤')
      && !document.querySelector('${REVIEW_ACTIVE} .line-comment.commented')
      && !document.querySelector('.review-completion [data-completion-action="feedback"]')
      && (document.querySelector('#review-completion-details [data-detail-status="comments"]')?.textContent || '').includes('没有待送回的意见')
      && ${NO_PAGE_OVERFLOW})()`,
    detail: "({ edited: window.__edited, feedback: document.querySelector('.review-comment-feedback')?.textContent })",
  },
  {
    name: "审查：工作区变化后意见整体失效，不再送回",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      await addInlineComment(d, "这条意见会随工作区变化失效。");
      // 审查只读：到改动视图暂存一个文件，真实索引变化让任务按新代次重读，旧意见不映射到新行号。
      await d.click('.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="changes"]');
      await d.until("Boolean(document.querySelector('.workbench-view[data-active=\"true\"] .file-list .file-row'))", "改动视图");
      await clickText(d, '.workbench-view[data-active="true"] .file-list .file-row', "App.svelte");
      await d.until("(document.querySelector('.workbench-view[data-active=\"true\"] .file-list .file-row[aria-selected=true]')?.textContent || '').includes('App.svelte')", "选中 App.svelte");
      await d.press(" ");
      await d.pause(500);
      await d.click('.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="review"]');
      await d.until("(document.querySelector('.review-completion')?.innerText || '').includes('已失效')", "完成栏标出失效意见");
      await d.click(`${REVIEW_ACTIVE} .review-comments-toggle`);
      await d.until("Boolean(document.querySelector('.review-comment-stale'))", "抽屉里出现已失效分区");
    },
    check: `(() => {
      const stale = document.querySelector('.review-comment-stale')?.innerText || '';
      const bar = document.querySelector('.review-completion');
      return stale.includes('会随工作区变化失效') && bar.dataset.tone === 'warn'
        && bar.innerText.includes('1 条意见已失效，不会送回') && !document.querySelector('.review-comments-toggle .count') && !bar.querySelector('[data-completion-action="feedback"]')
        && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "(document.querySelector('.review-comment-stale')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 120)",
  },
  {
    name: "审查：送回意见只显示已准备、等待 Cliora 确认",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      await addInlineComment(d, "请把旧入口的调用方一起改掉。");
      await d.click('.review-completion [data-completion-action="feedback"]');
      await d.until("Boolean(document.querySelector('.review-completion-item[data-status=\"handoff\"][data-tone=\"success\"]'))", "交接已准备");
    },
    check: `(() => {
      const item = document.querySelector('.review-completion-item[data-status="handoff"]')?.textContent || '';
      const sent = window.__clioraPreviewEvidence.feedback;
      const again = document.querySelector('.review-completion [data-completion-action="feedback"]')?.textContent || '';
      return item.includes('已准备 1 条意见') && item.includes('等待确认') && !/已发送|已执行|已修复/.test(document.querySelector('.review-completion').innerText)
        && sent.length === 1 && sent[0].count === 1 && !sent[0].url.includes(encodeURIComponent('调用方')) && again.includes('再次送回')
        && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "({ item: document.querySelector('.review-completion-item[data-status=\"handoff\"]')?.textContent, url: window.__clioraPreviewEvidence.feedback[0]?.url })",
  },
  {
    name: "审查：意见交接失败保留意见并给出重试",
    url: "/?cliora=1&feedback=fail",
    viewport: { width: 900, height: 600 },
    steps: async (d) => {
      await openReview(d);
      await addInlineComment(d, "交接失败时这条意见不能丢。");
      await d.click('.review-completion [data-completion-action="feedback"]');
      await d.until("Boolean(document.querySelector('.review-completion-item[data-status=\"handoff\"][data-tone=\"error\"]'))", "交接失败分项");
    },
    check: `(() => {
      const bar = document.querySelector('.review-completion');
      const retry = bar.querySelector('[data-completion-action="feedback"]');
      return bar.dataset.tone === 'error' && bar.innerText.includes('Cliora 没有被唤起') && !/没有准备好[，。]/.test(bar.innerText) && !document.querySelector('.toast') && !document.querySelector('.review-notice-slot [data-notice="stale"]') && Boolean(retry) && retry.textContent.includes('重试送回 1 条意见') && !retry.disabled
        && Boolean(document.querySelector('${REVIEW_ACTIVE} .line-comment.commented')) && window.__clioraPreviewEvidence.feedback.length === 0
        && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "(document.querySelector('.review-completion')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 140)",
  },
  {
    name: "审查：提交后返回 Cliora，分项显示已提交与工作区仍有改动",
    url: "/?cliora=1&conflict=none",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      // 审查里没有「回到提交区」：提交在改动视图里做。
      await d.click('.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="changes"]');
      await d.until("Boolean(document.querySelector('.workbench-view[data-active=\"true\"] .composer [data-commit-summary]'))", "提交区");
      await d.typeInto('.workbench-view[data-active="true"] .composer [data-commit-summary]', "审阅任务范围并提交");
      await d.click('.workbench-view[data-active="true"] .composer-commit');
      await d.until("(document.querySelector('.workbench-view[data-active=\"true\"] .composer [data-commit-summary]')?.value || '') === ''", "提交完成后草稿清空");
      await d.click('.workbench-view[data-active="true"] [data-view="review"]');
      await openReview(d, "回到审查视图");
      await d.click('.review-completion [data-completion-action="return"]');
      await d.until("Boolean(document.querySelector('.review-completion-item[data-status=\"return\"][data-tone=\"success\"]'))", "已返回 Cliora");
      await openCompletionDetails(d);
    },
    check: `(() => {
      const bar = document.querySelector('.review-completion-status').innerText;
      const details = document.querySelector('#review-completion-details')?.innerText || '';
      const sent = window.__clioraPreviewEvidence.returns.at(-1)?.url || '';
      return bar.includes('结果待 Cliora 复核') && details.includes('已提交 abcdef1（待复核）') && /工作区还有 \\d+ 个未提交的改动/.test(details)
        && document.querySelector('#review-completion-details [data-detail-status="worktree"]')?.dataset.tone === 'warn'
        && sent.includes('outcome=committed') && sent.includes('worktreeState=dirty') && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "({ bar: (document.querySelector('.review-completion')?.innerText || '').replace(/\\s+/g, ' '), details: (document.querySelector('#review-completion-details')?.innerText || '').replace(/\\s+/g, ' '), url: window.__clioraPreviewEvidence.returns.at(-1)?.url })",
  },
  {
    name: "审查：返回时工作区状态未知如实说明，不当成干净",
    url: "/?cliora=1&return=unknown",
    viewport: { width: 900, height: 600 },
    steps: async (d) => {
      await openReview(d);
      await d.click('.review-completion [data-completion-action="return"]');
      await d.until("Boolean(document.querySelector('.review-completion-item[data-status=\"return\"][data-tone=\"warn\"]'))", "已返回，但工作区未知");
      await openCompletionDetails(d);
    },
    // 返回时读不到工作区状态：完成栏直接写明原因与下一步，不是单纯的成功；详情里另有实时工作区（mock 中为有改动）。
    check: `(() => {
      const item = document.querySelector('#review-completion-details [data-detail-status="worktree"]');
      const details = document.querySelector('#review-completion-details')?.textContent || '';
      const status = document.querySelector('.review-completion-status').innerText;
      return status.includes('没有读到工作区状态') && status.includes('在 Cliora 复核') && !document.querySelector('.toast') && document.querySelector('.review-completion').dataset.tone === 'warn'
        && details.includes('上次返回时没有读到工作区状态') && !details.includes('上次返回时工作区没有未提交的改动')
        && /工作区还有 \\d+ 个未提交的改动/.test(item.textContent) && item.dataset.tone === 'warn'
        && !details.includes('工作区没有未提交的改动') && details.includes('本次没有提交或合入')
        && (window.__clioraPreviewEvidence.returns.at(-1)?.url || '').includes('worktreeState=unknown') && ${NO_PAGE_OVERFLOW};
    })()`,
    detail: "(document.querySelector('.review-completion')?.innerText || '').replace(/\\s+/g, ' ')",
  },
  {
    name: "审查：多来源菜单切换来源并保留各自阅读进度",
    url: "/?cliora=multi",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await d.until(`(document.querySelector('${REVIEW_ACTIVE} .review-source-card')?.innerText || '').includes('共 2 个')`, "两个来源都已接受");
      await openReview(d);
      await d.press("m", ["Alt"]);
      await d.until("(document.querySelector('.review-progress-text')?.textContent || '').includes('1/8')", "当前来源勾上一个文件");
      await d.click(`${REVIEW_ACTIVE} .review-source-trigger`);
      await d.until("Boolean(document.querySelector('.review-source-menu[role=dialog]'))", "来源菜单");
      await d.until("document.activeElement?.matches('.review-source-switch')", "菜单打开后焦点在第一个来源");
      await clickText(d, ".review-source-menu .review-source-switch", "review");
      await d.until("(document.querySelector('.review-source-card')?.innerText || '').includes('较早发起') && (document.querySelector('[aria-label^=\"当前仓库\"]')?.getAttribute('aria-label') || '').includes('review')", "切到较早的来源与它的工作树");
      await openReview(d, "较早来源的任务净差异");
      await d.click(`${REVIEW_ACTIVE} .review-source-trigger`);
      await d.until("Boolean(document.querySelector('.review-source-menu[role=dialog]'))", "再次打开来源菜单");
      await d.press("Escape");
      await d.until("!document.querySelector('.review-source-menu') && document.activeElement?.matches('.review-source-trigger')", "Esc 收起菜单并把焦点还给来源卡");
      await d.click(`${REVIEW_ACTIVE} .review-source-trigger`);
      await clickText(d, ".review-source-menu .review-source-switch", "twiglane");
      await d.until("(document.querySelector('.review-source-card')?.innerText || '').includes('最新发起')", "切回最新来源");
      await openReview(d, "最新来源的任务净差异");
    },
    check: `(() => (document.querySelector('.review-progress-text')?.textContent || '').includes('1/8')
      && ${VIEWED_COUNT} === 1 && ${NO_PAGE_OVERFLOW})()`,
    detail: "(document.querySelector('.review-source-card')?.innerText || '').replace(/\\s+/g, ' ')",
  },
  {
    name: "审查：关闭含未送回意见的来源先确认，取消后意见仍在",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      await addInlineComment(d, "关闭来源前必须确认这条意见。");
      // 只有一个来源时没有切换菜单：关闭入口在头部「详情」里。
      await d.click(`${REVIEW_ACTIVE} .review-details-btn`);
      await d.until("Boolean(document.querySelector('#review-head-details'))", "头部详情");
      await clickText(d, "#review-head-details button", "关闭此审查来源");
      await d.until("Boolean(document.getElementById('review-close-title'))", "关闭确认框");
      await d.evaluate("window.__closeDialog = document.querySelector('.modal-card')?.innerText || ''; true");
      await d.press("Escape");
      await d.until("!document.getElementById('review-close-title')", "Esc 取消关闭");
      await d.evaluate("window.__keptAfterCancel = Boolean(document.querySelector('.line-comment.commented')) && (document.querySelector('.review-source-card')?.innerText || '').includes('twiglane'); true");
      await d.click(`${REVIEW_ACTIVE} .review-details-btn`);
      await d.until("Boolean(document.querySelector('#review-head-details'))", "再次打开头部详情");
      await clickText(d, "#review-head-details button", "关闭此审查来源");
      await d.until("Boolean(document.getElementById('review-close-title'))", "再次出现关闭确认框");
      await clickText(d, ".modal-card .modal-foot button", "仍然关闭");
      await d.until(`Boolean(document.querySelector('${REVIEW_ACTIVE} [data-review-state="no-source"]')) || !document.querySelector('${REVIEW_ACTIVE}')`, "来源关闭后不自动切到别的来源");
    },
    check: `(() => window.__closeDialog.includes('1 条未送回的意见') && window.__closeDialog.includes('复制意见') && window.__keptAfterCancel === true
      && !document.querySelector('.review-source-trigger') && ${NO_PAGE_OVERFLOW})()`,
    detail: "({ dialog: (window.__closeDialog || '').replace(/\\s+/g, ' ').slice(0, 120), kept: window.__keptAfterCancel })",
  },
  {
    name: "审查：单来源头部只显示来源文字；点目录定位文件，滚动差异时目录高亮跟随",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      await d.evaluate(`window.__singleHead = { trigger: Boolean(document.querySelector('${REVIEW_ACTIVE} .review-source-trigger')), card: (document.querySelector('${REVIEW_ACTIVE} .review-source-card')?.innerText || '').replace(/\\s+/g, ' ') }; true`);
      // 点目录里的第 5 个文件：差异滚到它的块首，目录高亮它。
      const target = await d.evaluate(`document.querySelectorAll('${REVIEW_ACTIVE} .review-outline-row')[4]?.dataset.path || ''`);
      if (!target) throw new Error("目录不足 5 行");
      await d.clickNth(`${REVIEW_ACTIVE} .review-outline-row`, 4);
      const blockTop = `(() => { const s = document.querySelector('${REVIEW_ACTIVE} .multi-stack-scroll'); const b = s && [...s.querySelectorAll('.multi-file')].find((el) => el.dataset.path === ${JSON.stringify(target)}); return s && b ? Math.round(b.getBoundingClientRect().top - s.getBoundingClientRect().top) : null; })()`;
      await d.until(`document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.dataset.path === ${JSON.stringify(target)} && Math.abs(${blockTop} ?? 999) <= 48`, "点目录后差异滚到这个文件的块首");
      await d.evaluate(`window.__outlineJump = { target: ${JSON.stringify(target)}, top: ${blockTop} }; true`);
      // 真实滚轮向下：目录高亮跟到滚到顶部的那个文件。
      const topmost = `(() => { const s = document.querySelector('${REVIEW_ACTIVE} .multi-stack-scroll'); if (!s) return ''; const top = s.getBoundingClientRect().top + 8; const b = [...s.querySelectorAll('.multi-file')].find((el) => { const r = el.getBoundingClientRect(); return r.top <= top && r.bottom > top; }); return b?.dataset.path || ''; })()`;
      for (let step = 0; step < 12; step += 1) {
        const moved = await d.evaluate(`(() => { const now = document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.dataset.path; return Boolean(now) && now !== ${JSON.stringify(target)} && now === ${topmost}; })()`);
        if (moved) break;
        await d.wheel(`${REVIEW_ACTIVE} .multi-stack-scroll`, 700);
      }
      await d.until(`(() => { const now = document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.dataset.path; return Boolean(now) && now !== ${JSON.stringify(target)} && now === ${topmost}; })()`, "滚动后目录高亮跟到顶部文件");
      await d.evaluate(`window.__outlineFollow = { selected: document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.dataset.path, topmost: ${topmost} }; true`);
    },
    check: `(() => window.__singleHead.trigger === false && window.__singleHead.card.includes('twiglane')
      && window.__outlineJump && Math.abs(window.__outlineJump.top) <= 48
      && window.__outlineFollow && window.__outlineFollow.selected === window.__outlineFollow.topmost && window.__outlineFollow.selected !== window.__outlineJump.target
      && ${NO_PAGE_OVERFLOW})()`,
    detail: "({ head: window.__singleHead, jump: window.__outlineJump, follow: window.__outlineFollow })",
  },
  {
    name: "审查：逐个勾已看折叠并跳到下一个未看，最后说明已全部看完且不回到开头，取消后重新展开",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      const paths = await d.evaluate(`[...document.querySelectorAll('${REVIEW_ACTIVE} .review-outline-row')].map((row) => row.dataset.path)`);
      await d.clickNth(`${REVIEW_ACTIVE} .review-outline-row`, 0);
      await d.until(`document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.dataset.path === ${JSON.stringify(paths[0])}`, "选中第一个文件");
      for (let index = 0; index < paths.length; index += 1) {
        await d.click(`${REVIEW_ACTIVE} .review-outline-row[aria-selected=true] .viewed-box`);
        await d.until(`${VIEWED_COUNT} === ${index + 1}`, `勾上第 ${index + 1} 个已看`);
        if (index + 1 < paths.length) {
          await d.until(`document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.dataset.path === ${JSON.stringify(paths[index + 1])}`, `跳到下一个未看：${paths[index + 1]}`);
          await d.until(`document.querySelector('${REVIEW_ACTIVE} .multi-file[data-path=${JSON.stringify(paths[index])}]')?.classList.contains('expanded') !== true`, "已看的文件折叠");
        }
      }
      await d.until(`document.querySelector('${REVIEW_ACTIVE} .review-notice-slot [data-notice="viewed"]')?.textContent.includes('已全部看完')`, "末尾说明已全部看完");
      await d.evaluate(`window.__allViewed = { notices: [...document.querySelectorAll('${REVIEW_ACTIVE} .review-notice-slot .review-notice')].map((n) => n.dataset.notice), text: document.querySelector('${REVIEW_ACTIVE} .review-notice-slot .review-notice')?.textContent.trim(), selected: document.querySelector('${REVIEW_ACTIVE} .review-outline-row[aria-selected=true]')?.dataset.path, last: ${JSON.stringify(paths.at(-1))}, progress: document.querySelector('${REVIEW_ACTIVE} .review-progress')?.getAttribute('aria-label') }; true`);
      // 取消最后一个的已看：这个文件重新展开，末尾说明消失。
      await d.click(`${REVIEW_ACTIVE} .review-outline-row[aria-selected=true] .viewed-box`);
      await d.until(`${VIEWED_COUNT} === ${paths.length - 1}`, "取消已看");
      await d.until(`document.querySelector('${REVIEW_ACTIVE} .multi-file[data-path=${JSON.stringify(paths.at(-1))}]')?.classList.contains('expanded') === true`, "取消后重新展开");
    },
    check: `(() => { const all = window.__allViewed; return Boolean(all) && all.notices.length === 1 && all.notices[0] === 'viewed' && all.text.includes('已全部看完（仅表示阅读进度）')
      && all.selected === all.last && all.progress === '已看 8 个，共 8 个任务文件'
      && !document.querySelector('${REVIEW_ACTIVE} .review-notice-slot [data-notice="viewed"]') && ${NO_PAGE_OVERFLOW}; })()`,
    detail: "window.__allViewed",
  },
  {
    name: "审查：提示槽位与完成栏各只显示最重要的一条（反馈 → 草稿优先）",
    url: "/?cliora=1",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await openReview(d);
      const snap = (key) => d.evaluate(`window[${JSON.stringify(key)}] = { notices: [...document.querySelectorAll('${REVIEW_ACTIVE} .review-notice-slot .review-notice')].map((n) => n.dataset.notice), status: [...document.querySelectorAll('${REVIEW_ACTIVE} .review-completion-status .review-completion-item')].map((n) => n.dataset.status + ':' + n.textContent.trim()) }; true`);
      await addInlineComment(d, "提示槽位里先出现的是这条反馈。");
      await d.until(`(document.querySelector('${REVIEW_ACTIVE} .review-completion-status [data-status]')?.dataset.status) === 'comments'`, "完成栏显示意见数");
      await snap("__slot1");
      // 在另一行开一份草稿并写内容：完成栏改说草稿未保存。
      const free = await d.evaluate(`[...document.querySelectorAll('${REVIEW_ACTIVE} .line-comment')].findIndex((el, i) => i > 4 && !el.classList.contains('commented'))`);
      if (free < 0) throw new Error("找不到空闲的可评论行");
      await d.clickNth(`${REVIEW_ACTIVE} .line-comment`, free);
      await d.until("document.activeElement?.matches('.inline-comment-editor textarea')", "草稿编辑器拿到焦点");
      await d.typeText("还没保存的草稿");
      await d.until(`(document.querySelector('${REVIEW_ACTIVE} .review-completion-status [data-status]')?.dataset.status) === 'drafts'`, "完成栏改为草稿未保存");
      await snap("__slot2");
      // 打开已有意见的线程：草稿被盖住，提示槽位只给「草稿未保存」这一条。
      await d.click(`${REVIEW_ACTIVE} .line-comment.commented`);
      await d.until(`Boolean(document.querySelector('${REVIEW_ACTIVE} .review-notice-slot [data-notice="draft-away"]'))`, "草稿不在眼前的提示");
      await snap("__slot3");
    },
    check: `(() => { const a = window.__slot1, b = window.__slot2, c = window.__slot3; return Boolean(a && b && c)
      && a.notices.length === 1 && a.notices[0] === 'feedback' && a.status.length === 1 && a.status[0].startsWith('comments:')
      && b.status.length === 1 && b.status[0].startsWith('drafts:') && b.notices.length <= 1
      && c.notices.length === 1 && c.notices[0] === 'draft-away' && c.status.length === 1 && c.status[0].startsWith('drafts:')
      && ${NO_PAGE_OVERFLOW}; })()`,
    detail: "({ s1: window.__slot1, s2: window.__slot2, s3: window.__slot3 })",
  },
];

const SCENARIOS = [
  ...workbenchScenarios(clickText),
  ...[[900, 600, "light"], [1280, 840, "dark"]].flatMap(([width, height, theme]) => {
    const viewport = { width, height };
    const open = async (d) => {
      await d.until("!!document.querySelector('.welcome-recent button')", "最近仓库", 220);
      await d.click(".welcome-recent button");
      await d.until("!!document.querySelector('.file-list')", "仓库已打开");
    };
    const check = "document.documentElement.scrollWidth <= innerWidth + 1 && [...document.querySelectorAll('[role=dialog]')].some(el => el.contains(document.activeElement) && el.scrollWidth <= el.clientWidth + 1)";
    const detail = "({ overflow: document.documentElement.scrollWidth-innerWidth, focus: document.activeElement?.outerHTML.slice(0,80), dialog:document.querySelector('[role=dialog]')?.innerText.slice(0,65) })";
    return [
      {
        name: "日常 Git " + width + " 后退与同步菜单", viewport, url: "/?theme=" + theme + "&titlebarNavigation=on",
        steps: async (d) => {
          await open(d);
          await d.click('.workbench-view[data-active="true"] [data-view="history"]');
          await d.until("!!document.querySelector('[data-navigate=back]:enabled')", "后退可用");
          await d.click("[data-navigate=back]");
          await d.until("!!document.querySelector('[data-navigate=forward]:enabled')", "前进可用");
          await d.click('button[aria-label^="更多同步 "]');
          await d.until("!!document.querySelector('.sync-menu')", "更多同步");
          await d.press("ArrowDown");
        },
        check: "document.documentElement.scrollWidth <= innerWidth + 1 && !!document.activeElement.closest('.sync-menu') && document.querySelector('.sync-menu').getBoundingClientRect().right <= innerWidth + 1",
        detail: "({ overflow: document.documentElement.scrollWidth-innerWidth, menu:document.querySelector('.sync-menu')?.innerText.slice(0,95), focus:document.activeElement.textContent.slice(0,25) })",
      },
      {
        name: "日常 Git " + width + " 暂存审阅", viewport, check, detail, url: "/?theme=" + theme,
        steps: async (d) => {
          await open(d);
          await d.click("[data-commit-partial-scope]");
          await d.until("document.body.innerText.includes('审阅已暂存差异')", "本次提交范围");
          await d.until("document.body.innerText.includes('完全暂存 2 个，部分暂存 1 个')", "两全一部分");
          await d.clickNth(".scope-file", 1);
          await d.until("!!document.querySelector('.staged-review')", "直达第二份差异");
          await clickText(d, "[role=dialog] button", "返回文件清单");
          await clickText(d, "[role=dialog] button", "审阅已暂存差异");
          await d.until("!!document.querySelector('.staged-review')", "暂存审阅");
          await d.until("document.querySelector('.staged-review .diff-toolbar')?.innerText.includes('README.md')", "记住第二份文件", 30);
          await d.press("Tab");
        },
      },
      {
        name: "日常 Git " + width + " 撤销与恢复", viewport, check, detail, url: "/?theme=" + theme,
        steps: async (d) => {
          await open(d);
          await d.press("k", ["Meta"]);
          if (!await d.evaluate("!!document.querySelector('[role=dialog]')")) await d.press("k", ["Ctrl"]);
          await d.typeText("撤销与恢复");
          await d.press("Enter");
          await d.until("!!document.querySelector('[data-restore-all]')", "备份列表", 25);
          await d.until("!document.body.innerText.includes('正在读取操作记录')", "最近操作");
          await d.press("Tab");
        },
      },
      {
        name: "日常 Git " + width + " 项目批量预览", viewport, check, detail, url: "/?projects=1&theme=" + theme,
        steps: async (d) => {
          await selectBusinessProject(d, 1);
          await openProjectManagerMenu(d);
          await clickText(d, "[data-workspace-manager] button", "总览与同步");
          await d.until("!!document.querySelector('.overview input[type=checkbox][aria-label]:enabled')", "仓库总览");
          await d.click('.overview input[aria-label*="/work/beta/demo"]');
          await d.click(".overview .foot .btn-primary");
          await d.until("document.body.innerText.includes('确认快进 1 项')", "快进预览", 25);
          await d.click(".overview .preview-toggle");
          await d.until("!!document.querySelector('.overview .preview-detail-body:not([hidden])')", "核对提交与文件", 25);
        },
      },
      {
        name: "日常 Git " + width + " MR 逐文件差异", viewport, check, detail, url: "/?changeRequests=on&theme=" + theme,
        steps: async (d) => {
          await open(d);
          await d.click('[aria-label^="当前分支 "]');
          await d.click("[data-create-change-request]");
          await d.until("!!document.querySelector('.cr-file-list button')", "净差异");
          await d.click(".cr-file-list button");
          await d.until("document.querySelector('.cr-diff')?.clientHeight > 0", "逐文件差异");
          await d.press("Tab");
        },
      },
    ];
  }),
  ...REVIEW_SCENARIOS,

  {
    name: "项目：60 仓持久成员、状态未知与长名称搜索",
    url: "/?projects=1",
    steps: async (drv) => {
      await selectBusinessProject(drv, 1);
      await drv.until("Boolean(document.querySelector('.welcome-recent button'))", "设置读取完成，起始页仓库入口已出现");
      await drv.click(".welcome-recent button");
      await drv.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
      await drv.click('[aria-label^="当前仓库"]');
      await drv.until("Boolean(document.querySelector('[data-worktree-state=unknown]')) && Boolean(document.querySelector('[data-worktree-state=missing]'))", "真实状态形状");
      // 有仓库时 placeholder 会带上数量，所以按稳定的可访问名称定位搜索框。
      await drv.typeInto('[aria-label="搜索仓库名称、路径、分支或 worktree"]', "long-name-for-reading");
      await drv.until("document.querySelectorAll('.popover [role=option]').length === 1", "全名单搜索长名称");
    },
    check: "document.body.innerText.includes('service-with-a-very-long-name-for-reading-context') && document.querySelector('[aria-label=业务项目]')?.title.includes('60 个仓库') && document.querySelector('[aria-label=业务项目] .select-menu-text')?.textContent.includes('北辰业务平台') && document.documentElement.scrollWidth <= innerWidth + 1",
    detail: "({ members:60, rendered:document.querySelectorAll('.popover [role=option]').length, overflow:document.documentElement.scrollWidth-innerWidth })",
  },
  {
    name: "项目：A 切 B 再回 A 保留草稿与选中文件",
    url: "/?projects=1",
    steps: async (drv) => {
      await drv.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页");
      await drv.click(".welcome-recent button");
      await drv.until("document.querySelectorAll('[data-view-scope=changes] .file-row').length > 1", "改动列表");
      await drv.click('[data-view-scope=changes] .file-row[title="src/app.css"]');
      await drv.typeInto('[aria-label="提交说明草稿"]', "项目 A 的草稿，不自动提交");
      await drv.click('[aria-label^="当前仓库"]');
      await drv.click('[data-worktree-path="C:/Users/dev/work/design-system"]');
      await drv.until("document.querySelector('[aria-label^=当前仓库]')?.getAttribute('aria-label').includes('design-system')", "B 打开");
      await drv.until("document.querySelector('[aria-label=提交说明草稿]')?.value === ''", "B 独立草稿");
      await drv.click('[aria-label^="当前仓库"]');
      await drv.click('[data-worktree-path="C:/Users/dev/project/twiglane"]');
      await drv.until("document.querySelector('[aria-label^=当前仓库]')?.getAttribute('aria-label').includes('twiglane')", "A 再打开");
      await drv.until("document.querySelector('[aria-label=提交说明草稿]')?.value.includes('项目 A 的草稿')", "A 草稿恢复");
    },
    check: `Boolean(document.querySelector('[data-view-scope=changes] .file-row[aria-selected=true][title="src/app.css"]')) && document.documentElement.scrollWidth <= innerWidth + 1`,
    detail: "document.querySelector('[aria-label=提交说明草稿]')?.value",
  },
  {
    name: "项目：附属 worktree 继续显示同一业务项目归属",
    url: "/?projects=1",
    steps: async (drv) => {
      await selectBusinessProject(drv, 1);
      await drv.until("Boolean(document.querySelector('.welcome-recent button'))", "仓库入口");
      await drv.click(".welcome-recent button");
      await drv.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
      await drv.click('[aria-label^="当前仓库"]');
      await drv.until("Boolean(document.querySelector('[data-worktree-path=\"C:/Users/dev/project/twiglane/wt/review\"]'))", "枚举出的附属 worktree");
      await drv.click('[data-worktree-path="C:/Users/dev/project/twiglane/wt/review"]');
      await drv.until("document.querySelector('.project-context-path')?.textContent.includes('/wt/review') && document.querySelector('.project-context-path')?.textContent.includes('北辰业务平台')", "相同项目归属");
    },
    check: "document.querySelector('[aria-label=业务项目]')?.title.includes('60 个仓库') && !document.querySelector('.project-context-path').textContent.includes('不在此项目')",
    detail: "document.querySelector('.project-context-path')?.textContent",
  },
  {
    name: "项目：来源失效保留快照与修复入口",
    url: "/?projects=missing",
    steps: async (drv) => {
      await selectBusinessProject(drv, 1);
      await openProjectManagerMenu(drv);
      // 成员行用 content-visibility: auto 跳过屏幕外的渲染：把列表滚进视野并滚到底，等最后一行真的渲染出来。
      await drv.until(
        "(() => { const list = document.querySelector('.project-members'); if (!list) return false; list.scrollIntoView({ block: 'center' }); list.scrollTop = list.scrollHeight; return document.body.innerText.includes('其他主机，暂不可用'); })()",
        "其他主机的成员说明",
      );
    },
    check: "document.body.innerText.includes('最后可读快照') && document.querySelectorAll('.project-member').length === 60 && [...document.querySelectorAll('.project-member')].some((member) => member.textContent.includes('其他主机，暂不可用')) && document.documentElement.scrollWidth <= innerWidth + 1",
    detail: "({members:document.querySelectorAll('.project-member').length, snapshot:document.body.innerText.includes('最后可读快照'), foreign:[...document.querySelectorAll('.project-member')].some((member) => member.textContent.includes('其他主机，暂不可用')), stale:document.body.innerText.includes('源文件已移动'), overflow:document.documentElement.scrollWidth-innerWidth})",
  },

  {
    name: "项目：弹层首帧到位，入场动画结束后不回跳",
    url: "/?projects=1",
    steps: async (drv) => {
      await drv.until("Boolean(document.querySelector('.welcome-recent button'))", "仓库入口");
      await drv.click(".welcome-recent button");
      await drv.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
      await drv.until('Boolean(document.querySelector(\'[aria-label="业务项目"]\'))', "项目入口出现");
      // 标题栏项目下拉：点开之前开始采帧，覆盖入场动画全程。
      await startPopoverFrames(drv, '[aria-label="业务项目"]');
      await drv.click('[aria-label="业务项目"]');
      await drv.until('Boolean(document.querySelector(\'.popover[aria-label="业务项目"]\'))', "项目下拉打开");
      await drv.pause(420);
      await collectPopoverFrames(drv, "__chipFrames");
      await drv.press("Escape");
      await drv.until("!document.querySelector('.popover')", "项目下拉收起");
      // 仓库弹层的内容随后会随 worktree 状态更新：更新完贴着触发按钮的那条边同样不能动。
      await startPopoverFrames(drv, '[aria-label^="当前仓库"]');
      await drv.click('[aria-label^="当前仓库"]');
      await drv.until("Boolean(document.querySelector('.popover[aria-label=\"切换仓库\"]'))", "仓库弹层打开");
      await drv.until("Boolean(document.querySelector('.popover .rs-option'))", "仓库行出现");
      await drv.until("!document.querySelector('.popover [data-worktree-status=loading]')", "各工作区状态读取结束");
      await drv.pause(520);
      await collectPopoverFrames(drv, "__switcherFrames");
    },
    check:
      "(() => { const ok = (value) => Boolean(value) && value.frames >= 8 && value.sides.length === 1 && value.sides[0] === 'down' && value.edgeSpan <= 0.5 && value.gapSpan <= 0.5 && Math.abs(value.gap - 6) <= 0.6; return ok(window.__chipFrames) && ok(window.__switcherFrames) && document.documentElement.scrollWidth <= innerWidth + 1; })()",
    detail: "({ chip: window.__chipFrames, switcher: window.__switcherFrames })",
  },
  {
    name: "项目：不在项目里的仓库有标记、说明与回到全部仓库的入口",
    url: "/?projects=1",
    steps: async (drv) => {
      await drv.until("Boolean(document.querySelector('.welcome-recent button[title=\"C:/Users/dev/work/design-system\"]'))", "项目外的仓库入口");
      await drv.click('.welcome-recent button[title="C:/Users/dev/work/design-system"]');
      await drv.until("Boolean(document.querySelector('.file-list'))", "项目外的仓库打开");
      await selectBusinessProject(drv, 1);
      await drv.until("document.querySelector('.project-chip-tag')?.textContent.includes('项目外')", "标题栏上的项目外标记");
      await drv.until("document.querySelector('[aria-label=业务项目]')?.title.includes('当前仓库不在此项目中')", "标记带完整提示");
      // 范围说明与恢复入口在仓库弹层顶部：说清当前仓库不属于这个项目，并给一条不改身份的下一步。
      await drv.click('[aria-label^="当前仓库"]');
      await drv.until("Boolean(document.querySelector('.popover [data-project-scope=outside]'))", "仓库弹层里的范围说明");
      await drv.until("document.querySelector('[data-project-scope=outside]').innerText.includes('design-system')", "说明点名当前仓库");
      await drv.click('[data-project-scope-action="all"]');
      await drv.until("!document.querySelector('[data-project-scope]') && !document.querySelector('.project-chip-tag')", "恢复后标记与说明消失");
      await drv.until("document.querySelector('[aria-label=业务项目] .select-menu-text')?.textContent.includes('全部仓库')", "回到全部仓库");
      await drv.until("Boolean(document.querySelector('.popover [data-worktree-path=\"C:/Users/dev/work/design-system\"]'))", "当前仓库回到仓库列表");
    },
    check:
      "(() => { const chip = document.querySelector('[aria-label=\"业务项目\"] .select-menu-text')?.textContent || ''; return chip.includes('全部仓库') && Boolean(document.querySelector('.popover [data-worktree-path=\"C:/Users/dev/work/design-system\"]')) && !document.querySelector('.project-chip-tag') && !document.querySelector('[data-project-scope]') && document.documentElement.scrollWidth <= innerWidth + 1; })()",
    detail:
      "({ chip: document.querySelector('[aria-label=\"业务项目\"]')?.title || '', scope: document.querySelector('.project-switcher-note')?.textContent || '', list: document.querySelectorAll('.popover [role=option]').length })",
  },

  {
    name: "轻量编辑：工作区文件输入后手动保存",
    url: "/",
    ready: EDIT_README_AND_SAVE,
    check:
      "(() => { const box = document.querySelector('.files-view .text-editor-input'); const save = document.querySelector('.files-view [aria-label=\"保存修改到工作区\"]'); " +
      "return Boolean(box) && box.value.startsWith('# 预览编辑草稿') && Boolean(save) && save.disabled && (document.querySelector('.files-view [data-edit-status]')?.textContent || '').includes('已保存') " +
      // 终端是工作台底部面板，不在文件编辑器里；这段只核对编辑器自身没有终端入口。
      "&& !document.querySelector('.files-view [data-edit-conflict]') && !(document.querySelector('.files-view')?.textContent || '').includes('终端'); })()",
    detail: "(document.querySelector('.files-view [data-edit-status]')?.textContent || '').trim() + ' ｜ ' + (document.querySelector('.files-view .text-editor-meta')?.textContent || '').trim()",
  },
  {
    name: "轻量编辑：保存冲突保留草稿且不能按旧基线再保存",
    url: "/?edit=conflict",
    ready: EDIT_README_AND_SAVE,
    check:
      "(() => { const box = document.querySelector('.files-view .text-editor-input'); const note = document.querySelector('.files-view [data-edit-conflict]'); const save = document.querySelector('.files-view [aria-label=\"保存修改到工作区\"]'); " +
      "if (!box || !note || !save) return false; const labels = [...note.querySelectorAll('button')].map((button) => button.textContent.trim()); " +
      "return box.value.startsWith('# 预览编辑草稿') && save.disabled && labels.includes('复制草稿') && labels.includes('放弃草稿并重新读取'); })()",
    detail: "(document.querySelector('.files-view [data-edit-conflict]')?.textContent || '').trim().slice(0, 60)",
  },
  {
    name: "轻量编辑：写入失败保留草稿并可重试",
    url: "/?edit=fail",
    ready: EDIT_README_AND_SAVE,
    check:
      "(() => { const box = document.querySelector('.files-view .text-editor-input'); const note = document.querySelector('.files-view [data-edit-error]'); " +
      "if (!box || !note) return false; const retry = [...note.querySelectorAll('button')].find((button) => button.textContent.trim() === '重试保存'); " +
      "return box.value.startsWith('# 预览编辑草稿') && Boolean(retry) && !retry.disabled && (note.textContent || '').includes('草稿仍保留'); })()",
    detail: "(document.querySelector('.files-view [data-edit-error]')?.textContent || '').trim().slice(0, 60)",
  },
  {
    name: "轻量编辑：混合行尾保持只读并说明原因",
    url: "/?edit=mixed",
    ready: EDIT_README_AND_SAVE,
    check:
      "Boolean(document.querySelector('.files-view [data-edit-readonly]')) && (document.querySelector('.files-view [data-edit-readonly]').textContent || '').includes('混用') && !document.querySelector('.files-view .text-editor-input')",
    detail: "(document.querySelector('.files-view [data-edit-readonly] p')?.textContent || '').trim()",
  },
  {
    name: "大规模最近仓库",
    url: "/?recent=many",
    ready: "Boolean(document.querySelector('.welcome-recent button'))",
    check: "document.body.textContent.includes('共 500 个')",
    detail: "document.querySelector('.welcome-recent-head, .welcome-head')?.textContent?.trim().slice(0, 60) || document.querySelectorAll('.welcome-recent button').length + ' 行渲染'",
  },
  {
    name: "空最近仓库",
    url: "/?recent=empty",
    ready: "Boolean(document.querySelector('.welcome-empty'))",
    check: "document.body.textContent.includes('还没有最近仓库')",
    detail: "document.querySelector('.welcome-empty').textContent.trim()",
  },
  {
    name: "Git 缺失",
    url: "/?git=missing",
    ready: "Boolean(document.querySelector('.welcome-diagnostic'))",
    check: "Boolean(document.querySelector('.welcome-diagnostic')) && document.body.textContent.includes('Git')",
    detail: "document.querySelector('.welcome-diagnostic')?.textContent?.trim().slice(0, 60) || ''",
  },
  {
    name: "文件视图：目录树与文件内容",
    url: "/",
    // 目录树按需读取：根目录先出现，再打开 README，右侧是阅读器（默认排版预览）或源码，两种都算打开。
    ready:
      "(() => { if (!window.__filesOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__filesOpened = true; recent.click(); return false; } } " +
      "if (!document.querySelector('.workbench-view[data-active=\"true\"] .files-view')) { const sw = document.querySelector('.workbench-view[data-active=\"true\"] [data-view=\"files\"]'); if (sw) { sw.click(); return false; } return false; } " +
      "if (document.querySelectorAll('.file-tree-row').length === 0) return false; " +
      "if (!window.__treeFile) { const row = [...document.querySelectorAll('.file-tree-row')].find((item) => item.textContent.includes('README.md')); if (row) { window.__treeFile = true; row.click(); } return false; } " +
      "return Boolean(document.querySelector('.files-view .document-reader, .files-view [data-file-line], .files-view .markdown-preview')); })()",
    check:
      "document.querySelectorAll('.file-tree-row').length >= 5 && Boolean(document.querySelector('.file-tree-row[title]')) && Boolean(document.querySelector('.files-view .doc-path, .files-view .markdown-preview, .files-view [data-file-line]'))",
    detail:
      "document.querySelectorAll('.file-tree-row').length + ' 行；' + (document.querySelector('.file-tree-row[title]')?.getAttribute('title') ?? '')",
  },
  {
    name: "文件视图：资源预览是当前文件",
    url: "/",
    ready:
      "(() => { if (!window.__filesOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__filesOpened = true; recent.click(); return false; } } " +
      "if (!document.querySelector('.workbench-view[data-active=\"true\"] .files-view')) { const sw = document.querySelector('.workbench-view[data-active=\"true\"] [data-view=\"files\"]'); if (sw) { sw.click(); return false; } return false; } " +
      "if (!document.querySelector('.files-view .binary-preview')) { const row = [...document.querySelectorAll('.file-tree-row')].find((item) => item.textContent.includes('logo.png')); if (row) { row.click(); return false; } } " +
      "return Boolean(document.querySelector('.files-view .binary-preview img')); })()",
    check: "Boolean(document.querySelector('.files-view .binary-preview img')) && !document.querySelector('.files-view .binary-preview [aria-label=\"预览版本\"]')",
    detail: "document.querySelector('.files-view .preview-current')?.textContent?.trim() || ''",
  },
  {
    name: "文件视图：按路径打开未展开的文件",
    url: "/",
    steps: async (d) => {
      await openFilesView(d);
      // 按路径打开走 Ctrl/⌘ P 快捷键入口（命令面板同样提供）。
      await d.press("p", ["Ctrl"]);
      await d.until("Boolean(document.querySelector('#file-quick-open'))", "按路径打开输入出现");
      await d.typeInto("#file-quick-open", "util");
      await d.until(
        "[...document.querySelectorAll('.file-search-row.path')].some((item) => item.textContent.includes('util.rs'))",
        "匹配到 util.rs",
      );
      const index = await d.evaluate(
        "[...document.querySelectorAll('.file-search-row.path')].findIndex((item) => item.textContent.includes('util.rs'))",
      );
      await d.clickNth(".file-search-row.path", index);
      await d.until("Boolean(document.querySelector('.files-view [data-file-line]'))", "util.rs 正文打开");
    },
    check:
      "(document.querySelector('.file-tree-row.active')?.textContent || '').includes('util.rs') && Boolean(document.querySelector('.files-view [data-file-line]'))",
    detail: "document.querySelector('.file-tree-row.active')?.getAttribute('title') || ''",
  },
  {
    name: "文件视图：全文搜索按文件分组",
    url: "/",
    steps: async (d) => {
      await openFilesView(d);
      await d.click('.files-view [aria-label="搜索文件内容"]');
      await d.until("Boolean(document.querySelector('#file-content-search'))", "全文搜索输入出现");
      await d.typeInto("#file-content-search", "import");
      await d.until("document.querySelectorAll('.file-search-group').length > 0", "全文搜索分组出现");
    },
    check: "document.querySelectorAll('.file-search-group').length >= 1 && document.querySelectorAll('.file-search-row.hit').length >= 2",
    detail:
      "document.querySelectorAll('.file-search-group').length + ' 个文件 / ' + document.querySelectorAll('.file-search-row.hit').length + ' 处匹配'",
  },
  {
    name: "文件视图：仅改动树保留删除墓碑",
    url: "/",
    steps: async (d) => {
      await openFilesView(d);
      await d.click(".files-view .file-tree-options");
      await d.until("Boolean(document.querySelector('[role=\"menu\"]'))", "文件树选项菜单");
      await clickMenuItem(d, "只看有改动的文件");
      await d.until(
        "[...document.querySelectorAll('.file-tree-row')].some((row) => row.textContent.includes('old-panel.ts'))",
        "删除墓碑出现",
      );
    },
    check:
      "[...document.querySelectorAll('.file-tree-row')].some((row) => row.textContent.includes('old-panel.ts') && row.textContent.includes('已删除'))",
    detail:
      "[...document.querySelectorAll('.file-tree-row')].filter((row) => row.textContent.includes('已删除')).map((row) => row.textContent.trim()).join(' | ')",
  },
  {
    name: "文件视图：搜索局部失败给出原因与就地恢复入口",
    url: "/?search=error",
    steps: async (d) => {
      await openFilesView(d);
      await d.click('.files-view [aria-label="搜索文件内容"]');
      await d.until("Boolean(document.querySelector('#file-content-search'))", "全文搜索输入出现");
      await d.typeInto("#file-content-search", "import");
      await d.until("Boolean(document.querySelector('.file-search-note.danger'))", "搜索失败原因出现");
    },
    // 失败块里必须同时有原因和可执行的恢复动作；再真的点一次「重试搜索」，
    // 核对按钮确实重发了请求（同一条失败原因重新出现），而不是只是画了一个按钮。
    check:
      "(async () => { " +
      "const note = () => document.querySelector('.file-search-note.danger'); " +
      "const area = note(); if (!area) return false; " +
      "if (!(area.textContent || '').includes('搜索时有一个目录读取失败')) return false; " +
      "if (document.querySelectorAll('.file-search-row').length !== 0) return false; " +
      "const labels = [...area.querySelectorAll('button')].map((button) => button.textContent.trim()); " +
      "if (!labels.includes('重试搜索') || !labels.includes('重新读取目录')) return false; " +
      "const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); " +
      "const retry = [...area.querySelectorAll('button')].find((button) => button.textContent.trim() === '重试搜索'); " +
      "retry.click(); await wait(900); " +
      "const again = note(); " +
      "return Boolean(again) && (again.textContent || '').includes('目录读取失败'); })()",
    detail:
      "(() => { const area = document.querySelector('.file-search-note.danger'); if (!area) return ''; return (area.textContent || '').trim().slice(0, 60) + ' ｜ 按钮：' + [...area.querySelectorAll('button')].map((button) => button.textContent.trim()).join(' / '); })()",
  },
  {
    name: "文件视图：仅改动与树过滤叠加只留改动路径",
    url: "/",
    steps: async (d) => {
      await openFilesView(d);
      await d.click(".files-view .file-tree-options");
      await d.until("Boolean(document.querySelector('[role=\"menu\"]'))", "文件树选项菜单");
      await clickMenuItem(d, "只看有改动的文件");
      await d.typeInto('.files-view [aria-label="过滤文件树"]', "old");
      await d.until(
        "[...document.querySelectorAll('.file-tree-row')].some((row) => row.textContent.includes('old-panel.ts'))",
        "改动过滤结果出现",
      );
    },
    check:
      '![...document.querySelectorAll(".file-tree-row")].some((row) => row.textContent.includes("全仓库")) && [...document.querySelectorAll(".file-tree-row")].some((row) => row.textContent.includes("old-panel.ts")) && document.body.textContent.includes("仅在改动文件里匹配")',
    detail: '[...document.querySelectorAll(".file-tree-row")].map((row) => row.textContent.trim()).join(" | ")',
  },
  {
    name: "文件视图：树过滤补齐被截断时说明不完整",
    url: "/?filter=truncated",
    ready:
      '(() => { if (!window.__filesOpened) { const recent = document.querySelector(".welcome-recent button"); if (recent) { window.__filesOpened = true; recent.click(); return false; } } ' +
      'if (!document.querySelector(\'.workbench-view[data-active="true"] .files-view\')) { const sw = document.querySelector(\'.workbench-view[data-active="true"] [data-view="files"]\'); if (sw) { sw.click(); return false; } return false; } ' +
      'const input = document.querySelector(\'.files-view [aria-label="过滤文件树"]\'); if (!input) return false; ' +
      'if (input.value !== "part") { input.value = "part"; input.dispatchEvent(new Event("input", { bubbles: true })); return false; } ' +
      'return Boolean(document.querySelector(".files-view .file-tree-status")); })()',
    check:
      '(document.querySelector(".files-view .file-tree-status")?.textContent || "").includes("补齐结果不完整") && !document.body.textContent.includes("没有匹配的路径")',
    detail: 'document.querySelector(".files-view .file-tree-status")?.textContent?.trim() || ""',
  },
  {
    name: "文件视图：树过滤补齐失败就地重试",
    url: "/?filter=error",
    ready:
      '(() => { if (!window.__filesOpened) { const recent = document.querySelector(".welcome-recent button"); if (recent) { window.__filesOpened = true; recent.click(); return false; } } ' +
      'if (!document.querySelector(\'.workbench-view[data-active="true"] .files-view\')) { const sw = document.querySelector(\'.workbench-view[data-active="true"] [data-view="files"]\'); if (sw) { sw.click(); return false; } return false; } ' +
      'const input = document.querySelector(\'.files-view [aria-label="过滤文件树"]\'); if (!input) return false; ' +
      'if (input.value !== "part") { input.value = "part"; input.dispatchEvent(new Event("input", { bubbles: true })); return false; } ' +
      // 没有可显示的行时失败说明与「重试补齐」由树体空态承担（状态行不重复一遍）；有行时在状态行上。
      'return Boolean(document.querySelector(\'.files-view .empty.compact[role="alert"] [data-search-retry="tree"], .files-view .file-tree-status.danger [data-search-retry="tree"]\')); })()',
    // 补齐失败的说明里要带可点的「重试补齐」；点下去必须真的重发一次（同一条失败原因再出现）。
    // 空态标题必须是「全仓库补齐失败」，不能落回「没有匹配的路径」——失败不能说成没匹配。
    check:
      "(async () => { " +
      'const status = () => document.querySelector(".files-view .empty.compact[role=\\"alert\\"], .files-view .file-tree-status.danger"); ' +
      "const area = status(); if (!area) return false; " +
      "if (!(area.textContent || '').includes('无法遍历 vendor 目录')) return false; " +
      "const heading = document.querySelector('.files-view .empty.compact strong')?.textContent.trim() || ''; " +
      "if (heading === '没有匹配的路径') return false; " +
      "const retry = area.querySelector('[data-search-retry=\"tree\"]'); if (!retry) return false; " +
      "const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); " +
      "retry.click(); await wait(900); " +
      "const again = status(); " +
      "return Boolean(again) && (again.textContent || '').includes('无法遍历 vendor 目录'); })()",
    detail:
      "(() => { const area = document.querySelector('.files-view .empty.compact[role=\"alert\"], .files-view .file-tree-status.danger'); return area ? (area.textContent || '').trim().slice(0, 60) : ''; })()",
  },
  {
    name: "文件视图：文件内查找失败给出重试与重读入口",
    url: "/?search=error",
    // 打开文件内查找会从排版预览切到源码；源码渲染出来之前输入框会被重建，所以先等源码行出现再输入。
    ready:
      "(() => { if (!window.__filesOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__filesOpened = true; recent.click(); return false; } } " +
      "if (!document.querySelector('.workbench-view[data-active=\"true\"] .files-view')) { const sw = document.querySelector('.workbench-view[data-active=\"true\"] [data-view=\"files\"]'); if (sw) { sw.click(); return false; } return false; } " +
      "if (!window.__findOpen) { if (!document.querySelector('.files-view .markdown-preview .md-body')) { const row = [...document.querySelectorAll('.file-tree-row')].find((item) => item.textContent.includes('README.md')); if (row) { row.click(); return false; } return false; } const open = document.querySelector('.files-view [aria-label=\"在文件内搜索\"]'); if (!open) return false; window.__findOpen = true; open.click(); return false; } " +
      "if (document.querySelectorAll('.files-view [data-file-line]').length === 0) return false; " +
      "const input = document.querySelector('.files-view [data-search-scope=\"file\"]'); if (!input) return false; " +
      "if (input.value !== 'import') { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(input, 'import'); input.dispatchEvent(new Event('input', { bubbles: true })); return false; } " +
      "return Boolean(document.querySelector('.files-view .file-note.danger [data-search-retry=\"file\"]')); })()",
    check:
      "(async () => { " +
      'const note = () => document.querySelector(".files-view .file-note.danger"); ' +
      "const area = note(); if (!area) return false; " +
      "if (!(area.textContent || '').includes('目录读取失败')) return false; " +
      "const labels = [...area.querySelectorAll('button')].map((button) => button.textContent.trim()); " +
      "if (!labels.includes('重试查找') || !labels.includes('重新读取文件')) return false; " +
      "const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); " +
      "const retry = [...area.querySelectorAll('button')].find((button) => button.textContent.trim() === '重试查找'); " +
      "retry.click(); await wait(900); " +
      "const again = note(); " +
      "return Boolean(again) && (again.textContent || '').includes('目录读取失败'); })()",
    detail:
      "(() => { const area = document.querySelector('.files-view .file-note.danger'); if (!area) return ''; return (area.textContent || '').trim().slice(0, 60) + ' ｜ 按钮：' + [...area.querySelectorAll('button')].map((button) => button.textContent.trim()).join(' / '); })()",
  },
  {
    name: "改动视图：没有审阅标记、进度与审阅工具",
    url: "/",
    ready:
      "(function () { if (!window.__reviewOpened) { const recent = document.querySelector('.welcome-recent button'); if (!recent) return false; window.__reviewOpened = true; recent.click(); return false; } " +
      "return document.querySelectorAll('[data-view-scope=\"changes\"] .file-row').length > 0; })()",
    check:
      "(function () { const view = document.querySelector('[data-view-scope=\"changes\"]'); if (!view) return false; " +
      "const texts = [...view.querySelectorAll('button, [role=status]')].map((node) => (node.getAttribute('aria-label') || '') + (node.textContent || '')); " +
      "return !view.querySelector('.review-count, .review-ring, .review-bar, .review-toggle, .review-done') && !texts.some((text) => text.includes('已审阅')) && view.querySelectorAll('.file-row').length > 0; })()",
    detail: "String(document.querySelectorAll('[data-view-scope=\"changes\"] .review-toggle, [data-view-scope=\"changes\"] .review-count').length)",
  },
  {
    name: "改动视图：低频差异工具收进溢出菜单",
    url: "/",
    ready:
      "(function () { " +
      'if (!window.__diffOpened) { const recent = document.querySelector(".welcome-recent button"); if (!recent) return false; window.__diffOpened = true; recent.click(); return false; } ' +
      "if (!document.querySelector('.file-list .file-row')) return false; " +
      "if (!window.__diffRow) { const row = [...document.querySelectorAll('.file-list .file-row')].find((item) => item.textContent.includes('repo.rs')); if (!row) return false; window.__diffRow = true; row.click(); return false; } " +
      "return Boolean(document.querySelector('.diff-toolbar')) && document.querySelectorAll('.diff-scroll .diff-line').length > 0; })()",
    // 主行只留路径、统计、切换、查找与更多；布局、换行、语言、空白偏好（「忽略纯空白」在「比对规则」里）、文件历史与完整文件都在溢出菜单里。
    check:
      "(async () => { const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); " +
      "const bar = document.querySelector('.diff-toolbar'); if (!bar) return false; " +
      "const names = [...bar.querySelectorAll('button')].map((button) => button.getAttribute('aria-label') || button.textContent.trim()); " +
      "if (names.some((label) => /显示空白字符|忽略纯空白|此文件历史|完整文件|只看改动|语法高亮|统一|并排|自动换行|选择行/.test(label))) { window.__toolOpts = { leak: names.filter((label) => /空白|历史|完整|只看|语法|统一|并排|换行|选择行/.test(label)) }; return false; } " +
      "const more = bar.querySelector('.diff-more-btn'); if (!more) return false; " +
      "more.click(); await wait(200); " +
      "const dialog = document.querySelector('.popover'); if (!dialog) return false; " +
      "const opts = [...dialog.querySelectorAll('[role=option]')].map((item) => item.textContent || ''); " +
      "const lang = Boolean(dialog.querySelector('.diff-tool-language .lang-chip')); " +
      "window.__toolOpts = { opts, lang }; " +
      "return lang && opts.some((text) => text.includes('显示空白字符')) && opts.some((text) => text.includes('比对规则')) && opts.some((text) => text.includes('完整文件')) && opts.some((text) => text.includes('此文件历史')); })()",
    detail:
      "(() => { const result = window.__toolOpts; if (!result) return '(未记录)'; if (result.leak) return '主行漏出低频控件：' + result.leak.join(' / '); return JSON.stringify({ lang: result.lang, opts: result.opts.length }); })()",
  },
  {
    // ADR-4（R7）：只删重复入口，保留入口仍可用。全部是真实键鼠，跑在 mock 上。
    name: "普通视图：重复入口已合并（品牌、全部暂存、同步菜单、储藏、冲突），保留入口仍可用",
    url: "/",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await d.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页");
      await d.click(".welcome-recent button");
      await d.until("document.querySelectorAll('[data-view-scope=changes] .file-row').length > 1", "改动列表");
      const r7 = {};
      // #2 品牌只是标识：点了不开命令面板；搜索框（⌘K）仍是入口。
      await d.click(".titlebar-brand");
      await d.pause(300);
      r7.brandOpensPalette = await d.evaluate("Boolean(document.querySelector('[role=dialog][aria-label=\"命令面板\"]'))");
      r7.brandFocusable = await d.evaluate("document.querySelector('.titlebar-brand')?.tabIndex >= 0 || Boolean(document.querySelector('.titlebar-brand button'))");
      await d.press("k", [process.platform === "darwin" ? "Meta" : "Ctrl"]);
      await d.until("Boolean(document.querySelector('[role=dialog][aria-label=\"命令面板\"]'))", "⌘K / Ctrl+K 打开命令面板");
      await d.press("Escape");
      await d.until("!document.querySelector('[role=dialog][aria-label=\"命令面板\"]')", "命令面板收起");
      // #4 全部暂存只在文件列表的未暂存分组头。
      r7.composerStageAll = await d.evaluate("[...document.querySelectorAll('.workbench-view[data-active=\"true\"] .composer button')].some((b) => (b.textContent || '').includes('全部暂存'))");
      r7.groupStageAll = await d.evaluate("Boolean(document.querySelector('.workbench-view[data-active=\"true\"] .file-group [aria-label=\"全部暂存\"]'))");
      // #5 同步菜单不再重复分支入口；标题栏分支按钮保留。
      r7.fetchActions = await d.evaluate(`[...document.querySelectorAll('[data-sync-action="fetch"][aria-label^="获取更新"]')].filter(b => b.offsetWidth && !b.disabled).length`);
      await d.click(".sync-pill");
      await d.until("Boolean(document.querySelector('.sync-menu'))", "同步菜单");
      r7.syncItems = await d.evaluate("[...document.querySelectorAll('.sync-menu [role=menuitem]')].map((b) => (b.querySelector('span')?.firstChild?.textContent || b.textContent || '').trim())");
      await d.press("Escape");
      await d.until("!document.querySelector('.sync-menu')", "同步菜单收起");
      r7.branchPill = await d.evaluate("Boolean(document.querySelector('.branch-pill:not(.sync-pill)[aria-label^=\"当前分支\"]'))");
      await d.click('.branch-pill:not(.sync-pill)[aria-label^="当前分支"]');
      await d.until("Boolean(document.querySelector('.popover, [role=dialog]'))", "分支按钮打开分支切换");
      r7.branchOpens = true;
      await d.press("Escape");
      await d.until("!document.querySelector('.popover, [role=dialog]')", "分支切换收起");
      // #1 冲突：分组头没有「去处理」；横幅保留；选中冲突文件时差异区给「解决此文件冲突」。
      r7.groupResolve = await d.evaluate("[...document.querySelectorAll('.workbench-view[data-active=\"true\"] .file-group button')].some((b) => (b.textContent || '').includes('去处理'))");
      r7.mergeBanner = await d.evaluate("Boolean(document.querySelector('.workbench-view[data-active=\"true\"] [data-merge-banner]'))");
      await clickText(d, '.workbench-view[data-active="true"] .file-list .file-row', "merge.ts");
      await d.until("Boolean(document.querySelector('.workbench-view[data-active=\"true\"] [data-diff-conflict]'))", "冲突文件的差异区说明");
      r7.resolveHere = await d.evaluate("[...document.querySelectorAll('.workbench-view[data-active=\"true\"] [data-diff-conflict] button')].map((b) => b.textContent.trim())");
      // #7 储藏入口只在改动视图的面板头。
      r7.stashInChanges = await d.evaluate(STASH_VISIBLE);
      await d.click('.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="history"]');
      await d.until("Boolean(document.querySelector('.workbench-view[data-active=\"true\"][data-view-scope=\"history\"] .history-view'))", "历史视图");
      await d.pause(300);
      r7.stashInHistory = await d.evaluate(STASH_VISIBLE);
      await d.evaluate(`window.__r7 = ${JSON.stringify(r7)}; true`);
    },
    check: `(() => { const r = window.__r7; return Boolean(r) && r.brandOpensPalette === false && r.brandFocusable === false
      && r.composerStageAll === false && r.groupStageAll === true
      && !r.syncItems.some((t) => t.includes('分支') || t.includes('获取更新')) && r.fetchActions === 1 && r.branchPill === true && r.branchOpens === true
      && r.groupResolve === false && r.mergeBanner === true && r.resolveHere.some((t) => t.includes('解决此文件冲突'))
      && r.stashInChanges === true && r.stashInHistory === false && ${NO_PAGE_OVERFLOW}; })()`,
    detail: "window.__r7",
  },
  {
    name: "终端：面板不再重复关闭/收起，键盘在标签上 Shift+F10 只关当前窗格",
    url: "/",
    viewport: { width: 1280, height: 840 },
    steps: async (d) => {
      await d.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页出现");
      await d.click(".welcome-recent button");
      await d.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
      await d.click("[data-terminal-toggle]");
      await d.until("document.querySelector('[data-terminal-state]')?.dataset.terminalState === 'running'", "终端进入运行中");
      await d.evaluate("window.__dupes = [...document.querySelectorAll('.terminal-panel button')].map((b) => b.getAttribute('aria-label') || b.textContent.trim()).filter((t) => /关闭当前终端|收起终端/.test(t)); true");
      await d.click("[data-terminal-split]");
      await d.until("document.querySelectorAll('.terminal-group.active [data-terminal-pane]').length === 2", "拆分出第二格");
      await d.evaluate("window.__panes = [...document.querySelectorAll('.terminal-group.active [data-terminal-pane]')].map((p) => p.dataset.terminalPane); true");
      // 只用键盘：焦点放到标签上，Shift+F10 打开标签页菜单，↓ 选到「关闭当前窗格」回车。
      // 新格附着后会把焦点交给自己的 xterm：等它落定，再把焦点放到标签上，确认焦点真的在标签上才按键。
      await d.until("document.activeElement?.classList.contains('xterm-helper-textarea') && document.activeElement.closest('[data-terminal-pane]')?.dataset.terminalPane === window.__panes[1]", "新格拿到焦点");
      await d.pause(400);
      await d.evaluate("document.querySelector('[data-terminal-tab]')?.focus(); true");
      await d.until("document.activeElement?.matches('[data-terminal-tab]')", "焦点在标签上");
      await d.press("F10", ["Shift"]);
      await d.until("Boolean(document.querySelector('[role=menu][aria-label=\"终端标签页操作\"]'))", "标签页菜单");
      for (let step = 0; step < 8; step += 1) {
        if (await d.evaluate("(document.activeElement?.textContent || '').includes('关闭当前窗格')")) break;
        await d.press("ArrowDown");
      }
      await d.until("(document.activeElement?.textContent || '').includes('关闭当前窗格')", "键盘选中「关闭当前窗格」");
      await d.press("Enter");
      await d.until("document.querySelectorAll('.terminal-group.active [data-terminal-pane]').length === 1", "只关了一格");
    },
    check: "(() => window.__dupes.length === 0 && document.querySelectorAll('[data-terminal-tab]').length === 1 && document.querySelector('.terminal-group.active [data-terminal-pane]')?.dataset.terminalPane === window.__panes[0] && " + NO_PAGE_OVERFLOW + ")()",
    detail: "({ dupes: window.__dupes, panes: window.__panes, left: [...document.querySelectorAll('.terminal-group.active [data-terminal-pane]')].map((p) => p.dataset.terminalPane) })",
  },
  {
    name: "文档阅读：Markdown 默认排版预览、重复标题定位与目录收起",
    url: "/",
    steps: async (d) => {
      const body = ".files-view .markdown-preview .md-body";
      const outline = ".files-view .md-outline";
      const toggle = '.files-view button[aria-label="文档目录"]';
      const duplicates = `[...document.querySelectorAll(${JSON.stringify(outline + " button")})]
        .filter((item) => item.textContent.includes("中文重复标题"))`;
      await d.until(OPEN_README, "README 排版预览已解析");
      await d.until(
        `document.querySelector(${JSON.stringify(body)})?.textContent.includes("目录与版本") &&
          Boolean(document.querySelector('.files-view .doc-source, .files-view .doc-path'))`,
        "默认预览含正文和文件来源",
      );
      await d.click('.files-view button[aria-label="更多文件操作"]');
      await d.until("!!document.querySelector('.context-menu [aria-label=\"文档目录\"]')", "更多里的目录入口");
      await d.click('.context-menu [aria-label="文档目录"]');
      await d.until(`${duplicates}.length >= 2 && !!document.querySelector(${JSON.stringify(toggle)})`, "目录列出重复标题，工具条留出收起入口");
      const positions = [];
      for (const index of [0, 1]) {
        await d.evaluate(`${duplicates}[${index}].click()`);
        await d.until(`${duplicates}[${index}]?.getAttribute("aria-current") === "location"`, "定位到第 " + (index + 1) + " 个重复标题");
        positions.push(await d.evaluate("document.querySelector('.files-view .md-scroll').scrollTop"));
      }
      const anchors = await d.evaluate(
        "[...document.querySelectorAll('.files-view .md-body [data-markdown-anchor]')]" +
          ".map((node) => node.dataset.markdownAnchor).filter((value) => value.includes('中文重复标题'))",
      );
      if (anchors.length < 2 || new Set(anchors).size !== anchors.length || positions[0] === positions[1]) {
        throw new Error("同名标题没有独立锚点和滚动位置");
      }
      await d.evaluate(`document.querySelector(${JSON.stringify(toggle)})?.click()`);
      await d.until(
        `!document.querySelector(${JSON.stringify(outline)}) && Boolean(document.querySelector(${JSON.stringify(body)}))`,
        "收起目录后正文仍可读",
      );
      await d.evaluate(`window.__dupHrefs = ${JSON.stringify({ anchors, positions })}`);
    },
    check: "Boolean(window.__dupHrefs)",
    detail: "JSON.stringify(window.__dupHrefs)",
  },
  {
    name: "文档阅读：预览与源码往返不离开这个文件",
    url: "/",
    // 切到源码后 markdown-preview 就没了，所以「已打开过一次预览」要记在标志上，
    // 不能每次重算 OPEN_README：否则切完源码那一步永远不成立。
    ready:
      "(() => { if (!window.__readerReady) { if (!" +
      OPEN_README +
      ") return false; window.__readerReady = true; } " +
      "if (!window.__toSource) { const button = document.querySelector('.files-view [aria-label=\"查看这个 Markdown 的源码\"]'); if (!button) return false; window.__toSource = true; button.click(); return false; } " +
      // 源码可能是文档阅读器里的分页源码（.doc-source-scroll），也可能是文件视图自己的分页源码（[data-file-line]）。
      "return Boolean(document.querySelector('.files-view .doc-source-scroll')) || document.querySelectorAll('.files-view [data-file-line]').length > 0; })()",
    check:
      // 源码形态下阅读器不在，路径要从文件视图自己的标题里读；点「预览」后再看它是否还是同一个文件。
      "(() => { const title = document.querySelector('.files-view .file-title')?.getAttribute('title') || ''; const back = document.querySelector('.files-view [aria-label=\"预览这个 Markdown 文档\"]'); if (!back) return false; back.click(); return title.endsWith('README.md'); })()",
    detail: "document.querySelector('.files-view .file-title')?.getAttribute('title') || document.querySelector('.files-view .doc-path')?.getAttribute('title') || ''",
  },
  {
    name: "文档阅读：相对链接留在同一阅读器里打开目标",
    url: "/",
    ready:
      "(() => { if (!" +
      OPEN_README +
      ") return false; " +
      "if (!window.__linkClicked) { const link = [...document.querySelectorAll('.files-view .md-body a')].find((item) => item.textContent.includes('快速开始')); if (!link) return false; window.__linkClicked = true; link.click(); return false; } " +
      "return (document.querySelector('.files-view .doc-path')?.getAttribute('title') || '').includes('getting-started.md'); })()",
    check:
      // 目标文档同样要等工作线程解析完：阅读器与路径先到位，正文才逐段上屏。
      "(async () => { const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); " +
      "for (let attempt = 0; attempt < 40; attempt += 1) { " +
      "const body = document.querySelector('.files-view .markdown-preview .md-body'); const reader = document.querySelector('.files-view .document-reader'); " +
      "if (body && (body.textContent || '').includes('快速开始') && reader) return true; " +
      "await wait(150); } return false; })()",
    detail: "document.querySelector('.files-view .doc-path')?.getAttribute('title') || ''",
  },
  {
    name: "文档阅读：超出排版预算时说明并给出源码",
    url: "/?doc=large",
    ready:
      "(() => { if (!" +
      OPEN_README_VIEW +
      ") return false; " +
      "if (!window.__limitSeen) { window.__limitSeen = document.querySelector('.files-view .doc-state, .files-view .doc-notice')?.textContent?.trim() || ''; } " +
      "if (!window.__limitSeen) return false; " +
      "if (document.querySelector('.files-view .doc-source-scroll') || document.querySelectorAll('.files-view [data-file-line]').length > 0) return true; " +
      "if (!window.__limitClicked) { const button = [...document.querySelectorAll('.files-view button')].find((item) => item.textContent.trim() === '查看源码'); if (!button) return false; window.__limitClicked = true; button.click(); } " +
      "return false; })()",
    check:
      "(() => { const seen = window.__limitSeen || ''; const readable = Boolean(document.querySelector('.files-view .doc-source-scroll')) || document.querySelectorAll('.files-view [data-file-line]').length > 0; return seen.includes('排版预览上限') && readable; })()",
    detail: "(window.__limitSeen || '').slice(0, 80)",
  },
  {
    name: "文档阅读：读取失败就地说明，仍能看源码",
    url: "/?doc=error",
    ready:
      "(() => { if (!window.__filesOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__filesOpened = true; recent.click(); return false; } } " +
      "if (!document.querySelector('.workbench-view[data-active=\"true\"] .files-view')) { const sw = document.querySelector('.workbench-view[data-active=\"true\"] [data-view=\"files\"]'); if (sw) { sw.click(); return false; } return false; } " +
      "if (!window.__errorFile) { const row = [...document.querySelectorAll('.file-tree-row')].find((item) => item.textContent.includes('README.md')); if (row) { window.__errorFile = true; row.click(); } return false; } " +
      "return Boolean(document.querySelector('.files-view .doc-state[role=\"alert\"]')); })()",
    check:
      "(() => { const state = document.querySelector('.files-view .doc-state[role=\"alert\"]'); if (!state) return false; const labels = [...state.querySelectorAll('button')].map((item) => item.textContent.trim()); return labels.includes('重新读取') && labels.includes('查看源码'); })()",
    detail: "document.querySelector('.files-view .doc-state[role=\"alert\"]')?.textContent?.trim().slice(0, 80) || ''",
  },
  {
    name: "历史：提交里的 Markdown 按这个提交的版本显示差异",
    url: "/?commitdoc=1",
    ready:
      "(() => { if (!window.__historyOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__historyOpened = true; recent.click(); return false; } } " +
      "const view = document.querySelector('.workbench-view[data-active=\"true\"] .history-view'); if (!view) { const sw = document.querySelector('.workbench-view[data-active=\"true\"] [data-view=\"history\"]'); if (sw) { sw.click(); return false; } return false; } " +
      "const rows = [...view.querySelectorAll('.history-row')]; if (!rows.length) return false; " +
      "if (!window.__commitPicked) { window.__commitPicked = true; rows[0].click(); return false; } " +
      "const file = [...view.querySelectorAll('.commit-files .file-row')].find((item) => item.textContent.includes('README.md')); if (!file) return false; " +
      "if (!window.__filePicked) { window.__filePicked = true; file.click(); return false; } " +
      "const path = view.querySelector('.diff-path')?.textContent?.trim() || ''; " +
      "return path === 'README.md' && view.querySelectorAll('.diff [data-line]').length > 0; })()",
    check:
      "(() => { const view = document.querySelector('.workbench-view[data-active=\"true\"] .history-view'); if (!view) return false; const selected = [...view.querySelectorAll('.commit-files .file-row')].filter((row) => row.getAttribute('aria-selected') === 'true'); const path = view.querySelector('.diff-path')?.textContent?.trim() || ''; return path === 'README.md' && selected.length === 1 && selected[0].textContent.includes('README.md'); })()",
    detail: "document.querySelector('.workbench-view[data-active=\"true\"] .history-view .diff-path')?.textContent?.trim() || ''",
  },
  {
    name: "同步：远程未核对时按钮自述，不把缓存计数当刚验证",
    url: "/?remote=unchecked",
    ready:
      "(() => { if (!window.__syncOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__syncOpened = true; recent.click(); return false; } return false; } return Boolean(document.querySelector('.sync-pill')); })()",
    check:
      "(() => { const marker = document.querySelector('.sync-pill [data-sync-remote]'); const label = document.querySelector('.sync-pill')?.getAttribute('aria-label') || ''; return Boolean(marker) && marker.getAttribute('data-sync-remote') === 'off' && (marker.getAttribute('title') || '').includes('未核对') && label.includes('未核对远程'); })()",
    detail: "document.querySelector('.sync-pill')?.getAttribute('title') || ''",
  },
  {
    name: "同步：远程过期时按钮直接标出过期与上次核对",
    url: "/?remote=stale",
    ready:
      "(() => { if (!window.__staleOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__staleOpened = true; recent.click(); return false; } return false; } return Boolean(document.querySelector('.sync-pill')); })()",
    check:
      "(() => { const marker = document.querySelector('.sync-pill [data-sync-remote]'); const label = document.querySelector('.sync-pill')?.getAttribute('aria-label') || ''; return Boolean(marker) && marker.getAttribute('data-sync-remote') === 'stale' && (marker.getAttribute('title') || '').includes('已过期') && label.includes('远程状态已过期'); })()",
    detail: "document.querySelector('.sync-pill')?.getAttribute('aria-label') || ''",
  },
  {
    name: "提交：钩子拒绝的长原因可展开读全，草稿保留",
    url: "/?commit=error",
    ready:
      "(() => { if (!window.__commitOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__commitOpened = true; recent.click(); return false; } return false; } " +
      "if (!window.__commitTyped) { const input = document.querySelector('.composer [data-commit-summary]'); if (!input) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(input, '修复同步标记与提交失败说明'); input.dispatchEvent(new Event('input', { bubbles: true })); window.__commitTyped = true; return false; } " +
      "if (!window.__commitClicked) { const button = document.querySelector('.composer-commit'); if (!button || button.disabled) return false; window.__commitClicked = true; button.click(); return false; } " +
      "return Boolean(document.querySelector('[data-commit-error]')); })()",
    check:
      "(async () => { const error = document.querySelector('[data-commit-error]'); if (!error) return false; const toggle = document.querySelector('.composer-meta .composer-expand'); if (!toggle) return false; toggle.click(); await new Promise((resolve) => setTimeout(resolve, 500)); const expanded = document.querySelector('[data-commit-error].expanded'); const draft = document.querySelector('.composer [data-commit-summary]')?.value || ''; return Boolean(expanded) && (expanded.textContent || '').includes('pre-commit') && draft.length > 0; })()",
    detail: "(document.querySelector('[data-commit-error]')?.textContent || '').trim().slice(0, 80)",
  },
  {
    name: "提交：本地成功、推送失败分开说明，长原因可展开且只重试推送",
    url: "/?commit=push",
    ready:
      "(() => { if (!window.__pushOpened) { const recent = document.querySelector('.welcome-recent button'); if (recent) { window.__pushOpened = true; recent.click(); return false; } return false; } " +
      "if (!window.__pushTyped) { const input = document.querySelector('.composer [data-commit-summary]'); if (!input) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(input, '修复同步标记与提交失败说明'); input.dispatchEvent(new Event('input', { bubbles: true })); window.__pushTyped = true; return false; } " +
      "if (!window.__pushClicked) { const button = document.querySelector('.composer-push'); if (!button || button.disabled) return false; window.__pushClicked = true; button.click(); return false; } " +
      "return Boolean(document.querySelector('[data-push-error]')); })()",
    check:
      "(async () => { const area = document.querySelector('[data-push-error]'); if (!area) return false; const toggle = area.querySelector('.composer-expand'); if (!toggle) return false; toggle.click(); await new Promise((resolve) => setTimeout(resolve, 500)); const status = area.querySelector('[role=status]'); const retry = [...area.querySelectorAll('button')].some((button) => button.textContent.includes('重试推送')); return Boolean(status) && status.className.includes('expanded') && (status.textContent || '').includes('本地提交') && retry; })()",
    detail: "(document.querySelector('[data-push-error] [role=status]')?.textContent || '').trim().slice(0, 80)",
  },
  {
    // 多选只看最终结果：两端之间一份净文件清单和一份差异，不按提交堆叠。
    name: "历史：多选提交只显示合起来的最终结果",
    url: "/",
    steps: async (drv) => {
      await drv.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页");
      await drv.click(".welcome-recent button");
      await drv.until("Boolean(document.querySelector('.view-switcher'))", "工作区");
      await drv.click('[data-view="history"]');
      await drv.until("document.querySelectorAll('.history-list [role=option]').length > 0", "提交列表");
      await drv.clickNth(".history-list [role=option]", 0);
      await drv.clickNth(".history-list [role=option]", 3, ["Shift"]);
      await drv.until("Boolean(document.body.textContent.includes('已选择 4 个提交 · 最终结果'))", "多选最终结果");
      await drv.until("document.querySelectorAll('.commit-files .file-row').length > 0", "净文件清单");
      await drv.until("Boolean(document.querySelector('.commit-diff .diff-toolbar'))", "单一差异视图");
    },
    check:
      "document.querySelectorAll('.commit-files .file-row').length > 0 && document.querySelectorAll('.commit-diff .diff-toolbar').length === 1 && !document.querySelector('.union-block')",
    detail:
      "document.querySelectorAll('.commit-files .file-row').length + ' 个文件；' + (document.querySelector('.union-head .oid-chip')?.textContent || '').trim()",
  },
  {
    name: "历史：最终结果读取失败时说明原因并给出重新读取",
    url: "/?history=compare-error",
    steps: async (drv) => {
      await drv.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页");
      await drv.click(".welcome-recent button");
      await drv.until("Boolean(document.querySelector('.view-switcher'))", "工作区");
      await drv.click('[data-view="history"]');
      await drv.until("document.querySelectorAll('.history-list [role=option]').length > 0", "提交列表");
      await drv.clickNth(".history-list [role=option]", 0);
      await drv.clickNth(".history-list [role=option]", 2, ["Shift"]);
      await drv.until("Boolean(document.body.textContent.includes('已选择 3 个提交'))", "多选");
      await drv.until("Boolean(document.body.textContent.includes('最终变更没有读取成功'))", "失败说明");
    },
    check:
      "Boolean([...document.querySelectorAll('.commit-files button')].find((b) => b.textContent.includes('重新读取'))) && !document.body.textContent.includes('这些提交合起来没有文件变化')",
    detail:
      "(document.querySelector('.commit-files-empty')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)",
  },
  {
    name: "工作区总览：分组、未知、缺失与过期逐项登记",
    url: "/?worktree=stale",
    steps: async (drv) => {
      await drv.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页");
      await drv.click(".welcome-recent button");
      await drv.until("Boolean(document.querySelector('.view-switcher'))", "工作区");
      await drv.click('[aria-label^="当前仓库"]');
      await drv.until(
        "Boolean(document.querySelector('[data-worktree-remote=stale]')) && !document.querySelector('[data-worktree-status=loading]')",
        "总览已显示过期远程状态",
      );
    },
    check:
      "Boolean(document.querySelector('[data-group-row]')) && Boolean(document.querySelector('[data-worktree-state=unknown]')) && Boolean(document.querySelector('[data-worktree-state=missing]')) && Boolean(document.querySelector('[data-worktree-remote=stale]')) && Boolean(document.querySelector('[data-worktree-filter]'))",
    detail:
      "document.querySelectorAll('[data-group-row]').length + ' 个分组；未知 ' + document.querySelectorAll('[data-worktree-state=unknown]').length + ' 项；缺失 ' + document.querySelectorAll('[data-worktree-state=missing]').length + ' 项；过期 ' + document.querySelectorAll('[data-worktree-remote=stale]').length + ' 项'",
    },
  {
    name: "终端：展开、输入回显与退出码",
    url: "/",
    steps: async (d) => {
      await d.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页出现");
      await d.click(".welcome-recent button");
      await d.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
      await d.click("[data-terminal-toggle]");
      await d.until(
        "Boolean(document.querySelector('.terminal-panel .xterm-helper-textarea')) && document.querySelector('[data-terminal-state]')?.dataset.terminalState === 'running'",
        "终端进入运行中",
      );
      await d.click(".terminal-panel .xterm-screen");
      await d.evaluate("document.querySelector('.terminal-panel .xterm-helper-textarea')?.focus()");
      await d.typeText("echo hello");
      await d.press("Enter");
      await d.until(
        "(document.querySelector('[data-terminal-panel]')?.textContent || '').includes('echo hello')",
        "输入被回显",
      );
      await d.typeText("exit");
      await d.press("Enter");
      await d.until(
        "document.querySelector('[data-terminal-state]')?.dataset.terminalState === 'exited'",
        "退出码状态出现",
      );
    },
    check:
      "(() => { const state = document.querySelector('[data-terminal-state]'); return Boolean(state) && state.dataset.terminalState === 'exited' && (state.textContent || '').includes('退出码 0') && (document.querySelector('[data-terminal-panel]')?.textContent || '').includes('echo hello'); })()",
    detail:
      "(document.querySelector('[data-terminal-state]')?.textContent || '').trim() + ' ｜ ' + (document.querySelector('.terminal-path')?.textContent || '').trim()",
  },
  {
    name: "终端：启动失败就地说明并保留重试",
    url: "/?terminal=error",
    steps: async (d) => {
      await d.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页出现");
      await d.click(".welcome-recent button");
      await d.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
      await d.click("[data-terminal-toggle]");
      await d.until("Boolean(document.querySelector('[data-terminal-error]'))", "启动失败提示出现");
    },
    check:
      "(() => { const error = document.querySelector('[data-terminal-error]'); const retry = document.querySelector('[data-terminal-retry]'); const state = document.querySelector('[data-terminal-state]'); return Boolean(error) && Boolean(retry) && error.textContent.includes('无法启动终端') && state?.dataset.terminalState === 'failed'; })()",
    detail: "(document.querySelector('[data-terminal-error]')?.textContent || '').trim().slice(0, 80)",
  },
  {
    name: "终端：已退出会话可重新启动",
    url: "/?terminal=exited",
    steps: async (d) => {
      await d.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页出现");
      await d.click(".welcome-recent button");
      await d.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
      await d.click("[data-terminal-toggle]");
      await d.until("document.querySelector('[data-terminal-state]')?.dataset.terminalState === 'exited'", "打开时为退出状态");
      await d.click("[data-terminal-restart]");
      await d.until(
        "document.querySelector('[data-terminal-state]')?.dataset.terminalState === 'running' && (document.querySelector('[data-terminal-panel]')?.textContent || '').includes('Twiglane 终端预览')",
        "重新启动后输出已渲染",
      );
    },
    check:
      "(() => { const panel = document.querySelector('[data-terminal-panel]'); return Boolean(panel) && panel.textContent.includes('Twiglane 终端预览') && document.querySelector('[data-terminal-state]')?.dataset.terminalState === 'running'; })()",
    detail: "(document.querySelector('[data-terminal-state]')?.textContent || '').trim()",
  },
  {
    name: "终端：写入失败保留输出并说明原因",
    url: "/?terminal=write",
    steps: async (d) => {
      await d.until("Boolean(document.querySelector('.welcome-recent button'))", "起始页出现");
      await d.click(".welcome-recent button");
      await d.until("Boolean(document.querySelector('.file-list'))", "仓库打开");
      await d.click("[data-terminal-toggle]");
      await d.until("Boolean(document.querySelector('.terminal-panel .xterm-helper-textarea'))", "终端就绪");
      await d.click(".terminal-panel .xterm-screen");
      await d.evaluate("document.querySelector('.terminal-panel .xterm-helper-textarea')?.focus()");
      await d.typeText("x");
      await d.until("Boolean(document.querySelector('[data-terminal-write-error]'))", "写入失败提示出现");
    },
    check:
      "(() => { const error = document.querySelector('[data-terminal-write-error]'); const state = document.querySelector('[data-terminal-state]'); return Boolean(error) && error.textContent.includes('无法写入终端') && state?.dataset.terminalState === 'running'; })()",
    detail: "(document.querySelector('[data-terminal-write-error]')?.textContent || '').trim().slice(0, 80)",
  },
  {
    name: "文件视图：右键新建文件并刷新目录树",
    url: "/",
    steps: async (d) => {
      await openFilesView(d);
      await createFileFlow(d, "notes.md");
      await d.until("[...document.querySelectorAll('.file-tree-row')].some((row) => row.textContent.includes('notes.md'))", "新文件出现在目录树");
      await d.until("(document.querySelector('.toast-text')?.textContent || '').includes('新建文件完成')", "新建完成提示出现");
    },
    check: `(() => {
      const rows = [...document.querySelectorAll('.file-tree-row')];
      return rows.some((row) => row.textContent.includes('notes.md'))
        && (document.querySelector('.file-tree-row.active')?.textContent || '').includes('notes.md')
        && (document.querySelector('.toast-text')?.textContent || '').includes('新建文件完成');
    })()`,
    detail: `(() => {
      const row = [...document.querySelectorAll('.file-tree-row')].find((item) => item.textContent.includes('notes.md'));
      return '新行：' + (row?.getAttribute('title') || '') + '｜提示：' + ((document.querySelector('.toast-text')?.textContent || '').trim()) + '（mock 内存，不代表真实磁盘）';
    })()`,
  },
  {
    name: "文件视图：新建重名保留输入并说明原因",
    url: "/?entry=duplicate",
    steps: async (d) => {
      await openFilesView(d);
      await createFileFlow(d, "notes.md");
      await d.until("(document.querySelector('[data-entry-error]')?.textContent || '').includes('已存在')", "重名原因出现");
    },
    check: `(() => {
      const form = document.querySelector('[data-entry-form="createFile"]');
      const input = document.querySelector('#entry-name');
      const error = document.querySelector('[data-entry-error]');
      const rows = [...document.querySelectorAll('.file-tree-row')];
      return Boolean(form) && Boolean(input) && input.value === 'notes.md'
        && Boolean(error) && (error.textContent || '').includes('已存在')
        && !rows.some((row) => row.textContent.includes('notes.md'));
    })()`,
    detail: `(() => {
      const error = (document.querySelector('[data-entry-error]')?.textContent || '').trim();
      const input = document.querySelector('#entry-name');
      return '保留输入：' + (input?.value || '') + '｜原因：' + error;
    })()`,
  },
  {
    name: "文件视图：特殊类型不提供可执行的文件操作",
    url: "/",
    steps: async (d) => {
      await openFilesView(d);
      // 先真实点开 docs：非常规条目只有从目录读取来的行才带着真实类型。
      await clickRow(d, "docs");
      await d.until(
        "[...document.querySelectorAll('.file-tree-row')].some((row) => row.textContent.includes('guide'))",
        "展开 docs 目录",
      );
      // 再按路径筛小范围：虚拟列表只渲染可见行，筛选后目标行一定在。
      await d.typeInto("#files-search", "docs/");
      await d.until(
        "[...document.querySelectorAll('.file-tree-row')].some((row) => row.textContent.trim().startsWith('link'))",
        "筛出符号链接行",
      );
      // 菜单一次只开一个：先把符号链接的灰显原因记下来，再核对特殊文件那一行。
      await rightClickRow(d, "link");
      await d.evaluate(
        `window.__entrySymlinkMenu = [...document.querySelectorAll('[role="menuitem"][aria-disabled="true"]')].map((node) => (node.getAttribute('aria-label') || '') + '：' + (node.getAttribute('title') || '')).join(' | ')`,
      );
      // 关菜单并把焦点放回筛选框，再用 Esc 清空筛选词，然后重新筛出 socket。
      await d.click("#files-search");
      await d.until("!document.querySelector('[role=\"menu\"]')", "菜单关闭");
      await d.press("Escape");
      await d.until("document.querySelector('#files-search').value === ''", "筛选清空");
      await d.typeInto("#files-search", "socket");
      await d.until(
        "[...document.querySelectorAll('.file-tree-row')].some((row) => row.textContent.includes('socket'))",
        "筛出特殊文件行",
      );
      await rightClickRow(d, "socket");
    },
    check: `(() => {
      const labels = ['重命名或移动…', '复制到…', '删除…'];
      const rows = [...document.querySelectorAll('[role="menuitem"]')];
      const find = (label) => rows.find((node) => (node.getAttribute('aria-label') || '') === label);
      const special = labels.every((label) => {
        const node = find(label);
        return Boolean(node) && node.getAttribute('aria-disabled') === 'true' && (node.getAttribute('title') || '').includes('特殊文件');
      });
      const symlinkMenu = window.__entrySymlinkMenu || '';
      const symlink = labels.every((label) => symlinkMenu.includes(label + '：') && symlinkMenu.includes('符号链接'));
      return special && symlink;
    })()`,
    detail: `(() => {
      const special = [...document.querySelectorAll('[role="menuitem"][aria-disabled="true"]')].map((node) => node.getAttribute('aria-label') + '：' + (node.getAttribute('title') || '')).join(' | ');
      return '特殊文件：' + special + '｜符号链接：' + (window.__entrySymlinkMenu || '');
    })()`,
  },
  {
    name: "文件视图：回收站不可用时保留文件并说明原因",
    url: "/?entry=trash",
    steps: async (d) => {
      await openFilesView(d);
      await deleteReadmeFlow(d);
      await d.until("(document.querySelector('.confirm-body .callout.error')?.textContent || '').includes('回收站')", "回收站失败原因出现");
    },
    check: `(() => {
      const error = document.querySelector('.confirm-body .callout.error');
      const rows = [...document.querySelectorAll('.file-tree-row')];
      return Boolean(error) && (error.textContent || '').includes('回收站')
        && rows.some((row) => row.textContent.includes('README.md'))
        && Boolean(document.querySelector('[data-modal-impact="entry-delete"]'));
    })()`,
    detail: `(() => {
      const error = (document.querySelector('.confirm-body .callout.error')?.textContent || '').trim();
      return '原因：' + error + '（mock 场景，不是真实系统回收站）';
    })()`,
  },
  {
    name: "文件视图：过期结果不写入目录树",
    url: "/?entry=stale",
    steps: async (d) => {
      await openFilesView(d);
      await createFileFlow(d, "notes.md");
      await d.until("(document.querySelector('[data-entry-error]')?.textContent || '').includes('代次过期')", "过期原因出现");
    },
    check: `(() => {
      const error = document.querySelector('[data-entry-error]');
      const input = document.querySelector('#entry-name');
      const rows = [...document.querySelectorAll('.file-tree-row')];
      return Boolean(error) && (error.textContent || '').includes('代次过期')
        && Boolean(input) && input.value === 'notes.md'
        && !rows.some((row) => row.textContent.includes('notes.md'));
    })()`,
    detail: `(() => {
      const error = (document.querySelector('[data-entry-error]')?.textContent || '').trim();
      return '原因：' + error + '｜目录树行数：' + document.querySelectorAll('.file-tree-row').length;
    })()`,
  },
  {
    name: "默认起始页",
    url: "/",
    ready: "Boolean(document.querySelector('.welcome-recent button'))",
    check: "document.querySelectorAll('.welcome-recent button').length === 5",
    detail: "document.querySelector('.welcome-recent-head, .welcome-head')?.textContent?.trim().slice(0, 60) || document.querySelectorAll('.welcome-recent button').length + ' 行渲染'",
  },
];

function chromePath() {
  const found = CHROME_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate));
  if (!found) throw new Error("找不到 Chrome/Edge，请用 CHROME_PATH 指定");
  return found;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function getJson(port, urlPath) {
  return new Promise((resolve, reject) => {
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
      .on("error", reject);
  });
}

async function main() {
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "twiglane-scenarios-"));
  const browser = spawn(
    chromePath(),
    ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"],
    { stdio: "ignore" },
  );
  let socket;
  try {
    let version;
    for (let attempt = 0; attempt < 60 && !version; attempt += 1) {
      try {
        version = await getJson(port, "/json/version");
      } catch {
        await pause(200);
      }
    }
    if (!version) throw new Error("无法连接 Chrome 调试端口");

    socket = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("CDP 连接失败")), { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    const events = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      } else if (message.method === "Runtime.exceptionThrown" || (message.method === "Runtime.consoleAPICalled" &&
        (message.params.type === "error" || (message.params.type === "warning" && message.params.args.some((arg) => String(arg.value).includes("[svelte]")))))) {
        events.push(message);
      }
    });
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    const evaluate = async (expression, sessionId) => {
      const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (reply.result.exceptionDetails) throw new Error(reply.result.exceptionDetails.text);
      return reply.result.result.value;
    };

    /**
     * 真实键盘/鼠标输入（CDP Input.*）：新场景要求「操作必须是真实 DOM 键鼠」，
     * 因此不用 element.click() 或直接改 value，而是发真实的按键与鼠标事件。
     */
    const MODIFIERS = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 };
    const NAMED_KEYS = {
      Enter: [13, "Enter"], Tab: [9, "Tab"], Escape: [27, "Escape"],
      ArrowDown: [40, "ArrowDown"], ArrowUp: [38, "ArrowUp"], ArrowLeft: [37, "ArrowLeft"], ArrowRight: [39, "ArrowRight"],
      " ": [32, "Space"], F3: [114, "F3"], F10: [121, "F10"],
      Home: [36, "Home"], End: [35, "End"], Delete: [46, "Delete"], PageUp: [33, "PageUp"], PageDown: [34, "PageDown"],
    };
    const mods = (list = []) => list.reduce((sum, name) => sum + (MODIFIERS[name] ?? 0), 0);
    const makeDriver = (sessionId) => {
      const press = async (name, list = []) => {
        const modifiers = mods(list);
        const [vk, code] = NAMED_KEYS[name]
          ?? (/^[0-9]$/.test(name)
            ? [48 + Number(name), "Digit" + name]
            : [name.toUpperCase().charCodeAt(0), "Key" + name.toUpperCase()]);
        const key = name === " " ? " " : name;
        const text = name === "Enter" ? "\r" : name === " " ? " " : null;
        await send("Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown", key, code, modifiers,
          windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
          ...(text ? { text } : {}),
        }, sessionId);
        await send("Input.dispatchKeyEvent", {
          type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        }, sessionId);
        await pause(140);
      };
      /**
       * 滚动并取点击坐标。界面开了平滑滚动：直接 scrollIntoView 后立刻量会量到滚动途中的位置，
       * 点下去就落到邻居身上（曾经点到分组标题）。所以先关掉平滑滚动、滚完再量，最后核对命中。
       */
      const pointOf = async (selector, index = 0) => {
        const scrolled = await evaluate(
          `(() => {
            document.documentElement.style.scrollBehavior = "auto";
            const el = [...document.querySelectorAll(${JSON.stringify(selector)})][${index}];
            if (!el) return false;
            el.scrollIntoView({ block: "center", behavior: "instant" });
            return true;
          })()`,
          sessionId,
        );
        if (!scrolled) return null;
        await pause(180);
        return evaluate(
          `(() => {
            const el = [...document.querySelectorAll(${JSON.stringify(selector)})][${index}];
            if (!el) return null;
            const r = el.getBoundingClientRect();
            // 中心点可能被吸顶标题盖住：逐个候选点做命中测试，取第一个真的落在元素上的点。
            const spots = [[0.5, 0.5], [0.5, 0.8], [0.5, 0.2], [0.2, 0.5], [0.8, 0.5]];
            for (const [fx, fy] of spots) {
              const x = Math.round(r.left + r.width * fx);
              const y = Math.round(r.top + r.height * fy);
              const hit = document.elementFromPoint(x, y);
              if (hit && (hit === el || el.contains(hit))) return { x, y, ok: true };
            }
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), ok: false };
          })()`,
          sessionId,
        );
      };
      const rectOf = async (selector, index = 0) => {
        let last = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          last = await pointOf(selector, index);
          if (!last) return null;
          if (last.ok) return last;
          await pause(220);
        }
        return last ? { x: last.x, y: last.y } : null;
      };
      const pressAt = async (point, list) => {
        const modifiers = mods(list);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1, modifiers }, sessionId);
        }
        await pause(160);
      };
      const click = async (selector, list = []) => {
        const point = await rectOf(selector, 0);
        if (!point) throw new Error("找不到可点击的元素： " + selector);
        await pressAt(point, list);
      };
      /** 从可见控件拖至目标宽度的指定位置。松手前可以验证插入提示、边缘滚动或按 Esc。 */
      const drag = async (selector, target, fraction, beforeDrop) => {
        const start = await rectOf(selector);
        const end = await evaluate(`(() => {
          const rect = document.querySelector(${JSON.stringify(target)})?.getBoundingClientRect();
          return rect && { x: rect.left + rect.width * ${fraction}, y: rect.top + rect.height / 2 };
        })()`, sessionId);
        if (!start || !end) throw new Error("找不到拖动端点 " + selector + " → " + target);
        const dispatch = (type, point, buttons) => send("Input.dispatchMouseEvent", {
          type, x: point.x, y: point.y, button: "left", buttons, clickCount: 1,
        }, sessionId);
        await dispatch("mousePressed", start, 1);
        try {
          await dispatch("mouseMoved", { x: (start.x + end.x) / 2, y: start.y }, 1);
          await dispatch("mouseMoved", end, 1);
          await beforeDrop();
        } finally {
          await dispatch("mouseReleased", end, 0);
        }
        await pause(120);
      };
      /** 第 index 个匹配元素的真实鼠标点击（虚拟列表里没有稳定的 nth-of-type）。 */
      const clickNth = async (selector, index, list = []) => {
        const point = await rectOf(selector, index);
        if (!point) throw new Error("找不到可点击的第 " + index + " 个元素： " + selector);
        await pressAt(point, list);
      };
      /** 真实右键：目录树与文件列表靠 contextmenu 打开菜单，坐标必须来自元素自身。 */
      const rightClick = async (selector, index = 0) => {
        const point = await rectOf(selector, index);
        if (!point) throw new Error("找不到可右键的第 " + index + " 个元素： " + selector);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "right", clickCount: 1 }, sessionId);
        }
        await pause(220);
      };
      /** 容器里不落在任何行上的空白处右键（例如目录树根目录菜单）：从底部往上找第一个空白点。 */
      const rightClickBlank = async (selector, rowSelector) => {
        const point = await evaluate(
          `(() => {
            const box = document.querySelector(${JSON.stringify(selector)});
            if (!box) return null;
            const r = box.getBoundingClientRect();
            for (let y = r.bottom - 8; y > r.top + 4; y -= 12) {
              const x = Math.round(r.left + r.width / 2);
              const hit = document.elementFromPoint(x, y);
              if (hit && box.contains(hit) && !hit.closest(${JSON.stringify(rowSelector)})) return { x, y: Math.round(y) };
            }
            return null;
          })()`,
          sessionId,
        );
        if (!point) throw new Error("找不到空白处：" + selector);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "right", clickCount: 1 }, sessionId);
        }
        await pause(220);
      };
      const typeInto = async (selector, value) => {
        await click(selector);
        await evaluate(`document.querySelector(${JSON.stringify(selector)})?.focus()`, sessionId);
        await send("Input.insertText", { text: value }, sessionId);
        await pause(180);
      };
      /** 往当前焦点输入文本（终端的真实输入目标是 xterm 的隐藏 textarea）。 */
      const typeText = async (value) => {
        await send("Input.insertText", { text: value }, sessionId);
        await pause(180);
      };
      /** 点一次再等条件成立；没成立就再点（真鼠标重复点击，不是直接改状态）。 */
      const clickUntil = async (selector, expression, label, tries = 4) => {
        for (let attempt = 0; attempt < tries; attempt += 1) {
          await click(selector);
          for (let wait = 0; wait < 12; wait += 1) {
            if (await evaluate(expression, sessionId)) return true;
            await pause(120);
          }
        }
        const tail = await evaluate("(document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 160)", sessionId);
        throw new Error("点击没有生效：" + label + "｜当前界面：" + tail);
      };
      const until = async (expression, label, attempts = 90) => {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          if (await evaluate(expression, sessionId)) return true;
          await pause(120);
        }
        const tail = await evaluate("(document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 160)", sessionId);
        throw new Error("等待超时：" + label + "｜当前界面：" + tail);
      };
      /** 真实滚轮：在元素可见区域里发 mouseWheel（差异滚动跟随只在用户真的滚动时生效）。 */
      const wheel = async (selector, deltaY) => {
        const point = await evaluate(
          `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 200)) }; })()`,
          sessionId,
        );
        if (!point) throw new Error("找不到可滚动的元素： " + selector);
        await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: point.x, y: point.y, deltaX: 0, deltaY }, sessionId);
        await pause(220);
      };
      return { press, click, clickNth, drag, rightClick, rightClickBlank, clickUntil, typeInto, typeText, until, wheel, evaluate: (expression) => evaluate(expression, sessionId), pause };
    };

    const onlyIndex = args.indexOf("--only");
    const only = onlyIndex >= 0 && args[onlyIndex + 1] ? args[onlyIndex + 1] : null;
    const results = [];
    // 首次打开要等 Vite 编译全部模块，机器繁忙时会超过单个场景的等待时限，让排在最前的场景误报超时。
    // 先用一次性页面编译完，再开始计时，场景自己的时限和断言不变。
    {
      const { result: context } = await send("Target.createBrowserContext", { disposeOnDetach: true });
      const { result: target } = await send("Target.createTarget", { url: base + "/", browserContextId: context.browserContextId });
      const { result: attached } = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      for (let attempt = 0; attempt < 600; attempt += 1) {
        if (await evaluate("!!document.querySelector('.shell')", attached.sessionId).catch(() => false)) break;
        await pause(200);
      }
      await send("Target.disposeBrowserContext", { browserContextId: context.browserContextId });
    }
    for (const scenario of SCENARIOS) {
      if (only && !scenario.name.includes(only)) continue;
      // 每个场景用独立的浏览器上下文：localStorage（例如已选业务项目）不会从上一个场景漏进来，
      // 场景结果只取决于自己的 URL 与步骤，--only 单跑与整套连跑一致。
      const { result: context } = await send("Target.createBrowserContext", { disposeOnDetach: true });
      const { result: created } = await send("Target.createTarget", { url: "about:blank", browserContextId: context.browserContextId });
      const { result: attached } = await send("Target.attachToTarget", { targetId: created.targetId, flatten: true });
      const sessionId = attached.sessionId;
      await send("Page.enable", {}, sessionId);
      await send("Runtime.enable", {}, sessionId);
      // 审查场景固定窗口尺寸（1280×840 / 900×600）：横向溢出与布局稳定都按真实窗口判定。
      if (scenario.viewport) {
        await send("Emulation.setDeviceMetricsOverride", { width: scenario.viewport.width, height: scenario.viewport.height, deviceScaleFactor: 1, mobile: false }, sessionId);
      }
      if (scenario.desktop) {
        // 模拟平台与上次打开的标签，仅验证浏览器内的预留布局，不能代表原生窗口行为。
        const windows = scenario.desktop.platform === "windows";
        await send("Emulation.setUserAgentOverride", {
          platform: windows ? "Win32" : "MacIntel",
          userAgent: "Mozilla/5.0 (" + (windows ? "Windows NT 10.0; Win64; x64" : "Macintosh; Intel Mac OS X 10_15_7") + ") AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36",
        }, sessionId);
        await send("Page.addScriptToEvaluateOnNewDocument", {
          source: `localStorage.setItem("twiglane.openTabs", JSON.stringify(${JSON.stringify(scenario.desktop.tabs)}))`,
        }, sessionId);
      }
      await send("Page.navigate", { url: base + scenario.url }, sessionId);

      let ready = false;
      let stepError = null;
      if (scenario.steps) {
        // 键鼠场景自己把流程走完；任何一步等不到条件就停在那一层并写明，不吞成「未就绪」。
        try {
          await scenario.steps(makeDriver(sessionId));
          ready = true;
        } catch (error) {
          stepError = error.message;
        }
      } else {
        for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
          try {
            ready = await evaluate(scenario.ready, sessionId);
          } catch {
            ready = false;
          }
          if (!ready) await pause(120);
        }
      }
      const runtimeFailure = scenario.strictRuntime && events.some((event) => event.sessionId === sessionId);
      const passed = ready && !runtimeFailure && Boolean(await evaluate(scenario.check, sessionId));
      let detail = stepError
        ? "(未就绪：" + stepError + ")"
        : ready
          ? await evaluate(scenario.detail, sessionId)
          : "(未就绪)";
      if (!passed) {
        // 渲染期异常会让整页变空：把它写进 detail，别让失败只剩一句「未就绪」。
        const thrown = events
          .filter((event) => event.method === "Runtime.exceptionThrown")
          .map((event) => String(event.params.exceptionDetails?.exception?.description ?? event.params.exceptionDetails?.text ?? ""));
        if (thrown.length > 0) detail = String(detail) + " ｜异常： " + thrown.join(" ").replace(/\s+/g, " ").slice(0, 220);
      }
      const errors = events
        .filter((event) => event.method === "Runtime.consoleAPICalled" && event.sessionId === sessionId)
        .map((event) => event.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "));
      if (runtimeFailure && errors.length) {
        const frames = events.flatMap((event) => event.params.stackTrace?.callFrames ?? [])
          .filter((frame) => frame.url.includes("/src/"))
          .map((frame) => frame.url.split("/src/").pop().split("?")[0] + "#" + frame.functionName);
        const source = frames.length ? " · " + [...new Set(frames)].slice(0, 4).join(" → ") : "";
        detail = (typeof detail === "string" ? detail : JSON.stringify(detail)) + " ｜运行时诊断 " + errors.join(" ").slice(0, 260) + source;
      }
      results.push({ name: scenario.name, url: scenario.url, passed, detail, errors });
      console.log((passed ? "PASS" : "FAIL") + "  " + scenario.name + "  " + JSON.stringify(detail));
      events.length = 0;
      await send("Target.closeTarget", { targetId: created.targetId });
      await send("Target.disposeBrowserContext", { browserContextId: context.browserContextId });
    }

    const failed = results.filter((item) => !item.passed);
    console.log("场景自检：" + (results.length - failed.length) + "/" + results.length + " 通过");
    if (failed.length > 0) process.exitCode = 1;
  } finally {
    socket?.close();
    browser.kill();
    await pause(400);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (error) {
      console.warn("临时 profile 未清理:", error.message);
    }
  }
}

main().catch((error) => {
  console.error("场景自检失败:", error.message);
  process.exit(1);
});
