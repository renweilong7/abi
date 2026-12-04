import { redirect } from "next/navigation";
import { can, getSessionUser } from "@/server/auth";
import { db } from "@/server/db";
import { datasources, objects, columns, semanticTables, metrics } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { SourcesPage } from "./sources-tree-client";
import { parseJson } from "@/lib/utils";
import { buildAccessPlan, loadGrantsFor, loadScopeRows, tableAllowed, type AccessPlan } from "@/server/policy/access";
import { domainSummaryForMany } from "@/server/govern/field-assets";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "source:read")) redirect("/");

  const list = await db.select().from(datasources);

  // 数据授权：grants / scopes 只读一次，按数据源批量构建 plan（纯函数，无 N+1）
  const [grants, scopeRows] = await Promise.all([loadGrantsFor(user), loadScopeRows()]);
  const plans = new Map<string, AccessPlan>();
  for (const d of list) {
    plans.set(d.id, buildAccessPlan(grants, d.id, scopeRows, user.isAdmin, d.defaultScopeId));
  }
  const canSeeObject = (o: { datasourceId: string; schemaName: string; name: string }) => {
    const plan = plans.get(o.datasourceId);
    return plan ? tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name) : false;
  };

  // 表清单必须按授权过滤：未授权的表，其表名 / 注释本身也是敏感信息，
  // 不能只在点进去时才拦（那样等于把结构泄露给了无权用户）。
  const allObjs = await db.select().from(objects).where(eq(objects.missing, 0));
  const objs = allObjs.filter(canSeeObject);
  /** 业务域：由列标签单向推导（与 browse_catalog / search_assets 同口径） */
  const domainsOf = await domainSummaryForMany(objs.map((o) => o.id));
  // 授权过滤掉的表数：只用于区分「真的没表」与「无权查看」两种空态
  const hiddenByDs = new Map<string, number>();
  for (const o of allObjs) {
    if (canSeeObject(o)) continue;
    hiddenByDs.set(o.datasourceId, (hiddenByDs.get(o.datasourceId) ?? 0) + 1);
  }
  const visibleIds = new Set(objs.map((o) => o.id));

  const allCols = (await db.select({ objectId: columns.objectId, classification: columns.classification }).from(columns)).filter((c) =>
    visibleIds.has(c.objectId),
  );
  const colInfo = new Map<string, { n: number; sensitive: number }>();
  for (const c of allCols) {
    const cur = colInfo.get(c.objectId) ?? { n: 0, sensitive: 0 };
    cur.n++;
    if (c.classification !== "none") cur.sensitive++;
    colInfo.set(c.objectId, cur);
  }
  const semRows = await db.select().from(semanticTables).then((r) => r.filter((x) => visibleIds.has(x.objectId)));
  const metricRows = await db.select().from(metrics);
  const metricBySem = new Map<string, number>();
  for (const m of metricRows) if (m.semanticTableId) metricBySem.set(m.semanticTableId, (metricBySem.get(m.semanticTableId) ?? 0) + 1);

  // 表数 / 字段数按「可见表」重算，避免用统计数字泄露不可见数据源的规模
  const tableCount = new Map<string, number>();
  const fieldCount = new Map<string, number>();
  for (const o of objs) {
    tableCount.set(o.datasourceId, (tableCount.get(o.datasourceId) ?? 0) + 1);
    fieldCount.set(o.datasourceId, (fieldCount.get(o.datasourceId) ?? 0) + (colInfo.get(o.id)?.n ?? 0));
  }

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
      configured: Boolean(o.displayName || o.description || o.timeDimension || o.certified || st),
      columns: colInfo.get(o.id)?.n ?? 0,
      sensitive: colInfo.get(o.id)?.sensitive ?? 0,
      metrics: st ? metricBySem.get(st.id) ?? 0 : 0,
      inSemantic: Boolean(st),
      domain: (domainsOf.get(o.id) ?? [])[0] ?? "",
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
          tables: tableCount.get(d.id) ?? 0,
          hiddenTables: hiddenByDs.get(d.id) ?? 0,
          columns: fieldCount.get(d.id) ?? 0,
          tree,
        };
      })}
    />
  );
}
