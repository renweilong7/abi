/**
 * T1 · list_datasources
 *
 * 意图：Agent 感知环境 —— 当前用户被授权访问哪些数据源。
 *
 * 安全：只返回 grant（直接角色继承）放行的数据源，且**不返回任何连接配置**。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { datasources, objects, semanticTables } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { tableAllowed } from "@/server/policy/access";
import type { Dialect, SourceType } from "@/server/connectors";
import type { ToolContext } from "./context";

export const listDatasourcesInput = z.object({
  type: z
    .enum(["clickhouse", "mysql", "postgresql", "sqlite"])
    .optional()
    .describe("只看某种类型的数据源；省略则返回全部"),
});

export type ListDatasourcesInput = z.infer<typeof listDatasourcesInput>;

export type ListDatasourcesOutput = {
  datasources: {
    id: string;
    name: string;
    type: SourceType;
    dialect: Dialect;
    description: string;
    status: "ok" | "error" | "unknown";
    /** 该用户在此数据源上可访问的表数量 */
    accessibleTableCount: number;
    /** 可访问的表里有多少已纳入问数（enabled 的语义表） */
    semanticTableCount: number;
  }[];
};

export async function listDatasources(
  input: ListDatasourcesInput,
  ctx: ToolContext,
): Promise<ListDatasourcesOutput> {
  const rows = await db.select().from(datasources);
  const wanted = input.type
    ? rows.filter((d) => d.type === input.type)
    : rows;

  const out: ListDatasourcesOutput["datasources"] = [];
  for (const ds of wanted) {
    // 一次算好访问计划：后面的表计数与其它工具共享同一口径
    const plan = await ctx.accessPlan(ds.id);
    const objs = await db
      .select({ id: objects.id, schema: objects.schemaName, name: objects.name })
      .from(objects)
      .where(and(eq(objects.datasourceId, ds.id), eq(objects.missing, 0)));
    const visible = objs.filter((o) => tableAllowed(plan, `${o.schema}.${o.name}`, o.name));

    /**
     * 没有显式 grant 且不是管理员时，visible 为空 —— 此时整个数据源对这个人不可见，
     * 不列出来（否则 Agent 会去猜「为什么没表」，白白浪费一轮）。
     * 管理员（unrestricted）即使还没有可见表也保留，便于感知「数据源存在但尚未扫描」。
     */
    if (visible.length === 0 && !plan.unrestricted) continue;

    const semanticCount = visible.length
      ? (
          await db
            .select({ id: semanticTables.id })
            .from(semanticTables)
            .where(
              and(
                eq(semanticTables.datasourceId, ds.id),
                eq(semanticTables.enabled, 1),
                inArray(semanticTables.objectId, visible.map((o) => o.id)),
              ),
            )
        ).length
      : 0;

    out.push({
      id: ds.id,
      name: ds.name,
      type: ds.type as SourceType,
      dialect: dialectOf(ds.type),
      description: ds.description,
      status: (ds.status as "ok" | "error" | "unknown") ?? "unknown",
      accessibleTableCount: visible.length,
      semanticTableCount: semanticCount,
    });
  }

  // 状态正常、表多的排在前面：Agent 通常优先问主数据源
  return {
    datasources: out.sort((a, b) => Number(b.status === "ok") - Number(a.status === "ok") || b.accessibleTableCount - a.accessibleTableCount),
  };
}

function dialectOf(type: string): Dialect {
  if (type === "clickhouse") return "clickhouse";
  if (type === "mysql") return "mysql";
  if (type === "postgresql") return "postgres";
  return "sqlite";
}

export const listDatasourcesTool = {
  name: "list_datasources",
  description:
    "列出当前用户被授权访问的数据源（含类型、方言、可访问表数量），用于确认能查哪些库、用哪个 datasourceId。" +
    "当你不确定该用哪个 datasourceId，或需要先看整体有哪些库时调用它；已经明确知道目标数据源时不必先调用。" +
    "不会返回连接配置或任何凭证。",
  input: listDatasourcesInput,
  handler: listDatasources,
};
