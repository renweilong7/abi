/**
 * govern_inspect：治理态只读探查（**仅治理模式，不进 MCP**）
 *
 * 设计文档：docs/ai-governance-design.md §6.1
 *
 * 为什么不能复用 `search_assets` / `browse_catalog` / `get_table_detail`：
 * 它们都经过 `tools/access-scope.ts` 的 `loadVisibleScope`，那里会同时按
 *   - `objects.enabled = 1`（纳入问数召回）过滤掉整张表，
 *   - `fields.enabled = 1` 过滤掉整列，
 * 建可见范围。问数只要「能问的东西」，这是对的；但治理恰恰要看**已停用的东西**：
 * 「把 pd_shanxi 下的 create_user 恢复召回」在问数视角下根本看不到这些列。
 * `list_datasources` 也不返回 schema 列表，模型分不清用户说的「pd_shanxi 库」
 * 是 `datasource.name` 还是 `objects.schemaName` —— 这是治理场景最高频的歧义来源。
 *
 * 权限**仍然透传**：每一行都要过 `accessPlanFor` + `tableAllowed`，
 * 与 `/api/catalog/[id]`「有 catalog:write 即可见全表，否则看授权」的口径一致。
 * 治理工具不给任何人扩大可见范围，只是不按「召回开关」隐藏。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { datasources, fields, nativeFields, objects, semanticRelations } from "@/server/db/schema";
import { and, eq, inArray, like, or } from "drizzle-orm";
import { parseJson } from "@/lib/utils";
import { can } from "@/server/auth";
import { tableAllowed, type AccessPlan } from "@/server/policy/access";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { domainByObject, loadFieldTags } from "@/server/govern/field-assets";
import { loadDomainOverview } from "@/server/govern/domains";
import { loadAllDefinitions, loadDefinition } from "@/server/govern/business-definitions";
import { getDraftRowOfTurn, getProposalView } from "@/server/govern/proposals";
import { loadRelationDocument, loadRelationDocuments, relationEdgeLabel } from "@/server/govern/relation-write";
import { onCondition } from "@/server/govern/relation-conditions";
import { ToolError, type ToolContext } from "./context";

export const governInspectInput = z.object({
  view: z
    .enum(["domains", "tables", "columns", "table_sample_meta", "tags", "definitions", "relations", "draft"])
    .describe(
      "domains=业务域全景 + 每个数据源下有哪些 schema（**定位范围歧义时先调它**）；" +
        "tables=按数据源/schema/域/表名找表（含已移出召回的）；" +
        "columns=跨表检索字段（含已停用的列）；" +
        "table_sample_meta=批量读表名+注释+重要列，用于归纳业务域边界；" +
        "tags=标签词表 + 使用数；" +
        "definitions=业务口径列表（传 definitionId 可读单条全文与绑定）；" +
        "relations=关联关系（可按 objectIds 或 datasource 过滤，传 relationId 读单条）；" +
        "draft=本轮已暂存的变更与预览",
    ),
  datasource: z
    .string()
    .optional()
    .describe("数据源过滤：可传 datasourceId，也可传**名称**（精确或模糊）。不要在这里传 schema 名"),
  schemaName: z.string().optional().describe("只看某个 schema（如 pd_shanxi）。与 datasource 可组合"),
  domainId: z.string().optional().describe("只看某个业务域下的表（按**生效域**算，含从数据源默认域继承的表）"),
  unclassifiedOnly: z.boolean().optional().describe("只看未归类表（生效域为空）"),
  tablePattern: z.string().optional().describe("表名包含的关键字或前缀，如 ods_ 或 order"),
  objectIds: z.array(z.string()).max(100).optional().describe("指定表 ID 列表（来自本工具的 tables 视图）"),
  columnNames: z
    .array(z.string())
    .max(50)
    .optional()
    .describe("字段名精确匹配（大小写不敏感），如 [\"create_user\",\"create_time\"]"),
  columnEnabled: z.boolean().optional().describe("按字段启用状态过滤；**省略 = 不过滤**（默认能查到已停用列）"),
  definitionId: z.string().optional().describe("definitions 视图：传了就返回这一条的全文与全部输入绑定"),
  relationId: z.string().optional().describe("relations 视图：传了就返回这一条关联的完整信息"),
  offset: z.number().int().min(0).optional().describe("分页偏移，默认 0"),
  limit: z.number().int().min(1).max(200).optional().describe("返回条数上限，默认 50，最大 200（table_sample_meta 最多 40）"),
});

export type GovernInspectInput = z.infer<typeof governInspectInput>;

/** 表的结构信息（不做 enabled 过滤） */
type TableInfo = {
  objectId: string;
  datasourceId: string;
  datasourceName: string;
  schemaName: string;
  name: string;
  displayName: string;
  comment: string;
  description: string;
  /** 生效域（表自己的指定优先，否则跟随数据源的默认域） */
  effectiveDomainId: string;
  effectiveDomainName: string;
  /** 表上直接配的域（空 = 跟随数据源默认域） */
  explicitDomainId: string;
  enabled: boolean;
  certified: boolean;
  timeDimension: string;
  enabledColumnCount: number;
  totalColumnCount: number;
};

