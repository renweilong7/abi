/**
 * 结果表引用（abi://）与语义护栏 · 纯函数单测（不连库）
 *
 *   npx tsx scripts/test-refs.ts
 *
 * 这一层是所有「多步分析」的入口过滤，坏了就是错数据或漏权限，
 * 所以用例要覆盖：真实形态、伪装形态（字符串/注释里的 FROM）、边界（逗号列表、别名）。
 */
import assert from "node:assert/strict";
import {
  cacheTableName,
  expandSelectStar,
  findMaskedMisuse,
  hasAggregate,
  hasJoin,
  replaceResultRefs,
  scanResultRefs,
} from "../src/server/tools/refs";
import { fixChineseIdentifiers } from "../src/server/sql/fixup";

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

const WS = { workspace: true };
const PHYS = { workspace: false };

console.log("\n[scanResultRefs · 识别]");

test("abi:// 形态：识别 runId", () => {
  const refs = scanResultRefs(`SELECT * FROM abi://run_abc123def4`, WS);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].runId, "run_abc123def4");
  assert.equal(refs[0].kind, "abi");
});

test("abi:// 带别名：别名被读到", () => {
  const refs = scanResultRefs(`SELECT x.a FROM abi://run_abc123def4 x`, WS);
  assert.equal(refs[0].alias, "x");
});

test("abi:// 带 AS 别名", () => {
  const refs = scanResultRefs(`SELECT s.a FROM abi://run_abc123def4 AS s`, WS);
  assert.equal(refs[0].alias, "s");
});

test("run_cache.\"run_x\" 内部形态", () => {
  const refs = scanResultRefs(`SELECT * FROM run_cache."run_abc123def4"`, WS);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].runId, "run_abc123def4");
  assert.equal(refs[0].kind, "internal");
});

test("裸写 run_xxx：只在 workspace 模式下识别", () => {
  assert.equal(scanResultRefs(`SELECT * FROM run_abc123def4`, WS).length, 1);
  assert.equal(scanResultRefs(`SELECT * FROM run_abc123def4`, PHYS).length, 0);
});

test("JOIN 两侧的引用都能识别", () => {
  const refs = scanResultRefs(
    `SELECT * FROM abi://run_abc123def4 a JOIN abi://run_def456ghi7 b ON a.id = b.id`,
    WS,
  );
  assert.deepEqual(
    refs.map((r) => r.runId),
    ["run_abc123def4", "run_def456ghi7"],
  );
});

test("逗号列表的多张结果表都能识别", () => {
  const refs = scanResultRefs(`SELECT * FROM abi://run_abc123def4 a, abi://run_def456ghi7 b WHERE a.id = b.id`, WS);
  assert.equal(refs.length, 2, `实际 ${refs.length}`);
});

test("注释里的 from abi://x 不算引用", () => {
  const refs = scanResultRefs(`SELECT 1 -- from abi://run_abc123def4\n`, WS);
  assert.equal(refs.length, 0);
});

test("字符串字面量里的 from abi://x 不算引用", () => {
  const refs = scanResultRefs(`SELECT 'from abi://run_abc123def4' AS note`, WS);
  assert.equal(refs.length, 0);
});

test("同一个引用被多个模式命中时只算一次", () => {
  // run_cache."run_x" 里的 run_x 也会被裸写模式命中
  const refs = scanResultRefs(`SELECT * FROM run_cache."run_abc123def4"`, WS);
  assert.equal(refs.length, 1);
});

test("schema 名 run_cache 不会被误认成 runId（宽松匹配会吃掉它）", () => {
  const refs = scanResultRefs(`SELECT * FROM run_cache."run_abc123def4"`, WS);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].runId, "run_abc123def4");
  assert.equal(refs[0].kind, "internal");
});

test("非 run_+10 位的名字不当成结果表引用", () => {
  assert.equal(scanResultRefs(`SELECT * FROM run_cache.x`, WS).length, 0);
  assert.equal(scanResultRefs(`SELECT * FROM run_short`, WS).length, 0);
});

console.log("\n[replaceResultRefs · 改写]");

test("abi:// 改写为 run_cache.\"runId\" 并补别名", () => {
  const sql = `SELECT * FROM abi://run_abc123def4`;
  const out = replaceResultRefs(sql, scanResultRefs(sql, WS));
  assert.equal(out, `SELECT * FROM run_cache."run_abc123def4" AS "run_abc123def4"`);
});

test("已有别名时沿用，不重复补", () => {
  const sql = `SELECT x.a FROM abi://run_abc123def4 x`;
  const out = replaceResultRefs(sql, scanResultRefs(sql, WS));
  assert.equal(out, `SELECT x.a FROM run_cache."run_abc123def4" x`);
});

test("JOIN 两侧同时改写（从后往前替换，下标不漂移）", () => {
  const sql = `SELECT * FROM abi://run_abc123def4 a JOIN abi://run_def456ghi7 b ON a.id = b.id`;
  const out = replaceResultRefs(sql, scanResultRefs(sql, WS));
  assert.ok(out.includes(`run_cache."run_abc123def4" a`), out);
  assert.ok(out.includes(`run_cache."run_def456ghi7" b`), out);
  assert.ok(!out.includes("abi://"), out);
});

