/**
 * 字段配置页 · 纯逻辑单测（不渲染、不连库）
 *
 *   npx tsx scripts/test-fields-config.ts
 *
 * 这些判断决定「治理人员配的别名能不能被搜到」「进度统计准不准」
 * 「左树顺序稳不稳」，写错不会报错，只会让配置看起来无效。
 */
import assert from "node:assert/strict";
import {
  collapseState,
  computeProgress,
  filterTables,
  groupBySchema,
  hasAssets,
  isTimeLike,
} from "../src/app/(console)/metadata/[datasourceId]/fields-config-logic";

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

const col = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "c1",
  name: "order_id",
  dataType: "text",
  displayName: "订单号",
  comment: "",
  aliases: [] as string[],
  keywords: [] as string[],
  tags: [] as string[],
  ...over,
});

const table = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "t1",
  schema: "public",
  name: "fact_orders",
  displayName: "订单事实",
  comment: "",
  description: "",
  columns: [col()],
  ...over,
});

console.log("\n[hasAssets / isTimeLike]");

test("三种召回资产任一非空即算已配置", () => {
  assert.equal(hasAssets(col({ aliases: ["x"] })), true);
  assert.equal(hasAssets(col({ keywords: ["x"] })), true);
  assert.equal(hasAssets(col({ tags: ["x"] })), true);
  assert.equal(hasAssets(col()), false);
});

test("时间类识别：类型命中或列名后缀命中", () => {
  assert.equal(isTimeLike(col({ dataType: "timestamp" })), true);
  assert.equal(isTimeLike(col({ name: "created_at" })), true);
  assert.equal(isTimeLike(col({ name: "order_date" })), true);
  assert.equal(isTimeLike(col({ name: "is_valid" })), false);
  assert.equal(isTimeLike(col({ name: "update_flag" })), false);
});

console.log("\n[computeProgress]");

test("逐字段统计三个属性的完成数", () => {
  const p = computeProgress([
    table({
      columns: [
        col({ id: "a", aliases: ["A"] }),
        col({ id: "b", keywords: ["B"], tags: ["T"] }),
        col({ id: "c" }),
      ],
    }),
    table({ id: "t2", columns: [col({ id: "d", aliases: ["D"], keywords: ["K"] })] }),
  ]);
  assert.deepEqual(p, { total: 4, aliasDone: 2, kwDone: 2, tagDone: 1 });
});

test("没有表时全为 0（不除零、不报错）", () => {
  assert.deepEqual(computeProgress([]), { total: 0, aliasDone: 0, kwDone: 0, tagDone: 0 });
});

console.log("\n[filterTables · 过滤语义]");

test("空关键词不过滤，字段全保留", () => {
  const out = filterTables([table({ columns: [col({ id: "a" }), col({ id: "b" })] })], "", "all", []);
  assert.equal(out.length, 1);
  assert.equal(out[0].columns.length, 2);
});

test("表名命中 → 展示该表全部字段（便于接着配字段）", () => {
  const out = filterTables(
    [table({ name: "fact_orders", columns: [col({ id: "a", name: "x" }), col({ id: "b", name: "y" })] })],
    "fact_orders",
    "all",
    [],
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].columns.length, 2, "表命中时字段不裁剪");
  assert.ok(out[0].matchTableReasons.length > 0, "应记录表级命中理由");
});

test("只有字段命中 → 只保留该字段", () => {
  const out = filterTables(
    [
      table({
        name: "t",
        columns: [col({ id: "a", name: "order_no" }), col({ id: "b", name: "amount" })],
      }),
    ],
    "order_no",
    "all",
    [],
  );
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].columns.map((c) => c.id), ["a"]);
});

test("别名能搜到（与问数召回同一套词表，不能退化成字面 includes）", () => {
  const out = filterTables(
    [table({ name: "t", columns: [col({ id: "a", name: "ord_no", aliases: ["订单编号"] })] })],
    "订单编号",
    "all",
    [],
  );
  assert.equal(out.length, 1, "按别名搜索应命中该表");
  assert.deepEqual(out[0].columns.map((c) => c.id), ["a"]);
});

test("什么都不命中的表整个消失", () => {
  const out = filterTables([table({ name: "t", columns: [col({ id: "a", name: "x" })] })], "完全无关的词zzz", "all", []);
  assert.equal(out.length, 0);
});

test("只看已配置：未配置的字段被剔除", () => {
  const out = filterTables(
    [table({ columns: [col({ id: "a", aliases: ["A"] }), col({ id: "b" })] })],
    "",
    "configured",
    [],
  );
  assert.deepEqual(out[0].columns.map((c) => c.id), ["a"]);
});

test("只看未配置：已配置的字段被剔除", () => {
  const out = filterTables(
    [table({ columns: [col({ id: "a", aliases: ["A"] }), col({ id: "b" })] })],
    "",
    "empty",
    [],
  );
  assert.deepEqual(out[0].columns.map((c) => c.id), ["b"]);
});

test("筛选与搜索叠加：两种条件都要满足", () => {
  const out = filterTables(
    [
      table({
        name: "orders",
        columns: [col({ id: "a", name: "order_no", aliases: ["单号"] }), col({ id: "b", name: "amount" })],
      }),
    ],
    "orders", // 表名命中 → 两列都进候选
    "configured", // 再按配置状态筛
    [],
  );
  assert.deepEqual(out[0].columns.map((c) => c.id), ["a"]);
});

test("不改动传入的表对象（纯函数，不能就地排序/裁剪）", () => {
  const t = table({ columns: [col({ id: "a" }), col({ id: "b" })] });
  const before = t.columns.length;
  filterTables([t], "nothing-here", "all", []);
  assert.equal(t.columns.length, before);
});

console.log("\n[groupBySchema]");

test("按库分组且库名、表名都排序稳定", () => {
  const g = groupBySchema([
    table({ id: "1", schema: "zebra", name: "b" }),
    table({ id: "2", schema: "alpha", name: "y" }),
    table({ id: "3", schema: "zebra", name: "a" }),
  ]);
  assert.deepEqual(g.map((x) => x.schema), ["alpha", "zebra"]);
  assert.deepEqual(g[1].tables.map((t) => t.name), ["a", "b"]);
});

test("不就地修改传入数组", () => {
  const list = [table({ id: "1", schema: "s", name: "b" }), table({ id: "2", schema: "s", name: "a" })];
  groupBySchema(list);
  assert.deepEqual(list.map((t) => t.name), ["b", "a"], "入参顺序不应被排序改变");
});

console.log("\n[collapseState]");

test("部分折叠 / 全折叠 / 全展开", () => {
  assert.deepEqual(collapseState(["a", "b"], new Set(["a"])), {
    all: ["a", "b"],
    collapsedCount: 1,
    allCollapsed: false,
    allExpanded: false,
  });
  assert.equal(collapseState(["a", "b"], new Set(["a", "b"])).allCollapsed, true);
  assert.equal(collapseState(["a", "b"], new Set()).allExpanded, true);
});

test("没有任何库时 allCollapsed 为 false（避免空状态被当成「全折叠」）", () => {
  const s = collapseState([], new Set());
  assert.equal(s.allCollapsed, false);
  assert.equal(s.allExpanded, true);
});

test("同一库多张表只算一次", () => {
  const s = collapseState(["a", "a", "b"], new Set(["a"]));
  assert.deepEqual(s.all, ["a", "b"]);
  assert.equal(s.collapsedCount, 1);
});

console.log(`\n全部通过：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