/**
 * 估算「这一行能不能给这个用户看」。
 *
 * 与 `/api/catalog/[id]` 的 GET 完全一致：有 `catalog:write` 或管理员视为无限制，
 * 否则按 `tableAllowed`。治理模式只对有写权限的用户开放，所以实际上恒为 true；
 * 这里仍然逐行判断，是为了让「权限透传」这件事在代码里有明确的一处，
 * 而不是依赖「反正进不来」的隐含前提。
 */
function visibleTo(plan: AccessPlan, schemaName: string, tableName: string, userIsGovernor: boolean): boolean {
  if (userIsGovernor) return true;
  return tableAllowed(plan, `${schemaName}.${tableName}`, tableName);
}


/** 数据源解析：支持 id、精确名、模糊名 */
async function resolveDatasource(
  raw: string | undefined,
): Promise<{ id: string; name: string; type: string } | null> {
  if (!raw || !raw.trim()) return null;
  const key = raw.trim();
  const all = await db.select({ id: datasources.id, name: datasources.name, type: datasources.type }).from(datasources);
  const exact = all.find((d) => d.id === key) ?? all.find((d) => d.name === key);
  if (exact) return exact;
  const fuzzy = all.filter((d) => d.name.toLowerCase().includes(key.toLowerCase()));
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) {
    throw new ToolError(
      `「${key}」匹配到多个数据源：${fuzzy.map((d) => d.name).join("、")}。请传更精确的名称或 datasourceId`,
      "invalid_input",
    );
  }
  return null;
}

export async function governInspect(input: GovernInspectInput, ctx: ToolContext): Promise<unknown> {
  const user = ctx.user;
  // 与提案工具同一道权限门：探查会把已停用的资产结构摊开，不属于普通问数权限。
  // 业务口径治理者（metric:write）也需要读表 / 字段来绑定输入。
  if (!can(user, "catalog:write") && !can(user, "metric:write")) {
    throw new ToolError("没有治理权限（需要 catalog:write 或 metric:write）", "forbidden");
  }

  switch (input.view) {
    case "domains":
      return inspectDomains(input);
    case "tables":
      return inspectTables(input, ctx);
    case "columns":
      return inspectColumns(input, ctx);
    case "table_sample_meta":
      return inspectTableSampleMeta(input, ctx);
    case "tags":
      return inspectTags(input);
    case "definitions":
      return inspectDefinitions(input);
    case "relations":
      return inspectRelations(input);
    case "draft":
      return inspectDraft(ctx);
  }
}

/* ------------------------------------------------------------------ view: domains */

/**
 * 域全景 + **每个数据源下有哪些 schema**。
 *
 * `schemas[]` 是这里最关键的信息：治理里最常见的歧义就是用户说「pd_shanxi 库」，
 * 而它其实是某数据源内的 `schemaName`。把「数据源 → schema 列表」一次摊开，
 * 模型就能自己判断该用 datasource 还是 schemaName 过滤，而不是问用户。
 */
