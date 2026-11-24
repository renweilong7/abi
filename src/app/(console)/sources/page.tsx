import { redirect } from "next/navigation";
import { can, getSessionUser } from "@/server/auth";
import { db } from "@/server/db";
import { datasources, objects, columns, semanticTables, metrics } from "@/server/db/schema";
import { desc, eq, sql } from "drizzle-orm";
import { SourcesPage } from "./sources-tree-client";
import { parseJson } from "@/lib/utils";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "source:read")) redirect("/");

  const list = await db.select().from(datasources);
  const counts = await db
    .select({ datasourceId: objects.datasourceId, c: sql<number>`count(*)` })
    .from(objects)
    .where(eq(objects.missing, 0))
    .groupBy(objects.datasourceId);
  const colCounts = await db
    .select({ datasourceId: objects.datasourceId, c: sql<number>`count(*)` })
    .from(columns)
    .innerJoin(objects, eq(objects.id, columns.objectId))
    .groupBy(objects.datasourceId);
  // 库 → 表 树，附带每张表的元数据配置状态
  const objs = await db.select().from(objects).where(eq(objects.missing, 0));
  const allCols = await db.select({ objectId: columns.objectId, classification: columns.classification }).from(columns);
  const colInfo = new Map<string, { n: number; sensitive: number }>();
  for (const c of allCols) {
    const cur = colInfo.get(c.objectId) ?? { n: 0, sensitive: 0 };
    cur.n++;
    if (c.classification !== "none") cur.sensitive++;
    colInfo.set(c.objectId, cur);
  }
  const semRows = await db.select().from(semanticTables);
  const metricRows = await db.select().from(metrics);
  const metricBySem = new Map<string, number>();
  for (const m of metricRows) if (m.semanticTableId) metricBySem.set(m.semanticTableId, (metricBySem.get(m.semanticTableId) ?? 0) + 1);

  const treeByDs = new Map<
    string,
    {
      schema: string;
      tables: {
        id: string;
        name: string;
        displayName: string;
        comment: string;
        configured: boolean;
        columns: number;
        sensitive: number;
        metrics: number;
        inSemantic: boolean;
        domain: string;
      }[];
    }[]
  >();
  for (const o of objs) {
    const arr = treeByDs.get(o.datasourceId) ?? [];
    let lib = arr.find((x) => x.schema === o.schemaName);
    if (!lib) {
      lib = { schema: o.schemaName, tables: [] };
      arr.push(lib);
      treeByDs.set(o.datasourceId, arr);
    }
    const st = semRows.find((x) => x.objectId === o.id);
    lib.tables.push({
      id: o.id,
      name: o.name,
      displayName: o.displayName,
      comment: o.comment || o.description,
      configured: Boolean(o.displayName || o.description || o.domain || o.timeDimension || o.certified || st),
      columns: colInfo.get(o.id)?.n ?? 0,
      sensitive: colInfo.get(o.id)?.sensitive ?? 0,
      metrics: st ? metricBySem.get(st.id) ?? 0 : 0,
      inSemantic: Boolean(st),
      domain: o.domain,
    });
  }
  for (const arr of treeByDs.values()) {
    arr.sort((a, b) => a.schema.localeCompare(b.schema));
    for (const lib of arr) lib.tables.sort((a, b) => a.name.localeCompare(b.name));
  }

  return (
    <SourcesPage
      canWrite={can(user, "source:write")}
      canScan={can(user, "scan:run")}
      sources={list.map((d) => {
        const cfg = parseJson<Record<string, unknown>>(d.config, {});
        const tree = treeByDs.get(d.id) ?? [];
        return {
          id: d.id,
          name: d.name,
          type: d.type,
          description: d.description,
          status: d.status,
          statusMessage: d.statusMessage,
          lastScanAt: d.lastScanAt,
          host: String(cfg.host ?? ""),
          port: Number(cfg.port ?? 0),
          database: String(cfg.database ?? ""),
          tables: tree.reduce((acc, l) => acc + l.tables.length, 0),
          columns: colCounts.find((c) => c.datasourceId === d.id)?.c ?? 0,
          tree,
        };
      })}
    />
  );
}
