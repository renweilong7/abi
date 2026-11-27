/**
 * 执行失败重试的判定单测：npx tsx scripts/test-retry.ts
 */
import assert from "node:assert/strict";
import { shouldRetryExecution } from "../src/server/semantic/sql-retry";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

console.log("\n[可修复：SQL 写错，值得重试]");

test("ClickHouse 未知标识符", () => {
  const v = shouldRetryExecution("Code: 47. DB::Exception: Unknown identifier: node_clear_price", 1);
  assert.equal(v.retry, true);
  assert.ok(v.hint);
});
test("ClickHouse 函数参数错误", () => {
  assert.equal(shouldRetryExecution("Illegal type UInt8 of argument of function like", 1).retry, true);
});
test("ClickHouse 语法错误", () => {
  assert.equal(shouldRetryExecution("Syntax error: failed at position 11", 1).retry, true);
});
test("MySQL 未知列", () => {
  assert.equal(shouldRetryExecution("Unknown column 'amount' in 'field list'", 1).retry, true);
});
test("PostgreSQL 列不存在", () => {
  assert.equal(shouldRetryExecution('column "foo" does not exist', 1).retry, true);
});
test("SQLite 无此列", () => {
  assert.equal(shouldRetryExecution("no such column: xyz", 1).retry, true);
});
test("表不存在（库名/表名写错）", () => {
  assert.equal(shouldRetryExecution("Table default.foo doesn't exist", 1).retry, true);
});

test("ClickHouse 类型不兼容（UNION 合并 Float64/Decimal）", () => {
  const msg = "There is no supertype for types Float64, Decimal(18, 5), Decimal(18, 5) because some of them have no lossless conversion to Decimal.";
  const v = shouldRetryExecution(msg, 1);
  assert.equal(v.retry, true);
  assert.match(v.reason, /疑似 SQL 写错/, "应被识别为可修复，而不是走兜底");
});

console.log("\n[不可修复：重试无意义]");

test("查询超时", () => {
  assert.equal(shouldRetryExecution("查询超时", 1).retry, false);
  assert.equal(shouldRetryExecution("Query timeout exceeded", 1).retry, false);
});
test("连接失败", () => {
  assert.equal(shouldRetryExecution("connect ECONNREFUSED 10.1.2.86:8123", 1).retry, false);
});
test("权限不足", () => {
  assert.equal(shouldRetryExecution("Access denied for user", 1).retry, false);
});
test("内存超限", () => {
  assert.equal(shouldRetryExecution("Memory limit exceeded", 1).retry, false);
});

console.log("\n[边界]");

test("达到最大次数后不再重试", () => {
  assert.equal(shouldRetryExecution("Unknown identifier: x", 2, 2).retry, false);
  assert.equal(shouldRetryExecution("Unknown identifier: x", 1, 2).retry, true);
});
test("未识别的错误默认重试一次", () => {
  const v = shouldRetryExecution("some weird db error", 1);
  assert.equal(v.retry, true);
});
test("空消息不崩，仍可重试", () => {
  assert.equal(shouldRetryExecution("", 1).retry, true);
});
test("可修复错误会带修正提示", () => {
  const v = shouldRetryExecution("Unknown column 'a'", 1);
  assert.ok(v.hint && v.hint.includes("修正"));
});

console.log("\n[降级策略：宽表链路失败后由模型直写]");

test("宽表 SQL 的类型错误被判为可修复（触发降级重试）", () => {
  // 引擎生成的宽表 SQL 出错时，模型直写有机会绕过引擎的固定写法
  const v = shouldRetryExecution("There is no supertype for types Float64, Decimal(18, 5)", 1, 2);
  assert.equal(v.retry, true);
  assert.match(v.reason, /疑似 SQL 写错/);
});

test("降级只发生一次：第 2 次失败不再重试", () => {
  assert.equal(shouldRetryExecution("Unknown identifier: x", 2, 2).retry, false);
});

console.log("\n[资源 / 权限类错误：不得白跑重试]");

/**
 * 这些报错即使重写 SQL 也不会好转，重试只是让用户多等一轮。
 * 由该用例锁定 —— 曾因正则只认英文短语，漏掉了 ClickHouse 的下划线大写错误码。
 */
test("ClickHouse MEMORY_LIMIT_EXCEEDED 不重试", () => {
  assert.equal(shouldRetryExecution("Code: 241. DB::Exception: ... (MEMORY_LIMIT_EXCEEDED)", 1, 2).retry, false);
  assert.equal(shouldRetryExecution("Memory limit exceeded for query", 1, 2).retry, false);
});

test("ACCESS_DENIED 与 Authentication failed 不重试", () => {
  assert.equal(shouldRetryExecution("Code: 497. ... (ACCESS_DENIED)", 1, 2).retry, false);
  assert.equal(shouldRetryExecution("Code: 516. Authentication failed: password is incorrect", 1, 2).retry, false);
  assert.equal(shouldRetryExecution('password authentication failed for user "x"', 1, 2).retry, false);
});

test("并发过多 / 分区过多 不重试", () => {
  assert.equal(shouldRetryExecution("Code: 202. ... (TOO_MANY_SIMULTANEOUS_QUERIES)", 1, 2).retry, false);
  assert.equal(shouldRetryExecution("Too many parts to merge", 1, 2).retry, false);
});

test("连接被关闭不重试", () => {
  assert.equal(shouldRetryExecution("Connection is closed", 1, 2).retry, false);
  assert.equal(shouldRetryExecution("read ECONNRESET", 1, 2).retry, false);
});

test("SQL 写错仍然重试（不能被上面的规则误伤）", () => {
  assert.equal(shouldRetryExecution("Code: 47. Missing columns: 'x'", 1, 2).retry, true);
  assert.equal(shouldRetryExecution("Unknown column 'y' in 'field list'", 1, 2).retry, true);
});

console.log(`\n全部${failed === 0 ? "通过" : "结束"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