async function inspectDomains(_input: GovernInspectInput) {
  const overview = await loadDomainOverview(true);
  const dsRows = await db
    .select({ id: datasources.id, name: datasources.name, type: datasources.type, defaultDomainId: datasources.defaultDomainId })
    .from(datasources)
    .orderBy(datasources.name);
  const objRows = await db
    .select({ datasourceId: objects.datasourceId, schemaName: objects.schemaName, enabled: objects.enabled })
    .from(objects);

  const schemasByDs = new Map<string, Map<string, { total: number; enabled: number }>>();
  for (const o of objRows) {
    const m = schemasByDs.get(o.datasourceId) ?? new Map();
    const cur = m.get(o.schemaName) ?? { total: 0, enabled: 0 };
    cur.total++;
    if (o.enabled === 1) cur.enabled++;
    m.set(o.schemaName, cur);
    schemasByDs.set(o.datasourceId, m);
  }
  const domainName = new Map(overview.domains.map((d) => [d.id, d.name]));

  return {
    domains: overview.domains.map((d) => ({
      id: d.id,
      key: d.key,
      name: d.name,
      description: d.description,
      coreEntities: d.coreEntities,
      enabled: d.enabled,
      tableCount: d.tableCount,
      /** 空说明的域对模型几乎没有价值，点名标出来，便于「完善业务域」任务定位**/
      needsAttention: !d.description.trim() || d.coreEntities.length === 0,
    })),
    datasourceDefaults: dsRows.map((d) => ({
      datasourceId: d.id,
      datasourceName: d.name,
      type: d.type,
      defaultDomainId: d.defaultDomainId,
      defaultDomainName: d.defaultDomainId ? (domainName.get(d.defaultDomainId) ?? "") : "",
      schemas: [...(schemasByDs.get(d.id) ?? new Map()).entries()]
        .map(([schemaName, c]) => ({ schemaName, tableCount: c.total, recallEnabledTableCount: c.enabled }))
        .sort((a, b) => b.tableCount - a.tableCount),
    })),
    unclassifiedTableCount: overview.unclassifiedTableCount,
    totalTableCount: overview.totalTableCount,
  };
}

/* ------------------------------------------------------------------ 表集合 */

/** 按入参筛出候选表（**不过滤 objects.enabled**） */
async function loadTableInfos(input: GovernInspectInput, ctx: ToolContext): Promise<TableInfo[]> {
  const ds = await resolveDatasource(input.datasource);
  if (input.datasource && !ds) {
    throw new ToolError(`数据源不存在：${input.datasource}。先用 view="domains" 看有哪些数据源与 schema`, "not_found");
  }

  const clauses = [];
  if (ds) clauses.push(eq(objects.datasourceId, ds.id));
  if (input.schemaName) clauses.push(eq(objects.schemaName, input.schemaName));
  if (input.objectIds && input.objectIds.length > 0) clauses.push(inArray(objects.id, input.objectIds));
  if (input.tablePattern?.trim()) {
    const p = input.tablePattern.trim();
    clauses.push(or(like(objects.name, `%${p}%`), like(objects.displayName, `%${p}%`), like(objects.comment, `%${p}%`))!);
  }
  const rows = await db
    .select()
    .from(objects)
    .where(clauses.length > 0 ? and(...clauses) : undefined)
    .orderBy(objects.datasourceId, objects.schemaName, objects.name);

  const dsRows = await db.select({ id: datasources.id, name: datasources.name }).from(datasources);
  const dsName = new Map(dsRows.map((d) => [d.id, d.name]));
  const domOf = await domainByObject(rows.map((r) => r.id));
  const dsDefault = new Map(
    (await db.select({ id: datasources.id, defaultDomainId: datasources.defaultDomainId }).from(datasources)).map((d) => [
      d.id,
      d.defaultDomainId,
    ]),
  );

  /**
   * 列数统计（含已停用列）：治理视角下「总共几列 / 几列还参与召回」比只给启用数有用得多。
   */
  const colCounts = new Map<string, { total: number; enabled: number }>();
  if (rows.length > 0) {
    const colRows = await loadColumnsOfObjects(rows.map((r) => r.id));
    for (const c of colRows) {
      const cur = colCounts.get(c.objectId) ?? { total: 0, enabled: 0 };
      cur.total++;
      if (c.enabled === 1) cur.enabled++;
      colCounts.set(c.objectId, cur);
    }
  }

  const isGovernor = can(ctx.user, "catalog:write") || ctx.user.isAdmin;
  const out: TableInfo[] = [];
  for (const r of rows) {
    const plan = await ctx.accessPlan(r.datasourceId);
    if (!visibleTo(plan, r.schemaName, r.name, isGovernor)) continue;
    const explicitDomainId = r.domainId || "";
    const effectiveDomainId = explicitDomainId || dsDefault.get(r.datasourceId) || "";
    const dom = domOf.get(r.id);
    const cc = colCounts.get(r.id) ?? { total: 0, enabled: 0 };
    out.push({
      objectId: r.id,
      datasourceId: r.datasourceId,
      datasourceName: dsName.get(r.datasourceId) ?? "",
      schemaName: r.schemaName,
      name: r.name,
      displayName: r.displayName,
      comment: r.comment,
      description: r.description,
      effectiveDomainId,
      effectiveDomainName: dom?.name ?? "",
      explicitDomainId,
      enabled: r.enabled === 1,
      certified: r.certified === 1,
      timeDimension: r.timeDimension,
      enabledColumnCount: cc.enabled,
      totalColumnCount: cc.total,
    });
  }

  /** 域过滤在内存里做：生效域是「显式 or 继承」算出来的，SQL 里表达不了（与 api/domains 同口径） */
  if (input.domainId) {
    return out.filter((t) => t.effectiveDomainId === input.domainId);
  }
  if (input.unclassifiedOnly) {
    return out.filter((t) => !t.effectiveDomainId);
  }
  return out;
}

