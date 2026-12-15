/**
 * 泛型嵌套目录树构建器（R1）：
 * 供改动列表（FileList）与提交历史文件清单（HistoryPanel）共用。
 *
 * 特性：
 * - 按 `/` 拆分路径构建多叉目录树；
 * - 单链空目录压缩（中间目录仅含唯一子目录且无直接文件时合并显示，单链上限默认 12 层）；
 * - 同层目录优先于文件，各自按自然名称顺序排序（数字按数值大小比较）；
 * - 递归聚合每个目录子树下所有可见文件路径（`paths`）与计数（`count`）；
 * - 支持筛选保留祖先并自动展开（不改写原 `collapsed` 集合）；
 * - 输出扁平虚拟列表节点 `items`、全部目录键 `allDirKeys`（用于全部展开/折叠）
 *   以及可导航下标 `navigableIndexes`（跳过已折叠子树，配合 `parentKey` 支持左右键树导航）。
 */

/** 单链目录压缩上限，与 files.svelte.ts 的 MAX_CHAIN 保持一致。 */
export const MAX_PATH_CHAIN = 12;

export interface NestedPathDirItem {
  kind: "dir";
  /** 目录唯一键（带可选 prefix，如 `unstaged:src/lib/components`）。 */
  key: string;
  /** 压缩链末端的完整目录路径（如 `src/lib/components`）。 */
  dirPath: string;
  /** 相对父目录的显示标签（如 `src/lib/components` 或 `components`）。 */
  label: string;
  /** 嵌套缩进深度（0 起算）。 */
  depth: number;
  /** 该目录子树下当前可见文件总数（递归聚合）。 */
  count: number;
  /** 该目录子树下所有可见文件路径（递归聚合，按树遍历顺序，去重）。 */
  paths: string[];
  /** 当前是否处于折叠状态（forceExpanded / 筛选生效时恒为 false）。 */
  collapsed: boolean;
  /** 父目录键；顶层目录为 null。 */
  parentKey: string | null;
  /** 压缩链包含的原始目录段数（1 表示未压缩）。 */
  chainLength: number;
}

export interface NestedPathRowItem<T extends { path: string }> {
  kind: "row";
  row: T;
  /** 文件名（路径最后一段）。 */
  name: string;
  /** 嵌套缩进深度（0 起算）。 */
  depth: number;
  /** 所属父目录键；仓库根目录下的文件为 null。 */
  parentKey: string | null;
}

export type NestedPathItem<T extends { path: string }> =
  | NestedPathDirItem
  | NestedPathRowItem<T>;

export interface BuildNestedPathTreeOptions<T extends { path: string } = { path: string }> {
  /** 已折叠目录键集合（键格式为 `prefix ? `${prefix}:${dirPath}` : dirPath`）。 */
  collapsed?: ReadonlySet<string>;
  /** 筛选或定位时设为 true：强制展开所有目录（不修改传入的 collapsed 集合）。 */
  forceExpanded?: boolean;
  /** 可选键前缀（如分组名 `"conflicted" | "unstaged" | "staged"`），隔离不同分组同名目录的折叠状态。 */
  prefix?: string;
  /** 单链目录压缩上限，默认 12。 */
  maxChain?: number;
  /** 可选路径搜索词（不区分大小写）；非空时仅保留命中文件及其祖先目录并自动展开。 */
  query?: string;
  /** 可选自定义行过滤函数；提供时仅保留返回 true 的文件及其祖先目录。 */
  filter?: (row: T) => boolean;
}

export interface NestedPathTreeResult<T extends { path: string }> {
  /** 供固定行高虚拟列表直接渲染的可见节点（已折叠目录的后代不会出现在这里）。 */
  items: NestedPathItem<T>[];
  /** 整棵树所有目录节点（压缩后）的键集合，不受当前折叠状态影响，供「全部展开 / 全部折叠」使用。 */
  allDirKeys: string[];
  /** `items` 中可键盘导航的节点下标（含目录行与文件行，已跳过折叠子树）。 */
  navigableIndexes: number[];
  /** `items` 中仅文件行的下标。 */
  rowIndexes: number[];
  /** 当前可见（未被折叠隐藏）的文件行列表，按树顺序排列。 */
  visibleRows: T[];
}

