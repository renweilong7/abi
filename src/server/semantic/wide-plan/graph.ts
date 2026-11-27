/**
 * 拉宽引擎 · 关联图寻路
 *
 * 替代旧的 wide-plan.ts `planJoins`（只能在星型里工作，连 B–A–C 都接不上）。
 *
 * 核心差异：
 *   旧：只在「目标表」与「已连通表」之间找直接边 → 星型以外全部失败
 *   新：在**全量关联图**上做最短路径搜索，自动补桥接表，并做歧义/方向/扇出判定
 *
 * 关联图是治理资产，覆盖整个数据源，**不受召回子集限制**。
 * 也就是说：IR 里只写了 B 和 C，但只要 B–A–C 配了关联，引擎就能把 A 作为桥接表补进来。
 *
 * 设计文档：docs/wide-plan-ir-design.md §4–§6
 */
import type { GraphEdge, WideFailCode, WidePlan, Ref } from "./ir";

/** 「多」端 → 「一」端的朝向判定 */
export type EdgeDirection = {
  /** 从 from 走向 to 时，是否「多→一」（不放大行数） */
  manyToOne: boolean;
  /** 该边在 from → to 方向上，from 侧是否是多端 */
  fromIsMany: boolean;
};

/**
 * 判定一条边从 from 走到 to 时的方向。
 *
 * 存储约定（见 schema）：left = 多端，right = 一端，cardinality 描述 left 相对 right。
 * 所以：
 *   - from = left, to = right：cardinality 为 many_to_one / one_to_one → 多→一 ✓
 *   - from = right, to = left：方向反转，只有在 one_to_one 时仍不放大
 */
export function edgeDirection(edge: GraphEdge, from: string, to: string): EdgeDirection | null {
  const f = from.toLowerCase();
  const l = edge.leftTable.toLowerCase();
  const r = edge.rightTable.toLowerCase();

  // 自关联（parent_id → id 之类）：两端同名，恒不放大
  if (l === r) {
    if (f !== l) return null;
    return { manyToOne: true, fromIsMany: false };
  }

  if (f === l && to.toLowerCase() === r) {
    const many = edge.cardinality === "many_to_one" || edge.cardinality === "one_to_many";
    const oneToOne = edge.cardinality === "one_to_one";
    return { manyToOne: many || oneToOne, fromIsMany: many };
  }
  if (f === r && to.toLowerCase() === l) {
    // 反向：从一端走向多端
    // one_to_one 两个方向都不放大；many_to_one 反走就是「一→多」，会放大
    const oneToOne = edge.cardinality === "one_to_one";
    return { manyToOne: oneToOne, fromIsMany: false };
  }
  return null;
}

/** 一条候选边：从 fromRef 接到 toTable */
export type PathStep = {
  edge: GraphEdge;
  /** 从哪张物理表出发 */
  fromTable: string;
  /** 到哪张物理表 */
  toTable: string;
  /** 这条边在该方向上是否「多→一」 */
  manyToOne: boolean;
  /**
   * 自关联（同表多引用）时两端物理表同名，靠 ref 名区分。
   * 普通 step 不填，靠物理表找别名即可。
   */
  fromRef?: string;
  toRef?: string;
};

export type PathSearch =
  | { ok: true; steps: PathStep[]; bridges: string[] }
  | { ok: false; code: WideFailCode; detail: string };

/** 由一条无向边得到「从 from 走向另一侧」的候选步骤 */
function stepsFrom(table: string, edges: GraphEdge[]): PathStep[] {
  const out: PathStep[] = [];
  const t = table.toLowerCase();
  for (const edge of edges) {
    const l = edge.leftTable.toLowerCase();
    const r = edge.rightTable.toLowerCase();
    const other = l === t ? edge.rightTable : r === t ? edge.leftTable : null;
    if (!other) continue;
    const dir = edgeDirection(edge, table, other);
    if (!dir) continue;
    out.push({ edge, fromTable: table, toTable: other, manyToOne: dir.manyToOne });
  }
  return out;
}

/**
 * 从 start 表出发，找通往 target 表的最短路径。
 * 多个边连到同一对表时会返回多条等长路径，由调用方判定歧义。
 */