async function inspectTables(input: GovernInspectInput, ctx: ToolContext) {
  const all = await loadTableInfos(input, ctx);
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 50;
  const page = all.slice(offset, offset + limit);
  return {
    total: all.length,
    offset,
    hasMore: offset + page.length < all.length,
    tables: page,
    hint:
      all.length === 0
        ? "没有匹配的表。确认 datasource / schemaName 是否正确（view=\"domains\" 可看每个数据源下的 schema 列表）；" +
          "domainId + unclassifiedOnly 同时传会互相收窄到空集。"
        : undefined,
  };
}

/* ------------------------------------------------------------------ view: columns */

/**
 * 跨表检索字段（**不过滤 fields.enabled**）。
 *
 * `usedBy` 是提案阶段最重要的信息：模型据此自己知道「这一列被引用着」，
 * 从而在提案里主动说明，而不是等用户在卡片上看到标黄才第一次知道。
 */
async function inspectColumns(input: GovernInspectInput, ctx: ToolContext) {
  const tables = await loadTableInfos(input, ctx);
  const tableById = new Map(tables.map((t) => [t.objectId, t]));
  if (tableById.size === 0) return { total: 0, offset: input.offset ?? 0, hasMore: false, columns: [] };

  const wanted = input.columnNames?.map((c) => c.toLowerCase()) ?? null;
  const clauses = [inArray(fields.objectId, [...tableById.keys()])];
  if (wanted && wanted.length > 0) clauses.push(inArray(nativeFields.name, input.columnNames!));
  if (input.columnEnabled !== undefined) clauses.push(eq(fields.enabled, input.columnEnabled ? 1 : 0));

  const rows = await db
    .select({
      fieldId: fields.id,
      objectId: fields.objectId,
      name: nativeFields.name,
      displayName: fields.displayName,
      comment: fields.comment,
      dataType: fields.dataType,
      semanticType: fields.semanticType,
      role: fields.role,
      enabled: fields.enabled,
      aliases: fields.aliases,
    })
    .from(fields)
    .innerJoin(nativeFields, eq(nativeFields.fieldId, fields.id))
    .where(and(...clauses))
    .orderBy(fields.objectId, fields.position);

  /** SQLite 的 IN 对大小写敏感：`create_time` 与 `CREATE_TIME` 都要能匹配上，所以再在内存里过一遍 */
  const filtered = wanted ? rows.filter((r) => wanted.includes(r.name.toLowerCase())) : rows;

  // usedBy：一次算全，避免逐列查询
  const usage = await loadColumnUsage([...new Set(filtered.map((r) => r.objectId ?? "").filter(Boolean))]);

  const offset = input.offset ?? 0;
  const limit = input.limit ?? 50;
  const page = filtered.slice(offset, offset + limit);
  return {
    total: filtered.length,
    offset,
    hasMore: offset + page.length < filtered.length,
    columns: page.map((r) => {
      const t = tableById.get(r.objectId ?? "")!;
      const u = usage.get(r.fieldId);
      return {
        /** 完整字段 id：业务口径输入绑定用它（不要用 columnId） */
        fieldId: r.fieldId,
        columnId: r.fieldId.replace(/^fld_/, ""),
        objectId: r.objectId,
        tableName: t.name,
        schemaName: t.schemaName,
        datasourceName: t.datasourceName,
        name: r.name,
        displayName: r.displayName,
        comment: r.comment,
        dataType: r.dataType,
        semanticType: r.semanticType,
        role: r.role,
        enabled: r.enabled === 1,
        aliases: parseJson<string[]>(r.aliases, []),
        /** 被哪些治理配置引用（空数组 = 停用它是安全的） */
        usedBy: u?.usedBy ?? [],
      };
    }),
  };
}

