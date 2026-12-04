/**
 * 表级默认筛选（Default Filter）
 *
 * 「这张表被下游使用时必须带上的行列范围」，例如：
 *   fact_orders  →  status = 'paid' AND deleted = '0'
 *   fact_load    →  info_time IN ('日前','实时')
 *
 * 它与数据范围（policy/scope.ts）是两件事：
 *   - 数据范围 = **谁**能看哪些行（按账号 / 角色挂载，deny 优先）
 *   - 默认筛选 = 这张表**在业务上**默认代表哪些行（表级治理配置，对所有访问者一致）
 * 两者都在最终执行前强制生效，互不替代。
 *
 * 为什么不在 prompt 里「叮嘱」了事：
 *   模型不会每次都听话。SQL 改写（guard.ts）是对**执行前 SQL** 的兜底——
 *   即使模型没写、或重试后换了写法，只要引用了这张表，条件就会被补进
 *   该表所在的**最内层**查询块（而不是最外层 WHERE），从而：
 *     1. LEFT JOIN 的语义不被破坏（写成外层 WHERE 会把 LEFT JOIN 降级成 INNER）；
 *     2. 聚合之前就生效（在 HAVING 位置补条件会算错数）。
 */
import { db } from "@/server/db";
import { objects } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import type { Dialect } from "@/server/connectors";
import { conditionTreeSql, groupSize, parseConditionTree, type PredicateGroup } from "./predicate";

/** 表级默认筛选：按表定位 */
export type DefaultFilter = {
  /** objects.id */
  objectId: string;
  schema: string;
  name: string;
  /** 条件树（带连接符与括号） */
  predicates: PredicateGroup;
  /** 编译后的 SQL 片段（带引号、不带别名），用于展示 */
  sql: string;
};

/**
 * 把 `objects.default_filter` 归一成可执行的条件。
 *
 * 读路径容忍脏数据：解析失败、字段缺失、操作符不认识，都退化成空数组
 * （最坏情况是「这条筛选不生效」），绝不能因为一条坏配置把整次问数打挂。
 * 写路径用 predicate.ts 的 checkPredicates 明确拒绝，不会走到这里再悄悄丢掉。
 */
export function normalizeDefaultFilter(raw: string | null | undefined): PredicateGroup {
  return parseConditionTree(raw ?? "");
}

/**
 * 读取某个数据源下所有**已配置**默认筛选的表。
 * 返回 Map：`schema.table`（小写）与裸表名（小写）都建索引，查询时按需取。
 */
export async function loadDefaultFilters(
  datasourceId: string,
  dialect: Dialect,
): Promise<{ byKey: Map<string, DefaultFilter>; list: DefaultFilter[] }> {
  const rows = await db
    .select({
      id: objects.id,
      schemaName: objects.schemaName,
      name: objects.name,
      missing: objects.missing,
      defaultFilter: objects.defaultFilter,
    })
    .from(objects)
    .where(and(eq(objects.datasourceId, datasourceId), eq(objects.missing, 0)));
  const list: DefaultFilter[] = [];
  for (const o of rows) {
    if (o.missing === 1) continue;
    const predicates = normalizeDefaultFilter(o.defaultFilter);
    if (groupSize(predicates) === 0) continue;
    list.push({
      objectId: o.id,
      schema: o.schemaName,
      name: o.name,
      predicates,
      sql: conditionTreeSql(predicates, "", true, dialect),
    });
  }
  const byKey = new Map<string, DefaultFilter>();
  for (const f of list) {
    byKey.set(f.name.toLowerCase(), f);
    if (f.schema) byKey.set(`${f.schema}.${f.name}`.toLowerCase(), f);
  }
  return { byKey, list };
}

/** 只取某一个数据源里有默认筛选的表名集合（给 prompt / 轨迹用） */
export function defaultFilterFor(
  byKey: Map<string, DefaultFilter>,
  key: string,
): DefaultFilter | undefined {
  return byKey.get(key.toLowerCase());
}

/**
 * 写进 prompt 的说法：既给「可直接抄」的 SQL 片段，也说清「按哪张表的别名写」。
 * 单阶段与 IR 共用，避免两处措辞不一致导致模型各行其是。
 */
export function promptFilterLine(f: DefaultFilter): string {
  return `- \`${f.name}\`：必须附加 WHERE 条件 \`${f.sql}\`（列属于本表，表别名以其在 SQL 中的范围名为准）`;
}

