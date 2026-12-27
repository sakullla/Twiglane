import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import MarkdownPreview from "../src/lib/components/MarkdownPreview.svelte";
import { parseMarkdownDocument } from "../src/lib/markdown/parser";
import type { MarkdownImageResult } from "../src/lib/markdown/types";

/** 可手动投递结果的 Worker 替身：用来验证切换/隐藏时旧解析被终止且迟到结果不渲染。 */
class ControlledWorker {
  static created: ControlledWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  terminate = vi.fn();
  postMessage = vi.fn();
  constructor() { ControlledWorker.created.push(this); }
}

const cancelHighlight = vi.hoisted(() => vi.fn());
const highlightLines = vi.hoisted(() => vi.fn(() => cancelHighlight));

vi.mock("../src/lib/syntax/client", () => ({ highlightLines }));

beforeEach(() => {
  vi.stubGlobal("Worker", undefined);
  vi.stubGlobal("IntersectionObserver", undefined);
  highlightLines.mockClear();
  cancelHighlight.mockClear();
});

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("Markdown 阅读：HTML 不执行，远程图不自动加载，迟到结果作废", async () => {
  await runSteps([
    ["显示排版、只读任务和表格，不把 HTML 或链接转换成可执行 DOM", async () => {
      const onLink = vi.fn();
      const { container } = render(MarkdownPreview, { text: "# 说明\n\n<script>globalThis.bad=1</script>\n\n[危险](javascript:alert(1))\n\n[外部](https://example.com)\n\n- [x] 已检查\n\n|名称|值|\n|---|---|\n|a|b|", documentKey: "a", onLink });
      await screen.findByRole("heading", { name: "说明" });
      expect(container.querySelector("script")).toBeNull();
      expect(container.textContent).toContain("<script>globalThis.bad=1</script>");
      expect(container.querySelector("[href^='javascript']")).toBeNull();
      expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true);
      expect(screen.getByRole("table")).toBeTruthy();
      expect(onLink).not.toHaveBeenCalled();
      const link = screen.getByRole("link", { name: "外部" });
      expect(link.getAttribute("href")).toMatch(/^#.+-document$/);
      await fireEvent.click(link);
      expect(onLink).toHaveBeenCalledWith("https://example.com");
    }],
    ["远程图片不自动加载，本地图片经回调读取；回调返回外部 URL 不进入 img", async () => {
      const onLoadImage = vi.fn(async (href: string): Promise<MarkdownImageResult> => ({ dataUrl: href.startsWith("https") ? "https://evil.invalid/a.png" : "data:image/png;base64,YWJj" }));
      const { container } = render(MarkdownPreview, { text: "![本地图](img/a.png)\n\n![远程图](https://example.com/a.png)", documentKey: "a", onLoadImage });
      await screen.findByText("远程图片尚未加载");
      await waitFor(() => expect(onLoadImage).toHaveBeenCalledTimes(1));
      expect(onLoadImage.mock.calls[0][0]).toBe("img/a.png");
      expect(container.querySelector('img[src^="https"]')).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "加载图片" }));
      await screen.findByText("图片不可用或格式不受支持。");
      expect(onLoadImage).toHaveBeenCalledTimes(2);
      expect(container.querySelector('img[src^="https"]')).toBeNull();
    }],
    ["换文档与隐藏取消旧图片请求，旧结果不能覆盖当前文档", async () => {
      let complete!: (result: MarkdownImageResult) => void;
      const signals: AbortSignal[] = [];
      const onLoadImage = vi.fn((_href: string, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise<MarkdownImageResult>((resolve) => { complete = resolve; });
      });
      const view = render(MarkdownPreview, { text: "![old](old.png)", documentKey: "old", onLoadImage });
      await waitFor(() => expect(onLoadImage).toHaveBeenCalledTimes(1));
      await view.rerender({ text: "# 新文档", documentKey: "new", onLoadImage });
      await screen.findByRole("heading", { name: "新文档" });
      expect(signals[0].aborted).toBe(true);
      complete({ dataUrl: "data:image/png;base64,YWJj" });
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(view.container.querySelector("img")).toBeNull();
    }],
    ["切换文档先终止旧解析，迟到结果不能覆盖新文档", async () => {
      ControlledWorker.created = [];
      vi.stubGlobal("Worker", ControlledWorker);
      const view = render(MarkdownPreview, { text: "# 旧文", documentKey: "old" });
      await waitFor(() => expect(ControlledWorker.created).toHaveLength(1));
      const old = ControlledWorker.created[0];
      await view.rerender({ text: "# 新文", documentKey: "new" });
      await waitFor(() => expect(ControlledWorker.created).toHaveLength(2));
      expect(old.terminate).toHaveBeenCalled();
      old.onmessage?.({ data: parseMarkdownDocument("# 旧文") } as MessageEvent);
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByRole("heading", { name: "旧文" })).toBeNull();
      ControlledWorker.created[1].onmessage?.({ data: parseMarkdownDocument("# 新文") } as MessageEvent);
      expect(await screen.findByRole("heading", { name: "新文" })).toBeTruthy();
    }],
    ["隐藏阅读区时终止在途解析，迟到结果不渲染", async () => {
      ControlledWorker.created = [];
      vi.stubGlobal("Worker", ControlledWorker);
      const props = { text: "# 隐藏", documentKey: "hidden" };
      const view = render(MarkdownPreview, props);
      await waitFor(() => expect(ControlledWorker.created).toHaveLength(1));
      const worker = ControlledWorker.created[0];
      await view.rerender({ ...props, active: false });
      expect(worker.terminate).toHaveBeenCalled();
      worker.onmessage?.({ data: parseMarkdownDocument("# 隐藏") } as MessageEvent);
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByRole("heading", { name: "隐藏" })).toBeNull();
    }],
  ]);
}, 5 * STEP_TIMEOUT);
