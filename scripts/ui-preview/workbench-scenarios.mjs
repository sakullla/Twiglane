// 使用 check-scenarios 的 CDP 驱动。页面内只测量，输入与点击交给浏览器派发。
const narrow = { width: 900, height: 600 };
const wide = { width: 1280, height: 840 };
const node = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const present = (d, selector, label) => d.until(`Boolean(${node(selector)}?.offsetWidth)`, label);
const active = ".workbench-view[data-active=true]";
const tools = "[data-workbench-toolbar] [data-pane-tools]";
const fileRow = active + " .file-row";

// 容器自己没有滚动条时，内层 overflow:hidden 仍可能裁掉关键操作。
// 先于驱动的自动滚动检查四边，并核对点击落点。
async function reachable(d, ...selectors) {
  for (const selector of selectors) {
    const status = await d.evaluate(`(() => {
      const el = ${node(selector)};
      if (!el) return "未渲染";
      const { x, y, width, height, right, bottom } = el.getBoundingClientRect();
      // 有值的输入框右侧有清空按钮，只探测可编辑的正文范围。
      const style = getComputedStyle(el);
      const inset = (padding) => Math.min(width / 2, el.matches("input") ? Math.max(7, parseFloat(padding) + 3) : 7);
      const exposed = [x + inset(style.paddingLeft), right - inset(style.paddingRight)].every(at =>
        el.contains(document.elementFromPoint(at, y + height / 2)));
      return width && height && x >= -1 && y >= -1 && right <= innerWidth + 1 && bottom <= innerHeight + 1 && exposed
        ? null : { x, y, width, height, exposed };
    })()`);
    if (status) throw new Error(selector + " 无法直接操作 " + JSON.stringify(status));
  }
}

async function enter(d) {
  await d.until(`!!${node(".welcome-recent button")}`, "显示最近仓库", 220);
  await d.click(".welcome-recent button");
  await present(d, "[data-workbench-toolbar]", "常驻工作台工具栏");
  await present(d, fileRow, "改动列表");
}

async function menuItem(d, text) {
  const item = `[...document.querySelectorAll('.context-menu .context-item')].find(el => el.getAttribute('aria-label') === ${JSON.stringify(text)})`;
  await d.until(`!!${item}`, "菜单项 " + text);
  await d.evaluate(`${item}.setAttribute("data-scenario-item", ""); true`);
  await d.click("[data-scenario-item]");
}

async function view(d, id) {
  await d.click('[data-workbench-toolbar] [data-view="' + id + '"]');
  await present(d, active + '[data-view-scope="' + id + '"]', "切换到 " + id);
}

function scene(name, steps, { theme = "light", viewport = narrow, params = "conflict=none" } = {}) {
  return {
    name: "工作台：" + name,
    url: "/?experimentalWorkbench=on&theme=" + theme + "&" + params,
    viewport,
    steps,
    strictRuntime: true,
    check: "document.documentElement.scrollWidth <= innerWidth + 1 && document.documentElement.scrollHeight <= innerHeight + 1",
    detail: `({
      theme: document.documentElement.dataset.theme, width: innerWidth,
      view: document.querySelector('.workbench-view[data-active=true]')?.dataset.viewScope,
      focus: document.activeElement?.getAttribute('aria-label') || document.activeElement?.id || document.activeElement?.tagName,
      overflow: document.documentElement.scrollWidth - innerWidth
    })`,
  };
}