export function findPaths(
  start: string,
  target: string,
  edges: GraphEdge[],
  opts: { maxDepth?: number; requireManyToOne?: boolean } = {},
): { paths: PathStep[][]; exhausted: boolean } {
  const maxDepth = opts.maxDepth ?? 6;
  const all: PathStep[][] = [];
  const visited = new Set<string>([start.toLowerCase()]);

  const walk = (cur: string, path: PathStep[]) => {
    if (all.length > 50) return; // 防御：病态图
    if (cur.toLowerCase() === target.toLowerCase()) {
      all.push(path);
      return;
    }
    if (path.length >= maxDepth) return;
    for (const step of stepsFrom(cur, edges)) {
      const next = step.toTable.toLowerCase();
      if (visited.has(next)) continue;
      if (opts.requireManyToOne && !step.manyToOne) continue;
      visited.add(next);
      walk(step.toTable, [...path, step]);
      visited.delete(next);
    }
  };
  walk(start, []);

  if (all.length === 0) return { paths: [], exhausted: false };
  const minLen = Math.min(...all.map((p) => p.length));
  return { paths: all.filter((p) => p.length === minLen), exhausted: true };
}

/** 从 base 出发，把每个 ref 接到路径上；返回完整 JOIN 序列 + 补进来的桥接表 */
export type Assembled = {
  /** 按接入顺序排列的全部步骤（可能包含多条路径） */
  steps: PathStep[];
  /** 不在 IR 里、由引擎补进来的桥接表（物理表名） */
  bridges: string[];
  /** ref 名 → 物理表名 */
  refTables: Map<string, string>;
  /**
   * 无法接入 base 的 ref（与 base 之间没有可用关联路径）。
   *
   * 这些不是错误：它们各自成一组，由上层拆成独立的结果集（见设计文档 §6.2）。
   */
  unreachable: Ref[];
};

export type AssembleResult =
  | { ok: true; plan: Assembled }
  | { ok: false; code: WideFailCode; detail: string; suggestions?: unknown[] };

/**
 * 组装：以 base 为根，把所有 ref 接入关联图。
 *
 * 规则（对应文档 §4.3 / §6.2）：
 *   - 与 base 无路径           → **不算失败**，放入 `unreachable`，由上层拆成独立结果集
 *   - 同一对表多条等长路径     → multiple_paths（除非 IR 给了 joinHint）
 *   - 某步方向为「一→多」      → direction_violation
 */
