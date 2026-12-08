import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { domains, objects } from "@/server/db/schema";
import { can, getSessionUser } from "@/server/auth";
import { parseJson } from "@/lib/utils";
import { DomainManager } from "./domain-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "catalog:read")) redirect("/");

  const [domList, objs] = await Promise.all([
    db.select().from(domains).orderBy(domains.sortOrder, domains.name),
    db.select({ id: objects.id, domainId: objects.domainId }).from(objects),
  ]);

  /**
   * 表数按**全部表**统计（不过滤召回与授权）。
   * 这是治理页，要回答的是「这个域治理到什么程度」，而不是「我能问几张表」——
   * 后者是 list_datasources 域地图的口径，两者刻意不同。
   */
  const countByDomain = new Map<string, number>();
  let unclassified = 0;
  for (const o of objs) {
    if (!o.domainId) {
      unclassified++;
      continue;
    }
    countByDomain.set(o.domainId, (countByDomain.get(o.domainId) ?? 0) + 1);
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
    />
  );
}