/** 一列被哪些治理配置引用（与 `govern/conflicts.ts` 同一套规则，但输出更细，给模型读） */
async function loadColumnUsage(objectIds: string[]): Promise<Map<string, { usedBy: string[] }>> {
  const { scanColumnConflictDetail } = await import("@/server/govern/conflicts");
  return scanColumnConflictDetail(objectIds);
}

/* ------------------------------------------------------------------ view: table_sample_meta */

/**
 * 批量轻量读表：每张表只给名称与**前 N 个重要列**。
 *
 * 「重要列」的排序：主键 → 时间列 → 度量（数值）→ 其余，各段内按物理顺序。
 * 这个顺序正好是判断「这张表在说什么业务」的最短证据链：
 * 一张 `created_at + amount + status` 的表和一张 `id + name + 手机号` 的表，
 * 光看这几个列就能归到不同域，不必读全部 80 列。
 */
const SAMPLE_COLUMNS_PER_TABLE = 20;
const SAMPLE_TABLES_MAX = 40;

async function inspectTableSampleMeta(input: GovernInspectInput, ctx: ToolContext) {
  const tables = await loadTableInfos(input, ctx);
  const offset = input.offset ?? 0;
  const limit = Math.min(input.limit ?? SAMPLE_TABLES_MAX, SAMPLE_TABLES_MAX);
  const page = tables.slice(offset, offset + limit);
  if (page.length === 0) {
    return { total: 0, offset, hasMore: false, tables: [], hint: "没有匹配的表" };
  }

  const colRows = await loadColumnsOfObjects(page.map((t) => t.objectId));
  const byTable = new Map<string, typeof colRows>();
  for (const c of colRows) byTable.set(c.objectId, [...(byTable.get(c.objectId) ?? []), c]);

  return {
    total: tables.length,
    offset,
    hasMore: offset + page.length < tables.length,
    tables: page.map((t) => {
      const cols = byTable.get(t.objectId) ?? [];
      const ranked = [...cols.filter((c) => c.enabled === 1)].sort((a, b) => importance(a) - importance(b) || a.position - b.position);
      const picked = ranked.slice(0, SAMPLE_COLUMNS_PER_TABLE);
      return {
        objectId: t.objectId,
        datasourceId: t.datasourceId,
        datasourceName: t.datasourceName,
        schemaName: t.schemaName,
        name: t.name,
        displayName: t.displayName,
        comment: t.comment,
        description: t.description,
        effectiveDomainId: t.effectiveDomainId,
        effectiveDomainName: t.effectiveDomainName,
        enabled: t.enabled,
        timeDimension: t.timeDimension,
        totalColumnCount: t.totalColumnCount,
        columns: picked.map((c) => ({
          name: c.name,
          displayName: c.displayName,
          comment: c.comment,
          dataType: c.dataType,
        })),
        /** 列太多时截断，告诉模型「还有多少没看到」，避免它以为看到了全部 */
        omittedColumnCount: Math.max(0, cols.length - picked.length),
      };
    }),
  };
}

