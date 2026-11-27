/**
 * 拉宽引擎 · 统一入口
 *
 *   WidePlan (IR)  ──►  校验  ──►  寻路  ──►  方向/扇出判定  ──►  宽表 SQL
 *
 * 全部是确定性逻辑，**零模型参与、零数据库访问**（表结构由调用方以 TableWorld 传入）。
 * 同一份 IR + 同一份关联配置 → 永远同一条 SQL。
 *
 * 设计文档：docs/wide-plan-ir-design.md
 */
import {
  validatePlanShape,
  validatePlanAgainstWorld,
  type GraphEdge,
  type TableWorld,
  type WideFailCode,
  type WidePlan,
} from "./ir";
import { assemble, detectFanout, type PathStep } from "./graph";
import { planLookups, type LookupTrigger } from "./lookup";
import { buildWideSql, type WideColumn } from "./sql";
import type { Predicate, PredicateGroup } from "@/server/govern/predicate";

export type WideGrain = {
  /** 一行代表什么 */
  rows: string;
  /** 按哪些列聚合会重复计数 */
  fanoutRisk: string[];
};

export type WideSuccess = {
  ok: true;
  /**
   * 第一个结果集的 SQL（WITH w AS (...)）。
   *
   * 保留这个字段是为了兼容只认单表的调用方；多结果集请读 `parts`。
   */
  sql: string;
  /**
   * 全部结果集。长度 > 1 表示 IR 里有表互相不连通，已按连通性拆开。
   * `sql` / `columns` / `grain` / `path` 均为 `parts[0]` 的投影。
   */
  parts: WidePart[];
  columns: WideColumn[];
  /** 粒度元信息：给计算层看的事实，不是计算指令 */
  grain: WideGrain;
  /** 由引擎补进来的桥接表 */
  bridges: string[];
  /** 实际参与 JOIN 的物理表顺序（base 在前） */
  involved: string[];
  /**
   * 寻路决策明细（只用于解释性展示 / 排障）：
   * 每一步是怎么找到的、用了哪条边、ON 上加了什么条件。
   */
  path: WidePathStep[];
  /**
   * 维度退化的展开记录：哪些列触发了展开、接进了哪张表、带出了哪些列。
   * 轨迹里据此标注「这列是自动带出来的」，排查「这列哪来的」时用。
   */
  lookupTriggers: LookupTrigger[];
};


/** 一条 JOIN 步骤的可读描述 */
export type WidePathStep = {
  fromTable: string;
  toTable: string;
  /** 该步使用的关联关系（方向已按 from → to 归一） */
  fromColumns: string[];
  toColumns: string[];
  joinType: "left" | "inner";
  cardinality: GraphEdge["cardinality"];
  /** 这一步是否「多→一」（不放大行数） */
  manyToOne: boolean;
  /** 目标表是否是引擎补进来的桥接表（不在 IR 里） */
  bridge: boolean;
  /** 附加在 ON 上的治理条件 */
  conditions: { side: "LEFT" | "RIGHT"; column: string; op: string; values: string[] }[];
};

/**
 * 一个结果集：一组彼此连通的表共同产出的宽表。
 *
 * 多结果集出现的条件：IR 声明了多张表，但它们之间没有配置关联关系。
 * 按设计文档 §6.2，这种情况**不报错**，而是拆成多个结果集各自返回。
 */
export type WidePart = {
  /** 该结果集的主体表（IR 里的 ref 名） */
  base: string;
  sql: string;
  columns: WideColumn[];
  grain: WideGrain;
  bridges: string[];
  involved: string[];
  path: WidePathStep[];
};

export type WideFailure = {
  ok: false;
  code: WideFailCode;
  detail: string;
  suggestions?: unknown[];
};

export type WideOutcome = WideSuccess | WideFailure;

/**
 * 引擎主入口。
 *
 * @param rawPlan  模型产出的 IR（未经校验）
 * @param edges    数据源的全部启用关联关系（GraphEdge[]）
 * @param world    物理表 → 列 的快照，用于校验表和列存在性
 * @param dialect  方言
 * @param defaultFilters 表级默认筛选（物理表名 → 条件片段）。宽表即最终结果，
 *        所以在这里把条件下推到源表，`SELECT * FROM w` 才算「默认全部带上」。
 */
