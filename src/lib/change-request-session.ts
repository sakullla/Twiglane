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

// 所有协议的账号密码、HTTP 裸令牌以及带前缀的认证字段都不能进入会话。
// ssh://git@host 里的普通用户名不属于密码。
const credentialUrl = /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@|\bhttps?:\/\/[^/\s@]+@/i;
const credentialField = /(?:\b|_)(?:password|passwd|(?:access|refresh|auth|private|personalAccess|id)?token|secret|api[_-]?key|authorization)["']?\s*[:=]\s*\S/i;
const secret = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|glpat-)[\w-]{20,}|\bBearer\s+\S{8,}/i;

function containsCredential(text = "") {
  return credentialUrl.test(text) || credentialField.test(text) || secret.test(text);
}

export function saveManualDraft(key: string, { title, body }: ManualDraft): boolean {
  if (containsCredential(title) || containsCredential(body)) {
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
