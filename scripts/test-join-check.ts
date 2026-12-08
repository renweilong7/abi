/**
 * JOIN 治理校验 · 纯逻辑单测（不连业务库）
 *
 *   npx tsx scripts/test-join-check.ts
 *
 * 重点验证「规范化后再比较」的几条纪律 —— 它们决定了误报率，
 * 一旦误报多，模型就会学会忽略 warning，这个功能就等于不存在。
 */
import assert from "node:assert/strict";
import { checkJoins, extractOnKeys, type JoinGovernance } from "../src/server/govern/join-check";
import { isPairingComplete, onCondition } from "../src/server/govern/relation-conditions";

/* ---------------------------------------------------------------- 桩数据 */

function gov(edges: { left: string; right: string; pairs: [string, string][] }[]): JoinGovernance {
  const byName = new Map<string, string>();
  const adj = new Map<string, { edge: any; otherId: string }[]>();
  const link = (a: string, b: string, e: any) => {
    const list = adj.get(a) ?? [];
    list.push({ edge: e, otherId: b });
    adj.set(a, list);
  };
  edges.forEach((e, i) => {
    byName.set(e.left, e.left);
    byName.set(e.right, e.right);
    const edge = { id: `r${i}`, leftId: e.left, rightId: e.right, pairs: e.pairs, cardinality: "many_to_one" };
    link(e.left, e.right, edge);
    link(e.right, e.left, edge);
  });
  return { byName, adj };
}

const G = gov([
  { left: "orders", right: "customer", pairs: [["customer_id", "customer_id"]] },
  { left: "items", right: "orders", pairs: [["order_id", "order_id"]] },
  // 复合键
  { left: "items", right: "product", pairs: [["product_id", "id"], ["tenant_id", "tenant_id"]] },
]);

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

const status = (sql: string) => checkJoins(sql, G).checks.map((c) => c.status);

console.log("\n[JOIN 治理校验 · 规范化]");

test("别名会被解析回真实表名", () => {
  assert.deepEqual(status(`SELECT * FROM orders o JOIN customer c ON o.customer_id = c.customer_id`), ["governed"]);
});

test("忽略左右顺序：b.y = a.x 与 a.x = b.y 等价", () => {
  assert.deepEqual(status(`SELECT * FROM customer c JOIN orders o ON c.customer_id = o.customer_id`), ["governed"]);
});

test("忽略大小写与引号", () => {
  assert.deepEqual(status(`SELECT * FROM "ORDERS" o JOIN "Customer" c ON o."Customer_ID" = c."CUSTOMER_ID"`), ["governed"]);
});

test("复合键忽略列顺序", () => {
  // 治理：product_id=id AND tenant_id=tenant_id；SQL 反过来写
  assert.deepEqual(
    status(`SELECT * FROM items i JOIN product p ON i.tenant_id = p.tenant_id AND i.product_id = p.id`),
    ["governed"],
  );
});

test("带 schema 前缀的表名也能识别", () => {
  assert.deepEqual(status(`SELECT * FROM public.orders o JOIN public.customer c ON o.customer_id = c.customer_id`), ["governed"]);
});

console.log("\n[JOIN 治理校验 · 判定]");

test("连接键不同于治理配置 → key_mismatch", () => {
  const r = checkJoins(`SELECT * FROM orders o JOIN customer c ON o.channel_id = c.customer_id`, G);
  assert.equal(r.checks[0].status, "key_mismatch");
  assert.match(r.warnings[0], /不同于治理配置/);
});

test("经中转表连上 → indirect，并给出中转表", () => {
  const r = checkJoins(`SELECT * FROM orders o JOIN product p ON o.order_id = p.id`, G);
  assert.equal(r.checks[0].status, "indirect");
  assert.deepEqual(r.checks[0].via, ["items"]);
});

