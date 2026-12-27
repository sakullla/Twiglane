// 全页面图集（--pages）：经典布局与多仓工作台下的页面、弹窗和关键状态，供改动前后逐张对照。
// 由 baseline-shots.mjs 驱动。每一项都从全新的页面和空的 localStorage 开始，因此可以用 --views 单独复采。

/**
 * 工具栏单行与容器内部溢出检查，在页面里执行，返回问题列表。
 * 页面级 scrollWidth 测不到这两类问题：折行只改变高度，内层 overflow:hidden 会直接吞掉控件。
 * - toolbar-rows：登记的工具栏里，可见控件的垂直中心分成了多行。
 * - clipped-control：控件横向越出最近的 overflow:hidden/clip 容器，用户滚动也够不着。
 * - inner-scroll：登记为不该横向滚动的容器出现了横向滚动。
 */
const SINGLE_ROW_TOOLBARS = [".overview .tools", ".overview-head", ".diff-toolbar", ".wb-toolbar", ".review-head", ".titlebar"];
const NO_INLINE_SCROLL = [".modal-body", ".modal-foot", ".st-content", ".overview .tools", ".overview .rows", ".file-list", ".statusbar", ".composer", ".welcome", ".pane-head", ".file-tools"];
export const LAYOUT_PROBE = `(() => {
  const CONTROL = 'button, a[href], input, select, textarea, [role=button], [role=tab], [role=combobox]';
  const issues = [];
  const shown = (el) => {
    if (el.closest('[inert], [aria-hidden="true"], .sr-only')) return false;
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  // 从工具栏里弹出的菜单不占工具栏的行。
  const floating = (el, bar) => {
    for (let node = el; node && node !== bar; node = node.parentElement) {
      if (['absolute', 'fixed'].includes(getComputedStyle(node).position) && node.querySelector(CONTROL)) return true;
    }
    return false;
  };
  const name = (el) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.className || el.tagName)
    .toString().trim().replace(/\\s+/g, ' ').slice(0, 40);
  for (const selector of ${JSON.stringify(SINGLE_ROW_TOOLBARS)}) {
    for (const bar of document.querySelectorAll(selector)) {
      if (!shown(bar)) continue;
      const boxes = [...bar.querySelectorAll(CONTROL)].filter((el) => shown(el) && !floating(el, bar)).map((el) => el.getBoundingClientRect());
      if (boxes.length < 2) continue;
      const centers = boxes.map((r) => r.top + r.height / 2).sort((a, b) => a - b);
      const step = Math.min(...boxes.map((r) => r.height)) * 0.75;
      const rows = centers.reduce((count, y, i) => count + (i > 0 && y - centers[i - 1] > step ? 1 : 0), 1);
      if (rows > 1) issues.push({ kind: 'toolbar-rows', where: selector, detail: rows + ' 行，高 ' + Math.round(bar.getBoundingClientRect().height) + 'px' });
    }
  }
  for (const selector of ${JSON.stringify(NO_INLINE_SCROLL)}) {
    for (const box of document.querySelectorAll(selector)) {
      if (shown(box) && ['auto', 'scroll'].includes(getComputedStyle(box).overflowX) && box.scrollWidth > box.clientWidth + 1) {
        issues.push({ kind: 'inner-scroll', where: selector, detail: '超出 ' + (box.scrollWidth - box.clientWidth) + 'px' });
      }
    }
  }
  for (const el of document.querySelectorAll(CONTROL)) {
    if (!shown(el)) continue;
    const r = el.getBoundingClientRect();
    for (let box = el.parentElement; box && box !== document.body; box = box.parentElement) {
      const style = getComputedStyle(box);
      if (['auto', 'scroll'].includes(style.overflowX)) break;
      if (!['hidden', 'clip'].includes(style.overflowX)) continue;
      const outer = box.getBoundingClientRect();
      const cut = Math.max(outer.left - r.left, r.right - outer.right);
      if (cut > 4) { // 几像素的边缘裁切不影响辨认和点击
        issues.push({ kind: 'clipped-control', where: '.' + [...box.classList].slice(0, 2).join('.'), detail: name(el) + ' 被裁 ' + Math.round(cut) + 'px' });
        break;
      }
    }
  }
  return issues;
})()`;

const REVIEW = '.workbench-view[data-active="true"][data-view-scope="review"]';
const ACTIVE = '.workbench-view[data-active="true"]';
const PROJECT_ROWS = "document.querySelectorAll('.overview .location').length >= 12";

