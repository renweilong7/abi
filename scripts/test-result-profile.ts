/**
 * 结果集 profile · 纯函数单测（不连库）
 *
 *   npx tsx scripts/test-result-profile.ts
 *
 * 重点不是统计值本身，而是**判定纪律**：
 *   - 被截断的结果不能给 min/max（ORDER BY … LIMIT 下 min 是虚假的）
 *   - 脱敏列不能带出任何统计
 *   - 高基数列不能给 top3、长文本必须截断
 * 任何一条错了，模型都会把「局部」当「全局」回答用户。
 */
import assert from "node:assert/strict";
import { buildResultProfile } from "../src/server/tools/result-profile";
import type { ResultColumn } from "../src/server/workspace/types";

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

const cols = (...specs: [string, string][]): ResultColumn[] =>
  specs.map(([name, dataType]) => ({ name, dataType }));

const rows = (...r: Record<string, unknown>[]) => r;

console.log("\n[计数与空值]");

test("空值数与去重基数", () => {
  const p = buildResultProfile(
    cols(["status", "TEXT"]),
    rows({ status: "A类" }, { status: "A类" }, { status: null }, { status: "B类" }),
    { isComplete: true },
  );
  const c = p.columns[0]!;
  assert.equal(c.nullCount, 1);
  assert.equal(c.distinctCount, 2);
});

test("整列全 NULL 时 nullCount 等于行数、distinctCount 为 0", () => {
  const p = buildResultProfile(cols(["x", "TEXT"]), rows({ x: null }, { x: null }), { isComplete: true });
  assert.equal(p.columns[0]!.nullCount, 2);
  assert.equal(p.columns[0]!.distinctCount, 0);
});

test("去重基数超过上限时记 1000+ 而不是继续涨", () => {
  const many = Array.from({ length: 1200 }, (_, i) => ({ id: `id-${i}` }));
  const p = buildResultProfile(cols(["id", "TEXT"]), many, { isComplete: true });
  assert.equal(p.columns[0]!.distinctCount, "1000+");
});

console.log("\n[数值列 / 日期列]");

test("完整结果给 min/max，不给 avg", () => {
  const p = buildResultProfile(
    cols(["amt", "NUMERIC"]),
    rows({ amt: 10 }, { amt: 30 }, { amt: 20 }),
    { isComplete: true },
  );
  const c = p.columns[0]!;
  assert.equal(c.min, 10);
  assert.equal(c.max, 30);
  assert.equal("avg" in c, false, "avg 对截断与缺失极敏感，明确不提供");
});

test("数值字符串不参与数值 min/max（驱动给 NUMERIC 的可能是字符串）", () => {
  const p = buildResultProfile(cols(["amt", "NUMERIC"]), rows({ amt: "9.5" }, { amt: "10" }), { isComplete: true });
  const c = p.columns[0]!;
  assert.equal(c.min, undefined, "字符串形式的数字不猜，宁可少给");
  assert.equal(c.max, undefined);
});

test("日期字符串不会被当成数值解析（回归：Date.parse 宽松规则曾把日期算成数字）", () => {
  const p = buildResultProfile(cols(["amt", "NUMERIC"]), rows({ amt: "2026-01-02" }, { amt: "2026-01-03" }), {
    isComplete: true,
  });
  assert.equal(p.columns[0]!.min, undefined);
});

test("日期列给 ISO 字符串形式的 min/max", () => {
  const p = buildResultProfile(
    cols(["d", "TIMESTAMPTZ"]),
    rows({ d: new Date("2026-01-02T00:00:00Z") }, { d: new Date("2026-01-01T00:00:00Z") }),
    { isComplete: true },
  );
  const c = p.columns[0]!;
  assert.equal(c.min, "2026-01-01T00:00:00.000Z");
  assert.equal(c.max, "2026-01-02T00:00:00.000Z");
});

test("isComplete=false 时**不给** min/max，scope 标 truncated", () => {
  const p = buildResultProfile(
    cols(["amt", "NUMERIC"], ["d", "DATE"]),
    rows({ amt: 1, d: "2026-01-01" }, { amt: 2, d: "2026-01-02" }),
    { isComplete: false },
  );
  assert.equal(p.scope, "truncated");
  for (const c of p.columns) {
    assert.equal("min" in c, false, `${c.name} 不该有 min`);
    assert.equal("max" in c, false, `${c.name} 不该有 max`);
  }
  assert.equal(p.basedOnRows, 2);
});

console.log("\n[文本列 top3]");

test("基数小的文本列给 top3，按频次降序", () => {
  const p = buildResultProfile(
    cols(["s", "TEXT"]),
    rows({ s: "B" }, { s: "A" }, { s: "A" }, { s: "C" }, { s: "A" }),
    { isComplete: true },
  );
  const top = p.columns[0]!.top3!;
  assert.deepEqual(top[0], { value: "A", count: 3 });
  assert.equal(top.length, 3, "A / B / C 三个取值");
});

test("基数 > 20 的高基数列不给 top3", () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ name: `u${i}` }));
  const p = buildResultProfile(cols(["name", "TEXT"]), many, { isComplete: true });
  assert.equal(p.columns[0]!.top3, undefined);
});

test("长文本被截断到 40 字 + 省略号", () => {
  const long = "备注".repeat(60);
  const p = buildResultProfile(cols(["memo", "TEXT"]), rows({ memo: long }, { memo: long }), { isComplete: true });
  const v = p.columns[0]!.top3![0]!.value;
  assert.ok(v.length <= 41, `实际长度 ${v.length}`);
  assert.ok(v.endsWith("…"));
});

test("数值列不给 top3（min/max 已经覆盖）", () => {
  const p = buildResultProfile(cols(["n", "BIGINT"]), rows({ n: 1 }, { n: 2 }), { isComplete: true });
  assert.equal(p.columns[0]!.top3, undefined);
});

console.log("\n[脱敏列]");

test("脱敏列只留 masked 标记，不带 nullCount 之外的统计", () => {
  const p = buildResultProfile(
    cols(["phone", "TEXT"]),
    rows({ phone: "******" }, { phone: "******" }),
    { isComplete: true, maskedColumns: ["phone"] },
  );
  const c = p.columns[0]!;
  assert.equal(c.masked, true);
  assert.equal(c.top3, undefined, "脱敏列的取值毫无意义，不能带出去");
  assert.equal("min" in c, false);
});

console.log("\n[整体结构]");

test("scope=full、basedOnRows 等于传入行数", () => {
  const p = buildResultProfile(cols(["a", "TEXT"]), rows({ a: 1 }, { a: 2 }, { a: 3 }), { isComplete: true });
  assert.equal(p.scope, "full");
  assert.equal(p.basedOnRows, 3);
});

test("空结果集不抛错", () => {
  const p = buildResultProfile(cols(["a", "TEXT"]), [], { isComplete: true });
  assert.equal(p.basedOnRows, 0);
  assert.equal(p.columns[0]!.nullCount, 0);
});

console.log(`\n全部通过：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
