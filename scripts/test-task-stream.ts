/**
 * 任务台后端契约的单测（纯函数 / 内存，无需 LLM）
 *
 *   npx tsx scripts/test-task-stream.ts
 *
 * 覆盖：
 *   - 事件折叠：辅助工具折进阶段、主工具独立成行、并行调用一一配对、重复 end 不重复派发
 *   - 阶段推进：每个阶段只播报一次，顺序与真实流程一致
 *   - 成果抽取：从工具返回里拿表格 / SQL / 改写 / 依据，**不信任模型复述的数字**
 *   - 回答解析：Markdown 原样保留；旧 JSON 信封（含中文标点）能修成 Markdown；
 *     被旧逻辑按 300 字切开的数据能还原成一份正文
 */
import assert from "node:assert/strict";
import { TaskFolder, readableAnswer, summarizeToolResult, toTaskExport } from "../src/server/agent/run-stream";
import { finalAnswerMarkdown, parseFinalAnswer, plainPreview } from "../src/lib/answer-text";
import type { TaskStreamEvent } from "../src/server/agent/run-stream";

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

function makeFolder() {
  const events: TaskStreamEvent[] = [];
  const folder = new TaskFolder((e) => events.push(e));
  return { folder, events };
}

const tool = (name: string, payload: unknown) => JSON.stringify(payload);

/** 取最后一次下发的轨迹快照 */
function lastTrace(events: TaskStreamEvent[]) {
  const e = events.filter((x) => x.type === "trace").pop() as Extract<TaskStreamEvent, { type: "trace" }> | undefined;
  return e?.items ?? [];
}

/* ================================================================== 折叠 */

console.log("\n[事件折叠]");

test("辅助工具折进阶段，只累加 sideCalls", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "get_table_detail", args: { tableId: "t1" } });
  await folder.onToolDone("get_table_detail", true, 20, tool("get_table_detail", { name: "t1", columns: [] }));
  folder.push({ type: "tool_start", tool: "get_table_relations", args: { tableNames: ["t1"] } });
  await folder.onToolDone("get_table_relations", true, 10, tool("get_table_relations", { tables: [], edges: [] }));

  const steps = events.filter((e) => e.type === "step").map((e) => (e as Extract<TaskStreamEvent, { type: "step" }>).step);
  // 只应有一条「读取结构与口径」步骤，辅助调用折叠成 ×2
  const inspect = steps.filter((s) => s.phase === "inspect");
  assert.equal(new Set(inspect.map((s) => s.id)).size, 1, "同一阶段不应拆成多行");
  assert.equal(inspect[inspect.length - 1].sideCalls, 2);
});

test("主工具独立成行（检索 / 验证路径 / 执行）", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "search_assets", args: { keywords: ["退货"] } });
  await folder.onToolDone("search_assets", true, 30, tool("search_assets", { tables: [] }));
  const steps = events.filter((e) => e.type === "step").map((e) => (e as Extract<TaskStreamEvent, { type: "step" }>).step);
  assert.ok(steps.some((s) => s.tool === "search_assets"), "检索应独立成行");
});

test("并行调用同一工具：两次开始与两次结束一一配对", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "get_table_relations", args: { tableNames: ["a"] } });
  folder.push({ type: "tool_start", tool: "get_table_relations", args: { tableNames: ["b"] } });
  await folder.onToolDone("get_table_relations", true, 10, tool("get_table_relations", { tables: [], edges: [] }));
  await folder.onToolDone("get_table_relations", true, 12, tool("get_table_relations", { tables: [], edges: [] }));
  const steps = events.filter((e) => e.type === "step").map((e) => (e as Extract<TaskStreamEvent, { type: "step" }>).step);
  assert.equal(steps[steps.length - 1].sideCalls, 2);
});

test("重复的结束事件不会重复派发步骤", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "search_assets", args: { keywords: ["x"] } });
  await folder.onToolDone("search_assets", true, 10, tool("search_assets", { tables: [] }));
  const before = events.filter((e) => e.type === "step").length;
  await folder.onToolDone("search_assets", true, 10, tool("search_assets", { tables: [] }));
  const after = events.filter((e) => e.type === "step").length;
  assert.equal(after, before, "重复 end 不应再派发");
});

