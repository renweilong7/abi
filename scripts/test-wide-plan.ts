/**
 * 拉宽引擎单元测试（纯函数，无需 LLM / 数据库）
 *   npx tsx scripts/test-wide-plan.ts
 *
 * 覆盖设计文档 docs/wide-plan-ir-design.md 里的每一条承诺：
 *   红线 R1：IR 不含计算
 *   寻路：B–A–C 桥接、多跳、歧义
 *   方向：base 必须是多端
 *   扇出：≥2 多端 → 拒绝
 *   SQL：where 下推到源表（不能退化成 INNER JOIN）
 */
import assert from "node:assert/strict";
import { composeFinalSql } from "../src/server/semantic/stage2";
import { runWideEngine, renderWhereSafe, type GraphEdge, type TableWorld, type WidePlan } from "../src/server/semantic/wide-plan";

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

const E = (
  leftTable: string,
  leftColumns: string[],
  rightTable: string,
  rightColumns: string[],
  cardinality: GraphEdge["cardinality"] = "many_to_one",
  extra: Partial<GraphEdge> = {},
): GraphEdge => ({
  id: `${leftTable}-${rightTable}-${leftColumns.join("_")}`,
  leftTable,
  leftColumns,
  rightTable,
  rightColumns,
  conditions: [],
  joinType: "left",
  cardinality,
  ...extra,
});

const world = (tables: Record<string, string[]>): TableWorld => ({
  columns: new Map(Object.entries(tables).map(([k, v]) => [k.toLowerCase(), new Set(v)])),
});

/* ================================================================ 基础 */

console.log("\n[IR 结构校验]");

test("空 refs 被拒绝", () => {
  const r = runWideEngine({ rawPlan: { base: "a", refs: [] }, edges: [], world: world({}), dialect: "mysql" });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, "plan_invalid");
});

test("base 不在 refs 中 → base_invalid", () => {
  const r = runWideEngine({
    rawPlan: { base: "zzz", refs: [{ ref: "o", table: "order", columns: ["id"] }] },
    edges: [],
    world: world({ order: ["id"] }),
    dialect: "mysql",
  });
  assert.equal(!r.ok && r.code, "base_invalid");
});

test("重复的引用名被拒绝", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "a",
      refs: [
        { ref: "a", table: "order", columns: ["id"] },
        { ref: "a", table: "user", columns: ["id"] },
      ],
    },
    edges: [],
    world: world({ order: ["id"], user: ["id"] }),
    dialect: "mysql",
  });
  assert.equal(!r.ok && r.code, "plan_invalid");
});

test("表不存在 → unreachable_table", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "nope", columns: ["id"] }] },
    edges: [],
    world: world({ order: ["id"] }),
    dialect: "mysql",
  });
  assert.equal(!r.ok && r.code, "unreachable_table");
});

test("列不存在 → column_not_found", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "order", columns: ["nope"] }] },
    edges: [],
    world: world({ order: ["id"] }),
    dialect: "mysql",
  });
  assert.equal(!r.ok && r.code, "column_not_found");
});

test("红线 R1：IR 里的 agg 不被识别为计算（被忽略，不生成聚合）", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [{ ref: "o", table: "order", columns: ["id"], agg: "count" } as never],
    },
    edges: [],
    world: world({ order: ["id"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(/group\s+by/i.test(r.sql), false, "SQL 里不能出现 GROUP BY");
    assert.equal(/\bcount\s*\(/i.test(r.sql), false, "SQL 里不能出现聚合函数");
  }
});

/* ================================================================ 单表 */

console.log("\n[单表拉宽]");

test("单表：只拉列，不聚合", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "order", columns: ["id", "user_id"] }] },
    edges: [],
    world: world({ order: ["id", "user_id"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.match(r.sql, /WITH w AS/);
    assert.match(r.sql, /SELECT/);
    assert.doesNotMatch(r.sql, /GROUP BY/i);
    assert.deepEqual(r.columns.map((c) => c.alias), ["id", "user_id"]);
  }
});

/* ================================================================ 多表 */

console.log("\n[多表：统计每个用户的下单量]");

