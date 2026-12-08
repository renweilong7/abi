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
    /**
     * **真正能用来回答问题**的表数量 = 有授权 ∩ 已纳入问数。
     *
     * 所有检索与执行工具都用这个集合（见 `access-scope.ts` 的「纳入问数」开关），
     * 所以它是 Agent 判断「这个数据源能不能问」时**唯一该看的数字**。
     *
     * 曾经的 `semanticTableCount` 与本字段赋的是同一个表达式、值恒等，已删除：
     * 两个一样的数字只会让 Agent 在「该信哪个」上浪费一次推理。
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
  if (wanted.length === 0) return { datasources: [] };

  /**
   * 一次取回全部数据源的 objects，再在内存里按 `datasourceId` 分组。
   *
   * 之前是「每个数据源查一次 objects + 一次 semantic_tables」的串行循环，
   * N 个数据源就是 3N 次往返（`accessPlan` 的缓存按数据源 key 存，
   * 对「每个源只算一次」的本工具等于没有缓存）。这里收敛成常数次。
   */
  const wantedIds = wanted.map((d) => d.id);
  const [allObjects, recallIds] = await Promise.all([
    db
      .select({ id: objects.id, datasourceId: objects.datasourceId, schema: objects.schemaName, name: objects.name })
      .from(objects)
      .where(and(inArray(objects.datasourceId, wantedIds), eq(objects.missing, 0))),
    loadRecallEnabledIds(wantedIds),
  ]);

  const objectsByDs = new Map<string, typeof allObjects>();
  for (const o of allObjects) {
    const list = objectsByDs.get(o.datasourceId);
    if (list) list.push(o);
    else objectsByDs.set(o.datasourceId, [o]);
  }

  const out: ListDatasourcesOutput["datasources"] = [];
  for (const ds of wanted) {
    // 访问计划仍按数据源算（grant 是数据源维度的），但不再伴随额外的表查询
    const plan = await ctx.accessPlan(ds.id);
    const objs = objectsByDs.get(ds.id) ?? [];
    const accessible = objs.filter((o) => tableAllowed(plan, `${o.schema}.${o.name}`, o.name));
    const askable = accessible.filter((o) => recallIds.has(o.id));

    /**
     * **列表里出现的库，必须真的能问。**
     *
     * 唯一的例外是平台管理员 + 这个库里一张表都没有：那说明数据源刚建好、还没扫描，
     * 让管理员（以及以此为环境的 Agent）感知「库存在，只是还没有表」。
     *
     * 注意这里用 `askable` 而不是 `accessible` 判断：一张表即使有授权，只要没纳入问数，
     * 检索和执行都会拒绝它——列出来只会让 Agent 去猜「为什么问了没结果」。
     */
    const emptyForAdmin = plan.unrestricted && objs.length === 0;
    if (askable.length === 0 && !emptyForAdmin) continue;

    out.push({
      id: ds.id,
      name: ds.name,
      type: ds.type as SourceType,
      dialect: dialectOf(ds.type),
      description: ds.description,
      status: (ds.status as "ok" | "error" | "unknown") ?? "unknown",
      accessibleTableCount: accessible.length,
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
    "列出当前用户**现在能问**的数据源（含类型、方言、可问表数量），用于确认能查哪些库、用哪个 datasourceId。" +
    "返回的每个数据源都至少有一张可检索、可执行的表：出现在列表里就说明能直接往下问，不必再确认。" +
    "当你不确定该用哪个 datasourceId，或需要先看整体有哪些库时调用它；已经明确知道目标数据源时不必先调用。" +
    "不会返回连接配置或任何凭证。",
  input: listDatasourcesInput,
  handler: listDatasources,
};
