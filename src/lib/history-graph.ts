/**
 * 提交拓扑：由已加载的 HistoryCommit（oid + parents）和当前顺序推导每行的 lane 与连线。
 *
 * 只做只读推导，不读取 Git、不写状态。父提交只有在「它的 oid 出现在本次加载结果且排在当前行之后」
 * 时才配对连线；其余情况标成 outside（页外/结果外），保留真实父 Hash 供可访问文本使用，
 * 既不画到无关的下一行，也不伪造一个终点。追加载更多页时，调用方把已加载的提交整体再算一次，
 * 页边界两侧的父提交因此按 oid 精确匹配、连线连续。
 */
export interface GraphCommit {
  oid: string;
  parents: string[];
}

export type GraphSegmentKind = "pass" | "merge" | "branch" | "outside";
export type GraphSegmentSpan = "full" | "top" | "bottom";

export interface GraphSegment {
  /** 行顶部所在的 lane（0 起）。 */
  from: number;
  /** 行底部/节点所在的 lane。 */
  to: number;
  /** 同一血缘固定同一个颜色序号。 */
  color: number;
  /** pass 竖线；merge 从顶部汇入节点；branch 从节点分叉到底部；outside 从节点伸出的短尾，表示父提交在结果外。 */
  kind: GraphSegmentKind;
  /** 竖线的纵向范围：整行、到节点、从节点开始。 */
  span: GraphSegmentSpan;
}

export interface GraphParent {
  oid: string;
  /** 父提交在本行占用的 lane：可见父是继续等待的 lane，结果外父是终止标记的 lane。 */
  lane: number;
  state: "visible" | "outside";
}

export interface GraphRow {
  oid: string;
  /** 提交自己所在的 lane。 */
  lane: number;
  color: number;
  /** 这一行用到的 lane 数（含结果外父的终止标记）。 */
  lanes: number;
  overflow: boolean;
  /** 超出紧凑宽度的 lane 数。 */
  hiddenLanes: number;
  head: boolean;
  segments: GraphSegment[];
  parents: GraphParent[];
}

export interface HistoryGraph {
  rows: GraphRow[];
  /** 整份结果用到的 lane 数。 */
  lanes: number;
  overflow: boolean;
}

export interface GraphOptions {
  /** 紧凑宽度内最多画几条 lane；超出只标记不画。 */
  maxLanes?: number;
  /** 当前 HEAD 的 oid：没有时就以第一行当时的最新提交为准。 */
  headOid?: string | null;
}

export const GRAPH_MAX_LANES = 6;
/** 宽画布历史图谱默认的最大泳道数，按容器宽度动态收紧，避免极端并行分支挤掉提交摘要。 */
export const GRAPH_WIDE_MAX_LANES = 10;
/** 单条 lane 的横向步长：够画 2px 线宽和节点，不挤压提交说明。 */
export const GRAPH_LANE_WIDTH = 12;

export interface CollapsedMergeSummary {
  /** 被折叠的合并提交 oid。 */
  oid: string;
  /** 被收起的独占支线提交条数。 */
  hiddenCount: number;
  /** 被收起的提交 oid（按原列表顺序）。 */
  hiddenOids: string[];
}

export interface CollapsedHistory<T extends GraphCommit = GraphCommit> {
  /** 折叠后保留的可见提交（保持原始对象与顺序）。 */
  commits: T[];
  /** 供 buildHistoryGraph 使用的拓扑输入（已修正折叠合并提交的父指针，保持泳道连续无断头）。 */
  graphCommits: GraphCommit[];
  /** 所有存在独占支线、可折叠的合并提交：mergeOid -> 独占支线提交数量。 */
  collapsibleCounts: ReadonlyMap<string, number>;
  /** 当前处于折叠态的可见合并提交摘要：mergeOid -> 折叠信息。 */
  collapsed: ReadonlyMap<string, CollapsedMergeSummary>;
  /** 所有被折叠隐藏的提交 oid 集合。 */
  hiddenOids: ReadonlySet<string>;
}

/**
 * 宽画布动态泳道上限：根据列表容器宽度计算可分配给图谱的最多 lane 数（下限 4，上限 maxLanes），
 * 防止多条并行分支把提交摘要挤压到不可读。
 */
export function wideGraphMaxLanes(
  containerWidth: number,
  maxLanes: number = GRAPH_WIDE_MAX_LANES,
): number {
  const upper = Math.max(GRAPH_MAX_LANES, Math.floor(maxLanes));
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return upper;
  const budget = Math.floor((containerWidth * 0.22) / GRAPH_LANE_WIDTH);
  return Math.max(4, Math.min(upper, budget));
}

