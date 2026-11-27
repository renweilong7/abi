import { redirect, notFound } from "next/navigation";
import { db } from "@/server/db";
import { datasources, objects, columns, glossary, metrics, qualityRules, qualityResults, semanticTables, semanticTerms } from "@/server/db/schema";
import { and, desc, eq, inArray } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { parseJson } from "@/lib/utils";
import { loadFieldTags, tableDomains } from "@/server/govern/field-assets";
import { normalizeDefaultFilter } from "@/server/govern/default-filter";
import { FieldsConfig } from "./config-client";

export const dynamic = "force-dynamic";

/**
 * 元数据配置（左树右表单）
 *
 * 这是**取代**原「表详情 → 字段与治理信息」页的唯一配置入口：
 *   左：数据源全量「表 + 字段」两层树（不折叠）+ 配置进度
 *   右：选中表 / 字段的全部治理配置
 *
 * 覆盖原表详情页的所有配置项：
 *   表级：中文名、描述、敏感级别、负责人、认证、时间维度、问数召回、关联关系、关联指标、关联术语、样例数据
 *   字段级：中文名、注释、语义类型、业务角色、敏感分类、启用开关、别名、关键词、标签
 *   列表：质量规则（增删改执行）、同义词（增删）
 *
 * 业务域为**单向推导**（列标签 domain 并集），表级只读；objects.domain 仅作历史值展示。
 */
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ datasourceId: string }>;
  searchParams: Promise<{ table?: string; column?: string }>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "source:read") && !can(user, "catalog:read") && !can(user, "catalog:write")) redirect("/");

  const { datasourceId: dsId } = await params;
  const { table: focusTableId, column: focusColumnId } = await searchParams;
  const [ds] = await db.select().from(datasources).where(eq(datasources.id, dsId)).limit(1);
  if (!ds) notFound();

  const plan = await accessPlanFor(user, dsId, { datasourceDefaultScopeId: ds.defaultScopeId });
  const seeAll = user.isAdmin || can(user, "catalog:write");

  const allObjects = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, dsId), eq(objects.missing, 0)))
    .orderBy(objects.schemaName, objects.name);
  const visible = allObjects.filter((o) => seeAll || tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name));
  const visibleIds = visible.map((o) => o.id);

  const [cols, semTables, termRows, ruleRows, glos] = await Promise.all([
    visibleIds.length ? db.select().from(columns).where(inArray(columns.objectId, visibleIds)).orderBy(columns.position) : Promise.resolve([]),
    db.select().from(semanticTables).where(eq(semanticTables.datasourceId, dsId)),
    db.select().from(semanticTerms).where(eq(semanticTerms.datasourceId, dsId)),
    db.select().from(qualityRules).where(eq(qualityRules.datasourceId, dsId)),
    db.select().from(glossary),
  ]);

  const semByObject = new Map(semTables.map((s) => [s.objectId, s]));
  const semIds = semTables.map((s) => s.id);
  const metricRows = semIds.length ? await db.select().from(metrics).where(inArray(metrics.semanticTableId, semIds)) : [];

  // 质量规则的最近一次结果
  const results = ruleRows.length ? await db.select().from(qualityResults).where(inArray(qualityResults.ruleId, ruleRows.map((r) => r.id))).orderBy(desc(qualityResults.runAt)) : [];
  const latest = new Map<string, (typeof results)[number]>();
  for (const r of results) if (!latest.has(r.ruleId)) latest.set(r.ruleId, r);

  const tagList = await loadFieldTags();
  const tagMap = new Map(tagList.map((t) => [t.key, t]));

  const colsByObject = new Map<string, typeof cols>();
  for (const c of cols) {
    const arr = colsByObject.get(c.objectId) ?? [];
    arr.push(c);
    colsByObject.set(c.objectId, arr);
  }

  const metricByObject = new Map<string, typeof metricRows>();
  for (const m of metricRows) {
    const s = semTables.find((x) => x.id === m.semanticTableId);
    if (!s) continue;
    const arr = metricByObject.get(s.objectId) ?? [];
    arr.push(m);
    metricByObject.set(s.objectId, arr);
  }

  const ruleByTable = new Map<string, typeof ruleRows>();
  for (const r of ruleRows) {
    // 按 库.表 匹配到 object
    const obj = visible.find((o) => o.name === r.tableName && (!r.schemaName || r.schemaName === o.schemaName || r.schemaName === "main"));
    if (!obj) continue;
    const arr = ruleByTable.get(obj.id) ?? [];
    arr.push(r);
    ruleByTable.set(obj.id, arr);
  }

  const dsName = ds.name;
  const cfg = parseJson<Record<string, unknown>>(ds.config, {});

  return (
    <FieldsConfig
      canWrite={can(user, "catalog:write")}
      canAsk={can(user, "ask:use")}
      canSyncFk={can(user, "scan:run")}
      datasource={{ id: ds.id, name: dsName, type: ds.type, schema: String(cfg.database ?? "").trim() }}
      tagOptions={tagList}
      focus={{ tableId: focusTableId, columnId: focusColumnId }}
      tableScopes={plan.scope.scopes.map((s) => s.name)}
      scopeUnrestricted={seeAll}
      tables={visible.map((o) => {
        const objCols = colsByObject.get(o.id) ?? [];
        const domains = tableDomains(
          objCols.map((c) => ({ enabled: c.enabled === 1, tags: parseJson<string[]>(c.tags, []) })),
          tagMap,
        );
        const sem = semByObject.get(o.id);
        const tc = sem ? parseJson<{ showColumns?: string[] }>(sem.config, {}) : {};
        return {
          id: o.id,
          schema: o.schemaName,
          name: o.name,
          kind: o.kind,
          displayName: o.displayName,
          comment: o.comment,
          description: o.description,
          owner: o.owner,
          sensitivity: o.sensitivity,
          certified: o.certified === 1,
          rowCount: o.rowCount,
          sizeBytes: o.sizeBytes,
          lastSyncedAt: o.lastSyncedAt,
          timeDimension: o.timeDimension,
          // 表级默认筛选：下游使用这张表时必须带上的条件
          defaultFilter: normalizeDefaultFilter(o.defaultFilter),
          domains,
          historicalDomain: o.domain,
          inSemanticLayer: Boolean(sem),
          showColumnsCount: tc.showColumns?.length ?? 0,
          columns: objCols.map((c) => ({
            id: c.id,
            name: c.name,
            dataType: c.dataType,
            semanticType: c.semanticType,
            role: c.role,
            enabled: c.enabled === 1,
            comment: c.comment,
            displayName: c.displayName,
            classification: c.classification,
            isPk: c.isPk === 1,
            isNullable: c.isNullable === 1,
            stats: parseJson<Record<string, unknown>>(c.stats, {}),
            aliases: parseJson<string[]>(c.aliases, []),
            keywords: parseJson<string[]>(c.keywords, []),
            tags: parseJson<string[]>(c.tags, []),
          })),
          metrics: (metricByObject.get(o.id) ?? []).map((m) => ({
            id: m.id,
            code: m.code,
            name: m.name,
            agg: m.agg,
            metricColumn: m.metricColumn,
            status: m.status,
            unit: m.unit,
          })),
          terms: glos
            .filter((g) => parseJson<{ object: string }[]>(g.bindings, []).some((b) => b.object === o.name || b.object === `${o.schemaName}.${o.name}`))
            .map((g) => ({ id: g.id, term: g.term, definition: g.definition, status: g.status })),
          synonyms: termRows
            .filter((t) => (t.targetType === "table" ? t.targetRef === o.id : t.targetType === "column" && t.targetRef.startsWith(`${o.id}.`)))
            .map((t) => ({ id: t.id, term: t.term, targetType: t.targetType, targetRef: t.targetRef })),
          quality: (ruleByTable.get(o.id) ?? []).map((r) => ({
            id: r.id,
            name: r.name,
            columnName: r.columnName,
            dimension: r.dimension,
            type: r.type,
            threshold: r.threshold,
            expression: r.expression,
            severity: r.severity,
            enabled: r.enabled === 1,
            schedule: r.schedule,
            lastResult: latest.get(r.id)
              ? {
                  status: latest.get(r.id)!.status,
                  metricValue: latest.get(r.id)!.metricValue,
                  message: latest.get(r.id)!.message,
                  runAt: latest.get(r.id)!.runAt,
                }
              : null,
          })),
        };
      })}
    />
  );
}
