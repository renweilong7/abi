/**
 * T6 · check_join_path
 *
 * 意图：验证性工具 —— 给定一组表，计算确定性 JOIN 路径并检测 fanout 风险。
 *
 * 复用 wide-plan 引擎：`assemble()`（最短路径路由 / 桥接表发现 / 方向校验）、
 * `detectFanout()`（扇出检测）、`edgeDirection()`。
 * 包装成独立函数，**不依赖 WidePlan IR**：直接接受表名列表，输出排好序的 JOIN 步骤。
 *
 * 安全：所有涉及的表必须在用户权限内；不执行任何 SQL，纯图算法。
 */

/**
 * ⚠️ **已取消注册（软删除，2026-12-02）**
 *
 * 本工具不再进入 `ALL_TOOLS`，模型看不到、也调不到它。文件**保留**以便随时恢复
 * （在 `registry.ts` 里取消注释即可），因为它的实现本身没有问题，只是**当前架构不再需要它**：
 *
 * 工具当前的定位是「执行网关 + 资产检索」，而**语义护栏已经下移到 `execute_sql`**：
 *   - JOIN 治理（`govern/join-check.ts`）：每条 SQL 都校验，不再依赖模型主动来问；
 *   - 值探测：模型可以直接用 `execute_sql` 跑一次 `SELECT DISTINCT col ... LIMIT n`，
 *     权限、默认筛选、脱敏都由同一条管线统一生效，不必维护第二套 SQL 生成路径。
 *
 * 保留文件的原因：这两套逻辑的**纯函数部分**（路径装配、扇出判定、取值探测的权限判定）
 * 仍有单测覆盖，且是将来「JOIN 规划器 / 值字典」的现成素材。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { columns as cols, objects, semanticRelations } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { tableAllowed } from "@/server/policy/access";
import { parseCols } from "@/server/govern/relation-cols";
import { onCondition, parseConditions } from "@/server/govern/relation-conditions";
import { assemble, detectFanout, type PathStep } from "@/server/graph/graph";
import { planLookups, type LookupEdge } from "@/server/graph/lookup";
import type { GraphEdge, WideFailCode, WidePlan } from "@/server/graph/ir";
import { parseJson } from "@/lib/utils";
import { ToolError, type ToolContext } from "./context";

export const checkJoinPathInput = z.object({
  datasourceId: z.string().describe("数据源 ID"),
  baseTable: z.string().describe("基底表（事实表，多端），物理表名或 objectId"),
  targetTables: z.array(z.string()).min(1).describe("要接入的其他表（物理表名或 objectId）"),
  joinHints: z
    .array(
      z.object({
        fromTable: z.string(),
        toTable: z.string(),
        fromColumns: z.array(z.string()).min(1),
        toColumns: z.array(z.string()).min(1),
      }),
    )
    .optional()
    .describe("消歧提示：同一对表之间有多条边时指定用哪一条"),
});

export type CheckJoinPathInput = z.infer<typeof checkJoinPathInput>;

export type CheckJoinPathOutput = {
  feasible: boolean;
  error?: {
    code: WideFailCode | "not_found";
    detail: string;
    suggestions: string[];
  };
  joinSteps?: {
    step: number;
    fromTable: string;
    fromAlias: string;
    toTable: string;
    toAlias: string;
    joinType: "LEFT JOIN" | "INNER JOIN";
    onClause: string;
    cardinality: string;
    /** lookup 自动展开的列（宽表列名 → 来源列） */
    autoExpandedColumns?: string[];
  }[];
  /** fanout 等非阻断警告：**必须让 Agent 注意**，否则聚合结果会翻倍 */
  warnings: string[];
  /** 引擎自动补进来的桥接表（Agent 没列出、但路径必须经过） */
  bridgeTables: string[];
};

/** 失败码 → 给 Agent 的处置建议（设计文档 §3 T6 失败码映射表） */
const SUGGESTIONS: Record<string, string[]> = {
  multiple_paths: ["提供 joinHints 指定 fromTable / toTable / fromColumns / toColumns 消歧"],
  direction_violation: ["换一个「多端」事实表作为 baseTable，或确认统计粒度确实是「一对多」"],
  fanout: ["拆成两次查询分别聚合，再在结果层合并", "或改用只含一个事实表的统计口径"],
  unreachable_table: ["用 get_table_relations(tables=[...]) 看 pairs[].hint 确认关联配置", "若确实无关，拆成独立查询"],
  not_found: ["先用 search_assets 检索表名，拿到准确的物理表名"],
};

