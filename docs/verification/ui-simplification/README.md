# 全应用界面精简验证记录

2026-12-27，macOS，Chrome headless。截图与场景使用 `scripts/ui-preview` 的模拟数据，不代表真实 Git、桌面 WebView、真实 SSH、Windows 或 Linux。

## 生成改动前后截图

基线版本是 `c499885`。该提交还没有 `--pages`，所以在仓库外放一份基线源码，再用当前的截图脚本采集：

```bash
mkdir -p /tmp/twiglane-base
git archive c499885 | tar -x -C /tmp/twiglane-base
cp -R node_modules /tmp/twiglane-base/
cp scripts/run-ui-verification.mjs /tmp/twiglane-base/scripts/
cp scripts/ui-preview/{baseline-shots,page-shots}.mjs /tmp/twiglane-base/scripts/ui-preview/
(cd /tmp/twiglane-base && node scripts/run-ui-verification.mjs --pages --layout-report --out /tmp/twiglane-before)

node scripts/run-ui-verification.mjs --pages --out /tmp/twiglane-after
```

两次各 216 张，文件名相同，可逐张对照。每个输出目录都有 `index.html`、`manifest.json` 和 `report.json`。完整图集不提交，这里只留两张样图。
页面后续调整入口后，若截图脚本的选择器随之改变，需用 T1 完成时的脚本采集基线。

## T1 共享样式

- [分支弹窗前后对照](t1-branches-light-900.jpg)，左为改动前。次要按钮改为浅底无描边，计数为灰色数字，标题不带装饰图标。
- [旧总览工具栏](t1-overview-two-rows-dark-900.jpg)在 900×600 折成两行。新检查在深浅主题下都报出 `toolbar-rows .overview .tools 2 行，高 76px`，1280×840 不报。工具栏由 T2 修改，在此之前 `--pages` 会因这一项失败，采集时可加 `--layout-report`。
- 前后两套图集均无页面级横向溢出。除上述工具栏外，没有控件裁切或内部横向滚动。

## 改动前的测试基线

计划前的一次全量运行有 6 项失败，只记录了 `review-inline-comments` 并排视图用例的名称。T1 在 `c499885` 源码副本上复跑，均为 2 个 worker、默认 5 秒超时，未改断言：

| 运行 | 平均负载（约） | 结果 |
| --- | --- | --- |
| 第一次 | 70–150 | 3201 通过，21 失败 |
| 第二次 | 10–30 | 3222 通过，0 失败 |

第一次的 21 项如下，第二次全部通过。

- **环境缺文件，3 项**　副本漏了 `src-tauri/build.rs`，报 ENOENT，补上后通过。
  - `change-request-settings`：命令在 build.rs 与主窗口 capability 中登记
  - `remote-ssh-native`：命令在 build.rs 与主窗口 capability 中登记；原地重连与取消重连经独立命令，并在 build.rs 与主窗口 capability 中登记
- **负载超时，18 项**　8 项直接报 5 秒超时，其余 10 项是等待界面或回调时未在时限内就绪。
  - `app-integration-enhancements`：R1 命令面板打开 ResetModal
  - `app-shell`：R5 historyMenuMode；T7 架构开关持久化失败；CompareModal 入口；创建 MR / PR 的 prepare 失败；已有仓库时的状态测量；筛选结果跳到父提交；新建工作区入口；标题栏前进后退；同一路径的整文件命令（R6）
  - `app-single-repo-ux`：R2 默认保持旧架构；R3/R4/R5/R8 实验性模式；项目管理总览打开失败或取消；R2 Diff 算法；R4 储藏计数；R5 自动链接；R6 history.jumpHead
  - `app-ux-enhancements`：R1 暂存并切换带回冲突

没有发现可稳定复现的既有单元测试失败。`review-inline-comments` 在第二次运行中通过。

## 既有场景失败

`工作台：标题栏 windows 900 多标签下的同名检出和恢复`在基线源码上同样失败，不是样式改动引起的。
基线多次报 `.repo-tab-overview 无法直接操作`（x 69，按钮边缘被遮挡）。机器繁忙时会先停在“恢复多仓标签”等待超时。标签栏由 T2 处理。
