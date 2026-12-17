/**
 * 系统设置（检索 TopN、全局行数、看板日期限制）单测：npx tsx scripts/test-settings.ts
 * 只测纯逻辑（归一化与 clamp），不连库。
 */
import assert from "node:assert/strict";
import {
  normalizeSettings,
  clampMaxTables,
  clampQueryMaxRows,
  clampDashboardMaxDateSpanDays,
  dashboardDateSettingsValid,
  DEFAULT_SETTINGS,
  RECALL_MAX_TABLES_MIN,
  RECALL_MAX_TABLES_MAX,
} from "../src/server/settings";
import { DATE_PRESETS } from "../src/types/dashboard";
import { presetDateRange } from "../src/lib/query-limits";
import { resolveDateRange } from "../src/server/dashboard/compile";
import {
  QUERY_MAX_ROWS_DEFAULT,
  QUERY_MAX_ROWS_MAX,
  QUERY_MAX_ROWS_MIN,
  DASHBOARD_MAX_DATE_SPAN_DAYS_DEFAULT,
  DASHBOARD_MAX_DATE_SPAN_DAYS_MAX,
  DASHBOARD_MAX_DATE_SPAN_DAYS_MIN,
} from "../src/lib/query-limits";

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

console.log("\n[查询与看板限制]");

test("默认行数 1000、默认日期与最大跨度", () => {
  assert.equal(DEFAULT_SETTINGS.query.maxRows, QUERY_MAX_ROWS_DEFAULT);
  assert.equal(DEFAULT_SETTINGS.dashboard.defaultDatePreset, "last_30d");
  assert.equal(DEFAULT_SETTINGS.dashboard.maxDateSpanDays, DASHBOARD_MAX_DATE_SPAN_DAYS_DEFAULT);
  assert.equal(normalizeSettings({}).query.maxRows, 1000);
  assert.equal(normalizeSettings({}).dashboard.maxDateSpanDays, 366);
});

test("行数限制 clamp 到 1~1000", () => {
  assert.equal(clampQueryMaxRows(0), QUERY_MAX_ROWS_MIN);
  assert.equal(clampQueryMaxRows(-1), QUERY_MAX_ROWS_MIN);
  assert.equal(clampQueryMaxRows(99999), QUERY_MAX_ROWS_MAX);
  assert.equal(clampQueryMaxRows("abc"), QUERY_MAX_ROWS_DEFAULT);
  assert.equal(normalizeSettings({ query: { maxRows: 250 } }).query.maxRows, 250);
});

test("日期最大跨度 clamp 到 1~3650", () => {
  assert.equal(clampDashboardMaxDateSpanDays(0), DASHBOARD_MAX_DATE_SPAN_DAYS_MIN);
  assert.equal(clampDashboardMaxDateSpanDays(99999), DASHBOARD_MAX_DATE_SPAN_DAYS_MAX);
  assert.equal(clampDashboardMaxDateSpanDays(null), DASHBOARD_MAX_DATE_SPAN_DAYS_DEFAULT);
  assert.equal(normalizeSettings({ dashboard: { maxDateSpanDays: 90 } }).dashboard.maxDateSpanDays, 90);
});

test("默认日期范围不能超过最大跨度", () => {
  assert.equal(dashboardDateSettingsValid("last_30d", 30), true);
  assert.equal(dashboardDateSettingsValid("last_30d", 29), false);
  assert.equal(dashboardDateSettingsValid("this_month", 30), false);
  // 脏配置读取时回落到能放下的预置，避免看板一打开就超限
  assert.equal(normalizeSettings({ dashboard: { defaultDatePreset: "this_month", maxDateSpanDays: 7 } }).dashboard.defaultDatePreset, "last_7d");
  assert.equal(normalizeSettings({ dashboard: { defaultDatePreset: "last_90d", maxDateSpanDays: 3 } }).dashboard.defaultDatePreset, "today");
  assert.equal(normalizeSettings({ dashboard: { defaultDatePreset: "bogus" } }).dashboard.defaultDatePreset, "last_30d");
});

test("客户端预置换算与服务端解析一致", () => {
  const now = new Date("2026-12-17T15:30:00Z");
  for (const preset of DATE_PRESETS) {
    const ui = presetDateRange(preset, "Asia/Shanghai", now);
    const srv = resolveDateRange({ preset }, "Asia/Shanghai", now);
    const endInclusive = new Date(Date.parse(`${srv.end}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    assert.equal(ui.from, srv.start, `${preset} from`);
    assert.equal(ui.to, endInclusive, `${preset} to`);
  }
});

console.log(`\n全部${failed === 0 ? "通过" : "结束"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
