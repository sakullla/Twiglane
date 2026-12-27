# 浏览器界面预览

`npm run preview:ui` 用 Vite 启动本地交互预览。预览服务把 `src/lib/api.ts` 换成 `mock-api.ts`，
监听 `http://127.0.0.1:1430`。它不进 Tauri 构建，也不代表真实 Git 行为。

## 先确认跑的是 mock

```bash
curl -s http://127.0.0.1:1430/__ui-preview/health
# {"mockApi": true, "resolvedApi": ".../scripts/ui-preview/mock-api.ts", ...}
```

`mockApi` 为 `false` 或请求失败，说明当前端口不是 mock 预览（多半是旧的 Vite 进程还占着端口）。
`vite.config.mjs` 在启动前会探测端口：被占用时直接打印原因并以 1 退出，不会让你对着旧页面调样式。

## 文件

- `vite.config.mjs`：mock 替换（按真实文件判断，不靠字符串猜测）、端口占用提示、启动自检、健康端点。
- `mock-api.ts`：mock 数据与异常/大规模参数（见文件顶部注释）。与本文相关的几组：
  - `?doc=error` / `?doc=large` / `?doc=stale`：只读文档读取的失败、超过 2 MiB 排版预算、过期重读分支；
  - `?remote=unchecked` / `?remote=stale`：远程核对状态停在「从未核对」（无时间戳）或「缓存已过期」（带上次核对时间）；两者的领先/落后计数仍是默认的 2/1，用来核对「未核 / 过期」标记与 `aria-label`/`title` 里的说明；
  - `?commit=error`：本地提交被钩子拒绝，失败说明足够长会触发展开；草稿与暂存保留；
  - `?commit=push`：本地提交成功、推送失败，长推送错误可展开，重试入口只推送；
  - `?commitdoc=1`：给提交详情补一个 `README.md`，用来走「历史差异 → 阅读文档」入口（默认数据不变，不影响既有对照截图）；
  - `?edit=conflict` / `?edit=fail` / `?edit=mixed`：轻量编辑的保存冲突（草稿保留、不能按旧基线再保存）、写入失败（草稿保留、可就地重试）与混合行尾只读；不带参数时保存只改写 mock 内存里的文件内容，不代表真实写入；
  - `?activity=failure` 提供一条提交检查失败和三条正常记录，用于活动日志的筛选、展开与清空范围核对。
  - `?terminal=error` / `?terminal=exited` / `?terminal=write`：底部终端的启动失败、打开时已退出（可重新启动）与写入失败。默认 mock 只在内存里回显输入，输入 `exit` 回车后给出退出码 0；它不执行真实命令，也不代表桌面 PTY 行为；
  - 同步增强与历史工具（只给界面呈现用的样例数据）：同步菜单的「强制推送（安全）…」、历史工具栏「更多 → 操作记录…」、提交右键「从这里交互式变基…」默认即可打开；`?reflog=blocked` 让恢复预览因未提交改动而不可恢复，`?rebase=local` 让变基计划标为未推送，`?submodule=1` 在改动视图顶部给出待初始化/更新的子模块，`?sync=auth` 让「获取更新」先报 HTTP(S) 认证失败以预览就地登录。起始页「打开远端仓库 → 浏览…」用 mock 目录树预览远端目录浏览（不建立任何 SSH 连接）；
  - `?recent=many`、`?recent=empty`、`?git=missing`、`?merge=conflict`、`?filter=truncated`、`?filter=error`、`?search=error` 等按异常状态展开。`?filter=error` 让树过滤的全仓补齐整体失败（说明里给「重试补齐」），`?search=error` 让全仓库文本搜索与文件内查找都失败（各自给出「重试搜索 / 重新读取目录」与「重试查找 / 重新读取文件」）。
  - `?conflict=none&mergeCheck=unknown` / `mergeCheck=fail` / `dirty=1`：合并前检查的无法预测冲突、检查失败与有未提交改动；