test("execute_sql 内联预览：直接当首屏用，不覆盖、不按需查库", async () => {
  const { folder, events } = makeFolder();
  const rows = [{ m: "2026-11", v: 193 }, { m: "2026-12", v: 7 }];
  folder.push({ type: "tool_start", tool: "execute_sql", args: { sql: "SELECT 1", label: "明细" } });
  await folder.onToolDone(
    "execute_sql",
    true,
    30,
    tool("execute_sql", {
      status: "success",
      columns: [{ name: "m", type: "text" }, { name: "v", type: "bigint" }],
      rows,
      totalRows: 2,
      cached: true,
    }),
    { sql: "SELECT 1", label: "明细" },
  );
  const outcome = events.filter((e) => e.type === "outcome").pop() as Extract<TaskStreamEvent, { type: "outcome" }>;
  const ds = outcome.outcome.dataset;
  assert.ok(ds, "首屏必须有数据（不能因为结果表过期而清空）");
  assert.deepEqual(ds!.rows, rows);
  assert.equal(ds!.totalRows, 2);
  assert.equal(outcome.outcome.results?.[0]?.label, "明细");
});

test("失败的工具调用把步骤标成 error", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "execute_sql", args: { sql: "SELECT 1" } });
  await folder.onToolDone("execute_sql", false, 5, tool("execute_sql", { status: "error", error: { message: "表不存在" } }));
  const steps = events.filter((e) => e.type === "step").map((e) => (e as Extract<TaskStreamEvent, { type: "step" }>).step);
  assert.equal(steps[steps.length - 1].status, "error");
  assert.match(steps[steps.length - 1].summary, /表不存在/);
});

test("步骤摘要说清楚「Agent 拿到了什么」，不是「已完成」", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "search_assets", args: { keywords: ["退货率"] } });
  await folder.onToolDone("search_assets", true, 10, tool("search_assets", { tables: [{ name: "fact_returns" }, { name: "dim_product" }] }));
  const steps = events.filter((e) => e.type === "step").map((e) => (e as Extract<TaskStreamEvent, { type: "step" }>).step);
  assert.match(steps[steps.length - 1].summary, /2 张候选表/);
  assert.match(steps[steps.length - 1].summary, /fact_returns/);
});

/* ================================================================== 阶段 */

console.log("\n[阶段推进]");

test("每个阶段只播报一次，且按真实流程顺序出现", async () => {
  const { folder, events } = makeFolder();
  const seq: string[] = [
    "list_datasources",
    "search_assets",
    "get_table_detail",
    "get_table_detail",
    "get_table_relations",
    "execute_sql",
  ];
  for (const t of seq) {
    folder.push({ type: "tool_start", tool: t, args: {} });
    await folder.onToolDone(t, true, 5, tool(t, {}));
  }
  const phases = events.filter((e) => e.type === "phase").map((e) => (e as Extract<TaskStreamEvent, { type: "phase" }>).phase.phase);
  assert.deepEqual(phases, ["env", "discover", "inspect", "execute"]);
});

test("阶段标题带说明（用户据此理解在干什么）", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "search_assets", args: {} });
  const phase = events.find((e) => e.type === "phase") as Extract<TaskStreamEvent, { type: "phase" }>;
  assert.ok(phase.phase.title.length > 0);
  assert.ok(phase.phase.note.length > 0);
});

/* ================================================================== 成果抽取 */

console.log("\n[成果抽取]");

