import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GITIGNORE_TEMPLATES, gitignoreTemplate, insertTemplate } from "../src/lib/gitignore-templates";
import type { IgnoreFileContent, IgnoreFileKind, StatusSnapshot } from "../src/lib/types";
import { pickMenu } from "./select-menu-helpers";

const api = vi.hoisted(() => ({
  ignoreFileRead: vi.fn(),
  ignoreFileWrite: vi.fn(),
  ignoredTrackedFiles: vi.fn(),
  untrackPaths: vi.fn(),
}));
const remoteHasCapability = vi.hoisted(() => vi.fn(() => true));

vi.mock("../src/lib/api", () => ({ api, remoteHasCapability }));

import IgnoreRulesDialog, { ignoreRulesUnavailableReason } from "../src/lib/components/IgnoreRulesDialog.svelte";

function snapshot(generation: number): StatusSnapshot {
  return {
    generation,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: null,
      ahead: null,
      behind: null,
      liveRemoteChecked: false,
      remoteCheckedAtMs: null,
      remoteCheckStale: false,
    },
    files: [],
  } as unknown as StatusSnapshot;
}

function file(kind: IgnoreFileKind, content: string, generation = 4, exists = true): IgnoreFileContent {
  return { generation, kind, path: kind === "gitignore" ? ".gitignore" : ".git/info/exclude", exists, content, hash: exists ? `hash-${content.length}` : "" };
}

function editor(): HTMLTextAreaElement {
  return document.querySelector<HTMLTextAreaElement>("[data-ignore-editor]")!;
}

async function renderDialog(props: Record<string, unknown> = {}) {
  const view = render(IgnoreRulesDialog, { props: { path: "/repo", generation: 3, nextId: () => 11, onClose: vi.fn(), ...props } });
  await waitFor(() => expect(editor()).toBeTruthy());
  return view;
}

describe("gitignore 模板", () => {
  it("覆盖常见语言、工具与系统", () => {
    expect(GITIGNORE_TEMPLATES.map((template) => template.id)).toEqual(["node", "rust", "python", "java", "go", "dotnet", "cpp", "macos", "windows", "linux", "jetbrains", "vscode"]);
  });

  it("不收录常被有意提交的条目，可能被提交的输出目录在说明里点明", () => {
    expect(gitignoreTemplate("go")!.lines).not.toContain("vendor/");
    expect(gitignoreTemplate("windows")!.lines).not.toContain("*.lnk");
    for (const id of ["node", "python"]) {
      const template = gitignoreTemplate(id)!;
      expect(template.lines).toContain("dist/");
      expect(template.detail).toContain("dist/");
      expect(template.detail).toContain("build/");
    }
  });

  it("插入为带注释头的块，跳过已有规则；全部已存在时不改动", () => {
    const node = gitignoreTemplate("node")!;
    const first = insertTemplate("node_modules/\n.env\n", node);
    expect(first.content.startsWith("node_modules/\n.env\n\n# Node\ndist/\n")).toBe(true);
    expect(first.skipped).toEqual(["node_modules/"]);
    expect(first.added).not.toContain("node_modules/");
    const again = insertTemplate(first.content, node);
    expect(again.added).toEqual([]);
    expect(again.content).toBe(first.content);
    expect(insertTemplate("", gitignoreTemplate("rust")!).content).toBe("# Rust\ntarget/\n**/*.rs.bk\n*.pdb\n");
    expect(insertTemplate("a\r\n", gitignoreTemplate("rust")!).content).toBe("a\r\n\r\n# Rust\r\ntarget/\r\n**/*.rs.bk\r\n*.pdb\r\n");
  });
});