class MinIndexHeap {
  private readonly items: number[] = [];

  get size(): number {
    return this.items.length;
  }

  push(value: number): void {
    const items = this.items;
    items.push(value);
    let idx = items.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (items[parent] <= items[idx]) break;
      const tmp = items[parent];
      items[parent] = items[idx];
      items[idx] = tmp;
      idx = parent;
    }
  }

  pop(): number {
    const items = this.items;
    const top = items[0];
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      let idx = 0;
      const len = items.length;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && items[left] < items[smallest]) smallest = left;
        if (right < len && items[right] < items[smallest]) smallest = right;
        if (smallest === idx) break;
        const tmp = items[idx];
        items[idx] = items[smallest];
        items[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  }
}

interface MergeAnalysis {
  exclusive: number[];
  firstAncestors: Set<number>;
}

/**
 * 折叠合并提交的独占支线：
 * 识别每个合并提交（parents.length > 1）第二及后续父提交所引入、且不在其第一父提交祖先链上、
 * 也不被外部可见提交引用的独占支线提交；对 collapsedOids 中的合并提交收起这些支线，
 * 并修正折叠合并提交在 graphCommits 中的父指针，保证 buildHistoryGraph 输出的泳道连线连续无断头。
 */
export function collapseMergeCommits<T extends GraphCommit>(
  commits: readonly T[],
  collapsedOids: ReadonlySet<string> | readonly string[],
): CollapsedHistory<T> {
  const collapsedSet = collapsedOids instanceof Set ? collapsedOids : new Set(collapsedOids);
  const collapsibleCounts = new Map<string, number>();
  const collapsed = new Map<string, CollapsedMergeSummary>();
  const hiddenOids = new Set<string>();

  if (commits.length === 0) {
    return {
      commits: [],
      graphCommits: [],
      collapsibleCounts,
      collapsed,
      hiddenOids,
    };
  }

  const indexOf = new Map<string, number>();
  commits.forEach((commit, index) => {
    if (typeof commit.oid === "string" && commit.oid !== "" && !indexOf.has(commit.oid)) {
      indexOf.set(commit.oid, index);
    }
  });

  const childrenOf: number[][] = Array.from({ length: commits.length }, () => []);
  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    if (indexOf.get(commit.oid) !== i) continue;
    const parents = Array.isArray(commit.parents) ? commit.parents : [];
    const seen = new Set<number>();
    for (const parent of parents) {
      if (typeof parent !== "string" || parent === "") continue;
      const at = indexOf.get(parent);
      if (at !== undefined && at > i && !seen.has(at)) {
        seen.add(at);
        childrenOf[at].push(i);
      }
    }
  }

  const analyzeMerge = (mergeIdx: number): MergeAnalysis | null => {
    const parents = Array.isArray(commits[mergeIdx].parents) ? commits[mergeIdx].parents : [];
    if (parents.length < 2) return null;

    const heap = new MinIndexHeap();
    const inHeap = new Set<number>();
    const queuedBlue = new Set<number>();
    const visitedBlue = new Set<number>();
    const queuedRed = new Set<number>();
    const sideCand = new Set<number>();

    const enqueue = (idx: number) => {
      if (!inHeap.has(idx)) {
        inHeap.add(idx);
        heap.push(idx);
      }
    };

    const p0 = parents[0];
    const p0Idx = typeof p0 === "string" ? indexOf.get(p0) : undefined;
    if (p0Idx !== undefined && p0Idx > mergeIdx) {
      queuedBlue.add(p0Idx);
      enqueue(p0Idx);
    }

    for (let k = 1; k < parents.length; k += 1) {
      const p = parents[k];
      const at = typeof p === "string" ? indexOf.get(p) : undefined;
      if (at !== undefined && at > mergeIdx && !queuedBlue.has(at)) {
        queuedRed.add(at);
        enqueue(at);
      }
    }

    if (queuedRed.size === 0) return null;

    while (queuedRed.size > 0 && heap.size > 0) {
      const idx = heap.pop();
      inHeap.delete(idx);
      const isBlue = queuedBlue.delete(idx);
      const isRed = queuedRed.delete(idx);
      if (isBlue) {
        visitedBlue.add(idx);
        const nodeParents = commits[idx].parents;
        if (Array.isArray(nodeParents)) {
          for (const p of nodeParents) {
            const at = typeof p === "string" ? indexOf.get(p) : undefined;
            if (at !== undefined && at > idx && !visitedBlue.has(at) && !queuedBlue.has(at)) {
              queuedBlue.add(at);
              queuedRed.delete(at);
              enqueue(at);
            }
          }
        }
      } else if (isRed) {
        sideCand.add(idx);
        const nodeParents = commits[idx].parents;
        if (Array.isArray(nodeParents)) {
          for (const p of nodeParents) {
            const at = typeof p === "string" ? indexOf.get(p) : undefined;
            if (
              at !== undefined &&
              at > idx &&
              !visitedBlue.has(at) &&
              !queuedBlue.has(at) &&
              !sideCand.has(at) &&
              !queuedRed.has(at)
            ) {
              queuedRed.add(at);
              enqueue(at);
            }
          }
        }
      }
    }

    if (sideCand.size === 0) return null;

    const nonExclusive = new Set<number>();
    const queue: number[] = [];
    for (const uIdx of sideCand) {
      for (const childIdx of childrenOf[uIdx]) {
        if (childIdx !== mergeIdx && !sideCand.has(childIdx)) {
          if (!nonExclusive.has(uIdx)) {
            nonExclusive.add(uIdx);
            queue.push(uIdx);
          }
          break;
        }
      }
    }

    for (let head = 0; head < queue.length; head += 1) {
      const uIdx = queue[head];
      const nodeParents = commits[uIdx].parents;
      if (!Array.isArray(nodeParents)) continue;
      for (const p of nodeParents) {
        const at = typeof p === "string" ? indexOf.get(p) : undefined;
        if (at !== undefined && at > uIdx && sideCand.has(at) && !nonExclusive.has(at)) {
          nonExclusive.add(at);
          queue.push(at);
        }
      }
    }

    const exclusive: number[] = [];
    for (const uIdx of sideCand) {
      if (!nonExclusive.has(uIdx)) exclusive.push(uIdx);
    }
    if (exclusive.length === 0) return null;
    exclusive.sort((a, b) => a - b);

    const firstAncestors = new Set<number>(visitedBlue);
    for (const bIdx of queuedBlue) firstAncestors.add(bIdx);
    return { exclusive, firstAncestors };
  };

  const analyses = new Map<number, MergeAnalysis>();
  const hiddenIdxSet = new Set<number>();

  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    if (indexOf.get(commit.oid) !== i) continue;
    if (!Array.isArray(commit.parents) || commit.parents.length < 2) continue;
    const analysis = analyzeMerge(i);
    if (!analysis) continue;
    collapsibleCounts.set(commit.oid, analysis.exclusive.length);
    if (collapsedSet.has(commit.oid)) {
      analyses.set(i, analysis);
      for (const hIdx of analysis.exclusive) hiddenIdxSet.add(hIdx);
    }
  }

  for (const hIdx of hiddenIdxSet) {
    hiddenOids.add(commits[hIdx].oid);
  }

  if (hiddenIdxSet.size === 0) {
    return {
      commits: [...commits],
      graphCommits: commits.map((c) => ({ oid: c.oid, parents: c.parents })),
      collapsibleCounts,
      collapsed,
      hiddenOids,
    };
  }

  const visibleCommits: T[] = [];
  const graphCommits: GraphCommit[] = [];

  for (let i = 0; i < commits.length; i += 1) {
    if (hiddenIdxSet.has(i)) continue;
    const commit = commits[i];
    visibleCommits.push(commit);
    const analysis = analyses.get(i);
    if (!analysis) {
      graphCommits.push({ oid: commit.oid, parents: commit.parents });
      continue;
    }

    collapsed.set(commit.oid, {
      oid: commit.oid,
      hiddenCount: analysis.exclusive.length,
      hiddenOids: analysis.exclusive.map((idx) => commits[idx].oid),
    });

    const parents = Array.isArray(commit.parents) ? commit.parents : [];
    const rewritten: string[] = [];
    const seenOut = new Set<string>();
    const pushParent = (oid: string) => {
      if (oid && !seenOut.has(oid)) {
        seenOut.add(oid);
        rewritten.push(oid);
      }
    };

    if (typeof parents[0] === "string" && parents[0] !== "") {
      pushParent(parents[0]);
    }

    for (let k = 1; k < parents.length; k += 1) {
      const p = parents[k];
      if (typeof p !== "string" || p === "") continue;
      const at = indexOf.get(p);
      if (at === undefined || at <= i || !hiddenIdxSet.has(at)) {
        pushParent(p);
        continue;
      }
      // 沿被隐藏的支线向下寻找仍在可见列表中的出口祖先（排除已由第一父提交连通的祖先，避免多余空泳道）
      const seenHidden = new Set<number>([at]);
      const bfs: number[] = [at];
      for (let head = 0; head < bfs.length; head += 1) {
        const curIdx = bfs[head];
        const curParents = commits[curIdx].parents;
        if (!Array.isArray(curParents)) continue;
        for (const q of curParents) {
          if (typeof q !== "string" || q === "") continue;
          const qIdx = indexOf.get(q);
          if (qIdx === undefined || qIdx <= curIdx) continue;
          if (hiddenIdxSet.has(qIdx)) {
            if (!seenHidden.has(qIdx)) {
              seenHidden.add(qIdx);
              bfs.push(qIdx);
            }
          } else if (!analysis.firstAncestors.has(qIdx)) {
            pushParent(commits[qIdx].oid);
          }
        }
      }
    }

    graphCommits.push({ oid: commit.oid, parents: rewritten });
  }

  return {
    commits: visibleCommits,
    graphCommits,
    collapsibleCounts,
    collapsed,
    hiddenOids,
  };
}