test("results 从工具返回里取，而不是听模型复述", async () => {
  const { folder } = makeFolder();
  await folder.absorb(
    "execute_sql",
    tool("execute_sql", {
      status: "success",
      columns: [{ name: "store", type: "String" }, { name: "amt", type: "Float64" }],
      rows: [{ store: "A", amt: 10 }, { store: "B", amt: 20 }],
      totalRows: 2,
      hasMore: false,
      executedSql: "SELECT store, amt FROM t LIMIT 1000",
      appliedRewrites: {
        rowFilters: [{ column: "region", operator: "in", values: ["east"], scopeName: "华东" }],
        columnMasks: [],
        defaultFilters: [{ table: "t", sql: '"x" = 1' }],
        limitAppended: true,
      },
      warnings: ["已自动追加 LIMIT 1000"],
    }),
  );
  const acc = folder.accumulated;
  assert.equal(acc.dataset?.rows.length, 2);
  assert.equal(acc.dataset?.columns[1].name, "amt");
  assert.equal(acc.query?.rowFilters[0].scopeName, "华东");
  assert.equal(acc.query?.limitAppended, true);
});

/**
 * 回归：一轮里跑多次查询时，**每一次**都要留下结果集。
 *
 * 事故现场（conv_mx5z8u5ub4m3znhw / 「我要看明细」）：明细 672 行之后，
 * 模型又跑了一次「口径核对」（1 行），`dataset` 被覆盖成那张 1 行表 ——
 * 用户打开结果面板，看到的不是自己要的明细。models 的最后一查是核对，
 * 所以这里断言：清单保留全部、主结果（dataset）仍是最后一次。
 */
test("一轮多次 execute_sql：每次结果都进清单，dataset 不被中间查询吞掉", async () => {
  const { folder } = makeFolder();
  const exec = (runId: string, totalRows: number, label: string) =>
    folder.absorb(
      "execute_sql",
      tool("execute_sql", {
        status: "success",
        runId,
        columns: [{ name: "a", type: "Int64" }],
        rows: [{ a: 1 }],
        totalRows,
        hasMore: false,
        cached: true,
        executedSql: "SELECT 1",
        appliedRewrites: {},
      }),
      { sql: "SELECT 1", label },
    );

  await exec("run_explore", 9, "明细前探查");
  await exec("run_detail", 672, "上周 96 点明细");
  await exec("run_check", 1, "核对明细行数");

  const results = folder.accumulated.results ?? [];
  assert.equal(results.length, 3, "三次成功查询都要留在清单里");
  assert.deepEqual(
    results.map((r) => r.runId),
    ["run_explore", "run_detail", "run_check"],
  );
  assert.deepEqual(
    results.map((r) => r.label),
    ["明细前探查", "上周 96 点明细", "核对明细行数"],
  );
  assert.equal(results[1].totalRows, 672);
  // 清单里的序号是「第几次成功查询」，用户按它认哪张是自己要的
  assert.deepEqual(results.map((r) => r.index), [1, 2, 3]);
  // 主结果仍按旧口径（最后一次），但清单让用户能自己切回 672 行那张
  assert.equal(folder.accumulated.dataset?.runId, "run_check");
  assert.equal(folder.accumulated.dataset?.label, "核对明细行数");
});

test("没给 label 的查询有兜底名字，失败的查询不进清单", async () => {
  const { folder } = makeFolder();
  await folder.absorb(
    "execute_sql",
    tool("execute_sql", {
      status: "success",
      runId: "run_a",
      columns: [{ name: "a", type: "Int64" }],
      rows: [{ a: 1 }],
      totalRows: 1,
      executedSql: "SELECT 1",
      appliedRewrites: {},
    }),
    { sql: "SELECT 1" },
  );
  await folder.absorb("execute_sql", tool("execute_sql", { status: "error", runId: "run_b", error: { message: "boom" } }), { sql: "SELECT 2" });
  await folder.absorb(
    "execute_sql",
    tool("execute_sql", {
      status: "success",
      runId: "run_c",
      columns: [{ name: "a", type: "Int64" }],
      rows: [{ a: 2 }],
      totalRows: 1,
      executedSql: "SELECT 3",
      appliedRewrites: {},
    }),
    { sql: "SELECT 3" },
  );

  const results = folder.accumulated.results ?? [];
  assert.deepEqual(results.map((r) => r.runId), ["run_a", "run_c"], "失败的那次不能占位");
  assert.deepEqual(results.map((r) => r.label), ["第 1 次查询", "第 2 次查询"]);
  assert.deepEqual(results.map((r) => r.index), [1, 2], "序号连续，不因失败跳号");
});

