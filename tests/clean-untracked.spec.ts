import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { CleanPreview, CleanResult, OpenedRepository } from "../src/lib/types";

const api = vi.hoisted(() => ({
  cleanPreview: vi.fn(),
  cleanUntracked: vi.fn(),
}));

const remoteHasCapability = vi.hoisted(() => vi.fn(() => true));

vi.mock("../src/lib/api", () => ({
  api,
  remoteHasCapability,
}));

import CleanModal, { findCleanDraftConflicts } from "../src/lib/components/CleanModal.svelte";

function makeOpened(generation = 4, path = "/repo"): OpenedRepository {
  return {
    summary: { name: "demo", path },
    generation,
    snapshot: {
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
    },
    draft: "",
    watchDegraded: false,
  };
}

function makePreview(extra: Partial<CleanPreview> = {}): CleanPreview {
  return {
    generation: 5,
    includeDirectories: false,
    includeIgnored: false,
    entries: [
      { path: ".env.local", isDir: false, ignored: false },
      { path: "scratch.txt", isDir: false, ignored: false },
    ],
    totalCount: 2,
    truncated: false,
    note: "",
    ...extra,
  };
}

function makeCleanResult(removedPaths: string[]): CleanResult {
  return {
    generation: 6,
    removedPaths,
    note: `已永久删除 ${removedPaths.length} 项未跟踪文件。`,
    snapshot: { ...makeOpened(6).snapshot },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  remoteHasCapability.mockReturnValue(true);
});

afterEach(() => cleanup());

it("打开即 dry-run 预览，切换目录/忽略开关实时重读，排除保留项后仅清理已勾选路径", async () => {
  api.cleanPreview
    .mockResolvedValueOnce(makePreview())
    .mockResolvedValueOnce(
      makePreview({
        generation: 5,
        includeDirectories: true,
        entries: [
          { path: ".env.local", isDir: false, ignored: false },
          { path: "scratch.txt", isDir: false, ignored: false },
          { path: "temp-dir/", isDir: true, ignored: false },
        ],
        totalCount: 3,
      }),
    )
    .mockResolvedValueOnce(
      makePreview({
        generation: 5,
        includeDirectories: true,
        includeIgnored: true,
        entries: [
          { path: ".env.local", isDir: false, ignored: false },
          { path: "scratch.txt", isDir: false, ignored: false },
          { path: "temp-dir/", isDir: true, ignored: false },
          { path: "dist/app.js", isDir: false, ignored: true },
        ],
        totalCount: 4,
      }),
    );
  api.cleanUntracked.mockResolvedValueOnce(makeCleanResult(["scratch.txt", "temp-dir/", "dist/app.js"]));
  const onDone = vi.fn();

  render(CleanModal, {
    opened: makeOpened(),
    disabled: false,
    nextId: () => 1,
    onClose: vi.fn(),
    onDone,
  });

  await waitFor(() => expect(api.cleanPreview).toHaveBeenCalledWith("/repo", false, false, 4, 1));
  await screen.findByRole("list", { name: "待清理路径列表" });
  expect(document.querySelector("[data-clean-permanent-warning]")?.textContent).toContain("无法从 Git 历史或临时保存");
  expect(document.querySelector("[data-clean-permanent-warning]")?.textContent).not.toContain("Stash");
  const dirLabel = document.querySelector("[data-clean-directories]")?.closest("label");
  expect(dirLabel?.textContent?.trim()).toBe("包含未跟踪目录");
  expect(dirLabel?.textContent).not.toContain("-d");

  const submitBtn = document.querySelector("[data-clean-submit]") as HTMLButtonElement;
  expect(submitBtn.textContent).toContain("永久删除 2 项");

  // 取消勾选 .env.local 排除它
  const envRow = document.querySelector('[data-clean-entry=".env.local"] input[type="checkbox"]') as HTMLInputElement;
  await fireEvent.click(envRow);
  expect(submitBtn.textContent).toContain("永久删除 1 项");

  // 开启「包含未跟踪目录」-> 实时重读且保留对 .env.local 的排除
  const dirToggle = document.querySelector("[data-clean-directories]") as HTMLInputElement;
  await fireEvent.click(dirToggle);
  await waitFor(() => expect(api.cleanPreview).toHaveBeenCalledWith("/repo", true, false, 5, 1));
  await waitFor(() => expect(submitBtn.textContent).toContain("永久删除 2 项"));

  // 开启「包含已忽略文件」-> 实时重读
  const ignToggle = document.querySelector("[data-clean-ignored]") as HTMLInputElement;
  await fireEvent.click(ignToggle);
  await waitFor(() => expect(api.cleanPreview).toHaveBeenCalledWith("/repo", true, true, 5, 1));
  await waitFor(() => expect(submitBtn.textContent).toContain("永久删除 3 项"));
  expect(document.querySelector('[data-clean-entry="dist/app.js"]')?.textContent).toContain("已忽略");

  // 关键词筛选只展示匹配项
  const filter = document.querySelector("[data-clean-filter]") as HTMLInputElement;
  await fireEvent.input(filter, { target: { value: "dist" } });
  expect(document.querySelectorAll("[data-clean-entry]").length).toBe(1);
  // 筛掉的勾选项仍会被删除，必须直接写明。
  expect(document.querySelector("[data-clean-hidden-selected]")?.textContent).toContain("其中 2 项在筛选外，仍会删除");
  await fireEvent.input(filter, { target: { value: "" } });
  expect(document.querySelector("[data-clean-hidden-selected]")).toBeNull();

  // 执行清理：仅传已勾选的 3 项，不包含已排除的 .env.local
  await fireEvent.click(submitBtn);
  await waitFor(() =>
    expect(api.cleanUntracked).toHaveBeenCalledWith(
      "/repo",
      ["scratch.txt", "temp-dir/", "dist/app.js"],
      true,
      true,
      5,
      1,
    ),
  );
  expect(onDone).toHaveBeenCalledTimes(1);
});

