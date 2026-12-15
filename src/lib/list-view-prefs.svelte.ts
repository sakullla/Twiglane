/**
 * 文件清单展示模式偏好（本机，R1）：
 * - `changesMode`：改动视图文件列表（平铺 / 目录树），默认 `"flat"`
 * - `historyMode`：提交历史文件清单（平铺 / 目录树），默认 `"flat"`
 *
 * 与 diff-prefs.svelte.ts 一致只做容错读写：localStorage 不可用或内容损坏时退回默认值，
 * 历史遗留的 `"dir"` 值自动兼容映射到 `"tree"`。
 */

const STORAGE_KEY = "twiglane.listViewPrefs";

export type FileListViewMode = "flat" | "tree";

export const FILE_LIST_VIEW_MODES: readonly FileListViewMode[] = Object.freeze(["flat", "tree"]);

const VALID_MODES = new Set<FileListViewMode>(FILE_LIST_VIEW_MODES);

export interface ListViewPrefs {
  changesMode: FileListViewMode;
  historyMode: FileListViewMode;
}

const DEFAULTS: ListViewPrefs = {
  changesMode: "flat",
  historyMode: "flat",
};

function parseMode(value: unknown, fallback: FileListViewMode): FileListViewMode {
  if (value === "dir") return "tree";
  return typeof value === "string" && VALID_MODES.has(value as FileListViewMode)
    ? (value as FileListViewMode)
    : fallback;
}

/** 解析本机存下的值：缺字段、类型不对或整段损坏都退回默认 `"flat"`。 */
export function parseStoredListViewPrefs(raw: string | null | undefined): ListViewPrefs {
  if (!raw) return { ...DEFAULTS };
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof ListViewPrefs, unknown>> | null;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULTS };
    return {
      changesMode: parseMode(parsed.changesMode, DEFAULTS.changesMode),
      historyMode: parseMode(parsed.historyMode, DEFAULTS.historyMode),
    };
  } catch {
    return { ...DEFAULTS };
  }
}

function load(): ListViewPrefs {
  try {
    return parseStoredListViewPrefs(globalThis.localStorage?.getItem(STORAGE_KEY));
  } catch {
    return { ...DEFAULTS };
  }
}

export const listViewPrefs = $state<ListViewPrefs>(load());

function save(): void {
  try {
    globalThis.localStorage?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        changesMode: listViewPrefs.changesMode,
        historyMode: listViewPrefs.historyMode,
      }),
    );
  } catch {
    // 存储不可用时只在本次会话里生效。
  }
}

export function setChangesListMode(mode: FileListViewMode): void {
  if (!VALID_MODES.has(mode)) return;
  listViewPrefs.changesMode = mode;
  save();
}

export function setHistoryListMode(mode: FileListViewMode): void {
  if (!VALID_MODES.has(mode)) return;
  listViewPrefs.historyMode = mode;
  save();
}

export function cycleFileListViewMode(mode: FileListViewMode): FileListViewMode {
  const index = FILE_LIST_VIEW_MODES.indexOf(mode);
  return FILE_LIST_VIEW_MODES[(index + 1) % FILE_LIST_VIEW_MODES.length];
}

/** 重新从 localStorage 同步（主要用于测试模拟重启）。 */
export function reloadListViewPrefs(): void {
  const loaded = load();
  listViewPrefs.changesMode = loaded.changesMode;
  listViewPrefs.historyMode = loaded.historyMode;
}

/** 测试用：恢复默认偏好。 */
export function resetListViewPrefs(): void {
  listViewPrefs.changesMode = DEFAULTS.changesMode;
  listViewPrefs.historyMode = DEFAULTS.historyMode;
  save();
}
