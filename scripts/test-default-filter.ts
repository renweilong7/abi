/**
 * 表级默认筛选 单测：npx tsx scripts/test-default-filter.ts
 *
 * 只测纯逻辑（不需要 LLM / 数据库）：
 *   - 条件的解析 / 校验 / 求值
 *   - SQL 改写：子查询、CTE、JOIN、自关联、UNION、多种方言、幂等
 *   - 宽表引擎把条件下推到源表
 *   - prompt 里的硬约束说明
 */
import assert from "node:assert/strict";
import {
  checkPredicates,
  conditionTreeSql,
  evaluatePredicates,
  groupSize,
  parseConditionTree,
  parsePredicates,
  predicateSql,
  predicatesSql,
  serializePredicates,
  type Predicate,
  type PredicateGroup,
} from "../src/server/govern/predicate";
import {
  buildDefaultFilterIndex,
  enforceDefaultFilters,
  applyRowRules,
  type DefaultFilterSpec,
} from "../src/server/policy/scope";
import { buildWideSql } from "../src/server/semantic/wide-plan/sql";
import { buildSystemPrompt } from "../src/server/semantic/prompt";
import type { RetrievedContext } from "../src/server/semantic/retrieve";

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

/** assert.match 返回 void，这里包一层返回布尔，避免误把断言结果当值用 */
function ok(re: RegExp, value: string | null | undefined): boolean {
  assert.match(String(value ?? ""), re);
  return true;
}

/* ------------------------------------------------------------------ 条件 */

console.log("\n[默认筛选：条件解析与校验]");
/** 文字型字段（默认）与数值型字段 */
const p = (column: string, op: string, values: string[] = []): Predicate =>
  ({ column, op: op as Predicate["op"], values, numeric: false });
const num = (column: string, op: string, values: string[] = []): Predicate =>
  ({ column, op: op as Predicate["op"], values, numeric: true });

test("合法条件通过校验", () => {
  assert.equal(checkPredicates([p("status", "=", ["paid"])], new Set(["status"])), null);
  assert.equal(checkPredicates([p("status", "IN", ["a", "b"])], new Set(["status"])), null);
  assert.equal(checkPredicates([p("note", "IS NULL")], new Set(["note"])), null);
  assert.equal(checkPredicates([p("amt", "BETWEEN", ["1", "9"])], new Set(["amt"])), null);
});
test("字段不存在被拒", () => {
  ok(/没有字段/, checkPredicates([p("nope", "=", ["1"])], new Set(["status"])));
});
test("操作符大小写与空格被归一", () => {
  assert.equal(checkPredicates([p("s", " in ", ["a"])], new Set(["s"])), null);
  ok(/不支持的操作符/, checkPredicates([p("s", "LIKE", ["a"])], new Set(["s"])));
});
test("值的个数不合法被拒", () => {
  ok(/只能填一个值/, checkPredicates([p("s", "=", [])], new Set(["s"])));
  ok(/至少需要一个值/, checkPredicates([p("s", "IN", [])], new Set(["s"])));
  ok(/两个值/, checkPredicates([p("s", "BETWEEN", ["1"])], new Set(["s"])));
  ok(/不需要值/, checkPredicates([p("s", "IS NULL", ["x"])], new Set(["s"])));
});
test("超出条数上限被拒", () => {
  const many = Array.from({ length: 21 }, () => p("s", "=", ["1"]));
  ok(/条件过多/, checkPredicates(many, new Set(["s"])));
});
test("序列化往返，脏数据被丢弃而不是抛错", () => {
  const list = [p("b", "IN", ["x", "y"]), num("a", "=", ["1"])];
  assert.deepEqual(parsePredicates(serializePredicates(list)), list);
  assert.deepEqual(parsePredicates(""), []);
  assert.deepEqual(parsePredicates("not json"), []);
  // 未标记 numeric 的旧数据：解析后保持「未标记」，渲染时沿用历史行为（看起来像数字就当数字）
  assert.deepEqual(parsePredicates('[{"column":"a","op":"=","values":["1"]},{"bad":1},null]'), [{ column: "a", op: "=", values: ["1"] }]);
});
test("离线求值（用于样例提示）", () => {
  const rules = [p("amount", ">=", ["100"]), p("status", "IN", ["paid", "done"])];
  assert.equal(evaluatePredicates(rules, { amount: "150", status: "paid" }), true);
  assert.equal(evaluatePredicates(rules, { amount: 99, status: "paid" }), false);
  assert.equal(evaluatePredicates(rules, { amount: 500, status: null }), false);
  assert.equal(evaluatePredicates([p("x", "IS NULL")], { x: null }), true);
});
test("渲染：字面量转义与引号风格", () => {
  assert.equal(predicateSql(p("name", "=", ["O'Brien"]), "", true, "postgres"), `"name" = 'O''Brien'`);
  assert.equal(predicateSql(p("name", "=", ["O'Brien"]), "", true, "mysql"), "`name` = 'O''Brien'");
  assert.equal(predicatesSql([num("a", ">", ["1"]), p("b", "IS NOT NULL")], "o", true, "postgres"), `o."a" > 1 AND o."b" IS NOT NULL`);
});
test("文字型字段的「数字样」值仍加引号（年份 / 前导零不能变成数字）", () => {
  assert.equal(predicateSql(p("year", ">=", ["2024"])), `"year" >= '2024'`);
  assert.equal(predicateSql(p("zip", "=", ["0123"])), `"zip" = '0123'`);
  assert.equal(predicateSql(num("amount", ">=", ["100"])), `"amount" >= 100`);
});

