import { redirect, notFound } from "next/navigation";
import { db } from "@/server/db";
import { datasources, objects, semanticTables } from "@/server/db/schema";
import { metricsCountByObject } from "@/server/fields/store";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { and, eq, inArray } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { parseJson } from "@/lib/utils";
import { domainSummaryForMany } from "@/server/govern/field-assets";
import { DatasourceDetail } from "./detail-client";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "source:read") && !can(user, "catalog:read")) redirect("/");

  const { id } = await params;
  const [ds] = await db.select().from(datasources).where(eq(datasources.id, id)).limit(1);
  if (!ds) notFound();

  // 可见表：管理员/治理编辑可见全部，普通用户按数据集授权
  const plan = await accessPlanFor(user, ds.id, { datasourceDefaultScopeId: ds.defaultScopeId });
  const seeAll = user.isAdmin || can(user, "catalog:write");
  const allObjects = await db.select().from(objects).where(and(eq(objects.datasourceId, ds.id), eq(objects.missing, 0)));
  const visibleObjects = allObjects.filter((o) => seeAll || tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name));
  const visibleIds = new Set(visibleObjects.map((o) => o.id));
  /** 业务域：由列标签单向推导（与 browse_catalog / search_assets 同口径） */
  const domainsOf = await domainSummaryForMany(visibleObjects.map((o) => o.id));

  const cols = await loadColumnsOfObjects([...visibleIds]);
  const colCount = new Map<string, { n: number; sensitive: number }>();
  for (const c of cols) {
    const cur = colCount.get(c.objectId) ?? { n: 0, sensitive: 0 };
    cur.n++;
    if (c.classification !== "none") cur.sensitive++;
    colCount.set(c.objectId, cur);
  }


  const sem = await db.select().from(semanticTables).where(eq(semanticTables.datasourceId, ds.id));
  const semObjects = new Set(sem.map((s) => s.objectId));
  /** 每张表涉及多少个指标（按指标的输入字段反推，跨表指标各计一次） */
  const metricCount = await metricsCountByObject();

  const cfg = parseJson<Record<string, unknown>>(ds.config, {});

  return (
    <DatasourceDetail
      canAsk={can(user, "ask:use")}
      canScan={can(user, "scan:run")}
      datasource={{
        id: ds.id,
        name: ds.name,
        type: ds.type,
        description: ds.description,
        status: ds.status,
        statusMessage: ds.statusMessage,
        lastScanAt: ds.lastScanAt,
        host: String(cfg.host ?? ""),
        port: Number(cfg.port ?? 0),
        database: String(cfg.database ?? ""),
        scopes: plan.scope.scopes.map((s) => s.name),
        unrestricted: seeAll,
      }}
      tables={visibleObjects.map((o) => ({
        id: o.id,
        schema: o.schemaName,
        name: o.name,
        kind: o.kind,
        displayName: o.displayName,
        comment: o.comment,
        description: o.description,
        domain: (domainsOf.get(o.id) ?? []).join("、"),
        certified: o.certified === 1,
        rowCount: o.rowCount,
        timeDimension: o.timeDimension,
        columnCount: colCount.get(o.id)?.n ?? 0,
        sensitiveColumns: colCount.get(o.id)?.sensitive ?? 0,
        metricCount: metricCount.get(o.id) ?? 0,
        inSemanticLayer: semObjects.has(o.id),
      }))}
      totalTables={allObjects.length}
    />
  );
}