/** 任务弹窗按命令面板标题打开；第二项是弹窗标题节点，用来确认打开的是它而不是加载占位。 */
const COMMAND_DIALOGS = [
  ["dialog-stash", "临时保存", "#stash-modal-title"],
  ["dialog-branches", "分支与标签", '[data-task-modal="branch"]'],
  ["dialog-branch-create", "新建分支", "#branch-name"],
  ["dialog-remotes", "远程", '[data-task-modal="remote"]'],
  ["dialog-scope", "本次提交范围", "#scope-modal-title"],
  ["dialog-compare", "对比分支或标签…", "#compare-modal-title"],
  ["dialog-patch", "补丁导出与应用…", "#patch-modal-title"],
  ["dialog-bisect", "二分排查…", "#bisect-modal-title"],
  ["dialog-reset", "重置当前分支…", "#reset-modal-title"],
  ["dialog-clean", "清理未跟踪文件…", "#clean-modal-title"],
  ["dialog-undo", "撤销上一步操作…", "#quick-undo-title"],
  ["dialog-recovery", "撤销与恢复…", "#discard-backups-title"],
  ["dialog-reflog", "操作记录…", "#reflog-title"],
  ["dialog-ignore-rules", "忽略规则…", "#ignore-rules-title"],
  ["dialog-force-push", "强制推送（安全）…", "#force-push-title"],
  ["dialog-shortcuts", "快捷键一览", "#shortcut-help-title"],
  ["dialog-git-config", "Git 配置…", "#settings-modal-title"],
  ["dialog-clone", "克隆仓库", "#repo-dialog-title"],
  ["dialog-remote-open", "打开远端仓库", "#remote-open-title"],
];

