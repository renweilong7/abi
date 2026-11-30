/**
 * 查询结果缓存（T8 写、T9 读）
 *
 * 为什么不用数据库：结果集是**会话级临时数据**，行数可达数千行、JSON 体积大，
 * 落库会让 query_runs 表迅速膨胀，而它真正的内容（SQL、改写、耗时）已经在 query_runs 里了。
 * 这里放在进程内，TTL 1 小时，重启即失效 —— 失效时 read_query_result 会提示重新执行，
 * 这是可以接受的（Agent 侧一次重跑即可）。
 *
 * 进程内缓存的前提：同一 runId 的读写必须落在**同一个进程**。
 * Next.js 单机部署与本地开发都满足；多实例部署时脚本里注明需要换成共享存储。
 * 注意 `origin === "eval"` 时同样走这里，评测脚本无需额外配置。
 */
import type { QueryResult } from "@/server/connectors";

export type CachedRun = {
  runId: string;
  userId: string;
  datasourceId: string;
  columns: QueryResult["columns"];
  rows: Record<string, unknown>[];
  sql: string;
  createdAt: number;
};

/** 结果缓存时长：1 小时（设计文档 §11 开放问题 3 的默认取值） */
export const RESULT_TTL_MS = 60 * 60 * 1000;
/** 单个结果集最多缓存的行数：超过就截断，避免把进程内存打爆 */
export const MAX_CACHED_ROWS = 50_000;
/** 同时保留的结果集数量上限（LRU 淘汰） */
const MAX_RUNS = 30;

const globalForCache = globalThis as unknown as { __abiToolRuns?: Map<string, CachedRun> };
const runs: Map<string, CachedRun> = globalForCache.__abiToolRuns ?? new Map();
// Next.js dev 下模块会被反复求值，挂到 globalThis 上复用
globalForCache.__abiToolRuns = runs;

export async function saveRun(run: Omit<CachedRun, "createdAt">): Promise<void> {
  // 超量时先按时间淘汰最老的
  if (runs.size >= MAX_RUNS) {
    const oldest = [...runs.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, Math.max(1, Math.floor(MAX_RUNS / 4)));
    for (const r of oldest) runs.delete(r.runId);
  }
  runs.set(run.runId, {
    ...run,
    rows: run.rows.slice(0, MAX_CACHED_ROWS),
    createdAt: Date.now(),
  });
}

export type GetRunResult =
  | { ok: true; run: CachedRun }
  | { ok: false; reason: "not_found" | "expired" | "forbidden" };

/**
 * 取结果集。**归属校验**：runId 必须属于当前用户，否则一律当「不存在」处理
 * （不能返回 403，否则等于告诉对方这个 runId 是真实存在的）。
 */
export async function getRun(runId: string, userId: string): Promise<GetRunResult> {
  const run = runs.get(runId);
  if (!run) return { ok: false, reason: "not_found" };
  if (run.userId !== userId) return { ok: false, reason: "not_found" };
  if (Date.now() - run.createdAt > RESULT_TTL_MS) {
    runs.delete(runId);
    return { ok: false, reason: "expired" };
  }
  return { ok: true, run };
}
