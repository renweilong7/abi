/**
 * `pg-query-stream` 自带 `dist/index.d.ts`，但它的默认导出形态在 `moduleResolution: bundler`
 * 下要按 ESM 解释；这里补一层最小声明，保证 `await import("pg-query-stream")` 的类型稳定。
 *
 * 为什么用它而不是直接用 `pg-cursor`：`pg-cursor` 不实现 `Submittable`，
 * 不能被 `client.query()` 接收，单独 `new Cursor()` 会因事件没接上而**挂起**（实测）。
 * `pg-query-stream` 实现了 `Submittable`，是 pg 官方支持的服务端游标用法。
 */
declare class QueryStream extends NodeJS.ReadableStream {
  constructor(sql: string, values?: unknown[], config?: { batchSize?: number; highWaterMark?: number });
  destroy(err?: Error): void;
  pause(): void;
  resume(): void;
  /** pg 在执行前会写它（列名 / oid） */
  _result?: { fields?: { name: string; dataTypeID?: number }[] };
}
export default QueryStream;
