import type { ChangeRequestPrepare } from "./types";

/** 仅限本次应用会话。只接收两个人工文本字段，永不接收整个表单或令牌。 */
export interface ManualDraft {
  title?: string;
  body?: string;
}

const drafts = new Map<string, ManualDraft>();
const pendingChecks = new Set<string>();

export function draftKey(path: string, request: ChangeRequestPrepare, target: string) {
  return JSON.stringify([
    path, request.provider, request.host, request.gitlabInstance?.url, request.gitlabInstance?.remoteFingerprint,
    request.repository, request.remote, request.sourceBranch, target.trim(),
  ]);
}

// 与原生 reject_secret_draft 一致，输入中疑似包含凭据时也不做会话缓存。
const secret = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|https?:\/\/[^/\s@]+@|\b(?:gh[pousr]_|github_pat_|glpat-)[\w-]{20,}|\b(?:password|passwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*\S|\bBearer\s+\S{8,}/i;

export function saveManualDraft(key: string, { title, body }: ManualDraft): boolean {
  if (secret.test(title ?? "") || secret.test(body ?? "")) {
    drafts.delete(key);
    return false;
  }
  if (title === undefined && body === undefined) drafts.delete(key);
  else drafts.set(key, { title, body });
  return true;
}

export function manualDraft(key: string): Readonly<ManualDraft> | undefined {
  return drafts.get(key);
}

export function needsPlatformCheck(key: string) {
  return pendingChecks.has(key);
}

export function requirePlatformCheck(key: string, required: boolean) {
  if (required) pendingChecks.add(key);
  else pendingChecks.delete(key);
}

export function clearDraftSession() {
  drafts.clear();
  pendingChecks.clear();
}
