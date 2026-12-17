/**
 * 结果集资产卡 · 纯函数单测（不连库、不渲染）
 *
 *   npx tsx scripts/test-assets.ts
 *
 * 重点不是 UI，而是**判定**：过期 / 未落盘 / 可用 三态分错，
 * 用户就会拿过期数据当实时结果看——那是展示层最严重的一类错误。
 */
import assert from "node:assert/strict";
import { assetStatus, canPageMore, evidenceTableKey, formatExpiry, shownRatio } from "../src/app/(console)/chat/asset-logic";
import { groupAssets } from "../src/app/(console)/chat/asset-grouping";
import type { ConversationAsset } from "../src/app/(console)/chat/asset-grouping";
import { displayFilename, exportNotes, isAggregated, rowsLabel, safeDownloadHref } from "../src/app/(console)/chat/export-logic";
import { chartBuildPromptFromSeed } from "../src/lib/chart-build-seed";
import { chartRepairPrompt } from "../src/lib/chart-repair";
import { chartStaleUpdatePrompt } from "../src/lib/chart-stale-update";
import type { DashboardChart } from "../src/types/dashboard";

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

const NOW = Date.parse("2026-12-02T12:00:00Z");
const future = new Date(NOW + 3_600_000).toISOString();
const past = new Date(NOW - 60_000).toISOString();

console.log("\n[assetStatus · 三态判定]");

test("落盘成功且未到期 → 可用", () => {
  assert.equal(assetStatus({ runId: "run_x", cached: true, expiresAt: future, rows: [], totalRows: 1 }, NOW), "available");
});

test("落盘失败 → 快照（不能翻页、不能引用）", () => {
  assert.equal(assetStatus({ runId: "run_x", cached: false, rows: [], totalRows: 1 }, NOW), "snapshot");
});

test("没有 runId → 快照", () => {
  assert.equal(assetStatus({ cached: true, rows: [], totalRows: 1 }, NOW), "snapshot");
});

test("已过期 → 过期（即使 cached=true）", () => {
  assert.equal(assetStatus({ runId: "run_x", cached: true, expiresAt: past, rows: [], totalRows: 1 }, NOW), "expired");
});

console.log("\n[过期优先于 cached —— 这是设计文档明确要求的顺序]");

test("cached=true 但已过期，必须是 expired 而不是 available", () => {
  // 24 小时前落盘成功的表：cached 仍是 true，但数据已经没了
  const stale = { runId: "run_x", cached: true, expiresAt: past, rows: [], totalRows: 100 };
  assert.equal(assetStatus(stale, NOW), "expired");
});

test("没有 expiresAt 的旧数据不当成过期（避免误标历史数据）", () => {
  assert.equal(assetStatus({ runId: "run_x", cached: true, rows: [], totalRows: 1 }, NOW), "available");
});

console.log("\n[canPageMore · 翻页条件]");

test("可用 + 还有更多 + 未显示完 → 可以翻", () => {
  const a = { runId: "run_x", cached: true, expiresAt: future, rows: [], totalRows: 1000 };
  assert.equal(canPageMore(a, 100, true, NOW), true);
});

test("已过期 → 不能翻", () => {
  const a = { runId: "run_x", cached: true, expiresAt: past, rows: [], totalRows: 1000 };
  assert.equal(canPageMore(a, 100, true, NOW), false);
});

test("未落盘 → 不能翻", () => {
  const a = { runId: "run_x", cached: false, rows: [], totalRows: 1000 };
  assert.equal(canPageMore(a, 100, true, NOW), false);
});

test("服务端说没有更多 → 不能翻", () => {
  const a = { runId: "run_x", cached: true, expiresAt: future, rows: [], totalRows: 1000 };
  assert.equal(canPageMore(a, 100, false, NOW), false);
});

test("已显示完 totalRows → 不能翻（防重复请求）", () => {
  const a = { runId: "run_x", cached: true, expiresAt: future, rows: [], totalRows: 100 };
  assert.equal(canPageMore(a, 100, true, NOW), false);
});

console.log("\n[evidenceTableKey · 防重复 key]");

test("不同表即使 objectId 与 schema 边界粘连也不会撞 key（真实回归）", () => {
  const a = { objectId: "obj_cca50280b84d4d0492d4", schemaName: "pd_shanxi", name: "public_da_tie_line_plan" };
  const b = { objectId: "obj_d85c3f08197348629c30", schemaName: "pd_shanxi", name: "public_da_ne_load_forecast" };
  assert.notEqual(evidenceTableKey(a, 0), evidenceTableKey(b, 1));
});

