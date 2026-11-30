/**
 * T4 · get_metric_definition
 *
 * 意图：获取指标的完整口径定义 —— Agent 写出的 SQL 需要与指标口径一致。
 *
 * 保留为独立工具而不合并进 get_table_detail 的理由（设计文档 §3 T4）：
 *   - 一张表上可能有 N 个指标，全塞进表详情会 token 爆炸
 *   - Agent 有时只需要看指标不需要全表结构
 *   - 指标可以跨表（ratio 类）
 */
import { z } from "zod";
import { db } from "@/server/db";
import { glossary, metrics, objects, semanticTables } from "@/server/db/schema";
import { inArray } from "drizzle-orm";
import { parseJson } from "@/lib/utils";
import { tableAllowed } from "@/server/policy/access";
import { ToolError, type ToolContext } from "./context";

export const getMetricDefinitionInput = z.object({
  metricId: z.string().min(1).describe("指标 ID 或 code 或名称（来自 search_assets 的 metrics 列表）"),
});

export type GetMetricDefinitionInput = z.infer<typeof getMetricDefinitionInput>;

export type GetMetricDefinitionOutput = {
  id: string;
  code: string;
  name: string;
  description: string;
  synonyms: string[];
  agg: "sum" | "count" | "count_distinct" | "avg" | "max" | "min" | "ratio" | "raw";
  /** ratio 类指标的表达式，如 sum(amount)/count(distinct user_id) */
  expression: string;
  /** 指标绑定的度量列 */
  metricColumn: string;
  /** 指标额外过滤（SQL WHERE 片段，直接拼进 WHERE） */
  extraFilter: string;
  format: "number" | "currency" | "percent" | "integer";
  unit: string;
  /** 绑定的物理表信息 */
  boundTable: {
    objectId: string;
    datasourceId: string;
    name: string;
    schemaName: string;
    displayName: string;
  } | null;
  /** 相关的业务术语（同表或同列绑定的术语条目） */
  relatedGlossary: { term: string; definition: string }[];
  status: "draft" | "certified" | "deprecated";
  /**
   * 给 Agent 的聚合提示：把 agg 翻成可直接抄的 SQL 骨架。
   * 为空表示该指标需要看 expression（ratio / raw）。
   */
  aggregationHint: string;
};

export async function getMetricDefinition(input: GetMetricDefinitionInput, ctx: ToolContext): Promise<GetMetricDefinitionOutput> {
  const all = await db.select().from(metrics);
  const want = input.metricId.trim().toLowerCase();
  const metric =
    all.find((m) => m.id === input.metricId) ??
    all.find((m) => m.code.toLowerCase() === want) ??
    all.find((m) => m.name.toLowerCase() === want);

  if (!metric) {
    throw new ToolError(
      `找不到指标 ${input.metricId}`,
      "not_found",
      ["先用 search_assets 检索业务概念，结果里的 metrics[].id 即为本工具入参"],
    );
  }

  // 绑定表 + 权限校验：无权访问的指标不返回（否则会泄露表名与口径）
  let boundTable: GetMetricDefinitionOutput["boundTable"] = null;
  let boundObject: typeof objects.$inferSelect | undefined;
  if (metric.semanticTableId) {
    const [st] = await db.select().from(semanticTables).where(inArray(semanticTables.id, [metric.semanticTableId]));
    if (st) {
      const [obj] = await db.select().from(objects).where(inArray(objects.id, [st.objectId]));
      if (obj) {
        const plan = await ctx.accessPlan(obj.datasourceId);
        if (tableAllowed(plan, `${obj.schemaName}.${obj.name}`, obj.name)) {
          boundObject = obj;
          boundTable = {
            objectId: obj.id,
            datasourceId: obj.datasourceId,
            name: obj.name,
            schemaName: obj.schemaName,
            displayName: obj.displayName || obj.name,
          };
        }
      }
    }
  }
  if (!boundTable) {
    throw new ToolError(`指标 ${metric.name} 绑定的表不在你的访问范围内`, "forbidden", [
      "用 list_datasources 确认可访问的数据源；或用 search_assets 换一个指标",
    ]);
  }

  // 相关术语：绑定到同一张表或同一列的术语
  const glossaryRows = (await db.select().from(glossary)).filter((g) => g.status !== "deprecated");
  const relatedGlossary = glossaryRows
    .filter((g) => {
      const bindings = parseJson<{ datasourceId: string; object: string; column: string }[]>(g.bindings, []);
      return bindings.some(
        (b) =>
          b.object === boundObject!.name &&
          (!b.datasourceId || b.datasourceId === boundObject!.datasourceId) &&
          // 同列优先；表级绑定（column 为空）也算相关
          (!b.column || b.column === metric.metricColumn),
      );
    })
    .slice(0, 8)
    .map((g) => ({ term: g.term, definition: g.definition }));

  return {
    id: metric.id,
    code: metric.code,
    name: metric.name,
    description: metric.description,
    synonyms: parseJson<string[]>(metric.synonyms, []),
    agg: (metric.agg as GetMetricDefinitionOutput["agg"]) ?? "sum",
    expression: metric.expression,
    metricColumn: metric.metricColumn,
    extraFilter: metric.extraFilter,
    format: (metric.format as GetMetricDefinitionOutput["format"]) ?? "number",
    unit: metric.unit,
    boundTable,
    relatedGlossary,
    status: (metric.status as GetMetricDefinitionOutput["status"]) ?? "draft",
    aggregationHint: aggregationHint(metric.agg, metric.metricColumn),
  };
}

/** 把聚合口径翻成可直接抄的 SQL 骨架 */
function aggregationHint(agg: string, column: string): string {
  const col = column || "<度量列>";
  switch (agg) {
    case "sum":
      return `SUM(${col})`;
    case "count":
      return `COUNT(${col})`;
    case "count_distinct":
      return `COUNT(DISTINCT ${col})`;
    case "avg":
      return `AVG(${col})`;
    case "max":
      return `MAX(${col})`;
    case "min":
      return `MIN(${col})`;
    case "ratio":
    case "raw":
    default:
      // 这类指标必须照 expression 写，不能简单套聚合函数
      return "";
  }
}

export const getMetricDefinitionTool = {
  name: "get_metric_definition",
  description:
    "获取指标的完整口径：聚合方式、表达式（ratio 类指标必须照抄 expression）、绑定列、额外过滤条件、格式化与单位。问题里出现治理过的指标名时，SQL 必须与这里给出的口径一致，不要自己发明算法。",
  input: getMetricDefinitionInput,
  handler: getMetricDefinition,
};
