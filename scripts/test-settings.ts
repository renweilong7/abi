/**
 * 系统设置（检索 TopN）单测：npx tsx scripts/test-settings.ts
 * 只测纯逻辑（归一化与 clamp），不连库。
 */
import assert from "node:assert/strict";
import {
  normalizeSettings,
  clampMaxTables,
  DEFAULT_SETTINGS,
  RECALL_MAX_TABLES_MIN,
  RECALL_MAX_TABLES_MAX,
} from "../src/server/settings";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

console.log("\n[检索 TopN：取值校验]");

test("默认值是 6", () => {
  assert.equal(DEFAULT_SETTINGS.recall.maxTables, 6);
  assert.equal(normalizeSettings({}).recall.maxTables, 6);
});

test("超上限被截断", () => {
  assert.equal(clampMaxTables(999), RECALL_MAX_TABLES_MAX);
  assert.equal(normalizeSettings({ recall: { maxTables: 100 } }).recall.maxTables, RECALL_MAX_TABLES_MAX);
});

test("低于下限被抬到最小值", () => {
  assert.equal(clampMaxTables(0), RECALL_MAX_TABLES_MIN);
  assert.equal(clampMaxTables(-5), RECALL_MAX_TABLES_MIN);
});

test("非法输入回落默认", () => {
  assert.equal(clampMaxTables("abc"), 6);
  assert.equal(clampMaxTables(null), 6);
  assert.equal(clampMaxTables(undefined), 6);
  assert.equal(clampMaxTables(NaN), 6);
});

test("小数被取整", () => {
  assert.equal(clampMaxTables(4.7), 5);
});

test("脏数据结构不抛错，回落默认", () => {
  assert.equal(normalizeSettings(null).recall.maxTables, 6);
  assert.equal(normalizeSettings("oops").recall.maxTables, 6);
  assert.equal(normalizeSettings({ recall: "bad" }).recall.maxTables, 6);
  assert.equal(normalizeSettings({ recall: { maxTables: {} } }).recall.maxTables, 6);
});

test("合法值原样保留", () => {
  for (const v of [1, 4, 6, 10, 20]) {
    assert.equal(normalizeSettings({ recall: { maxTables: v } }).recall.maxTables, v);
  }
});

console.log(`\n全部${failed === 0 ? "通过" : "结束"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