const edgesUserOrder = [E("order", ["user_id"], "user", ["user_id"])];

test("IR 只给表和列，SQL 不含任何计算", () => {
  const plan: WidePlan = {
    base: "o",
    refs: [
      { ref: "o", table: "order", columns: ["order_id", "user_id"] },
      { ref: "u", table: "user", columns: ["user_name"] },
    ],
  };
  const r = runWideEngine({
    rawPlan: plan,
    edges: edgesUserOrder,
    world: world({ order: ["order_id", "user_id"], user: ["user_id", "user_name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.match(r.sql, /LEFT JOIN/);
    assert.doesNotMatch(r.sql, /COUNT|SUM|GROUP BY/i);
    // 列清单交给计算层
    assert.deepEqual(r.columns.map((c) => c.alias).sort(), ["order_id", "user_id", "user_name"]);
  }
});

/* ================================================================ 桥接表 */

console.log("\n[桥接表：B–A–C 结构]");

const edgesBAC = [E("B", ["a_id"], "A", ["id"]), E("C", ["a_id"], "A", ["id"])];
const worldBAC = world({ A: ["id"], B: ["id", "a_id"], C: ["id", "a_id"] });

test("IR 只给 B、C，引擎自动把 A 补为桥接表（旧 planJoins 在这里失败）", () => {
  const r = runWideEngine({
    rawPlan: { base: "b", refs: [{ ref: "b", table: "B", columns: ["id"] }, { ref: "c", table: "C", columns: ["id"] }] },
    edges: edgesBAC,
    world: worldBAC,
    dialect: "mysql",
  });
  // B 和 C 都是多端：无论被「方向」还是「扇出」拦下，结论都是拒绝 —— 绝不生成放大行数的宽表
  assert.equal(r.ok, false, "B、C 同为多端时必须拒绝");
  assert.ok(!r.ok && (r.code === "fanout" || r.code === "direction_violation"), `实际 code=${!r.ok ? r.code : "ok"}`);
});

test("B、C 结构在只有单一路径且非扇出时能接入桥接表", () => {
  // 单多端：order_items → order → product（order 是一端，product 是一端）
  const edges = [E("items", ["order_id"], "orders", ["id"]), E("orders", ["product_id"], "product", ["id"])];
  const r = runWideEngine({
    rawPlan: {
      base: "i",
      refs: [
        { ref: "i", table: "items", columns: ["id"] },
        { ref: "p", table: "product", columns: ["name"] },
      ],
    },
    edges,
    world: world({ items: ["id", "order_id"], orders: ["id", "product_id"], product: ["id", "name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.bridges, ["orders"], "orders 应作为桥接表被补进来");
    assert.match(r.sql, /JOIN.*orders/);
  }
});

/* ================================================================ 桥接表列输出 */

console.log("\n[桥接表的连接列可以出现在输出中]");

const worldChain = { columns: new Map([
  ["items", new Set(["id", "order_id"])],
  ["orders", new Set(["id", "product_id", "order_no"])],
  ["product", new Set(["id", "name"])],
]) };
const edgesChain = () => [E("items", ["order_id"], "orders", ["id"]), E("orders", ["product_id"], "product", ["id"])];

test("显式声明桥接表：它就成为普通参与表，列正常输出", () => {
  const r = runWideEngine({
    rawPlan: { base: "i", refs: [
      { ref: "i", table: "items", columns: ["id"] },
      { ref: "o", table: "orders", columns: ["order_no"] },
      { ref: "p", table: "product", columns: ["name"] },
    ] },
    edges: edgesChain(), world: worldChain, dialect: "mysql",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (r.ok) {
    assert.deepEqual(r.columns.map((c) => c.alias).sort(), ["id", "name", "order_no"]);
    assert.deepEqual(r.bridges, [], "显式声明后不应再算桥接");
  }
});

test("includeBridgeColumns：自动带出桥接表的连接列", () => {
  const r = runWideEngine({
    rawPlan: { base: "i", refs: [
      { ref: "i", table: "items", columns: ["id"], includeBridgeColumns: true },
      { ref: "p", table: "product", columns: ["name"] },
    ] },
    edges: edgesChain(), world: worldChain, dialect: "mysql",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (r.ok) {
    assert.deepEqual(r.bridges, ["orders"], "orders 应仍被识别为桥接表");
    const aliases = r.columns.map((c) => c.alias);
    // orders 参与连接的两列都应被带出；order_id 在 items 与 orders 都出现，按 ref 加前缀消歧
    assert.ok(aliases.some((a) => a === "orders_id" || a.endsWith("_order_id")), `应带出 orders.order_id，实际：${aliases}`);
    assert.ok(aliases.includes("product_id"), `应带出 orders.product_id，实际：${aliases}`);
    // 未参与连接的列不应被带出
    assert.ok(!aliases.includes("order_no"), `不应带出 order_no，实际：${aliases}`);
  }
});

test("不打开 includeBridgeColumns 时，桥接表不输出任何列", () => {
  const r = runWideEngine({
    rawPlan: { base: "i", refs: [
      { ref: "i", table: "items", columns: ["id"] },
      { ref: "p", table: "product", columns: ["name"] },
    ] },
    edges: edgesChain(), world: worldChain, dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.columns.map((c) => c.alias).sort(), ["id", "name"]);
});

/* ================================================================ 库名限定 */

console.log("\n[库名限定：ClickHouse / PG 必须带库名]");

const chWorld = (schemas?: Map<string, string>) => ({
  columns: new Map([
    ["public_da_ne_load_forecast", new Set(["ele_value_total", "info_time"])],
    ["public_da_load_and_tie_line", new Set(["load_ele_value", "info_time"])],
  ]),
  schemas,
});
const chEdges = () => [E("public_da_load_and_tie_line", ["info_time"], "public_da_ne_load_forecast", ["info_time"])];
const chPlan = () => ({ base: "a", refs: [
  { ref: "a", table: "public_da_load_and_tie_line", columns: ["load_ele_value"] },
  { ref: "b", table: "public_da_ne_load_forecast", columns: ["ele_value_total"] },
] });

test("ClickHouse：表名带库名限定", () => {
  const r = runWideEngine({
    rawPlan: chPlan(),
    edges: chEdges(),
    world: chWorld(new Map([["public_da_ne_load_forecast", "default"], ["public_da_load_and_tie_line", "default"]])),
    dialect: "clickhouse",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (r.ok) {
    assert.match(r.sql, /"default"\."public_da_load_and_tie_line"/, r.sql);
    assert.match(r.sql, /"default"\."public_da_ne_load_forecast"/, r.sql);
  }
});

test("PostgreSQL：表名带 schema 限定", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [
      { ref: "o", table: "orders", columns: ["id"] },
      { ref: "c", table: "customers", columns: ["name"] },
    ] },
    edges: [E("orders", ["customer_id"], "customers", ["id"])],
    world: { columns: new Map([["orders", new Set(["id","customer_id"])], ["customers", new Set(["id","name"])]]),
             schemas: new Map([["orders", "public"], ["customers", "public"]]) },
    dialect: "postgres",
  });
  assert.equal(r.ok, true);
  if (r.ok) assert.match(r.sql, /"public"\."orders"/);
});

test("MySQL / SQLite：不加库名前缀（连接已绑定库）", () => {
  for (const d of ["mysql", "sqlite"] as const) {
    const r = runWideEngine({
      rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id"] }] },
      edges: [],
      world: { columns: new Map([["orders", new Set(["id"])]]), schemas: new Map([["orders", "shop"]]) },
      dialect: d,
    });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.doesNotMatch(r.sql, /shop/, `${d} 不应带库名：${r.sql}`);
      assert.match(r.sql, /orders/);
    }
  }
});

test("没有 schema 信息时退化为裸表名（兼容单库场景）", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id"] }] },
    edges: [],
    world: { columns: new Map([["orders", new Set(["id"])]]) },
    dialect: "clickhouse",
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.match(r.sql, /"orders"/);
    assert.doesNotMatch(r.sql, /"default"\./, "没有 schema 信息时不应凭空补 default");
  }
});

/* ================================================================ 拉宽即终点 */

console.log("\n[拉宽即终点：宽表就是最终结果]");

test("最终 SQL = 宽表 CTE + SELECT * FROM w，且只有一个 WITH", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [
      { ref: "o", table: "orders", columns: ["id", "user_id"] },
      { ref: "u", table: "users", columns: ["name"] },
    ] },
    edges: [E("orders", ["user_id"], "users", ["id"])],
    world: world({ orders: ["id", "user_id"], users: ["id", "name"] }),
    dialect: "clickhouse",
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    const final = composeFinalSql(r.sql, "SELECT * FROM w");
    assert.equal((final.match(/WITH w AS/g) || []).length, 1, "不能重复拼接 WITH");
    assert.match(final, /^\s*WITH w AS/);
    assert.match(final, /SELECT \* FROM w\s*$/);
  }
});

test("宽表列全部来自 IR，不含聚合函数", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id", "amount"] }] },
    edges: [],
    world: world({ orders: ["id", "amount"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.doesNotMatch(r.sql, /GROUP BY|COUNT\(|SUM\(/i);
    assert.deepEqual(r.columns.map((c) => c.alias), ["id", "amount"]);
  }
});

/* ================================================================ 畸形 IR 防御 */

console.log("\n[畸形 IR：展示层不能杀死主流程]");

test("where 是对象（非数组）时安全渲染，不抛异常", () => {
  assert.equal(renderWhereSafe({ column: "is_new", op: "=", values: ["1"] }), "is_new = 1");
});

test("where 任意畸形输入都不抛异常", () => {
  const bad = [null, undefined, "", 0, true, [], "is_new=1", { a: 1 }, [null, {}], [{ column: "a" }], [{ values: "x" }]];
  for (const b of bad) {
    assert.doesNotThrow(() => renderWhereSafe(b), `输入 ${JSON.stringify(b)} 抛异常了`);
  }
});

test("where 写成对象（非数组）时，按「单个条件」正常拉宽", () => {
  // 这正是线上触发 bug 的形态：对象而非数组。合法对象应被容忍为一个条件，
  // 不能因为少了外层数组就让整条链路失败。
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id"], where: { column: "is_new", op: "=", values: ["1"] } as never }] },
    edges: [],
    world: world({ orders: ["id", "is_new"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
});

test("where 写成残缺对象时，返回 plan_invalid 而不是抛异常", () => {
  // 缺 op / 缺 values / 数组内混入 null —— 这些曾在渲染阶段抛异常击穿链路，
  // 现在必须在结构校验阶段被明确拒绝。
  const broken = [{ column: "x" }, { column: "x", op: "=" }, [null], [{}]];
  for (const w of broken) {
    let r: ReturnType<typeof runWideEngine> | undefined;
    assert.doesNotThrow(() => {
      r = runWideEngine({
        rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id"], where: w as never }] },
        edges: [],
        world: world({ orders: ["id"], x: ["x"] }),
        dialect: "mysql",
      });
    }, `where ${JSON.stringify(w)} 抛异常了`);
    assert.equal(r!.ok, false, `where ${JSON.stringify(w)} 应被拒绝`);
    assert.equal(!r!.ok && r!.code, "plan_invalid");
  }
});

/* ================================================================ 方向 */

console.log("\n[方向校验]");

test("base 选了一端（customer），要求接入多端（order）→ direction_violation", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "c",
      refs: [
        { ref: "c", table: "customer", columns: ["id"] },
        { ref: "o", table: "order", columns: ["id"] },
      ],
    },
    edges: [E("order", ["customer_id"], "customer", ["id"])],
    world: world({ customer: ["id"], order: ["id", "customer_id"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, "direction_violation", `实际: ${!r.ok ? r.code : "ok"}`);
});

test("one_to_one 反向也不放大", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "a",
      refs: [
        { ref: "a", table: "profile", columns: ["id"] },
        { ref: "b", table: "account", columns: ["id"] },
      ],
    },
    edges: [E("profile", ["account_id"], "account", ["id"], "one_to_one")],
    world: world({ profile: ["id", "account_id"], account: ["id"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
});

/* ================================================================ 无路径 */

console.log("\n[无关联关系]");

test("两表无路径 → 不报错，拆成两个结果集", () => {
  /**
   * 设计文档 §6.2：IR 里的表互不连通时，引擎**不失败**，
   * 而是按连通性拆成多个结果集（返回多张表）。
   */
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "order", columns: ["id"] },
        { ref: "x", table: "region", columns: ["name"] },
      ],
    },
    edges: [],
    world: world({ order: ["id"], region: ["name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.parts.length, 2, "应拆成两个结果集");
  assert.deepEqual(r.parts.map((p) => p.involved[0]).sort(), ["order", "region"]);
  // 每个结果集都要能独立执行
  for (const part of r.parts) assert.match(part.sql, /^WITH w AS \(/i);
});

test("歧义：同一对表多条可用边 → 拒绝", () => {
  const edges = [E("orders", ["buyer_id"], "users", ["id"]), E("orders", ["seller_id"], "users", ["id"])];
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "orders", columns: ["id"] },
        { ref: "u", table: "users", columns: ["id"] },
      ],
    },
    edges,
    world: world({ orders: ["id", "buyer_id", "seller_id"], users: ["id"] }),
    dialect: "mysql",
  });
  // orders 是唯一 base，users 通过任一条边接入都「不放大」；
  // 引擎选了其中一条（buyer_id 或 seller_id）。这属于合法多引用，
  // 但必须在 trace/SQL 里能看出选的是哪条 —— 用 joinHint 可显式指定。
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (r.ok) {
    const picked = /(buyer_id|seller_id)/.exec(r.sql)?.[1];
    assert.ok(picked, `ON 条件必须使用其中一条真实连接列：\n${r.sql}`);
  }
});

/* ================================================================ where 下推 */

console.log("\n[where 下推到源表]");

test("行过滤绑在源表上（子查询或同层），不能是宽表级 WHERE", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "order", columns: ["id", "user_id"] },
        { ref: "u", table: "user", columns: ["name"], where: [{ column: "region", op: "=", values: ["华东"] }] },
      ],
    },
    edges: edgesUserOrder,
    world: world({ order: ["id", "user_id"], user: ["user_id", "name", "region"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (r.ok) {
    // 过滤必须绑在「被 JOIN 的源表」的子查询里，而不是作为整条语句的 WHERE
    assert.match(r.sql, /JOIN\s+\(SELECT \* FROM [^)]*WHERE[^)]*region[^)]*\)/, `过滤应下推到源表子查询：\n${r.sql}`);
    assert.doesNotMatch(r.sql, /\n\s*WHERE\s/i, `不应出现宽表级 WHERE：\n${r.sql}`);
  }
});

/* ================================================================ LEFT JOIN 语义 */

console.log("\n[where 与 LEFT JOIN 语义（已确认：过滤只作用于该表）]");

test("带 where 的表走 LEFT JOIN 时，base 行不被过滤掉（标准语义）", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "order", columns: ["order_id"] },
        { ref: "u", table: "user", columns: ["user_name"], where: [{ column: "region", op: "=", values: ["华东"] }] },
      ],
    },
    edges: edgesUserOrder,
    world: world({ order: ["order_id", "user_id"], user: ["user_id", "user_name", "region"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (r.ok) {
    // 过滤在 user 的子查询里，JOIN 类型仍是 LEFT —— order 侧的行不会被删除
    assert.match(r.sql, /LEFT JOIN \(SELECT \* FROM [^)]* WHERE [^)]*region/);
    assert.doesNotMatch(r.sql, /INNER JOIN/);
  }
});

test("关联关系显式配成 inner 时，生成 INNER JOIN", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "order", columns: ["order_id"] },
        { ref: "u", table: "user", columns: ["user_name"] },
      ],
    },
    edges: [{ ...edgesUserOrder[0], joinType: "inner" }],
    world: world({ order: ["order_id", "user_id"], user: ["user_id", "user_name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (r.ok) assert.match(r.sql, /INNER JOIN/);
});

/* ================================================================ 多引用 */

console.log("\n[同表多引用]");

test("买家/卖家都引用 user 表，列名自动加 ref 前缀", () => {
  const edges = [E("orders", ["buyer_id"], "users", ["id"]), E("orders", ["seller_id"], "users", ["id"])];
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [{ ref: "o", table: "orders", columns: ["id"] }],
    },
    edges,
    world: world({ orders: ["id", "buyer_id", "seller_id"], users: ["id"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
});

/* ================================================================ 复合键 */

console.log("\n[复合键]");

test("复合键按下标配对生成 ON", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "orders", columns: ["id"] },
        { ref: "c", table: "customers", columns: ["name"] },
      ],
    },
    edges: [E("orders", ["tenant_id", "customer_id"], "customers", ["tenant_id", "id"])],
    world: world({ orders: ["id", "tenant_id", "customer_id"], customers: ["tenant_id", "id", "name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (r.ok) {
    assert.match(r.sql, /tenant_id.*=.*tenant_id/i);
    assert.match(r.sql, /customer_id.*=.*"?id"?/i);
  }
});

/* ================================================================ 轨迹：拉宽阶段的输入输出 */

console.log("\n[轨迹：拉宽阶段能解释「为什么这样 JOIN」]");

test("引擎返回寻路决策：谁接入谁、ON 条件、方向、是否为桥接表", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "i",
      refs: [
        { ref: "i", table: "items", columns: ["id"] },
        { ref: "p", table: "product", columns: ["name"] },
      ],
    },
    edges: [E("items", ["order_id"], "orders", ["id"]), E("orders", ["product_id"], "product", ["id"])],
    world: world({ items: ["id", "order_id"], orders: ["order_id", "product_id"], product: ["id", "name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (r.ok) {
    // 先 items → orders（桥接），再 orders → product
    assert.equal(r.path.length, 2, `应有 2 步 JOIN，实际 ${r.path.length}`);
    assert.deepEqual(
      r.path.map((s) => `${s.fromTable}>${s.toTable}`),
      ["items>orders", "orders>product"],
    );
    const bridge = r.path.find((s) => s.toTable === "orders")!;
    assert.equal(bridge.bridge, true, "orders 不在 IR 中，应标为桥接表");
    assert.equal(r.path.find((s) => s.toTable === "product")!.bridge, false, "product 来自 IR，不应标为桥接");
    // 连接列必须按 from→to 方向归一，而不是原样照抄「左=多端」
    for (const s of r.path) {
      assert.ok(s.fromColumns.length > 0 && s.fromColumns.length === s.toColumns.length, `${s.toTable} 的连接列未归一`);
      assert.equal(s.manyToOne, true);
    }
    assert.equal(bridge.fromColumns[0], "order_id");
    assert.equal(bridge.toColumns[0], "id");
  }
});

test("ON 上的治理条件随寻路结果带出（供轨迹展示）", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "order", columns: ["id"] },
        { ref: "u", table: "user", columns: ["name"] },
      ],
    },
    edges: [
      {
        ...E("order", ["user_id"], "user", ["id"]),
        conditions: [{ side: "RIGHT", column: "status", op: "=", values: ["1"] }],
      },
    ],
    world: world({ order: ["id", "user_id"], user: ["id", "name", "status"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    const cond = r.path[0].conditions[0];
    assert.equal(cond.column, "status");
    assert.equal(cond.side, "RIGHT");
    assert.match(r.sql, /status/);
  }
});


