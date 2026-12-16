/**
 * 结果表台账：`query_runs` 的读写
 *
 * 与 `workspace/registry.ts` 的分工：
 *   - 这里只管**元数据库（SQLite）**里的那张台账表
 *   - registry 负责「台账 + PG 缓存表」两者的一致性与访问校验
 *
 * 为什么台账要单独一层：`query_runs` 被历史页、首页热门问题、admin 统计直查，
 * 字段语义必须与那些页面保持一致；每次新增列都在这里统一收口。
 */
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { db } from "@/server/db";
import { queryRuns } from "@/server/db/schema";
import type { ResultColumn } from "@/server/workspace/store";

/** 结果表保留时长：24 小时（设计文档 §2.3） */
export const RESULT_TTL_SECONDS = 24 * 60 * 60;

/**
 * 一条结果读过的**物理源表**（血统节点）。
 *
 * 只记「数据来自哪里」，不记 SQL 片段：治理校验按物理表名查关联图，
 * 需要的是身份而不是语句。
 */
export type SourceTableRef = {
  datasourceId: string;
  schema: string;
  name: string;
};

export type RunRow = {
  runId: string;
  userId: string;
  scopeKey: string;
  conversationId: string | null;
  /** 产出这条结果的轮次（`turns.id`）；MCP / 评测等没有轮次概念时为空串 */
  turnId: string;
  datasourceId: string;
  /**
   * 数据源名字：只喂给「本轮实际用到了哪些库」的展示（`TaskEvidence.datasources`），
   * **不落库**（`query_runs` 只有 id，名字按需 join）。
   */
  datasourceName?: string;
  label: string;
  inputSql: string;
  executedSql: string;
  columns: ResultColumn[];
  maskedColumns: string[];
  totalRows: number;
  isComplete: boolean;
  cacheActive: boolean;
  status: "success" | "error";
  errorCode: string;
  errorMessage: string;
  durationMs: number;
  sourceRunIds: string[];
  /** 本次查询实际读取的物理源表（含从上游 run 继承来的） */
  sourceTables?: SourceTableRef[];
  contextUsed: unknown;
  /**
   * 导出用的 SQL（④⑤⑥ 之后、补探针 LIMIT 之前）。空串 = 不可导出。
   * 见 `execute-sql.ts` 里 `buildExportSql` 的调用点与 `export/sql.ts` 的说明。
   */
  exportSql?: string;
  /** 是否可当明细导出（purpose=export 且不含 GROUP BY） */
  exportReady?: boolean;
};

/**
 * 写一条台账。
 *
 * 刻意**不吞异常**：调用方需要知道台账没写进去（`read_query_result` 会因此找不到 runId）。
 * 但 execute_sql 的成功路径会对它 `.catch()` —— 台账写失败不该把一次成功的查询改判为失败。
 */
export async function registerRunRow(row: RunRow): Promise<void> {
  await db.insert(queryRuns).values({
    id: row.runId,
    conversationId: row.conversationId,
    turnId: row.turnId ?? "",
    userId: row.userId,
    datasourceId: row.datasourceId,
    // question 是历史页的展示字段：保留 `[agent] <sql 前 200 字>` 的既有口径
    question: `[agent] ${row.inputSql.slice(0, 200)}`,
    status: row.status,
    sqlText: row.inputSql.slice(0, 20000),
    guardedSql: row.executedSql.slice(0, 20000),
    rowCount: row.totalRows,
    durationMs: row.durationMs,
    contextUsed: JSON.stringify(row.contextUsed ?? {}),
    errorMessage: row.errorMessage.slice(0, 2000),
    createdAt: Math.floor(Date.now() / 1000),
    sourceRunIds: JSON.stringify(row.sourceRunIds ?? []),
    sourceTables: JSON.stringify(row.sourceTables ?? []),
    label: row.label ?? "",
    columnsJson: JSON.stringify(row.columns ?? []),
    maskedColumns: JSON.stringify(row.maskedColumns ?? []),
    isComplete: row.isComplete ? 1 : 0,
    errorCode: row.errorCode ?? "",
    cacheActive: row.cacheActive ? 1 : 0,
    expiresAt: row.cacheActive ? Math.floor(Date.now() / 1000) + RESULT_TTL_SECONDS : 0,
    scopeKey: row.scopeKey ?? "",
    // 超长 SQL 截断：与 guarded_sql 同口径（导出只用到外层 LIMIT 改写，2 万字足够表达任何真实查询）
    exportSql: (row.exportSql ?? "").slice(0, 20000),
    exportReady: row.exportReady ? 1 : 0,
  });
}

export type RunMeta = {
  runId: string;
  userId: string;
  datasourceId: string;
  label: string;
  inputSql: string;
  executedSql: string;
  columns: ResultColumn[];
  maskedColumns: string[];
  totalRows: number;
  isComplete: boolean;
  cacheActive: boolean;
  status: string;
  errorCode: string;
  sourceRunIds: string[];
  /** 这条结果读过的物理源表（血统）；老数据为空数组 */
  sourceTables: SourceTableRef[];
  expiresAt: number;
  createdAt: number;
  /** 导出用的 SQL（空串 = 不可导出，见 execute-sql.ts） */
  exportSql: string;
  /** 可当明细导出（purpose=export 且不含 GROUP BY） */
  exportReady: boolean;
};

