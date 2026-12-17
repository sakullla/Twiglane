import type { TerminalActivity, TerminalCloseRequested } from "./types";

/** 原生端在前端就绪前，仍可能只发送不带请求号的终端确认事件。 */
export type ExitRequest = TerminalCloseRequested & { requestId?: string };

export async function exitGuard(action: "ready" | "cancel" | "finish", requestId?: string): Promise<TerminalActivity[]> {
  if (action !== "ready" && !requestId) {
    if (action === "finish") {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().close();
    }
    return [];
  }
  if (!("__TAURI_INTERNALS__" in window) || !(window.__TAURI_INTERNALS__ as { invoke?: unknown })?.invoke) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<TerminalActivity[]>("window_exit_guard", { action, requestId: requestId ?? null });
}