test("改写后 SQL 里不再出现 abi://（否则 guard 会把它读成表名 abi）", () => {
  const sql = `WITH t AS (SELECT * FROM abi://run_abc123def4) SELECT * FROM t`;
  const out = replaceResultRefs(sql, scanResultRefs(sql, WS));
  assert.ok(!out.includes("abi://"), out);
});

test("cacheTableName 对 runId 加引号，防注入", () => {
  assert.equal(cacheTableName("run_abc123def4"), `run_cache."run_abc123def4"`);
});

test("sql-fixup 不会把 abi:// 当中文标识符破坏掉", () => {
  const sql = `SELECT 区域 FROM abi://run_abc123def4`;
  const r = fixChineseIdentifiers(sql, "postgres");
  assert.ok(r.sql.includes("abi://run_abc123def4"), r.sql);
});

console.log("\n[语义护栏]");

test("hasAggregate：SUM/COUNT/AVG 命中", () => {
  assert.equal(hasAggregate("SELECT sum(x) FROM t"), true);
  assert.equal(hasAggregate("SELECT COUNT(*) FROM t"), true);
  assert.equal(hasAggregate("SELECT avg(x) FROM t"), true);
});

test("hasAggregate：普通投影不命中", () => {
  assert.equal(hasAggregate("SELECT a, b FROM t"), false);
});

test("hasAggregate：字符串里的 sum( 不命中", () => {
  assert.equal(hasAggregate("SELECT 'sum(x)' AS note FROM t"), false);
});

test("hasJoin：显式 JOIN 与逗号连接都算", () => {
  assert.equal(hasJoin("SELECT * FROM a JOIN b ON a.id = b.id"), true);
  assert.equal(hasJoin("SELECT * FROM a LEFT JOIN b ON a.id = b.id"), true);
  assert.equal(hasJoin("SELECT * FROM a"), false);
});

test("findMaskedMisuse：脱敏列出现在 GROUP BY 命中", () => {
  const hit = findMaskedMisuse(`SELECT secret, count(*) FROM abi://run_abc123def4 GROUP BY secret`, ["secret"]);
  assert.ok(hit && hit.includes("GROUP BY"), String(hit));
});

test("findMaskedMisuse：脱敏列出现在 JOIN ON 命中", () => {
  const hit = findMaskedMisuse(
    `SELECT * FROM abi://run_abc123def4 a JOIN abi://run_def456ghi7 b ON a.secret = b.secret`,
    ["secret"],
  );
  assert.ok(hit && hit.includes("JOIN ON"), String(hit));
});

test("findMaskedMisuse：脱敏列出现在聚合参数命中", () => {
  const hit = findMaskedMisuse(`SELECT count(secret) FROM abi://run_abc123def4`, ["secret"]);
  assert.ok(hit, String(hit));
});

test("findMaskedMisuse：只在普通投影里出现不算（SELECT secret 是合法读取）", () => {
  const hit = findMaskedMisuse(`SELECT secret FROM abi://run_abc123def4 WHERE id = 1`, ["secret"]);
  assert.equal(hit, null);
});

test("findMaskedMisuse：没有脱敏列时恒为 null", () => {
  assert.equal(findMaskedMisuse(`SELECT secret FROM t GROUP BY secret`, []), null);
});

test("findMaskedMisuse：ORDER BY 里的脱敏列也拦（脱敏后排序无意义）", () => {
  const hit = findMaskedMisuse(`SELECT id FROM abi://run_abc123def4 ORDER BY secret`, ["secret"]);
  assert.ok(hit && hit.includes("ORDER BY"), String(hit));
});

console.log("\n[expandSelectStar]");

test("简单的 SELECT * 被展开为显式列清单（不出 _abi_user）", () => {
  const sql = `SELECT * FROM run_cache."run_abc123def4"`;
  const out = expandSelectStar(sql, new Map([["run_abc123def4", ["a", "b"]]]));
  assert.equal(out, `SELECT "a", "b" FROM run_cache."run_abc123def4"`);
});

test("SELECT * 带 WHERE 也能展开", () => {
  const sql = `SELECT * FROM run_cache."run_abc123def4" WHERE a > 1`;
  const out = expandSelectStar(sql, new Map([["run_abc123def4", ["a"]]]));
  assert.ok(out.startsWith(`SELECT "a" FROM`), out);
});

test("拿不到列清单时原样返回（宁可让 PG 报错，也不猜）", () => {
  const sql = `SELECT * FROM run_cache."run_abc123def4"`;
  assert.equal(expandSelectStar(sql, new Map()), sql);
});

test("JOIN 形态不展开（只处理单表简单形态）", () => {
  const sql = `SELECT * FROM run_cache."run_abc123def4" a JOIN run_cache."run_def456ghi7" b ON a.x = b.x`;
  const out = expandSelectStar(sql, new Map([["run_abc123def4", ["a"]]]));
  assert.equal(out, sql);
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
