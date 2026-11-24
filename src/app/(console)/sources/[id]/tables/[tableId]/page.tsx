import { redirect } from "next/navigation";
import { notFound } from "next/navigation";
import { db } from "@/server/db";
import { objects, columns, datasources, metrics, glossary, semanticTables, semanticTerms, qualityRules, qualityResults } from "@/server/db/schema";
import { eq, desc, inArray } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { parseJson } from "@/lib/utils";
import { TableDetail } from "./table-client";

export const dynamic = "force-dynamic";

// 注意：外层路由是 /sources/[id]，本层使用 [tableId] 避免参数名冲突
export default async function Page({ params }: { params: Promise<{ id: string; tableId: string }> }) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const { tableId, id: dsId } = await params;

  const [obj] = await db.select().from(objects).where(eq(objects.id, tableId)).limit(1);
  if (!obj || obj.datasourceId !== dsId) notFound();
  const [ds] = await db.select().from(datasources).where(eq(datasources.id, obj.datasourceId)).limit(1);
  const plan = await accessPlanFor(user, obj.datasourceId, { datasourceDefaultScopeId: ds?.defaultScopeId });
  const allowed = user.isAdmin || can(user, "catalog:write") || tableAllowed(plan, `${obj.schemaName}.${obj.name}`, obj.name);
  if (!allowed) redirect(`/sources/${obj.datasourceId}`);

  const cols = await db.select().from(columns).where(eq(columns.objectId, tableId)).orderBy(columns.position);
  const sem = await db.select().from(semanticTables).where(eq(semanticTables.objectId, tableId));
  const met = sem.length ? await db.select().from(metrics).where(eq(metrics.semanticTableId, sem[0].id)) : [];
  const glos = await db.select().from(glossary);

  // 映射到本表 / 本表字段的同义词（原语义层功能）
  const termRows = await db.select().from(semanticTerms).where(eq(semanticTerms.datasourceId, obj.datasourceId));
  const colNames = new Set(cols.map((c) => c.name));
  const synonyms = termRows
    .filter((t) => {
      if (t.targetType === "table") return t.targetRef === obj.id;
      if (t.targetType === "column") return t.targetRef.startsWith(`${obj.id}.`) && colNames.has(t.targetRef.split(".")[1] ?? "");
      return false;
    })
    .map((t) => ({
      id: t.id,
      term: t.term,
      targetLabel: t.targetType === "table" ? "表" : "字段",
      detail: t.targetType === "table" ? obj.name : `${obj.name}.${t.targetRef.split(".")[1]}`,
    }));

  // 本表的质量规则 + 最近一次结果
  const ruleRows = (
    await db.select().from(qualityRules).where(eq(qualityRules.datasourceId, obj.datasourceId))
  ).filter((r) => r.tableName === obj.name);
  const results = ruleRows.length
    ? await db
        .select()
        .from(qualityResults)
        .where(inArray(qualityResults.ruleId, ruleRows.map((r) => r.id)))
        .orderBy(desc(qualityResults.runAt))
    : [];
  const latest = new Map<string, (typeof results)[number]>();
  for (const r of results) if (!latest.has(r.ruleId)) latest.set(r.ruleId, r);
  const maskRules = plan.scope.scopes.flatMap((s) => s.columnRules.filter((r) => r.datasourceId === obj.datasourceId));

  return (
    <TableDetail
      canWrite={can(user, "catalog:write")}
      canAsk={can(user, "ask:use")}
      canSyncFk={can(user, "scan:run")}
      object={{
        id: obj.id,
        datasourceId: obj.datasourceId,
        datasourceName: ds?.name ?? "",
        sourceType: ds?.type ?? "",
        schema: obj.schemaName,
        name: obj.name,
        kind: obj.kind,
        displayName: obj.displayName,
        comment: obj.comment,
        description: obj.description,
        domain: obj.domain,
        owner: obj.owner,
        sensitivity: obj.sensitivity,
        certified: obj.certified === 1,
        rowCount: obj.rowCount,
        sizeBytes: obj.sizeBytes,
        lastSyncedAt: obj.lastSyncedAt,
      }}
      columns={cols.map((c) => {
        const rule = maskRules.find((r) => r.column.toLowerCase() === c.name.toLowerCase());
        return {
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
          policy: rule ? rule.action : null,
        };
      })}
      metrics={met.map((m) => ({ id: m.id, code: m.code, name: m.name, agg: m.agg, metricColumn: m.metricColumn, status: m.status, unit: m.unit }))}
      glossary={glos
        .filter((g) => parseJson<{ object: string }[]>(g.bindings, []).some((b) => b.object === obj.name || b.object === `${obj.schemaName}.${obj.name}`))
        .map((g) => ({ id: g.id, term: g.term, definition: g.definition, status: g.status }))}
      inSemanticLayer={sem.length > 0}
      semanticConfig={sem.length ? { id: sem[0].id, enabled: sem[0].enabled === 1, timeDimension: obj.timeDimension } : null}
      tableConfig={{ timeDimension: obj.timeDimension, inSemanticLayer: sem.length > 0 }}
      glossaryAll={glos
        .filter((g) => parseJson<{ object: string }[]>(g.bindings, []).some((b) => b.object === obj.name || b.object === `${obj.schemaName}.${obj.name}`))
        .map((g) => ({
          id: g.id,
          term: g.term,
          definition: g.definition,
          status: g.status,
          synonyms: parseJson<string[]>(g.synonyms, []),
          columns: parseJson<{ object: string; column: string }[]>(g.bindings, [])
            .filter((b) => b.object === obj.name || b.object === `${obj.schemaName}.${obj.name}`)
            .map((b) => b.column)
            .filter(Boolean),
        }))}
      synonyms={synonyms}
      quality={ruleRows.map((r) => ({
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
      }))}
      scopes={plan.scope.scopes.map((s) => ({ name: s.name }))}
    />
  );
}
