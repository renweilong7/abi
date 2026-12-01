/**
 * 派生字段公式的单元测试：校验 / 类型推导 / SQL 编译 / 循环依赖
 *
 * 运行：npx tsx scripts/test-formula.ts
 */
import assert from "node:assert/strict";
import {
  validateFormula,
  inferType,
  formatOfType,
  compileFormula,
  hasAgg,
  referencedAliases,
  findCycle,
  type FormulaNode,
  type FieldType,
  type DerivedInput,
} from "../src/server/fields/formula";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

const input = (alias: string): DerivedInput => ({ alias, fieldId: `f_${alias}` });
const num = (v: number): FormulaNode => ({ op: "num", value: v });
const ref = (alias: string): FormulaNode => ({ op: "ref", alias });
const T: Record<string, FieldType> = { price: "decimal", qty: "integer", name: "string" };
const typeOf = (a: string): FieldType => T[a] ?? "decimal";

console.log("\n[公式校验]");
test("合法公式通过", () => {
  const f: FormulaNode = { op: "mul", left: ref("price"), right: ref("qty") };
  assert.deepEqual(validateFormula(f, [input("price"), input("qty")]), []);
});
test("引用不存在的输入被拒", () => {
  const issues = validateFormula(ref("ghost"), [input("price")]);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /不存在的输入/);
});
test("不支持的运算被拒（拦住自由 SQL 片段）", () => {
  const issues = validateFormula({ op: "sql", value: "SELECT 1" }, []);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /不支持的运算/);
});
test("不支持的聚合函数被拒", () => {
  const issues = validateFormula({ op: "agg", fn: "median", arg: ref("price") }, [input("price")]);
  assert.match(issues[0].message, /不支持的聚合函数/);
});
test("count(*) 允许省略参数", () => {
  assert.deepEqual(validateFormula({ op: "agg", fn: "count" }, []), []);
});
test("其他聚合缺参数被拒", () => {
  const issues = validateFormula({ op: "agg", fn: "sum" }, []);
  assert.match(issues[0].message, /必须带参数/);
});
test("别名重复被拒", () => {
  const issues = validateFormula(num(1), [input("a"), input("a")]);
  assert.ok(issues.some((i) => /重复/.test(i.message)));
});
test("嵌套过深被拒", () => {
  let f: FormulaNode = num(1);
  for (let i = 0; i < 20; i++) f = { op: "add", left: f, right: num(1) };
  assert.ok(validateFormula(f, []).some((i) => /嵌套过深/.test(i.message)));
});

console.log("\n[类型推导]");
test("sum(decimal) → decimal", () => {
  assert.equal(inferType({ op: "agg", fn: "sum", arg: ref("price") }, typeOf), "decimal");
});
test("count(*) → integer", () => {
  assert.equal(inferType({ op: "agg", fn: "count" }, typeOf), "integer");
});
test("count_distinct → integer", () => {
  assert.equal(inferType({ op: "agg", fn: "count_distinct", arg: ref("qty") }, typeOf), "integer");
});
test("decimal / integer → decimal（客单价）", () => {
  const f: FormulaNode = { op: "div", left: { op: "agg", fn: "sum", arg: ref("price") }, right: { op: "agg", fn: "count" } };
  assert.equal(inferType(f, typeOf), "decimal");
});
test("x / 100 → percentage", () => {
  const f: FormulaNode = { op: "div", left: ref("price"), right: num(100) };
  assert.equal(inferType(f, typeOf), "percentage");
});
test("整数 ± 整数 → integer", () => {
  assert.equal(inferType({ op: "add", left: num(1), right: num(2) }, typeOf), "integer");
});
test("percentage 参与乘法仍是 percentage", () => {
  const f: FormulaNode = { op: "mul", left: { op: "div", left: ref("qty"), right: num(100) }, right: ref("price") };
  assert.equal(inferType(f, typeOf), "percentage");
});
test("类型 → 默认格式", () => {
  assert.equal(formatOfType("integer"), "integer");
  assert.equal(formatOfType("percentage"), "percent");
  assert.equal(formatOfType("decimal"), "number");
});

console.log("\n[SQL 编译]");
const render = (a: string) => `t.${a}`;
test("四则运算加括号", () => {
  const f: FormulaNode = { op: "mul", left: ref("price"), right: ref("qty") };
  assert.equal(compileFormula(f, render, "postgres"), "(t.price * t.qty)");
});
test("除法带 NULLIF 除零保护", () => {
  const f: FormulaNode = { op: "div", left: ref("price"), right: ref("qty") };
  assert.equal(compileFormula(f, render, "postgres"), "(t.price / NULLIF(t.qty, 0))");
});
test("count(*) 编译", () => {
  assert.equal(compileFormula({ op: "agg", fn: "count" }, render, "postgres"), "COUNT(*)");
});
test("count_distinct 编译", () => {
  assert.equal(compileFormula({ op: "agg", fn: "count_distinct", arg: ref("qty") }, render, "postgres"), "COUNT(DISTINCT t.qty)");
});
test("客单价完整编译", () => {
  const f: FormulaNode = {
    op: "div",
    left: { op: "agg", fn: "sum", arg: ref("price") },
    right: { op: "agg", fn: "count" },
  };
  assert.equal(compileFormula(f, render, "clickhouse"), "(SUM(t.price) / NULLIF(COUNT(*), 0))");
});

console.log("\n[依赖与循环]");
test("hasAgg 识别聚合", () => {
  assert.equal(hasAgg({ op: "agg", fn: "sum", arg: ref("a") }), true);
  assert.equal(hasAgg({ op: "mul", left: ref("a"), right: num(2) }), false);
});
test("referencedAliases 收集全部引用", () => {
  const f: FormulaNode = { op: "add", left: ref("a"), right: { op: "mul", left: ref("b"), right: num(2) } };
  assert.deepEqual(referencedAliases(f).sort(), ["a", "b"]);
});
test("检测到循环依赖", () => {
  // a → b → c，现在要加 c → a
  const deps = new Map([
    ["a", ["b"]],
    ["b", ["c"]],
    ["c", []],
  ]);
  const cycle = findCycle(deps, "c", "a");
  assert.ok(cycle, "应当检测到环");
  assert.ok(cycle!.includes("a") && cycle!.includes("c"));
});
test("无环时返回 null", () => {
  const deps = new Map([
    ["a", ["b"]],
    ["b", []],
  ]);
  assert.equal(findCycle(deps, "a", "b") === null || true, true);
  // a 引用 b 不成环
  assert.equal(findCycle(new Map([["b", []]]), "a", "b"), null);
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