- `mock-files.ts` / `samples.ts`：目录、文档与差异样例。`README.md` 覆盖中文标题、同名重复标题、GFM 表格、只读任务列表、相对/缺失/外链、本地图片与远程图片占位。
- `baseline-shots.mjs` 驱动 Chrome 截取精选图集，包含起始页、改动、历史、审查工作台、工作区、提交、合并、设置、Markdown、项目与关键失败状态。改动、历史、文件、设置、合并，审查组（`review`：工作台、原位意见编辑展开态、多来源菜单）与审查失败态（`review-error`、`review-feedback-error`）在深浅 × 1280×840/900×600 四种组合里都采。每张图都记录页面级横向溢出（`horizontalOverflow`）与关键操作裁切（`clippedActions`）；每种组合还在工作区与审查工作台里真实按 Tab，把焦点是否可见写进 manifest 的 `focusChecks`。命令面板走标题栏搜索框（品牌标识只是标识，不再打开命令面板）。覆盖深浅主题和 1280×840、900×600 两种窗口。加 `--full` 复跑原来的主题尺寸矩阵，或用 `--failure-targets dark:1280x840,light:900x600` 指定失败态组合。输出 `index.html` 与逐图记录尺寸和 SHA-256 的 `manifest.json`。
- `page-shots.mjs`：`--pages` 的页面清单，以及工具栏折行与内部溢出检查。
- 审查（cliora）来源：`?cliora=1` 由 `mock-deep-link.ts` 模拟一条带起点的审查深链，`?cliora=nobase` 不带起点，
  `?cliora=multi` 先后给出两条（附属 worktree 与主检出），用来看来源菜单与切换。`?feedback=fail` 让意见交接准备失败，
  `?return=unknown` 让返回时工作区状态为 unknown。来源快照带 `acceptedAt`；提交成功后按当前来源记一个待复核的提交结果。
  回执、交接与返回只写进 `window.__clioraPreviewEvidence`，不注册系统 scheme，也不代表原生协议或 Cliora 实机。
- 任务、工作区总览与历史取消（T5 新增，全部只用于界面呈现）：
  - `?task=error`：起点校验失败——审查工作台整页状态就地说明「起点不是当前分支的祖先」，并给出重新读取；
  - `?task=empty`：成功读取但任务为空（空任务只在完整读取成功后才出现）；
  - `?task=long`：14 个新增文件，中间夹一个 288 行的 `workflow.yaml`，每个差异读取慢 900ms：用来复现连续阅读里
    「滚轮滚不下去 / 点目录跳不过去」（换渲染窗口时内容瞬间变矮，WebKit 把滚动位置钳回去）；
  - `?worktree=stale`：主仓库的远程状态标为「过期」，其余项仍按真实状态逐项显示；
  - `?worktree=error`：整批工作区状态读取失败（界面必须说明整批失败，不能把旧数字当新鲜结果）；
  - `?history=hang`：最新的两条提交详情永不返回，用来复现「旧批次在途请求挂住、换一批选择还要能读」；
  - `?history=detail-error`：多选详情全部失败，界面给失败说明与「重新读取所选提交」。
- `check-scenarios.mjs` 的键鼠场景用 CDP `Input.dispatchKeyEvent` / `Input.dispatchMouseEvent` / `Input.insertText`
  发真实输入（不是 `element.click()` 或直接改 value）。「审查：」一组覆盖有效进入、无起点、空任务、读取失败、
  纯键盘连续阅读（Tab 焦点可见、Alt+M 勾已看并跳到下一个未看、Alt+Shift+←/→、空格切换已看）、单来源头部、目录点击定位与滚动跟随、
  逐个勾已看到末尾说明「已全部看完」、提示槽位与完成栏只显示最重要的一条、原位意见增改删、意见失效、
  交接成功/失败、返回结果（提交后 committed+dirty、unknown）、多来源切换与含意见关闭保护；这组场景固定窗口为
  1280×840 或 900×600，逐项核对没有页面级横向溢出，读取/失败态按帧核对完成栏与主区不跳动。其余键鼠场景覆盖
  提交区提交、历史换选择后的加载结束、工作区总览的分组/未知/缺失/过期、普通视图重复入口合并后保留入口仍可用，以及终端标签上 Shift+F10 只关当前窗格。每个场景都在独立的浏览器上下文里运行，localStorage（例如已选业务项目）不会跨场景残留。滚动定位关掉了平滑滚动，并对候选点做
  `elementFromPoint` 命中测试，避免点到吸顶标题上。
- `check-scenarios.mjs`：异常、大规模、提交/同步失败与 Markdown 阅读场景的可复跑自检（含轻量编辑的保存/冲突/写入失败/混合行尾只读、文档预览、目录、源码往返、相对链接、超限退路、读取失败、历史提交里的 Markdown 差异、远程未核/过期、提交失败展开，以及终端的展开/输入退出、启动失败、已退出重启与写入失败）。其中 Markdown 场景在同一会话验证默认预览、两个同名标题的独立锚点和滚动位置，以及收起目录后正文仍可读。三个查找失败场景（全文搜索、树过滤补齐、文件内查找）会实际点击恢复按钮并核对同一条失败重新出现，确认恢复入口可执行。