test("objectId 缺失时仍然唯一", () => {
  const a = { schemaName: "public", name: "t1" };
  const b = { schemaName: "public", name: "t2" };
  assert.notEqual(evidenceTableKey(a, 0), evidenceTableKey(b, 1));
});

test("完全相同的两条（上游重复）靠下标兜底也不撞", () => {
  const t = { objectId: "obj_x", schemaName: "public", name: "t1" };
  assert.notEqual(evidenceTableKey(t, 0), evidenceTableKey(t, 1));
});

console.log("\n[formatExpiry]");

test("剩余小时数", () => {
  assert.equal(formatExpiry(new Date(NOW + 3 * 3_600_000).toISOString(), NOW), "3 小时后过期");
});

test("不足 1 小时按分钟", () => {
  assert.equal(formatExpiry(new Date(NOW + 12 * 60_000).toISOString(), NOW), "12 分钟后过期");
});

test("已过期", () => {
  assert.equal(formatExpiry(past, NOW), "已过期");
});

test("没有到期时间 → 空串（不显示一个假时间）", () => {
  assert.equal(formatExpiry(undefined, NOW), "");
});

test("刚过期不到 1 分钟不会显示「0 分钟后过期」", () => {
  assert.equal(formatExpiry(new Date(NOW + 10_000).toISOString(), NOW), "1 分钟后过期");
});

console.log("\n[shownRatio]");

test("正常比例", () => {
  assert.equal(shownRatio(250, 1000), 0.25);
});

test("总数未知 → null（不编数字）", () => {
  assert.equal(shownRatio(10, 0), null);
});

test("显示数超过总数时钳制到 1", () => {
  assert.equal(shownRatio(120, 100), 1);
});

/* ================================================================== 资产 / 按轮分组 */

console.log("\n[groupAssets · 按轮分组]");

/**
 * 事故现场（conv_mx5z8u5ub4m3znhw）：一轮里跑了探查 / 明细 / 核对，
 * 平铺时用户分不清哪张是自己的答案。分组后「第 N 轮」是阅读单元，
 * 且当前打开的那一轮必须排最前 —— 否则用户点开「第 2 轮」却在列表底部找它。
 */
const asset = (over: Partial<ConversationAsset>): ConversationAsset => ({
  runId: "run_x",
  datasourceId: "",
  label: "",
  columns: [],
  totalRows: 1,
  isComplete: true,
  status: "available",
  available: true,
  expiresAt: null,
  maskedColumns: [],
  inputSql: "",
  executedSql: "",
  createdAt: "2026-12-02T10:00:00.000Z",
  turnId: "",
  turnSeq: null,
  question: "",
  isPrimary: false,
  ...over,
});

test("按轮次分组，组内恢复执行顺序", () => {
  const groups = groupAssets([
    asset({ runId: "r3", turnId: "t2", turnSeq: 2, question: "我要看明细", createdAt: "2026-12-02T10:03:00.000Z" }),
    asset({ runId: "r1", turnId: "t1", turnSeq: 1, question: "上周量价", createdAt: "2026-12-02T09:00:00.000Z" }),
    asset({ runId: "r2", turnId: "t2", turnSeq: 2, question: "我要看明细", createdAt: "2026-12-02T10:02:00.000Z" }),
  ]);
  assert.equal(groups.length, 2);
  // 最近的轮次在上
  assert.equal(groups[0].title, "第 2 轮");
  assert.deepEqual(groups[0].assets.map((a) => a.runId), ["r2", "r3"], "组内按执行顺序");
  assert.deepEqual(groups[1].assets.map((a) => a.runId), ["r1"]);
});

test("当前打开的那一轮排最前", () => {
  const groups = groupAssets(
    [
      asset({ runId: "r1", turnId: "t1", turnSeq: 1, createdAt: "2026-12-02T09:00:00.000Z" }),
      asset({ runId: "r2", turnId: "t2", turnSeq: 2, createdAt: "2026-12-02T10:00:00.000Z" }),
    ],
    "t1",
  );
  assert.equal(groups[0].title, "第 1 轮");
});

test("没有轮次归属的历史结果单独成组，且不丢", () => {
  const groups = groupAssets([
    asset({ runId: "old", turnId: "", createdAt: "2026-11-01T10:00:00.000Z" }),
    asset({ runId: "new", turnId: "t1", turnSeq: 1, createdAt: "2026-12-02T10:00:00.000Z" }),
  ]);
  const orphan = groups.find((g) => g.key === "__orphan__");
  assert.ok(orphan, "未归属的一组必须存在");
  assert.deepEqual(orphan!.assets.map((a) => a.runId), ["old"]);
  assert.equal(groups.length, 2);
});

/* ================================================================ 导出交付卡 */

