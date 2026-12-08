/**
 * T3 · get_table_detail
 *
 * 意图：获取某张表的完整「使用契约」—— Agent 拿到这个输出就能写 SQL。
 *
 * 安全：
 *   - columnRules.action = "deny" 的列**不返回**（Agent 完全不知道它的存在）
 *   - columnRules.action = "mask" 的列返回但 accessLevel = "masked"，stats 置 null
 *   - enabled = 0 的列不返回
 *   - 表级权限由调用方的 grant 链路保障（调不到就是没权限）
 */
import { z } from "zod";
import { db } from "@/server/db";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { objects, semanticTables } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { parseJson } from "@/lib/utils";
import { tableAllowed } from "@/server/policy/access";
import { loadRecallEnabledIds } from "./access-scope";
import { normalizeDefaultFilter } from "@/server/govern/default-filter";
import { describeGrain } from "@/server/govern/grain";
import { loadFieldTags, tableDomains } from "@/server/govern/field-assets";
import { conditionTreeSql, leavesOf, type PredicateGroup } from "@/server/govern/predicate";
import type { Dialect } from "@/server/connectors";
import { columnRuleAction, flatRules } from "./policy";
import { ToolError, type ColumnStats, type ToolColumn, type ToolContext, type ToolDefaultFilter } from "./context";
import { loadAllDerivedFields, loadFieldsByIds, loadFieldsOfTables } from "@/server/fields/store";

export const getTableDetailInput = z.object({
  datasourceId: z.string().describe("数据源 ID（来自 list_datasources）"),
  tableId: z
    .string()
    .describe("表的 objectId（来自 search_assets）或物理表名（也接受 schema.table / 小写）"),
});

export type GetTableDetailInput = z.infer<typeof getTableDetailInput>;

export type GetTableDetailOutput = {
  objectId: string;
  datasourceId: string;
  /** 物理表名 */
  name: string;
  schemaName: string;
  displayName: string;
  description: string;
  kind: "table" | "view" | "materialized_view";
  /**
   * 表级业务域列表（由**启用列的标签**单向推导，与 search_assets / browse_catalog 同口径）。
   * 空数组 = 未分类。这里不再是单个字符串：一张表可以同时属于多个业务域。
   */
  domains: string[];
  /**
   * 挂在**本表字段上**的标签（去重）。
   *
   * 为什么必须给：标签是「这列属于哪个业务主题」的治理结论（例如「边界信息」挂在
   * 新能源出力 / 联络线计划的关键列上）。召回时标签既是打分依据也是判断"该拉哪几张表"的唯一证据，
   * 只在 search_assets 里有、详情里没有，模型做表选择时就看不到它。
   */
  tags: { key: string; name: string; domain: string; columns: string[] }[];
  certified: boolean;
  /** 时间维度字段名（为空表示未配置） */
  timeDimension: string;
  /**
   * 业务粒度键：用哪几列的组合唯一定位一行（空数组表示治理人员未声明）。
   * 供模型判断「能不能直接 count」「该用哪张表当 base」「join 会不会翻倍」。
   */
  grainKeys: string[];
  /** 业务粒度的一句话说明（含补充说明文字），未声明时为空串；可直接读给人听 */
  grain: string;
  /** 表级默认筛选：所有查询必须带上 */
  defaultFilter: ToolDefaultFilter[];
  dialect: Dialect;
  /** 方言相关的 SQL 编写提示 */
  dialectHints: string;
  columns: ToolColumn[];
  rowCount: number | null;
  sizeBytes: number | null;
  /** 未归入任何指标/维度角色的列数量，提示 Agent 这些列可能需要额外确认含义 */
  unclassifiedColumnCount: number;
  /**
   * 本表参与的指标（派生字段）。
   *
   * 指标的定位是「把涉及的字段召回出来」（docs/semantic-assets-concept.md），
   * 所以看到一张表时，Agent 应该同时知道「这张表参与了哪些口径」。
   * 这里只列摘要（名称 / 说明 / 状态 / 涉及表数），完整公式由 search_assets 给。
   */
  metrics: {
    id: string;
    name: string;
    code: string;
    description: string;
    status: string;
    /** 该指标一共涉及几张表；> 1 说明是跨表口径 */
    tableCount: number;
  }[];
};

