import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { BranchRecord, BranchTrack, ChangeRequestOutcome, ChangeRequestPrepare, OpenedRepository } from "../src/lib/types";

/* ------------------------------------------------------------------ *
 * 「创建 MR / PR」的前端行为边界（R1–R6 的界面一侧）：
 * 入口开关、远程选择、显式提交与重复防护、结果状态、失败保留输入、
 * 迟到响应隔离。平台请求、钥匙串与系统浏览器都在原生侧，
 * 这里只证明界面按 DTO 如实反映结果，不构成平台实机证据。
 * ------------------------------------------------------------------ */
const mocks = vi.hoisted(() => ({
  branchList: vi.fn(),
  branchTracking: vi.fn(),
  prepareChangeRequest: vi.fn(),
  createChangeRequest: vi.fn(),
  changeRequestTokenStatus: vi.fn(),
  setChangeRequestToken: vi.fn(),
  deleteChangeRequestToken: vi.fn(),
  openDocumentUrl: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({ api: mocks }));

import { clearDraftSession } from "../src/lib/change-request-session";
import ChangeRequestModal from "../src/lib/components/ChangeRequestModal.svelte";

const repoPath = "/work/demo";
const otherPath = "/work/other";

const snapshot = {
  generation: 4,
  branch: {
    name: "feature/login",
    detached: false,
    unborn: false,
    upstream: "origin/feature/login",
    ahead: 1,
    behind: 0,
    liveRemoteChecked: false,
    remoteCheckedAtMs: null,
    remoteCheckStale: false,
  },
  files: [],
} as unknown as OpenedRepository["snapshot"];

function openedFor(path = repoPath, branchName: string | null = "feature/login"): OpenedRepository {
  return {
    summary: { name: "demo", path },
    generation: 4,
    snapshot: { ...snapshot, branch: { ...snapshot.branch, name: branchName } },
  } as OpenedRepository;
}

const ready: ChangeRequestPrepare = {
  status: "ready",
  choices: [],
  provider: "github",
  providerLabel: "GitHub",
  remote: "origin",
  host: "github.com",
  repository: "sakullla/twiglane",
  repositoryWeb: "https://github.com/sakullla/twiglane",
  sourceBranch: "feature/login",
  targetBranch: "main",
  defaultBranch: "main",
  generation: 4,
};

function outcome(overrides: Partial<ChangeRequestOutcome> = {}): ChangeRequestOutcome {
  return {
    status: "created",
    url: "https://github.com/sakullla/twiglane/pull/12",
    provider: "github",
    providerLabel: "GitHub",
    repository: "sakullla/twiglane",
    sourceBranch: "feature/login",
    targetBranch: "main",
    webPrefilled: false,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/* ------------------------------------------------------------------ *
 * 创建对话框：远程选择、表单、令牌、提交与结果状态
 * ------------------------------------------------------------------ */
function showModal(extra: Record<string, unknown> = {}) {
  const props = {
    opened: openedFor(),
    nextId: () => 21,
    returnFocus: null as HTMLElement | null,
    onClose: vi.fn(),
    onNotice: vi.fn(),
    ...extra,
  };
  const view = render(ChangeRequestModal, { props });
  return { ...view, props };
}

async function readyForm() {
  const dialog = await screen.findByRole("dialog", { name: "创建 MR / PR" });
  await waitFor(() => expect(screen.getByLabelText("目标分支")).toBeTruthy());
  return dialog;
}

async function fillForm(title = "feat: 登录页重做") {
  await fireEvent.input(screen.getByLabelText("标题"), { target: { value: title } });
}

beforeEach(() => {
  clearDraftSession();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.branchList.mockResolvedValue({
    generation: 4,
    branches: [
      { name: "main", remote: false, current: false, upstream: "origin/main", worktree: null },
      { name: "feature/login", remote: false, current: true, upstream: "origin/feature/login", worktree: null },
      { name: "origin/main", remote: true, current: false, upstream: null, worktree: null },
    ] as BranchRecord[],
    defaultBranch: "main",
    mergeBases: [],
  });
  mocks.branchTracking.mockResolvedValue({ generation: 4, branches: [] as BranchTrack[] });
  mocks.prepareChangeRequest.mockResolvedValue(ready);
  mocks.changeRequestTokenStatus.mockResolvedValue({ configured: true });
  mocks.openDocumentUrl.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

it("创建 PR：来源核对、令牌、失败保留输入、结果未知与迟到响应", async () => {
  await runSteps([
    ["显式提交携带已核对的来源，供原生重新核验", async () => {
      mocks.createChangeRequest.mockResolvedValue(outcome());
      showModal();
      const dialog = await readyForm();
      await fillForm();
      await fireEvent.input(screen.getByLabelText("描述"), { target: { value: "说明" } });
      expect(mocks.createChangeRequest).not.toHaveBeenCalled();

      await fireEvent.click(within(dialog).getByRole("button", { name: "创建 MR / PR" }));
      await waitFor(() => expect(mocks.createChangeRequest).toHaveBeenCalledTimes(1));
      expect(mocks.createChangeRequest).toHaveBeenCalledWith(
        repoPath,
        "origin",
        "main",
        "feat: 登录页重做",
        "说明",
        4,
        expect.any(Number),
        ready,
      );
    }],
    ["未配置时提供配置入口，保存后清空输入并只显示布尔状态", async () => {
      mocks.changeRequestTokenStatus.mockResolvedValue({ configured: false });
      mocks.setChangeRequestToken.mockResolvedValue({ configured: true });
      showModal();
      const dialog = await readyForm();

      await waitFor(() => expect(within(dialog).getByText(/未配置/)).toBeTruthy());
      await fireEvent.click(within(dialog).getByRole("button", { name: "配置令牌…" }));
      const input = screen.getByLabelText("Personal Access Token") as HTMLInputElement;
      expect(input.type).toBe("password");
      await fireEvent.input(input, { target: { value: "ghp_example_token" } });
      await fireEvent.click(within(dialog).getByRole("button", { name: "保存令牌" }));

      await waitFor(() => expect(mocks.setChangeRequestToken).toHaveBeenCalledTimes(1));
      expect(mocks.setChangeRequestToken).toHaveBeenCalledWith(
        repoPath,
        "origin",
        "ghp_example_token",
        4,
        expect.any(Number),
        ready,
      );
      // 保存后输入框与界面都不再保留明文。
      await waitFor(() => expect(screen.queryByLabelText("Personal Access Token")).toBeNull());
      expect(document.body.textContent ?? "").not.toContain("ghp_example_token");
      expect(within(dialog).getByText(/已保存到系统钥匙串/)).toBeTruthy();
    }],
    ["已配置时可以显式删除这个实例的令牌", async () => {
      mocks.deleteChangeRequestToken.mockResolvedValue({ configured: false });
      showModal();
      const dialog = await readyForm();
      await waitFor(() => expect(within(dialog).getByText(/已保存到系统钥匙串/)).toBeTruthy());
      await fireEvent.click(within(dialog).getByRole("button", { name: "删除令牌" }));
      await waitFor(() => expect(mocks.deleteChangeRequestToken).toHaveBeenCalledTimes(1));
      expect(mocks.deleteChangeRequestToken).toHaveBeenCalledWith(repoPath, "origin", 4, expect.any(Number), ready);
      await waitFor(() => expect(within(dialog).getByText(/未配置/)).toBeTruthy());
    }],
    ["提交在途时不能重复创建", async () => {
      const pending = deferred<ChangeRequestOutcome>();
      mocks.createChangeRequest.mockReturnValue(pending.promise);
      showModal();
      const dialog = await readyForm();
      await fillForm();

      const submit = within(dialog).getByRole("button", { name: "创建 MR / PR" });
      await fireEvent.click(submit);
      await waitFor(() => expect(mocks.createChangeRequest).toHaveBeenCalledTimes(1));
      await fireEvent.click(submit);
      await fireEvent.click(submit);
      expect(mocks.createChangeRequest).toHaveBeenCalledTimes(1);
      expect((submit as HTMLButtonElement).disabled).toBe(true);

      pending.resolve(outcome());
      await waitFor(() => expect(within(dialog).getByText(/已在 GitHub 创建/)).toBeTruthy());
    }],
    ["普通失败保留输入并给出平台原因，由用户决定是否再次创建", async () => {
      mocks.createChangeRequest.mockRejectedValue({
        code: "change_request_rate_limited",
        message: "平台限流（429）。请稍后再由你手动重试；应用不会自动重试。",
      });
      showModal();
      const dialog = await readyForm();
      await fillForm("feat: 保留这段标题");
      await fireEvent.click(within(dialog).getByRole("button", { name: "创建 MR / PR" }));

      const failure = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-change-request-result="failed"]');
        if (!found) throw new Error("没有失败提示");
        return found;
      });
      expect(failure.textContent).toContain("平台限流（429）");
      // 只有用户显式点击才会再发一次。
      expect(mocks.createChangeRequest).toHaveBeenCalledTimes(1);
      expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("feat: 保留这段标题");
      const again = within(dialog).getByRole("button", { name: "再次创建" });
      expect((again as HTMLButtonElement).disabled).toBe(false);
    }],
    ["结果未知时不报成功，也不提供盲目重试的主按钮", async () => {
      mocks.createChangeRequest.mockRejectedValue({
        code: "change_request_unknown",
        message: "请求已发出但未拿到完整响应，创建结果未知。请先在平台核对，不要直接重复创建。",
      });
      showModal();
      const dialog = await readyForm();
      await fillForm();
      await fireEvent.click(within(dialog).getByRole("button", { name: "创建 MR / PR" }));

      const result = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-change-request-result="unknown"]');
        if (!found) throw new Error("没有未知结果提示");
        return found;
      });
      expect(result.textContent).toContain("结果未知");
      expect(result.textContent).toContain("请先在平台核对");
      expect(screen.queryByRole("button", { name: "再次创建" })).toBeNull();
      expect(document.body.textContent ?? "").not.toContain("已在 GitHub 创建");
      // 表单内容仍在，用户可以自己核对后再决定。
      expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("feat: 登录页重做");
    }],
    ["切仓后迟到的创建响应不污染新上下文", async () => {
      const pending = deferred<ChangeRequestOutcome>();
      mocks.createChangeRequest.mockReturnValue(pending.promise);
      const { rerender } = showModal();
      const dialog = await readyForm();
      await fillForm();
      await fireEvent.click(within(dialog).getByRole("button", { name: "创建 MR / PR" }));
      await waitFor(() => expect(mocks.createChangeRequest).toHaveBeenCalledTimes(1));
      expect(mocks.createChangeRequest).toHaveBeenCalledWith(
        repoPath,
        "origin",
        "main",
        "feat: 登录页重做",
        "",
        4,
        expect.any(Number),
        ready,
      );

      await rerender({ opened: openedFor(otherPath) });
      await tick();
      pending.resolve(outcome());
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelector('[data-change-request-result="created"]')).toBeNull();
      expect(document.body.textContent ?? "").not.toContain("已在 GitHub 创建");
    }],
    ["关闭（卸载）后迟到的准备响应不会让对话框重新出现", async () => {
      const pending = deferred<ChangeRequestPrepare>();
      mocks.prepareChangeRequest.mockReturnValue(pending.promise);
      const { unmount } = showModal();
      await waitFor(() => expect(mocks.prepareChangeRequest).toHaveBeenCalledTimes(1));
      unmount();
      await tick();
      pending.resolve(ready);
      await tick();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelector("[data-task-modal]")).toBeNull();
      expect(screen.queryByLabelText("标题")).toBeNull();
    }],
  ]);
}, 8 * STEP_TIMEOUT);
