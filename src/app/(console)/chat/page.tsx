import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { datasources, objects, metrics, glossary } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { hasUsableModel } from "@/server/agent/conversation";
import { ChatWorkspace } from "./chat-workspace";

export const dynamic = "force-dynamic";

/**
 * 智能问数（会话式）
 *
 * 服务端只做准备数据：可用数据源（按授权过滤）、是否有模型、示例问题。
 * 执行由 `/api/conversations/turn` 的 SSE 完成，页面本身不跑 Agent。
 */
export default async function ChatPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; ds?: string; c?: string }>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "ask:use")) redirect("/");

  const { q, ds, c } = await searchParams;
  const dsRows = await db.select().from(datasources);
  const sources: { id: string; name: string; type: string; status: string; tables: number; accessible: boolean }[] = [];
  for (const d of dsRows) {
    const plan = await accessPlanFor(user, d.id, { datasourceDefaultScopeId: d.defaultScopeId });
    const rows = await db.select({ name: objects.name, schema: objects.schemaName }).from(objects).where(eq(objects.datasourceId, d.id));
    const accessible = rows.filter((r) => tableAllowed(plan, `${r.schema}.${r.name}`, r.name)).length;
    sources.push({ id: d.id, name: d.name, type: d.type, status: d.status, tables: accessible, accessible: accessible > 0 });
  }

  const activeDs = ds && sources.some((s) => s.id === ds) ? ds : (sources.find((s) => s.accessible)?.id ?? sources[0]?.id ?? "");

  return (
    <ChatWorkspace
      sources={sources}
      hasModel={await hasUsableModel()}
      canManageModel={can(user, "model:write")}
      samples={await buildSamples(activeDs)}
      initialQuestion={q ?? ""}
      initialDatasourceId={activeDs}
      initialConversationId={c}
    />
  );
}

/**
 * 示例问题：来自**当前数据源真实有的资产**。
 *
 * 拿不到指标就不硬编「订单量 / 销售额」——那个库里没有，点进去只会得到「找不到」。
 */
async function buildSamples(datasourceId: string): Promise<{ q: string; tag: string }[]> {
  const out: { q: string; tag: string }[] = [];
  const certifiedMetrics = await db.select().from(metrics).where(eq(metrics.status, "certified")).limit(20);
  for (const m of certifiedMetrics.slice(0, 2)) {
    out.push({ q: `${m.name}按业务维度分组对比，标出排名前 10`, tag: "指标" });
  }
  const rows = await db.select().from(objects).where(eq(objects.datasourceId, datasourceId)).limit(60);
  const table = rows.find((t) => t.certified === 1) ?? rows[0];
  if (table) {
    out.push({ q: `${table.name} 这张表有多少行？`, tag: "探查" });
    out.push({ q: `${table.name} 有哪些字段、分别是什么含义？`, tag: "结构" });
  }
  if (rows.length > 0) {
    const big = [...rows].sort((a, b) => (b.rowCount ?? 0) - (a.rowCount ?? 0))[0];
    out.push({ q: `这个数据源里有哪些表，规模如何？重点看看 ${big.name} 的分布`, tag: "画像" });
  }
  // 术语只承载解释、不再承载「对应哪些表」（绑定不参与召回），示例问题改为让模型解释概念
  const terms = await db.select().from(glossary).limit(1);
  for (const t of terms) out.push({ q: `「${t.term}」是什么意思？在这个库里怎么理解？`, tag: "术语" });
  return out.slice(0, 5);
}
