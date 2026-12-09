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
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { loadColumnsOfObjects, type ColumnView } from "@/server/fields/read";
import { parseJson } from "@/lib/utils";
import { tableAllowed, type AccessPlan } from "@/server/policy/access";
import { loadFieldTags, type FieldTag } from "@/server/govern/field-assets";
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
  visibleColumns: ColumnView[];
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
  return loadVisibleScopeMulti(ctx, datasourceId ? [datasourceId] : undefined);
}

/**
 * 多数据源的可见范围（并集）。
 *
 * 只有 `search_assets` 用得上：它的 `datasourceIds` 是白名单语义（多个取并集）。
 * **授权判定仍只有这一处**——多值不是第二套 grant 逻辑，而是把这里按数据源算的结果并起来，
 * 所以不会出现「单值工具说能看、多值工具说不能看」的漂移。
 *
 * `AccessPlan` 是数据源维度的，每个数据源各自还算一份；它们互不影响，
 * 与「分别对每个 id 调一次 `loadVisibleScope`」逐字段等价。
 */
export async function loadVisibleScopeMulti(ctx: ToolContext, requested?: string[]): Promise<VisibleScope> {
  const allSources = await db.select({ id: datasources.id }).from(datasources);
  const known = new Set(allSources.map((d) => d.id));
  if (requested) {
    const unknown = requested.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new ToolError(`数据源 ${unknown.join("、")} 不存在`, "not_found", [
        "先调 list_datasources 确认可访问的数据源与 datasourceId",
      ]);
    }
  }
  const datasourceIds = requested ? [...new Set(requested)] : allSources.map((d) => d.id);

  /** 每个数据源各自算一次访问计划：grant 是数据源维度的 */
  const plans = new Map<string, AccessPlan>();
  for (const id of datasourceIds) plans.set(id, await ctx.accessPlan(id));

  const allObjects = datasourceIds.length ? await db.select().from(objects).where(inArray(objects.datasourceId, datasourceIds)) : [];

  /**
   * 「纳入问数」开关（`objects.enabled`，默认 1）。
   *
   * 治理人员在元数据配置页取消勾选「纳入问数」会把它置 0；新扫描进来的表默认参与召回。
   * 与 `fields.enabled` 对称：**默认召回，显式排除**——目的是过滤对业务无意义的对象，
   * 而不是「人工审核通过才能用」。
   *
   * 这个约束放在这里、而不是各工具里，是因为它必须和授权同一口径：
   * `search_assets` / `browse_catalog` / `get_table_detail` / `execute_sql` /
   * `get_table_relations` 全部经由本函数取「能看哪些表」，改一处即全部生效。
   * 两边各写一份必然漂移——这正是 `objects.domain` 被删掉的原因。
   */
  const recallEnabled = await loadRecallEnabledIds(datasourceIds);

  const visible = allObjects.filter((o) => {
    if (o.missing !== 0) return false;
    if (!recallEnabled.has(o.id)) return false;
    const plan = plans.get(o.datasourceId);
    return plan ? tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name) : false;
  });
  const visibleIds = new Set(visible.map((o) => o.id));

  /**
   * 可见对象的字段一律走 `fields`（权威源），经 `loadColumnsOfObjects` 投影成列的视图。
   * 见 `server/fields/read.ts` 的模块注释：`columns` 是上一代存储，正在收口到这里。
   */
  const visibleColumns = await loadColumnsOfObjects([...visibleIds]);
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
 * 取「参与问数召回」的表 id 集合（`objects.enabled = 1`）。
 *
 * 语义：**默认召回，显式排除**。治理人员在元数据配置页取消勾选「纳入问数」才置 `enabled = 0`，
 * 用来过滤掉对业务问数没有意义的表（纯技术日志表等）。与 `fields.enabled` 完全对称。
 *
 * 历史（务必别再改回去）：这个开关原先存在 `semantic_tables.enabled` 上，且**语义相反**——
 * 有记录才算召回，新扫描的表默认不参与（fail-closed）。那张表已经被删掉，
 * 见 `db/schema.ts` 语义层一节与 `db/migrate.ts` 的 `mergeSemanticTablesIntoObjects`。
 *
 * 调用方一律经本函数取「能问哪些表」，改一处即全部生效：
 * `search_assets` / `browse_catalog` / `get_table_detail` / `execute_sql` /
 * `get_table_relations` / `list_datasources` 全部经由
 * `loadVisibleScope`（或直接调本函数）取这个集合。两边各写一份必然漂移。
 */
export async function loadRecallEnabledIds(datasourceIds: string[]): Promise<Set<string>> {
  if (datasourceIds.length === 0) return new Set();
  const rows = await db
    .select({ objectId: objects.id })
    .from(objects)
    .where(and(inArray(objects.datasourceId, datasourceIds), eq(objects.enabled, 1)));
  return new Set(rows.map((r) => r.objectId));
}

/*
 * （已删除）`domainsByObject`
 *
 * 它曾从「字段标签的 domain 并集」推出表级业务域。域现在是独立实体：
 * `domains` 表 + `objects.domainId`（表级直接指定，一张表至多一个域）。
 * 读取请用 `govern/field-assets.ts` 的 `domainByObject` / `loadDomainMap`。
 *
 * 不要在这里重新引入「从字段反推表级域」：那让同一张表能落在多个域里，
 * 「这个域有哪些表」就答不出来，域地图里同一张表也会被数多次。
 */
