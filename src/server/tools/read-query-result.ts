/**
 * T9 · read_query_result
 *
 * 意图：分页读取已执行查询的结果 —— 避免大结果集反复执行。
 *
 * 安全：runId 必须属于当前用户（防止越权读别人的结果）。
 * 结果已经是 scope / mask 改写后的，不需要二次过滤。
 */
import { z } from "zod";
import { ToolError, type ToolContext } from "./context";
import { RESULT_TTL_MS, getRun } from "./result-cache";

export const readQueryResultInput = z.object({
  runId: z.string().min(1).describe("execute_sql 返回的 runId"),
  offset: z.number().int().min(0).optional().describe("分页偏移，默认 0"),
  limit: z.number().int().min(1).max(500).optional().describe("每页行数，默认 100，最大 500"),
});

export type ReadQueryResultInput = z.infer<typeof readQueryResultInput>;

export type ReadQueryResultOutput = {
  runId: string;
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  totalRows: number;
  offset: number;
  hasMore: boolean;
};

export async function readQueryResult(input: ReadQueryResultInput, ctx: ToolContext): Promise<ReadQueryResultOutput> {
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 100;

  const hit = await getRun(input.runId, ctx.user.id);
  if (!hit.ok) {
    if (hit.reason === "expired") {
      throw new ToolError(
        `结果 ${input.runId} 已过期（保留 ${Math.round(RESULT_TTL_MS / 60000)} 分钟），请重新执行查询`,
        "not_found",
        ["重新调用 execute_sql 生成新的 runId"],
      );
    }
    // not_found 与「别人的结果」统一口径：不区分，避免探测
    throw new ToolError(`找不到结果 ${input.runId}（可能已过期或不属于当前用户）`, "not_found", [
      "runId 必须来自同一会话中 execute_sql 的返回",
    ]);
  }

  const { run } = hit;
  const rows = run.rows.slice(offset, offset + limit);
  return {
    runId: run.runId,
    columns: run.columns,
    rows,
    totalRows: run.rows.length,
    offset,
    hasMore: offset + rows.length < run.rows.length,
  };
}

export const readQueryResultTool = {
  name: "read_query_result",
  description:
    "按 runId 分页读取 execute_sql 已执行的结果（最多保留 1 小时），避免为了多看几行而重复执行大查询。" +
    "execute_sql 已经内联返回前 100 行；只有 hasMore=true 或需要特定区间时才调用本工具。",
  input: readQueryResultInput,
  handler: readQueryResult,
};