/** 逐页采集。ctx 由 baseline-shots.mjs 提供 CDP 包装；layout 为 classic 或 workbench。 */
export function pageViews(ctx) {
  const { ready, pointer, command, evaluate, type, rightClick } = ctx;
  const enter = async () => {
    await ready("!!document.querySelector('.welcome-recent button')", "起始页");
    await pointer(".welcome-recent button");
    await ready(`!!document.querySelector('${ACTIVE} .file-row')`, "改动列表");
  };
  const view = async (id, loaded) => {
    await pointer(`[data-view="${id}"]`);
    await ready(loaded, "视图 " + id);
  };
  const review = () => ready(`!!document.querySelector('${REVIEW} [data-diff-row]') && !!document.querySelector('.review-completion')`, "审查净差异");
  const overview = async () => {
    await ready("!!document.querySelector('.repo-tab-overview')", "总览标签");
    await pointer(".repo-tab-overview");
    await ready("!!document.querySelector('.entry[data-project]')", "可用项目");
    if (!await evaluate("!!document.querySelector('.entry[data-project][aria-current]')")) await pointer(".entry[data-project]");
    await ready(PROJECT_ROWS, "项目仓库");
  };
  const page = (name, params, state, run) => ({ name, params, state, run });

  const shared = [
    page("start", "", "起始页，有最近仓库", () => ready("!!document.querySelector('.welcome-recent button')", "最近仓库")),
    page("start-empty", "recent=empty", "起始页，没有最近仓库", () => ready("!!document.querySelector('[data-welcome-empty]')", "空起始页")),
    page("changes", "conflict=none", "改动与提交", enter),
    page("history", "conflict=none", "历史与提交详情", async () => {
      await enter();
      await view("history", `!!document.querySelector('${ACTIVE} .history-view[aria-busy=false] .history-row[role=option]')`);
      await pointer(ACTIVE + " .history-row[role=option]");
      await ready(`!!document.querySelector('${ACTIVE} .commit-files .file-row') && !!document.querySelector('${ACTIVE} [data-diff-row]')`, "提交详情");
    }),
    page("files", "conflict=none", "文件树与内容", async () => {
      await enter();
      await view("files", `!!document.querySelector('${ACTIVE} .files-view .file-tree-row')`);
      await evaluate(`[...document.querySelectorAll('${ACTIVE} .file-tree-row')].find((row) => row.textContent.includes('README.md'))?.setAttribute('data-shot-row', ''); true`);
      await pointer("[data-shot-row]");
      await ready(`!!document.querySelector('${ACTIVE} .markdown-preview .md-body')`, "文档正文");
    }),
    page("tags", "conflict=none", "标签列表与详情", async () => {
      await enter();
      await view("tags", "!!document.querySelector('[data-tag-row]')");
      await pointer("[data-tag-row]");
      await ready(`!document.querySelector('${ACTIVE} [aria-busy="true"]')`, "标签详情");
    }),
    page("review", "cliora=1", "审查工作台", review),
    page("review-unknown", "cliora=1&return=unknown", "返回后工作区状态未知", async () => {
      await review();
      await pointer('.review-completion [data-completion-action="return"]');
      await ready("!!document.querySelector('.review-completion-item[data-status=\"return\"]:not([data-tone=\"info\"])')", "返回结果");
    }),
    page("review-failed", "cliora=1&feedback=fail", "送审失败", async () => {
      await review();
      await ctx.comment("交接失败时这条意见不能丢。");
      await pointer('.review-completion [data-completion-action="feedback"]');
      await ready("!!document.querySelector('.review-completion-item[data-status=\"handoff\"][data-tone=\"error\"]')", "送审失败");
    }),
    page("review-details", "cliora=1", "审查详情", async () => {
      await review();
      await pointer(".review-completion .review-details-btn");
      await ready("!!document.querySelector('#review-head-details dl')", "审查详情");
    }),
    page("merge", "conflict=none", "合并前检查", async () => {
      await enter();
      await command("分支合并", "#merge-modal-title");
      await ready("!!document.querySelector('.merge-check[aria-busy=false] .merge-verdict:not(.idle)')", "合并检查完成");
    }),
    ...[["merge-unknown", "mergeCheck=unknown", "合并前检查，无法预测冲突"], ["merge-failed", "mergeCheck=fail", "合并前检查失败"], ["merge-dirty", "dirty=1", "合并前有未提交改动"]].map(([name, params, state]) => page(name, "conflict=none&" + params, state, async () => {
      await enter();
      await command("分支合并", "#merge-modal-title");
      await ready("!!document.querySelector('.merge-check[aria-busy=false] .merge-verdict:not(.idle)')", state);
    })),
    page("merge-conflict-focus", "merge=conflict", "解决合并冲突，收起文件列表", async () => {
      await enter();
      await pointer(".merge-banner button, .merge-banner");
      await ready("!!document.querySelector('.cr-actions')", "逐处解决");
      await pointer(".mp-toggle-files");
      await ready("!!document.querySelector('.mp-toggle-files .count.danger')", "未解决冲突数");
    }),
    page("merge-conflict", "merge=conflict", "解决合并冲突", async () => {
      await enter();
      await pointer(".merge-banner button, .merge-banner");
      await ready("!!document.querySelector('.cr-actions')", "逐处解决");
    }),
    page("settings", "conflict=none", "设置", async () => {
      await enter();
      await command("设置", "#settings-modal-title");
    }),
    page("palette", "conflict=none", "命令面板", async () => {
      await enter();
      await pointer(".titlebar-palette");
      await ready("!!document.querySelector('.palette-item')", "命令列表");
    }),
    page("terminal", "conflict=none", "底部终端", async () => {
      await enter();
      await pointer("[data-terminal-toggle]");
      await ready("!!document.querySelector('.terminal-group.active .xterm-screen')", "终端就绪");
    }),
    page("branch-switcher", "conflict=none", "分支切换弹层", async () => {
      await enter();
      await pointer(".branch-pill");
      await ready("!!document.querySelector('.popover .branch-row, .popover [role=option]')", "分支列表");
    }),
  ];

  const classic = [
    page("project-manager", "projects=1", "项目管理", async () => {
      await ready("!!document.querySelector('[aria-label=\"业务项目\"]')", "项目入口");
      await pointer('[aria-label="业务项目"]');
      await ready("!!document.querySelector('.popover .select-menu-action')", "管理项目");
      await pointer(".popover .select-menu-action");
      await ready("!!document.querySelector('[data-workspace-manager]')", "项目管理");
    }),
    page("project-overview", "projects=1", "项目管理弹窗中的仓库总览", async () => {
      await ready("!!document.querySelector('[aria-label=\"业务项目\"]')", "项目入口");
      await pointer('[aria-label="业务项目"]');
      await ready("!!document.querySelector('.popover .select-menu-action')", "管理项目");
      await pointer(".popover .select-menu-action");
      await ready("[...document.querySelectorAll('[data-workspace-manager] button')].some((el) => el.textContent.includes('总览与同步'))", "总览入口");
      await evaluate("[...document.querySelectorAll('[data-workspace-manager] button')].find((el) => el.textContent.includes('总览与同步')).setAttribute('data-shot-row', ''); true");
      await pointer("[data-shot-row]");
      await ready(PROJECT_ROWS + " && !document.querySelector('[data-overview-status]')?.textContent", "弹窗总览");
    }),
    ...COMMAND_DIALOGS.map(([name, text, title]) => page(name, "conflict=none", "弹窗：" + text, async () => {
      await enter();
      await command(text, title);
    })),
    page("dialog-change-request", "conflict=none&changeRequests=on", "弹窗：创建合并请求", async () => {
      await enter();
      await pointer('[aria-label^="当前分支 "]');
      await ready("!!document.querySelector('[data-create-change-request]')", "创建入口");
      await pointer("[data-create-change-request]");
      await ready("!!document.querySelector('.cr-file-list button')", "净差异");
    }),
    page("dialog-discard", "conflict=none", "确认框：放弃修改", async () => {
      await enter();
      await rightClick(ACTIVE + " .file-row");
      await ready("!!document.querySelector('.context-item.danger')", "文件菜单");
      await pointer(".context-item.danger");
      await ready("!!document.querySelector('#discard-title')", "放弃确认");
    }),
    page("dialog-rebase", "conflict=none&historyMenuMode=flat", "弹窗：交互式变基", async () => {
      await enter();
      await view("history", `!!document.querySelector('${ACTIVE} .history-view[aria-busy=false] .history-row[role=option]')`);
      await evaluate(`document.querySelectorAll('${ACTIVE} .history-row[role=option]')[2]?.setAttribute('data-shot-row', ''); true`);
      await rightClick("[data-shot-row]");
      await ready("!!document.querySelector('.context-item')", "提交菜单");
      await ctx.menuItem("交互式变基");
      await ready("!!document.querySelector('#interactive-rebase-title')", "交互式变基");
    }),
    page("activity-log", "conflict=none&activity=failure", "活动日志", async () => {
      await enter();
      await ready("!!document.querySelector('[data-activity-log-toggle]')", "失败提示");
      await pointer("[data-activity-log-toggle]");
      await ready("!!document.querySelector('[data-activity-status=error]')", "失败记录");
    }),
  ];

  const workbench = [
    page("overview", "projects=1", "多仓总览，60 个成员", overview),
    page("tabs", "projects=1&conflict=none", "同名仓库标签", async () => {
      const alpha = "[...document.querySelectorAll('.welcome-recent button')].find((el) => el.textContent.includes('alpha'))";
      await ready("!!" + alpha, "最近仓库");
      await evaluate(alpha + ".setAttribute('data-shot-row', ''); true");
      await pointer("[data-shot-row]");
      await ready(`!!document.querySelector('${ACTIVE} .file-row')`, "改动列表");
      await overview();
      const beta = '.overview .location input[aria-label*="/work/beta/demo"]:enabled';
      await ready(`!!document.querySelector(${JSON.stringify(beta)})`, "同名仓库");
      await pointer(beta);
      await pointer("[data-overview-open-tabs]");
      await ready("document.querySelectorAll('.repo-tab-main').length === 2", "已打开标签");
      await pointer(".repo-tab-main");
      await ready(`!!document.querySelector('${ACTIVE} .file-row')`, "改动列表");
    }),
    page("overview-display", "projects=1", "多仓总览，显示菜单", async () => {
      await overview();
      await ready("!document.querySelector('[data-overview-status]')?.textContent", "总览读取完成");
      await pointer("[data-overview-display]");
      await ready("!!document.querySelector('.context-menu[aria-label=\"显示\"]')", "显示菜单");
    }),
    page("overview-details", "projects=1", "多仓总览，展开详情", async () => {
      await overview();
      // 点名称而不是整行中点：状态读完后中点落在分支名上，会变成按分支筛选。
      await pointer(".overview .location .inspect .identity strong");
      await ready("!!document.querySelector('.overview [aria-label^=\"仓库详情\"]') && !document.querySelector('.overview').innerText.includes('正在读取详情')", "仓库详情");
    }),
    page("reading-focus", "conflict=none", "专注阅读", async () => {
      await enter();
      await pointer("[data-workbench-toolbar] [data-pane-tools]");
      await ready("!!document.querySelector('.context-item')", "更多菜单");
      await ctx.menuItem("专注阅读");
      await ready("!!document.querySelector('[data-reading-toggle]')", "专注阅读");
    }),
    page("overview-selected", "projects=1&batch=many", "多仓总览，已勾选两项", async () => {
      await overview();
      for (const path of ["/work/beta/demo", "service-04"]) {
        const box = `.overview .location input[aria-label*="${path}"]:enabled`;
        await ready(`!!document.querySelector(${JSON.stringify(box)})`, path);
        await pointer(box);
      }
      await ready("document.querySelectorAll('.overview .location input:checked').length === 2", "已勾选");
    }),
  ];
  const named = (prefix, list) => list.map((item) => ({ ...item, view: prefix + "-" + item.name, layout: prefix }));
  return [...named("classic", [...shared, ...classic]), ...named("workbench", [...workbench, ...shared])];
}

/** 等加载提示消失再截图。始终忙碌的状态会超时，结果写进 manifest，不冒充已完成的画面。 */
export const SETTLED = `!document.querySelector('.modal-card [aria-busy="true"], ${ACTIVE} [aria-busy="true"], .modal-body .spinner, .skeleton')
  && !/正在(读取|加载|检查)/.test((document.querySelector('.modal-card') ?? document.querySelector('${ACTIVE}') ?? document.body).innerText)`;