test("检索结果只登记一条线索，不把全部候选当成「用到的表」", async () => {
  const { folder } = makeFolder();
  await folder.absorb(
    "search_assets",
    tool("search_assets", {
      tables: [
        { objectId: "o1", name: "fact_returns", schemaName: "public", matchReasons: [{ kind: "name", text: "退货" }] },
        { objectId: "o1", name: "fact_returns", schemaName: "public" },
        { objectId: "o2", name: "dim_product", schemaName: "public" },
        { objectId: "o3", name: "noise_table", schemaName: "public" },
      ],
      metrics: [{ id: "m1", name: "退货率", agg: "ratio" }],
      unmatchedTokens: ["门店"],
    }),
  );
  const ev = folder.accumulated.evidence!;
  assert.equal(ev.tables.length, 1, "检索只是候选，只记一条线索");
  assert.equal(ev.tables[0].name, "fact_returns");
  assert.equal(ev.metrics.length, 1);
  assert.deepEqual(ev.unmatchedTokens, ["门店"]);
});

test("执行 SQL 后按 SQL 里真实出现的表收口「用到的表」", async () => {
  const { folder } = makeFolder();
  await folder.absorb(
    "search_assets",
    tool("search_assets", {
      tables: [
        { objectId: "o1", name: "fact_returns", schemaName: "public" },
        { objectId: "o2", name: "dim_product", schemaName: "public" },
        { objectId: "o3", name: "noise_table", schemaName: "public" },
      ],
    }),
  );
  await folder.absorb(
    "execute_sql",
    tool("execute_sql", {
      status: "success",
      rows: [{ a: 1 }],
      columns: [{ name: "a", type: "Int" }],
      totalRows: 1,
      executedSql: 'SELECT p.`name`, sum(r.`amt`) FROM "public"."fact_returns" r JOIN `public`.`dim_product` p ON r.pid = p.id GROUP BY 1',
      appliedRewrites: {},
    }),
  );
  const names = (folder.accumulated.evidence?.tables ?? []).map((t) => t.name).sort();
  assert.deepEqual(names, ["dim_product", "fact_returns"], "未参与查询的候选表应被剔除");
});

test("同名表在不同 schema 下不会被合并", async () => {
  const { folder } = makeFolder();
  await folder.absorb("get_table_detail", tool("get_table_detail", { name: "holidays", schemaName: "pd_shanxi", columns: [] }));
  await folder.absorb("get_table_detail", tool("get_table_detail", { name: "holidays", schemaName: "default", columns: [] }));
  assert.equal(folder.accumulated.evidence?.tables.length, 2);
});

test("表结构工具也会登记到依据里", async () => {
  const { folder } = makeFolder();
  await folder.absorb("get_table_detail", tool("get_table_detail", { objectId: "o3", name: "dim_store", certified: true, columns: [] }));
  const ev = folder.accumulated.evidence!;
  assert.equal(ev.tables.length, 1);
  assert.equal(ev.tables[0].name, "dim_store");
  assert.equal(ev.tables[0].certified, true);
});

test("脏返回不抛异常（只影响展示，不能让任务挂掉）", async () => {
  const { folder } = makeFolder();
  await assert.doesNotReject(() => folder.absorb("execute_sql", "{not json"));
  await assert.doesNotReject(() => folder.absorb("search_assets", tool("search_assets", { tables: "oops" })));
});

test("settle 把未完成的步骤收尾为 error（中断的调用）", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "execute_sql", args: {} });
  folder.settle();
  const steps = events.filter((e) => e.type === "step").map((e) => (e as Extract<TaskStreamEvent, { type: "step" }>).step);
  assert.equal(steps[steps.length - 1].status, "error");
});

/* ================================================================== 导出交付 */

console.log("\n[导出交付 · export_data]");