function importance(c: { isPk: number; semanticType: string; dataType: string }): number {
  if (c.isPk === 1) return 0;
  if (c.semanticType === "time") return 1;
  if (c.semanticType === "measure") return 2;
  if (/^(u?int|bigint|float|double|decimal|numeric|real)/.test(c.dataType.toLowerCase())) return 3;
  return 4;
}

/* ------------------------------------------------------------------ view: relations */

async function inspectRelations(input: GovernInspectInput) {
  const names = async (ids: string[]) => {
    const uniq = [...new Set(ids.filter(Boolean))];
    const rows = uniq.length ? await db.select({ id: objects.id, name: objects.name }).from(objects).where(inArray(objects.id, uniq)) : [];
    return new Map(rows.map((r) => [r.id, r.name]));
  };

  const shape = (doc: Awaited<ReturnType<typeof loadRelationDocument>>, tableNames: Map<string, string>) => {
    if (!doc) return null;
    const leftName = tableNames.get(doc.leftTableId) ?? doc.leftTableId;
    const rightName = tableNames.get(doc.rightTableId) ?? doc.rightTableId;
    return {
      id: doc.id,
      edge: relationEdgeLabel(doc, leftName, rightName),
      left: { tableId: doc.leftTableId, tableName: leftName, columns: doc.leftColumns },
      right: { tableId: doc.rightTableId, tableName: rightName, columns: doc.rightColumns },
      joinType: doc.joinType,
      cardinality: doc.cardinality,
      enabled: doc.enabled,
      source: doc.source,
      role: doc.role,
      displayColumns: doc.displayColumns,
      conditions: doc.conditions,
      on: onCondition(leftName, doc.leftColumns, rightName, doc.rightColumns, doc.conditions, false),
      description: doc.description,
    };
  };

  if (input.relationId) {
    const doc = await loadRelationDocument(input.relationId);
    if (!doc) throw new ToolError(`关联关系不存在：${input.relationId}`, "not_found");
    const tableNames = await names([doc.leftTableId, doc.rightTableId]);
    return { relation: shape(doc, tableNames) };
  }

  const ds = input.datasource ? await resolveDatasource(input.datasource) : null;
  if (input.datasource && !ds) throw new ToolError(`数据源不存在：${input.datasource}`, "not_found");

  const tableIds = input.objectIds?.length ? input.objectIds : null;
  const clauses = [];
  if (tableIds) {
    clauses.push(or(inArray(semanticRelations.leftTableId, tableIds), inArray(semanticRelations.rightTableId, tableIds))!);
  }
  if (ds) {
    clauses.push(or(eq(semanticRelations.leftDatasourceId, ds.id), eq(semanticRelations.rightDatasourceId, ds.id))!);
  }
  const rows = await db
    .select()
    .from(semanticRelations)
    .where(clauses.length ? and(...clauses) : undefined)
    .limit(input.limit ?? 50);
  const docs = await loadRelationDocuments(rows.map((r) => r.id));
  const tableNames = await names(rows.flatMap((r) => [r.leftTableId, r.rightTableId]));
  return {
    total: rows.length,
    relations: rows.map((r) => shape(docs.get(r.id) ?? null, tableNames)).filter(Boolean),
  };
}

/* ------------------------------------------------------------------ view: tags / definitions / draft */

/** 标签词表 + 使用数：改标签前先看影响面 */
async function inspectTags(input: GovernInspectInput) {
  const tags = await loadFieldTags(true);
  const fieldRows = await db.select({ id: fields.id, objectId: fields.objectId, tags: fields.tags }).from(fields);
  const byKey = new Map<string, { fieldId: string; objectId: string | null }[]>();
  for (const f of fieldRows) {
    for (const key of parseJson<string[]>(f.tags, [])) {
      const list = byKey.get(key) ?? [];
      list.push({ fieldId: f.id, objectId: f.objectId });
      byKey.set(key, list);
    }
  }
  const limit = input.limit ?? 200;
  return {
    total: tags.length,
    tags: tags.slice(input.offset ?? 0, (input.offset ?? 0) + limit).map((t) => {
      const used = byKey.get(t.key) ?? [];
      return {
        id: t.id,
        key: t.key,
        name: t.name,
        description: t.description,
        enabled: t.enabled,
        usedBy: used.length,
        fields: used.slice(0, 20).map((u) => u.fieldId.replace(/^fld_/, "")),
      };
    }),
    hasMore: tags.length > (input.offset ?? 0) + limit,
  };
}

