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
 * 必须由 `runTask({ conversationId })` → `runAgent` → `buildToolContext` 一路透传；
 * 这里按 conversation_id 查。历史数据里没有 conversation_id 的行属于修复前的记录，
 * 无法归属到会话（只能靠 runId 单独访问），这是已知限制。
 *
 * ## 可用性要实时查，不能信快照
 *
 * 结果表 24h 后会被 GC，会话却可以放很久。所以 status 由「台账当下的
 * cache_active + expires_at」算，而不是 turns 里当时的快照。
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { db } from "@/server/db";
import { queryRuns } from "@/server/db/schema";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { getConversation } from "@/server/agent/turns";
import { workspaceStatus } from "@/server/workspace/pool";

export const dynamic = "force-dynamic";

export type ConversationAsset = {
  runId: string;
  /** 产出它的那一轮（query_runs 里没有 turn 字段：同会话内按时间归属） */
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

    const assets: ConversationAsset[] = rows.map((row) => {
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
      };
    });

    return Response.json({
      assets,
      workspace: { enabled: ws.enabled, reason: ws.reason ?? "" },
    });
  });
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
