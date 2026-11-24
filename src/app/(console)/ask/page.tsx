import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { datasources, objects, metrics, glossary, modelConfigs } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { AskWorkspace } from "./ask-workspace";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { pickSampleQuestions } from "@/server/semantic/samples";

export const dynamic = "force-dynamic";

export default async function AskPage({ searchParams }: { searchParams: Promise<{ q?: string; ds?: string }> }) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "ask:use")) redirect("/");

  const { q, ds } = await searchParams;
  const dsRows = await db.select().from(datasources);
  const sources: { id: string; name: string; type: string; status: string; tables: number; accessible: boolean }[] = [];
  for (const d of dsRows) {
    const plan = await accessPlanFor(user, d.id, { datasourceDefaultScopeId: d.defaultScopeId });
    const rows = await db.select({ name: objects.name, schema: objects.schemaName }).from(objects).where(eq(objects.datasourceId, d.id));
    const accessible = rows.filter((r) => tableAllowed(plan, `${r.schema}.${r.name}`, r.name)).length;
    sources.push({
      id: d.id,
      name: d.name,
      type: d.type,
      status: d.status,
      tables: accessible,
      accessible: accessible > 0,
    });
  }

  const modelRows = await db.select().from(modelConfigs);
  const hasModel =
    modelRows.some((m) => m.isDefault === 1 && m.apiKey) ||
    modelRows.some((m) => m.apiKey) ||
    Boolean(process.env.ABI_LLM_BASE_URL || process.env.OPENAI_BASE_URL);

  const activeDs = ds && sources.some((s) => s.id === ds) ? ds : sources.find((s) => s.accessible)?.id ?? sources[0]?.id ?? "";
  const metricRows = await db.select().from(metrics).where(eq(metrics.status, "certified"));
  const terms = await db.select().from(glossary);
  const samples = pickSampleQuestions(metricRows.map((m) => m.name), terms.map((t) => t.term));

  return (
    <AskWorkspace
      user={{ id: user.id, name: user.name, isAdmin: user.isAdmin }}
      sources={sources}
      hasModel={hasModel}
      canManageModel={can(user, "model:write")}
      samples={samples}
      initialQuestion={q ?? ""}
      initialDatasourceId={activeDs}
    />
  );
}