export async function getTableDetail(input: GetTableDetailInput, ctx: ToolContext): Promise<GetTableDetailOutput> {
  const plan = await ctx.accessPlan(input.datasourceId);
  const { driver } = await ctx.driver(input.datasourceId);
  const dialect = driver.dialect;

  const rows = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, input.datasourceId), eq(objects.missing, 0)));
  const want = input.tableId.trim().toLowerCase();
  const obj =
    rows.find((o) => o.id === input.tableId) ??
    rows.find((o) => o.name.toLowerCase() === want) ??
    rows.find((o) => `${o.schemaName}.${o.name}`.toLowerCase() === want);

  if (!obj) {
    throw new ToolError(
      `数据源内找不到表 ${input.tableId}`,
      "not_found",
      ["先用 search_assets 搜业务概念或表名，拿到 objectId 再调用本工具"],
    );
  }
  if (!tableAllowed(plan, `${obj.schemaName}.${obj.name}`, obj.name)) {
    throw new ToolError(`没有访问表 ${obj.schemaName}.${obj.name} 的权限`, "forbidden", ["先用 list_datasources 确认可访问的数据源"]);
  }
  /**
   * 「纳入问数」是独立于数据授权的开关：治理人员移出后，这张表不应该再被拿来回答问题。
   * 返回 `not_found` 而不是单独的错误码，是为了不暴露「这张表存在但被治理层排除」——
   * 与授权失败的口径一致（不泄露存在性）。
   */
  const recallEnabled = await loadRecallEnabledIds([obj.datasourceId]);
  if (!recallEnabled.has(obj.id)) {
    /**
     * 用 `not_found` 而不是新错误码：对 Agent 而言「这张表不可用」就够了，
     * 区分「不存在」与「被治理层排除」只会诱导它去猜别的表。
     * 但 hints 里如实说明原因，方便人排查。
     */
    throw new ToolError(
      `表 ${obj.schemaName}.${obj.name} 未纳入问数召回`,
      "not_found",
      ["该表存在但治理人员未把它纳入问数；可用 browse_catalog 查看当前可用的表，或联系治理人员纳入"],
    );
  }

  const allCols = await loadColumnsOfObjects([obj.id]);

  const { columnRules } = flatRules(plan.scope);

  const shownColumns: ToolColumn[] = [];
  for (const c of allCols) {
    if (c.enabled !== 1) continue;
    const action = columnRuleAction(columnRules, obj.datasourceId, obj.name, obj.schemaName, c.name);
    // deny：完全不可见
    if (action === "deny") continue;
    const masked = action === "mask";
    shownColumns.push({
      name: c.name,
      displayName: c.displayName || "",
      dataType: c.dataType,
      semanticType: c.semanticType,
      role: c.role,
      comment: c.comment,
      isPk: c.isPk === 1,
      isNullable: c.isNullable === 1,
      aliases: parseJson<string[]>(c.aliases, []),
      accessLevel: masked ? "masked" : "normal",
      // mask 列的统计信息一律不给：distinct / min / max / samples 本身就能泄露原值分布
      // 分类信息对 mask 列也不给：'pii' / 'financial' 这类标签本身就指向敏感含义
      classification: masked ? "" : c.classification,
      stats: masked ? null : parseStats(c.stats),
    });
  }

  // 列顺序：主键 → 时间 → 指标 → 维度 → 其余，保证 Agent 读到的 DDL 更接近人工写法
  const order: Record<string, number> = { time: 0, measure: 1, id: 2, text: 3, boolean: 4, unknown: 5 };
  shownColumns.sort((a, b) => {
    if (a.isPk !== b.isPk) return a.isPk ? -1 : 1;
    const ra = a.role === "measure" ? 0 : a.role === "dimension" ? 1 : 2;
    const rb = b.role === "measure" ? 0 : b.role === "dimension" ? 1 : 2;
    if (ra !== rb) return ra - rb;
    return (order[a.semanticType] ?? 9) - (order[b.semanticType] ?? 9);
  });

  // 语义层配置里的时间维度（objects.time_dimension 优先）
  const [st] = await db
    .select()
    .from(semanticTables)
    .where(and(eq(semanticTables.objectId, obj.id), eq(semanticTables.enabled, 1)))
    .limit(1);
  const stConfig = st ? parseJson<{ timeDimension?: string }>(st.config, {}) : {};
  const timeDimension = obj.timeDimension || stConfig.timeDimension || "";

  /**
   * 业务粒度：给出**可执行的粒度键**（模型能直接写 COUNT(DISTINCT a, b) 或先聚合再计数），
   * 以及一句读得懂的话（含补充说明）。
   *
   * 两个字段分开给的理由：
   *   - grainKeys 是机器用的：不要指望模型从一句话里可靠地抠列名；
   *   - grain 是读给人听的：模型也拿它解释口径，两者都由同一次配置生成，不会漂移。
   * 只对**仍存在且启用**的列保留键：停用列不会出现在 columns 里，给了也写不出 SQL。
   */
  const pkColumns = allCols.filter((c) => c.isPk === 1).map((c) => c.name);
  // 推导与 get_table_relations 共用一份实现（govern/grain.ts），两张表对同一张表的粒度说法不会漂移
  const { grainKeys, grain } = describeGrain(obj, shownColumns.map((c) => c.name), pkColumns);

  const dpredicates = normalizeDefaultFilter(obj.defaultFilter);
  const defaultFilter: ToolDefaultFilter[] = leavesOf(dpredicates as PredicateGroup).map((p) => ({
    column: p.column,
    op: p.op,
    values: p.values,
    sql: conditionTreeSql({ items: [p] }, "", true, dialect),
  }));

  /* 业务域与表级标签：唯一来源是**启用列的标签**（列 → 表单向推导） */
  const tagList = await loadFieldTags();
  const tagMap = new Map(tagList.map((t) => [t.key, t]));
  const enabledTagged = allCols
    .filter((c) => c.enabled === 1)
    .map((c) => ({ enabled: true, tags: parseJson<string[]>(c.tags, []) }));
  const domains = tableDomains(enabledTagged, tagMap);

  /** key → { 标签定义, 挂了它的列名 }，只保留仍在词表里且启用的标签 */
  const tagIndex = new Map<string, { key: string; name: string; domain: string; columns: string[] }>();
  for (const c of allCols) {
    if (c.enabled !== 1) continue;
    for (const key of parseJson<string[]>(c.tags, [])) {
      const t = tagMap.get(key);
      if (!t) continue;
      const entry = tagIndex.get(key) ?? { key, name: t.name, domain: t.domain, columns: [] };
      entry.columns.push(c.name);
      tagIndex.set(key, entry);
    }
  }

  return {
    objectId: obj.id,
    datasourceId: obj.datasourceId,
    name: obj.name,
    schemaName: obj.schemaName,
    displayName: obj.displayName || obj.name,
    description: obj.description || obj.comment,
    kind: (obj.kind as "table" | "view" | "materialized_view") ?? "table",
    domains,
    tags: [...tagIndex.values()].sort((a, b) => a.key.localeCompare(b.key)),
    certified: obj.certified === 1,
    timeDimension,
    grainKeys,
    grain,
    defaultFilter,
    dialect,
    dialectHints: dialectHints(dialect),
    columns: shownColumns,
    rowCount: obj.rowCount ?? null,
    sizeBytes: obj.sizeBytes ?? null,
    unclassifiedColumnCount: shownColumns.filter((c) => c.role === "none").length,
    metrics: await metricsOfTable(obj.id),
  };
}

