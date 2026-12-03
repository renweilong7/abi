/**
 * 导出 · 会话与分方言派发
 *
 * 「会话」是导出在**写响应之前**就准备好的一整套东西：
 * 目标 SQL、方言、连接句柄、列清单、文件名。准备过程（`beginExport`）可能失败并给出
 * 一个明确的拒绝原因（不可导出 / 不存在 / 过期），**整个校验发生在任何字节写出之前**，
 * 所以 HTTP 层永远能拿到正确的状态码。
 *
 * 写响应 = `start()` 拿流 → 写头（`Content-Disposition` 等）→ `preamble()` 表头 → `run()`。
 */
import type { Dialect } from "@/server/connectors";
import { EXPORT_LIMIT_REACHED_MARKER, EXPORT_MAX_ROWS } from "./sql";
import {
  streamClickHouse,
  streamMysql,
  streamPostgres,
  streamSqlite,
  type Emit,
  type MysqlPoolHandle,
  type PgPoolHandle,
  type SqliteClientHandle,
} from "./stream";
import type { ResultColumn } from "@/server/workspace/types";

export { EXPORT_MAX_ROWS, EXPORT_LIMIT_REACHED_MARKER };

/*
 * 导出上限**永远不拦截**：达到上限就停，并在文件里写 `__ABI_EXPORT_LIMIT_REACHED__`。
 * 不返回 413 —— 用户拿到 199,999 行的文件比拿到一个错误有用得多。
 */

export type ExportTarget = {
  runId: string;
  datasourceId: string;
  datasourceName: string;
  /** 已把探针 LIMIT 换成导出上限的 SQL（见 sql.ts） */
  sql: string;
  dialect: Dialect;
  handle: unknown;
  columns: ResultColumn[];
  /** SQL 是否聚合口径（只用于提示，不拦截） */
  aggregated: boolean;
  isComplete: boolean;
  maskedColumns: string[];
  filename: string;
  timeoutMs: number;
};

/**
 * 导出会话。
 *
 * ## 为什么只有一个 `stream(signal)`，而不是「start + run + 关闭」
 *
 * 最初设计成 `start()` 拿一个 ReadableStream、调用方再把它拼进响应体、最后 `run()` 往里写。
 * 那样有**两段流**，中间没有任何人消费第一段的 enqueue 队列：数据全堆在它的内置队列里，
 * 响应体只拿到表头和结尾标记（实测：20 万行导出的文件只有 1 行）。
 * 现在由 `stream()` 自己产出**一段**面向前端和浏览器时读取的流，内部把
 * 「表头 → 数据（边读边写）→ 尾部标记」的顺序写死，调用方只需把这段流当响应体返回。
 */
export type ExportSession = {
  target: ExportTarget;
  /**
   * 响应体流（含 BOM + 表头；失败时写 `# __ABI_EXPORT_INCOMPLETE__`；
   * 撞上限时写 `__ABI_EXPORT_LIMIT_REACHED__`）。
   *
   * `signal` 是**客户端断开**信号：浏览器取消下载 / 关闭页面时 abort，
   * 源库连接会被立刻释放（连接池只有 4 条，挂着的查询会让别人连不上）。
   */
  stream(signal?: AbortSignal): ReadableStream<Uint8Array>;
  /** 数据读完后的统计（下载结束后写审计 / 前台提示用） */
  readonly stats: { rowCount: number; truncated: boolean; failed: boolean };
};

/**
 * 按方言派发流式读取。
 *
 * 返回 `truncated`：是否因为**导出上限**停止（而不是数据读完了）。
 * 注意与 `run.isComplete` 区分：
 *   - `truncated` = 文件没写全（撞到我们自己的 20 万行上限）
 *   - `isComplete=false` = 源库数据比 execute_sql 当时取的多（这才是用户真正常见的「全量」）
 */
export async function runStream(target: ExportTarget, emit: Emit, signal?: AbortSignal): Promise<{ emitted: number; truncated: boolean }> {
  const opts = { maxRows: EXPORT_MAX_ROWS, signal, timeoutMs: target.timeoutMs };
  let emitted = 0;

  /** 到上限就优雅停下：不再读，也不抛错（导出到上限是设计内的行为） */
  const guardedEmit: Emit = async (rows) => {
    const room = EXPORT_MAX_ROWS - emitted;
    if (room <= 0) return;
    const slice = rows.length > room ? rows.slice(0, room) : rows;
    emitted += slice.length;
    await emit(slice);
  };

  const handle = target.handle as {
    pgPool?: PgPoolHandle;
    mysqlPool?: MysqlPoolHandle;
    clickhouseQuery?: (sql: string, signal: AbortSignal | undefined) => Promise<AsyncIterable<Uint8Array>>;
    sqliteClient?: SqliteClientHandle;
  };

  switch (target.dialect) {
    case "postgres": {
      if (!handle.pgPool) throw new Error("PostgreSQL 导出句柄缺失（连接池不可用）");
      const r = await streamPostgres(handle.pgPool, target.sql, opts, guardedEmit);
      return { emitted: r.emitted, truncated: r.emitted >= EXPORT_MAX_ROWS };
    }
    case "mysql": {
      if (!handle.mysqlPool) throw new Error("MySQL 导出句柄缺失（连接池不可用）");
      const r = await streamMysql(handle.mysqlPool, target.sql, opts, guardedEmit);
      return { emitted: r.emitted, truncated: r.emitted >= EXPORT_MAX_ROWS };
    }
    case "clickhouse": {
      if (!handle.clickhouseQuery) throw new Error("ClickHouse 导出句柄缺失");
      const r = await streamClickHouse(handle.clickhouseQuery, target.sql, opts, guardedEmit);
      return { emitted: r.emitted, truncated: r.emitted >= EXPORT_MAX_ROWS };
    }
    case "sqlite": {
      if (!handle.sqliteClient) throw new Error("SQLite 导出句柄缺失");
      const r = await streamSqlite(handle.sqliteClient, target.sql, opts, guardedEmit);
      return { emitted: r.emitted, truncated: r.emitted >= EXPORT_MAX_ROWS };
    }
    default:
      throw new Error(`不支持的方言：${target.dialect as string}`);
  }
}