/** 按 runId + 归属读一条台账（**不带**过期判断，由 registry 决定语义） */
export async function findRun(runId: string, userId: string): Promise<RunMeta | null> {
  const [r] = await db
    .select()
    .from(queryRuns)
    .where(and(eq(queryRuns.id, runId), eq(queryRuns.userId, userId)))
    .limit(1);
  return r ? toMeta(r) : null;
}

/** 只改缓存生命周期相关的列（GC / 过期标记用） */
export async function markCacheInactive(runId: string): Promise<void> {
  await db.update(queryRuns).set({ cacheActive: 0, expiresAt: 0 }).where(eq(queryRuns.id, runId));
}

/** 仍存活且已过期的 runId（GC 用），按创建时间升序，限量删除 */
export async function findExpiredRuns(limit: number): Promise<{ runId: string; userId: string }[]> {
  const now = Math.floor(Date.now() / 1000);
  const rows = await db
    .select({ runId: queryRuns.id, userId: queryRuns.userId })
    .from(queryRuns)
    .where(and(eq(queryRuns.cacheActive, 1), gt(queryRuns.expiresAt, 0), sql`${queryRuns.expiresAt} <= ${now}`))
    .orderBy(desc(queryRuns.createdAt))
    .limit(limit);
  return rows.map((r) => ({ runId: r.runId, userId: r.userId }));
}

/** 某用户当前存活的缓存表数量（配额判定用） */
export async function countActiveRuns(userId: string): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const [r] = await db
    .select({ n: sql<number>`count(*)` })
    .from(queryRuns)
    .where(and(eq(queryRuns.userId, userId), eq(queryRuns.cacheActive, 1), gt(queryRuns.expiresAt, now)));
  return Number(r?.n ?? 0);
}

/** 该用户最旧的 N 条存活缓存（超配额时淘汰用） */
export async function oldestActiveRuns(userId: string, limit: number): Promise<{ runId: string }[]> {
  const now = Math.floor(Date.now() / 1000);
  const rows = await db
    .select({ runId: queryRuns.id })
    .from(queryRuns)
    .where(and(eq(queryRuns.userId, userId), eq(queryRuns.cacheActive, 1), gt(queryRuns.expiresAt, now)))
    .orderBy(queryRuns.createdAt)
    .limit(limit);
  return rows;
}

function toMeta(r: typeof queryRuns.$inferSelect): RunMeta {
  return {
    runId: r.id,
    userId: r.userId,
    datasourceId: r.datasourceId ?? "",
    label: r.label,
    inputSql: r.sqlText,
    executedSql: r.guardedSql,
    columns: parseJson<ResultColumn[]>(r.columnsJson, []),
    maskedColumns: parseJson<string[]>(r.maskedColumns, []),
    totalRows: r.rowCount,
    isComplete: r.isComplete === 1,
    cacheActive: r.cacheActive === 1,
    status: r.status,
    errorCode: r.errorCode,
    sourceRunIds: parseJson<string[]>(r.sourceRunIds, []),
    sourceTables: parseJson<SourceTableRef[]>(r.sourceTables, []),
    expiresAt: r.expiresAt,
    createdAt: r.createdAt,
    exportSql: r.exportSql ?? "",
    exportReady: (r.exportReady ?? 0) === 1,
  };
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    const v = JSON.parse(raw);
    return (v ?? fallback) as T;
  } catch {
    return fallback;
  }
}

/* ================================================================ 统一访问校验 */

export type ResolvedRun =
  | { ok: true; expired: false; run: RunMeta }
  | { ok: true; expired: true; run: RunMeta }
  | { ok: false; reason: "not_found" };

/**
 * `resolveRunAccess`（落地文档 §4.4）——**所有需要读 runId 的地方共用这一个函数**。
 *
 * 判定顺序：
 *   1. 按 `run_id + user_id` 查台账。查不到（含「存在但属于别人」）→ `not_found`，**防枚举**：
 *      不能因为「这个 runId 是别人」就回一个不一样的结果，那等于告诉对方它真实存在。
 *   2. `status !== 'success'`（失败执行的台账行）→ 同样 `not_found`：没有结果表可读。
 *   3. `cache_active = 0` 或 `expires_at <= now` → **expired**（不是 not_found）。
 *      区别在于：调用方需要拿到 `inputSql` 让模型重跑，所以必须把它带回去。
 *
 * 注意这里**不查 PG**：过了这关之后，读页时 PG 的 RLS 还会按 `abi.user_id` 再筛一次，
 * 那是第二道防线（即便台账判断有 bug，也读不到别人的行）。
 */
export async function resolveRunMeta(runId: string, userId: string): Promise<ResolvedRun> {
  const run = await findRun(runId, userId);
  if (!run) return { ok: false, reason: "not_found" };
  if (run.status !== "success") return { ok: false, reason: "not_found" };
  const now = Math.floor(Date.now() / 1000);
  if (!run.cacheActive || run.expiresAt <= 0 || run.expiresAt <= now) {
    return { ok: true, expired: true, run };
  }
  return { ok: true, expired: false, run };
}