/**
 * 找出输入涉及本表的指标。
 *
 * 指标不归属单张表（它是多个表字段的组合），所以这里按「它的输入是否落在本表」来判断。
 * 只给摘要，避免把一张表变成巨型响应。
 */
async function metricsOfTable(objectId: string): Promise<GetTableDetailOutput["metrics"]> {
  // 本表的原生字段 id
  const ownFields = (await loadFieldsOfTables([objectId])).filter((f) => f.kind === "native" && f.objectId === objectId);
  if (ownFields.length === 0) return [];
  const ownIds = new Set(ownFields.map((f) => f.id));

  // 全部指标（objectId 为 null 的那些）
  const all = await loadAllDerivedFields();
  const out: GetTableDetailOutput["metrics"] = [];
  for (const f of all) {
    if (!f.enabled || !f.derived || f.derived.status === "deprecated") continue;
    const inputs = f.derived.inputs.map((i) => i.fieldId);
    if (!inputs.some((id) => ownIds.has(id))) continue;
    // 涉及的表数（跨表口径要提示 Agent 注意 JOIN）
    const tables = new Set<string>();
    for (const id of inputs) {
      const src = (await loadFieldsByIds([id])).get(id);
      if (src?.objectId) tables.add(src.objectId);
    }
    out.push({
      id: f.id,
      name: f.displayName || f.key,
      code: f.derived.code || f.key,
      description: f.derived.description,
      status: f.derived.status,
      tableCount: tables.size,
    });
  }
  return out;
}



