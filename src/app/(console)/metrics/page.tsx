import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { metrics, semanticTables, objects, datasources } from "@/server/db/schema";
import { can, getSessionUser } from "@/server/auth";
import { parseJson } from "@/lib/utils";
import { MetricsPage } from "./metrics-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "metric:read")) redirect("/");

  const [rows, sem, objs, dss] = await Promise.all([
    db.select().from(metrics),
    db.select().from(semanticTables),
    db.select().from(objects),
    db.select().from(datasources),
  ]);
  const objById = new Map(objs.map((o) => [o.id, o]));
  const dsName = new Map(dss.map((d) => [d.id, d.name]));
  const semById = new Map(sem.map((s) => [s.id, s]));

  return (
    <MetricsPage
      canWrite={can(user, "metric:write")}
      items={rows
        .map((m) => {
          const s = m.semanticTableId ? semById.get(m.semanticTableId) : undefined;
          const o = s ? objById.get(s.objectId) : undefined;
          return {
            id: m.id,
            code: m.code,
            name: m.name,
            synonyms: parseJson<string[]>(m.synonyms, []),
            description: m.description,
            folder: m.folder,
            agg: m.agg,
            expression: m.expression,
            format: m.format,
            unit: m.unit,
            semanticTableId: m.semanticTableId,
            metricColumn: m.metricColumn,
            extraFilter: m.extraFilter,
            owner: m.owner,
            status: m.status as "draft" | "certified" | "deprecated",
            tableName: o?.name ?? "",
            tableDisplay: o?.displayName ?? "",
            datasourceName: o ? dsName.get(o.datasourceId) ?? "" : "",
          };
        })
        .sort((a, b) => (a.folder + a.name).localeCompare(b.folder + b.name, "zh"))}
      semanticTables={sem.map((s) => {
        const o = objById.get(s.objectId);
        return {
          id: s.id,
          name: s.name,
          tableName: o?.name ?? "",
          datasourceName: dsName.get(s.datasourceId) ?? "",
        };
      })}
    />
  );
}
