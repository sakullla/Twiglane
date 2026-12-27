import {
  DEFAULT_CONVENTIONAL_PREFIXES,
  applyPastedToSummary,
  combineCommitMessage,
  hasCommitBody,
  mergeRecentCommitMessage,
  splitCommitMessage,
  summaryMetrics,
} from "../src/lib/commit-message";
import { fireEvent, render, screen } from "@testing-library/svelte";
import { useComposerItem } from "./helpers/composer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasCommitSummary } from "../src/lib/ui";
import CommitDraft, {
  DEFAULT_COMMIT_OPTIONS,
  appendCoAuthor,
  applyConventionalPrefix,
  applyFixupPrefix,
  extractConventionalPrefixes,
} from "../src/lib/components/CommitDraft.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

/** 提示浮层（use:tooltip）经 aria-describedby 关联的说明文字：不可用原因与可用时的说明都在这里。 */
function tipText(element: Element): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();
}

function renderDraft(extra: Record<string, unknown> = {}) {
  const onInput = vi.fn();
  const onCommit = vi.fn();
  const utils = render(CommitDraft, {
    props: {
      branch: "feature/ui",
      scope: "提交到 feature/ui · 2 个已暂存文件",
      paths: ["a.ts", "b.ts"],
      value: "",
      disabled: false,
      onInput,
      onBlur: () => {},
      onCommit,
      onScope: () => {},
      ...extra,
    },
  });
  return { ...utils, onInput, onCommit };
}

const message = () => screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLInputElement;
const body = () => document.querySelector<HTMLTextAreaElement>("[data-commit-body]");

afterEach(() => vi.restoreAllMocks());

const visible = () => document.querySelector(".composer")!;