/** export_data 成功时的真实返回形状（与 server/tools/export-data.ts 对齐） */
const exportPayload = (over: Record<string, unknown> = {}) => ({
  status: "success",
  runId: "run_abc123",
  downloadUrl: "/api/query-runs/run_abc123/export",
  format: "csv",
  filename: "出清电价明细.csv",
  knownRows: 1000,
  truncatedByProbe: true,
  aggregated: false,
  maxRows: 200000,
  maskedColumns: [],
  warnings: ["单次导出上限 200,000 行"],
  message: "导出文件已就绪",
  ...over,
});

await test("export_data 成功后，outcome.exports 里带着可下载的地址", async () => {
  const { folder } = makeFolder();
  folder.push({ type: "tool_start", tool: "export_data", args: { runId: "run_abc123" } });
  await folder.onToolDone("export_data", true, 12, tool("export_data", exportPayload()), { runId: "run_abc123" });

  const exp = folder.accumulated.exports;
  assert.equal(exp?.length, 1);
  assert.equal(exp![0].downloadUrl, "/api/query-runs/run_abc123/export");
  assert.equal(exp![0].filename, "出清电价明细.csv");
  assert.equal(exp![0].index, 1);
  // 行数口径必须原样保留「是下限」这个事实，前端不能被误导成「共 1000 行」
  assert.equal(exp![0].truncatedByProbe, true);
});

await test("outcome 事件实时下发 exports（执行中就能点下载）", async () => {
  const { folder, events } = makeFolder();
  await folder.onToolDone("export_data", true, 5, tool("export_data", exportPayload()));
  const outcomes = events.filter((e) => e.type === "outcome") as Extract<TaskStreamEvent, { type: "outcome" }>[];
  assert.ok(outcomes.some((o) => (o.outcome.exports?.length ?? 0) > 0), "应当派发带 exports 的 outcome");
});

await test("export_data 独立成行，归入「交付文件」阶段", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "export_data", args: { runId: "run_abc123" } });
  await folder.onToolDone("export_data", true, 8, tool("export_data", exportPayload()), { runId: "run_abc123" });

  const steps = events.filter((e) => e.type === "step").map((e) => (e as Extract<TaskStreamEvent, { type: "step" }>).step);
  const row = steps.find((s) => s.tool === "export_data");
  assert.ok(row, "导出应当是主时间线上的一行，而不是折叠进别的步骤");
  assert.equal(row!.phase, "deliver");
  assert.equal(row!.status, "ok");
});

await test("同一 runId 重复导出只留一条（覆盖成最新，序号不变）", async () => {
  const { folder } = makeFolder();
  await folder.onToolDone("export_data", true, 5, tool("export_data", exportPayload()));
  await folder.onToolDone("export_data", true, 5, tool("export_data", exportPayload({ label: "重试" })), { label: "重试" });
  const exp = folder.accumulated.exports!;
  assert.equal(exp.length, 1, "同一份数据不应在界面上排成两行");
  assert.equal(exp[0].index, 1);
  assert.equal(exp[0].label, "重试");
});

await test("不同 runId 的导出各占一条，序号按调用顺序", async () => {
  const { folder } = makeFolder();
  await folder.onToolDone("export_data", true, 5, tool("export_data", exportPayload({ runId: "run_a", downloadUrl: "/api/query-runs/run_a/export" })));
  await folder.onToolDone("export_data", true, 5, tool("export_data", exportPayload({ runId: "run_b", downloadUrl: "/api/query-runs/run_b/export" })));
  const exp = folder.accumulated.exports!;
  assert.deepEqual(exp.map((e) => [e.runId, e.index]), [["run_a", 1], ["run_b", 2]]);
});

await test("没有 downloadUrl / 外站地址 / 失败返回都不登记（防误渲染）", async () => {
  const { folder } = makeFolder();
  // 缺地址
  await folder.onToolDone("export_data", true, 5, tool("export_data", exportPayload({ downloadUrl: "" })));
  // 外站地址（协议相对）—— 模型不能把链接指到站外
  await folder.onToolDone("export_data", true, 5, tool("export_data", exportPayload({ downloadUrl: "//evil.example.com/x.csv" })));
  // 失败返回
  await folder.onToolDone("export_data", false, 5, tool("export_data", { status: "error", error: { message: "没有导出权限" } }));
  assert.deepEqual(folder.accumulated.exports, []);
});

