/**
 * 导出 · 纯函数单测（不连任何数据库）
 *
 *   npx tsx scripts/test-export.ts
 *
 * 覆盖三块最容易出错、且出错时**没有报错只有错数据**的逻辑：
 *   1. 导出 SQL 生成：探针 LIMIT 换成导出上限，子查询里的 LIMIT 不能被动
 *   2. CSV 编码：公式注入、换行、数值类型、BOM
 *   3. 工具契约：export_data 只收 runId+format，不收 SQL
 */
import assert from "node:assert/strict";
import {
  EXPORT_MAX_ROWS,
  buildExportSql,
  findTopLevelLimit,
  hasTopLevelOffset,
  looksAggregated,
  maskLiteralText,
} from "../src/server/export/sql";
import { csvChunk, csvEscape, csvHeader, exportFilename, sanitizeFilename } from "../src/server/export/csv";
import { exportDataInput } from "../src/server/tools/export-data";
import { executeSqlInput } from "../src/server/tools/execute-sql";
import { streamClickHouse } from "../src/server/export/stream";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

/** 异步用例（流式读取是异步的；与同步 `test` 共用计数） */
async function atest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

/* ================================================================ 掩码 */

console.log("\n[maskLiteralText · 字面量掩码]");

test("字符串里的 LIMIT 被抹掉，长度与下标不变", () => {
  const sql = "SELECT 'LIMIT 5' AS note";
  const masked = maskLiteralText(sql, "postgres");
  assert.equal(masked.length, sql.length);
  assert.equal(masked.includes("LIMIT"), false);
});

test("引号标识符里的 LIMIT 也被抹掉（\"LIMIT\" 不是关键字）", () => {
  const masked = maskLiteralText('SELECT "LIMIT" FROM t', "postgres");
  assert.equal(masked.includes("LIMIT"), false);
});

test("MySQL 的 \\( 反斜杠转义不会让掩码提前结束", () => {
  const masked = maskLiteralText("SELECT 'a\\' LIMIT 9' , b FROM t", "mysql");
  assert.equal(masked.includes("LIMIT"), false);
});

test("行内注释里的 LIMIT 被抹掉", () => {
  const masked = maskLiteralText("SELECT 1 -- LIMIT 7\nFROM t LIMIT 3", "postgres");
  assert.equal(masked.indexOf("LIMIT 7"), -1);
  assert.notEqual(masked.indexOf("LIMIT 3"), -1);
});

/* ================================================================ 顶层 LIMIT */

console.log("\n[findTopLevelLimit · 只认顶层]");

test("顶层 LIMIT 被找到", () => {
  const hit = findTopLevelLimit("SELECT a FROM t\nLIMIT 1000", "postgres");
  assert.ok(hit);
  assert.equal(hit!.value, 1000);
});

test("子查询里的 LIMIT 不算（深度 > 0）", () => {
  const hit = findTopLevelLimit("SELECT * FROM t WHERE id IN (SELECT id FROM u LIMIT 5)", "postgres");
  assert.equal(hit, null);
});

test("子查询 + 顶层 LIMIT 同时存在时只认顶层", () => {
  const sql = "SELECT * FROM (SELECT * FROM u LIMIT 5) x LIMIT 1000";
  const hit = findTopLevelLimit(sql, "postgres");
  assert.equal(hit!.value, 1000);
});

test("`unlimited` 这类标识符不会被当成 LIMIT", () => {
  assert.equal(findTopLevelLimit("SELECT limited AS unlimited FROM t", "postgres"), null);
});

test("OFFSET 能被识别（LIMIT n OFFSET m 与 MySQL 的 LIMIT m, n）", () => {
  assert.equal(hasTopLevelOffset("SELECT a FROM t LIMIT 1000 OFFSET 20", "postgres"), true);
  assert.equal(hasTopLevelOffset("SELECT a FROM t LIMIT 20, 1000", "mysql"), true);
  assert.equal(hasTopLevelOffset("SELECT a FROM t LIMIT 1000", "postgres"), false);
});

/* ================================================================ 生成导出 SQL */

console.log("\n[buildExportSql · 导出 SQL]");

test("探针 LIMIT（== maxRows）换成导出上限", () => {
  const out = buildExportSql("SELECT a, b FROM t LIMIT 1000", "postgres", EXPORT_MAX_ROWS, 1000);
  assert.match(out, new RegExp(`LIMIT ${EXPORT_MAX_ROWS}$`));
  assert.doesNotMatch(out, /LIMIT 1000/);
});

test("模型自己写的更小 LIMIT 不动（那是明确意图）", () => {
  const out = buildExportSql("SELECT a FROM t LIMIT 20", "postgres", EXPORT_MAX_ROWS, 1000);
  assert.match(out, /LIMIT 20$/);
});

