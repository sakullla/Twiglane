import {
  fitPaneWidth,
  fitWorkbenchFiles,
  fitWorkbenchSidebar,
  WORKBENCH_COMPACT_WIDTH,
  workbenchContentWidth,
} from "./layout";
import type { PanelWidths } from "./types";

interface LayoutInput {
  experimental: boolean;
  windowWidth: number;
  widths: PanelWidths;
}

/**
 * 经典模式收起文件栏，多仓模式只收起 Git 对象栏。分开记忆两个窗口档位，
 * 让用户在窄窗主动打开侧栏时，仍能按自己的习惯切回宽窗。窗口缩放不写入偏好。
 */
export function createWorkbenchLayout(read: () => LayoutInput) {
  // 专注阅读只是当前视图的临时展开，不覆盖任意窗口宽度下的显隐偏好。
  let reading = $state(false);
  let classicHidden = $state(false);
  let wideHidden = $state(false);
  let compactHidden = $state(true);

  const input = $derived(read());
  const compact = $derived(input.windowWidth < WORKBENCH_COMPACT_WIDTH);
  const focused = $derived(input.experimental && reading);
  const hidden = $derived(input.experimental ? focused || (compact ? compactHidden : wideHidden) : classicHidden);
  const sidebar = $derived(fitSidebar(input.widths.sidebar));
  const contentWidth = $derived(workbenchContentWidth(input.windowWidth, hidden ? 0 : sidebar));
  const files = $derived(fitFiles(input.widths.files));

  function setHidden(next: boolean) {
    reading = false;
    if (!input.experimental) classicHidden = next;
    else if (compact) compactHidden = next;
    else wideHidden = next;
  }

  function fitFiles(width: number) {
    return input.experimental ? fitWorkbenchFiles(width, contentWidth) : fitPaneWidth(width, input.windowWidth);
  }

  function fitSidebar(width: number) {
    return fitWorkbenchSidebar(width, input.windowWidth);
  }

  return {
    get hidden() { return hidden; },
    get focused() { return focused; },
    setReading(value: boolean) { reading = value; },
    get sidebar() { return sidebar; },
    get files() { return files; },
    setHidden,
    fitFiles,
    fitSidebar,
  };
}