it("清理未跟踪文件的失败路径：命中草稿时拦截，预览失败与过期代次", async () => {
  await runSteps([
    ["命中未保存编辑器草稿（含目录下后代）时拦截删除；取消勾选后恢复可删除", async () => {
      expect(findCleanDraftConflicts(["build/"], ["build/out.txt"])).toEqual(["build/out.txt"]);
      api.cleanPreview.mockResolvedValueOnce(
        makePreview({
          includeDirectories: true,
          entries: [
            { path: "build/", isDir: true, ignored: false },
            { path: "scratch.txt", isDir: false, ignored: false },
          ],
          totalCount: 2,
        }),
      );

      render(CleanModal, {
        opened: makeOpened(),
        disabled: false,
        draftPaths: ["build/out.txt"],
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });

      await screen.findByRole("list", { name: "待清理路径列表" });
      const conflictBox = document.querySelector("[data-clean-draft-conflicts]") as HTMLElement;
      expect(conflictBox).toBeTruthy();
      expect(conflictBox.textContent).toContain("build/out.txt");

      const submitBtn = document.querySelector("[data-clean-submit]") as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(true);

      // 取消勾选 build/ 后冲突解除，允许清理剩余的 scratch.txt
      const buildCheckbox = document.querySelector('[data-clean-entry="build/"] input[type="checkbox"]') as HTMLInputElement;
      await fireEvent.click(buildCheckbox);
      expect(document.querySelector("[data-clean-draft-conflicts]")).toBeNull();
      expect(submitBtn.disabled).toBe(false);
      expect(submitBtn.textContent).toContain("永久删除 1 项");
    }],
    ["勾选的文件本身有未保存草稿时拦截删除；只有同名前缀的草稿不拦截", async () => {
      api.cleanPreview.mockResolvedValueOnce(makePreview());
      render(CleanModal, {
        opened: makeOpened(),
        disabled: false,
        draftPaths: ["scratch.txt", ".env.local.bak"],
        nextId: () => 1,
        onClose: vi.fn(),
        onDone: vi.fn(),
      });

      await screen.findByRole("list", { name: "待清理路径列表" });
      const conflicts = document.querySelector("[data-clean-draft-conflicts]")?.textContent ?? "";
      expect(conflicts).toContain("scratch.txt");
      expect(conflicts).not.toContain(".env.local");
      const submitBtn = document.querySelector("[data-clean-submit]") as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(true);
      await fireEvent.click(submitBtn);
      expect(api.cleanUntracked).not.toHaveBeenCalled();

      await fireEvent.click(document.querySelector('[data-clean-entry="scratch.txt"] input[type="checkbox"]')!);
      expect(document.querySelector("[data-clean-draft-conflicts]")).toBeNull();
      expect(submitBtn.disabled).toBe(false);
    }],
    ["预览失败不冒充为空、提供重试；过期代次拒绝删除并重新预览；取消不删除", async () => {
      api.cleanPreview
        .mockRejectedValueOnce({ code: "clean_failed", message: "无法读取工作区目录" })
        .mockResolvedValueOnce(makePreview())
        .mockResolvedValueOnce(makePreview({ generation: 7 }));
      api.cleanUntracked.mockRejectedValueOnce({ code: "stale", message: "仓库已变更", generation: 7 });

      const onClose = vi.fn();
      render(CleanModal, {
        opened: makeOpened(),
        disabled: false,
        nextId: () => 1,
        onClose,
        onDone: vi.fn(),
      });

      const errBox = await screen.findByRole("alert");
      expect(errBox.textContent).toContain("无法读取工作区目录");
      expect(document.querySelector("[data-clean-empty]")).toBeNull();

      // 重试预览成功
      await fireEvent.click(screen.getByRole("button", { name: /重试预览/ }));
      await screen.findByRole("list", { name: "待清理路径列表" });

      // 提交时遇到 stale -> 提示重新预览，不冒充成功
      await fireEvent.click(document.querySelector("[data-clean-submit]") as HTMLButtonElement);
      await waitFor(() => expect(document.querySelector("[data-clean-notice]")?.textContent).toContain("本次未删除任何文件"));
      expect(api.cleanPreview).toHaveBeenCalledTimes(3);

      // 点击取消关闭
      await fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(onClose).toHaveBeenCalledTimes(1);
    }],
  ]);
}, 3 * STEP_TIMEOUT);
