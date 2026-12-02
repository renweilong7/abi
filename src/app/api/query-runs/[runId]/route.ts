/**
 * 结果集翻页（前端用）
 *
 *   GET /api/query-runs/<runId>?offset=100&limit=100
 *
 * 与 MCP 的 `read_query_result` 是**同一份逻辑**：都走 `resolveRunMeta`（归属 / 状态 / 过期）
 * 与 `readPage`（runner 只读 + RLS + 显式列清单），只是这里把结果包成 HTTP 给前端。
 *
 * 为什么不复用 MCP 那条路：MCP 需要 Bearer token 走 JSON-RPC，浏览器会话是 Cookie，
 * 两套认证在这里汇合的最干净方式就是把**底层函数**抽出来共用，而不是让前端去模拟 MCP 客户端。
 *
 * 过期返回 410（Gone）而不是 404：前端要能区分「这个 runId 从来没有过 / 不是你的」
 * 与「有过但过期被清理了」——后者可以引导用户重跑。
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { resolveRunMeta } from "@/server/tools/result-runs";
import { readPage } from "@/server/workspace/store";

export const dynamic = "force-dynamic";

const MAX_LIMIT = 500;

export async function GET(req: NextRequest, ctx: { params: Promise<{ runId: string }> }) {
  return handle(async () => {
    const user = await requirePermission("ask:use");
    const { runId } = await ctx.params;

    const url = new URL(req.url);
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));

    const hit = await resolveRunMeta(runId, user.id);
    if (!hit.ok) return fail(404, "找不到对应的查询结果（可能不存在或不属于当前用户）");

    if (hit.expired) {
      return Response.json(
        {
          status: "expired",
          runId,
          datasourceId: hit.run.datasourceId,
          inputSql: hit.run.inputSql,
          message: "结果表已过期被清理。可以用 inputSql 重新执行来恢复。",
        },
        { status: 410 },
      );
    }

    const run = hit.run;
    // 越界：返回空页而不是报错（前端滚动到底时不该看到错误）
    if (offset >= run.totalRows) {
      return Response.json({
        status: "ok",
        runId,
        columns: run.columns,
        rows: [],
        totalRows: run.totalRows,
        offset,
        hasMore: false,
        isComplete: run.isComplete,
      });
    }

    const rows = await readPage(runId, run.columns, user.id, offset, limit);
    return Response.json({
      status: "ok",
      runId,
      columns: run.columns,
      rows,
      totalRows: run.totalRows,
      offset,
      hasMore: offset + rows.length < run.totalRows,
      isComplete: run.isComplete,
    });
  });
}