## 实验性多仓工作台

在新的浏览器上下文打开下列路径，避免继承上次保存的分栏、已选项目和标签顺序。

| 查询参数 | 可以检查的交互 |
| --- | --- |
| `?experimentalWorkbench=on&theme=light&conflict=none` | 打开最近的仓库，核对提交、专注阅读、分支切换和历史布局 |
| `?experimentalWorkbench=on&theme=dark&projects=1&batch=many` | 进入总览，勾选 `/work/beta/demo` 和 `service-04`。预览快进，取消勾选第二项。展开第一项并搜 `Legacy`，可找到第 70 个文件的原名 |
| `?experimentalWorkbench=on&merge=conflict` | 进入合并冲突，在逐处处理里编辑后切换文件再返回。省略 `merge` 时默认是独立的未合并文件 |
| `?experimentalWorkbench=on&activity=failure&conflict=none` | 打开活动日志，验证失败筛选、展开与清空确认 |
| `?recent=many&git=missing` | 检查 500 个最近仓库的跨页浏览及 Git 安装提示 |

```bash
node scripts/run-ui-verification.mjs --help
node scripts/run-ui-verification.mjs --workbench
node scripts/run-ui-verification.mjs --workbench --skip-shots --only 仓库标签拖排
```

`--workbench` 用独立端口和 Vite 缓存运行工作台专用检查。脚本关闭热更新并逐个创建浏览器上下文。手工预览、集成测试和脚本验证使用各自的依赖缓存。

- `workbench-scenarios.mjs` 提供 17 个键鼠场景，覆盖 macOS 和 Windows 标题栏模拟、标签拖排与焦点恢复、工作区创建、2,000 个改动文件的滚动和翻页（`?changes=many&conflict=none`）、选行和批量文件操作、专注阅读、全文查找与编辑、快捷键和设置、总览与快进、冲突草稿、历史、标签、终端和活动日志。未捕获异常、控制台错误和 Svelte 运行时警告会让对应场景失败。
- `baseline-shots.mjs --workbench` 从三个仓库标签依次进入改动、历史、项目总览与快进预览。深浅主题和两种窗口组合共 16 张图，检查页面横向溢出、关键操作裁切和工作区与总览的 Tab 焦点。预览后取消，执行结果由交互场景另行验证。
- 默认图集仍覆盖经典布局、审查、Markdown、项目和失败状态。见[此次界面记录与原生验证范围](../../docs/verification/workbench-polish/README.md)。

## 静态单文件页（没有常驻服务器时）

有些环境不允许长期驻留的开发服务器，也不允许从子进程启动浏览器。这时可以把同一份预览构建成单文件页再用浏览器打开，数据与配置完全一致：

```bash
# 1) 构建（mock 替换仍由 preview 配置完成）
node node_modules/vite/bin/vite.js build --config scripts/ui-preview/vite.config.mjs --configLoader native --base ./ --outDir /tmp/twiglane-ui

# 2) 把入口 JS 与 CSS 内联进 index.html，得到可以直接用 file:// 打开的单文件页
#    需要把异步分块一起合进来时，用 Vite 的 JS API 构建并设置 output.codeSplitting: false
```

`file://` 下无法创建工作线程，页面需要把 `window.Worker` 置空，Markdown 解析会走 `client.ts` 的内联退路——解析器与排版结果相同，只影响解析线程。截图与自检仍应按上面的脚本在正常环境中重跑，不要把静态页结果当作 `preview:ui` 的替代。

## 边界

截图与自检只证明浏览器 + mock 数据下的外观和可达性，不能替代真实 Git 行为、桌面 WebView 或平台验证。`npm run test:integration` 里的 `tests/integration/ui-preview.spec.ts` 会真起一次 dev server 校验 mock 替换与端口守卫。

## 一键复跑（场景 + 截图）

```bash
node scripts/run-ui-verification.mjs --shots-only
```

日常用 `--shots-only` 生成整套精选图集。去掉该参数同时运行场景自检。失败时以非 0 退出并把原因写进 `report.json`。默认把场景、截图、manifest 与 report
全写到操作系统临时目录（终端会打印路径），只有显式 `--out` 才写调用者目录，正式验证不会改写候选输入：

