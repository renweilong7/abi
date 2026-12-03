/**
 * SQL AST 层单测（不连库）
 *
 *   npx tsx scripts/test-sql-ast.ts
 *
 * 这一层只负责「可解析则给出确定答案，否则返回 null 让上层回退」。
 * 重点验证：方言映射、CTE 名、逗号连接、子查询、DML 识别、ClickHouse 回退。
 */
import assert from "node:assert/strict";
import { parseSql, supportsAst } from "../src/server/sql/ast";
import { guardSql } from "../src/server/sql/guard";
import { extractEstimatedRows } from "../src/server/tools/execute-sql";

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

console.log("\n[AST · 解析]");

test("普通 JOIN：表名、别名、db 都能取到", () => {
  const r = parseSql(`SELECT * FROM "public"."fact_orders" o LEFT JOIN dim_customer d ON o.customer_id = d.customer_id`, "postgres");
  assert.ok(r);
  assert.deepEqual(r.tables.map((t) => `${t.db ? t.db + "." : ""}${t.table}/${t.alias}`), ["public.fact_orders/o", "dim_customer/d"]);
  assert.equal(r.type, "select");
});

test("CTE 名可识别，且 CTE 内的物理表也能扫到", () => {
  const r = parseSql(`WITH t AS (SELECT * FROM fact_returns) SELECT * FROM t`, "postgres");
  assert.ok(r);
  assert.deepEqual([...r.ctes], ["t"]);
  assert.ok(r.tables.some((t) => t.table === "fact_returns"));
});

test("逗号连接的表也在 from 里", () => {
  const r = parseSql(`SELECT * FROM a i, b p WHERE i.x = p.x`, "postgres");
  assert.ok(r);
  assert.deepEqual(r.tables.map((t) => t.table), ["a", "b"]);
});

test("子查询里的表会递归扫到", () => {
  const r = parseSql(`SELECT * FROM (SELECT * FROM fact_orders) x JOIN dim_customer c ON x.customer_id = c.customer_id`, "postgres");
  assert.ok(r);
  assert.ok(r.tables.some((t) => t.table === "fact_orders"));
  assert.deepEqual(r.tables.map((t) => t.table), ["dim_customer", "fact_orders"]);
});

test("hasLimit 只看顶层，不被子查询的 LIMIT 骗过", () => {
  assert.equal(parseSql(`SELECT * FROM (SELECT * FROM t LIMIT 5) x`, "postgres")?.hasLimit, false);
  assert.equal(parseSql(`SELECT * FROM t LIMIT 5`, "postgres")?.hasLimit, true);
});

test("DML 能被识别出 type", () => {
  assert.equal(parseSql(`DELETE FROM t`, "postgres")?.type, "delete");
});

test("ClickHouse 不支持 AST → null", () => {
  assert.equal(supportsAst("clickhouse"), false);
  assert.equal(parseSql(`SELECT 1`, "clickhouse"), null);
});

test("解析不了的写法返回 null（调用方回退正则）", () => {
  // 逐字复现实测失败的那句：带 AS 别名的 LEFT JOIN 后面接逗号连接
  const sql = `SELECT * FROM "public"."fact_orders" o LEFT JOIN dim_customer AS d ON o.customer_id = d.customer_id, dim_region r`;
  assert.equal(parseSql(sql, "postgres"), null);
});

test("解析器漏表时整体判为失败（防止权限校验漏表）", () => {
  // 实测缺陷：`JOIN b ON … , c` 里 c 会被吞进 ON 表达式，from 里只有 a、b。
  // 若直接采信这份 AST，guard 就看不到表 c → 越权。完整性自检必须把它拦下。
  assert.equal(parseSql(`SELECT * FROM a JOIN b ON a.x = b.x, c`, "postgres"), null);
});

test("正常的多表写法不影响完整性自检", () => {
  assert.ok(parseSql(`SELECT * FROM a, b WHERE a.x = b.x`, "postgres"));
  assert.ok(parseSql(`SELECT * FROM a JOIN b ON a.x = b.x JOIN c ON b.y = c.y`, "postgres"));
});

console.log("\n[guard · 改用 AST 后的行为]");

const scope = { allowedTables: [{ schema: "public", name: "fact_orders" }, { schema: "public", name: "a" }, { schema: "public", name: "b" }] };

test("子查询带 LIMIT 时，顶层仍会补探针 LIMIT（= maxRows + 1，原正则漏洞）", () => {
  const r = guardSql(`SELECT * FROM (SELECT * FROM fact_orders LIMIT 5) x`, "postgres", scope, 100);
  assert.ok(r.ok);
  // 补 maxRows + 1：多取的那一行用来判定「原库还有更多」（见 guard.ts 注释）
  assert.match(r.sql, /LIMIT 101$/);
});

test("顶层已有 LIMIT 时不重复追加", () => {
  const r = guardSql(`SELECT * FROM fact_orders LIMIT 10`, "postgres", scope, 100);
  assert.ok(r.ok);
  assert.equal(r.warnings.length, 0);
});

test("非 SELECT 被拒", () => {
  const r = guardSql(`DELETE FROM fact_orders`, "postgres", scope, 100);
  assert.equal(r.ok, false);
});

test("CTE 名不会被当成未授权表", () => {
  const r = guardSql(`WITH t AS (SELECT * FROM fact_orders) SELECT * FROM t`, "postgres", scope, 100);
  assert.ok(r.ok, JSON.stringify(r));
});

test("ClickHouse 走回退路径仍能工作", () => {
  const r = guardSql(`SELECT * FROM fact_orders`, "clickhouse", scope, 100);
  assert.ok(r.ok);
  // 与其它方言同口径：补的是探针 maxRows + 1
  assert.match(r.sql, /LIMIT 101$/);
});

console.log("\n[dryRun · 估算行数]");

test("取瓶颈节点的扫描行数，而不是顶层 Limit 的输出行数", () => {
  const plan = `Limit  (cost=2132.56..2132.61 rows=5 width=12)
  ->  HashAggregate  (cost=2132.56..2132.61 rows=5 width=12)
        ->  Seq Scan on fact_orders  (cost=0.00..1858.47 rows=54818 width=4)`;
  assert.equal(extractEstimatedRows(plan), 54818);
});

test("没有行数信息时返回 undefined，不编造", () => {
  assert.equal(extractEstimatedRows(`SCAN TABLE fact_orders`), undefined);
});

console.log(`\n全部通过：${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
