/**
 * T9 · read_query_result
 *
 * 意图：分页读取已执行查询的结果 —— 避免大结果集反复进入模型上下文。
 *
 * 多步分析之后，结果不再放在进程内 Map，而是物化成 `mcp_workspace.run_cache.<runId>`（24h）。
 * 这个工具因此变成「PG 结果表的一页读取器」：
 *   - 归属校验与过期判定统一走 `resolveRunMeta`（与 execute_sql 的 abi:// 引用同一套）
 *   - 读页走 runner 只读账号，列清单显式展开（不带 `_abi_user`）
 *
 * 过期**不抛异常**：返回 `cache_expired` 业务结构并附上原 SQL，
 * 模型可以立刻用同样的 datasourceId + inputSql 重跑恢复（设计文档 §四）。
 */
import { z } from "zod";
import { ToolError, type ToolContext } from "./context";
import { resolveRunMeta } from "./result-runs";
import { readPage } from "@/server/workspace/store";

export const readQueryResultInput = z
  .object({
    runId: z.string().min(1).describe("execute_sql 返回的 runId"),
    offset: z.number().int().min(0).max(5000).optional().describe("分页偏移，默认 0"),
    limit: z.number().int().min(1).max(500).optional().describe("每页行数，默认 100，最大 500"),
  })
  .strict();

export type ReadQueryResultInput = z.infer<typeof readQueryResultInput>;

export type ReadQueryResultOutput =
  | {
      status: "success";
      runId: string;
      columns: { name: string; dataType: string; role?: string }[];
      rows: Record<string, unknown>[];
      totalRows: number;
      offset: number;
      hasMore: boolean;
      isComplete: boolean;
      warnings: string[];
    }
  | {
      /** 结果表已被 GC / 过期：用原 datasourceId + inputSql 重跑即可恢复 */
      status: "cache_expired";
      runId: string;
      datasourceId: string;
      inputSql: string;
      sourceRunIds: string[];
      message: string;
      warnings: string[];
    };

export async function readQueryResult(input: ReadQueryResultInput, ctx: ToolContext): Promise<ReadQueryResultOutput> {
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 100;

  const hit = await resolveRunMeta(input.runId, ctx.user.id);

  if (!hit.ok) {
    // not_found 与「别人的结果」统一口径：不区分，避免探测
    throw new ToolError(`找不到结果 ${input.runId}（可能已过期或不属于当前用户）`, "not_found", [
      "runId 必须来自同一会话中 execute_sql 的返回",
      "用 list_query_runs 可以找回最近的 runId",
    ]);
  }

  if (hit.expired) {
    return {
      status: "cache_expired",
      runId: hit.run.runId,
      datasourceId: hit.run.datasourceId,
      inputSql: hit.run.inputSql,
      sourceRunIds: hit.run.sourceRunIds,
      message: "缓存已过期被清理，请用原 datasourceId 和 inputSql 重调 execute_sql 恢复",
      warnings: [],
    };
  }

  const { run } = hit;
  const warnings: string[] = [];

  /* ---- 越界边界引导（设计文档 §四） */
  if (offset >= run.totalRows) {
    if (!run.isComplete) {
      warnings.push(
        `该缓存仅保留了前 ${run.totalRows} 行（已触发 maxRows 截断）。` +
          `如需查看更靠后区间，请在 execute_sql 中补充确定性 ORDER BY 与 LIMIT/OFFSET 或筛选条件重查物理库。`,
      );
    }
    return {
      status: "success",
      runId: run.runId,
      columns: run.columns,
      rows: [],
      totalRows: run.totalRows,
      offset,
      hasMore: false,
      isComplete: run.isComplete,
      warnings,
    };
  }

  const rows = await readPage(run.runId, run.columns, ctx.user.id, offset, limit);
  return {
    status: "success",
    runId: run.runId,
    columns: run.columns,
    rows,
    totalRows: run.totalRows,
    offset,
    hasMore: offset + rows.length < run.totalRows,
    isComplete: run.isComplete,
    warnings,
  };
}

export const readQueryResultTool = {
  name: "read_query_result",
  description:
    "按 runId 分页读取 execute_sql 已持久化的结果（保留 24 小时），避免为了多看几行而重复执行大查询。" +
    "execute_sql 已经内联返回前几行；只有 rows.length < totalRows（没看全）或需要特定区间时才调用本工具。" +
    "注意：翻页只保证不重不漏，不保证业务顺序（顺序=原查询返回的顺序，源库未写 ORDER BY 时不保证）；" +
    "要按某个维度看前 N 条，请在 SQL 里写 ORDER BY，而不是翻页取。" +
    "返回 cache_expired 时说明结果表已被清理，用它给的 datasourceId + inputSql 重新执行 execute_sql 即可恢复。",
  input: readQueryResultInput,
  handler: readQueryResult,
};
