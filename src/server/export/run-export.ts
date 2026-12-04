/**
 * 导出 · 编排层（把「台账里的一版 SQL」变成「一段 CSV 流」）
 *
 * 整条链路只做一件事：**流式重放 `query_runs.export_sql`**。
 *
 *   resolveRunMeta(runId, userId)     归属 / 状态 / 过期（与翻页、abi:// 引用同一个校验）
 *   → getDriver(datasourceId)         复用数据源的受管连接池（不另开连接）
 *   → buildExportSql(exportSql)       把探针 LIMIT 换成导出上限（纯函数，见 sql.ts）
 *   → streamXxx(sql, emit)            按方言边读边吐（见 stream.ts）
 *   → csvChunk → 响应流               每批 2000 行 flush
 *
 * ## 为什么导出不走「结果工作区」
 *
 * `run_cache` 里只有前 1000 行（execute_sql 的 maxRows）。导出要的是全量，
 * 所以只能回到**源库**重跑那条已校验的 SQL。这也解释了为什么 export_sql 必须存在：
 * 源库上找不到「当时那条已经做过行级过滤 / 脱敏的 SQL」的任何副本。
 *
 * ## 为什么必须「先校验、后写头」
 *
 * 响应一旦开始写，状态码就发出去了，此后再失败只能截断流。所以归属、可导出性、
 * 连接句柄全部在 `beginExport` 里校验完，HTTP 层才写头。中途失败时文件末尾带
 * `__ABI_EXPORT_INCOMPLETE__` 标记，前台据此提示「文件不完整，请重试」。
 */
import { getDriver } from "@/server/connectors/pool";
import { resolveRunMeta, type RunMeta } from "@/server/tools/result-runs";
import { resolveResultColumns } from "@/server/workspace/store";
import type { ResultColumn } from "@/server/workspace/types";
import { csvChunk, csvHeader, exportFilename } from "./csv";
import { EXPORT_LIMIT_REACHED_MARKER, EXPORT_MAX_ROWS, type ExportSession, type ExportTarget, runStream } from "./session";
import { buildExportSql, looksAggregated, type SqlDialect } from "./sql";

/** 单次导出的执行预算：整次导出共享（不是每批） */
export const EXPORT_TIMEOUT_MS = 10 * 60_000;

export type BeginExportResult =
  | { ok: false; reason: "not_found" | "expired" | "not_exportable" | "no_handle"; message: string; run?: RunMeta }
  | { ok: true; session: ExportSession };

export type BeginExportOptions = {
  /** 执行超时（整次导出共享） */
  timeoutMs?: number;
};

/** 校验 + 准备好一次导出。**不写任何响应**，失败时返回具体原因由调用方决定状态码。 */
export async function beginExport(runId: string, userId: string, opts: BeginExportOptions = {}): Promise<BeginExportResult> {
  const hit = await resolveRunMeta(runId, userId);
  if (!hit.ok) return { ok: false, reason: "not_found", message: "找不到对应的查询结果（可能不存在或不属于当前用户）" };
  if (hit.expired) {
    return {
      ok: false,
      reason: "expired",
      message: "结果已过期，无法导出。可以用当时的 SQL 重新执行一次再导出。",
      run: hit.run,
    };
  }

  const run = hit.run;
  if (!run.exportSql) {
    return {
      ok: false,
      reason: "not_exportable",
      run,
      message:
        "这条结果不可导出（缺少导出快照：可能是较早的记录，或结果来自对中间结果的二次计算）。" +
        "请重新执行一次同样的查询（purpose='export'）后再导出。",
    };
  }

  const resolved = await getDriver(run.datasourceId).catch(() => null);
  if (!resolved) return { ok: false, reason: "no_handle", run, message: "数据源不可用（连接配置已被删除或无法解析）" };
  const handle = resolved.driver.exportHandle;
  if (!handle) return { ok: false, reason: "no_handle", run, message: `数据源类型 ${resolved.type} 不支持导出` };

  const dialect = resolved.dialect as SqlDialect;
  const target: ExportTarget = {
    runId: run.runId,
    datasourceId: run.datasourceId,
    datasourceName: resolved.name,
    sql: buildExportSql(run.exportSql, dialect, EXPORT_MAX_ROWS),
    dialect,
    handle,
    columns: run.columns,
    aggregated: looksAggregated(run.exportSql, dialect),
    isComplete: run.isComplete,
    maskedColumns: run.maskedColumns,
    filename: exportFilename(run.label, run.runId, "csv"),
    timeoutMs: opts.timeoutMs ?? EXPORT_TIMEOUT_MS,
  };

  return { ok: true, session: createCsvSession(target) };
}

/**
 * 只做「可导出性」检查（给 `export_data` 工具用：不消耗连接、不执行查询）。
 *
 * 返回的 `estimatedRows` **只是下限**：`run_cache` 里只有前 1000 行，
 * 真实行数要等导出读完才知道（文件里写全了）。
 */
