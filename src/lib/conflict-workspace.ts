import { normalizeError } from "./errors";
import type { ConflictSide, ConflictView, MergeSession } from "./types";

/** 同一文件可能出现在不同合并或序列的下一步。代次只决定快照新旧，不能代替操作身份。 */
export function conflictScope(repo: string, state: MergeSession | null): string {
  return JSON.stringify([repo, state?.operation, state?.headOid, state?.source, state?.target]);
}

function sameSide(a: ConflictSide, b: ConflictSide): boolean {
  // 二进制或截断内容无法比较，只能以原代次确认。
  return !a.binary && !b.binary && !a.truncated && !b.truncated && a.present === b.present && a.text === b.text;
}

export function sameConflictText(previous: ConflictView, latest: ConflictView): boolean {
  return previous.editable && latest.editable && latest.kind === previous.kind && latest.path === previous.path &&
    sameSide(previous.ours, latest.ours) && sameSide(previous.theirs, latest.theirs) && sameSide(previous.result, latest.result);
}

interface Reader {
  scope: () => string;
  generation: () => number;
  advance: (generation: number) => void;
  read: (path: string, generation: number) => Promise<ConflictView>;
}

/**
 * 只读操作允许直接改选文件，只有最后一次选择可以更新编辑器。
 * 不替用户重放写入。更换路径、会话或销毁窗口后，旧请求连代次也不能推进。
 */
export function createConflictReader(owner: Reader) {
  let serial = 0;
  const cancel = () => { serial += 1; };
  async function open(path: string): Promise<ConflictView | null> {
    const token = ++serial;
    const scope = owner.scope();
    const current = () => serial === token && scope === owner.scope();
    let generation = owner.generation();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const value = await owner.read(path, generation);
        if (!current()) return null;
        if (value?.path !== path) throw new Error("读取的冲突文件与所选路径不同，请重新读取。");
        const expected = Math.max(generation, owner.generation());
        if (value.generation >= expected) {
          owner.advance(value.generation);
          return value;
        }
        generation = expected;
      } catch (error) {
        if (!current()) return null;
        const failure = normalizeError(error);
        if (failure.code !== "stale" || failure.generation === undefined) throw error;
        generation = Math.max(generation, failure.generation, owner.generation());
        owner.advance(generation);
      }
    }
    throw new Error("读取期间工作区仍在变化，请重新读取这个文件。");
  }
  return { cancel, open };
}

export type FileResolution = "ours" | "theirs" | "delete" | "worktree";

/** 写入前展示文件、动作、分支及草稿风险，确认时仍按原代次与操作身份核对。 */
export interface ResolutionReview {
  scope: string;
  generation: number;
  path: string;
  choice: FileResolution;
  branch: string;
  hasDraft: boolean;
}