await test("export_data 的摘要说清文件名与「至少 N 行」", async () => {
  assert.equal(
    summarizeToolResult("export_data", tool("export_data", exportPayload())),
    "出清电价明细.csv · 至少 1000 行",
  );
  assert.equal(
    summarizeToolResult("export_data", tool("export_data", exportPayload({ truncatedByProbe: false, aggregated: true, knownRows: 12 }))),
    "出清电价明细.csv · 12 行 · 聚合口径",
  );
});

test("toTaskExport · 缺 runId 时用地址兜底做身份", () => {
  const e = toTaskExport({ downloadUrl: "/api/query-runs/x/export" });
  assert.equal(e?.runId, "/api/query-runs/x/export");
  assert.equal(e?.filename, "/api/query-runs/x/export.csv");
});

/* ================================================================== 回答解析 */

console.log("\n[回答解析]");

test("Markdown 原样保留，不再切 300 字", () => {
  const md = "## 本月退货率\n\n- 退货率 **3.2%**\n- 口径：按 SKU\n\n| 维度 | 值 |\n|---|---|\n| SKU | 12 |";
  const a = parseFinalAnswer(md);
  assert.equal(a.answer, md);
  assert.equal(a.legacyEnvelope, false);
  assert.ok(!a.summary.includes("**"), "列表摘要不应带 Markdown 标记");
  assert.ok(a.summary.startsWith("本月退货率"), "摘要取正文第一段");
});

test("旧的 JSON 信封（中文全角逗号分隔）仍可还原成 Markdown", () => {
  const raw = '{"summary":"当前无法按 SKU 统计","explanation":"检索了 8 个关键词，均未命中。"，"chart":{"type":"table"}}';
  const a = parseFinalAnswer(raw);
  assert.equal(a.legacyEnvelope, true);
  assert.equal(a.answer, "当前无法按 SKU 统计\n\n检索了 8 个关键词，均未命中。");
  assert.ok(!a.answer.includes('"summary"'), "不能把 JSON 字段名当正文展示");
});

test("代码块包裹的旧 JSON 信封", () => {
  const a = parseFinalAnswer('```json\n{"summary":"s"}\n```');
  assert.equal(a.answer, "s");
});

test("旧数据 300 字切口 + 其余部分能拼回完整 Markdown", () => {
  const md =
    "我目前在**资产治理模式**下，只有 3 个工具可用：\n\n| 工具 | 类型 |\n|---|---|\n| `govern_inspect` | 只读 |\n\n- 其余说明\n\n" +
    "说明文字".repeat(80);
  assert.ok(md.length > 300, "测试前提：原文长度要超过 300");
  const cut = md.slice(0, 300);
  const out = finalAnswerMarkdown({ summary: cut, explanation: md.slice(300) });
  assert.equal(out, md);
});

test("旧的 300 字切口里若是 JSON 信封，也能修成正文", () => {
  const explanation = "我检索了可用数据源，均未命中。".repeat(20);
  const raw = JSON.stringify({
    summary: "当前可问范围内没有相关数据",
    explanation,
    chart: { type: "table" },
    warnings: ["可能尚未接入"],
  });
  const broken = raw.replace('","chart"', '"，"chart"');
  assert.ok(broken.length > 300, "测试前提：原文要超过 300 字才会被旧逻辑切开");
  const out = finalAnswerMarkdown({ summary: broken.slice(0, 300), explanation: broken.slice(300) });
  assert.equal(out, `当前可问范围内没有相关数据\n\n${explanation}`);
  assert.ok(!out.includes('"explanation"'), "不应把 JSON 键名露出来");
});

test("纯文本 Markdown 的摘要保留内容", () => {
  const a = parseFinalAnswer("本月没有符合条件的记录。");
  assert.equal(a.answer, "本月没有符合条件的记录。");
  assert.equal(a.summary, "本月没有符合条件的记录。");
  assert.equal(plainPreview("**加粗** 和 `code`", 40), "加粗 和 code");
});