export async function describeExport(
  runId: string,
  userId: string,
): Promise<
  | { ok: false; reason: "not_found" | "expired" | "not_exportable"; message: string; run?: RunMeta }
  | {
      ok: true;
      run: RunMeta;
      /** 预估行数（下限：结果被探针截断时真实值更大） */
      estimatedRows: number;
      /** 是否聚合口径（导出的是汇总而非逐行明细） */
      aggregated: boolean;
      warnings: string[];
    }
> {
  const hit = await resolveRunMeta(runId, userId);
  if (!hit.ok) return { ok: false, reason: "not_found", message: "找不到对应的查询结果（可能不存在或不属于当前用户）" };
  if (hit.expired) {
    return { ok: false, reason: "expired", message: "结果已过期被清理，无法导出。用当时的 SQL 重新执行一次即可。", run: hit.run };
  }
  const run = hit.run;
  if (!run.exportSql) {
    return {
      ok: false,
      reason: "not_exportable",
      message: "这条结果不可导出（缺少导出快照，或来自中间结果的二次计算）。请重新执行一次同样的查询后再导出。",
      run,
    };
  }

  const resolved = await getDriver(run.datasourceId).catch(() => null);
  const aggregated = resolved ? looksAggregated(run.exportSql, resolved.dialect as SqlDialect) : false;

  const warnings: string[] = [];
  if (!run.isComplete) {
    warnings.push(
      `台账里只有前 ${run.totalRows} 行（execute_sql 的探测上限），导出会按同一条 SQL 的全量重跑，实际行数以文件为准`,
    );
  }
  if (aggregated) warnings.push("这条 SQL 是聚合口径（含 GROUP BY 或聚合函数）：导出得到的是汇总结论，不是逐行明细");
  if (run.maskedColumns.length > 0) {
    warnings.push(`列 ${run.maskedColumns.join("、")} 已按数据范围脱敏，导出文件里同样是 '******'`);
  }
  return { ok: true, run, estimatedRows: run.totalRows, aggregated, warnings };
}

/* ================================================================ CSV 会话 */

/**
 * CSV 会话：`stream()` 返回**一段**面向前端的流，内部顺序固定为
 * BOM+表头 → 逐批数据 → 尾部标记。
 *
 * 表头用台账里的列清单（与 execute_sql 返回给模型的完全一致）：
 * 源库重跑时列名理论上不变，但用台账的可以保证「文件表头 = 用户当时看到的表头」。
 */
function createCsvSession(target: ExportTarget): ExportSession {
  const encoder = new TextEncoder();
  let columns: ResultColumn[] = target.columns;
  const state = { rowCount: 0, truncated: false, failed: false };

  return {
    target,

    stream(signal?: AbortSignal): ReadableStream<Uint8Array> {
      return new ReadableStream<Uint8Array>(
        {
          start(controller) {
            const write = (text: string) => {
              try {
                controller.enqueue(encoder.encode(text));
              } catch {
                // 客户端已断开：后续写入静默失败，由 abort 让读取停下来
              }
            };

            // 1) 表头先发：浏览器的下载进度条马上就动，用户不会以为点了没反应
            write("\uFEFF" + csvHeader(columns.length > 0 ? columns : [{ name: "result" }]));

            // 2) 数据：边读边写
            void runStream(
              target,
              async (rows) => {
                // 台账缺列（老数据）时退化成驱动给的列名 —— 只会发生一次
                if (columns.length === 0 && rows[0]) {
                  columns = resolveResultColumns(
                    Object.keys(rows[0]).map((name) => ({ name, type: "" })),
                    rows,
                  );
                }
                state.rowCount += rows.length;
                write(csvChunk(columns, rows));
              },
              signal,
            )
              .then((result) => {
                state.truncated = result.truncated;
                if (result.truncated) {
                  // 达到导出上限：单列一行，Excel 打开也不会错位
                  write(`${EXPORT_LIMIT_REACHED_MARKER}\r\n`);
                }
                controller.close();
              })
              .catch((e: Error) => {
                state.failed = true;
                // 响应头已经发出去了，改不了状态码：在文件里留一个可机读的标记
                if (!signal?.aborted) {
                  console.error("[export] 读取失败", target.runId, e.message);
                  write(`# __ABI_EXPORT_INCOMPLETE__ ${String(e.message ?? "").slice(0, 200)}\r\n`);
                }
                try {
                  controller.close();
                } catch {
                  /* 已关闭 */
                }
              });
          },
        },
        // 背压：每次 enqueue 一个 2MB 左右的大块，队列不需要缓存太多
        { highWaterMark: 4, size: () => 1 },
      );
    },

    get stats() {
      return { ...state };
    },
  };
}

/** 达到导出上限时调用方写进文件末尾的标记（每行一列） */
export { EXPORT_LIMIT_REACHED_MARKER };
