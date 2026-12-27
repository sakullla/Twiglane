import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import type { FileEntryRequest, FileEntryResult } from "../src/lib/types";

import FileOperationDialog, { validateEntryName, validateEntryPath } from "../src/lib/components/FileOperationDialog.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

function ok(request: FileEntryRequest): FileEntryResult {
  return { ok: true, code: "ok", message: "完成", path: request.target };
}

function props(overrides: Record<string, unknown> = {}) {
  return {
    action: "createFile" as const,
    path: "src/lib",
    kind: "directory" as const,
    disabled: false,
    draftPaths: [] as string[],
    onClose: vi.fn(),
    onSubmit: vi.fn(async (request: FileEntryRequest) => ok(request)),
    ...overrides,
  };
}

function submitButton(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>("[data-entry-submit]")!;
}

async function type(inputSelector: string, value: string) {
  await fireEvent.input(document.querySelector(inputSelector)!, { target: { value } });
}

const entries = [
  { path: "src/a.ts", kind: "file" as const },
  { path: "docs/guide.md", kind: "file" as const },
];

describe("文件操作表单的纯校验", () => {
  it("文件操作校验路径，失败保留输入，在途锁定，部分失败停止后续写入", async () => {
    await runSteps([
      ["名称不接受路径分隔符、相对层级与控制字符", () => {
        expect(validateEntryName("notes.md")).toBeNull();
        expect(validateEntryName("  ")).toContain("先填写名称");
        expect(validateEntryName("a/b")).toContain("路径分隔符");
        expect(validateEntryName("a\\b")).toContain("路径分隔符");
        expect(validateEntryName("..")).toContain("不能是 . 或 ..");
        expect(validateEntryName(".git")).toContain("不能新建 .git");
        expect(validateEntryName("a\u0007b")).toContain("控制字符");
      }],
      ["目标路径只接受仓库内相对路径", () => {
        expect(validateEntryPath("src/lib/notes.md")).toBeNull();
        expect(validateEntryPath("/etc/passwd")).toContain("相对路径");
        expect(validateEntryPath("C:/work/demo/a.md")).toContain("相对路径");
        expect(validateEntryPath("src//a.md")).toContain("空层级");
        expect(validateEntryPath("src/../a.md")).toContain("..");
        expect(validateEntryPath("src/.git/config")).toContain(".git");
        expect(validateEntryPath("src\\a.md")).toContain("/");
      }],
      ["名称非法时就地说明并保留输入，不调用命令", async () => {
        const p = props({ action: "createFile", path: "src/lib", kind: "directory" });
        render(FileOperationDialog, { props: p as never });
        await type("[data-entry-input='name']", "a/b");
        await fireEvent.click(submitButton());
        expect(document.querySelector("[data-entry-problem]")?.textContent).toContain("路径分隔符");
        expect(p.onSubmit).not.toHaveBeenCalled();
        expect(p.onClose).not.toHaveBeenCalled();
        expect(document.querySelector<HTMLInputElement>("[data-entry-input='name']")!.value).toBe("a/b");
      }],
      ["提交失败保留原因与已填内容，改一处后可以再次提交", async () => {
        const onSubmit = vi
          .fn<(request: FileEntryRequest) => Promise<FileEntryResult>>()
          .mockResolvedValueOnce({ ok: false, code: "target_exists", message: "目标已存在：src/lib/a.md", path: "src/lib/a.md" })
          .mockImplementation(async (request) => ok(request));
        const p = props({ action: "createFile", path: "src/lib", kind: "directory", onSubmit });
        render(FileOperationDialog, { props: p as never });
        await type("[data-entry-input='name']", "a.md");
        await fireEvent.click(submitButton());
        await waitFor(() => expect(document.querySelector("[data-entry-error]")?.textContent).toContain("目标已存在"));
        expect(p.onClose).not.toHaveBeenCalled();
        expect(document.querySelector<HTMLInputElement>("[data-entry-input='name']")!.value).toBe("a.md");

        await type("[data-entry-input='name']", "b.md");
        expect(document.querySelector("[data-entry-error]")).toBeNull();
        await fireEvent.click(submitButton());
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
        expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ target: "src/lib/b.md" }));
        await waitFor(() => expect(p.onClose).toHaveBeenCalled());
      }],
      ["写入在途时提交与取消都锁住，同一次操作不会被发送两次", async () => {
        let finish!: (result: FileEntryResult) => void;
        const onSubmit = vi.fn(() => new Promise<FileEntryResult>((resolve) => (finish = resolve)));
        const p = props({ action: "createFile", path: "src/lib", kind: "directory", onSubmit });
        render(FileOperationDialog, { props: p as never });
        await type("[data-entry-input='name']", "a.md");
        await fireEvent.click(submitButton());
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        const button = submitButton();
        expect(button.disabled).toBe(true);
        expect(button.getAttribute("aria-busy")).toBe("true");
        await fireEvent.click(button);
        await fireEvent.click(document.querySelector<HTMLButtonElement>(".create-form-actions .btn-secondary")!);
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(p.onClose).not.toHaveBeenCalled();

        finish({ ok: true, code: "ok", message: "", path: "src/lib/a.md" });
        await waitFor(() => expect(p.onClose).toHaveBeenCalledTimes(1));
      }],
      ["移动沿用原路径作默认值；改成相同路径或把目录挪进自己都要先拦住", async () => {
        const p = props({ action: "move", path: "src/lib", kind: "directory" });
        render(FileOperationDialog, { props: p as never });
        const input = document.querySelector<HTMLInputElement>("[data-entry-input='target']")!;
        expect(input.value).toBe("src/lib");
        await fireEvent.click(submitButton());
        expect(document.querySelector("[data-entry-problem]")?.textContent).toContain("不能与源路径相同");
        expect(p.onSubmit).not.toHaveBeenCalled();

        await type("[data-entry-input='target']", "src/lib/deep");
        await fireEvent.click(submitButton());
        expect(document.querySelector("[data-entry-problem]")?.textContent).toContain("子目录");
        expect(p.onSubmit).not.toHaveBeenCalled();

        await type("[data-entry-input='target']", "src/lib2");
        await fireEvent.click(submitButton());
        await waitFor(() => expect(p.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ target: "src/lib2" })));
      }],
      ["目录移进自身会在写入前拦截", async () => {
        const p = props({
          action: "move",
          path: "src",
          kind: "directory",
          entries: [{ path: "src", kind: "directory" }, { path: "docs", kind: "directory" }],
        });
        render(FileOperationDialog, { props: p as never });
        await type("[data-entry-input='target']", "src/child");
        await fireEvent.click(submitButton());
        expect(document.querySelector("[data-entry-problem]")?.textContent).toContain("子目录");
        expect(p.onSubmit).not.toHaveBeenCalled();
      }],
      ["部分失败就停止后续写入，并明确已完成与未处理数量", async () => {
        const onSubmit = vi.fn()
          .mockImplementationOnce(async (request: FileEntryRequest) => ok(request))
          .mockResolvedValueOnce({ ok: false, code: "target_exists", message: "目标已存在。", path: "archive/guide.md" });
        const p = props({ action: "copy", path: entries[0].path, kind: "file", entries, onSubmit });
        render(FileOperationDialog, { props: p as never });
        await type("[data-entry-input='target']", "archive");
        await fireEvent.click(submitButton());
        await waitFor(() => expect(document.querySelector("[data-entry-error]")?.textContent).toContain("已完成 1 项，其余 1 项未处理"));
        expect(onSubmit).toHaveBeenCalledTimes(2);
        expect(p.onClose).not.toHaveBeenCalled();
      }],
    ]);
  }, 8 * STEP_TIMEOUT);
});