describe("提交区", () => {
  beforeEach(() => localStorage.clear());

  it("提交风险与受阻原因同时可见：筛选外、部分暂存、跳过钩子、失败、断线", async () => {
    await runSteps([
      ["筛选外的已暂存文件提示与不能提交原因、错误、部分暂存、跳过钩子同时可见", async () => {
        const { rerender } = renderDraft();
        await rerender({
          hiddenStaged: 2,
          partialScope: true,
          error: "pre-commit 拒绝了提交",
          options: { ...DEFAULT_COMMIT_OPTIONS, noVerify: true },
        });
        const text = (selector: string) => document.querySelector(selector)?.textContent?.trim();
        expect(text("[data-commit-hidden-staged]")).toBe("另有 2 个已暂存文件在筛选外，也会提交");
        expect(text("[data-commit-blocker]")).toBe("填写提交说明后即可提交");
        expect(text("[data-commit-error]")).toBe("pre-commit 拒绝了提交");
        expect(text("[data-commit-partial-scope]")).toBe("含部分暂存");
        const described = tipText(screen.getByRole("button", { name: "提交到本地" }));
        for (const part of ["本次跳过提交钩子", "另有 2 个已暂存文件在筛选外", "填写提交说明后即可提交"]) expect(described).toContain(part);
      }],
      ["部分暂存、非默认选项、跳过钩子、提交受阻与提交失败同时成立时各自可见，互不顶掉", async () => {
        const onScope = vi.fn();
        renderDraft({
          value: "",
          partialScope: true,
          onScope,
          onOptionsChange: vi.fn(),
          options: { signoff: true, gpgSign: "no-sign", allowEmpty: true, noVerify: true },
          error: "提交钩子拒绝了这次提交",
          pushError: "推送失败：远程不可达",
          detached: true,
        });
        expect(screen.queryByRole("menu")).toBeNull();
        expect(visible().querySelector("[data-commit-partial-scope]")?.textContent).toContain("含部分暂存");
        expect(visible().querySelector("[data-commit-active-options]")?.textContent).toContain("附加署名、本次不签名、允许空提交");
        expect(visible().querySelector("[data-commit-noverify-warning]")?.textContent).toContain("本次跳过提交钩子");
        expect(visible().querySelector("[data-commit-blocker]")?.textContent).toBe("填写提交说明后即可提交");
        expect(visible().querySelector("[data-commit-error]")?.textContent).toContain("提交钩子拒绝");
        expect(visible().querySelector("[data-push-error]")?.textContent).toContain("远程不可达");
        expect(visible().querySelector("[data-commit-detached]")).toBeTruthy();
        // 状态、原因与钩子警示固定在滚动区外，不会被长失败原因挤出视野。
        for (const name of ["data-commit-state", "data-commit-blocker", "data-commit-noverify-warning"]) {
          expect(visible().querySelector(`[${name}]`)?.closest(".composer-scroll"), name).toBeNull();
        }
        await fireEvent.click(visible().querySelector("[data-commit-partial-scope]")!);
        expect(onScope).toHaveBeenCalledTimes(1);
        await fireEvent.click(visible().querySelector("[data-commit-active-options]")!);
        expect(document.querySelector("[data-commit-options-panel]")).toBeTruthy();
      }],
      ["连接断开时说明具体原因，部分暂存、选项和失败原因仍在；冲突时说明先解决冲突", async () => {
        const offline = "SSH 连接已断开，重新连接后再提交";
        const { rerender } = renderDraft({
          value: "feat: 离线草稿",
          disabled: true,
          disabledReason: offline,
          partialScope: true,
          onOptionsChange: vi.fn(),
          options: { ...DEFAULT_COMMIT_OPTIONS, signoff: true },
          error: "提交失败：连接中断",
        });
        expect(visible().querySelector("[data-commit-blocker]")?.textContent).toBe(offline);
        expect(tipText(screen.getByRole("button", { name: "提交到本地" }))).toBe(offline);
        expect(visible().querySelector("[data-commit-partial-scope]")).toBeTruthy();
        expect(visible().querySelector("[data-commit-active-options]")?.textContent).toContain("附加署名");
        expect(visible().querySelector("[data-commit-error]")?.textContent).toContain("连接中断");
        await rerender({ disabled: false, disabledReason: null, hasConflicts: true });
        expect(visible().querySelector("[data-commit-blocker]")?.textContent).toContain("先解决文件冲突");
      }],
    ]);
  }, 3 * STEP_TIMEOUT);

  it("不可提交的条件对按钮与快捷键一致", async () => {
    await runSteps([
      ["结构化摘要与按需正文无损互转；第一行为空时不能提交", async () => {
        const { onInput } = renderDraft({ value: "修复登录\n\n原因：令牌过期" });
        expect(document.querySelectorAll(".composer [data-commit-summary], .composer [data-commit-body]")).toHaveLength(2);
        expect(message().value).toBe("修复登录");
        expect(body()?.value).toBe("原因：令牌过期");
        await fireEvent.input(message(), { target: { value: "修复登录跳转" } });
        expect(onInput).toHaveBeenLastCalledWith("修复登录跳转\n\n原因：令牌过期");
        expect(hasCommitSummary("修复登录\n\n正文")).toBe(true);
        expect(hasCommitSummary("\n\n只有正文")).toBe(false);
        document.body.innerHTML = "";
        renderDraft({ value: "\n\n只有正文" });
        expect(screen.getByRole("button", { name: "提交到本地" }).getAttribute("aria-disabled")).toBe("true");
        expect(tipText(screen.getByRole("button", { name: "提交到本地" }))).toBe("填写提交说明后即可提交");
        expect(document.querySelector("[data-commit-blocker]")?.textContent).toBe("填写提交说明后即可提交");
      }],
      ["冲突未解时可以写草稿，开启空提交也不能通过按钮或快捷键写入", async () => {
        const onCommitPush = vi.fn();
        const { onCommit, onInput, rerender } = renderDraft({
          value: "保留草稿",
          hasConflicts: true,
          options: { ...DEFAULT_COMMIT_OPTIONS, allowEmpty: true },
          onCommitPush,
        });
        await fireEvent.input(message(), { target: { value: "补充背景" } });
        expect(onInput).toHaveBeenCalledWith("补充背景");
        await fireEvent.keyDown(message(), { key: "Enter", metaKey: true });
        for (const name of ["提交到本地", "提交并推送"]) {
          const button = screen.getByRole("button", { name });
          expect(button.getAttribute("aria-disabled")).toBe("true");
          expect(tipText(button)).toContain("先解决文件冲突");
          await fireEvent.click(button);
        }
        expect(onCommit).not.toHaveBeenCalled();
        expect(onCommitPush).not.toHaveBeenCalled();
        await rerender({ hasConflicts: false });
        await fireEvent.click(screen.getByRole("button", { name: "提交到本地" }));
        expect(onCommit).toHaveBeenCalledTimes(1);
      }],
      ["在说明输入框内按 Ctrl/⌘+Enter 可直接提交，输入法选词或未就绪时不误触", async () => {
        const emptyDraft = renderDraft({ value: "" });
        const emptyBox = screen.getByRole("textbox", { name: "提交说明草稿" });
        await fireEvent.keyDown(emptyBox, { key: "Enter", ctrlKey: true });
        expect(emptyDraft.onCommit).not.toHaveBeenCalled();
        document.body.innerHTML = "";

        const { onCommit } = renderDraft({ value: "feat: 完善提交框快捷键" });
        const box = screen.getByRole("textbox", { name: "提交说明草稿" });
        await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, isComposing: true });
        expect(onCommit).not.toHaveBeenCalled();
        await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
        expect(onCommit).toHaveBeenCalledTimes(1);
        await fireEvent.keyDown(box, { key: "Enter", metaKey: true });
        expect(onCommit).toHaveBeenCalledTimes(2);
      }],
      ["提交与提交并推送不可用时仍可聚焦：aria-disabled、原因可在聚焦时读到，点击不生效（R18）", async () => {
        const onCommitPush = vi.fn();
        const { onCommit } = renderDraft({ value: "", onCommitPush });
        const commit = screen.getByRole("button", { name: "提交到本地" }) as HTMLButtonElement;
        const push = screen.getByRole("button", { name: "提交并推送" }) as HTMLButtonElement;
        for (const button of [commit, push]) {
          expect(button.disabled).toBe(false);
          expect(button.getAttribute("aria-disabled")).toBe("true");
          button.focus();
          expect(document.activeElement).toBe(button);
          expect(tipText(button)).toBe("填写提交说明后即可提交");
          await fireEvent.click(button);
        }
        expect(onCommit).not.toHaveBeenCalled();
        expect(onCommitPush).not.toHaveBeenCalled();

        document.body.innerHTML = "";
        renderDraft({ value: "feat: 忙碌中", disabled: true, onCommitPush });
        const busyCommit = screen.getByRole("button", { name: "提交到本地" });
        expect(busyCommit.getAttribute("aria-disabled")).toBe("true");
        expect(tipText(busyCommit)).toContain("正在读取或写入");
        await fireEvent.click(busyCommit);
        await fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));
        expect(onCommitPush).not.toHaveBeenCalled();
      }],
    ]);
  }, 4 * STEP_TIMEOUT);

  it("本地已提交但推送失败时只重试推送", async () => {
    await runSteps([
      ["本地提交已完成而推送失败时，提交区说明阶段并提供只重试推送的入口", async () => {
        const onRetryPush = vi.fn();
        const pushError = "推送失败：远程不可达。 本地提交 abcdef1 已完成，重试只推送，不会再次提交。";
        renderDraft({ value: "", paths: [], pushError, onRetryPush });
        const row = document.querySelector<HTMLElement>("[data-push-error]");
        expect(row, "推送失败要留在提交区，而不是只靠会消失的通知").toBeTruthy();
        expect(row?.textContent).toContain("推送失败");
        expect(row?.textContent).toContain("本地提交 abcdef1 已完成");
        expect(row?.textContent).toContain("不会再次提交");
        // 阶段说明同时进入状态语义；鼠标悬停给出完整文本。
        const status = row?.querySelector('[role="status"]');
        expect(status?.textContent).toContain("推送失败");
        expect(status?.getAttribute("title")).toBe(pushError);
        const retry = screen.getByRole("button", { name: "重试推送" }) as HTMLButtonElement;
        expect(retry.disabled).toBe(false);
        expect(retry.title).toContain("只重试推送");
        await fireEvent.click(retry);
        expect(onRetryPush).toHaveBeenCalledTimes(1);
      }],
      ["重试推送在途时按钮禁用并显示进度，不混成提交失败", () => {
        renderDraft({
          value: "",
          paths: [],
          pushError: "推送失败：远程不可达。 本地提交 abcdef1 已完成，重试只推送，不会再次提交。",
          busy: "push",
          onRetryPush: vi.fn(),
        });
        const retry = screen.getByRole("button", { name: "正在重试推送…" }) as HTMLButtonElement;
        expect(retry.disabled).toBe(true);
        expect(retry.title).toBe("正在读取或写入，稍后再试");
        expect(document.querySelector("[data-commit-error]"), "推送失败不改写成提交失败").toBeNull();
        expect(document.querySelector("[data-push-error]")).toBeTruthy();
      }],
    ]);
  }, 2 * STEP_TIMEOUT);

  it("提交说明无损互转，填入最近说明要确认，切仓丢弃旧请求", async () => {
    await runSteps([
      ["最近提交说明弹层支持按需加载，空草稿直接填入，非空草稿需确认替换或追加", async () => {
        const recent = [
          { oid: "1234567abcdef", summary: "feat: 支持分组折叠", message: "feat: 支持分组折叠\n\n保留真实计数与快捷操作" },
          { oid: "89abcdef01234", summary: "fix: 修复筛选状态" },
        ];
        const onLoadRecentMessages = vi.fn(async () => recent);
        const { onInput, rerender } = renderDraft({ value: "", onLoadRecentMessages });

        await useComposerItem("data-commit-history");
        expect(onLoadRecentMessages).toHaveBeenCalledTimes(1);
        const firstItem = await screen.findByRole("button", { name: /feat: 支持分组折叠/ });
        expect(firstItem.textContent).toContain("1234567");
        expect(firstItem.textContent).toContain("含正文");

        // 空草稿：直接填入完整提交说明并收起弹层
        await fireEvent.click(firstItem);
        expect(onInput).toHaveBeenLastCalledWith("feat: 支持分组折叠\n\n保留真实计数与快捷操作");
        expect(screen.queryByRole("dialog", { name: "最近提交说明" })).toBeNull();

        // 已有非空不同草稿：弹出统一的确认对话框（ConfirmDialog），取消零修改，支持替换或追加
        await rerender({ value: "已有草稿", paths: ["a.ts", "b.ts"], onLoadRecentMessages });
        onInput.mockClear();
        await useComposerItem("data-commit-history");
        await fireEvent.click(await screen.findByRole("button", { name: /fix: 修复筛选状态/ }));
        expect(onInput, "非空草稿不直接覆盖").not.toHaveBeenCalled();
        expect(screen.getByRole("dialog", { name: "替换当前提交说明草稿？" })).toBeTruthy();

        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        expect(onInput).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog", { name: "替换当前提交说明草稿？" })).toBeNull();

        await fireEvent.click(screen.getByRole("button", { name: /fix: 修复筛选状态/ }));
        await fireEvent.click(screen.getByRole("button", { name: "追加到末尾" }));
        expect(onInput).toHaveBeenLastCalledWith("已有草稿\n\nfix: 修复筛选状态");

        await useComposerItem("data-commit-history");
        await fireEvent.click(await screen.findByRole("button", { name: /feat: 支持分组折叠/ }));
        await fireEvent.click(screen.getByRole("button", { name: "替换当前草稿" }));
        expect(onInput).toHaveBeenLastCalledWith("feat: 支持分组折叠\n\n保留真实计数与快捷操作");
      }],
      ["支持空草稿、单行摘要、标准摘要+正文、旧单换行草稿、仅正文与 CRLF 模板的无损互转", () => {
        expect(splitCommitMessage("")).toEqual({ summary: "", body: "" });
        expect(combineCommitMessage("", "")).toBe("");

        expect(splitCommitMessage("feat: 新增拖拽暂存")).toEqual({ summary: "feat: 新增拖拽暂存", body: "" });
        expect(combineCommitMessage("feat: 新增拖拽暂存", "")).toBe("feat: 新增拖拽暂存");

        const full = "feat: 新增拖拽暂存\n\n支持未暂存与已暂存双向拖拽。\n保留键盘操作。";
        const parts = splitCommitMessage(full);
        expect(parts).toEqual({
          summary: "feat: 新增拖拽暂存",
          body: "支持未暂存与已暂存双向拖拽。\n保留键盘操作。",
        });
        expect(combineCommitMessage(parts.summary, parts.body)).toBe(full);
        expect(hasCommitBody(full)).toBe(true);
        expect(hasCommitBody("feat: 仅摘要")).toBe(false);

        // 兼容旧单框单换行与 Windows CRLF 模板
        expect(splitCommitMessage("fix: 兼容模板\r\n\r\n模板正文第一行\r\n第二行")).toEqual({
          summary: "fix: 兼容模板",
          body: "模板正文第一行\n第二行",
        });
        expect(splitCommitMessage("fix: 单换行旧草稿\n正文直接跟在第二行")).toEqual({
          summary: "fix: 单换行旧草稿",
          body: "正文直接跟在第二行",
        });

        // 保留正文前额外空行
        const extraBlank = "docs: 保留空行\n\n\n第二段";
        const extraParts = splitCommitMessage(extraBlank);
        expect(combineCommitMessage(extraParts.summary, extraParts.body)).toBe(extraBlank);

        // 仅正文（如先插入共同作者）保留前导空行，不把正文顶成摘要
        const bodyOnly = "\n\nCo-authored-by: Alice <alice@example.com>";
        expect(splitCommitMessage(bodyOnly)).toEqual({
          summary: "",
          body: "Co-authored-by: Alice <alice@example.com>",
        });
        expect(combineCommitMessage("", "Co-authored-by: Alice <alice@example.com>")).toBe(bodyOnly);
      }],
      ["50/72 字符引导、惯例前缀、共同作者、关联修复、最近说明合并与多行粘贴拆分均准确", () => {
        expect(summaryMetrics("a".repeat(50))).toMatchObject({ length: 50, tone: "", softLimit: 50, hardLimit: 72 });
        expect(summaryMetrics("a".repeat(51))).toMatchObject({ length: 51, tone: "near" });
        expect(summaryMetrics("a".repeat(73) + "\n\n正文不计入摘要长度")).toMatchObject({ length: 73, tone: "over" });

        expect(DEFAULT_CONVENTIONAL_PREFIXES).toEqual(["feat:", "fix:", "refactor:", "docs:", "test:", "chore:"]);
        expect(extractConventionalPrefixes([], 6)).toEqual(["feat:", "fix:", "refactor:", "docs:", "test:", "chore:"]);
        expect(applyConventionalPrefix("优化渲染\n\n保留正文", "refactor:")).toBe("refactor: 优化渲染\n\n保留正文");
        expect(applyConventionalPrefix("feat(ui): 优化渲染\n\n保留正文", "fix:")).toBe("fix: 优化渲染\n\n保留正文");

        const withCo = appendCoAuthor("feat: 结构化提交器", "Bob", "bob@example.com");
        expect(withCo).toBe("feat: 结构化提交器\n\nCo-authored-by: Bob <bob@example.com>");
        expect(appendCoAuthor(withCo, "Bob", "bob@example.com")).toBe(withCo);

        expect(applyFixupPrefix("原摘要\n\n正文", "fixup!", "fix: 目标提交")).toBe("fixup! fix: 目标提交\n\n正文");
        expect(mergeRecentCommitMessage("当前草稿", "fix: 最近说明", "replace")).toBe("fix: 最近说明");
        expect(mergeRecentCommitMessage("当前草稿", "fix: 最近说明", "append")).toBe("当前草稿\n\nfix: 最近说明");

        expect(applyPastedToSummary("", "", "feat: 粘贴摘要\n\n粘贴正文第一行\n第二行")).toEqual({
          summary: "feat: 粘贴摘要",
          body: "粘贴正文第一行\n第二行",
        });
      }],
      ["切换分支或加载器时清除旧缓存并忽略过期并发请求，防止跨仓残留", async () => {
        let resolveSlow!: (items: { oid: string; summary: string }[]) => void;
        const slowLoader = vi.fn(
          () =>
            new Promise<{ oid: string; summary: string }[]>((resolve) => {
              resolveSlow = resolve;
            }),
        );
        const fastLoader = vi.fn(async () => [{ oid: "bbbbbbb", summary: "fix: 新仓库提交" }]);

        const { rerender } = renderDraft({ branch: "repo-a", value: "", onLoadRecentMessages: slowLoader });
        await useComposerItem("data-commit-history");
        expect(slowLoader).toHaveBeenCalledTimes(1);

        // 在旧请求返回前切换分支与加载器
        await rerender({ branch: "repo-b", paths: ["a.ts"], value: "", onLoadRecentMessages: fastLoader });
        resolveSlow([{ oid: "aaaaaaa", summary: "feat: 旧仓库提交" }]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(screen.queryByText("feat: 旧仓库提交")).toBeNull();

        // 重新打开弹层应展示新仓库的提交
        await fireEvent.click(screen.getByRole("button", { name: "关闭最近提交说明" }));
        await useComposerItem("data-commit-history");
        expect(await screen.findByText("fix: 新仓库提交")).toBeTruthy();
        expect(screen.queryByText("feat: 旧仓库提交")).toBeNull();
      }],
    ]);
  }, 4 * STEP_TIMEOUT);
});

