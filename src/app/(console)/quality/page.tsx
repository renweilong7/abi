import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { qualityRules, qualityResults, datasources } from "@/server/db/schema";
import { desc, inArray } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { QualityPage } from "./quality-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "quality:read")) redirect("/");

  const [rules, dss] = await Promise.all([db.select().from(qualityRules), db.select().from(datasources)]);
  const ids = rules.map((r) => r.id);
  const results = ids.length
    ? await db.select().from(qualityResults).where(inArray(qualityResults.ruleId, ids)).orderBy(desc(qualityResults.runAt)).limit(500)
    : [];
  const dsName = new Map(dss.map((d) => [d.id, d.name]));

  const latest = new Map<string, (typeof results)[number]>();
  for (const r of results) if (!latest.has(r.ruleId)) latest.set(r.ruleId, r);

  return (
    <QualityPage
      canWrite={can(user, "quality:write")}
      sources={dss.map((d) => ({ id: d.id, name: d.name }))}
      items={rules.map((r) => {
        const l = latest.get(r.id);
        return {
          id: r.id,
          name: r.name,
          datasourceId: r.datasourceId,
          datasourceName: dsName.get(r.datasourceId) ?? "",
          schemaName: r.schemaName,
          tableName: r.tableName,
          columnName: r.columnName,
          dimension: r.dimension,
          type: r.type,
          threshold: r.threshold,
          expression: r.expression,
          severity: r.severity,
          enabled: r.enabled === 1,
          schedule: r.schedule,
          lastResult: l
            ? { status: l.status, metricValue: l.metricValue, message: l.message, runAt: l.runAt, durationMs: l.durationMs, sql: l.sqlText }
            : null,
        };
      })}
      history={results.slice(0, 60).map((r) => ({
        id: r.id,
        ruleId: r.ruleId,
        status: r.status,
        message: r.message,
        runAt: r.runAt,
        ruleName: rules.find((x) => x.id === r.ruleId)?.name ?? "",
      }))}
    />
  );
}