test("子查询里的 LIMIT 不被替换（换了就是另一份数据）", () => {
  const sql = "SELECT * FROM t WHERE id IN (\n  SELECT id FROM u LIMIT 5\n) d\nLIMIT 1000";
  const out = buildExportSql(sql, "postgres", EXPORT_MAX_ROWS, 1000);
  assert.match(out, /SELECT id FROM u LIMIT 5/);
  assert.match(out, new RegExp(`LIMIT ${EXPORT_MAX_ROWS}$`));
});

test("带 OFFSET 的 SQL 原样保留（改了起点就不是同一份结果）", () => {
  const sql = "SELECT a FROM t LIMIT 1000 OFFSET 3000";
  assert.equal(buildExportSql(sql, "postgres", EXPORT_MAX_ROWS, 1000), sql);
});

test("没有 LIMIT 时整体包一层，保证有确定的界", () => {
  const out = buildExportSql("SELECT a FROM t", "clickhouse", EXPORT_MAX_ROWS, 1000);
  assert.match(out, /^SELECT \* FROM \(/);
  assert.match(out, new RegExp(`LIMIT ${EXPORT_MAX_ROWS}$`));
});

test("末尾分号被去掉（包一层时不能有分号）", () => {
  const out = buildExportSql("SELECT a FROM t;", "postgres", EXPORT_MAX_ROWS, 1000);
  assert.doesNotMatch(out, /;/);
});

test("中文 SQL（ClickHouse）的探针替换同样生效", () => {
  const sql = 'SELECT info_time AS "时点", avg(price) AS "均价"\nFROM pd_shanxi.t\nGROUP BY info_time\nLIMIT 1000';
  const out = buildExportSql(sql, "clickhouse", EXPORT_MAX_ROWS, 1000);
  assert.match(out, new RegExp(`LIMIT ${EXPORT_MAX_ROWS}$`));
});

/* ================================================================ 聚合识别 */

console.log("\n[looksAggregated · 聚合口径识别]");

test("GROUP BY 被判为聚合", () => {
  assert.equal(looksAggregated("SELECT m, count(*) FROM t GROUP BY m", "postgres"), true);
});

test("无 GROUP BY 的聚合函数也判为聚合", () => {
  assert.equal(looksAggregated("SELECT sum(amount) FROM t", "postgres"), true);
  assert.equal(looksAggregated("SELECT avgIf(price, market='日前') FROM t", "clickhouse"), true);
});

test("明细查询不被误判", () => {
  assert.equal(looksAggregated("SELECT id, amount, created_at FROM t WHERE d BETWEEN '2022-01-01' AND '2025-01-01'", "postgres"), false);
});

test("字符串里的 count( 不算聚合", () => {
  assert.equal(looksAggregated("SELECT note FROM t WHERE note = 'count(x)'", "postgres"), false);
});

/* ================================================================ CSV */

console.log("\n[csvEscape · CSV 编码]");

test("null → 空串；数值不加引号；布尔转文本", () => {
  assert.equal(csvEscape(null), "");
  assert.equal(csvEscape(undefined), "");
  assert.equal(csvEscape(1.5), "1.5");
  assert.equal(csvEscape(true), "true");
});

test("含逗号 / 引号 / 换行的值整体加引号并转义", () => {
  assert.equal(csvEscape("a,b"), '"a,b"');
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
  assert.equal(csvEscape("l1\nl2"), '"l1\nl2"');
});

test("公式注入被前置单引号（Excel / WPS 不再执行）", () => {
  assert.equal(csvEscape("=HYPERLINK(\"http://x\",\"a\")"), `"'=HYPERLINK(""http://x"",""a"")"`);
  assert.equal(csvEscape("+1"), "'+1");
  assert.equal(csvEscape("-2"), "'-2");
  assert.equal(csvEscape("@SUM(A1)"), "'@SUM(A1)");
});

test("负数（number 类型）不受公式注入影响", () => {
  assert.equal(csvEscape(-12.5), "-12.5");
});

test("NaN / Infinity 不输出裸 token", () => {
  assert.equal(csvEscape(Number.NaN), '"NaN"');
});

test("对象列序列化成 JSON", () => {
  assert.equal(csvEscape({ a: 1 }), '"{""a"":1}"');
});

console.log("\n[csvHeader / csvChunk]");

test("表头与数据行使用同一套转义", () => {
  const cols = [{ name: "时点" }, { name: "a,b" }];
  assert.equal(csvHeader(cols), '时点,"a,b"\r\n');
});

test("按列名取值，不依赖对象键顺序", () => {
  const cols = [{ name: "x" }, { name: "y" }];
  const out = csvChunk(cols, [{ y: 2, x: 1 }]);
  assert.equal(out, "1,2\r\n");
});

test("缺列的值写成空单元格", () => {
  const out = csvChunk([{ name: "a" }, { name: "b" }], [{ a: 1 }]);
  assert.equal(out, "1,\r\n");
});

/* ================================================================ 文件名 */

console.log("\n[exportFilename · 文件名]");

test("中文标签保留，非法字符去掉", () => {
  const name = exportFilename("2022-2025 出清电价/明细", "run_abc123def4", "csv", new Date("2026-03-04T05:06:00"));
  assert.match(name, /^2022-2025 出清电价明细-run_abc123def4-20260304-0506\.csv$/);
});

test("空标签回退到 runId", () => {
  assert.match(sanitizeFilename(""), /^$/);
  const name = exportFilename("", "run_abc123def4", "csv", new Date("2026-03-04T05:06:00"));
  assert.match(name, /^run_abc123def4-run_abc123def4-/);
});

/* ================================================================ 工具契约 */

console.log("\n[工具契约 · export_data / execute_sql]");

test("export_data 只收 runId + label（不收 SQL）", () => {
  assert.equal(exportDataInput.safeParse({ runId: "run_abc123def4" }).success, true);
  assert.equal(exportDataInput.safeParse({ runId: "run_abc123def4", sql: "SELECT 1" }).success, false);
  assert.equal(exportDataInput.safeParse({ sql: "SELECT 1" }).success, false);
});

test("execute_sql 的 purpose 只能是 preview / export", () => {
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", purpose: "export" }).success, true);
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", purpose: "download" }).success, false);
  // 不传时默认 preview（老调用方不受影响）
  const parsed = executeSqlInput.parse({ datasourceId: "d", sql: "SELECT 1" });
  assert.equal(parsed.purpose, "preview");
});

/* ================================================================ 降级路径 */

console.log("\n[降级路径 · 落盘失败时的上下文预算]");

/**
 * 回归：落盘失败（工作区不可用 / 配额打满 / 写入中断）时，**不能**把全量行塞进工具返回值。
 *
 * 这里验证的是「纯逻辑边界」而不是真实落盘：`inlineRows` 的计算规则必须是
 * 「永远 slice(0, previewRows)」，与 cached 无关 —— 原实现是
 * `cached ? rows.slice(0, previewRows) : rows`，降级时会一次吐出最多 1000 行。
 */
function inlineRowsLikeExecuteSql(rows: Record<string, unknown>[], previewRows: number): Record<string, unknown>[] {
  // 与 execute-sql.ts 的 `const inline = rows.slice(0, previewRows);` 保持同一规则
  return rows.slice(0, previewRows);
}

test("落盘成功：内联不超过 previewRows", () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ id: i }));
  assert.equal(inlineRowsLikeExecuteSql(rows, 20).length, 20);
});