describe("批量复制、移动与删除", () => {
  it("删除确认：默认回收站、永久删除、草稿阻止、失败、在途与整批", async () => {
    await runSteps([
      ["批量删除列出全部目标，默认进回收站并一次提交整批路径", async () => {
        const sources = ["src/a.ts", "docs/guide.md"];
        const p = props({ action: "delete", path: sources[0], kind: "file", entries, batchSources: sources });
        render(FileOperationDialog, { props: p as never });
        const dialog = screen.getByRole("dialog", { name: "删除 2 个项目" });
        expect(dialog.textContent).toContain("src/a.ts");
        expect(dialog.textContent).toContain("docs/guide.md");
        expect(dialog.textContent).toContain("移入系统回收站");
        await fireEvent.click(screen.getByRole("button", { name: "删除 2 个项目" }));
        // 一次提交：后端一次取锁、一次刷新，几千个文件也不会逐个抢锁。
        await waitFor(() => expect(p.onSubmit).toHaveBeenCalledTimes(1));
        expect((p.onSubmit.mock.calls[0] as unknown[])[1]).toEqual(sources);
        expect(p.onSubmit.mock.calls[0][0]).not.toHaveProperty("permanent");
        expect(p.onClose).toHaveBeenCalled();
      }],
      ["默认勾选回收站：明确说明落点，取消不提交", async () => {
        const p = props({ action: "delete", path: "src/lib/old", kind: "directory" });
        render(FileOperationDialog, { props: p as never });
        const dialog = screen.getByRole("dialog", { name: "删除" });
        const recycle = dialog.querySelector("[data-entry-recycle]") as HTMLInputElement;
        expect(recycle.checked).toBe(true);
        expect(dialog.textContent).toContain("系统回收站");
        expect(dialog.textContent).toContain("不会暂存、提交或推送");
        expect(dialog.textContent).toContain("目录及其内容会一起移入回收站");
        expect(dialog.textContent).toContain("可以稍后从系统回收站恢复");

        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        expect(p.onClose).toHaveBeenCalledTimes(1);
        expect(p.onSubmit).not.toHaveBeenCalled();
      }],
      ["确认后只提交删除动作，失败时说明保留在确认框里", async () => {
        const onSubmit = vi.fn().mockResolvedValue({ ok: false, code: "trash_failed", message: "系统回收站不可用。", path: "src/lib/old" });
        const p = props({ action: "delete", path: "src/lib/old", kind: "file", onSubmit });
        render(FileOperationDialog, { props: p as never });
        await fireEvent.click(screen.getByRole("button", { name: "移到回收站" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
          action: "delete",
          source: "src/lib/old",
          target: "",
          kind: "file",
        }));
        await waitFor(() => expect(screen.getByRole("dialog", { name: "删除" }).textContent).toContain("系统回收站不可用"));
        expect(p.onClose).not.toHaveBeenCalled();
      }],
      ["目标或其后代有草稿时确认按钮不可用，并说明涉及的路径", () => {
        const p = props({
          action: "delete",
          path: "src/lib",
          kind: "directory",
          draftPaths: ["src/lib/a.ts", "src/lib/deep/b.ts", "src/other.ts"],
        });
        render(FileOperationDialog, { props: p as never });
        const confirm = screen.getByRole("button", { name: "移到回收站" }) as HTMLButtonElement;
        expect(confirm.getAttribute("aria-disabled")).toBe("true");
        expect(document.getElementById(confirm.getAttribute("aria-describedby") ?? "")?.textContent).toContain("src/lib/a.ts");
        const dialog = screen.getByRole("dialog", { name: "删除" });
        expect(dialog.textContent).toContain("src/lib/a.ts");
        expect(dialog.textContent).toContain("src/lib/deep/b.ts");
        expect(dialog.textContent).not.toContain("src/other.ts");
        expect(p.onSubmit).not.toHaveBeenCalled();
      }],
      ["写入在途时确认框锁住，不会重复发送删除", async () => {
        let finish!: (result: FileEntryResult) => void;
        const onSubmit = vi.fn(() => new Promise<FileEntryResult>((resolve) => (finish = resolve)));
        const p = props({ action: "delete", path: "src/lib/old", kind: "file", onSubmit });
        render(FileOperationDialog, { props: p as never });
        await fireEvent.click(screen.getByRole("button", { name: "移到回收站" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        await fireEvent.click(screen.getByRole("button", { name: /正在移入回收站|移到回收站/ }));
        expect(onSubmit).toHaveBeenCalledTimes(1);
        finish({ ok: true, code: "ok", message: "", path: "src/lib/old" });
        await waitFor(() => expect(p.onClose).toHaveBeenCalledTimes(1));
      }],
      ["取消勾选回收站才变成永久删除：明确不可恢复，默认焦点仍在取消", async () => {
        const p = props({ action: "delete", path: "src/lib/old", kind: "directory" });
        render(FileOperationDialog, { props: p as never });
        const dialog = screen.getByRole("dialog", { name: "删除" });
        const recycle = dialog.querySelector("[data-entry-recycle]") as HTMLInputElement;
        await fireEvent.click(recycle);
        expect(recycle.checked).toBe(false);
        expect(dialog.textContent).toContain("此操作无法撤销");
        expect(dialog.textContent).toContain("目录及其全部内容会被永久删除");
        expect(dialog.textContent).toContain("不会经过系统回收站");
        expect(document.activeElement?.textContent).toBe("取消");
        await fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
        await waitFor(() => expect(p.onSubmit).toHaveBeenCalledWith({
          action: "delete",
          source: "src/lib/old",
          target: "",
          kind: "directory",
          permanent: true,
        }));
      }],
      ["批量永久删除同样一次提交整批路径，并带上永久标记", async () => {
        const sources = ["src/a.ts", "docs/b.md"];
        const p = props({
          action: "delete",
          path: sources[0],
          kind: "file",
          entries: sources.map((path) => ({ path, kind: "file" as const })),
          batchSources: sources,
        });
        render(FileOperationDialog, { props: p as never });
        const dialog = screen.getByRole("dialog", { name: "删除 2 个项目" });
        await fireEvent.click(dialog.querySelector("[data-entry-recycle]") as HTMLInputElement);
        await fireEvent.click(screen.getByRole("button", { name: "永久删除 2 个项目" }));
        await waitFor(() => expect(p.onSubmit).toHaveBeenCalledTimes(1));
        expect(p.onSubmit.mock.calls[0][0]).toMatchObject({ action: "delete", permanent: true });
        expect((p.onSubmit.mock.calls[0] as unknown[])[1]).toEqual(sources);
      }],
    ]);
  }, 7 * STEP_TIMEOUT);
});
