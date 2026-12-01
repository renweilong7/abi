/**
 * T8 · execute_sql —— **唯一的 SQL 执行网关**
 *
 * 所有 SQL 必须经过此工具。执行前管线（不可绕过，设计文档 §3 T8）：
 *
 *   Agent SQL
 *     ↓ ① sql-fixup：中文标识符引号修复（方言感知）
 *     ↓ ② schema 限定：裸表名 → schema.table（ClickHouse / PG）
 *     ↓ ③ guard：DDL/DML 拦截 + 表级权限 + blockedColumns + 系统库 + 自动 LIMIT
 *     ↓ ④ scope rewrite（行级）：rowRules → WHERE 注入（源表子查询下推）
 *     ↓ ⑤ scope rewrite（列级）：mask → 替换为 '******'
 *     ↓ ⑥ default filter 注入：enforceDefaultFilters → 最内层查询块
 *     ↓ ⑦ 执行 → 结果缓存 → 审计日志
 *
 * 错误处理：复用 sql-retry.ts 的 classifyError，FIXABLE（语法错、列名拼错）返回修复建议，
 * Agent 可以修正 SQL 重新调用，不需要特殊重试协议；UNFIXABLE（权限、超时）直接拒绝。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { datasources, objects, columns as cols, queryRuns } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { newId, nowSeconds } from "@/lib/utils";
import { tableAllowed } from "@/server/policy/access";
import { applyRowRules, scanFromTables } from "@/server/policy/scope";
import { guardSql } from "@/server/sql/guard";
import { expandDerivedFields } from "@/server/fields/expand";
import { fixChineseIdentifiers } from "@/server/sql/fixup";
import { buildSchemaIndex, qualifyTableRefs } from "@/server/sql/qualify";
import { loadDefaultFilters } from "@/server/govern/default-filter";
import { shouldRetryExecution } from "@/server/sql/retry";
import { withTimeout } from "@/server/connectors";
import type { AppliedFilters, AppliedMasks } from "@/server/policy/scope";
import { ToolError, type ToolContext } from "./context";
import { saveRun } from "./result-cache";

export const executeSqlInput = z.object({
  datasourceId: z.string().describe("数据源 ID"),
  sql: z.string().min(1).describe("要执行的 SELECT / WITH 查询（单条语句）"),
  maxRows: z.number().int().min(1).max(5000).optional().describe("最大返回行数，默认 1000，上限 5000"),
});

export type ExecuteSqlInput = z.infer<typeof executeSqlInput>;

export type ExecuteSqlOutput = {
  /** 执行结果 ID，用于 read_query_result 翻页 */
  runId: string;
  status: "success" | "error";
  error?: {
    message: string;
    /** 错误可修复性判定：FIXABLE 时可以改 SQL 重试 */
    verdict: "FIXABLE" | "UNFIXABLE";
    hints: string[];
  };
  columns?: { name: string; type: string }[];
  /** 前 N 行数据（嵌入在响应里，避免小结果集还要再调 read_query_result） */
  rows?: Record<string, unknown>[];
  /** 总行数 */
  totalRows?: number;
  /** 是否有更多行需要用 read_query_result 翻页 */
  hasMore?: boolean;
  durationMs?: number;
  /** 安全闸门应用的改写信息 */
  appliedRewrites: {
    rowFilters: AppliedFilters[];
    columnMasks: AppliedMasks[];
    defaultFilters: { table: string; sql: string }[];
    limitAppended: boolean;
  };
  /** 实际执行的 SQL（改写后） */
  executedSql: string;
  warnings: string[];
};

/** 内联返回的行数上限：超过这个数就必须用 read_query_result 翻页 */
const INLINE_ROWS = 100;

