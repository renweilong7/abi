import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { datasources, domains, objects } from "@/server/db/schema";
import { can, getSessionUser } from "@/server/auth";
import { parseJson } from "@/lib/utils";
import { DomainManager } from "./domain-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "catalog:read")) redirect("/");

  const [domList, objs, dsList] = await Promise.all([
    db.select().from(domains).orderBy(domains.sortOrder, domains.name),
    db.select({ id: objects.id, domainId: objects.domainId, datasourceId: objects.datasourceId }).from(objects),
    db.select({ id: datasources.id, name: datasources.name, defaultDomainId: datasources.defaultDomainId }).from(datasources),
  ]);
  const dsDefault = new Map(dsList.map((d) => [d.id, d.defaultDomainId]));

  /**
   * 表数按**全部表**统计（不过滤召回与授权）。
   * 这是治理页，要回答的是「这个域治理到什么程度」，而不是「我能问几张表」——
   * 后者是 list_datasources 域地图的口径，两者刻意不同。
   */
  const countByDomain = new Map<string, number>();
  let unclassified = 0;
  /** 按**生效域**计数：表自己的优先，否则跟随所属数据源的默认域 */
  for (const o of objs) {
    const effective = o.domainId || dsDefault.get(o.datasourceId) || "";
    if (!effective) {
      unclassified++;
      continue;
    }
    countByDomain.set(effective, (countByDomain.get(effective) ?? 0) + 1);
  }

  return (
    <DomainManager
      canWrite={can(user, "catalog:write")}
      domains={domList.map((d) => ({
        id: d.id,
        key: d.key,
        name: d.name,
        description: d.description,
        coreEntities: parseJson<string[]>(d.coreEntities, []),
        enabled: d.enabled === 1,
        sortOrder: d.sortOrder,
        tableCount: countByDomain.get(d.id) ?? 0,
      }))}
      unclassifiedTableCount={unclassified}
      totalTableCount={objs.length}
      datasourceDefaults={dsList.map((d) => ({ datasourceId: d.id, datasourceName: d.name, domainId: d.defaultDomainId }))}
    />
  );
}
