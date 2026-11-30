/**
 * T5 · get_table_relations
 *
 * 意图：事实查询 —— 某张表能关联到哪些表？（1~maxHops 跳邻居）
 *
 * 与 check_join_path（T6）的分工：**浏览 vs 决策**。
 *   - T5：Agent 先看邻居、决定要哪些表（不做路径规划、不做 fanout 判定）
 *   - T6：Agent 再验证完整路径、拿排好序的 JOIN 步骤
 * 合并成一个工具会让 Agent 在两种模态间切换，增加 prompt 复杂度与误调率（设计文档 §2）。
 *
 * 安全：只返回两端表都在用户权限范围内的边；只用 enabled=1 的关联。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { objects, semanticRelations } from "@/server/db/schema";
import { and, eq, inArray, or } from "drizzle-orm";
import { tableAllowed } from "@/server/policy/access";
import { parseCols } from "@/server/govern/relation-cols";
import { onCondition, parseConditions, type RelationCondition } from "@/server/govern/relation-conditions";
import type { Dialect } from "@/server/connectors";
import { parseJson } from "@/lib/utils";
import { ToolError, type ToolContext } from "./context";

export const getTableRelationsInput = z.object({
  datasourceId: z.string().describe("数据源 ID"),
  tableId: z.string().describe("中心表的 objectId 或物理表名"),
  maxHops: z.number().int().min(1).max(3).optional().describe("跳数上限，默认 2，最大 3"),
});

export type GetTableRelationsInput = z.infer<typeof getTableRelationsInput>;

type TableRef = { objectId: string; name: string; displayName: string };

export type GetTableRelationsOutput = {
  center: TableRef;
  edges: {
    relationId: string;
    /** 多端（左表） */
    leftTable: TableRef;
    leftColumns: string[];
    /** 一端（右表） */
    rightTable: TableRef;
    rightColumns: string[];
    cardinality: "many_to_one" | "one_to_one" | "one_to_many" | "many_to_many";
    joinType: "left" | "inner";
    role: "join" | "lookup";
    /** lookup 时自动带出的展示列 */
    displayColumns: string[];
    /** 附加条件的可读描述 */
    conditionsDesc: string;
    /** 渲染好的 ON 子句片段（用 left/right 各自的别名占位为 l / r） */
    onSql: string;
    /** 该边距中心表的跳数 */
    hops: number;
    /** 从中心表出发要走的另一侧：center → other */
    other: TableRef;
    description: string;
  }[];
  /** 因为权限被屏蔽的邻居数量（只给数量，不泄露表名） */
  hiddenNeighbors: number;
};