describe("IgnoreRulesDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    remoteHasCapability.mockReturnValue(true);
    api.ignoreFileRead.mockImplementation(async (_path: string, kind: IgnoreFileKind) =>
      kind === "gitignore" ? file("gitignore", "node_modules/\n") : file("exclude", "", 4, false),
    );
    api.ignoredTrackedFiles.mockResolvedValue({ generation: 6, paths: ["dist/app.js", "dist/app.css"], total: 2, truncated: false });
  });

  afterEach(() => cleanup());

  it("两个页签分别读取，模板插入去重，保存携带读取时的哈希并列出被忽略的已跟踪文件", async () => {
    const onGeneration = vi.fn();
    const onSnapshot = vi.fn();
    api.ignoreFileWrite.mockImplementation(async (_p: string, kind: IgnoreFileKind, content: string) => ({
      generation: 5,
      file: file(kind, content, 5),
      snapshot: snapshot(5),
    }));
    await renderDialog({ onGeneration, onSnapshot });
    expect(api.ignoreFileRead).toHaveBeenCalledWith("/repo", "gitignore", 3, 11);
    expect(editor().value).toBe("node_modules/\n");

    await pickMenu("插入模板", "node");
    expect(editor().value).toContain("# Node\ndist/");
    expect(editor().value.match(/node_modules\//g)).toHaveLength(1);
    expect(document.querySelector("[data-ignore-template-note]")?.textContent).toContain("跳过已有的 1 条");
    expect(document.querySelector('[data-ignore-tab="gitignore"]')?.textContent).toContain("•");

    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-ignore-save]")!);
    await waitFor(() => expect(api.ignoreFileWrite).toHaveBeenCalledWith("/repo", "gitignore", editor().value, "hash-14", 4, 11));
    expect(onGeneration).toHaveBeenCalledWith(5);
    expect(onSnapshot).toHaveBeenCalledWith(snapshot(5));
    await waitFor(() => expect(api.ignoredTrackedFiles).toHaveBeenCalledWith("/repo", 5, 11));
    await waitFor(() => expect(document.querySelectorAll("[data-ignore-tracked-path]")).toHaveLength(2));

    // info/exclude 页签：文件尚不存在，保存时 expectedHash 为空串
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-ignore-tab="exclude"]')!);
    await waitFor(() => expect(api.ignoreFileRead).toHaveBeenCalledWith("/repo", "exclude", 6, 11));
    await waitFor(() => expect(editor().dataset.ignoreEditor).toBe("exclude"));
    expect(document.querySelector("#ignore-tab-panel")?.textContent).toContain("尚不存在");
    await fireEvent.input(editor(), { target: { value: "*.local\n" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-ignore-save]")!);
    await waitFor(() => expect(api.ignoreFileWrite).toHaveBeenLastCalledWith("/repo", "exclude", "*.local\n", "", 6, 11));
  });

  it("保存冲突时提示重新加载，重新加载后读取当前内容", async () => {
    api.ignoreFileWrite.mockRejectedValueOnce({ code: "file_changed", message: "忽略规则文件在读取后已被修改，未保存。请重新加载或对比后再保存。" });
    await renderDialog();
    await fireEvent.input(editor(), { target: { value: "node_modules/\n*.log\n" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-ignore-save]")!);
    const alert = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-ignore-error="file_changed"]');
      if (!found) throw new Error("没有冲突提示");
      return found;
    });
    expect(alert.textContent).toContain("已被修改");
    expect(document.querySelector<HTMLButtonElement>("[data-ignore-save]")!.disabled).toBe(true);
    expect(editor().value).toBe("node_modules/\n*.log\n");

    api.ignoreFileRead.mockResolvedValueOnce(file("gitignore", "external\n", 7));
    await fireEvent.click(alert.querySelector<HTMLButtonElement>("[data-ignore-reload]")!);
    await waitFor(() => expect(editor().value).toBe("external\n"));
    expect(document.querySelector("[data-ignore-error]")).toBeNull();
  });

  it("勾选被忽略的已跟踪文件后取消跟踪", async () => {
    const onSnapshot = vi.fn();
    api.untrackPaths.mockResolvedValue({ generation: 8, untracked: ["dist/app.js"], snapshot: snapshot(8) });
    await renderDialog({ onSnapshot });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-ignore-check-tracked]")!);
    await waitFor(() => expect(document.querySelectorAll("[data-ignore-tracked-path]")).toHaveLength(2));
    const untrack = document.querySelector<HTMLButtonElement>("[data-ignore-untrack]")!;
    expect(untrack.disabled).toBe(true);
    expect(untrack.title).toContain("请先勾选");
    await fireEvent.click(document.querySelector<HTMLInputElement>('[data-ignore-tracked-path="dist/app.js"]')!);
    expect(untrack.textContent).toContain("（1）");
    await fireEvent.click(untrack);
    await waitFor(() => expect(api.untrackPaths).toHaveBeenCalledWith("/repo", ["dist/app.js"], 6, 11));
    await waitFor(() => expect(document.querySelectorAll("[data-ignore-tracked-path]")).toHaveLength(1));
    expect(onSnapshot).toHaveBeenCalledWith(snapshot(8));
  });

  it("被忽略的已跟踪文件超出上限时说明仅显示部分", async () => {
    api.ignoredTrackedFiles.mockResolvedValue({ generation: 4, paths: ["a"], total: 9000, truncated: true });
    await renderDialog();
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-ignore-check-tracked]")!);
    await waitFor(() => expect(document.querySelector("[data-ignore-tracked-truncated]")?.textContent).toContain("共 9000 个"));
  });

  it("有未保存修改时关闭先确认", async () => {
    const onClose = vi.fn();
    await renderDialog({ onClose });
    await fireEvent.input(editor(), { target: { value: "changed\n" } });
    await fireEvent.click([...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "关闭")!);
    expect(onClose).not.toHaveBeenCalled();
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-ignore-discard-confirm]")!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("远端组件缺少忽略规则能力时禁用并提示升级，不发送读取", async () => {
    remoteHasCapability.mockImplementation(((_key: string, op: string) => op !== "untrackPaths") as never);
    render(IgnoreRulesDialog, { props: { path: "ssh-remote://h/repo", generation: 3, nextId: () => 1, onClose: vi.fn() } });
    await screen.findByText(/升级远端组件/);
    expect(api.ignoreFileRead).not.toHaveBeenCalled();
    expect(document.querySelector("[data-ignore-save]")).toBeNull();
    expect(ignoreRulesUnavailableReason("/repo")).toBeNull();
    expect(ignoreRulesUnavailableReason("x", () => true)).toBeNull();
  });
});