console.log("\n[导出交付卡 · 行数口径与链接白名单]");

test("被探针截断过 → 「至少 N 行」（不能写成共 N 行）", () => {
  assert.equal(rowsLabel({ knownRows: 1000, truncatedByProbe: true }), "至少 1,000 行");
});

test("未截断 → 「N 行」", () => {
  assert.equal(rowsLabel({ knownRows: 12, truncatedByProbe: false }), "12 行");
});

test("缺字段 / 负数不炸，落到 0 行", () => {
  assert.equal(rowsLabel({ knownRows: -5, truncatedByProbe: false }), "0 行");
  assert.equal(rowsLabel({ knownRows: Number.NaN, truncatedByProbe: false }), "0 行");
});

test("站内相对地址放行", () => {
  assert.equal(safeDownloadHref("/api/query-runs/run_x/export"), "/api/query-runs/run_x/export");
});

test("外站 / 协议相对 / 绝对 URL / 空值一律拒绝", () => {
  // `//evil.com` 会被浏览器当成外站：模型给的链接不能指到站外
  assert.equal(safeDownloadHref("//evil.example.com/x.csv"), null);
  assert.equal(safeDownloadHref("https://evil.example.com/x.csv"), null);
  assert.equal(safeDownloadHref("javascript:alert(1)"), null);
  assert.equal(safeDownloadHref(""), null);
  assert.equal(safeDownloadHref(undefined as unknown as string), null);
});

test("文件名兜底到 runId，控制字符被清掉", () => {
  assert.equal(displayFilename({ filename: "", runId: "run_x" }), "run_x.csv");
  assert.equal(displayFilename({ filename: "a\u0000b.csv", runId: "run_x" }), "ab.csv");
});

test("提示合并：脱敏说明只出现一次（结构化字段与 warnings 去重）", () => {
  const notes = exportNotes({
    warnings: ["单次导出上限 200,000 行", "列 phone 已按数据范围脱敏，文件里同样是 ******"],
    maskedColumns: ["phone"],
  });
  assert.equal(notes.filter((n) => n.includes("脱敏")).length, 1);
  assert.equal(notes.length, 2);
});

test("只有 maskedColumns 没有对应 warning 时，补一条脱敏说明", () => {
  const notes = exportNotes({ warnings: [], maskedColumns: ["id_card", "phone"] });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /id_card、phone/);
});

test("聚合口径被显式识别（文件是汇总，不是逐行明细）", () => {
  assert.equal(isAggregated({ aggregated: true }), true);
  assert.equal(isAggregated({ aggregated: false }), false);
});

test("口径变更更新提示词带差异且不超长", () => {
  const chart = {
    meta: {
      definitionRefs: Array.from({ length: 5 }, (_, i) => ({
        definitionId: `d${i}`,
        version: "v1",
        name: `口径${i}`,
        snapshot: { definition: `建图时的定义 ${i} ${"很长的文本".repeat(40)}` },
      })),
    },
  } as unknown as DashboardChart;
  const stale = Array.from({ length: 5 }, (_, i) => ({
    definitionId: `d${i}`,
    name: `口径${i}${"名字".repeat(30)}`,
    version: "v1",
    currentVersion: "v2",
    status: "changed" as const,
    currentDefinition: `当前定义 ${i} ${"很长的文本".repeat(40)}`,
  }));
  const prompt = chartStaleUpdatePrompt(chart, stale);
  assert.ok(prompt.length <= 1800, `stale update prompt too long: ${prompt.length}`);
  assert.match(prompt, /建图时/);
  assert.match(prompt, /当前/);
  assert.match(prompt, /get_chart/);
  assert.match(prompt, /update_chart/);
  assert.match(prompt, /另有 2 项/);
});

test("AI 修复提示词携带错误", () => {
  const prompt = chartRepairPrompt("错误".repeat(2000));
  assert.ok(prompt.length < 1500, `repair prompt too long: ${prompt.length}`);
  assert.match(prompt, /错误信息/);
  assert.match(prompt, /update_chart/);
});

test("从问数结果交接建图的提示词", () => {
  const prompt = chartBuildPromptFromSeed({
    runId: "run_x",
    question: "长".repeat(2000),
    datasourceId: "ds_x",
    label: "标".repeat(500),
    columns: Array.from({ length: 50 }, (_, i) => ({ name: `column_${i}_${"x".repeat(80)}`, type: "TEXT" })),
  });
  assert.ok(prompt.length <= 2000, `prompt too long: ${prompt.length}`);
  assert.match(prompt, /run_x/);
  assert.match(prompt, /get_query_run/);
  assert.match(prompt, /不要自动固定/);
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
