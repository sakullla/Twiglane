import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffResponse, FilePreview, PreviewSources } from "../src/lib/types";

const filePreview = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api", () => ({ api: { filePreview } }));

import BinaryPreview from "../src/lib/components/BinaryPreview.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";

const PNG_OLD = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const PNG_NEW = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR42mNk+M9QzwAEjAJA/4R0/QAAAABJRU5ErkJggg==";

const sources: PreviewSources = {
  repository: "/repo",
  old: { revision: "a".repeat(40), path: "assets/logo.png" },
  new: { revision: "b".repeat(40), path: "assets/logo.png" },
};

function imageResult(side: "old" | "new", extra: Partial<FilePreview> = {}): FilePreview {
  return {
    generation: 1,
    kind: "image",
    dataUrl: side === "old" ? PNG_OLD : PNG_NEW,
    size: side === "old" ? 1024 : 2560,
    entries: [],
    truncated: false,
    message: "",
    lfsOid: null,
    canDownload: false,
    ...extra,
  };
}

describe("R7：图片可视化差异对比（BinaryPreview）", () => {
  beforeEach(() => {
    filePreview.mockReset();
  });

  it("提供主题感知棋盘格底纹、像素尺寸与体积差摘要，并支持适应窗口/100% 原始尺寸切换", async () => {
    const cssSource = readFileSync(
      path.resolve(__dirname, "../src/lib/components/BinaryPreview.svelte"),
      "utf8",
    );
    expect(cssSource).toContain("var(--checker-a");
    expect(cssSource).toContain("var(--checker-b");

    filePreview.mockImplementation((_repo, source) =>
      Promise.resolve(imageResult(source === sources.old ? "old" : "new")),
    );
    render(BinaryPreview, { sources, generation: 1, disabled: false });

    const oldImg = await screen.findByAltText("改动前：assets/logo.png");
    const newImg = await screen.findByAltText("改动后：assets/logo.png");
    expect(oldImg.closest("[data-checkerboard='true']")).toBeTruthy();
    expect(newImg.closest("[data-checkerboard='true']")).toBeTruthy();

    Object.defineProperties(oldImg, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
    Object.defineProperties(newImg, { naturalWidth: { value: 320 }, naturalHeight: { value: 240 } });
    await fireEvent.load(oldImg);
    await fireEvent.load(newImg);

    const summary = document.querySelector("[data-image-diff-summary]")!;
    expect(summary).toBeTruthy();
    expect(summary.textContent).toContain("1 KB → 2.5 KB");
    expect(summary.textContent).toContain("增大 1.5 KB");
    expect(summary.textContent).toContain("640×480 → 320×240");

    const zoomBtn = screen.getByRole("button", { name: "原始大小" });
    expect(zoomBtn.getAttribute("data-zoom-mode")).toBe("fit");
    await fireEvent.click(zoomBtn);
    expect(screen.getByRole("button", { name: "适应窗口" }).getAttribute("data-zoom-mode")).toBe("actual");
    expect(oldImg.parentElement?.classList.contains("original")).toBe(true);
    expect(newImg.parentElement?.classList.contains("original")).toBe(true);
  });

  it("卷帘（Swipe）与洋葱皮（Onion Skin）支持鼠标拖动、全套键盘方向键步进及体积差展示", async () => {
    filePreview.mockImplementation((_repo, source) =>
      Promise.resolve(imageResult(source === sources.old ? "old" : "new")),
    );
    render(BinaryPreview, { sources, generation: 1, disabled: false });

    const oldImg = await screen.findByAltText("改动前：assets/logo.png");
    const newImg = await screen.findByAltText("改动后：assets/logo.png");
    Object.defineProperties(oldImg, { naturalWidth: { value: 200 }, naturalHeight: { value: 100 } });
    Object.defineProperties(newImg, { naturalWidth: { value: 200 }, naturalHeight: { value: 100 } });
    await fireEvent.load(oldImg);
    await fireEvent.load(newImg);

    // 切换至卷帘模式
    await fireEvent.click(screen.getByRole("button", { name: "卷帘" }));
    const overlayBar = document.querySelector(".overlay-bar")!;
    expect(overlayBar.textContent).toContain("1 KB → 2.5 KB");
    expect(overlayBar.textContent).toContain("增大 1.5 KB");
    expect(document.querySelector(".overlay-stage[data-checkerboard='true']")).toBeTruthy();

    const swipeHandle = screen.getByRole("slider", { name: "卷帘对比分割位置" });
    await fireEvent.keyDown(swipeHandle, { key: "ArrowRight" });
    expect(swipeHandle.getAttribute("aria-valuenow")).toBe("52");
    await fireEvent.keyDown(swipeHandle, { key: "ArrowDown" });
    expect(swipeHandle.getAttribute("aria-valuenow")).toBe("50");
    await fireEvent.keyDown(swipeHandle, { key: "ArrowUp", shiftKey: true });
    expect(swipeHandle.getAttribute("aria-valuenow")).toBe("60");
    await fireEvent.keyDown(swipeHandle, { key: "Home" });
    expect(swipeHandle.getAttribute("aria-valuenow")).toBe("0");
    await fireEvent.keyDown(swipeHandle, { key: "End" });
    expect(swipeHandle.getAttribute("aria-valuenow")).toBe("100");

    // 切换至洋葱皮模式，验证普通方向键与 Shift 方向键均生效
    await fireEvent.click(screen.getByRole("button", { name: "洋葱皮" }));
    const range = screen.getByLabelText("洋葱皮透明度") as HTMLInputElement;
    const topImg = document.querySelector<HTMLElement>(".onion-top")!;
    expect(range.value).toBe("50");

    await fireEvent.keyDown(range, { key: "ArrowRight" });
    expect(range.value).toBe("55");
    expect(topImg.style.opacity).toBe("0.55");

    await fireEvent.keyDown(range, { key: "ArrowLeft", shiftKey: true });
    expect(range.value).toBe("45");
    expect(topImg.style.opacity).toBe("0.45");

    await fireEvent.keyDown(range, { key: "Home" });
    expect(range.value).toBe("0");
    await fireEvent.keyDown(range, { key: "End" });
    expect(range.value).toBe("100");

    await fireEvent.click(screen.getByRole("button", { name: "重置" }));
    expect(range.value).toBe("50");
  });

  it("严守 SVG 静态 <img> 隔离渲染，不注入内联 SVG/脚本并拦截非安全图片 URL", async () => {
    const maliciousSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><script>window.__svgXss = true;</script><image href="https://evil.example/track.png" width="32" height="32"/></svg>`;
    const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(maliciousSvg, "utf8").toString("base64")}`;
    const svgSources: PreviewSources = {
      repository: "/repo",
      old: { revision: "a".repeat(40), path: "icons/badge.svg" },
      new: { revision: "b".repeat(40), path: "icons/badge.svg" },
    };

    filePreview.mockImplementation((_repo, source) =>
      Promise.resolve(imageResult(source === svgSources.old ? "old" : "new", { dataUrl: svgDataUrl })),
    );
    const svgView = render(BinaryPreview, { sources: svgSources, generation: 1, disabled: false });

    const oldImg = await screen.findByAltText("改动前：icons/badge.svg");
    const newImg = await screen.findByAltText("改动后：icons/badge.svg");
    expect(oldImg.tagName).toBe("IMG");
    expect(newImg.tagName).toBe("IMG");
    expect(oldImg.getAttribute("src")).toBe(svgDataUrl);
    expect(oldImg.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(svgView.container.querySelector("script")).toBeNull();
    // 容器内除了内置 Icon 的 svg 外不得把目标 SVG 文本注入 DOM
    expect(svgView.container.innerHTML).not.toContain("__svgXss");
    expect((window as unknown as { __svgXss?: boolean }).__svgXss).toBeUndefined();
    svgView.unmount();

    // 恶意非图片 URL（如 javascript: / data:text/html）必须被客户端守卫拦截，不得写入 <img src>
    filePreview.mockImplementation((_repo, source) =>
      Promise.resolve(
        imageResult(source === sources.old ? "old" : "new", {
          dataUrl: source === sources.old ? "javascript:alert(1)" : "data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=",
        }),
      ),
    );
    render(BinaryPreview, { sources, generation: 1, disabled: false });
    await waitFor(() => expect(screen.getAllByText(/不受信任或格式无效/)).toHaveLength(2));
    expect(document.querySelectorAll("img")).toHaveLength(0);
  });

  it("新增与删除图片仅展示有效单侧，不伪造另一侧图像", async () => {
    // 删除图片：仅 old 有效
    filePreview.mockResolvedValue(imageResult("old", { size: 512 }));
    const deletedView = render(BinaryPreview, {
      sources: { ...sources, new: null },
      generation: 1,
      disabled: false,
    });
    const oldImg = await screen.findByAltText("改动前：assets/logo.png");
    expect(oldImg).toBeTruthy();
    expect(screen.queryByAltText(/改动后/)).toBeNull();
    expect(screen.getByText("已删除")).toBeTruthy();
    expect(screen.getByText("没有改动后版本，无法并排比较")).toBeTruthy();
    deletedView.unmount();

    // 新增图片（双源下 old 为 missing）：自动切至 new 侧并标注「新增」
    filePreview.mockImplementation((_repo, source) =>
      Promise.resolve(
        source === sources.old
          ? imageResult("old", { kind: "missing", dataUrl: null, size: null, message: "此版本中没有文件。" })
          : imageResult("new", { size: 768 }),
      ),
    );
    const addedMissingView = render(BinaryPreview, { sources, generation: 1, disabled: false });
    expect(await screen.findByAltText("改动后：assets/logo.png")).toBeTruthy();
    expect(screen.queryByAltText("改动前：assets/logo.png")).toBeNull();
    expect(screen.getByText("新增")).toBeTruthy();
    addedMissingView.unmount();

    // 新增图片（历史/MR-PR/compare/未跟踪储藏契约：sources.old === null + diffMode: true）
    const addedOnlySources: PreviewSources = {
      repository: "/repo",
      old: null,
      new: { revision: "b".repeat(40), path: "assets/added.png" },
    };
    filePreview.mockResolvedValue(imageResult("new", { size: 768 }));
    render(BinaryPreview, {
      sources: addedOnlySources,
      generation: 1,
      disabled: false,
      diffMode: true,
      newSize: 768,
    });
    expect(await screen.findByAltText("改动后：assets/added.png")).toBeTruthy();
    expect(screen.queryByAltText(/当前文件/)).toBeNull();
    expect(screen.queryByAltText(/改动前/)).toBeNull();
    expect(screen.getByRole("region", { name: "改动后预览" })).toBeTruthy();
    expect(screen.getByText("新增")).toBeTruthy();
    expect(screen.getByText("没有改动前版本，无法并排比较")).toBeTruthy();
    expect((screen.getByRole("button", { name: "改动前" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "卷帘" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("超限、损坏与远端组件缺少能力时优雅降级为二进制体积摘要并明确说明原因", async () => {
    // 1. 远端 SSH 组件缺少 filePreview 能力（图片文件）
    filePreview.mockRejectedValue({
      code: "unsupported_capability",
      message: "远端组件版本过旧，不支持文件预览。",
    });
    const remoteView = render(BinaryPreview, {
      sources,
      generation: 1,
      disabled: false,
      oldSize: 4096,
      newSize: 8192,
    });
    await waitFor(() =>
      expect(document.querySelectorAll("[data-preview-fallback='remote-unsupported']")).toHaveLength(2),
    );
    expect(screen.getAllByText("远端组件暂不支持图片预览")).toHaveLength(2);
    expect(screen.getAllByText(/请升级 SSH 远端组件以启用图片可视化对比/)).toHaveLength(2);
    expect(screen.getAllByText(/4 KB → 8 KB.*增大 4 KB/)).toHaveLength(2);
    remoteView.unmount();

    // 1b. 远端 SSH 组件缺少 filePreview 能力（非图片压缩包/LFS 文件使用通用文件预览文案）
    const archiveSources: PreviewSources = {
      repository: "/repo",
      old: { revision: "a".repeat(40), path: "dist/release.zip" },
      new: { revision: "b".repeat(40), path: "dist/release.zip" },
    };
    const remoteArchiveView = render(BinaryPreview, {
      sources: archiveSources,
      generation: 1,
      disabled: false,
      oldSize: 4096,
      newSize: 8192,
    });
    await waitFor(() =>
      expect(document.querySelectorAll("[data-preview-fallback='remote-unsupported']")).toHaveLength(2),
    );
    expect(screen.getAllByText("远端组件暂不支持文件预览")).toHaveLength(2);
    expect(screen.getAllByText(/请升级 SSH 远端组件以启用文件预览/)).toHaveLength(2);
    expect(screen.queryByText(/图片预览|图片可视化对比/)).toBeNull();
    expect(screen.getAllByText(/4 KB → 8 KB.*增大 4 KB/)).toHaveLength(2);
    remoteArchiveView.unmount();

    // 2. 体积超限
    filePreview.mockImplementation((_repo, source) =>
      Promise.resolve(
        source === sources.old
          ? imageResult("old", { size: 1024 })
          : imageResult("new", {
              kind: "unsupported",
              dataUrl: null,
              size: 20 * 1024 * 1024,
              message: "文件超过 16 MB 预览上限。",
            }),
      ),
    );
    const bigView = render(BinaryPreview, { sources, generation: 1, disabled: false });
    await screen.findByAltText("改动前：assets/logo.png");
    const fallback = document.querySelector("[data-preview-fallback='unsupported']")!;
    expect(fallback).toBeTruthy();
    expect(fallback.textContent).toContain("文件超过 16 MB 预览上限");
    expect(fallback.textContent).toContain("1 KB → 20 MB");
    expect((screen.getByRole("button", { name: "卷帘" }) as HTMLButtonElement).disabled).toBe(true);
    bigView.unmount();

    // 3. 图片损坏（服务端返回 error）
    filePreview.mockImplementation((_repo, source) =>
      Promise.resolve(
        imageResult(source === sources.old ? "old" : "new", {
          kind: "error",
          dataUrl: null,
          size: 320,
          message: "图片文件损坏或格式不受支持。",
        }),
      ),
    );
    render(BinaryPreview, { sources, generation: 1, disabled: false });
    await waitFor(() =>
      expect(document.querySelectorAll("[data-preview-fallback='error']")).toHaveLength(2),
    );
    expect(screen.getAllByText("图片文件损坏或格式不受支持。")).toHaveLength(2);
  });
});

describe("R6/R7：DiffView 工具条分组、Hunk 上下文锚点与图片差异集成", () => {
  beforeEach(() => {
    filePreview.mockReset();
  });

  function sampleTextDiff(): DiffResponse {
    return {
      generation: 1,
      path: "src/engine.ts",
      staged: false,
      binary: false,
      text: null,
      complete: true,
      truncated: false,
      snapshot: "snap-1",
      offset: 0,
      totalLines: 5,
      additions: 1,
      deletions: 1,
      oldSize: null,
      newSize: null,
      summary: "",
      lines: [
        { kind: "hunk", text: "@@ -10,4 +10,4 @@ export function computeLayout(width: number)", oldNo: null, newNo: null, hunkIndex: 0 },
        { kind: "context", text: " const margin = 8;", oldNo: 10, newNo: 10, hunkIndex: 0 },
        { kind: "del", text: "-return width - margin;", oldNo: 11, newNo: null, hunkIndex: 0 },
        { kind: "add", text: "+return Math.max(0, width - margin);", oldNo: null, newNo: 11, hunkIndex: 0 },
        { kind: "context", text: " }", oldNo: 12, newNo: 12, hunkIndex: 0 },
      ],
      hunks: [
        {
          index: 0,
          header: "@@ -10,4 +10,4 @@ export function computeLayout(width: number)",
          startLine: 0,
          lineCount: 5,
          complete: true,
          stageable: true,
        },
      ],
    };
  }

  it("渲染工具条动作分组、Hunk 行范围胶囊与函数/类上下文锚点，且不破坏按块/按行暂存", async () => {
    const onStageHunk = vi.fn();
    const onStageLines = vi.fn();
    const onEdit = vi.fn();

    render(DiffView, {
      selection: { path: "src/engine.ts", side: "unstaged" },
      diff: sampleTextDiff(),
      error: null,
      loading: false,
      disabled: false,
      onStageHunk,
      onStageLines,
      onEdit,
      onLoadMore: () => {},
    });

    const toolbar = document.querySelector(".diff-toolbar")!;
    expect(toolbar.querySelector("[data-toolbar-group='context']")).toBeTruthy();
    expect(toolbar.querySelector("[data-toolbar-group='actions']")).toBeTruthy();
    expect(toolbar.querySelector("[data-toolbar-group='pick']")).toBeTruthy();
    expect(toolbar.querySelector("[data-toolbar-group='layout']")).toBeTruthy();
    expect(toolbar.querySelector("[data-toolbar-group='overflow']")).toBeTruthy();
    expect(toolbar.querySelectorAll(".diff-toolbar-group:empty")).toHaveLength(0);

    // Hunk 行范围胶囊与上下文符号锚点同时展示
    const hunkAt = document.querySelector(".hunk-caption .hunk-at")!;
    const hunkAnchor = document.querySelector(".hunk-caption [data-hunk-context-anchor]")!;
    expect(hunkAt.textContent).toBe("第 10–13 行");
    expect(hunkAnchor.textContent).toContain("export function computeLayout(width: number)");

    // 按块暂存照常触发
    await fireEvent.click(screen.getByRole("button", { name: "暂存此块" }));
    expect(onStageHunk).toHaveBeenCalledTimes(1);

    // 切至并排视图仍保留 Hunk 行范围胶囊与上下文锚点
    await fireEvent.click(screen.getByRole("button", { name: "并排" }));
    expect(document.querySelector(".side-hunk .hunk-at")?.textContent).toBe("第 10–13 行");
    expect(document.querySelector(".side-hunk [data-hunk-context-anchor]")?.textContent).toContain(
      "export function computeLayout(width: number)",
    );

    // 开启行选并选中一行后暂存选中行，验证 pick 组高亮与回调准确
    await fireEvent.click(screen.getByRole("button", { name: "选择行" }));
    expect(toolbar.querySelector("[data-toolbar-group='pick']")?.getAttribute("data-picking")).toBe("true");
    const pickButtons = document.querySelectorAll<HTMLButtonElement>("[data-line-pick]");
    expect(pickButtons.length).toBeGreaterThan(0);
    await fireEvent.click(pickButtons[0]);
    await fireEvent.click(screen.getByRole("button", { name: "暂存选中行" }));
    expect(onStageLines).toHaveBeenCalledTimes(1);
  });

  it("DiffView 收到图片 PreviewSources 时挂载 BinaryPreview 并透传 oldSize/newSize 支撑降级卡片", async () => {
    filePreview.mockRejectedValue({
      code: "remote_unsupported",
      message: "远端暂不支持预览。",
    });
    const imageDiff: DiffResponse = {
      generation: 3,
      path: "assets/logo.png",
      staged: false,
      binary: true,
      text: null,
      complete: true,
      truncated: false,
      snapshot: "snap-img",
      offset: 0,
      totalLines: 0,
      additions: 0,
      deletions: 0,
      oldSize: 2048,
      newSize: 1024,
      summary: "",
      preview: sources,
      lines: [],
      hunks: [],
    };
    render(DiffView, {
      selection: { path: "assets/logo.png", side: "unstaged" },
      diff: imageDiff,
      error: null,
      loading: false,
      disabled: false,
      onStageHunk: () => {},
      onLoadMore: () => {},
    });
    const region = await screen.findByRole("region", { name: "文件内容预览" });
    await waitFor(() =>
      expect(within(region).getAllByText(/2 KB → 1 KB.*减小 1 KB/).length).toBeGreaterThan(0),
    );
  });

  it("DiffView 渲染提交历史/MR-PR 新增图片（sources.old === null）时透传 diffMode，展示「新增」徽标与「改动后」标签", async () => {
    filePreview.mockResolvedValue(imageResult("new", { size: 1536 }));
    const addedImageDiff: DiffResponse = {
      generation: 4,
      path: "assets/new-banner.png",
      staged: false,
      binary: true,
      text: null,
      complete: true,
      truncated: false,
      snapshot: "snap-added-img",
      offset: 0,
      totalLines: 0,
      additions: 0,
      deletions: 0,
      oldSize: null,
      newSize: 1536,
      summary: "",
      preview: {
        repository: "/repo",
        old: null,
        new: { revision: "c".repeat(40), path: "assets/new-banner.png" },
      },
      lines: [],
      hunks: [],
    };
    render(DiffView, {
      selection: { path: "assets/new-banner.png", side: "unstaged" },
      diff: addedImageDiff,
      error: null,
      loading: false,
      disabled: false,
      readOnly: true,
      onStageHunk: () => {},
      onLoadMore: () => {},
    });
    const region = await screen.findByRole("region", { name: "文件内容预览" });
    expect(await within(region).findByAltText("改动后：assets/new-banner.png")).toBeTruthy();
    expect(within(region).queryByText("当前文件")).toBeNull();
    expect(within(region).getByText("新增")).toBeTruthy();
    expect(within(region).getByText("没有改动前版本，无法并排比较")).toBeTruthy();
  });
});
