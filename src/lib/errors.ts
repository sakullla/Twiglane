import type { AppFailure, AuthTarget } from "./types";

export function normalizeError(error: unknown): AppFailure {
  if (typeof error === "string") {
    const parsed = parseObject(error);
    if (parsed) return parsed;
    return { code: "unknown", message: error || "操作失败。" };
  }
  if (isRecord(error)) {
    if (typeof error.message === "string") {
      return withAuthTarget({
        code: typeof error.code === "string" ? error.code : "unknown",
        message: error.message,
        generation: typeof error.generation === "number" ? error.generation : undefined,
      }, error.authTarget);
    }
    if (typeof error.error === "string") {
      const parsed = parseObject(error.error);
      if (parsed) return parsed;
      return { code: "unknown", message: error.error };
    }
  }
  return { code: "unknown", message: "操作失败。" };
}

function parseObject(value: string): AppFailure | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (isRecord(parsed) && typeof parsed.message === "string") {
      return withAuthTarget({
        code: typeof parsed.code === "string" ? parsed.code : "unknown",
        message: parsed.message,
        generation: typeof parsed.generation === "number" ? parsed.generation : undefined,
      }, parsed.authTarget);
    }
  } catch {
    return null;
  }
  return null;
}

/** 只接受 HTTP(S) 协议与不含路径、用户信息或空白的主机；其他形状一律视为没有可登录目标。 */
export function parseAuthTarget(value: unknown): AuthTarget | undefined {
  if (!isRecord(value)) return undefined;
  const { scheme, host } = value;
  if (scheme !== "http" && scheme !== "https") return undefined;
  if (typeof host !== "string" || !host || /[\s/@?#\\]/.test(host)) return undefined;
  return { scheme, host };
}

function withAuthTarget(failure: AppFailure, raw: unknown): AppFailure {
  const target = parseAuthTarget(raw);
  return target ? { ...failure, authTarget: target } : failure;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
