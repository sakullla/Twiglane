import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import SyncAuthDialog from "../src/lib/components/SyncAuthDialog.svelte";

afterEach(() => {
  cleanup();
});

describe("就地登录表单", () => {
  it("密码框可临时显示明文核对令牌，切换不影响已输入的值与提交", async () => {
    const onSubmit = vi.fn();
    // props 里的 target 与 render 选项同名，必须放进 props 里传。
    render(SyncAuthDialog, {
      props: {
        target: { scheme: "https", host: "git.example" },
        action: "推送",
        message: "https://git.example 需要登录。",
        rejections: 0,
        submitting: false,
        onSubmit,
        onClose: vi.fn(),
      },
    });
    const password = document.querySelector<HTMLInputElement>("#sync-auth-password")!;
    expect(password.type).toBe("password");
    await fireEvent.input(document.querySelector<HTMLInputElement>("#sync-auth-user")!, { target: { value: "alice" } });
    await fireEvent.input(password, { target: { value: "tok-1" } });

    const toggle = screen.getByRole("button", { name: "显示密码" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(toggle);
    expect(password.type).toBe("text");
    expect(password.value).toBe("tok-1");
    expect(screen.getByRole("button", { name: "隐藏密码" }).getAttribute("aria-pressed")).toBe("true");

    await fireEvent.click(screen.getByRole("button", { name: "隐藏密码" }));
    expect(password.type).toBe("password");
    await fireEvent.keyDown(password, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith({ username: "alice", password: "tok-1", remember: false, target: { scheme: "https", host: "git.example" } });
  });
});
