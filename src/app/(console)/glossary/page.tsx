import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { glossary, objects, datasources, metrics } from "@/server/db/schema";
import { can, getSessionUser } from "@/server/auth";
import { parseJson } from "@/lib/utils";
import { GlossaryPage } from "./glossary-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "glossary:read")) redirect("/");

  const [rows, objs, dss, mets] = await Promise.all([
    db.select().from(glossary),
    db.select().from(objects),
    db.select().from(datasources),
    db.select().from(metrics),
  ]);
  const dsName = new Map(dss.map((d) => [d.id, d.name]));
  const objByKey = new Map<string, (typeof objs)[number]>();
  for (const o of objs) {
    objByKey.set(o.name, o);
    objByKey.set(`${o.schemaName}.${o.name}`, o);
  }

  const items = rows
    .map((g) => ({
      id: g.id,
      term: g.term,
      synonyms: parseJson<string[]>(g.synonyms, []),
      definition: g.definition,
      domain: g.domain,
      owner: g.owner,
      status: g.status as "draft" | "approved" | "deprecated",
      bindings: parseJson<{ datasourceId: string; object: string; column: string }[]>(g.bindings, []).map((b) => ({
        ...b,
        datasourceName: dsName.get(b.datasourceId) ?? "",
        objectId: objByKey.get(b.object)?.id ?? null,
      })),
    }))
    .sort((a, b) => a.term.localeCompare(b.term, "zh"));
  const tables = objs
    .filter((o) => !o.missing)
    .map((o) => ({ key: `${o.schemaName}.${o.name}`, name: o.name, displayName: o.displayName, datasourceId: o.datasourceId, datasourceName: dsName.get(o.datasourceId) ?? "" }));

  return (
    <GlossaryPage
      canWrite={can(user, "glossary:write")}
      items={items}
      tables={tables}
    />
  );
}