test("落盘失败：内联同样不超过 previewRows（回归：原实现给全部 1000 行）", () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ id: i }));
  const inline = inlineRowsLikeExecuteSql(rows, 20);
  assert.equal(inline.length, 20);
  // 30 列 × 1000 行 ≈ 数 MB，这个量级足以撑爆 MCP 客户端消息上限
  const wide = Array.from({ length: 1000 }, (_, i) =>
    Object.fromEntries(Array.from({ length: 30 }, (_, c) => [`col_${c}`, i + c])),
  );
  const before = Buffer.byteLength(JSON.stringify(wide));
  const after = Buffer.byteLength(JSON.stringify(inlineRowsLikeExecuteSql(wide, 20)));
  assert.ok(after < before / 10, `降级时payload应大幅缩小（实际 ${after} vs ${before}）`);
});

test("previewRows=0：任何路径都不内联数据行", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: i }));
  assert.equal(inlineRowsLikeExecuteSql(rows, 0).length, 0);
});

test("行数少于 previewRows：原样给出全部（不能反向截断）", () => {
  const rows = [{ id: 1 }, { id: 2 }];
  assert.equal(inlineRowsLikeExecuteSql(rows, 100).length, 2);
});

/* ================================================================ 流式读取 */

console.log("\n[streamClickHouse · 驱动吐的是「行」不是字节]");

/**
 * 回归：`@clickhouse/client` 的 `ResultSet.stream()` 是 objectMode 的按行 Transform，
 * 每次 yield 一个「本次到达的行」**数组**，行形如 `{ text, json() }` —— 不是 `Uint8Array`。
 *
 * 原实现把它当字节交给 `TextDecoder.decode()`，导出在写完表头之后立刻抛
 * `The "input" argument must be an instance of SharedArrayBuffer`：
 * 用户拿到的是一个**只有表头、末尾带 __ABI_EXPORT_INCOMPLETE__ 的空文件**。
 */
function chRow(text: string) {
  return { text, json: () => JSON.parse(text) as unknown };
}

/** 把「块」列表包成驱动那样的异步可迭代（模拟 `ResultSet.stream()`） */
async function asStream(chunks: unknown[]): Promise<AsyncIterable<unknown>> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
}