export async function checkJoinPath(input: CheckJoinPathInput, ctx: ToolContext): Promise<CheckJoinPathOutput> {
  const plan = await ctx.accessPlan(input.datasourceId);

  const objs = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, input.datasourceId), eq(objects.missing, 0)));
  const byId = new Map(objs.map((o) => [o.id, o]));
  const resolve = (name: string): string | undefined => {
    const want = name.trim().toLowerCase();
    return (
      byId.get(name) ??
      objs.find((o) => o.name.toLowerCase() === want) ??
      objs.find((o) => `${o.schemaName}.${o.name}`.toLowerCase() === want)
    )?.name;
  };

  const base = resolve(input.baseTable);
  if (!base) return fail("not_found", `数据源内找不到基底表 ${input.baseTable}`);
  const resolved = input.targetTables.map(resolve);
  const missing = input.targetTables.filter((_, i) => !resolved[i]);
  if (missing.length > 0) return fail("not_found", `数据源内找不到表：${missing.join("、")}`);
  const targets = resolved as string[];

  // 权限：所有涉及的表都必须可访问（不透露「哪张没权限」之外的信息）
  const names = [base, ...targets] as string[];
  const denied = names.filter((n) => {
    const o = objs.find((x) => x.name === n)!;
    return !tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name);
  });
  if (denied.length > 0) throw new ToolError(`以下表不在你的访问范围内：${denied.join("、")}`, "forbidden");

  /* ---------------------------------------------------------------- 组装关联图 */

  const relRows = await db
    .select()
    .from(semanticRelations)
    .where(and(eq(semanticRelations.datasourceId, input.datasourceId), eq(semanticRelations.enabled, 1)));

  const graphEdges: GraphEdge[] = [];
  for (const r of relRows) {
    const l = byId.get(r.leftTableId);
    const rt = byId.get(r.rightTableId);
    if (!l || !rt) continue;
    graphEdges.push({
      id: r.id,
      leftTable: l.name,
      leftColumns: parseCols(r.leftColumn),
      rightTable: rt.name,
      rightColumns: parseCols(r.rightColumn),
      conditions: parseConditions(r.conditions),
      joinType: r.joinType === "inner" ? "inner" : "left",
      cardinality: (r.cardinality as GraphEdge["cardinality"]) ?? "many_to_one",
      role: r.role === "lookup" ? "lookup" : "join",
      displayColumns: parseJson<string[]>(r.displayColumns, []),
    });
  }

  /* ---------------------------------------------------------------- 构造 IR 并寻路 */

  /** ref 名直接用物理表名；重名表（同一物理表出现两次）在下面补后缀 */
  const usedRefs = new Map<string, number>();
  const refFor = (table: string): string => {
    const n = (usedRefs.get(table) ?? 0) + 1;
    usedRefs.set(table, n);
    return n === 1 ? table : `${table}_${n}`;
  };

  const baseRef = refFor(base);
  const refs = [base, ...targets].map((table, i) => ({
    ref: i === 0 ? baseRef : refFor(table),
    table,
    // 列清单这里不参与寻路（寻路只看表），lookup 展开用下面单独建的 world 校验
    columns: [],
    joinHint: hintFor(input, table, base),
  }));

  const widePlan: WidePlan = { base: baseRef, refs };

  const assembled = assemble(widePlan, graphEdges);
  if (!assembled.ok) {
    return {
      feasible: false,
      error: { code: assembled.code, detail: assembled.detail, suggestions: SUGGESTIONS[assembled.code] ?? [] },
      warnings: [],
      bridgeTables: [],
    };
  }

  const { steps, bridges, unreachable } = assembled.plan;

  /* ---------------------------------------------------------------- 失败码：接不上的表 */

  if (unreachable.length > 0) {
    const names = unreachable.map((r) => r.table).join("、");
    return {
      feasible: false,
      error: {
        code: "unreachable_table",
        detail: `${names} 与 ${base} 之间没有可用的关联路径（可能未配置关联，或方向为「一→多」）`,
        suggestions: SUGGESTIONS.unreachable_table,
      },
      warnings: [],
      bridgeTables: bridges,
    };
  }

  /* ---------------------------------------------------------------- fanout */

  const fanout = detectFanout(widePlan, steps);
  const warnings: string[] = [];
  if (fanout.fanout) {
    warnings.push(
      `扇出风险：${fanout.manyTables.join("、")} 各自以「多→一」方式接入同一张一端表，` +
        `直接 JOIN 会互相放大行数，聚合结果可能翻倍。建议拆成两次查询。`,
    );
  }

  /* ---------------------------------------------------------------- lookup 自动展开 */

  const lookups: LookupEdge[] = graphEdges
    .filter((e) => e.role === "lookup" && e.displayColumns && e.displayColumns.length > 0)
    .map((e) => ({
      fromTable: e.leftTable,
      fromColumns: e.leftColumns,
      toTable: e.rightTable,
      toColumns: e.rightColumns,
      displayColumns: e.displayColumns ?? [],
      conditions: e.conditions.map((c) => ({ column: c.column, op: c.op, values: c.values, side: c.side })),
    }));
  /** 表名(小写) → 启用列：planLookups 用它校验 displayColumns 真实存在 */
  const world = new Map<string, Set<string>>();
  if (objs.length > 0) {
    const colRows = await db
      .select({ objectId: cols.objectId, name: cols.name })
      .from(cols)
      .where(and(eq(cols.enabled, 1), inArray(cols.objectId, objs.map((o) => o.id))));
    const byObj = new Map<string, Set<string>>();
    for (const c of colRows) {
      const set = byObj.get(c.objectId) ?? new Set<string>();
      set.add(c.name);
      byObj.set(c.objectId, set);
    }
    for (const o of objs) world.set(o.name.toLowerCase(), byObj.get(o.id) ?? new Set<string>());
  }

  const lookupPlan = planLookups({
    refs: refs.map((r) => ({ table: r.table, columns: r.columns })),
    lookups,
    world,
  });
  if (lookupPlan.error) warnings.push(`lookup 展开被跳过：${lookupPlan.error}`);

  /* ---------------------------------------------------------------- 输出 JOIN 步骤 */

  const aliases = new Map<string, string>();
  let seq = 0;
  const aliasFor = (table: string): string => {
    const hit = aliases.get(table.toLowerCase());
    if (hit) return hit;
    const alias = `t${++seq}`;
    aliases.set(table.toLowerCase(), alias);
    return alias;
  };

  const joinSteps = steps.map((s, i) => {
    const fromAlias = aliasFor(s.fromTable);
    const toAlias = aliasFor(s.toTable);
    const edge = s.edge;
    return {
      step: i + 1,
      fromTable: s.fromTable,
      fromAlias,
      toTable: s.toTable,
      toAlias,
      joinType: (edge.joinType === "inner" ? "INNER JOIN" : "LEFT JOIN") as "LEFT JOIN" | "INNER JOIN",
      onClause: onCondition(fromAlias, edge.leftColumns, toAlias, edge.rightColumns, edge.conditions, true),
      cardinality: edge.cardinality,
      autoExpandedColumns: lookupPlan.triggers
        .filter((t) => t.fromTable.toLowerCase() === s.fromTable.toLowerCase() && t.toTable.toLowerCase() === s.toTable.toLowerCase())
        .flatMap((t) => t.columns.map((c) => `${c.alias} ← ${c.table}.${c.column}`)),
    };
  });

  /**
   * 方向自检：若某步为「一→多」，即便引擎没报错也要提示 ——
   * 这类情况通常意味着 baseTable 选错了（拿维表当事实表）。
   */
  for (const s of steps) {
    if (!s.manyToOne) {
      warnings.push(
        `${s.fromTable} → ${s.toTable} 是「一对多」方向，会放大行数；确认 ${base} 真的是多端事实表。`,
      );
    }
  }

  return { feasible: true, joinSteps, warnings: dedupe(warnings), bridgeTables: bridges };
}

