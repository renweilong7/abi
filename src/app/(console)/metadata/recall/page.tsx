import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { loadDomains } from "@/server/govern/field-assets";
import { and, eq } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { RecallLabClient } from "./recall-client";

export const dynamic = "force-dynamic";

/**
 * 检索召回调试页
 *
 * 页面需要两类导航数据：可选的数据源（范围收窄）与业务域（范围过滤）。
 * 关键词召回由 `/api/recall` 转发给 **search_assets 工具本体**，
 * 这样调试结果与问数时完全一致（排序、IDF、域过滤、指标召回都一样）。
 */
export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "catalog:read") && !can(user, "ask:use")) redirect("/");

  const allSources = await db.select().from(datasources).orderBy(datasources.name);
  const list: { id: string; name: string; tableCount: number }[] = [];

  for (const ds of allSources) {
    const plan = await accessPlanFor(user, ds.id, { datasourceDefaultScopeId: ds.defaultScopeId });
    const seeAll = user.isAdmin || can(user, "catalog:write");
    const objs = await db
      .select()
      .from(objects)
      .where(and(eq(objects.datasourceId, ds.id), eq(objects.missing, 0)));
    const visible = objs.filter((o) => seeAll || tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name));
    // 一张表都看不到的数据源不出现在下拉里：选了也召回不到东西
    if (visible.length === 0) continue;
    list.push({ id: ds.id, name: ds.name, tableCount: visible.length });
  }

  /**
   * 业务域也是**范围过滤**（不是加分项）：调试页要能复现「限定域后召回变少」的行为，
   * 所以下拉里直接给 domain 的 id 与稳定 key（工具两者都接受）。
   */
  const domains = (await loadDomains(false)).map((d) => ({ id: d.id, key: d.key, name: d.name }));

  return <RecallLabClient datasources={list} domains={domains} />;
}