export async function executeSql(input: ExecuteSqlInput, ctx: ToolContext): Promise<ExecuteSqlOutput> {
  const maxRows = Math.min(input.maxRows ?? 1000, 5000);
  const startedAt = Date.now();

  // ---- 数据源与权限
  const [ds] = await db.select().from(datasources).where(eq(datasources.id, input.datasourceId)).limit(1);
  if (!ds) throw new ToolError(`数据源 ${input.datasourceId} 不存在`, "not_found", ["先用 list_datasources 确认 datasourceId"]);
  const plan = await ctx.accessPlan(input.datasourceId);
  const { driver, dialect } = await ctx.driver(input.datasourceId);

  const objs = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, input.datasourceId), eq(objects.missing, 0)));
  const visible = objs.filter((o) => tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name));

  /**
   * 闸门白名单 = **用户有权访问的全部表**，不是某个召回子集：
   * 桥接表 / 维表可能不在 Agent 看到的候选里，但授权是合法的，不该被误判成越权。
   */
  /**
   * 禁用字段以 `表.列` 二元组交给闸门（§4.2 S3）。
   * 这里必须与 `allowedTables` 同口径：都取「授权内全部可见表」，
   * 否则「没被召回的表上的禁用列」照样能过闸门（旧管线踩过的坑）。
   */
  const disabledCols = visible.length
    ? await db
        .select({ name: cols.name, objectId: cols.objectId })
        .from(cols)
        .where(and(inArray(cols.objectId, visible.map((o) => o.id)), eq(cols.enabled, 0)))
    : [];
  const blockedColumns = disabledCols.map((c) => {
    const o = visible.find((x) => x.id === c.objectId)!;
    return `${o.name}.${c.name}`;
  });
  /** 闸门 / 库限定用的表清单：schema + name */
  const allowedTables = visible.map((o) => ({ schema: o.schemaName, name: o.name }));

  const rewrites: ExecuteSqlOutput["appliedRewrites"] = {
    rowFilters: [],
    columnMasks: [],
    defaultFilters: [],
    limitAppended: false,
  };

  /* ================================================================ ① 标识符修复 */

  let sql = input.sql.trim();
  const fixup = fixChineseIdentifiers(sql, dialect);
  if (fixup.fixed.length > 0) sql = fixup.sql;

  /* ================================================================ ② schema 限定 */

  const schemaIndex = buildSchemaIndex(allowedTables);
  const qualified = qualifyTableRefs(sql, dialect, schemaIndex);
  if (qualified.added.length > 0) sql = qualified.sql;

  /* ================================================================ ②.5 派生字段展开
   *
   * 模型可能直接引用指标名（SELECT 客单价 / ORDER BY avg_order_value）。
   * 在这里把它改写成治理口径的表达式，**放在安全闸门之前**：
   * 于是闸门校验的是展开后的真实列与真实表，权限与白名单都不会被绕过。
   */
  const tableNames = scanFromTables(sql).map((r) => ({ raw: r.raw, alias: r.alias }));
  const aliasByTable = new Map<string, string>();
  for (const t of tableNames) {
    const bare = t.raw.replace(/["`\[\]]/g, "").split(".").pop() ?? t.raw;
    aliasByTable.set(bare.toLowerCase(), t.alias);
  }
  const expand = await expandDerivedFields(
    sql,
    dialect,
    visible.map((o) => o.id),
    (_column, objectId) => {
      const o = visible.find((x) => x.id === objectId);
      if (!o) return null;
      return aliasByTable.get(o.name.toLowerCase()) ?? null;
    },
  );
  if (expand.expanded.length > 0) sql = expand.sql;

  /* ================================================================ ③ 安全闸门 */

  const guarded = guardSql(sql, dialect, { allowedTables, blockedColumns }, maxRows);
  if (!guarded.ok) {
    // 闸门拦截是确定性拒绝：重试同一写法没有意义
    throw new ToolError(`SQL 安全检查未通过：${guarded.reason}`, "guard_blocked", [
      "只允许单条 SELECT / WITH 查询",
      "只能访问 list_datasources / search_assets 里出现过的表",
      "不要引用已停用的字段",
    ]);
  }
  sql = guarded.sql;
  const warnings: string[] = [...guarded.warnings];
  rewrites.limitAppended = guarded.warnings.some((w) => w.includes("自动追加"));

  /* ================================================================ ④⑤ 行级 / 列级 */

  const { byKey: defaultFilters } = await loadDefaultFilters(input.datasourceId, dialect);
  const rewritten = applyRowRules(dialect, sql, plan.scope, input.datasourceId, { defaultFilters });
  sql = rewritten.sql;
  rewrites.rowFilters = rewritten.filters;
  rewrites.columnMasks = rewritten.masks;
  /* ================================================================ ⑥ 默认筛选（已在 applyRowRules 内完成） */

  rewrites.defaultFilters = rewritten.enforced.map((f) => ({ table: f.table ?? "", sql: f.sql ?? "" }));

  if (rewritten.blocked.length > 0) {
    throw new ToolError(`字段 ${rewritten.blocked.join("、")} 受数据范围保护，不允许查询`, "forbidden", [
      "用 get_table_detail 查看该表可用的列",
    ]);
  }

  /* ================================================================ ⑦ 执行 */

  const runId = newId("run");
  try {
    const result = await withTimeout(
      driver.execute(sql, { timeoutMs: 60_000, maxRows }),
      65_000,
      "查询超时",
    );
    const durationMs = Date.now() - startedAt;
    const rows = result.rows;
    const truncated = rows.length >= maxRows || result.truncated === true;
    if (truncated) warnings.push(`结果达到上限 ${maxRows} 行，可能被截断；用 read_query_result 翻页或缩小范围`);

    // 结果缓存：供 read_query_result 翻页（TTL 见 result-cache.ts）
    await saveRun({
      runId,
      userId: ctx.user.id,
      datasourceId: input.datasourceId,
      columns: result.columns,
      rows,
      sql,
    });

    // query_runs：问数记录（历史页与「热门问题」依赖它）
    await db.insert(queryRuns).values({
      id: runId,
      conversationId: ctx.conversationId ?? null,
      userId: ctx.user.id,
      datasourceId: input.datasourceId,
      question: `[agent] ${input.sql.slice(0, 200)}`,
      status: "success",
      sqlText: input.sql.slice(0, 20000),
      guardedSql: sql.slice(0, 20000),
      rowCount: rows.length,
      durationMs,
      contextUsed: JSON.stringify({ origin: ctx.origin, rewrites }),
      createdAt: nowSeconds(),
    });

    const inline = rows.slice(0, INLINE_ROWS);
    return {
      runId,
      status: "success",
      columns: result.columns,
      rows: inline,
      totalRows: rows.length,
      hasMore: rows.length > inline.length,
      durationMs,
      appliedRewrites: rewrites,
      executedSql: sql,
      warnings,
    };
  } catch (e) {
    const message = (e as Error).message ?? "执行失败";
    const verdict = shouldRetryExecution(message, 0, 2);
    const durationMs = Date.now() - startedAt;

    await db
      .insert(queryRuns)
      .values({
        id: runId,
        conversationId: ctx.conversationId ?? null,
        userId: ctx.user.id,
        datasourceId: input.datasourceId,
        question: `[agent] ${input.sql.slice(0, 200)}`,
        status: "error",
        sqlText: input.sql.slice(0, 20000),
        guardedSql: sql.slice(0, 20000),
        rowCount: 0,
        durationMs,
        errorMessage: message.slice(0, 2000),
        createdAt: nowSeconds(),
      })
      .catch(() => {});

    /**
     * 执行失败**不抛 ToolError**：它是「可被 Agent 修正的业务结果」而不是「工具坏了」。
     * 返回 status=error + verdict/hints，让 Agent 在同一轮里改写 SQL 再试。
     */
    return {
      runId,
      status: "error",
      error: {
        message: message.slice(0, 2000),
        verdict: verdict.retry ? "FIXABLE" : "UNFIXABLE",
        hints: verdict.retry
          ? [
              "只使用 get_table_detail 里真实存在的字段名，不要臆造",
              "注意方言差异（日期函数、标识符引号、聚合函数名）",
              "若提示字段不存在，检查是否把中文别名当成了字段名",
              verdict.hint ?? "",
            ].filter(Boolean)
          : [verdict.reason, "这类错误重写 SQL 也不会好转，请换思路或告知用户限制"],
      },
      durationMs,
      appliedRewrites: rewrites,
      executedSql: sql,
      warnings,
    };
  }
}

export const executeSqlTool = {
  name: "execute_sql",
  description:
    "**唯一的 SQL 执行入口**：执行单条 SELECT / WITH 查询。执行前会自动套用数据权限（行级过滤、列级脱敏、表级默认筛选）并自动补 LIMIT。" +
    "返回 runId、前 100 行数据与改写明细；结果超过 100 行时用 read_query_result 按 runId 翻页。" +
    "执行失败会返回 verdict=FIXABLE/UNFIXABLE 与修复提示：FIXABLE 请修正 SQL 后重新调用本工具，UNFIXABLE 要换思路。",
  input: executeSqlInput,
  mutates: true,
  handler: executeSql,
};