describe("R4 提交选项与写作辅助", () => {
  it("签名、空提交与跳过钩子选项在提交后复位", async () => {
    let opts = { ...DEFAULT_COMMIT_OPTIONS };
    const onOptionsChange = vi.fn((next) => {
      opts = next;
    });
    const view = renderDraft({
      paths: [],
      value: "chore: empty trigger",
      options: opts,
      onOptionsChange,
    });

    // 默认折叠：不增加输入控件，暂存区为空时提交按钮禁用。
    expect(document.querySelector("[data-commit-options-panel]")).toBeNull();
    expect(screen.getByRole("button", { name: "提交到本地" }).getAttribute("aria-disabled")).toBe("true");

    // 展开选项栏，勾选 --allow-empty 与 --no-verify，调整签名策略。
    await useComposerItem("data-commit-options-toggle");
    expect(document.querySelector("[data-commit-options-panel]")).toBeTruthy();

    await fireEvent.click(document.querySelector("[data-commit-opt-allow-empty]")!);
    expect(onOptionsChange).toHaveBeenLastCalledWith(expect.objectContaining({ allowEmpty: true }));
    await view.rerender({
      branch: "feature/ui",
      scope: "提交到 feature/ui · 0 个已暂存文件",
      paths: [],
      value: "chore: empty trigger",
      disabled: false,
      options: opts,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onOptionsChange,
    });
    expect(screen.getByRole("button", { name: "提交到本地" }).hasAttribute("aria-disabled")).toBe(false);
    expect(document.querySelector("[data-commit-allow-empty-note]")).toBeTruthy();

    await fireEvent.click(document.querySelector("[data-commit-opt-noverify]")!);
    await view.rerender({
      branch: "feature/ui",
      scope: "提交到 feature/ui · 0 个已暂存文件",
      paths: [],
      value: "chore: empty trigger",
      disabled: false,
      options: opts,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onOptionsChange,
    });
    // 折叠选项栏后，--no-verify 风险横幅仍持续可见。
    await fireEvent.click(screen.getByRole("button", { name: "关闭提交选项" }));
    expect(document.querySelector("[data-commit-options-panel]")).toBeNull();
    expect(document.querySelector("[data-commit-noverify-warning]")).toBeTruthy();

    // 模拟一次提交开始到成功完成：--no-verify 自动复位为 false。
    await view.rerender({
      branch: "feature/ui",
      scope: "提交到 feature/ui · 0 个已暂存文件",
      paths: [],
      value: "chore: empty trigger",
      disabled: true,
      busy: "commit",
      options: opts,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onOptionsChange,
    });
    await view.rerender({
      branch: "feature/ui",
      scope: "提交到 feature/ui · 0 个已暂存文件",
      paths: [],
      value: "",
      disabled: false,
      busy: null,
      error: null,
      options: opts,
      onInput: view.onInput,
      onBlur: () => {},
      onCommit: view.onCommit,
      onScope: () => {},
      onOptionsChange,
    });
    expect(onOptionsChange).toHaveBeenLastCalledWith(expect.objectContaining({ noVerify: false }));
  });
});