export function runWideEngine(args: {
  rawPlan: unknown;
  edges: GraphEdge[];
  world: TableWorld;
  dialect: Parameters<typeof buildWideSql>[1];
  defaultFilters?: Map<string, PredicateGroup | Predicate[]>;
}): WideOutcome {
  const { edges, world, dialect, defaultFilters } = args;

  // ---- 1. 结构校验
  const shape = validatePlanShape(args.rawPlan);
  if (!shape.ok) return shape;

  // ---- 2. 表/列存在性
  const against = validatePlanAgainstWorld(shape.plan, world);
  if (!against.ok) return against;
  const plan: WidePlan = against.plan;

  // ---- 2.5 维度退化：IR 用到了 lookup 连接列 → 自动把一端表接进来并带出展示列
  const { plan: expandedPlan, triggers: lookupTriggers, error: lookupError } = expandLookups(plan, edges, world);
  if (lookupError) {
    return { ok: false, code: "column_not_found", detail: lookupError };
  }
  const plan2 = expandedPlan;

  // ---- 3. 图上寻路（自动补桥接表）
  const assembled = assemble(plan2, edges);
  if (!assembled.ok) return assembled;
  const { steps, bridges } = assembled.plan;

  // ---- 4. 方向校验（assemble 内已逐步校验，这里再兜一道：base 本身必须能作为多端根）
  const bad = steps.find((s) => !s.manyToOne);
  if (bad) {
    return {
      ok: false,
      code: "direction_violation",
      detail: `从 ${bad.fromTable} 走向 ${bad.toTable} 会放大行数`,
    };
  }

  // ---- 5. 扇出检测：≥2 个多端事实表共享维度 → 拒绝
  const fan = detectFanout(plan2, steps);
  if (fan.fanout) {
    return {
      ok: false,
      code: "fanout",
      detail:
        `${fan.manyTables.join(" 与 ")} 都是多端事实表，通过共享维度关联后行数会互相放大。` +
        `请拆成多次提问，或由管理员配置预聚合关联。`,
      suggestions: fan.manyTables,
    };
  }

  // ---- 6. 生成 SQL（主结果集：base + 所有能连上的 ref）
  // 退化接进来的表：其列统一用「表名_列名」命名
  const lookupTables = new Set(lookupTriggers.map((t) => t.toTable.toLowerCase()));
  /**
   * 只把**已接入**的 ref 交给 buildWideSql。
   *
   * 它按 plan.refs 生成 SELECT 投影，而 `unreachable` 里的 ref 没有 JOIN 进来 ——
   * 若整份 plan2 都传下去，投影里会出现 `cp.xxx` 而 FROM 里没有 `cp`，
   * SQL 自相矛盾（ClickHouse 报 Missing columns），整条两阶段链路作废。
   * 这些 ref 由第 7 步拆成独立结果集，不能混进主结果集的投影。
   */
  const connectedTables = new Set<string>([...assembled.plan.refTables.values()]
    .map((t) => t.toLowerCase())
    .filter((t) => steps.some((s) => s.toTable.toLowerCase() === t)));
  connectedTables.add(plan2.refs.find((r) => r.ref === plan2.base)!.table.toLowerCase());
  const mainPlan: WidePlan = {
    base: plan2.base,
    refs: plan2.refs.filter((r) => connectedTables.has(r.table.toLowerCase())),
  };
  const built = buildWideSql({ plan: mainPlan, steps, bridges, schemas: world.schemas, lookupTables, defaultFilters }, dialect);
  const first: WidePart = {
    base: plan2.base,
    sql: built.sql,
    columns: built.columns,
    grain: describeGrain(mainPlan, steps, built.columns),
    bridges,
    involved: describeInvolved(mainPlan, steps),
    path: describePath(steps, new Set(bridges.map((b) => b.toLowerCase()))),
  };

  /**
   * ---- 7. 拆多表：接不上 base 的 ref 各自成组
   *
   * 设计文档 §6.2「不连通拆多结果集」。做法是把 `unreachable` 里的 ref
   * 当作独立 IR 再跑一次拉宽（它们之间可能彼此连通），递归直到没有剩余。
   *
   * 递归深度受 ref 数限制（每次至少消化一个），不会无限循环。
   */
  const parts: WidePart[] = [first];
  const remaining = assembled.plan.unreachable;
  if (remaining.length > 0) {
    // 用一个 ref 当新 base，其余留给下一次递归
    const nextBase = remaining[0];
    const restRefs = remaining.slice(1);
    /**
     * 新 base 必须是「多端」表。若原 base 不可达而剩下的是纯维度表，
     * buildWideSql 仍能产出（单表无需 JOIN），方向问题交给后续扇出/方向校验。
     */
    const subPlan: WidePlan = { base: nextBase.ref, refs: [nextBase, ...restRefs] };
    const sub = runWideEngine({ rawPlan: subPlan, edges, world, dialect, defaultFilters });
    if (sub.ok) {
      parts.push(...sub.parts);
    } else {
      // 子结果集自身不可执行（如列不存在）：整个计划仍然失败，避免静默丢表
      return sub;
    }
  }

  return {
    ok: true,
    // 兼容字段：投影第一个结果集
    sql: first.sql,
    columns: first.columns,
    grain: first.grain,
    bridges: first.bridges,
    involved: first.involved,
    path: first.path,
    parts,
    lookupTriggers,
  };
}