/* ------------------------------------------------------------------ 改写 */

console.log("\n[默认筛选：SQL 改写]");
const specs: DefaultFilterSpec[] = [
  { schema: "dw", name: "fact_orders", predicates: [p("status", "=", ["paid"])] },
  { schema: "dw", name: "dim_customer", predicates: [p("deleted", "=", ["0"])] },
];
const index = buildDefaultFilterIndex(specs);
const run = (sql: string, dialect: "postgres" | "mysql" | "sqlite" | "clickhouse" = "postgres") =>
  enforceDefaultFilters(sql, index, dialect);

test("单表：包成带条件的子查询", () => {
  const r = run("SELECT * FROM fact_orders");
  assert.equal(r.enforced.length, 1);
  assert.equal(r.sql, `SELECT * FROM (SELECT * FROM fact_orders WHERE "status" = 'paid') fact_orders`);
});
test("带别名：沿用原别名", () => {
  const r = run("SELECT o.amount FROM fact_orders o WHERE o.amount > 100");
  assert.equal(r.sql, `SELECT o.amount FROM (SELECT * FROM fact_orders WHERE "status" = 'paid') o WHERE o.amount > 100`);
});
test("多表 JOIN：每张表各自带上自己的条件", () => {
  const r = run("SELECT c.name, SUM(o.amount) FROM fact_orders o JOIN dim_customer c ON o.customer_id = c.id GROUP BY c.name");
  assert.equal(r.enforced.length, 2);
  assert.match(r.sql, /FROM \(SELECT \* FROM fact_orders WHERE "status" = 'paid'\) o/);
  assert.match(r.sql, /JOIN \(SELECT \* FROM dim_customer WHERE "deleted" = '0'\) c/);
});
test("自关联：两个别名各带一次", () => {
  const r = run("SELECT * FROM fact_orders o1 JOIN fact_orders o2 ON o1.id = o2.id");
  assert.equal(r.enforced.length, 2);
  assert.match(r.sql, /\)\s+o1/);
  assert.match(r.sql, /\)\s+o2/);
});
test("子查询里的表同样被改写", () => {
  const r = run("SELECT * FROM fact_orders WHERE customer_id IN (SELECT id FROM dim_customer)");
  assert.equal(r.enforced.length, 2);
  assert.match(r.sql, /IN \(SELECT id FROM \(SELECT \* FROM dim_customer WHERE "deleted" = '0'\) dim_customer\)/);
});
test("条件落在最内层（聚合之前），而不是最外层", () => {
  const r = run("SELECT COUNT(*) FROM (SELECT customer_id, SUM(amount) s FROM fact_orders GROUP BY customer_id HAVING SUM(amount) > 10) t");
  assert.match(r.sql, /FROM \(SELECT \* FROM fact_orders WHERE "status" = 'paid'\) fact_orders GROUP BY/);
});
test("CTE：按块改写，CTE 名不被当成物理表", () => {
  const r = run("WITH x AS (SELECT * FROM fact_orders) SELECT * FROM x");
  assert.equal(r.enforced.length, 1);
  assert.match(r.sql, /^WITH x AS \(SELECT \* FROM \(SELECT \* FROM fact_orders WHERE "status" = 'paid'\) fact_orders\) SELECT \* FROM x$/);
});
test("已经写了条件的 CTE 不再重复包装", () => {
  const r = run("WITH x AS (SELECT * FROM fact_orders WHERE fact_orders.status = 'paid') SELECT * FROM x");
  assert.equal(r.enforced.length, 0);
  assert.equal(r.sql, "WITH x AS (SELECT * FROM fact_orders WHERE fact_orders.status = 'paid') SELECT * FROM x");
});
test("生成的 SQL 可能带库名（ClickHouse 引擎式），库名限定也能命中", () => {
  const r = run(`WITH w AS (\n  SELECT o."id" AS "id"\n  FROM "dw"."fact_orders" o\n)\nSELECT * FROM w`);
  assert.equal(r.enforced.length, 1);
  assert.match(r.sql, /FROM \(SELECT \* FROM "dw"\."fact_orders" WHERE "status" = 'paid'\) o/);
});
test("幂等：改写后的 SQL 再跑一次没有任何变化", () => {
  const once = run("SELECT o.amount FROM fact_orders o JOIN dim_customer c ON o.customer_id = c.id").sql;
  const twice = run(once);
  assert.equal(twice.enforced.length, 0);
  assert.equal(twice.sql, once);
});
test("宽表 w 不是物理表，不注入", () => {
  const r = run("SELECT * FROM w");
  assert.equal(r.enforced.length, 0);
});
test("字符串字面量里的表名/条件不会误判", () => {
  const r = run(`SELECT note FROM fact_orders WHERE note = 'fact_orders.status'`);
  assert.equal(r.enforced.length, 1, "仍应注入（字面量里的内容不算已带条件）");
});
test("库名限定 / 带引号的表名能识别", () => {
  const r = run(`SELECT * FROM "dw"."fact_orders"`);
  assert.equal(r.enforced.length, 1);
  assert.match(r.sql, /"status" = 'paid'/);
});
test("MySQL 用反引号，SQLite/PG 用双引号", () => {
  assert.match(run("SELECT * FROM fact_orders", "mysql").sql, /`status` = 'paid'/);
  assert.match(run("SELECT * FROM fact_orders", "sqlite").sql, /"status" = 'paid'/);
});
test("多次 JOIN 同一张表 + 子查询混合也不会套娃", () => {
  const r = run(
    "SELECT * FROM (SELECT * FROM fact_orders) a JOIN dim_customer b ON a.customer_id = b.id WHERE a.id IN (SELECT id FROM fact_orders)",
  );
  assert.ok(r.enforced.length <= 4, `改写次数异常：${r.enforced.length}`);
  assert.ok(r.sql.length < 1000, `SQL 异常膨胀：${r.sql.length}`);
});

