import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { queryRuns, users, datasources, conversations } from "@/server/db/schema";
import { desc, and, eq, gte, isNull, notInArray, or } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { parseJson } from "@/lib/utils";
import { HistoryPage } from "./history-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "audit:read")) redirect("/");

  const since = Math.floor(Date.now() / 1000) - 30 * 86400;
  /**
   * 建图对话里 Agent 也会用 execute_sql 探查数据，但那不是「问数」。
   * 它们的 query_runs 仍保留供排障，但不进入问数记录/统计。
   */
  const chartConversations = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.mode, "chart"));
  const chartConvIds = chartConversations.map((c) => c.id);
  const notChartRun = chartConvIds.length
    ? or(isNull(queryRuns.conversationId), notInArray(queryRuns.conversationId, chartConvIds))
    : undefined;

  const conds = [gte(queryRuns.createdAt, since)];
  if (!user.isAdmin) conds.push(eq(queryRuns.userId, user.id));
  if (notChartRun) conds.push(notChartRun);
  const [runs, us, dss] = await Promise.all([
    db.select().from(queryRuns).where(and(...conds)).orderBy(desc(queryRuns.createdAt)).limit(200),
    db.select().from(users),
    db.select().from(datasources),
  ]);
  const uName = new Map(us.map((u) => [u.id, u.name]));
  const dName = new Map(dss.map((d) => [d.id, d.name]));

  const allConds = [];
  if (!user.isAdmin) allConds.push(eq(queryRuns.userId, user.id));
  if (notChartRun) allConds.push(notChartRun);
  const all = await db.select().from(queryRuns).where(allConds.length ? and(...allConds) : undefined);

  return (
    <HistoryPage
      isAdmin={user.isAdmin}
      canAudit={can(user, "audit:read")}
      items={runs.map((r) => ({
        id: r.id,
        question: r.question,
        status: r.status,
        sql: r.sqlText,
        guardedSql: r.guardedSql,
        rowCount: r.rowCount,
        durationMs: r.durationMs,
        tokens: r.tokens,
        errorMessage: r.errorMessage,
        createdAt: r.createdAt,
        userName: uName.get(r.userId) ?? "",
        datasourceName: r.datasourceId ? dName.get(r.datasourceId) ?? "" : "",
        context: parseJson<{ metrics?: { name: string }[]; tables?: { name: string }[]; notes?: string[] }>(r.contextUsed, {}),
      }))}
      stats={{
        total: all.length,
        success: all.filter((r) => r.status === "success").length,
        blocked: all.filter((r) => r.status === "blocked").length,
        error: all.filter((r) => r.status === "error").length,
        avgMs: all.length ? Math.round(all.reduce((s, r) => s + r.durationMs, 0) / all.length) : 0,
        tokens: all.reduce((s, r) => s + r.tokens, 0),
      }}
    />
  );
}
