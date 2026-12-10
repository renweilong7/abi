/**
 * `list_query_runs` · 历史结果清单
 *
 * 取消 `saveAs` 之后，「我之前算过什么」只能靠 `runId` 记住。
 * 模型丢失 runId（换了轮次、上下文被压缩、结果表过了 24h）时，这个工具是唯一的找回途径。
 *
 * 关键设计：**即使结果表已经不存在，也照样返回 `inputSql`**。
 * 隔天续聊时模型拿到当时的 SQL，可以直接改写或重跑，而不必从零再想一遍口径
 * （设计文档 §5.4）。
 */
import { z } from "zod";
import { and, desc, eq, gt, sql, type SQL } from "drizzle-orm";
import { db } from "@/server/db";
import { queryRuns } from "@/server/db/schema";
import type { ToolContext } from "./context";

export const listQueryRunsInput = z
  .object({
    datasourceId: z
      .string()
      .optional()
      .describe("按数据源过滤；填 'workspace' 只看对中间结果做的二次计算"),
    onlyCached: z.boolean().optional().describe("只看结果表仍在且未过期的记录（默认 false）"),
    limit: z.number().int().min(1).max(30).optional().describe("返回条数，默认 10，最大 30"),
    q: z.string().max(128).optional().describe("按 label 或 SQL 文本模糊搜索"),
  })
  .strict();

export type ListQueryRunsInput = z.infer<typeof listQueryRunsInput>;

export type QueryRunSummary = {
  runId: string;
  label: string;
  datasourceId: string;
  /** 该次计算引用的上游结果（血统由后台沿这条链自动继承，不需要模型手动搬运） */
  sourceRunIds: string[];
  /**
   * 刻意**不下发** `sourceTables`（血统）：
   *   - 它属于平台内部实现——workspace JOIN 治理校验在 `execute_sql` 里已按血统自动完成；
   *   - 模型拿到它也做不了任何事，因为要让查询带上血统，唯一动作就是重新
   *     `execute_sql` 并写 `abi://<runId>`，此时血统会被自动继承（见 `execute-sql.ts`
   *     的 `resolveSourceTables`）；
   *   - 默认 10 条 × 对象数组纯属 token 开销。
   * 落库仍在 `query_runs.source_tables`，内部按需读取（`RunMeta.sourceTables`）。
   */
  columns: { name: string; dataType: string; role?: string }[];
  maskedColumns: string[];
  totalRows: number;
  /** 是否未触达 maxRows；false 表示当时就有数据没取全 */
  isComplete: boolean;
  /** 结果表是否还能用（false 时仍可看 inputSql 重跑） */
  resultCached: boolean;
  /** 原始 SQL：结果表过期后，用它重跑即可恢复 */
  inputSql: string;
  createdAt: string;
  expiresAt: string | null;
};

export type ListQueryRunsOutput = {
  runs: QueryRunSummary[];
  /** 命中条数是否被 limit 截断 */
  hasMore: boolean;
  hint: string;
};

export async function listQueryRuns(input: ListQueryRunsInput, ctx: ToolContext): Promise<ListQueryRunsOutput> {
  const limit = input.limit ?? 10;
  const now = Math.floor(Date.now() / 1000);

  const conds: SQL[] = [
    eq(queryRuns.userId, ctx.user.id),
    eq(queryRuns.status, "success"),
    // 只列「有结果」的执行：失败行没有结果表，读了对模型没帮助
    gt(queryRuns.rowCount, 0),
  ];
  if (input.datasourceId) conds.push(eq(queryRuns.datasourceId, input.datasourceId));
  if (input.onlyCached) {
    conds.push(eq(queryRuns.cacheActive, 1));
    conds.push(gt(queryRuns.expiresAt, now));
  }
  if (input.q) {
    const like = `%${input.q.replace(/[%_]/g, (c) => `\\${c}`)}%`;
    conds.push(sql`(${queryRuns.label} LIKE ${like} OR ${queryRuns.sqlText} LIKE ${like})`);
  }

  // 多取一条判断 hasMore
  const rows = await db
    .select()
    .from(queryRuns)
    .where(and(...conds))
    .orderBy(desc(queryRuns.createdAt))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const runs: QueryRunSummary[] = rows.slice(0, limit).map((r) => {
    const cached = r.cacheActive === 1 && r.expiresAt > now;
    return {
      runId: r.id,
      label: r.label || "",
      datasourceId: r.datasourceId ?? "",
      sourceRunIds: safeJson<string[]>(r.sourceRunIds, []),
      columns: safeJson<QueryRunSummary["columns"]>(r.columnsJson, []),
      maskedColumns: safeJson<string[]>(r.maskedColumns, []),
      totalRows: r.rowCount,
      isComplete: r.isComplete === 1,
      resultCached: cached,
      // 原文可能很长：截断到 4000 字，仍然足够「照着重跑」
      inputSql: r.sqlText.slice(0, 4000),
      createdAt: new Date(r.createdAt * 1000).toISOString(),
      expiresAt: cached ? new Date(r.expiresAt * 1000).toISOString() : null,
    };
  });

  return {
    runs,
    hasMore,
    hint:
      runs.length === 0
        ? "还没有历史结果。先执行一次 execute_sql。"
        : runs.some((r) => !r.resultCached)
          ? "resultCached=false 的记录，结果表已清理，但 inputSql 可以照着重新执行来恢复。"
          : "resultCached=true 的结果可以直接用 abi://<runId> 引用。",
  };
}

function safeJson<T>(raw: string, fallback: T): T {
  try {
    return (JSON.parse(raw) ?? fallback) as T;
  } catch {
    return fallback;
  }
}

export const listQueryRunsTool = {
  name: "list_query_runs",
  description:
    "列出当前账号最近执行过的查询（按时间倒序）。每次 execute_sql 的结果都会持久化 24 小时，" +
    "本工具返回 runId / 列结构 / 行数 / 是否完整 / 原始 SQL。" +
    "用途：① 找回之前算过的 runId（之后可以用 datasourceId='workspace' + abi://<runId> 引用它二次计算）；" +
    "② 结果表已过期（resultCached=false）时，照着返回的 inputSql 重新执行来恢复。" +
    "不知道自己算过什么、或弄丢了 runId 时先调它。",
  input: listQueryRunsInput,
  handler: listQueryRuns,
};