test("与数据范围叠加：两者同时生效", () => {
  const scope = {
    roles: [],
    scopes: [
      {
        id: "s1",
        name: "华东",
        rowRules: [{ datasourceId: "ds", table: "fact_orders", column: "region", operator: "in" as const, values: ["east"] }],
        columnRules: [],
      },
    ],
  };
  const r = applyRowRules("postgres", "SELECT o.amount FROM fact_orders o WHERE o.region <> ''", scope, "ds", { defaultFilters: index });
  assert.equal(r.filters.length, 1, "数据范围仍然生效");
  assert.equal(r.enforced.length, 1, "默认筛选也生效");
  // 两层都下推到源表：行级条件由数据范围注入，默认筛选补进它所在的最内层查询块
  assert.match(r.sql, /FROM \(SELECT \* FROM \(SELECT \* FROM fact_orders WHERE "status" = 'paid'\) fact_orders WHERE \(region <> ''\) AND "region" IN \('east'\)\) fact_orders/);
  // 外层不再残留 WHERE：条件已整体落到子查询里
  assert.doesNotMatch(r.sql, /fact_orders WHERE (?:o\.)?region/);
  // 同一个查询块里两条约束都在：外层保留应用写的条件，行级规则用 AND 并入
  // 行级条件与原有 WHERE 一起下推到最内层，默认筛选在外层再包一层子查询
  assert.match(r.sql, /WHERE \(region <> ''\) AND "region" IN \('east'\)/);
  assert.match(r.sql, /FROM \(SELECT \* FROM \(SELECT \* FROM fact_orders WHERE "status" = 'paid'\)/);
});

/* ------------------------------------------------------------------ 连接符与括号 */

console.log("\n[默认筛选：AND / OR / NOT 与括号]");
/** 构造：北区 或（已支付 且 金额≥100） */
const treeMixed: PredicateGroup = {
  items: [
    p("region", "=", ["north"]),
    {
      link: "or",
      items: [p("status", "=", ["paid"]), { ...num("amount", ">=", ["100"]), link: "and" } as never],
    },
  ],
};

test("数组形态等价于全部 AND", () => {
  const g = parseConditionTree(JSON.stringify([p("a", "=", ["x"]), p("b", "=", ["y"])]));
  assert.equal(conditionTreeSql(g, "", true, "postgres"), `"a" = 'x' AND "b" = 'y'`);
});
test("OR 与括号：语义正确", () => {
  assert.equal(
    conditionTreeSql(treeMixed, "", true, "postgres"),
    `"region" = 'north' OR ("status" = 'paid' AND "amount" >= 100)`,
  );
});
test("NOT 只作用于紧随其后的那一项", () => {
  const g: PredicateGroup = {
    items: [p("a", "=", ["x"]), { ...p("b", "=", ["y"]), link: "not" } as never, p("c", "=", ["z"])],
  };
  assert.equal(conditionTreeSql(g, "", true, "postgres"), `"a" = 'x' AND NOT "b" = 'y' AND "c" = 'z'`);
});
test("全是 AND 时保留 AND（不会因为用户没改就被改成别的）", () => {
  const g = parseConditionTree(JSON.stringify([p("a", "=", ["x"]), p("b", "=", ["y"]), p("c", "=", ["z"])]));
  assert.equal(conditionTreeSql(g), `"a" = 'x' AND "b" = 'y' AND "c" = 'z'`);
});
test("条件树序列化后能被原样读回（保存→回读不丢连接符）", () => {
  const back = parseConditionTree(JSON.stringify(treeMixed));
  assert.deepEqual(back, treeMixed);
  assert.equal(groupSize(back), 3);
});
test("分组连接符（子分组与前一项是 OR）序列化往返", () => {
  const g: PredicateGroup = { items: [p("a", "=", ["x"]), { link: "or", items: [p("b", "=", ["y"]), p("c", "=", ["z"])] }] };
  assert.deepEqual(parseConditionTree(JSON.stringify(g)), g);
});
test("写进数据库：OR 分组能强制注入到 SQL", () => {
  const idxOr = buildDefaultFilterIndex([{ schema: "dw", name: "fact_orders", predicates: treeMixed }]);
  const r = enforceDefaultFilters("SELECT * FROM fact_orders", idxOr, "postgres");
  // 条件树作为整体包进子查询：`WHERE (... OR (...))`，括号保证 OR 的语义不被外层 AND 改变
  assert.equal(r.enforced.length, 1);
  const expected = `SELECT * FROM (SELECT * FROM fact_orders WHERE ("region" = 'north' OR ("status" = 'paid' AND "amount" >= 100))) fact_orders`;
  assert.equal(r.sql, expected);
});
test("多表 JOIN 下 OR 条件仍然整组注入（不会只注入其中一支）", () => {
  const idxOr = buildDefaultFilterIndex([{ schema: "dw", name: "fact_orders", predicates: treeMixed }]);
  const r = enforceDefaultFilters("SELECT * FROM fact_orders o JOIN dim_customer c ON o.customer_id = c.id", idxOr, "postgres");
  assert.equal(r.enforced.length, 1);
  assert.match(r.sql, /OR \("status" = 'paid' AND "amount" >= 100\)/);
});
test("校验：条件树里任一叶子字段不存在即拒绝", () => {
  ok(/没有字段 nope/, checkPredicates({ items: [p("a", "=", ["1"]), { link: "or", items: [p("nope", "=", ["2"])] }] }, new Set(["a"])));
});

/* ------------------------------------------------------------------ 列名识别 */

console.log("\n[默认筛选：列名识别（投影 vs 条件）]");
import { mentionsColumn } from "../src/server/policy/scope";

test("SELECT 里的列名不算「已带条件」", () => {
  // 列名在投影里、条件在子查询里：外层引用并没有被过滤
  const sql = `SELECT status FROM (SELECT * FROM fact_orders WHERE status = 'paid') fact_orders`;
  assert.equal(mentionsColumn(sql, "fact_orders", "fact_orders", "status", false, false), false);
});
test("WHERE 里的列名（后面紧跟比较符）才算已带条件", () => {
  const sql = `SELECT * FROM fact_orders WHERE fact_orders.status = 'paid'`;
  assert.equal(mentionsColumn(sql, "fact_orders", "fact_orders", "status", false, false), true);
});
test("IS NULL / IN 之后没有值也算条件成立", () => {
  assert.equal(mentionsColumn(`SELECT * FROM t WHERE "s" IS NULL`, "t", "t", "s", false, true), true);
  assert.equal(mentionsColumn(`SELECT * FROM t WHERE s IN ('a')`, "t", "t", "s", false, true), true);
});
test("单纯出现列名（投影/排序）不算条件", () => {
  assert.equal(mentionsColumn(`SELECT s FROM t ORDER BY s`, "t", "t", "s", false, true), false);
});
test("外层投影 + 已注入子查询：外层不应再被重复包装", () => {
  const r = run(`SELECT status FROM (SELECT * FROM fact_orders WHERE fact_orders.status = 'paid') fact_orders`);
  assert.equal(r.enforced.length, 0);
});

/* ------------------------------------------------------------------ 宽表 */

console.log("\n[默认筛选：宽表引擎下推到源表]");
test("宽表 CTE 里每张源表都带上了自己的默认筛选", () => {
  const built = buildWideSql(
    {
      plan: {
        base: "o",
        refs: [
          { ref: "o", table: "fact_orders", columns: ["id", "customer_id"] },
          { ref: "c", table: "dim_customer", columns: ["name"] },
        ],
      },
      steps: [
        {
          edge: {
            id: "e",
            leftTable: "fact_orders",
            leftColumns: ["customer_id"],
            rightTable: "dim_customer",
            rightColumns: ["id"],
            conditions: [],
            joinType: "left",
            cardinality: "many_to_one",
          },
          fromTable: "fact_orders",
          toTable: "dim_customer",
          manyToOne: true,
          fromRef: "o",
          toRef: "c",
        },
      ],
      bridges: [],
      defaultFilters: new Map<string, PredicateGroup>([
        ["fact_orders", { items: [p("status", "=", ["paid"])] }],
        ["dim_customer", { items: [num("deleted", "=", ["0"])] }],
      ]),
    },
    "postgres",
  );
  assert.match(built.sql, /FROM \(SELECT \* FROM "fact_orders" WHERE \("status" = 'paid'\)\) o/);
  // 数字字面量不加引号（deleted = 0）
  assert.match(built.sql, /JOIN \(SELECT \* FROM "dim_customer" WHERE \("deleted" = 0\)\) c/);
  // 主体查询固定是 SELECT * FROM w，所以筛选只能在源表层 —— 这正是这里要保证的
  assert.match(built.sql, /^WITH w AS \(/);
});

/* ------------------------------------------------------------------ Prompt */

console.log("\n[默认筛选：进入提示词]");
const ctx: RetrievedContext = {
  datasourceId: "ds",
  datasourceName: "演示库",
  dialect: "postgres",
  tables: [
    {
      id: "o1",
      datasourceId: "ds",
      schema: "dw",
      name: "fact_orders",
      displayName: "",
      comment: "",
      domain: "",
      certified: false,
      columns: [
        {
          name: "status",
          dataType: "text",
          semanticType: "text",
          role: "dimension",
          displayName: "",
          comment: "",
          aliases: [],
          keywords: [],
          tags: [],
          score: 1,
          matchedBy: [],
        },
      ],
      score: 3,
      matchedBy: [],
    },
  ],
  notes: [],
  confidence: "high",
  unmatchedTokens: [],
};

test("命中候选表时写进系统提示词，并标明是硬约束", () => {
  const prompt = buildSystemPrompt(ctx, "postgres", index);
  assert.match(prompt, /表级默认筛选（硬约束/);
  assert.match(prompt, /dw\.fact_orders/);
  assert.match(prompt, /"status" = 'paid'/);
});
test("候选表没有默认筛选时不出现该段", () => {
  const other = buildDefaultFilterIndex([{ schema: "dw", name: "unrelated", predicates: [p("x", "=", ["1"])] }]);
  const prompt = buildSystemPrompt(ctx, "postgres", other);
  assert.doesNotMatch(prompt, /表级默认筛选/);
});
test("未传筛选项时提示词与旧版一致（不受影响）", () => {
  assert.doesNotMatch(buildSystemPrompt(ctx, "postgres"), /表级默认筛选/);
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
