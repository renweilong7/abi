/**
 * 派生字段展开的单测：SQL 里的指标名 → 治理口径表达式
 *
 * 直接测生产函数（maskLiterals / findBareOccurrences），不复刻逻辑——
 * 否则测试和实现一起错的时候会一起通过。
 */
import assert from "node:assert/strict";
import { maskLiterals, findBareOccurrences } from "../src/server/fields/expand";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

console.log("\n[字面量掩码]");
test("普通 SQL 原样保留（掩码只作用于字符串与注释）", () => {
  const sql = "SELECT 客单价 FROM t";
  assert.equal(maskLiterals(sql), sql, "掩码不应改动字符串外的字符");
});
test("字符串内容被抹掉", () => {
  const sql = "SELECT '客单价' AS x";
  const masked = maskLiterals(sql);
  assert.equal(masked.length, sql.length, "长度必须不变（下标对齐）");
  assert.ok(!masked.includes("客单价"));
});
test("转义单引号不破坏掩码", () => {
  const sql = "SELECT 'it''s ok' FROM t";
  assert.equal(maskLiterals(sql).length, sql.length);
});
test("行注释被抹掉", () => {
  const sql = "SELECT 1 -- 客单价\nFROM t";
  assert.ok(!maskLiterals(sql).includes("客单价"));
});
test("块注释被抹掉", () => {
  assert.ok(!maskLiterals("SELECT /* 客单价 */ 1").includes("客单价"));
});

console.log("\n[裸标识符识别]");
test("中文指标名能被识别", () => {
  const found = findBareOccurrences("SELECT 客单价 FROM orders", ["客单价"]);
  assert.equal(found.length, 1);
  assert.equal(found[0].name, "客单价");
});
test("英文 key 能被识别", () => {
  assert.equal(findBareOccurrences("SELECT avg_order_value FROM t", ["avg_order_value"]).length, 1);
});
test("字符串里的同名不算引用", () => {
  assert.equal(findBareOccurrences("SELECT '客单价' AS label", ["客单价"]).length, 0);
});
test("带表前缀的引用不算指标（o.amount 是列）", () => {
  assert.equal(findBareOccurrences("SELECT o.amount FROM orders o", ["amount"]).length, 0);
});
test("带引号的列引用不算指标", () => {
  assert.equal(findBareOccurrences('SELECT o."amount" FROM orders o', ["amount"]).length, 0);
});
test("多处出现都能识别", () => {
  assert.equal(findBareOccurrences("SELECT 客单价 FROM t ORDER BY 客单价", ["客单价"]).length, 2);
});
test("不在名单里的词不返回", () => {
  assert.equal(findBareOccurrences("SELECT other FROM t", ["客单价"]).length, 0);
});

console.log("\n[替换正确性]");
const REP = "(SUM(t.amount) / NULLIF(COUNT(*), 0))";
function expand(sql: string, name: string, rep: string) {
  const occ = findBareOccurrences(sql, [name]).sort((a, b) => b.start - a.start);
  let out = sql;
  for (const o of occ) out = out.slice(0, o.start) + rep + out.slice(o.end);
  return out;
}
test("单处替换", () => {
  assert.equal(expand("SELECT 客单价 FROM t", "客单价", REP), `SELECT ${REP} FROM t`);
});
test("多处替换（从右往左不错位）", () => {
  assert.equal(expand("SELECT 客单价 FROM t ORDER BY 客单价", "客单价", REP), `SELECT ${REP} FROM t ORDER BY ${REP}`);
});
test("字符串里的不替换", () => {
  const out = expand("SELECT '客单价' AS x, 客单价 FROM t", "客单价", REP);
  assert.ok(out.includes("'客单价'"), "字符串内的内容不能被替换");
  assert.ok(out.includes(REP));
});
test("列引用不替换", () => {
  const out = expand("SELECT o.amount, amount FROM t o", "amount", REP);
  assert.ok(out.startsWith("SELECT o.amount"), "带前缀的列引用保持原样");
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