/* ------------------------------------------------------------------ 辅助 */

function fail(code: "not_found", detail: string): CheckJoinPathOutput {
  return { feasible: false, error: { code, detail, suggestions: SUGGESTIONS.not_found }, warnings: [], bridgeTables: [] };
}

function dedupe(list: string[]): string[] {
  return [...new Set(list)];
}

/** 把 joinHints 转成引擎需要的 joinHint（toRef 用目标表名） */
function hintFor(
  input: CheckJoinPathInput,
  table: string,
  base: string,
): { toRef: string; myColumns: string[]; theirColumns: string[] } | undefined {
  const hint = input.joinHints?.find((h) => h.toTable.toLowerCase() === table.toLowerCase() && h.fromTable.toLowerCase() === base.toLowerCase());
  if (!hint) return undefined;
  return { toRef: base, myColumns: hint.fromColumns, theirColumns: hint.toColumns };
}

export const checkJoinPathTool = {
  name: "check_join_path",
  description:
    "验证一组表能否按治理配置的关联关系 JOIN 起来，并返回**排好序的 JOIN 步骤**（含 ON 子句、基数、lookup 自动展开列）与 fanout 警告。" +
    "把 unreachable 或 direction_violation 的表硬塞进 SQL 会得到错误结果，遇到这类结论请先调整表组合。" +
    "若有多条等长路径会返回 multiple_paths，此时用 joinHints 消歧。",
  input: checkJoinPathInput,
  handler: checkJoinPath,
};