export async function getTableRelations(input: GetTableRelationsInput, ctx: ToolContext): Promise<GetTableRelationsOutput> {
  const maxHops = input.maxHops ?? 2;
  const plan = await ctx.accessPlan(input.datasourceId);
  const { driver } = await ctx.driver(input.datasourceId);
  const dialect = driver.dialect;

  const objs = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, input.datasourceId), eq(objects.missing, 0)));
  const byId = new Map(objs.map((o) => [o.id, o]));
  const want = input.tableId.trim().toLowerCase();
  const center =
    byId.get(input.tableId) ??
    objs.find((o) => o.name.toLowerCase() === want) ??
    objs.find((o) => `${o.schemaName}.${o.name}`.toLowerCase() === want);
  if (!center) throw new ToolError(`数据源内找不到表 ${input.tableId}`, "not_found", ["先用 search_assets 检索表名"]);
  if (!tableAllowed(plan, `${center.schemaName}.${center.name}`, center.name)) {
    throw new ToolError(`没有访问表 ${center.name} 的权限`, "forbidden");
  }

  const rels = (
    await db
      .select()
      .from(semanticRelations)
      .where(
        and(
          eq(semanticRelations.datasourceId, input.datasourceId),
          eq(semanticRelations.enabled, 1),
        ),
      )
  ).filter((r) => byId.has(r.leftTableId) && byId.has(r.rightTableId));

  const allowed = (id: string) => {
    const o = byId.get(id);
    return o ? tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name) : false;
  };

  const refOf = (id: string): TableRef => {
    const o = byId.get(id)!;
    return { objectId: o.id, name: o.name, displayName: o.displayName || o.name };
  };

  /* ---------------------------------------------------------------- BFS */

  const edges: GetTableRelationsOutput["edges"] = [];
  const seen = new Set<string>();
  let hidden = 0;
  let frontier = new Set<string>([center.id]);
  const visited = new Set<string>([center.id]);

  for (let hop = 1; hop <= maxHops && frontier.size > 0; hop++) {
    const nextFrontier = new Set<string>();
    for (const rel of rels) {
      const a = rel.leftTableId;
      const b = rel.rightTableId;
      const touchesA = frontier.has(a) && !visited.has(b);
      const touchesB = frontier.has(b) && !visited.has(a);
      if (!touchesA && !touchesB) continue;

      const otherId = touchesA ? b : a;
      // 两端都必须在权限内：否则整条边不返回（连表名都不给）
      if (!allowed(a) || !allowed(b)) {
        hidden++;
        visited.add(otherId);
        continue;
      }

      if (seen.has(rel.id)) continue;
      seen.add(rel.id);
      const leftCols = parseCols(rel.leftColumn);
      const rightCols = parseCols(rel.rightColumn);
      const conditions = parseConditions(rel.conditions);
      const displayColumns = parseJson<string[]>(rel.displayColumns, []);
      const left = refOf(a);
      const right = refOf(b);

      edges.push({
        relationId: rel.id,
        leftTable: left,
        leftColumns: leftCols,
        rightTable: right,
        rightColumns: rightCols,
        cardinality: (rel.cardinality as GetTableRelationsOutput["edges"][number]["cardinality"]) ?? "many_to_one",
        joinType: rel.joinType === "inner" ? "inner" : "left",
        role: rel.role === "lookup" ? "lookup" : "join",
        displayColumns,
        conditionsDesc: describeConditions(conditions, left.name, right.name, dialect),
        // l / r 是占位别名：Agent 拼 SQL 时换成自己用的别名
        onSql: onCondition("l", leftCols, "r", rightCols, conditions, true),
        hops: hop,
        other: touchesA ? right : left,
        description: rel.description,
      });
      nextFrontier.add(otherId);
      visited.add(otherId);
    }
    frontier = nextFrontier;
  }

  return {
    center: refOf(center.id),
    // 近的边在前：Agent 优先考虑 1 跳，不够再走 2 跳
    edges: edges.sort((x, y) => x.hops - y.hops),
    hiddenNeighbors: hidden,
  };
}

/**
 * 附加条件的可读描述：`c."status" = 1`
 *
 * 只给人看（说明这条边带了什么约束），所以不区分方言；真正的 SQL 由调用方按 onSql 的列名
 * 与自己的方言重写引号。这里统一用双引号，避免与 MySQL 之外的分析场景混用反引号。
 */
function describeConditions(conds: RelationCondition[], leftName: string, rightName: string, _dialect: Dialect): string {
  if (conds.length === 0) return "";
  return conds
    .map((c) => {
      const table = c.side === "LEFT" ? leftName : rightName;
      const col = `"${c.column.replace(/"/g, '""')}"`;
      const vals = c.values.length ? ` ${c.values.join(", ")}` : "";
      return `${table}.${col} ${c.op}${vals}`;
    })
    .join(" AND ");
}

export const getTableRelationsTool = {
  name: "get_table_relations",
  description:
    "查询某张表的关联邻居（默认 2 跳）：每条边给出多端/一端、基数、JOIN 类型、ON 子句片段（别名占位为 l / r）、以及 lookup 关系能自动带出的展示列。" +
    "用于**浏览**能关联谁；决定好要用的表之后，必须再用 check_join_path 验证整条路径（本工具不做路径规划与 fanout 判定）。",
  input: getTableRelationsInput,
  handler: getTableRelations,
};