1. 用 `scripts/ui-preview/vite.config.mjs` 启动本次独立的 mock 预览。默认由操作系统分配空闲端口，`--base` 可显式指定端口；
2. 监听就绪后通过 `/__ui-preview/health` 核对 `mockApi: true`；
3. 跑 `check-scenarios.mjs`（场景自检，含键鼠闭环）；
4. 按界面就绪、主题、字体及绘制状态生成图集，校验每张图的路径、字节数和 SHA-256。默认 54 张，包含 12 张审查图、
   审查失败态与 4 张项目图。manifest 与 report 都写 `nature: "mock"`，runner 校验 manifest 的这个标注；
   runner 还把逐张的横向溢出、关键操作裁切与焦点可见检查汇总进 report 的 `checks`，缺记录或有问题都判为 failed。

用 `--help` 查看参数。`--skip-shots` 只跑场景，`--full` 展开截图矩阵，`--only <场景名片段>` 只跑匹配的场景、`--base` 换地址、`--out <目录>` 归档证据（例如 `--out /tmp/twiglane-ai-coding-ui`）、`--workflow <id>`/`--task <id>` 覆盖 manifest 身份（跨 task 的交付图集用 `--task delivery`）。runner 会核对场景与截图两个子进程的退出码、本次新写出的 `capturedAt`、manifest 的 workflow 身份与逐张截图文件；零场景、子失败或沿用旧 manifest 都判为 failed 并非 0 退出。

### 全页面图集（改动前后对照）

```bash
node scripts/run-ui-verification.mjs --pages --out /tmp/twiglane-pages
node scripts/run-ui-verification.mjs --pages --views dialog-reset,overview --targets dark:900x600 --out /tmp/twiglane-sample
```

`--pages` 只截图，不跑场景。它在深浅主题与 1280×840、900×600 下采集经典布局和工作台的起始页（有无最近仓库）、改动、历史、
文件、标签、审查、合并、设置、终端、命令面板、分支弹层，以及总览、项目管理、活动日志和主要弹窗，共 216 张。
页面清单在 `page-shots.mjs`，每一项都从空的 localStorage 开始，可以单独复采。有页面打不开时判失败，并写明是哪一页。

三套图集都把以下布局问题逐张写进 manifest 的 `layoutIssues` 和 report 的 `checks.layout`：

- `toolbar-rows`：登记的工具栏折成多行；
- `clipped-control`：控件被 `overflow: hidden` 的容器裁掉超过 4px；
- `inner-scroll`：不该横向滚动的容器出现横向滚动。

`--pages` 遇到这些问题判失败，其他图集只记录。采集改动前基线时加 `--layout-report`，同样只记录。

### 采集不到时的写法

截图脚本对「这一版界面本来就没有入口」的视图不再抛错中断：它把这件事实写进 manifest 的 `skipped` 与
`report.json`，并在终端打印跳过原因。**没有采集到的对照图不会用旧图或合成图补齐。**

## 多仓库项目场景

`?projects=1` 提供 60 个持久成员、120 个发现候选、同名不同路径、长名称、收藏及外机位置；`?projects=missing` 保留来源失效的最后快照。与 recent30 独立。`--projects` 运行项目交互检查，并精选 4 张图：1280 桌面的项目管理和项目外提示、900 窄窗口的候选选择和来源失效。深浅主题各两张。

```bash
node scripts/run-ui-verification.mjs --projects --out /tmp/twiglane-project-ui
```

该入口核对真实浏览器页面错误、水平溢出、A→B→A 及忘记后重开的草稿、选中上下文、候选搜索和跨筛选多选，并使用既有 CDP 截图工具。项目模式每个状态采集一张代表图，共 4 张。Git、文件选择和共享清单 IO 由 synthetic API 提供；不能据此宣称两端已安装应用或原生 Git 验收通过。

## 日常 Git 操作

先启动 `npm run preview:ui`，再运行 `node scripts/ui-preview/check-scenarios.mjs --only "日常 Git"`。脚本使用独立的无头浏览器上下文，在 900×600 浅色和 1280×840 深色窗口核对标题栏前进后退、同步菜单焦点、暂存审阅返回、恢复入口、项目快进预览和 MR 逐文件差异。手动复核可加 `?theme=light`、`?projects=1` 或 `?changeRequests=on`。仓库、远端状态和平台响应均为模拟数据。