/** 结果外父提交的占位 oid 前缀：只用在本行分配 lane，绝不会与真实 oid 相等。 */
const OUTSIDE_PREFIX = "\u0000outside:";

interface Slot {
  oid: string;
  color: number;
}

/**
 * 按加载顺序推导拓扑。参数只读；返回的每一行都可以单独渲染（每行只需自己的 SVG 片段），
 * 行高由调用方的虚拟化行高决定。
 */
export function buildHistoryGraph(
  commits: readonly GraphCommit[],
  options: GraphOptions = {},
): HistoryGraph {
  const maxLanes = Math.max(1, Math.floor(options.maxLanes ?? GRAPH_MAX_LANES));
  const headOid = options.headOid ?? null;
  const indexOf = new Map<string, number>();
  commits.forEach((commit, index) => {
    if (typeof commit.oid === "string" && commit.oid !== "" && !indexOf.has(commit.oid)) {
      indexOf.set(commit.oid, index);
    }
  });

  const slots: (Slot | null)[] = [];
  const rows: GraphRow[] = [];
  let colorSeq = 0;

  const allocate = (oid: string): number => {
    const free = slots.findIndex((slot) => slot === null);
    const slot: Slot = { oid, color: colorSeq++ };
    if (free >= 0) {
      slots[free] = slot;
      return free;
    }
    slots.push(slot);
    return slots.length - 1;
  };

  for (let index = 0; index < commits.length; index += 1) {
    const commit = commits[index];
    const oid = commit.oid;
    const parents = Array.isArray(commit.parents) ? commit.parents : [];
    const before = slots.map((slot) => (slot ? { ...slot } : null));

    let lane = -1;
    const merged: number[] = [];
    for (let slot = 0; slot < slots.length; slot += 1) {
      if (slots[slot]?.oid !== oid) continue;
      if (lane < 0) lane = slot;
      else merged.push(slot);
    }

    let color: number;
    if (lane < 0) {
      lane = allocate(oid);
      color = slots[lane]!.color;
    } else {
      color = slots[lane]!.color;
      for (const slot of merged) slots[slot] = null;
    }

    const segmentList: GraphSegment[] = [];
    const mergedSet = new Set(merged);
    for (let slot = 0; slot < Math.max(before.length, slots.length); slot += 1) {
      if (slot === lane || mergedSet.has(slot)) continue;
      const top = before[slot];
      const bottom = slots[slot];
      if (top && bottom && top.oid === bottom.oid) {
        segmentList.push({ from: slot, to: slot, color: top.color, kind: "pass", span: "full" });
      }
    }
    for (const slot of merged) {
      segmentList.push({ from: slot, to: lane, color, kind: "merge", span: "top" });
    }

    const parentOut: GraphParent[] = [];
    const seen = new Set<string>();
    const outside: number[] = [];
    let reused = false;
    for (const parent of parents) {
      if (typeof parent !== "string" || parent === "" || seen.has(parent)) continue;
      seen.add(parent);
      const at = indexOf.get(parent);
      // 只在「出现在本次结果且排在当前行之后」时才连：绝不把数组下一行当成父提交。
      if (at === undefined || at <= index) {
        // 第一父提交在结果外：沿本行 lane 竖直伸出一段短尾，不再斜拐到旁边的新 lane——
        // 斜线看起来像一条分支，却又没有终点。其余结果外父提交仍各占一条 lane，画成斜向短尾。
        if (!reused && slots[lane]?.oid === oid) {
          reused = true;
          segmentList.push({ from: lane, to: lane, color, kind: "outside", span: "bottom" });
          parentOut.push({ oid: parent, lane, state: "outside" });
          continue;
        }
        const stub = allocate(OUTSIDE_PREFIX + parent);
        outside.push(stub);
        segmentList.push({ from: lane, to: stub, color: slots[stub]!.color, kind: "outside", span: "bottom" });
        parentOut.push({ oid: parent, lane: stub, state: "outside" });
        continue;
      }
      const existing = slots.findIndex((slot) => slot?.oid === parent);
      // 第一父提交沿本行的 lane 继续往下：即使它已在右侧某条 lane 里等着（合并的另一侧），也不把主线
      // 拐过去——右侧那条在父提交所在行汇回来，主线始终是一条直线（与 git log --graph 一致）。
      if (existing > lane && !reused && slots[lane]?.oid === oid) {
        slots[lane] = { oid: parent, color };
        reused = true;
        parentOut.push({ oid: parent, lane, state: "visible" });
        continue;
      }
      if (existing >= 0) {
        parentOut.push({ oid: parent, lane: existing, state: "visible" });
        if (existing !== lane) {
          segmentList.push({ from: lane, to: existing, color: slots[existing]!.color, kind: "branch", span: "bottom" });
        }
        continue;
      }
      let target: number;
      if (!reused && slots[lane]?.oid === oid) {
        slots[lane] = { oid: parent, color };
        target = lane;
        reused = true;
      } else {
        target = allocate(parent);
      }
      parentOut.push({ oid: parent, lane: target, state: "visible" });
      if (target !== lane) {
        segmentList.push({ from: lane, to: target, color: slots[target]!.color, kind: "branch", span: "bottom" });
      }
    }

    // 根提交或父提交全在结果外：本行不再向下等待。
    if (slots[lane]?.oid === oid) slots[lane] = null;
    for (const stub of outside) slots[stub] = null;
    while (slots.length > 0 && slots[slots.length - 1] === null) slots.pop();

    const above = before[lane] !== null && before[lane] !== undefined && before[lane]!.oid === oid;
    const below = slots[lane] !== null && slots[lane] !== undefined;
    if (above && below) segmentList.push({ from: lane, to: lane, color, kind: "pass", span: "full" });
    else if (above) segmentList.push({ from: lane, to: lane, color, kind: "pass", span: "top" });
    else if (below) segmentList.push({ from: lane, to: lane, color, kind: "pass", span: "bottom" });

    let lanes = Math.max(lane + 1, slots.length);
    for (const segment of segmentList) lanes = Math.max(lanes, segment.from + 1, segment.to + 1);
    const hiddenLanes = Math.max(0, lanes - maxLanes);
    rows.push({
      oid,
      lane,
      color,
      lanes,
      overflow: hiddenLanes > 0,
      hiddenLanes,
      head: headOid ? oid === headOid : index === 0,
      segments: segmentList,
      parents: parentOut,
    });
  }

  const lanes = rows.reduce((most, row) => Math.max(most, row.lanes), 0);
  return { rows, lanes, overflow: lanes > maxLanes };
}

