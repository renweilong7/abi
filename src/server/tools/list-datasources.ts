/**
 * T1 · list_datasources
 *
 * 意图：Agent 感知环境 —— 当前用户被授权访问哪些数据源。
 *
 * 安全：只返回 grant（直接角色继承）放行的数据源，且**不返回任何连接配置**。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { loadRecallEnabledIds } from "./access-scope";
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
    /** 该用户在此数据源上**有数据授权**的表数量（不等于能用：还要看是否纳入问数） */
    accessibleTableCount: number;
    /** 可访问的表里有多少已纳入问数（`semantic_tables.enabled = 1`） */
    semanticTableCount: number;
    /**
     * **真正能用来回答问题**的表数量 = 有授权 ∩ 已纳入问数。
     *
     * 所有检索与执行工具都用这个集合（见 `access-scope.ts` 的「纳入问数」开关），
     * 所以它是 Agent 判断「这个数据源能不能问」时唯一该看的数字。
     */
    askableTableCount: number;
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
    /**
     * 没有可问的表就不列出来（除非是管理员，且这个库确实一张表都还没有）。
     *
     * 这里用 `askable` 而不是 `visible`：一张表即使有授权，只要没纳入问数，
     * 检索和执行都会拒绝它——列出来只会让 Agent 去猜「为什么问了没结果」。
     */
    if (visible.length === 0 && !plan.unrestricted) continue;

    const recallIds = await loadRecallEnabledIds([ds.id]);
    const askable = visible.filter((o) => recallIds.has(o.id));
    const semanticCount = askable.length;

    out.push({
      id: ds.id,
      name: ds.name,
      type: ds.type as SourceType,
      dialect: dialectOf(ds.type),
      description: ds.description,
      status: (ds.status as "ok" | "error" | "unknown") ?? "unknown",
      accessibleTableCount: visible.length,
      semanticTableCount: semanticCount,
      askableTableCount: askable.length,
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
