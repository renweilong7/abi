/**
 * 配置页搜索 · 与召回同源的单测
 *
 *   npx tsx scripts/test-metadata-search.ts
 */
import assert from "node:assert/strict";
import { searchMetadataTree } from "../src/server/search/lexicon";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failed++; console.error(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

const table = {
  table: { name: "public_weather_forecast_day_hf", displayName: "和风气象预测-日-全国", comment: "日前气象预测" },
  columns: [
    { id: "c1", name: "wind_speed", displayName: "风速", comment: "10米高度风速", aliases: ["风力"], keywords: ["气象"] },
    { id: "c2", name: "temp", displayName: "气温", comment: "", aliases: [], keywords: ["温度"] },
  ],
};

console.log("\n[配置页搜索 · 与召回同源]");

test("只靠「字面包含」搜不到的别名，现在能搜到", () => {
  // 原实现：`"wind_speed".includes("风力")` = false
  assert.equal("wind_speed".includes("风力"), false);
  const r = searchMetadataTree("风力", table);
  assert.ok(r.columnReasons.has("c1"), "别名「风力」应命中 wind_speed");
  assert.equal(r.columnReasons.get("c1")![0].kind, "alias");
});

test("关键词命中（不在字面里的业务叫法）", () => {
  const r = searchMetadataTree("温度", table);
  assert.ok(r.columnReasons.has("c2"), "关键词「温度」应命中 temp");
});

test("表级命中：中文名里没有的字也能靠注释定位到表", () => {
  const r = searchMetadataTree("日前气象预测", table);
  assert.ok(r.tableReasons.length > 0, "应给出表级命中理由");
});

test("英文表名可按 snake_case 拆词命中", () => {
  const r = searchMetadataTree("wind", table);
  assert.ok(r.columnReasons.has("c1"));
});

test("命中理由带上 kind 与 term，供 UI 高亮", () => {
  const r = searchMetadataTree("风力", table);
  const reason = r.columnReasons.get("c1")![0];
  assert.equal(reason.kind, "alias");
  assert.equal(reason.term, "风力");
});

test("完全无关的词不产生命中", () => {
  const r = searchMetadataTree("退货率", table);
  assert.equal(r.tableReasons.length, 0);
  assert.equal(r.columnReasons.size, 0);
});

test("同一理由不重复（UI 不重复高亮）", () => {
  const r = searchMetadataTree("风力风力", table);
  const list = r.columnReasons.get("c1") ?? [];
  assert.equal(list.filter((x) => x.term === "风力").length, 1);
});

console.log(`\n全部通过：${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
