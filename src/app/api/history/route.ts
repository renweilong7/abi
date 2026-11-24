import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { queryRuns, users, datasources, auditLogs } from "@/server/db/schema";
import { desc, eq, and, like, gte } from "drizzle-orm";
import { requirePermission } from "@/server/auth";
import { handle, fail } from "@/server/http";
import { parseJson } from "@/lib/utils";

/** 问数记录 + 审计日志（管理员可看全部，普通用户只看自己） */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("audit:read");
    const sp = new URL(req.url).searchParams;
    const what = sp.get("what") ?? "runs";
    const mine = sp.get("scope") === "mine" || !user.isAdmin;
    const limit = Math.min(Number(sp.get("limit") ?? 100), 500);
    const q = (sp.get("q") ?? "").trim();
    const days = Number(sp.get("days") ?? 0);
    const since = days > 0 ? Math.floor(Date.now() / 1000) - days * 86400 : 0;

    if (what === "audit") {
      if (!user.isAdmin) return fail(403, "仅管理员可查看审计日志");
      const rows = await db
        .select()
        .from(auditLogs)
        .where(q ? like(auditLogs.action, `%${q}%`) : undefined)
        .orderBy(desc(auditLogs.createdAt))
        .limit(limit);
      return Response.json(rows);
    }

    const conds = [];
    if (mine) conds.push(eq(queryRuns.userId, user.id));
    if (since) conds.push(gte(queryRuns.createdAt, since));
    if (q) conds.push(like(queryRuns.question, `%${q}%`));
    const rows = await db
      .select()
      .from(queryRuns)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(queryRuns.createdAt))
      .limit(limit);
    const us = await db.select().from(users);
    const ds = await db.select().from(datasources);
    const uName = new Map(us.map((u) => [u.id, u.name]));
    const dName = new Map(ds.map((d) => [d.id, d.name]));
    return Response.json(
      rows.map((r) => ({
        id: r.id,
        question: r.question,
        status: r.status,
        sql: r.sqlText,
        rowCount: r.rowCount,
        durationMs: r.durationMs,
        tokens: r.tokens,
        errorMessage: r.errorMessage,
        createdAt: r.createdAt,
        userName: uName.get(r.userId) ?? "",
        datasourceName: r.datasourceId ? dName.get(r.datasourceId) ?? "" : "",
        context: parseJson<Record<string, unknown>>(r.contextUsed, {}),
      })),
    );
  });
}