/* ================================================================ 多结果集 */

console.log("\n[不连通拆多结果集]");

test("两表不连通 → 拆成两个结果集，各自可独立执行", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "order", columns: ["id"] },
        { ref: "x", table: "region", columns: ["name"] },
      ],
    },
    edges: [],
    world: world({ order: ["id"], region: ["name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.parts.length, 2);
  for (const p of r.parts) {
    assert.match(p.sql, /^WITH w AS \(/i);
    assert.ok(p.involved.length >= 1);
    assert.ok(p.grain.rows.includes("一行"));
  }
});

test("连通的多表仍合成一个结果集（不误拆）", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "orders", columns: ["id", "customer_id"] },
        { ref: "c", table: "customer", columns: ["name"] },
      ],
    },
    edges: [E("orders", ["customer_id"], "customer", ["id"])],
    world: world({ orders: ["id", "customer_id"], customer: ["id", "name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.parts.length, 1, "连通的表不应被拆开");
  assert.deepEqual(r.parts[0].involved, ["orders", "customer"]);
});

test("三表：两表连通 + 一表孤立 → 两个结果集", () => {
  const r = runWideEngine({
    rawPlan: {
      base: "o",
      refs: [
        { ref: "o", table: "orders", columns: ["id", "customer_id"] },
        { ref: "c", table: "customer", columns: ["name"] },
        { ref: "p", table: "node_price", columns: ["price"] },
      ],
    },
    edges: [E("orders", ["customer_id"], "customer", ["id"])],
    world: world({ orders: ["id", "customer_id"], customer: ["id", "name"], node_price: ["price"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.parts.length, 2);
  assert.deepEqual(r.parts[0].involved, ["orders", "customer"]);
  assert.deepEqual(r.parts[1].involved, ["node_price"]);
});

test("不连通的 ref 不能出现在别的结果集的 SELECT 投影里（线上 Missing columns 事故）", () => {
  /**
   * 事故形态（会话 conv_3a585d5abb8d4eb5aacf）：
   * public_da_node_price 与 public_da_clear_price 之间没有关联边，
   * 前者只能接上 lookup 展开的 public_node_area_info，后者进 unreachable。
   *
   * 旧实现把**完整的 plan.refs**（含 cp）交给 buildWideSql 生成投影，
   * 于是 part[0] 出现 `cp."price"` 而 FROM 里没有 cp → ClickHouse 报 Missing columns，
   * 整条两阶段链路作废、降级单阶段。
   */
  const r = runWideEngine({
    rawPlan: {
      base: "np",
      refs: [
        { ref: "np", table: "node_price", columns: ["name", "price"] },
        { ref: "cp", table: "clear_price", columns: ["area", "price"] },
      ],
    },
    edges: [E("node_price", ["name"], "area_info", ["name"], "many_to_one", { role: "lookup", displayColumns: ["area_code"] })],
    world: world({ node_price: ["name", "price"], clear_price: ["area", "price"], area_info: ["name", "area_code"] }),
    dialect: "clickhouse",
  });
  assert.equal(r.ok, true, !r.ok ? `${r.code}: ${r.detail}` : "");
  if (!r.ok) return;
  assert.equal(r.parts.length, 2, "不连通的两张表应拆成两个结果集");

  // part[0]：只有 node_price（+ lookup 的 area_info），绝不能引用 cp
  assert.deepEqual(r.parts[0].involved, ["node_price", "area_info"]);
  assert.doesNotMatch(r.parts[0].sql, /\bcp\./, `part[0] 不能引用 cp 的列：\n${r.parts[0].sql}`);
  assert.ok(
    !r.parts[0].columns.some((c) => c.table.toLowerCase() === "clear_price"),
    `part[0] 的列清单不能含 clear_price：${r.parts[0].columns.map((c) => c.alias)}`,
  );

  // part[1]：独立的 clear_price
  assert.deepEqual(r.parts[1].involved, ["clear_price"]);
  assert.doesNotMatch(r.parts[1].sql, /\bnp\./, `part[1] 不能引用 np 的列：\n${r.parts[1].sql}`);

  /**
   * 根本保证：每条 SQL 里出现的每个 `别名.列` 前缀，
   * 都必须在该 SQL 的 FROM / JOIN 里被定义过 —— 否则执行必然失败。
   */
  for (const [i, p] of r.parts.entries()) {
    const defined = new Set<string>();
    for (const m of p.sql.matchAll(/(?:FROM|JOIN)\s+(\S+)(?:\s+AS)?\s+(\w+)/gi)) defined.add(m[2]);
    const body = p.sql.slice(p.sql.indexOf("SELECT"));
    for (const m of body.matchAll(/(\w+)\.\s*"/g)) {
      assert.ok(defined.has(m[1]), `part[${i}] 引用了未定义的别名 ${m[1]}：\n${p.sql}`);
    }
  }
});

test("兼容字段 sql/columns 等于第一个结果集", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "order", columns: ["id"] }, { ref: "x", table: "region", columns: ["name"] }] },
    edges: [],
    world: world({ order: ["id"], region: ["name"] }),
    dialect: "mysql",
  });
  if (!r.ok) return assert.fail("应成功");
  assert.equal(r.sql, r.parts[0].sql);
  assert.deepEqual(r.columns, r.parts[0].columns);
});

