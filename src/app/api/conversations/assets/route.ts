/**
 * 会话级资产清单（前端「资产」面板用）
 *
 *   GET /api/conversations/assets?id=<conversationId>
 *
 * 一次会话里每一轮都可能产出结果集（PG 表）。这个接口把它们汇总成一份台账：
 *   产出轮次 → runId → 列结构 / 行数 / 是否完整 → **现在还能不能用**
 *
 * ## 为什么可用性要实时查，不能信快照
 *
 * `turns.outcome.dataset` 存的是**当时**的快照（含 cached / expiresAt）。
 * 但结果表 24h 后会被 GC，会话却可以放很久。如果直接信快照，一周后打开旧会话，
 * 面板会理直气壮地显示「可用」，点进去却是 404。
 * 所以这里拿 runId 去 `query_runs` 查**当下的** cache_active + expires_at。
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { db } from "@/server/db";
import { queryRuns } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { getConversation, listTurns } from "@/server/agent/turns";
import type { TaskOutcome } from "@/server/agent/run-stream";

export const dynamic = "force-dynamic";

export type ConversationAsset = {
  runId: string;
  /** 产出它的那一轮 */
  turnId: string;
  turnSeq: number;
  /** 那一轮的问题，便于一眼认出是哪次查询 */
  question: string;
  datasourceId: string;
  columns: { name: string; type: string }[];
  totalRows: number;
  isComplete: boolean;
  /** 现在（不是当时）还能不能用 */
  available: boolean;
  expiresAt: string | null;
  /** 过期时可拿来重跑 */
  inputSql: string;
  createdAt: string;
};

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("ask:use");
    const conversationId = new URL(req.url).searchParams.get("id");
    if (!conversationId) return fail(400, "缺少 id");

    const conv = await getConversation(conversationId, user.id);
    if (!conv) return fail(404, "会话不存在");

    const turns = await listTurns(conversationId, user.id);

    /** 1) 从每轮的 outcome 里收 runId（这是「哪个 runId 属于哪一轮」的唯一来源） */
    const refs: { runId: string; turnId: string; turnSeq: number; question: string; datasourceId: string }[] = [];
    for (const t of turns) {
      const outcome = (t.outcome ?? null) as TaskOutcome | null;
      const runId = outcome?.dataset?.runId;
      if (!runId) continue;
      refs.push({
        runId,
        turnId: t.id,
        turnSeq: t.seq,
        question: t.question,
        datasourceId: t.datasourceId,
      });
    }
    if (refs.length === 0) return Response.json({ assets: [] });

    /** 2) 实时查台账（只查一次，按 runId 批量） */
    const rows = await db
      .select()
      .from(queryRuns)
      .where(and(eq(queryRuns.userId, user.id), inArray(queryRuns.id, refs.map((r) => r.runId))));
    const byRun = new Map(rows.map((r) => [r.id, r]));
    const now = Math.floor(Date.now() / 1000);

    const assets: ConversationAsset[] = refs.map((ref) => {
      const row = byRun.get(ref.runId);
      const available = Boolean(row && row.cacheActive === 1 && row.expiresAt > now);
      let columns: ConversationAsset["columns"] = [];
      try {
        columns = row ? (JSON.parse(row.columnsJson) as ConversationAsset["columns"]) : [];
      } catch {
        columns = [];
      }
      return {
        runId: ref.runId,
        turnId: ref.turnId,
        turnSeq: ref.turnSeq,
        question: ref.question,
        datasourceId: row?.datasourceId ?? ref.datasourceId,
        columns,
        totalRows: row?.rowCount ?? 0,
        isComplete: row ? row.isComplete === 1 : true,
        available,
        expiresAt: available && row ? new Date(row.expiresAt * 1000).toISOString() : null,
        inputSql: row?.sqlText ?? "",
        createdAt: new Date(((row?.createdAt ?? 0) || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
      };
    });

    return Response.json({ assets });
  });
}