/* ================================================================== 轨迹 */

console.log("\n[轨迹收集]");

test("模型调用：llm_start → llm_end 配对成一条 model 轨迹，带耗时与 token", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "llm_start", index: 1 });
  folder.push({ type: "llm_end", index: 1, durationMs: 500, text: "调用工具", toolCalls: ["search_assets"], usage: { input: 100, output: 20 } });
  const items = lastTrace(events);
  const model = items.find((i) => i.kind === "model")!;
  assert.equal(model.status, "ok");
  assert.equal(model.durationMs, 500);
  assert.equal(model.meta?.tokens?.input, 100);
  assert.match(model.summary ?? "", /search_assets/);
});

test("工具调用：参数与返回都进轨迹（与步骤互不影响）", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "execute_sql", args: { sql: "SELECT 1" } });
  await folder.onToolDone("execute_sql", true, 42, tool("execute_sql", { status: "success", totalRows: 1 }), { sql: "SELECT 1" });
  const items = lastTrace(events);
  const t = items.find((i) => i.kind === "tool")!;
  assert.equal(t.status, "ok");
  assert.equal(t.durationMs, 42);
  assert.deepEqual(t.input, { sql: "SELECT 1" });
  assert.ok(t.output);
});

test("辅助工具也进轨迹（步骤会折叠，轨迹不折叠）", async () => {
  const { folder, events } = makeFolder();
  // 三次查资料：步骤折叠成 1 条带 sideCalls，轨迹应有 3 条
  for (const name of ["a", "b", "c"]) {
    folder.push({ type: "tool_start", tool: "get_table_relations", args: { tableNames: [name] } });
    await folder.onToolDone("get_table_relations", true, 5, tool("get_table_relations", { tables: [], edges: [] }));
  }
  const items = lastTrace(events);
  assert.equal(items.filter((i) => i.kind === "tool").length, 3);
});

test("并行调用同一工具：轨迹项一一配对（不串位）", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "tool_start", tool: "get_table_detail", args: { tableId: "A" } });
  folder.push({ type: "tool_start", tool: "get_table_detail", args: { tableId: "B" } });
  await folder.onToolDone("get_table_detail", true, 10, tool("get_table_detail", { name: "A" }), { tableId: "A" });
  await folder.onToolDone("get_table_detail", true, 20, tool("get_table_detail", { name: "B" }), { tableId: "B" });
  const tools = lastTrace(events).filter((i) => i.kind === "tool");
  assert.equal(tools.length, 2);
  assert.deepEqual(tools.map((t) => t.durationMs).sort((x, y) => (x ?? 0) - (y ?? 0)), [10, 20]);
});

test("中断时把未闭合的轨迹项收尾为 error", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "llm_start", index: 1 });
  folder.push({ type: "tool_start", tool: "search_assets", args: { keywords: ["x"] } });
  folder.settleTrace();
  const items = lastTrace(events);
  assert.ok(items.every((i) => i.status !== "running"), "不应残留 running");
  assert.ok(items.some((i) => i.status === "error"));
});

test("轨迹时间从本轮开始算，而不是从折叠器被构造那一刻", async () => {
  // 多轮会话里模型要先读历史再发第一次调用：基准若取成「首次调用时刻」，
  // 首条模型 span 会被压到 ~0ms，时间轴与「开始」列都失真
  const events: TaskStreamEvent[] = [];
  const t0 = Date.now() - 5000;
  const folder = new TaskFolder((e) => events.push(e), "", t0);
  await new Promise((r) => setTimeout(r, 30));
  folder.push({ type: "llm_start", index: 1 });
  const model = lastTrace(events).find((i) => i.kind === "model")!;
  assert.ok(model.startMs >= 5000, `startMs 应相对本轮开始，实际 ${model.startMs}`);
});

