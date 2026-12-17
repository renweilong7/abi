/**
 * 会话级资产清单（前端「资产」面板用）
 *
 *   GET /api/conversations/assets?id=<conversationId>
 *
 * ## 资产的真正定义
 *
 * **一次成功的 `execute_sql` = 一个资产**。它对应 `run_cache` 里的一张 PG 表，
 * 台账行在 `query_runs`。同一轮里模型调了 5 次 execute_sql，就有 5 个资产。
 *
 * ## 为什么不能从 turns.outcome.dataset 收集
 *
 * 之前的实现是从每轮 `outcome.dataset.runId` 取 runId。这是错的：
 * `outcome.dataset` 表示「这一轮**最终用于回答**的那次结果」，后一次 execute_sql
 * 会覆盖前一次。于是「一轮里查了 5 次」只能看到 1 个资产（实测就踩过）。
 * 现在直接查台账，一个问题都不会漏。
 *
 * ## 前提：query_runs.conversation_id
 *
 * 必须由 `runTask({ conversationId })` → `runPiWorker` → 内部 MCP `buildToolContext` 一路透传；
 * 这里按 conversation_id 查。历史数据里没有 conversation_id 的行属于修复前的记录，
 * 无法归属到会话（只能靠 runId 单独访问），这是已知限制。
 *
 * ## 可用性要实时查，不能信快照
 *
 * 结果表 24h 后会被 GC，会话却可以放很久。所以 status 由「台账当下的
 * cache_active + expires_at」算，而不是 turns 里当时的快照。
 *
 * ## 归属轮次（turnId / turnSeq）与「本轮主结果」
 *
 * 一轮追问里 Agent 会跑很多次查询：探查（`9 行`）、明细（`672 行`，用户要的）、
 * 核对（`1 行`）。把它们平铺成一列，用户分不清哪一个是「我这句话的答案」。
 * 所以每条资产带上 `turnSeq`（第几轮，解决「属于第几轮」这个未知），
 * 并且用 `turns.outcome.dataset.runId` 标出 `isPrimary` —— 那是模型最终答复所依据的那次结果。
 * 历史数据没有 turn_id（空串）时 turnSeq 为 null，前端退回按时间展示。
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { db } from "@/server/db";
import { queryRuns, turns } from "@/server/db/schema";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { getConversation } from "@/server/agent/turns";
import { workspaceStatus } from "@/server/workspace/pool";

export const dynamic = "force-dynamic";

export type ConversationAsset = {
  runId: string;
  datasourceId: string;
  /** 模型给的意图备注（可选），比返回「第几次查询」更能认出是哪次 */
  label: string;
  columns: { name: string; type: string }[];
  totalRows: number;
  isComplete: boolean;
  /**
   * 现在（不是当时）的状态：
   *   - `available`：结果表还在，能翻页 / 能 abi:// 引用
   *   - `expired`  ：曾经落过盘，但已过期被 GC
   *   - `snapshot` ：**从未落盘**（当时写入失败 / 部署没配结果工作区）
   */
  status: "available" | "expired" | "snapshot";
  available: boolean;
  expiresAt: string | null;
  /** 被脱敏的列（提醒：这些列不能做关联键） */
  maskedColumns: string[];
  /** 过期时可拿来重跑 */
  inputSql: string;
  executedSql: string;
  createdAt: string;
  /** 产出它的轮次 id（`turns.id`）；老数据为空串 */
  turnId: string;
  /** 那个轮次在本会话里的序号（第几问）；找不到（老数据 / 轮次已删）时为 null */
  turnSeq: number | null;
  /** 该轮的问题原文，分组标题用 */
  question: string;
  /**
   * 是否这一轮的**主结果**：`turns.outcome.dataset.runId`，即模型最终答复所依据的那次查询。
   *
   * 注意它仍然是「最后一次 execute_sql」这个旧口径（absorb 每跑一次就覆盖），
   * 所以会有「主结果是个 1 行的核对表」的情况 —— 这里只是如实标注归属，不再用它当真相。
   */
  isPrimary: boolean;
};

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("ask:use");
    const conversationId = new URL(req.url).searchParams.get("id");
    if (!conversationId) return fail(400, "缺少 id");

    const conv = await getConversation(conversationId, user.id);
    if (!conv) return fail(404, "会话不存在");

    const ws = await workspaceStatus();

    /**
     * 一次成功的执行 = 一个资产。
     * 过滤 `row_count > 0`：0 行的查询（例如 EXISTS 探测）没有可翻页的结果表，
     * 列在资产里只会制造噪音；`dryRun` 不会落台账，天然被排除。
     */
    const rows = await db
      .select()
      .from(queryRuns)
      .where(
        and(
          eq(queryRuns.conversationId, conversationId),
          eq(queryRuns.userId, user.id),
          eq(queryRuns.status, "success"),
          gt(queryRuns.rowCount, 0),
        ),
      )
      .orderBy(desc(queryRuns.createdAt))
      .limit(200);

    const now = Math.floor(Date.now() / 1000);

    /**
     * 轮次归属：一次查询就能拿到「第几问 + 问题原文 + 主结果 runId」。
     * 老数据 turn_id 为空串，join 不上，turnSeq 退化为 null。
     */
    const turnRows = await db
      .select({ id: turns.id, seq: turns.seq, question: turns.question, outcome: turns.outcome })
      .from(turns)
      .where(and(eq(turns.conversationId, conversationId), eq(turns.userId, user.id)));
    const turnMeta = new Map(
      turnRows.map((t) => {
        const runId = primaryRunIdOf(t.outcome);
        return [t.id, { seq: t.seq, question: t.question, primaryRunId: runId }] as const;
      }),
    );

    const assets: ConversationAsset[] = rows.map((row) => {
      const turn = row.turnId ? turnMeta.get(row.turnId) : undefined;
      /**
       * 三态判定（顺序有意义）：
       *   1. cache_active=1 且 expires_at 未到 → available
       *   2. cache_active=1 但已过期          → expired（确实有过，被 GC 了）
       *   3. cache_active=0                   → snapshot（从未落盘）
       * `expires_at=0` 表示「非缓存行」，不能拿它判断过期。
       */
      const status: ConversationAsset["status"] =
        row.cacheActive !== 1 ? "snapshot" : row.expiresAt > now ? "available" : "expired";

      return {
        runId: row.id,
        datasourceId: row.datasourceId ?? "",
        label: row.label,
        columns: parseJson<ConversationAsset["columns"]>(row.columnsJson, []),
        totalRows: row.rowCount,
        isComplete: row.isComplete === 1,
        status,
        available: status === "available",
        expiresAt: status === "available" ? new Date(row.expiresAt * 1000).toISOString() : null,
        maskedColumns: parseJson<string[]>(row.maskedColumns, []),
        inputSql: row.sqlText.slice(0, 4000),
        executedSql: row.guardedSql.slice(0, 4000),
        createdAt: new Date(row.createdAt * 1000).toISOString(),
        turnId: row.turnId,
        turnSeq: turn?.seq ?? null,
        question: turn?.question ?? "",
        isPrimary: turn?.primaryRunId === row.id,
      };
    });

    return Response.json({
      assets,
      workspace: { enabled: ws.enabled, reason: ws.reason ?? "" },
    });
  });
}

/** 从 turn.outcome 里取「这一轮最终用于回答的那个结果集」（旧口径，仅用于标注） */
function primaryRunIdOf(outcome: string): string | null {
  try {
    const o = JSON.parse(outcome || "{}") as { dataset?: { runId?: unknown } };
    return typeof o?.dataset?.runId === "string" && o.dataset.runId ? o.dataset.runId : null;
  } catch {
    return null;
  }
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    const v = JSON.parse(raw);
    return (v ?? fallback) as T;
  } catch {
    return fallback;
  }
}

/** 保留导出：便于测试统计某会话的资产数 */
export async function countConversationAssets(conversationId: string, userId: string): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)` })
    .from(queryRuns)
    .where(
      and(
        eq(queryRuns.conversationId, conversationId),
        eq(queryRuns.userId, userId),
        eq(queryRuns.status, "success"),
        gt(queryRuns.rowCount, 0),
      ),
    );
  return Number(r?.n ?? 0);
}
