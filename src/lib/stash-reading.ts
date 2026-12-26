import { normalizeError } from "./errors";

/** 只读储藏请求最多追一次新代次。写入必须使用发起操作或确认预览时的代次。 */
export async function readStash<T>(
  read: (generation: number) => Promise<T>,
  generation: number,
  current: () => boolean,
  onGeneration?: (generation: number) => void,
): Promise<T> {
  try {
    return await read(generation);
  } catch (error) {
    const failure = normalizeError(error);
    if (failure.code !== "stale" || failure.generation === undefined || failure.generation <= generation || !current()) {
      throw error;
    }
    onGeneration?.(failure.generation);
    return read(failure.generation);
  }
}

export const STASH_PREVIEW_STALE = "工作区已变化，请关闭确认并重新预览文件，再决定是否恢复。";
