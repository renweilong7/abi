/**
 * 结果表的生命周期：GC 与每用户配额
 *
 * ## 为什么要 GC
 *
 * `run_cache` 里每张表都是真实占磁盘的。24 小时过期只是**语义上**失效，
 * 不删就永远堆着 —— 一个每天问几十个问题的账号，一个月能积出上万张表。
 *
 * ## 为什么元数据先置失效、再删表
 *
 * 顺序换过来的话，`DROP TABLE` 成功而 `UPDATE` 失败，会留下「台账说还有、实际没有」，
 * `read_query_result` 于是报 PG 的 relation 不存在（分类错、提示也错）。
 * 反过来「台账说没了、表还在」只是暂时占磁盘，下一次 GC 会再删一遍。
 *
 * ## 配额不是拒绝，是淘汰
 *
 * 用户问得多了不该被拒服务。超配额时淘汰**该用户最旧**的存活结果表，
 * 并让模型从 `CACHE_EXPIRED` 的自愈信息（`expiredRun.inputSql`）重跑恢复。
 * 代价是极端情况下「刚算完就被淘汰」，所以配额给得宽（200 张 / 用户）。
 *
 * 设计文档：docs/multi-step-analysis-landing.md §2.3
 */
import { countActiveRuns, findExpiredRuns, markCacheInactive, oldestActiveRuns } from "@/server/tools/result-runs";
import { dropResultTable, listCacheTables } from "@/server/workspace/store";
import { writerEnabled, workspaceStatus } from "@/server/workspace/pool";

/** 单用户同时存活的结果表上限 */
export const MAX_ACTIVE_RUNS_PER_USER = 200;
/** 全库硬上限：超过就拒绝新落盘（降级返回） */
export const MAX_ACTIVE_RUNS_TOTAL = 5_000;
/** 每轮 GC 处理的最大条数（避免一次事务太久） */
const GC_BATCH = 200;

export type GcResult = { dropped: number; failed: number; skipped: boolean; reason?: string };

/**
 * 清理已过期的结果表。
 *
 * 两条入口：
 *   - **lazy**：`execute_sql` 落盘前顺手跑一次（`lazy: true`，失败只打日志）
 *   - **cron**：`/api/cron/gc` 主动触发（带认证）
 *
 * 单实例开发环境靠 lazy 就够；多实例部署配 cron 更稳（任一实例都可能先触发）。
 */
export async function gcExpiredRuns(opts: { limit?: number } = {}): Promise<GcResult> {
  /**
   * GC 只需要 **writer**（DROP + 台账更新），不需要 runner。
   * 用完整的 `workspaceStatus()` 会让「配了 writer 但没配 runner」的部署永远不清理。
   */
  const ws = await writerEnabled();
  if (!ws.enabled) return { dropped: 0, failed: 0, skipped: true, reason: ws.reason };

  const expired = await findExpiredRuns(opts.limit ?? GC_BATCH);
  let dropped = 0;
  let failed = 0;
  for (const run of expired) {
    try {
      await dropResultTable(run.runId, run.userId);
      await markCacheInactive(run.runId);
      dropped++;
    } catch (e) {
      failed++;
      console.error("[workspace/gc] 删除结果表失败", run.runId, (e as Error).message);
    }
  }
  return { dropped, failed, skipped: false };
}

/**
 * 落盘前的容量闸门。
 *
 * @returns `{ allowed: true }` 或 `{ allowed: false, reason }`（后者让调用方走降级路径）
 */
export async function reserveSlot(userId: string): Promise<{ allowed: boolean; reason?: string }> {
  const ws = await writerEnabled();
  if (!ws.enabled) return { allowed: false, reason: ws.reason };

  try {
    // 全库上限：用 PG 侧真实表数，而不是台账计数
    const tables = await listCacheTables();
    if (tables.length >= MAX_ACTIVE_RUNS_TOTAL) {
      return { allowed: false, reason: `结果库已满（${tables.length} 张表），请联系管理员运行 GC` };
    }

    const mine = await countActiveRuns(userId);
    if (mine >= MAX_ACTIVE_RUNS_PER_USER) {
      /**
       * 超配额：淘汰该用户最旧的若干张，**腾出 5% 的空间**而不是只腾 1 张 ——
       * 只腾一张的话，连续问下去会每落一次盘就淘汰一次，抖动明显。
       */
      const evict = Math.max(1, Math.ceil(MAX_ACTIVE_RUNS_PER_USER * 0.05));
      const victims = await oldestActiveRuns(userId, evict);
      for (const v of victims) {
        await dropResultTable(v.runId, userId).catch((e) => {
          console.error("[workspace/quota] 淘汰失败", v.runId, (e as Error).message);
        });
        await markCacheInactive(v.runId);
      }
      console.warn(`[workspace/quota] ${userId} 超出配额 ${MAX_ACTIVE_RUNS_PER_USER}，已淘汰最旧 ${victims.length} 张`);
    }
    return { allowed: true };
  } catch (e) {
    // 容量检查本身失败时**放行**：宁可多存一张，也不要因为配额检查把正常查询打死
    console.error("[workspace/quota] 检查失败，放行", (e as Error).message);
    return { allowed: true };
  }
}
