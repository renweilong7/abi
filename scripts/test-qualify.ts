/**
 * 表名库限定的单元测试：npx tsx scripts/test-qualify.ts
 * 背景：ClickHouse 连接 database 为空、表在 pd_shanxi 库，裸表名会被解析到 default 并报错。
 */
import assert from "node:assert/strict";
import { buildSchemaIndex, qualifyTableRefs } from "../src/server/semantic/qualify-tables";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

const idx = buildSchemaIndex([
  { name: "public_da_ne_load_forecast", schema: "pd_shanxi" },
  { name: "public_da_clear_energy", schema: "pd_shanxi" },
  { name: "orders", schema: "pd_shanxi" },
]);

console.log("\n[裸表名补全库名]");

test("FROM 后的裸表名被补全", () => {
  const r = qualifyTableRefs("SELECT * FROM public_da_clear_energy", "clickhouse", idx);
  assert.match(r.sql, /"pd_shanxi"\."public_da_clear_energy"/);
  assert.equal(r.added.length, 1);
});

test("子查询里的表也被补全", () => {
  const r = qualifyTableRefs(
    "SELECT * FROM (SELECT * FROM public_da_ne_load_forecast WHERE x=1) t", "clickhouse", idx);
  assert.match(r.sql, /"pd_shanxi"\."public_da_ne_load_forecast"/);
});

test("JOIN 后的表被补全", () => {
  const r = qualifyTableRefs(
    "SELECT * FROM orders o LEFT JOIN public_da_clear_energy e ON o.id=e.id", "clickhouse", idx);
  assert.match(r.sql, /"pd_shanxi"\."orders"/);
  assert.match(r.sql, /"pd_shanxi"\."public_da_clear_energy"/);
});

test("已带库名的引用不重复补", () => {
  const r = qualifyTableRefs('SELECT * FROM pd_shanxi.public_da_clear_energy', "clickhouse", idx);
  assert.equal(r.added.length, 0);
  assert.match(r.sql, /pd_shanxi\.public_da_clear_energy/);
});

test("MySQL 不加库名（连接已绑定库）", () => {
  const r = qualifyTableRefs("SELECT * FROM orders", "mysql", idx);
  assert.equal(r.added.length, 0);
  assert.match(r.sql, /^SELECT \* FROM orders$/);
});

test("SQLite 不加库名", () => {
  assert.equal(qualifyTableRefs("SELECT * FROM orders", "sqlite", idx).added.length, 0);
});

test("字符串字面量里的表名不被改写", () => {
  const sql = "SELECT 'FROM public_da_clear_energy' AS s FROM orders";
  const r = qualifyTableRefs(sql, "clickhouse", idx);
  assert.ok(r.sql.includes("'FROM public_da_clear_energy'"), r.sql);
  assert.match(r.sql, /"pd_shanxi"\."orders"/);
});

test("注释里的表名不被改写", () => {
  const sql = "SELECT * FROM orders -- FROM public_da_clear_energy";
  const r = qualifyTableRefs(sql, "clickhouse", idx);
  assert.ok(r.sql.includes("-- FROM public_da_clear_energy"));
});

test("未知表（CTE / 别名）原样保留", () => {
  const r = qualifyTableRefs("WITH x AS (SELECT 1) SELECT * FROM x", "clickhouse", idx);
  assert.equal(r.added.length, 0);
});

test("重名表（多个库都有）不擅自补，避免猜错库", () => {
  const dup = buildSchemaIndex([
    { name: "orders", schema: "db_a" },
    { name: "orders", schema: "db_b" },
  ]);
  const r = qualifyTableRefs("SELECT * FROM orders", "clickhouse", dup);
  assert.equal(r.added.length, 0, "重名表应保持原样");
});

test("schema=main（SQLite 隐式库）不补", () => {
  const m = buildSchemaIndex([{ name: "orders", schema: "main" }]);
  assert.equal(qualifyTableRefs("SELECT * FROM orders", "clickhouse", m).added.length, 0);
});

test("多张表一次性补全，顺序稳定", () => {
  const r = qualifyTableRefs(
    "SELECT * FROM public_da_ne_load_forecast a JOIN public_da_clear_energy b ON a.d=b.d", "clickhouse", idx);
  assert.equal(r.added.length, 2);
});

console.log("\n[闸门白名单：授权表 vs 召回表]");

test("桥接表不在召回里，但在授权内 → 放行", () => {
  // 修复前：白名单只有召回表，桥接表被误判「未授权」
  const { guardSql } = require("../src/server/semantic/guard");
  const sql = "SELECT * FROM pd_shanxi.sys_dict_info_time";
  // 模拟修复后的白名单：包含授权内但未召回的表
  const r = guardSql(sql, "clickhouse", {
    allowedTables: [
      { schema: "pd_shanxi", name: "public_da_ne_load_forecast" }, // 召回表
      { schema: "pd_shanxi", name: "sys_dict_info_time" },          // 未召回但授权
    ],
  });
  assert.equal(r.ok, true, r.ok ? "" : r.reason);
});

test("真正未授权的表仍然被拦", () => {
  const { guardSql } = require("../src/server/semantic/guard");
  const r = guardSql("SELECT * FROM pd_shanxi.secret_table", "clickhouse", {
    allowedTables: [{ schema: "pd_shanxi", name: "orders" }],
  });
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.reason, /未授权/);
});

console.log(`\n全部${failed === 0 ? "通过" : "结束"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
