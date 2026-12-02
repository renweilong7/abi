/**
 * 工具层 · 访问范围（可见对象 + 业务域）
 *
 * `search_assets`（T2）与 `browse_catalog`（T2b）必须对同一份数据给出同一套结论：
 * 「你能看哪些表」「这张表属于哪个业务域」。把这两件事收敛到这里，避免两边各写一份、
 * 日后一边改了另一边没改（例如改了业务域推导规则，浏览和搜索给出不同的域）。
 *
 * 业务域口径（与目录页 `/api/catalog` 一致）：
 *   - **由启用列的标签单向推导**：表级业务域 = 该表启用列 `field_tags` 标签的 `domain` 并集。
 *   - `objects.domain` 已关闭写入口，仅保留历史值，**不参与**这里的推导。
 */
import { inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { columns as cols, datasources, objects } from "@/server/db/schema";
import { parseJson } from "@/lib/utils";
import { tableAllowed, type AccessPlan } from "@/server/policy/access";
import { loadFieldTags, tableDomains, type FieldTag } from "@/server/govern/field-assets";
import { ToolError, type ToolContext } from "./context";

export type VisibleObject = typeof objects.$inferSelect;

export type VisibleScope = {
  /** 本次考虑的数据源（已按 datasourceId 入参收窄） */
  datasourceIds: string[];
  /** 这些数据源的全部对象（含 missing 的，供声明缺失表时使用） */
  allObjects: VisibleObject[];
  /** 当前用户可访问且未删除的对象 */
  visible: VisibleObject[];
  visibleIds: Set<string>;
  visibleById: Map<string, VisibleObject>;
  plans: Map<string, AccessPlan>;
  /** 可见对象的全部列（用于推导业务域 / 统计字段数） */
  visibleColumns: (typeof cols.$inferSelect)[];
  /** 启用且未停用的标签词表 */
  tagMap: Map<string, FieldTag>;
};

/**
 * 计算某个用户在一组数据源上的可见范围。
 *
 * `datasourceId` 指向不存在的数据源时抛 `not_found`：静默返回空会让 Agent
 * 误以为「这个库没有数据」，从而去猜别的库（与 list_datasources 的口径保持一致）。
 */
export async function loadVisibleScope(ctx: ToolContext, datasourceId?: string): Promise<VisibleScope> {
  const allSources = await db.select({ id: datasources.id }).from(datasources);
  if (datasourceId && !allSources.some((d) => d.id === datasourceId)) {
    throw new ToolError(`数据源 ${datasourceId} 不存在`, "not_found", [
      "先调 list_datasources 确认可访问的数据源与 datasourceId",
    ]);
  }
  const datasourceIds = datasourceId ? [datasourceId] : allSources.map((d) => d.id);

  /** 每个数据源各自算一次访问计划：grant 是数据源维度的 */
  const plans = new Map<string, AccessPlan>();
  for (const id of datasourceIds) plans.set(id, await ctx.accessPlan(id));

  const allObjects = datasourceIds.length ? await db.select().from(objects).where(inArray(objects.datasourceId, datasourceIds)) : [];
  const visible = allObjects.filter((o) => {
    if (o.missing !== 0) return false;
    const plan = plans.get(o.datasourceId);
    return plan ? tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name) : false;
  });
  const visibleIds = new Set(visible.map((o) => o.id));

  const visibleColumns = visible.length ? await db.select().from(cols).where(inArray(cols.objectId, [...visibleIds])) : [];
  const tags = await loadFieldTags();
  const tagMap = new Map(tags.map((t) => [t.key, t]));

  return {
    datasourceIds,
    allObjects,
    visible,
    visibleIds,
    visibleById: new Map(visible.map((o) => [o.id, o])),
    plans,
    visibleColumns,
    tagMap,
  };
}

/**
 * 一次算好「对象 id → 业务域」的映射（列表用，避免 N+1）。
 * 只统计启用列：停用即「不参与任何下游流程」。
 */
export function domainsByObject(
  columnsOf: { objectId: string; enabled: number; tags: string }[],
  tagMap: Map<string, FieldTag>,
): Map<string, string[]> {
  const byObject = new Map<string, { enabled: boolean; tags: string[] }[]>();
  for (const c of columnsOf) {
    const list = byObject.get(c.objectId) ?? [];
    list.push({ enabled: c.enabled === 1, tags: parseJson<string[]>(c.tags, []) });
    byObject.set(c.objectId, list);
  }
  const out = new Map<string, string[]>();
  for (const [objectId, list] of byObject) out.set(objectId, tableDomains(list, tagMap));
  return out;
}