/** 业务口径：列表只给摘要；传 definitionId 才读全文与绑定，避免一次灌 8000 字 × N */
async function inspectDefinitions(input: GovernInspectInput) {
  if (input.definitionId) {
    const one = await loadDefinition(input.definitionId);
    if (!one) throw new ToolError(`业务口径不存在：${input.definitionId}`, "not_found");
    return {
      definition: {
        id: one.id,
        key: one.key,
        name: one.name,
        definition: one.definition,
        aliases: one.aliases,
        keywords: one.keywords,
        tags: one.tags,
        enabled: one.enabled,
        status: one.status,
        version: one.version,
        effectiveFrom: one.effectiveFrom,
        owner: one.owner,
        reviewNeeded: one.reviewNeeded,
        inputs: one.inputs.map((i) => ({
          alias: i.alias,
          fieldId: i.fieldId,
          path: `${i.datasourceName}.${i.tableName}.${i.fieldName}`,
          resolved: i.resolved,
          brokenReason: i.brokenReason,
        })),
      },
    };
  }

  const all = await loadAllDefinitions();
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 50;
  return {
    total: all.length,
    definitions: all.slice(offset, offset + limit).map((d) => ({
      id: d.id,
      key: d.key,
      name: d.name,
      status: d.status,
      enabled: d.enabled,
      reviewNeeded: d.reviewNeeded,
      summary: d.definition.replace(/\s+/g, " ").slice(0, 160),
      inputs: d.inputs.map((i) => ({
        alias: i.alias,
        path: `${i.datasourceName}.${i.tableName}.${i.fieldName}`,
        resolved: i.resolved,
      })),
      brokenInputs: d.inputs.filter((i) => !i.resolved).length,
    })),
    hasMore: all.length > offset + limit,
  };
}

/** 本轮草稿：提交前自检，避免模型「以为已经提交」 */
async function inspectDraft(ctx: ToolContext) {
  if (!ctx.conversationId || !ctx.turnId) {
    return { draft: null, message: "当前上下文没有会话 / 轮次，无法查草稿" };
  }
  const row = await getDraftRowOfTurn(ctx.conversationId, ctx.turnId, ctx.user.id);
  if (!row) return { draft: null, message: "本轮还没有暂存任何变更" };
  const view = await getProposalView(row.id, ctx.user);
  return {
    draft: view
      ? {
          id: view.id,
          status: view.status,
          preview: view.preview,
          operations: view.operations.map((o) => ({ label: o.label, items: o.items.length, diffs: o.target?.diffs.length ?? 0 })),
        }
      : null,
  };
}

export const governInspectToolDescription =
  "**治理模式专用**的只读探查工具：看业务域、找数据源下的 schema、找表、批量找字段、批量读表结构。" +
  "与问数工具的关键差别：它**能看到已停用的表和字段**（问数工具看不到），并能告诉你每个数据源下有哪些 schema —— " +
  "用户说的「xx 库」到底是 datasource.name 还是 schemaName，用 view=\"domains\" 一看便知，不必猜也不必问。" +
  "view 怎么选：「帮我完善某个业务域」→ 先 domains 再 table_sample_meta；" +
  "「把某库某些字段取消召回」→ 先 domains 确认范围，再 columns（传 columnNames）；" +
  "改标签 → tags；改业务口径 → definitions（传 definitionId 读全文与绑定）；" +
  "改关联关系 → relations（按 objectIds 过滤，返回 edge / ON / 基数，delete 的 confirm 就是 edge）；" +
  "提交前自检 → draft。" +
  "需要表的 objectId / 列的 columnId 来做提案时，都用本工具取，**不要自己拼 id**；" +
  "业务口径的输入绑定要用 columns 视图里的 **fieldId**（完整 id），不是 columnId。" +
  "字段的 usedBy 列告诉你它被哪些配置引用（时间维度 / 粒度 / 默认筛选 / 业务口径 / 关联），停用前请先看它。";

export const governInspectTool = {
  name: "govern_inspect",
  description: governInspectToolDescription,
  input: governInspectInput,
  handler: governInspect,
};