function tabStripScene(platform, viewport, theme) {
  const tabs = ["C:/Users/dev/project/twiglane", "/work/alpha/demo", "/work/beta/demo",
    ...Array.from({ length: 12 }, (_, i) => "/work/service-" + i)];
  const scenario = scene(`标题栏 ${platform} ${viewport.width} 多标签下的同名检出和恢复`, async (d) => {
    await present(d, `[data-repo-tabbar][data-platform="${platform}"] [data-repo-tab-overflow]`, "恢复多仓标签");
    const slots = `document.querySelectorAll(".repo-tab-main").length`;
    const current = ".repo-tab-shell[data-active] .repo-tab-main";
    await d.until(`${slots} === ${tabs.length}`, "已载入全部标签");
    const bounds = platform === "windows"
      ? 'document.querySelector(".titlebar-window-controls")?.getBoundingClientRect().left === innerWidth - 138'
      : 'document.querySelector(".titlebar-context")?.getBoundingClientRect().left >= 78';
    await d.until(bounds, "系统窗口按钮区域");
    await reachable(d, ".repo-tab-overview", "[data-repo-tab-add]", "[data-repo-tab-overflow]", ".titlebar-palette", ".titlebar-settings");
    await d.until(`(() => {
      const shown = [...document.querySelectorAll(".repo-tab-main")].filter(tab => tab.querySelector(".repo-tab-name").textContent === "demo");
      const texts = shown.map(tab => {
        const hint = tab.querySelector("[data-tab-hint]");
        return hint?.offsetWidth > 20 && hint.lastElementChild.offsetWidth > 0 ? hint.textContent : "";
      });
      return texts.length === 2 && texts.every(Boolean) && texts[0] !== texts[1];
    })()`, "同名标签不悬停也能区分");
    await d.click("[data-repo-tab-overflow]");
    const input = '[aria-label="已打开的仓库标签"] input[role=combobox]';
    await present(d, input + ":focus", "自动定位筛选框");
    await d.typeText("demo beta");
    await d.until("document.querySelectorAll('.repo-overflow-row').length === 1 && document.querySelector('.repo-overflow-sub').textContent.includes('/beta/demo')", "按目录区分同名检出");
    await d.press("Enter");
    await present(d, current + '[data-tab-index="2"]', "打开正确的同名检出");
    await present(d, ".file-list", "工作区已加载");
    await reachable(d, current);
    await d.click(current);
    await d.press("End");
    await present(d, '[data-tab-index="14"]:focus', "聚焦最末项");
    await d.press("Delete");
    await d.until(`${slots} === 14 && !!${node('[data-tab-index="13"]:focus')}`, "关闭非活动标签后焦点退到相邻项");
    await present(d, current + '[data-tab-index="2"]', "保留原工作区");
    await d.click("[data-repo-tab-reopen]");
    await d.until(`${slots} === 15 && ${node(current)}?.innerText.includes("service-11")`, "重新打开最近关闭的标签");
    await reachable(d, current, ".titlebar-settings");
    await present(d, current + ":focus", "恢复后键盘落在新打开的标签");
    const mod = platform === "windows" ? "Ctrl" : "Meta";
    await d.press("0", [mod]);
    await present(d, "[data-overview-search]:focus", "快捷键切换到总览");
    await d.press("ArrowDown");
    await present(d, ".inspect:focus", "总览键盘定位首个仓库");
    await d.press("0", [mod]);
    await present(d, current + ":focus", "快捷键返回原仓库");
    await d.click(".titlebar-palette");
    await present(d, "#palette-input:focus", "命令输入框定位");
    await d.typeText("查找已打开");
    await d.press("Enter");
    await present(d, input + ":focus", "命令面板把焦点交给标签筛选框");
    await d.typeText("demo beta");
    await d.until("document.querySelectorAll('.repo-overflow-row').length === 1", "键盘连续筛选");
    await d.press("Escape");
    await d.press("Escape");
    await present(d, "[data-repo-tab-overflow]:focus", "关闭筛选后回到列表入口");
    await d.until(`${node(".titlebar-palette-label")}.scrollWidth <= ${node(".titlebar-palette-label")}.clientWidth + 1`, "命令入口没有截字");
  }, { viewport, theme, params: "projects=1&conflict=none&titlebarNavigation=on" });
  return { ...scenario, desktop: { platform, tabs } };
}