function parseStats(raw: string): ColumnStats | null {
  const s = parseJson<Record<string, unknown>>(raw, {});
  if (!s || Object.keys(s).length === 0) return null;
  const out: ColumnStats = {};
  if (typeof s.null_ratio === "number") out.nullRatio = s.null_ratio;
  if (typeof s.distinct === "number") out.distinct = s.distinct;
  if (s.min !== undefined) out.min = s.min as string | number | null;
  if (s.max !== undefined) out.max = s.max as string | number | null;
  if (Array.isArray(s.samples)) out.samples = (s.samples as unknown[]).slice(0, 10);
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * 方言相关的 SQL 编写提示。
 *
 * 面向**外部 Agent** 的版本：直接说清标识符引号、日期截断、百分比写法，
 * 这三处是写错频率最高的地方。
 */
export function dialectHints(dialect: Dialect): string {
  switch (dialect) {
    case "clickhouse":
      return [
        "标识符用双引号",
        "日期截断：toStartOfMonth(col) / toStartOfDay(col) / toStartOfWeek(col) / toStartOfYear(col)",
        "百分比：round(100.0 * a / nullIf(b, 0), 2)",
        "条件计数：countIf(cond)；字符串拼接：concat()",
        "LIMIT 放在最外层",
      ].join("；");
    case "mysql":
      return [
        "标识符用反引号",
        "日期截断：DATE_FORMAT(col, '%Y-%m')（年 '%Y'、日 '%Y-%m-%d'）",
        "百分比：ROUND(100 * a / NULLIF(b, 0), 2)",
        "条件计数：SUM(CASE WHEN cond THEN 1 ELSE 0 END)",
      ].join("；");
    case "postgres":
      return [
        "标识符用双引号",
        "日期截断：date_trunc('month', col)（year / day 同理）",
        "百分比：ROUND(100.0 * a / NULLIF(b, 0), 2)",
        "条件计数：COUNT(*) FILTER (WHERE cond)",
      ].join("；");
    case "sqlite":
      return [
        "标识符用双引号",
        "日期截断：strftime('%Y-%m', col)（年 '%Y'、日 '%Y-%m-%d'）",
        "百分比：ROUND(100.0 * a / NULLIF(b, 0), 2)",
        "条件计数：SUM(CASE WHEN cond THEN 1 ELSE 0 END)",
      ].join("；");
  }
}

export const getTableDetailTool = {
  name: "get_table_detail",
  description:
    "获取某张表的完整使用契约：全部字段（类型 / 语义角色 / 别名 / 统计信息）、表级默认筛选（**查询必须带上**）、业务粒度、时间维度、以及该数据源方言的 SQL 编写要点。" +
    "用它确认字段名与默认筛选，不要靠表名猜字段；受保护字段不会出现在结果里。",
  input: getTableDetailInput,
  handler: getTableDetail,
};