/** 单行的可访问说明：父提交按真实 Hash 写出，结果外的父提交写明原因；根提交直接说明。 */
export function graphRowLabel(row: GraphRow): string {
  if (row.parents.length === 0) return "根提交：没有父提交。";
  const parts = row.parents.map((parent) => (
    parent.state === "outside"
      ? `父提交 ${parent.oid}（不在当前结果中）`
      : `父提交 ${parent.oid}`
  ));
  const prefix = row.parents.length > 1 ? "合并提交：" : "";
  return prefix + parts.join("；") + "。";
}

/** 紧凑宽度内的绘图 lane 数：超出部分只留标记，不画到图上。 */
export function drawableLanes(lanes: number, maxLanes: number = GRAPH_MAX_LANES): number {
  return Math.max(1, Math.min(Math.max(1, Math.floor(maxLanes)), Math.max(1, Math.floor(lanes))));
}

/**
 * 绘制前按可见 lane 裁掉越界线段。
 *
 * 越界线段不能用 min 夹到最后一格：那样两条源线会叠成同一条竖线，看起来像真的连在一起。
 * 这里整条丢弃，超出部分由行上的 +N 标记和可访问说明交代。
 */
export function clipSegments(segments: readonly GraphSegment[], lanes: number): GraphSegment[] {
  const limit = Math.max(1, Math.floor(lanes));
  return segments.filter((segment) => segment.from < limit && segment.to < limit);
}

/** 提交自己落在可见 lane 之外时不画节点：只留溢出标记，不在最后一格伪造一个节点。 */
export function visibleNodeLane(row: GraphRow, lanes: number): number | null {
  const limit = Math.max(1, Math.floor(lanes));
  return row.lane < limit ? row.lane : null;
}