test("完全没有治理关联 → ungoverned", () => {
  const g2 = gov([{ left: "a", right: "b", pairs: [["x", "x"]] }]);
  g2.byName.set("c", "c");
  const r = checkJoins(`SELECT * FROM a JOIN c ON a.x = c.y`, g2);
  assert.equal(r.checks[0].status, "ungoverned");
  assert.match(r.warnings[0], /未经治理校验/);
});

test("CTE 名不当作表", () => {
  assert.deepEqual(status(`WITH t AS (SELECT * FROM items) SELECT * FROM t JOIN orders o ON t.order_id = o.order_id`), ["governed"]);
});

test("字符串与注释里的等号不算连接键", () => {
  assert.deepEqual(status(`SELECT * FROM orders o JOIN customer c ON o.customer_id = c.customer_id WHERE o.note = 'a.b = c.d' -- x.y = z.w`), ["governed"]);
});

test("单表 / 无 JOIN 不产生结论", () => {
  assert.deepEqual(checkJoins(`SELECT * FROM orders`, G).checks, []);
});

console.log("\n[JOIN 治理校验 · 措辞与去重]");

test("措辞只陈述差异，不含「错误」二字", () => {
  const r = checkJoins(`SELECT * FROM orders o JOIN customer c ON o.channel_id = c.customer_id`, G);
  assert.ok(!/错误/.test(r.warnings.join("")), r.warnings.join(""));
});

test("同一对表走的是表名，不是内部 id", () => {
  const r = checkJoins(`SELECT * FROM orders o JOIN customer c ON o.channel_id = c.customer_id`, G);
  assert.equal(r.checks[0].left, "orders");
  assert.ok(!/obj_|r\d/.test(r.warnings[0]), r.warnings[0]);
});

test("相同的偏离合并成一条", () => {
  const sql = `SELECT * FROM orders o JOIN customer c ON o.channel_id = c.customer_id
               UNION ALL SELECT * FROM orders o JOIN customer c ON o.channel_id = c.customer_id`;
  const r = checkJoins(sql, G);
  assert.equal(r.warnings.length, 1, JSON.stringify(r.warnings));
});

test("extractOnKeys 只收表与表之间的等值连接", () => {
  const m = new Map([["o", "orders"], ["c", "customer"]]);
  const keys = extractOnKeys(`SELECT * FROM x ON o.customer_id = c.customer_id AND o.amt > 10`, m);
  assert.deepEqual(keys, [["orders.customer_id", "customer.customer_id"]]);
});

/**
 * 回归：新建关联关系时两端列数不一致会崩掉整个面板。
 *
 * 实报路径（用户先选本表 2 列、再选对端 1 列）：
 *   onCondition → ident(rightCols[i]) → identSql(undefined).replace → TypeError
 * 崩在**渲染层**，表现为整块配置面板白屏，而不是一条可读的校验提示。
 */
test("列数不一致时 onCondition 不崩溃（只输出已配对的部分）", () => {
  const sql = onCondition("left_t", ["data_day", "time_frame"], "right_t", ["info_date"], []);
  assert.equal(sql, 'left_t."data_day" = right_t."info_date"');
  assert.equal(isPairingComplete(["data_day", "time_frame"], ["info_date"]), false);
});

test("onCondition 的各种空/不配对输入都不抛异常", () => {
  for (const [l, r] of [
    [[], []],
    [["a"], []],
    [[], ["x"]],
    [["a"], ["x", "y"]],
    [["a", "b"], ["x"]],
  ] as [string[], string[]][]) {
    assert.doesNotThrow(() => onCondition("L", l, "R", r, []));
  }
});

test("配对完整时输出全部键，且 isPairingComplete 为真", () => {
  const sql = onCondition("L", ["a", "b"], "R", ["x", "y"], []);
  assert.equal(sql, 'L."a" = R."x" AND L."b" = R."y"');
  assert.equal(isPairingComplete(["a", "b"], ["x", "y"]), true);
});

console.log(`\n全部通过：${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