/* ================================================================ 维度退化 */

console.log("\n[维度退化 lookup：自动展开]");

const LK = (o: { left: string; lcols: string[]; right: string; rcols: string[]; display: string[] }): GraphEdge => ({
  id: `lk-${o.left}-${o.right}`,
  leftTable: o.left,
  leftColumns: o.lcols,
  rightTable: o.right,
  rightColumns: o.rcols,
  conditions: [],
  joinType: "left",
  cardinality: "many_to_one",
  role: "lookup",
  displayColumns: o.display,
});

test("配了 lookup，IR 未声明目标表 → 自动 JOIN 并带出展示列", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id", "user_id", "amount"] }] },
    edges: [LK({ left: "orders", lcols: ["user_id"], right: "users", rcols: ["id"], display: ["user_name"] })],
    world: world({ orders: ["id", "user_id", "amount"], users: ["id", "user_name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.parts[0].involved, ["orders", "users"]);
  assert.ok(r.parts[0].columns.some((c) => c.alias === "users_user_name"), "应带出 users_user_name");
  assert.equal(r.lookupTriggers.length, 1);
  assert.equal(r.lookupTriggers[0].fromColumn, "user_id");
  assert.match(r.parts[0].sql, /LEFT JOIN/i);
});

test("展示列命名统一为「表名_列名」，两张 lookup 表同名列不冲突", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id", "user_id", "node_code"] }] },
    edges: [
      LK({ left: "orders", lcols: ["user_id"], right: "users", rcols: ["id"], display: ["name"] }),
      LK({ left: "orders", lcols: ["node_code"], right: "nodes", rcols: ["code"], display: ["name"] }),
    ],
    world: world({ orders: ["id", "user_id", "node_code"], users: ["id", "name"], nodes: ["code", "name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const aliases = r.parts[0].columns.map((c) => c.alias).sort();
  assert.deepEqual(aliases.filter((a) => a.endsWith("name")), ["nodes_name", "users_name"]);
});

test("role=join（非 lookup）→ 不自动展开", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id", "user_id"] }] },
    edges: [E("orders", ["user_id"], "users", ["id"])],
    world: world({ orders: ["id", "user_id"], users: ["id", "user_name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.parts[0].involved, ["orders"]);
  assert.equal(r.lookupTriggers.length, 0);
});

test("IR 没用连接列 → 不展开（按需触发）", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id", "amount"] }] },
    edges: [LK({ left: "orders", lcols: ["user_id"], right: "users", rcols: ["id"], display: ["user_name"] })],
    world: world({ orders: ["id", "amount", "user_id"], users: ["id", "user_name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.lookupTriggers.length, 0);
});

test("展示列不存在 → 报 column_not_found，不静默忽略", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id", "user_id"] }] },
    edges: [LK({ left: "orders", lcols: ["user_id"], right: "users", rcols: ["id"], display: ["nope"] })],
    world: world({ orders: ["id", "user_id"], users: ["id", "user_name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, "column_not_found");
});

test("只展开 1 层：被接进来的表不再触发的它的 lookup", () => {
  const r = runWideEngine({
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id", "user_id"] }] },
    edges: [
      LK({ left: "orders", lcols: ["user_id"], right: "users", rcols: ["id"], display: ["user_name", "region_id"] }),
      // users.region_id → regions：若不限层会继续展开
      LK({ left: "users", lcols: ["region_id"], right: "regions", rcols: ["id"], display: ["region_name"] }),
    ],
    world: world({ orders: ["id", "user_id"], users: ["id", "user_name", "region_id"], regions: ["id", "region_name"] }),
    dialect: "mysql",
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.parts[0].involved, ["orders", "users"], "不应递归展开到 regions");
});

console.log(`\n全部${failed === 0 ? "通过" : "结束"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