/**
 * 把 IR 按维度退化展开：为每个命中的 lookup 边追加一个 ref，
 * 并把展示列并入该 ref 的 columns（引擎随后正常 JOIN 它们）。
 */
function expandLookups(
  plan: WidePlan,
  edges: GraphEdge[],
  world: TableWorld,
): { plan: WidePlan; triggers: LookupTrigger[]; error?: string } {
  const lookups = edges
    .filter((e) => e.role === "lookup" && (e.displayColumns?.length ?? 0) > 0)
    .map((e) => ({
      fromTable: e.leftTable,
      fromColumns: e.leftColumns,
      toTable: e.rightTable,
      toColumns: e.rightColumns,
      displayColumns: e.displayColumns ?? [],
      conditions: e.conditions.map((c) => ({ column: c.column, op: c.op, values: c.values, side: c.side })),
    }));
  if (lookups.length === 0) return { plan, triggers: [] };

  const { triggers, error } = planLookups({
    refs: plan.refs.map((r) => ({ table: r.table, columns: r.columns })),
    lookups,
    world: world.columns,
  });
  if (error) return { plan, triggers: [], error };
  if (triggers.length === 0) return { plan, triggers: [] };

  /** 追加 ref：同一张目标表只加一次，展示列合并进去 */
  const refs = plan.refs.map((r) => ({ ...r, columns: [...r.columns] }));
  const byTable = new Map(refs.map((r) => [r.table.toLowerCase(), r]));
  for (const t of triggers) {
    const key = t.toTable.toLowerCase();
    let ref = byTable.get(key);
    if (!ref) {
      // ref 名用表名（小写），避免与 IR 里的 ref 重名
      let name = key;
      let n = 1;
      while (refs.some((r) => r.ref === name)) name = `${key}${++n}`;
      ref = { ref: name, table: t.toTable, columns: [] };
      refs.push(ref);
      byTable.set(key, ref);
    }
    for (const c of t.columns) {
      if (!ref.columns.includes(c.column)) ref.columns.push(c.column);
    }
  }
  return { plan: { base: plan.base, refs }, triggers };
}

/** 把寻路结果翻译成可读的 JOIN 步骤（方向已按 from → to 归一） */
function describePath(steps: PathStep[], bridges: Set<string>): WidePathStep[] {
  return steps.map((s) => {
    const leftIsFrom = s.edge.leftTable.toLowerCase() === s.fromTable.toLowerCase();
    const fromColumns = leftIsFrom ? s.edge.leftColumns : s.edge.rightColumns;
    const toColumns = leftIsFrom ? s.edge.rightColumns : s.edge.leftColumns;
    return {
      fromTable: s.fromTable,
      toTable: s.toTable,
      fromColumns,
      toColumns,
      joinType: s.edge.joinType,
      cardinality: s.edge.cardinality,
      manyToOne: s.manyToOne,
      bridge: bridges.has(s.toTable.toLowerCase()),
      conditions: s.edge.conditions.map((c) => ({
        side: c.side,
        column: c.column,
        op: c.op,
        values: c.values,
      })),
    };
  });
}

/** 一行宽表代表什么：取 base 表 */
function describeGrain(plan: WidePlan, steps: PathStep[], columns: WideColumn[]): WideGrain {
  const baseRef = plan.refs.find((r) => r.ref === plan.base)!;
  const baseCols = columns.filter((c) => c.ref === baseRef.ref).map((c) => c.alias);
  const oneSide = steps
    .filter((s) => !s.manyToOne)
    .flatMap((s) => columns.filter((c) => c.table.toLowerCase() === s.toTable.toLowerCase()).map((c) => c.alias));

  return {
    rows: `一行 = 一条 ${baseRef.table} 记录（列：${baseCols.slice(0, 6).join("、") || "—"}）`,
    // 单一路径的「多→一」不会放大；只有链式多端才需要提醒
    fanoutRisk: oneSide.length ? [`${oneSide.join("、")} 侧数据在按 base 聚合时会重复计数`] : [],
  };
}

/** base 在前，其余按接入顺序 */
function describeInvolved(plan: WidePlan, steps: PathStep[]): string[] {
  const baseRef = plan.refs.find((r) => r.ref === plan.base)!;
  const seen = new Set<string>([baseRef.table.toLowerCase()]);
  const out = [baseRef.table];
  for (const s of steps) {
    const k = s.toTable.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(s.toTable);
    }
  }
  return out;
}

export { WIDE_ALIAS } from "./sql";
export { renderWhereSafe } from "./ir";
export type { WidePlan, Ref, RefCondition, GraphEdge, WideFailCode, TableWorld } from "./ir";
export type { WideColumn } from "./sql";