export function workbenchScenarios(clickText) {
  return [
    tabStripScene("windows", narrow, "light"),
    tabStripScene("macos", wide, "dark"),
    {
      ...scene("仓库标签拖排、边缘滚动、取消与键盘保留当前检出", async (d) => {
        const strip = ".repo-tablist";
        const active = '[data-repo-tab="/work/twiglane"][data-active]';
        const moving = '[data-repo-tab="/work/demo-1"] .repo-tab-main';
        const index = `Number(${node(moving)}?.dataset.tabIndex)`;
        const saved = 'JSON.parse(localStorage.getItem("twiglane.openTabs")).indexOf("/work/demo-1")';
        await present(d, moving, "恢复标签清单");
        await d.click('[data-tab-index="0"]');
        await present(d, active, "打开第一个仓库");
        await present(d, fileRow, "改动就绪");
        await d.drag(moving, '[data-tab-index="0"]', .2, async () => {
          await present(d, '[data-insert=before]', "插入到最前的提示");
          await d.press("Escape");
          await d.until(`!${node("[data-lifted]")}`, "取消拖动");
        });
        await d.until(`${index} === 1 && ${saved} === 1 && !!${node(active)}`, "取消没有改顺序或切仓");
        const initialScroll = await d.evaluate(`${node(strip)}.scrollLeft`);
        await d.drag(moving, strip, .99, async () => {
          await d.until(`${node(strip)}.scrollLeft > ${initialScroll} + 100`, "拖动到右侧自动滚动");
          await d.press("Escape");
        });
        await d.until(`Math.abs(${node(strip)}.scrollLeft - ${initialScroll}) < 1 && ${index} === 1 && !!${node(active)}`, "取消恢复原阅读位置");
        await d.drag(moving, strip, .99, async () => {
          await d.until(`${node(strip)}.scrollLeft + ${node(strip)}.clientWidth >= ${node(strip)}.scrollWidth - 1`, "边缘拖动自动滚到末尾");
          await present(d, '[data-insert=after]', "插入到末尾的提示");
        });
        await d.until(`${index} === 14 && ${saved} === 14 && !!${node(active)}`, "移动到末尾并保存，仍在原仓库");
        await present(d, moving + ":focus", "焦点跟随移动的标签");
        await reachable(d, moving);
        await d.press("Home", ["Shift"]);
        await d.until(`${index} === 0 && ${saved} === 0 && !!${node(active)}`, "键盘移到开头");
        await d.press("ArrowRight", ["Shift"]);
        await d.until(`${index} === 1 && ${saved} === 1 && !!${node(active)}`, "键盘右移且未切仓");
        await d.press("Enter");
        await present(d, '[data-repo-tab="/work/demo-1"][data-active]', "回车才激活新仓库");
      }),
      desktop: { platform: "macos", tabs: ["/work/twiglane", ...Array.from({ length: 14 }, (_, i) => "/work/demo-" + (i + 1))] },
    },

    scene("工作区三种模式隔离起点、目录与键盘提交", async (d) => {
      await enter(d);
      await d.click(".titlebar-palette");
      await present(d, "#palette-input:focus", "搜索新建工作区");
      await d.typeText("新建工作区");
      await d.press("Enter");
      await present(d, "#branch-name:focus", "首次载入分支窗口聚焦名称");
      const action = 'button[form="branch-create-form"]';
      const toggle = ".branch-destination .switch";
      await d.until(`!${node('[data-task-modal="branch"]')}.getAnimations().some(a => a.playState === "running")`, "分支窗口进场结束");
      const top = await d.evaluate(`${node(toggle)}.getBoundingClientRect().top`);
      await d.typeText("main");
      await present(d, "#branch-name-error", "分支重名提示");
      await d.until(`${node(action)}.disabled && ${node("#branch-name-error")}.textContent.includes("main")`, "阻止创建重名分支");
      await d.typeText("-docs");
      await d.until(`!${node(action)}.disabled && ${node("#branch-worktree-dir")}.value.endsWith("-main-docs")`, "目录随名称生成");
      await d.click('[data-worktree-mode="new-branch"]');
      await d.press("ArrowRight");
      await present(d, '[data-worktree-mode="existing-branch"]:focus', "键盘检出已有分支");
      await d.until(`${node("#branch-worktree-dir")}.value.endsWith("-main") && !${node("#branch-name")}`, "检出第一个空闲分支");
      await d.press("End");
      await d.click('.branch-base button[aria-label="游离提交的目标"]');
      await present(d, ".branch-base [role=combobox]:focus", "目标提交可输入");
      await d.typeText("deadbeef");
      await d.press("Enter");
      await d.until(`${node("#branch-worktree-dir")}.value.endsWith("-deadbeef")`, "游离提交保留自定义起点");
      await reachable(d, ".branch-base button", "#branch-worktree-dir", action);
      await d.click(toggle);
      await present(d, "#branch-name", "返回普通分支");
      await d.until(`${node("#branch-name")}.value === "main-docs" && ${node(".branch-base button")}.dataset.value === ""`, "新分支仍以当前分支为起点");
      const after = await d.evaluate(`${node(toggle)}.getBoundingClientRect().top`);
      if (Math.abs(top - after) >= 1) throw new Error(`工作区开关从 ${top} 移动到 ${after}`);
      await d.click("#branch-name");
      await d.press("Enter");
      await d.until(`!${node("[data-branch-create]")} && ${node(".wb-toolbar .branch-pill")}?.textContent.includes("main-docs")`, "表单回车创建并切到新分支");
    }),

    scene("窄窗选择行与专注阅读逐层退出", async (d) => {
      await enter(d);
      await present(d, active + " .diff-more-btn", "可选行差异");
      await d.until(`${node(".workspace")}?.dataset.objects === 'hidden' && ${node(active + " .diff")}?.clientWidth > 500`, "默认收起 Git 侧栏");
      await reachable(d, ".wb-sidebar-toggle", "[data-sync-action=fetch]", ".composer-commit", tools);
      await d.until(`!${node("[data-reading-toggle]")}`, "状态栏平时没有专注入口");
      await d.click(tools);
      await menuItem(d, "专注阅读");
      await present(d, ".workspace[data-reading-focus=changes]", "放大改动");
      await d.click(active + " .diff-more-btn");
      await present(d, ".popover [role=option]", "差异更多菜单");
      await d.click('.popover [data-tool="pick-lines"]');
      await present(d, "[data-line-pick]", "可选择的增删行");
      await d.click("[data-line-pick]");
      await present(d, "[data-line-pick][aria-pressed=true]", "单行已选中");
      await reachable(d, '[aria-label="暂存选中行"]', '[aria-label="放弃选中行"]');
      await d.until(`!${node(".hunk-actions button")}?.offsetWidth`, "选择行期间整块操作已收起");
      await d.press("Escape");
      await d.until(`!${node(".diff-pick-actions")} && !!${node(".workspace[data-reading-focus]")}`, "第一次 Esc 只退出选行");
      await present(d, ".diff-scroll:focus", "选行按钮消失后键盘留在正文");
      await d.press("Escape");
      await present(d, ".workspace[data-sidebar=visible][data-objects=hidden] .file-list", "还原原先栏宽");
      await d.click(tools);
      await menuItem(d, "专注阅读");
      await present(d, "[data-reading-toggle]", "专注期间状态栏提供退出");
      await reachable(d, "[data-reading-toggle]");
      await d.click("[data-reading-toggle]");
      await d.until(`!${node(".workspace[data-reading-focus]")} && !!${node(tools + ":focus")}`, "退出后焦点回到入口");
    }),

    scene("提交与差异收起的入口键盘可达，选项与原因仍直接可见", async (d) => {
      await enter(d);
      const menu = ".composer-more-menu";
      await d.evaluate(`${node(".composer-more")}.focus()`);
      await d.press("Enter");
      await present(d, menu + " [data-commit-options-toggle]", "键盘打开提交更多");
      await d.until(`${node(menu)}.contains(document.activeElement)`, "焦点进入菜单");
      await d.until(`(() => { const r = ${node(menu)}.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; })()`, "菜单在 900×600 内完整显示");
      await d.evaluate(`${node(menu + " [data-commit-options-toggle]")}.focus()`);
      await d.press("Enter");
      await d.click("[data-commit-opt-signoff]");
      await d.click("[data-commit-opt-noverify]");
      await d.press("Escape");
      await d.until(`!${node("[data-commit-options-panel]")}`, "选项面板已收起");
      await reachable(d, "[data-commit-active-options]", "[data-commit-noverify-warning] button", ".composer-commit", ".composer-more");
      await present(d, "[data-commit-blocker]", "不能提交的原因直接可见");
      await d.evaluate(`${node(active + " .diff-more-btn")}.focus()`);
      await d.press("Enter");
      await present(d, '.popover [data-tool="pick-lines"]', "键盘打开差异更多");
      await d.press("Escape");
      await d.until(`!!${node(active + " .diff-more-btn:focus")}`, "焦点回到差异更多");
    }),

    scene("放大与隐藏列表时历史详情给出完整引用", async (d) => {
      await enter(d);
      await view(d, "history");
      const row = active + " .history-row[role=option]";
      await d.until(`!!${node(row + " [data-ref-pill]")}`, "列表行带引用");
      await d.click(row);
      await present(d, active + " .commit-head", "提交详情");
      const names = `[...document.querySelectorAll('${active} .commit-head [data-ref-pill]')].map(el => el.dataset.refPill)`;
      const total = `Number(${node(row + " [data-ref-more]")}?.textContent.replace("+", "") || 0) + document.querySelectorAll('${row}[aria-selected=true] [data-ref-pill]').length`;
      const expected = await d.evaluate(total);
      await d.click(active + " [data-history-focus-detail]");
      await d.until(`${names}.length >= ${expected} && ${names}.length > 0`, "放大后详情写出全部引用");
      await d.until(`[...document.querySelectorAll('${active} .commit-head [data-ref-pill]')].every(el => { const r = el.getBoundingClientRect(); return r.width && r.right <= innerWidth && r.bottom <= innerHeight; })`, "引用没有被裁出窗口");
    }),

    scene("长列表滚动、翻页与筛选后保持差异定位", async (d) => {
      await enter(d);
      const list = active + " .file-list";
      const selected = fileRow + "[aria-selected=true]";
      const path = node(selected) + '?.getAttribute("aria-label")';
      const diff = node(active + " .diff-path") + '?.title';
      const aligned = `!!${path} && ${diff}?.startsWith(${path})`;
      await d.wheel(list, 940);
      await d.until(`${node(list)}?.scrollTop > 500`, "滚动窗口离开首屏");
      const middle = await d.evaluate(`(() => {
        const rect = ${node(list)}.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          ?.closest(".file-row")?.getAttribute("aria-label");
      })()`);
      if (!middle) throw new Error("虚拟列表滚动后可视区空白");
      await d.click(fileRow + '[aria-label="' + middle + '"]');
      await d.until(`${aligned} && ${path} === ${JSON.stringify(middle)}`, "打开滚动位置的文件");
      await d.press("End");
      await d.until(`${aligned} && ${path} === 'src/list/row-2000.ts'`, "末项和差异同步");
      await d.press("PageUp");
      await d.until(`${aligned} && ${path} < 'src/list/row-2000.ts'`, "向上翻页");
      await reachable(d, selected);
      await d.press("Home");
      await d.until(`${aligned} && ${path} === 'src/list/row-0001.ts'`, "回到首项");
      await d.press("PageDown");
      await d.until(`${aligned} && ${path} > 'src/list/row-0002.ts'`, "向下翻页");
      await reachable(d, selected);
      const count = `document.querySelectorAll('${fileRow}').length`;
      await d.until(`${count} < 100`, "只挂载视口附近的文件");
      await d.typeInto("#file-search", "row-2000.ts");
      await d.until(`${count} === 1`, "只剩一个匹配项");
      await d.click(fileRow);
      await d.until(`${aligned} && ${path} === 'src/list/row-2000.ts'`, "由过滤结果重新定位到末项");
    }, { params: "conflict=none&changes=many" }),

    scene("深色宽窗批量操作可辨识并排除筛选外文件", async (d) => {
      await enter(d);
      await present(d, ".workspace[data-objects=visible] [data-workbench-sidebar]", "默认显示 Git 侧栏");
      await d.click(fileRow);
      await d.clickNth(fileRow, 1, ["Shift"]);
      await present(d, ".multi-stack .multi-file", "连续多选阅读");
      await d.until("document.querySelectorAll('.file-batch-actions').length === 1", "暂存等操作只保留一份");
      await d.typeInto("#file-search", "app.css");
      await d.until(`${node(".file-batch-scope")}?.textContent.includes("含筛选外 1 项")`, "明确隐藏的选项");
      await reachable(d, ".file-batch-scope button");
      await clickText(d, ".file-batch-scope button", "仅保留匹配项");
      await d.until(`!${node(".multi-stack")} && ${node(fileRow + "[aria-selected=true]")}?.getAttribute("aria-label").endsWith("app.css")`, "回到单文件");
    }, { theme: "dark", viewport: wide }),

    scene("全文搜索的可见命中、F3 定位和窄窗编辑保存", async (d) => {
      await enter(d);
      await view(d, "files");
      await present(d, '[aria-label="搜索文件内容"]', "搜索入口");
      await d.click('[aria-label="搜索文件内容"]');
      await d.typeInto("#file-content-search", "const");
      const hit = ".file-search-row.hit";
      await d.until(`${node(hit)}?.clientWidth > 140`, "虚拟命中行有可读宽度");
      await reachable(d, hit);
      await d.click(hit);
      await present(d, "[data-file-line].hit .file-match", "正文标出搜索内容");
      const first = await d.evaluate(`${node("#file-content-search")}.getAttribute('aria-activedescendant')`);
      await d.press("F3");
      await d.until(`${node("#file-content-search")}.getAttribute('aria-activedescendant') !== ${JSON.stringify(first)}
        && !!${node("[data-file-line].hit .file-match")}`, "跳到下一处命中");
      await d.click('[aria-label="编辑这个工作区文件"]');
      await present(d, ".text-editor-input", "编辑器");
      await d.typeInto(".text-editor-input", "/* browser */");
      await present(d, "[data-edit-save]:enabled", "可保存草稿");
      await reachable(d, "[data-edit-save]");
      await d.click("[data-edit-save]");
      await d.until(`${node("[data-edit-status]")}?.innerText.includes('已保存')`, "保存到模拟工作区");
      await present(d, ".text-editor-input:focus", "保存按钮禁用后仍可继续编辑");
    }, { theme: "dark" }),

    scene("快捷键分组纵向可读、组合键查询并直达自定义", async (d) => {
      await enter(d);
      await d.click(".titlebar-palette");
      await present(d, "#palette-input:focus", "输入命令");
      await d.typeText("快捷键一览");
      await d.press("Enter");
      await present(d, ".shortcut-help-search input:focus", "搜索快捷键");
      const list = node(".shortcut-sections");
      await d.until(`${list}.scrollWidth <= ${list}.clientWidth && ${list}.scrollHeight > ${list}.clientHeight`, "全部分类纵向滚动");
      await d.typeText("Ctrl+Shift+T");
      await d.until(`document.querySelectorAll('.shortcut-row').length === 1 && !!document.querySelector('[data-shortcut-id="workbench.reopen"]')`, "找到恢复仓库标签");
      await d.press("Escape");
      await d.press("Tab");
      await d.press("End");
      await d.until("document.activeElement?.innerText.includes('标签视图') && document.querySelectorAll('.shortcut-section').length === 1", "末尾分组可达");
      await clickText(d, ".modal-card button", "自定义快捷键");
      await present(d, '[aria-label="搜索快捷键命令"]:focus', "从帮助直接修改快捷键");
      await d.typeText("Cmd+0");
      await present(d, '[data-shortcut-command="workbench.overview"]', "查到总览快捷键");
    }),

    scene("命令面板键盘直达设置且不改工作台开关", async (d) => {
      await enter(d);
      await d.click(".titlebar-palette");
      await present(d, "#palette-input:focus", "命令输入框获取焦点");
      await d.typeText("多仓工作台设置");
      await d.until(`${node(".palette-item")}?.innerText.includes("多仓工作台设置")`, "匹配工作台设置");
      await d.press("Enter");
      const option = "[data-settings-experimental-workbench-toggle]";
      await present(d, option + ":checked:focus", "聚焦开启中的开关");
      await reachable(d, option);
      await d.press("Escape");
      await present(d, ".titlebar-palette:focus", "焦点回到命令入口");
    }),

    ...[[narrow, "light"], [wide, "dark"]].map(([viewport, theme]) =>
      scene(`总览工具栏单行、显示菜单与命令面板 ${viewport.width}`, async (d) => {
        await present(d, ".repo-tab-overview", "总览");
        await d.click(".repo-tab-overview");
        await present(d, ".entry[data-project]", "可用项目");
        if (!await d.evaluate(`!!${node(".entry[data-project][aria-current]")}`)) await d.click(".entry[data-project]");
        await d.until("document.querySelectorAll('.overview .location').length === 60", "加载 60 个仓库");
        const chip = '[data-filter-chip="conflict"]';
        await present(d, chip, "有冲突时显示筛选");
        const oneRow = `(() => {
          const bar = ${node(".overview .tools")};
          const boxes = [...bar.querySelectorAll("button, input")].map(el => el.getBoundingClientRect());
          return bar.scrollWidth <= bar.clientWidth + 1 && Math.max(...boxes.map(b => b.top)) < Math.min(...boxes.map(b => b.bottom));
        })()`;
        await d.until(oneRow, "工具栏单行");
        await reachable(d, "[data-overview-search]", chip, "[data-overview-display]", '[aria-label="切换仓库详情"]');
        await d.until(`!${node(".overview .foot")} && !${node(".overview [aria-label^='仓库详情']")}`, "默认没有批量栏和详情");
        const opened = '.context-menu[aria-label="显示"]';
        await d.click("[data-overview-display]");
        await present(d, opened, "鼠标打开显示菜单");
        await d.press("Escape");
        await present(d, "[data-overview-display]:focus", "Esc 归还焦点");
        await d.press("ArrowDown");
        await present(d, opened + " .context-item:focus", "键盘进入菜单");
        await d.press("End");
        await d.press("Enter");
        await d.until(`!${node(opened)} && ${node('[data-filter-chip="unknown"]')}?.getAttribute("aria-pressed") === "true"`, "键盘选中末项待核对");
        await d.click("[data-overview-display-reset]");
        await d.click(".titlebar-palette");
        await present(d, "#palette-input:focus", "命令面板");
        await d.typeText("总览显示选项");
        await d.press("Enter");
        await present(d, opened + " .context-item:focus", "命令面板打开显示菜单并交出焦点");
        await menuItem(d, "按名称");
        await d.until(`${node("[data-overview-display]")}.innerText.includes("按名称")`, "已应用的显示状态可见");
        await d.until(oneRow, "应用状态后仍为单行");
        await d.click("[data-overview-display-reset]");
        await d.until(`!${node("[data-overview-display-reset]")}`, "一次清除");
        const open = ".overview .location:not(.focused) [data-row-open]";
        await d.until(`getComputedStyle(${node(open)}).opacity === "0" && ${node(open)}.offsetWidth > 20`, "行内操作隐藏时仍占位");
        await d.until(`[...document.querySelectorAll(".overview .location")].every(row => row.offsetHeight === 44)`, "统一行高");
      }, { viewport, theme, params: "projects=1" })),

    scene("总览跨范围保留滚动并清除原勾选", async (d) => {
      await present(d, ".repo-tab-overview", "总览");
      await d.click(".repo-tab-overview");
      await present(d, ".entry[data-project]", "可用项目");
      if (!await d.evaluate(`!!${node(".entry[data-project][aria-current]")}`)) await d.click(".entry[data-project]");
      const rows = ".overview .rows";
      const checked = ".overview .location input:checked";
      await d.until("document.querySelectorAll('.overview .location').length === 60", "加载 60 个仓库");
      // 行先于本机读取出现，读取期间勾选框均为禁用。
      await present(d, ".overview .location input:enabled", "本机读取后可以勾选");
      await d.click(".overview .location input:enabled");
      await present(d, checked, "已勾选仓库");
      await d.wheel(rows, 940);
      await d.until(`${node(rows)}?.scrollTop > 500`, "已滚至列表中段");
      const top = await d.evaluate(`${node(rows)}.scrollTop`);
      await clickText(d, ".entry", "最近访问");
      await d.until(`${node(".overview h2")}?.innerText.includes("最近访问") && !${node(checked)}`, "最近列表没有继承勾选");
      await d.click(".entry[data-project]");
      await d.until(`Math.abs(${node(rows)}?.scrollTop - ${top}) < 2 && !${node(checked)}`, "原项目恢复阅读位置且无勾选");
      await reachable(d, "[data-overview-search]");
    }, { viewport: wide, params: "projects=1" }),

    ...[[narrow, "dark"], [wide, "light"]].map(([viewport, theme]) =>
      scene(`总览部分勾选失效时保留提示与批量操作 ${viewport.width}`, async (d) => {
        await present(d, ".repo-tab-overview", "总览");
        await d.click(".repo-tab-overview");
        await present(d, ".entry[data-project]", "可用项目");
        if (!await d.evaluate(`!!${node(".entry[data-project][aria-current]")}`)) await d.click(".entry[data-project]");
        for (const name of ["/work/beta/demo", "service-04"]) {
          const selector = '.overview .location input[aria-label*="' + name + '"]:enabled';
          await present(d, selector, name);
          await d.click(selector);
        }
        await d.until(`${node(".overview .foot")}?.innerText.includes("已选 2 个位置")`, "已勾选两项");
        await d.evaluate('window.__missingRepo = "service-04"; true');
        await clickText(d, ".overview-head button", "刷新本机");
        const status = node(".overview .foot-status");
        await d.until(`${status}?.innerText === "1 个位置失效，已取消勾选" && ${status}.scrollWidth <= ${status}.clientWidth`, "完整显示失效提示");
        await d.until(`${node(".overview .foot")}.innerText.includes("已选 1 个位置")`, "保留另一项");
        await d.evaluate(`[...document.querySelectorAll(".overview .foot .btn")].forEach((el, i) => el.setAttribute("data-foot-action", i)); true`);
        const count = await d.evaluate(`document.querySelectorAll("[data-foot-action]").length`);
        if (count !== 5) throw new Error("批量栏操作数量不符 " + count);
        await reachable(d, ...Array.from({ length: count }, (_, i) => `[data-foot-action="${i}"]`));
        const oneRow = `new Set([...document.querySelectorAll("[data-foot-action]")].map(el => Math.round(el.getBoundingClientRect().top))).size === 1`;
        await d.until(oneRow, "批量操作仍在一行");
      }, { viewport, theme, params: "projects=1&batch=many" })),

    scene("窄窗快进预览排除目标、搜索跨页改名并核对回执", async (d) => {
      await present(d, ".repo-tab-overview", "总览");
      await d.click(".repo-tab-overview");
      await present(d, ".entry[data-project]", "可用项目");
      if (!await d.evaluate(`!!${node(".entry[data-project][aria-current]")}`)) await d.click(".entry[data-project]");
      const action = ".overview .foot .btn-primary";
      const second = '.preview-row input[aria-label*="service-04"]';
      const search = ".preview-detail-body .field input";
      for (const name of ["/work/beta/demo", "service-04"]) {
        const selector = '.overview .location input[aria-label*="' + name + '"]:enabled';
        await present(d, selector, name);
        await d.click(selector);
      }
      await d.click(action);
      await present(d, second, "快进清单就绪");
      await d.until(`${node(action)}?.innerText.includes("确认快进 2 项")`, "两个目标");
      await reachable(d, second, action);
      await d.click(second);
      await d.until(`${node(action)}?.innerText.includes("确认快进 1 项")`, "已排除一项");
      await d.click(".preview-row .preview-toggle");
      await present(d, search, "查找提交或文件");
      await d.typeInto(search, "legacy 重命名");
      await d.until(`${node(".preview-detail-body")}?.innerText.includes("LegacyHome.svelte → src/views/Dashboard.svelte")`, "找到末页重命名路径");
      await reachable(d, search, action);
      await d.press("Escape");
      await d.until(`${node(search)}?.value === "" && ${node(".preview-detail-body")}?.innerText.includes("view-1.ts")`, "清空明细搜索");
      await d.press("Escape");
      await present(d, '.preview-toggle[aria-expanded=false]:focus', "收起明细并保留预览");
      await d.click(action);
      await d.until(`${node(".overview .foot-status")}?.innerText.includes("成功 1 · 失败 0 · 待核对 0 · 跳过 1")`, "只有保留的目标执行");
      await clickText(d, ".overview-stage-head button", "只看未完成 1 项");
      await d.until(`document.querySelectorAll(".preview-row").length === 1 && ${node(".preview-row")}?.innerText.includes("service-04")`, "查看已排除的目标");
    }, { theme: "dark", params: "projects=1&batch=many" }),

    scene("冲突逐处编辑换文件不提交未完成草稿", async (d) => {
      await enter(d);
      await d.click(".merge-banner");
      await present(d, ".cr-actions", "逐处解决");
      await clickText(d, ".cr-actions button", "编辑");
      const draft = ".cr-edit textarea";
      await d.typeInto(draft, "冲突处理草稿");
      const before = await d.evaluate(`${node(draft)}.value`);
      await d.clickNth(".conflict-file", 1);
      await d.until(`!${node(draft)}`, "另一个文件不显示原草稿");
      await d.click(".conflict-file");
      await d.until(`${node(draft)}?.value === ${JSON.stringify(before)} && ${node(".conflict-file-progress")}?.textContent.includes("编辑中")`, "返回时保留草稿和未处理计数");
      await reachable(d, draft);
    }, { params: "merge=conflict", theme: "dark" }),

    scene("历史从图谱进入详情、连续阅读并返回原布局", async (d) => {
      await enter(d);
      await view(d, "history");
      await present(d, "[data-history-focus-graph]", "图谱操作");
      await d.click("[data-history-focus-graph]");
      await present(d, "[data-history-focus=graph] .history-row", "放大图谱");
      await d.click(".history-row");
      await d.press("Enter");
      await present(d, "[data-history-focus=detail] [data-history-back]", "放大详情");
      await reachable(d, "[data-history-back]", '[aria-label="下一个提交"]');
      await d.click('[aria-label="下一个提交"]');
      await d.until(`${node(".reading-position")}?.innerText.trim().startsWith('2 /')`, "相邻提交已选中");
      await d.press("Escape");
      await present(d, "[data-history-focus=graph] .history-row[aria-selected=true]", "回到图谱");
      await d.press("Escape");
      await present(d, "[data-history-focus=split]", "恢复历史分栏");
    }, { theme: "dark" }),

    scene("多仓切换分别记住标签草稿和过滤条件", async (d) => {
      await enter(d);
      await view(d, "tags");
      await present(d, "[data-tag-row]", "标签数据");
      await d.click("[data-tag-new]");
      await present(d, "#tag-name:focus", "选中建议版本");
      await d.typeText("v8.6.4");
      await d.until(`${node("#tag-name")}.value === "v8.6.4"`, "用户输入替换建议");
      await d.typeInto("#tag-message", "第一份附注");
      await d.typeInto("#tags-search", "0.2.3");
      await d.click(".titlebar-palette");
      await present(d, "#palette-input:focus", "搜索仓库");
      await d.typeText("design-system");
      await clickText(d, ".palette-item", "切换到 design-system");
      const current = node(".repo-tab-shell[data-active] .repo-tab-name");
      await d.until(`${current}?.innerText === "design-system"`, "已切换仓库");
      await view(d, "tags");
      await present(d, "[data-tag-row]", "第二个仓库的标签");
      await d.click("[data-tag-new]");
      await d.until(`!${node("#tags-search")}.value && ${node("#tag-name")}.value !== "v8.6.4" && !${node("#tag-message")}.value`, "建议版本不带入另一仓库的草稿");
      await d.typeInto("#tag-message", "第二份附注");
      await d.click(".repo-tab-main");
      await d.until(`${current}?.innerText === "twiglane" && ${node("#tags-search")}?.value === '0.2.3'
        && ${node("#tag-name")}?.value === 'v8.6.4' && ${node("#tag-message")}?.value === '第一份附注'`, "原仓库恢复独立的草稿和搜索词");
      await reachable(d, "#tags-search", "#tag-name");
    }),

    scene("终端导航、查找与最大化时的全文搜索", async (d) => {
      await enter(d);
      await d.click("[data-terminal-toggle]");
      await present(d, ".terminal-group.active .xterm-screen", "终端已就绪");
      await d.click("[data-terminal-new]");
      await d.until("document.querySelectorAll('[data-terminal-tab]').length === 2", "第二个终端");
      // 单击终端标签会进入命令行。从相邻的类型菜单返回，使用 Shift+Tab 进入标签栏。
      await d.click("[data-terminal-profiles]");
      await present(d, '[role=menu][aria-label="选择终端类型"]', "终端类型菜单");
      await d.press("Escape");
      await present(d, "[data-terminal-profiles]:focus", "菜单关闭还原焦点");
      await d.press("Tab", ["Shift"]);
      await d.press("Tab", ["Shift"]);
      await present(d, "[data-terminal-tab][aria-selected=true]:focus", "键盘进入终端标签栏");
      await d.press("Home");
      await d.until(`${node("[data-terminal-tab]")}?.matches('[aria-selected=true]:focus')`, "Home 移到首个终端标签");
      await d.click("[data-terminal-find-toggle]");
      await present(d, "[data-terminal-find]:focus", "查找框接住焦点");
      await d.typeText("ready");
      await d.until(`${node("[data-terminal-find-count]")}?.innerText.includes("1/1") && !!${node("[data-terminal-find]:focus")}`, "查找结果可见且终端不抢焦点");
      await d.press("Escape");
      await d.click("[data-terminal-maximize]");
      await d.until(`!!${node(".workspace[inert]")}`, "后台工作区暂停");
      await d.click(".titlebar-palette");
      await present(d, "#palette-input:focus", "从终端打开命令面板");
      await d.typeText("const");
      await clickText(d, ".palette-item", "在文件内容中搜索");
      await present(d, ".workspace:not([inert]) #file-content-search:focus", "全文搜索回到前台");
      await present(d, ".file-search-row.hit", "已查到内容");
      await d.until("document.querySelectorAll('[data-terminal-tab]').length === 2", "原终端会话保留");
    }, { theme: "dark", viewport: wide }),

    scene("失败日志多词过滤、键盘展开和清空范围确认", async (d) => {
      await enter(d);
      await present(d, "[data-activity-error-count]", "失败提示");
      await d.click("[data-activity-log-toggle]");
      await present(d, "[data-activity-status=error]", "失败记录");
      await d.click('[aria-label="最大化活动日志面板"]');
      await d.typeInto("[data-activity-search]", "commit HistoryPanel");
      await d.until(`${node(".activity-total")}?.innerText === "1/4"`, "按命令和错误内容过滤");
      await d.press("ArrowDown");
      await present(d, ".activity-row-toggle:focus", "键盘选中记录");
      await d.press("Enter");
      await d.until(`${node("[data-activity-detail]")}?.innerText.includes("pre-commit 检查未通过")`, "失败说明展开");
      await reachable(d, "[data-activity-clear]");
      await d.click("[data-activity-clear]");
      await d.until("document.body.innerText.includes('包括筛选外的 3 条') && document.activeElement?.innerText.trim() === '取消'", "范围包含过滤外记录且默认取消");
      await d.press("Enter");
      await d.until(`!${node("#activity-clear-title")} && ${node(".activity-total")}?.innerText === "1/4"`, "取消后保留日志和条件");
    }, { params: "activity=failure&conflict=none" }),
  ];
}