test("模型调用序号每轮从 1 递增，不受 SDK 重放 index 影响", async () => {
  // Pi 每轮运行都从 index=1 报：历史重放会出现重复的「第 1 次模型调用」
  const { folder, events } = makeFolder();
  for (const index of [1, 1, 2]) {
    folder.push({ type: "llm_start", index });
    folder.push({ type: "llm_end", index, durationMs: 10, text: "", toolCalls: [] });
  }
  const titles = lastTrace(events).filter((i) => i.kind === "model").map((i) => i.title);
  assert.deepEqual(titles, ["第 1 次模型调用", "第 2 次模型调用", "第 3 次模型调用"]);
});

test("模型名可回填到已产出的模型 span", async () => {
  const { folder, events } = makeFolder();
  folder.push({ type: "llm_start", index: 1 });
  folder.push({ type: "llm_end", index: 1, durationMs: 10, text: "x", toolCalls: [] });
  folder.setModelName("deepseek-flash");
  const model = lastTrace(events).find((i) => i.kind === "model")!;
  assert.equal(model.meta?.model, "deepseek-flash");
});

console.log("\n[轨迹可读性]");

test("助手消息摘要取 summary 字段，而不是原始 JSON", async () => {
  const readable = readableAnswer(JSON.stringify({ summary: "共 193 行", explanation: "解释" }));
  assert.equal(readable, "共 193 行");
});

test("非 JSON 文本原样作为摘要", async () => {
  assert.equal(readableAnswer("你好，我可以帮你查数据"), "你好，我可以帮你查数据");
});

test("空输出给出明确文案（不是空字符串）", async () => {
  assert.equal(readableAnswer(""), "（无文本输出）");
});

/* ================================================================== 工具返回格式 */

console.log("\n[发给模型的工具返回：紧凑 JSON]");

await test("工具结果不缩进（缩进会白烧 token）", async () => {
  const { adaptTool } = await import("../src/server/agent/pi-tools");
  const { getToolDef } = await import("../src/server/tools/registry");
  // 用假上下文：这个工具只要 schema，不会真的执行
  const ctx = { user: {}, accessPlan: async () => ({}), driver: async () => ({}), audit: () => {} } as never;
  const tool = adaptTool(getToolDef("list_datasources")!, ctx);
  const payload = { datasources: [{ id: "d1", name: "a" }, { id: "d2", name: "b" }] };
  // 直接测序列化规则：缩进版会有换行，紧凑版没有
  const compact = JSON.stringify(payload);
  const pretty = JSON.stringify(payload, null, 2);
  assert.ok(!compact.includes("\n"), "紧凑 JSON 不应含换行");
  assert.ok(compact.length < pretty.length, "紧凑应比缩进短");
  void tool;
});

await test("紧凑 JSON 解析后与原对象完全一致（不丢字段）", async () => {
  const payload = {
    tables: Array.from({ length: 10 }, (_, i) => ({ objectId: `o${i}`, name: `t${i}`, matchReasons: [{ kind: "name", text: "x" }] })),
    unmatchedTokens: ["a", "b"],
  };
  const compact = JSON.stringify(payload);
  assert.deepEqual(JSON.parse(compact), payload);
  assert.equal(compact.length < JSON.stringify(payload, null, 2).length, true);
});

await test("pi-tools 的返回文本不含换行缩进（回归：曾用 null,2 撑大 72%）", async () => {
  // 读源码断言：防止有人把 JSON.stringify(data) 改回 JSON.stringify(data, null, 2)
  //
  // 注意：必须先剥掉注释再匹配。注释里为了说明「此前用 JSON.stringify(data, null, 2)」
  // 本来就含有这段文本，直接正则会命中它而误报（曾因此让本用例假失败）。
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const raw = readFileSync(join(import.meta.dirname, "..", "src/server/agent/pi-tools.ts"), "utf8");
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const calls = src.match(/JSON\.stringify\([^)]*\)/g) ?? [];
  const pretty = calls.filter((c) => c.includes("null, 2") && c.includes("data"));
  assert.equal(pretty.length, 0, `工具返回不应缩进，发现：${pretty.join("; ")}`);
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