export function assemble(plan: WidePlan, edges: GraphEdge[]): AssembleResult {
  const refTables = new Map<string, string>();
  for (const r of plan.refs) refTables.set(r.ref, r.table);

  const baseRef = plan.refs.find((r) => r.ref === plan.base)!;
  const baseTable = baseRef.table;

  // 已接入的表（小写），起点是 base
  const connected = new Set<string>([baseTable.toLowerCase()]);
  const steps: PathStep[] = [];
  const bridges = new Set<string>();

  // IR 里出现过的物理表（小写）：不在其中的中间表 = 桥接
  const inPlan = new Set(plan.refs.map((r) => r.table.toLowerCase()));

  /**
   * 需要接入的 ref：除 base 外的**每一个** ref（不按物理表去重）。
   *
   * 不能按表名去重：同一张物理表可以被多个 ref 引用（买家/卖家都是 user、
   * 员工与其上级都是 emp）。按表去重会让第二个 ref 被当成「已连通」直接丢掉，
   * 于是它的别名永远进不了 FROM，而 buildWideSql 仍在投影里引用它 ——
   * 生成一条引用了未定义别名的 SQL。
   */
  const pending = new Map<string, Ref>();
  for (const r of plan.refs) {
    if (r.ref === plan.base) continue;
    pending.set(r.ref, r);
  }

  /** 已经接入的 ref 名（按接入顺序） */
  const joinedRefs: Ref[] = [baseRef];
  /** 已经为哪些表补过自关联 JOIN（同一张表最多补一次） */
  const selfJoined = new Set<string>();

  /**
   * 增量寻路：从**已连通集合里的任一表**出发找目标，
   * 而不是每次都从 base 重走 —— 否则 items→orders 接入后，
   * 再接 product 会从 base(items) 反向穿过 orders，被误判成方向违法。
   */
  while (pending.size > 0) {
    let progressed = false;

    for (const [refKey, ref] of Array.from(pending)) {
      const taskTable = ref.table.toLowerCase();

      /**
       * 目标表已连通但没有走自关联：
       *   - 它已被某个 ref 接入 → 本 ref 就是该表的第二个引用，需要自关联 JOIN
       *   - 这张表在本 plan 里没有自关联边 → 无法再引用一次，按「接不上」处理
       */
      const alreadyConnected = connected.has(taskTable);
      const selfEdge = edges.find(
        (e) => e.leftTable.toLowerCase() === taskTable && e.rightTable.toLowerCase() === taskTable,
      );

      if (alreadyConnected && !selfJoined.has(taskTable)) {
        if (!selfEdge) {
          // 同表但无自关联边：不能凭空 JOIN 自己，留到下面走失败/未连通分支
        } else {
          // 补一条自关联：从已接入的同表实例出发
          const fromRef = joinedRefs.filter((j) => j.table.toLowerCase() === taskTable).pop();
          const step: PathStep = {
            edge: selfEdge,
            fromTable: ref.table,
            toTable: ref.table,
            manyToOne: true, // 自关联恒不放大（由 edgeDirection 的约定保证）
            fromRef: fromRef?.ref ?? baseRef.ref,
            toRef: ref.ref,
          };
          steps.push(step);
          selfJoined.add(taskTable);
          pending.delete(refKey);
          joinedRefs.push(ref);
          progressed = true;
          continue;
        }
      }

      if (alreadyConnected && selfJoined.has(taskTable)) {
        pending.delete(refKey);
        progressed = true;
        continue;
      }

      // 在所有已连通表里找通往目标的路径，取最短
      let best: PathStep[] | null = null;
      let bestLen = Infinity;
      let ambiguous: PathStep[][] = [];

      for (const from of connected) {
        const { paths } = findPaths(from, ref.table, edges);
        if (paths.length === 0) continue;
        const len = paths[0].length;
        if (len < bestLen) {
          bestLen = len;
          best = paths[0];
          ambiguous = paths;
        } else if (len === bestLen && best) {
          ambiguous = [...ambiguous, ...paths];
        }
      }

      if (!best) continue;

      // 多条不同等长路径 → 歧义（joinHint 可消歧）
      const distinct = new Set(ambiguous.map((p) => p.map((s) => `${s.fromTable}>${s.toTable}`).join("|")));
      if (distinct.size > 1 && !ref.joinHint) {
        return {
          ok: false,
          code: "multiple_paths",
          detail: `表 ${ref.table} 存在 ${distinct.size} 条等长关联路径，无法确定该用哪条`,
          suggestions: Array.from(distinct),
        };
      }

      // 方向校验：路径上每一步都必须是「多→一」（文档 §5）
      const bad = best.find((s) => !s.manyToOne);
      if (bad) {
        return {
          ok: false,
          code: "direction_violation",
          detail:
            `从 ${bad.fromTable} 走向 ${bad.toTable} 是「一对多」方向，会放大行数。` +
            `请改用多端表作为 base（当前 base=${baseTable}），或确认统计粒度。`,
        };
      }

      // 接入：中间表若不在 IR 里，即桥接
      for (const s of best) {
        const toKey = s.toTable.toLowerCase();
        if (!connected.has(toKey)) {
          steps.push(s);
          connected.add(toKey);
          if (!inPlan.has(toKey)) bridges.add(s.toTable);
        }
      }
      pending.delete(refKey);
      joinedRefs.push(ref);
      progressed = true;
    }

    if (!progressed) break;
  }

  /**
   * 接不上的 ref：**不再报错**。
   *
   * 按设计文档 §6.2，与 base 不连通不是失败 —— 它们是独立的一组数据，
   * 由上层拆成单独的结果集（多张表并列返回）。
   */
  const unreachable = Array.from(pending.values());

  return { ok: true, plan: { steps, bridges: Array.from(bridges), refTables, unreachable } };
}

/**
 * 扇出检测（文档 §6）：路径上出现 ≥2 个「多端」事实表 → 行数会互相放大。
 *
 * 为什么拒绝而不是自动预聚合：分别预聚合再 join 会替用户选定分组粒度（违反 R2），
 * 直接 join 交给计算层则会静默产出错数字。
 */
export function detectFanout(plan: WidePlan, steps: PathStep[]): { fanout: boolean; manyTables: string[] } {
  /**
   * 只有**真正会放大的结构**才算扇出：从一个「一端」分成多条「多端」分支。
   *
   * 判定：路径上出现 ≥2 张表，它们各自以「多→一」的方式接入**同一张一端表**，
   * 才是经典扇出（维表下有两条事实链）。
   *
   * 注意：链式多端（items → orders → product）不是扇出 —— 每一步都朝一端走，
   * 行数始终不超过 base 的明细数。
   */
  // 每条边：谁接入了谁（to 是通过「多→一」接进来的）
  const intoOne = new Map<string, Set<string>>(); // 一端表(小写) → 以多端身份接入它的表集合
  for (const s of steps) {
    if (s.edge.cardinality === "one_to_one") continue;
    if (!s.manyToOne) continue;
    const fromK = s.fromTable.toLowerCase();
    const toK = s.toTable.toLowerCase();
    if (!intoOne.has(toK)) intoOne.set(toK, new Set());
    intoOne.get(toK)!.add(fromK);
  }

  for (const [one, sources] of intoOne) {
    if (sources.size >= 2) {
      return { fanout: true, manyTables: Array.from(sources).concat(one) };
    }
  }
  return { fanout: false, manyTables: [] };
}