interface InternalDirNode<T extends { path: string }> {
  name: string;
  dirPath: string;
  subdirs: Map<string, InternalDirNode<T>>;
  files: { name: string; row: T }[];
}

interface CompressedDirNode<T extends { path: string }> {
  key: string;
  dirPath: string;
  label: string;
  chainLength: number;
  subdirs: CompressedDirNode<T>[];
  files: { name: string; row: T }[];
  count: number;
  paths: string[];
}

/** 自然名称比较（数字段按数值比较），与 files.svelte.ts 的 compareNodeNames 一致。 */
export function comparePathNames(left: string, right: string): number {
  const order = left.localeCompare(right, undefined, { numeric: true });
  if (order !== 0) return order;
  return left < right ? -1 : left > right ? 1 : 0;
}

function makeDirKey(prefix: string, dirPath: string): string {
  return prefix ? `${prefix}:${dirPath}` : dirPath;
}

function splitPathSegments(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function insertPath<T extends { path: string }>(
  root: InternalDirNode<T>,
  row: T,
): void {
  const segments = splitPathSegments(row.path);
  if (segments.length === 0) return;
  let current = root;
  let currentPath = "";
  for (let index = 0; index < segments.length - 1; index += 1) {
    const seg = segments[index];
    currentPath = currentPath ? `${currentPath}/${seg}` : seg;
    let next = current.subdirs.get(seg);
    if (!next) {
      next = {
        name: seg,
        dirPath: currentPath,
        subdirs: new Map(),
        files: [],
      };
      current.subdirs.set(seg, next);
    }
    current = next;
  }
  current.files.push({
    name: segments[segments.length - 1],
    row,
  });
}

function compressDir<T extends { path: string }>(
  node: InternalDirNode<T>,
  prefix: string,
  maxChain: number,
): CompressedDirNode<T> {
  const labels = [node.name];
  let current = node;
  while (
    labels.length < maxChain &&
    current.files.length === 0 &&
    current.subdirs.size === 1
  ) {
    const onlyChild = current.subdirs.values().next().value as InternalDirNode<T>;
    labels.push(onlyChild.name);
    current = onlyChild;
  }

  const sortedSubdirs = [...current.subdirs.values()]
    .map((child) => compressDir(child, prefix, maxChain))
    .sort((a, b) => comparePathNames(a.label, b.label));

  const sortedFiles = [...current.files].sort((a, b) => {
    const byName = comparePathNames(a.name, b.name);
    return byName !== 0 ? byName : comparePathNames(a.row.path, b.row.path);
  });

  let count = sortedFiles.length;
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const child of sortedSubdirs) {
    count += child.count;
    for (const p of child.paths) {
      if (!seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    }
  }
  for (const file of sortedFiles) {
    if (!seen.has(file.row.path)) {
      seen.add(file.row.path);
      paths.push(file.row.path);
    }
  }

  return {
    key: makeDirKey(prefix, current.dirPath),
    dirPath: current.dirPath,
    label: labels.join("/"),
    chainLength: labels.length,
    subdirs: sortedSubdirs,
    files: sortedFiles,
    count,
    paths,
  };
}

/**
 * 构建泛型嵌套目录树并扁平化为虚拟列表节点。
 */
export function buildNestedPathTree<T extends { path: string }>(
  rows: readonly T[],
  options: BuildNestedPathTreeOptions<T> = {},
): NestedPathTreeResult<T> {
  const prefix = options.prefix ?? "";
  const maxChain = Math.max(1, Math.floor(options.maxChain ?? MAX_PATH_CHAIN));
  const needle = (options.query ?? "").trim().toLowerCase();
  const hasQuery = needle.length > 0;
  const effectiveForceExpanded = Boolean(options.forceExpanded) || hasQuery;
  const collapsedSet = options.collapsed;

  const root: InternalDirNode<T> = {
    name: "",
    dirPath: "",
    subdirs: new Map(),
    files: [],
  };

  for (const row of rows) {
    if (!row.path) continue;
    if (options.filter && !options.filter(row)) continue;
    if (hasQuery) {
      const originalPath =
        "originalPath" in row && typeof (row as { originalPath?: unknown }).originalPath === "string"
          ? ((row as unknown as { originalPath: string }).originalPath)
          : "";
      const hit =
        row.path.toLowerCase().includes(needle) ||
        (originalPath.length > 0 && originalPath.toLowerCase().includes(needle));
      if (!hit) continue;
    }
    insertPath(root, row);
  }

  const topDirs = [...root.subdirs.values()]
    .map((child) => compressDir(child, prefix, maxChain))
    .sort((a, b) => comparePathNames(a.label, b.label));

  const topFiles = [...root.files].sort((a, b) => {
    const byName = comparePathNames(a.name, b.name);
    return byName !== 0 ? byName : comparePathNames(a.row.path, b.row.path);
  });

  const items: NestedPathItem<T>[] = [];
  const allDirKeys: string[] = [];
  const navigableIndexes: number[] = [];
  const rowIndexes: number[] = [];
  const visibleRows: T[] = [];

  function collectAllDirKeys(dir: CompressedDirNode<T>): void {
    allDirKeys.push(dir.key);
    for (const child of dir.subdirs) collectAllDirKeys(child);
  }

  function emitDir(dir: CompressedDirNode<T>, depth: number, parentKey: string | null): void {
    const isCollapsed = !effectiveForceExpanded && Boolean(collapsedSet?.has(dir.key));
    const idx = items.length;
    items.push({
      kind: "dir",
      key: dir.key,
      dirPath: dir.dirPath,
      label: dir.label,
      depth,
      count: dir.count,
      paths: dir.paths,
      collapsed: isCollapsed,
      parentKey,
      chainLength: dir.chainLength,
    });
    navigableIndexes.push(idx);
    if (isCollapsed) return;
    for (const child of dir.subdirs) {
      emitDir(child, depth + 1, dir.key);
    }
    for (const file of dir.files) {
      const rowIdx = items.length;
      items.push({
        kind: "row",
        row: file.row,
        name: file.name,
        depth: depth + 1,
        parentKey: dir.key,
      });
      navigableIndexes.push(rowIdx);
      rowIndexes.push(rowIdx);
      visibleRows.push(file.row);
    }
  }

  // 目录优先于文件：先收集全部目录键（不受折叠影响），再按顺序输出目录与根文件。
  for (const dir of topDirs) {
    collectAllDirKeys(dir);
    emitDir(dir, 0, null);
  }
  for (const file of topFiles) {
    const rowIdx = items.length;
    items.push({
      kind: "row",
      row: file.row,
      name: file.name,
      depth: 0,
      parentKey: null,
    });
    navigableIndexes.push(rowIdx);
    rowIndexes.push(rowIdx);
    visibleRows.push(file.row);
  }

  return {
    items,
    allDirKeys,
    navigableIndexes,
    rowIndexes,
    visibleRows,
  };
}

/** 查找当前节点的父目录在 `items` 中的下标（用于 ArrowLeft 跳回父目录）；顶层节点返回 -1。 */
export function findParentItemIndex<T extends { path: string }>(
  items: readonly NestedPathItem<T>[],
  index: number,
): number {
  const current = items[index];
  if (!current || current.parentKey === null) return -1;
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = items[i];
    if (candidate.kind === "dir" && candidate.key === current.parentKey) return i;
  }
  return -1;
}

/** 若 `items[index]` 是已展开目录，返回其首个直接子节点下标（用于 ArrowRight 进入首个子项）；否则返回 -1。 */
export function findFirstChildIndex<T extends { path: string }>(
  items: readonly NestedPathItem<T>[],
  index: number,
): number {
  const current = items[index];
  if (!current || current.kind !== "dir" || current.collapsed) return -1;
  const next = items[index + 1];
  return next && next.parentKey === current.key ? index + 1 : -1;
}
