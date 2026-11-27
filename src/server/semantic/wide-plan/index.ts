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
import { buildWideSql, type WideColumn } from "./sql";

export type WideGrain = {
  /** 一行代表什么 */
  rows: string;
  /** 按哪些列聚合会重复计数 */
  fanoutRisk: string[];
};

export type WideSuccess = {
  ok: true;
  /** WITH w AS (...) */
  sql: string;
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
 */
export function runWideEngine(args: {
  rawPlan: unknown;
  edges: GraphEdge[];
  world: TableWorld;
  dialect: Parameters<typeof buildWideSql>[1];
}): WideOutcome {
  const { edges, world, dialect } = args;

  // ---- 1. 结构校验
  const shape = validatePlanShape(args.rawPlan);
  if (!shape.ok) return shape;

  // ---- 2. 表/列存在性
  const against = validatePlanAgainstWorld(shape.plan, world);
  if (!against.ok) return against;
  const plan: WidePlan = against.plan;

  // ---- 3. 图上寻路（自动补桥接表）
  const assembled = assemble(plan, edges);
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
  const fan = detectFanout(plan, steps);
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

  // ---- 6. 生成 SQL
  const built = buildWideSql({ plan, steps, bridges, schemas: world.schemas }, dialect);

  return {
    ok: true,
    sql: built.sql,
    columns: built.columns,
    grain: describeGrain(plan, steps, built.columns),
    bridges,
    involved: describeInvolved(plan, steps),
    path: describePath(steps, new Set(bridges.map((b) => b.toLowerCase()))),
  };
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
