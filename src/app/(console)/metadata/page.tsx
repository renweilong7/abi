import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { datasources, objects, columns, semanticTables } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { buildAccessPlan, loadGrantsFor, loadScopeRows, tableAllowed, type AccessPlan } from "@/server/policy/access";
import { parseJson } from "@/lib/utils";
import { loadFieldTags, tableDomains } from "@/server/govern/field-assets";
import { MetadataHome } from "./metadata-client";

export const dynamic = "force-dynamic";

/**
 * 元数据配置入口（跨数据源）
 *
 * 定位：**治理待办视图**，而不是数据源运维。
 *   - 数据源页（/sources）管接入、连接、扫描
 *   - 本页管「哪些表的元数据还没配好」——跨所有已授权数据源汇总
 *
 * 权限：逐个数据源按用户的实际授权过滤，未授权的表既不统计也不展示。
 * 性能：grants / scopes 只读一次，用 buildAccessPlan 批量构建 access plan，避免 N+1。
 */
export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "catalog:read") && !can(user, "catalog:write") && !can(user, "source:read")) redirect("/");

  const [dsList, allObjects, semTables] = await Promise.all([
    db.select().from(datasources),
    db.select().from(objects).where(eq(objects.missing, 0)),
    db.select().from(semanticTables),
  ]);

  // 一次性载入授权基料，按数据源构建 plan（纯函数，无额外查询）
  const [grants, scopeRows] = await Promise.all([loadGrantsFor(user), loadScopeRows()]);
  const plans = new Map<string, AccessPlan>();
  for (const d of dsList) {
    plans.set(d.id, buildAccessPlan(grants, d.id, scopeRows, user.isAdmin, d.defaultScopeId));
  }

  const visibleObjects = allObjects.filter((o) => {
    const plan = plans.get(o.datasourceId);
    return plan ? tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name) : false;
  });
  const visibleIds = visibleObjects.map((o) => o.id);

  const cols = visibleIds.length ? await db.select().from(columns).where(inArray(columns.objectId, visibleIds)) : [];
  const tagList = await loadFieldTags();
  const tagMap = new Map(tagList.map((t) => [t.key, t]));
  const semObjects = new Set(semTables.map((s) => s.objectId));

  const colsByObject = new Map<string, typeof cols>();
  for (const c of cols) {
    const arr = colsByObject.get(c.objectId) ?? [];
    arr.push(c);
    colsByObject.set(c.objectId, arr);
  }

  // 逐表统计"待办"：按表汇总已配置/未配置的字段数
  const tablesByDs = new Map<string, typeof visibleObjects>();
  for (const o of visibleObjects) {
    const arr = tablesByDs.get(o.datasourceId) ?? [];
    arr.push(o);
    tablesByDs.set(o.datasourceId, arr);
  }

  const items = dsList
    .map((d) => {
      const objs = tablesByDs.get(d.id) ?? [];
      if (objs.length === 0) return null;

      let totalColumns = 0;
      let aliasDone = 0;
      let kwDone = 0;
      let tagDone = 0;
      let configuredColumns = 0;
      const pendingTables: {
        id: string;
        schema: string;
        name: string;
        displayName: string;
        domains: string[];
        inSemanticLayer: boolean;
        certified: boolean;
        columns: number;
        pending: number;
        configured: number;
      }[] = [];

      for (const o of objs) {
        const objCols = colsByObject.get(o.id) ?? [];
        const domains = tableDomains(
          objCols.map((c) => ({ enabled: c.enabled === 1, tags: parseJson<string[]>(c.tags, []) })),
          tagMap,
        );
        let pend = 0;
        let conf = 0;
        for (const c of objCols) {
          totalColumns++;
          const a = parseJson<string[]>(c.aliases, []).length > 0;
          const k = parseJson<string[]>(c.keywords, []).length > 0;
          const t = parseJson<string[]>(c.tags, []).length > 0;
          if (a) aliasDone++;
          if (k) kwDone++;
          if (t) tagDone++;
          if (a || k || t) {
            conf++;
            configuredColumns++;
          } else {
            pend++;
          }
        }
        pendingTables.push({
          id: o.id,
          schema: o.schemaName,
          name: o.name,
          displayName: o.displayName,
          domains,
          inSemanticLayer: semObjects.has(o.id),
          certified: o.certified === 1,
          columns: objCols.length,
          pending: pend,
          configured: conf,
        });
      }

      // 待办排序：待配置字段多的排前面（治理优先级）
      pendingTables.sort((a, b) => b.pending - a.pending || b.columns - a.columns || a.name.localeCompare(b.name));

      return {
        id: d.id,
        name: d.name,
        type: d.type,
        status: d.status,
        lastScanAt: d.lastScanAt,
        tables: pendingTables.length,
        totalColumns,
        configuredColumns,
        aliasDone,
        kwDone,
        tagDone,
        pendingTables,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    // 数据源排序：待办总字段多的排前面
    .sort((a, b) => {
      const pa = a.pendingTables.reduce((n, t) => n + t.pending, 0);
      const pb = b.pendingTables.reduce((n, t) => n + t.pending, 0);
      return pb - pa;
    });

  const deniedDs = dsList.length - items.length;

  return <MetadataHome canWrite={can(user, "catalog:write")} items={items} deniedDatasources={deniedDs} />;
}