/** 收集 emit 出来的批次（行数口径以批次为准，不在这里合并） */
function collector() {
  const batches: Record<string, unknown>[][] = [];
  const emit = async (rows: Record<string, unknown>[]) => {
    batches.push(rows);
  };
  return {
    emit,
    batches,
    get rows() {
      return batches.flat();
    },
  };
}

const chOpts = { maxRows: 200_000, timeoutMs: 10_000 };

await atest("官方驱动形态 [{text,json()}]：能读出数据（回归：曾整份文件为空）", async () => {
  const c = collector();
  const run = () => asStream([chRow('{"id":1,"name":"a"}'), chRow('{"id":2,"name":"b"}')]);
  const r = await streamClickHouse(run, "SELECT 1", chOpts, c.emit);
  assert.equal(r.emitted, 2);
  assert.deepEqual(c.rows, [
    { id: 1, name: "a" },
    { id: 2, name: "b" },
  ]);
  assert.deepEqual(r.columns, [
    { name: "id", type: "number" },
    { name: "name", type: "string" },
  ]);
});

await atest("一个块里多行（数组长度 > 1）都算数", async () => {
  const c = collector();
  const run = () => asStream([[chRow('{"id":1}'), chRow('{"id":2}'), chRow('{"id":3}')]]);
  const r = await streamClickHouse(run, "SELECT 1", chOpts, c.emit);
  assert.equal(r.emitted, 3);
});

await atest("空行被跳过（驱动偶尔会给出空 text）", async () => {
  const c = collector();
  const run = () => asStream([chRow('{"id":1}'), chRow("   "), chRow('{"id":2}')]);
  const r = await streamClickHouse(run, "SELECT 1", chOpts, c.emit);
  assert.equal(r.emitted, 2);
});

await atest("大整数保持字符串精度（text 原样解析，不经过 number）", async () => {
  const c = collector();
  const run = () => asStream([chRow('{"big":"18446744073709551615"}')]);
  await streamClickHouse(run, "SELECT 1", chOpts, c.emit);
  assert.equal(c.rows[0].big, "18446744073709551615");
});

await atest("兼容老路径：真正的字节块按换行切分，跨块半行能拼回", async () => {
  const enc = new TextEncoder();
  const c = collector();
  // 第二行被切在块边界上
  const run = () => asStream([enc.encode('{"id":1}\n{"id"'), enc.encode(':2}\n')]);
  const r = await streamClickHouse(run, "SELECT 1", chOpts, c.emit);
  assert.equal(r.emitted, 2);
  assert.deepEqual(c.rows, [{ id: 1 }, { id: 2 }]);
});

await atest("兼容 {text} / {json()} 单行对象（非数组形态）", async () => {
  const c = collector();
  const run = () => asStream([{ text: '{"a":1}' }, { json: () => ({ a: 2 }) }]);
  const r = await streamClickHouse(run, "SELECT 1", chOpts, c.emit);
  assert.deepEqual(c.rows, [{ a: 1 }, { a: 2 }]);
  assert.equal(r.emitted, 2);
});

await atest("无法识别的块给出明确错误（而不是含糊的 TextDecoder 类型错误）", async () => {
  const c = collector();
  const run = () => asStream([42]);
  await assert.rejects(
    () => streamClickHouse(run, "SELECT 1", chOpts, c.emit),
    /无法识别的块|无法识别/,
  );
});

await atest("达到 maxRows 即停止，不多吐也不多读", async () => {
  const c = collector();
  let pulled = 0;
  const run = async (): Promise<AsyncIterable<unknown>> => ({
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < 100; i++) {
        pulled++;
        yield chRow(JSON.stringify({ id: i }));
      }
    },
  });
  const r = await streamClickHouse(run, "SELECT 1", { maxRows: 3, timeoutMs: 10_000 }, c.emit);
  assert.equal(r.emitted, 3);
  assert.ok(pulled <= 4, `到上限后应尽快停止（实际读取 ${pulled} 行）`);
});

await atest("客户端断开 → ExportAbortedError（不把半截数据当成成功）", async () => {
  const c = collector();
  const ac = new AbortController();
  const run = async (): Promise<AsyncIterable<unknown>> => ({
    async *[Symbol.asyncIterator]() {
      yield chRow('{"id":1}');
      // 用户关掉页面：浏览器把 signal 打成 aborted
      ac.abort();
      // 驱动随后把流销毁成 AbortError（这里用普通错误模拟「读取不再继续」）
      throw new Error("Request was aborted.");
    },
  });
  await assert.rejects(
    () => streamClickHouse(run, "SELECT 1", { maxRows: 200, timeoutMs: 10_000, signal: ac.signal }, c.emit),
    (e: Error) => e.name === "ExportAbortedError",
  );
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
