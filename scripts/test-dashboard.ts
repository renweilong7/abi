/**
 * 个人看板核心链路的集成测试（需要可建 schema 的 PostgreSQL 测试库）：
 *   ABI_TEST_DB_URL=postgres://... tsx scripts/test-dashboard.ts
 *
 * 覆盖：纯函数筛选编译 → 建图校验（真实执行 SQLite）→ 看板数据 → 固定/布局 →
 *       口径 stale → 手动编辑（标题/图表编码/筛选器配置）。
 */
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { rmSync } from "node:fs";
import { setupTestSchema, cleanupTestSchema } from "./test-db";
import { compileChartQuery, resolveDateRange, validateFilterPlaceholders } from "../src/server/dashboard/compile";
import type { ChartQuery } from "../src/types/dashboard";
import { deriveDashboardFilterGroups } from "../src/lib/dashboard-filter-bindings";

const schema = await setupTestSchema("dashboard");
const sqliteFile = `/tmp/abi-dashboard-test-${process.pid}.db`;
const healthSqliteFile = `/tmp/abi-dashboard-health-${process.pid}.db`;
const sqlite = createClient({ url: `file:${sqliteFile}` });

try {
  console.log("[看板] 环境准备");
  const { ensureSchema } = await import("../src/server/db/ddl");
  const { client } = await import("../src/server/db");
  await ensureSchema((sql) => client.execute(sql));

  await sqlite.execute("DROP TABLE IF EXISTS orders");
  await sqlite.execute(
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT, paid_at TEXT, paid_amount REAL)",
  );
  await sqlite.batch([
    "INSERT INTO orders VALUES (1, 'east', '2026-12-01 10:00:00', 100)",
    "INSERT INTO orders VALUES (2, 'west', '2026-12-01 11:00:00', 50)",
    "INSERT INTO orders VALUES (3, 'east', '2026-12-02 09:00:00', 30)",
    "INSERT INTO orders VALUES (4, 'east', '2026-12-05 09:00:00', 999)",
  ]);

  const dsId = "ds_dashboard_test";
  const objId = "obj_dashboard_orders";
  const now = Math.floor(Date.now() / 1000);
  await client.execute({
    sql: "INSERT INTO datasources (id, name, type, config, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [
      dsId,
      "看板测试库",
      "sqlite",
      JSON.stringify({ host: `file:${sqliteFile}`, port: 0, database: "", username: "", password: "", ssl: false, defaultSchema: "" }),
      "ok",
      now,
    ],
  });
  await client.execute({
    sql: `INSERT INTO objects (id, datasource_id, schema_name, name, display_name, enabled, missing, certified, time_dimension)
          VALUES (?, ?, 'main', 'orders', '订单', 1, 0, 1, 'paid_at')`,
    args: [objId, dsId],
  });

  // 业务口径（用于 stale 检测）
  const defId = "bd_dashboard_gmv";
  await client.execute({
    sql: `INSERT INTO business_definitions (id, key, name, definition, version, effective_from, status, enabled)
          VALUES (?, 'gmv_test', 'GMV 测试口径', '已支付订单金额', '2026-Q4', 0, 'certified', 1)`,
    args: [defId],
  });
  await client.execute({
    sql: "INSERT INTO business_definition_inputs (id, definition_id, alias, field_id, position) VALUES (?, ?, '金额', ?, 0)",
    args: ["bdi_dashboard_1", defId, "fld_test_amount"],
  });

  const user = {
    id: "user_dashboard_test",
    email: "dashboard@test.local",
    name: "看板测试",
    isAdmin: true,
    roleIds: [],
    permissions: ["ask:use"] as const,
  } as never as import("../src/server/auth").SessionUser;

  /* ---------------------------------------------------------------- 纯函数 */
  console.log("[看板] 筛选编译");
  assert.deepEqual(
    resolveDateRange({ preset: "today" }, "Asia/Shanghai", new Date("2026-12-17T15:30:00Z")),
    { start: "2026-12-17", end: "2026-12-18" },
  );
  assert.deepEqual(
    resolveDateRange({ preset: "this_month" }, "UTC", new Date("2026-02-15T00:00:00Z")),
    { start: "2026-02-01", end: "2026-03-01" },
  );
  assert.deepEqual(resolveDateRange({ from: "2026-12-01", to: "2026-12-03" }, "UTC"), {
    start: "2026-12-01",
    end: "2026-12-04",
  });

  const query = {
    sqlTemplate:
      "SELECT DATE(o.paid_at) AS day, o.region, SUM(o.paid_amount) AS gmv FROM orders o " +
      "WHERE {{f:date}} AND {{f:region}} GROUP BY 1, 2 ORDER BY 1, 2",
    filters: [
      {
        key: "date",
        label: "支付日期",
        kind: "date_range" as const,
        expression: "o.paid_at",
        columnType: "timestamp" as const,
        required: true,
        defaultValue: { from: "2026-12-01", to: "2026-12-02" },
      },
      {
        key: "region",
        label: "大区",
        kind: "enum" as const,
        expression: "o.region",
        options: ["east", "west"],
        operator: "in" as const,
        defaultValue: [],
      },
    ],
  };
  validateFilterPlaceholders(query);
  const compiled = compileChartQuery({ query, timeZone: "UTC" });
  assert.match(compiled.sql, /o\.paid_at\) >= '2026-12-01 00:00:00'/);
  assert.match(compiled.sql, /o\.paid_at\) < '2026-12-03 00:00:00'/);
  assert.match(compiled.sql, /\(1 = 1\)/);
  assert.throws(
    () => compileChartQuery({ query: { ...query, filters: [...query.filters, { ...query.filters[1], key: "x" }] } }),
    /没有在 SQL 模板里使用|未声明/,
  );

  const numberTextQuery: ChartQuery = {
    sqlTemplate:
      "SELECT o.region, COUNT(*) AS cnt FROM orders o " +
      "WHERE {{f:amount}} AND {{f:region_text}} GROUP BY 1 ORDER BY 1",
    filters: [
      {
        key: "amount",
        label: "金额",
        kind: "number",
        expression: "o.paid_amount",
        operator: "between",
      },
      {
        key: "region_text",
        label: "大区",
        kind: "text",
        expression: "o.region",
        operator: "contains",
      },
    ],
  };
  const compiledNumberText = compileChartQuery({
    query: numberTextQuery,
    runtimeFilters: { amount: [50, 150], region_text: "e%_" },
    timeZone: "UTC",
  });
  assert.match(compiledNumberText.sql, /o\.paid_amount\) BETWEEN 50 AND 150/);
  assert.match(compiledNumberText.sql, /o\.region\) LIKE '%e~%~_%' ESCAPE '~'/);

  const bucketQuery: ChartQuery = {
    sqlTemplate:
      "SELECT {{b:time}} AS bucket, SUM(o.paid_amount) AS gmv FROM orders o " +
      "WHERE {{f:date}} GROUP BY 1 ORDER BY 1",
    filters: [
      {
        key: "date",
        label: "支付日期",
        kind: "date_range",
        expression: "o.paid_at",
        columnType: "timestamp",
        defaultValue: { from: "2026-12-01", to: "2026-12-05" },
      },
    ],
    buckets: {
      day: "DATE(o.paid_at)",
      week: "strftime('%Y-%W', o.paid_at)",
      month: "strftime('%Y-%m', o.paid_at)",
    },
  };
  const compiledBucket = compileChartQuery({ query: bucketQuery, timeZone: "UTC", bucket: "week" });
  assert.equal(compiledBucket.bucket, "week");
  assert.match(compiledBucket.sql, /SELECT strftime\('%Y-%W', o\.paid_at\) AS bucket/);
  assert.throws(
    () =>
      compileChartQuery({
        query: { ...bucketQuery, sqlTemplate: bucketQuery.sqlTemplate.replace("{{b:time}}", "o.paid_at") },
      }),
    /恰好包含一个/,
  );
  assert.throws(
    () => compileChartQuery({ query: { sqlTemplate: bucketQuery.sqlTemplate, filters: bucketQuery.filters } }),
    /没有声明 buckets/,
  );

  const {
    createChartForUser,
    editChartForUser,
    executeChartForUser,
    getChartDetailForUser,
    getDashboardPayload,
    pinChart,
    saveLayout,
    listChartVersionsForUser,
    restoreChartVersionForUser,
    deleteChartForUser,
    getChartFilterOptionsForUser,
  } = await import("../src/server/dashboard/service");
  const { checkDefinitionRefs } = await import("../src/server/dashboard/definition-refs");
  const { ChartError } = await import("../src/server/dashboard/errors");
  const { chartDataRequestSchema } = await import("../src/server/dashboard/spec");
  assert.equal(
    chartDataRequestSchema.safeParse({ filters: { amount: null, region: [], region_text: "" } }).success,
    true,
  );

  /* ---------------------------------------------------------------- 建图 */
  console.log("[看板] 建图校验 + 保存");
  const created = await createChartForUser({
    user,
    actorType: "agent",
    source: "agent",
    prompt: "近几天各区域 GMV",
    input: {
      title: "各区域 GMV",
      datasourceId: dsId,
      query,
      chart: {
        type: "line",
        x: { field: "day", label: "日期", kind: "time" },
        series: [{ field: "gmv", label: "GMV", format: "currency" }],
      },
      definitionRefs: [defId],
      assumptions: ["金额按实付计算"],
    },
  });
  assert.equal(created.version, 1);
  assert.equal(created.result.meta.rowCount, 3);

  const detail = await getChartDetailForUser(user.id, created.chartId);
  assert.equal(detail.pinned, false);
  assert.equal(detail.chart.type, "line");
  assert.equal(detail.columns.length >= 3, true);
  assert.equal(detail.meta.definitionRefs?.[0]?.definitionId, defId);

  const payload0 = await getDashboardPayload(user);
  assert.equal(payload0.charts.length, 1);
  assert.equal(payload0.items.length, 0);

  /* ---------------------------------------------------------------- 取数 */
  console.log("[看板] 数据接口（筛选/权限）");
  const data = await executeChartForUser({
    user,
    chartId: created.chartId,
    filters: { date: { from: "2026-12-01", to: "2026-12-01" }, region: ["east"] },
    timeZone: "UTC",
  });
  assert.equal(data.rows.length, 1);
  assert.equal(Number(data.rows[0]?.gmv), 100);

  console.log("[看板] TTL 缓存与手动刷新");
  const cached = await executeChartForUser({
    user,
    chartId: created.chartId,
    filters: { date: { from: "2026-12-01", to: "2026-12-01" }, region: ["east"] },
    timeZone: "UTC",
  });
  assert.equal(cached.meta.cached, true);
  assert.equal(Number(cached.rows[0]?.gmv), 100);
  await sqlite.execute("INSERT INTO orders VALUES (5, 'east', '2026-12-01 12:00:00', 20)");
  const stillCached = await executeChartForUser({
    user,
    chartId: created.chartId,
    filters: { date: { from: "2026-12-01", to: "2026-12-01" }, region: ["east"] },
    timeZone: "UTC",
  });
  assert.equal(stillCached.meta.cached, true);
  assert.equal(Number(stillCached.rows[0]?.gmv), 100);
  const refreshed = await executeChartForUser({
    user,
    chartId: created.chartId,
    filters: { date: { from: "2026-12-01", to: "2026-12-01" }, region: ["east"] },
    timeZone: "UTC",
    refresh: true,
  });
  assert.equal(refreshed.meta.cached, false);
  assert.equal(Number(refreshed.rows[0]?.gmv), 120);

  await assert.rejects(
    () => executeChartForUser({ user, chartId: created.chartId, filters: { region: ["nope"] }, timeZone: "UTC" }),
    (e: unknown) => e instanceof ChartError && e.code === "invalid_filter",
  );

  // 查看者权限：同一图表，去掉管理员身份后应被授权层拦住
  const viewer = { ...(user as object), isAdmin: false, roleIds: [], permissions: [] } as never as import("../src/server/auth").SessionUser;
  await assert.rejects(
    () => executeChartForUser({ user: viewer, chartId: created.chartId, timeZone: "UTC" }),
    /安全检查未通过|受限|未授权/,
  );

  /* ---------------------------------------------------------------- 口径 stale */
  console.log("[看板] 口径变更检测");
  let checks = await checkDefinitionRefs(detail.meta.definitionRefs ?? []);
  assert.equal(checks[0]?.status, "ok");
  await client.execute({
    sql: "UPDATE business_definitions SET definition = ? WHERE id = ?",
    args: ["仅统计已支付且未退款的订单金额", defId],
  });
  const staleDetail = await getChartDetailForUser(user.id, created.chartId);
  checks = await checkDefinitionRefs(staleDetail.meta.definitionRefs ?? []);
  assert.equal(checks[0]?.status, "changed");
  const staleData = await executeChartForUser({ user, chartId: created.chartId, timeZone: "UTC" });
  assert.equal(staleData.meta.definitionChecks?.[0]?.status, "changed");
  assert.match(staleData.meta.definitionChecks?.[0]?.currentDefinition ?? "", /已支付且未退款/);

  /* ---------------------------------------------------------------- 固定 + 布局 */
  console.log("[看板] 固定与布局");
  const pinned = await pinChart(user.id, created.chartId);
  assert.equal(pinned.items.length, 1);
  assert.equal(pinned.items[0]?.chartId, created.chartId);
  const rev = pinned.dashboard.layoutRev;
  const afterLayout = await saveLayout(user, {
    layoutRev: rev,
    items: [{ chartId: created.chartId, x: 0, y: 0, w: 12, h: 8 }],
  });
  assert.equal(afterLayout.items[0]?.w, 12);
  assert.equal(afterLayout.dashboard.layoutRev, rev + 1);
  await assert.rejects(
    () =>
      saveLayout(user, {
        layoutRev: rev,
        items: [{ chartId: created.chartId, x: 0, y: 0, w: 12, h: 8 }],
      }),
    (e: unknown) => e instanceof ChartError && e.code === "conflict",
  );

  /* ---------------------------------------------------------------- 手动编辑 */
  console.log("[看板] 手动编辑");
  const titleOnly = await editChartForUser({
    user,
    chartId: created.chartId,
    input: { baseVersion: created.version, title: "改名后的 GMV" },
  });
  assert.equal(titleOnly.changedDefinition, false);
  assert.equal(titleOnly.version, 1);

  const afterEdit = await getChartDetailForUser(user.id, created.chartId);
  const typeEdit = await editChartForUser({
    user,
    chartId: created.chartId,
    input: {
      baseVersion: afterEdit.version,
      chart: { ...afterEdit.chart, type: "bar" },
      filters: [{ key: "region", active: false, label: "大区（备用）" }],
    },
  });
  assert.equal(typeEdit.changedDefinition, true);
  assert.equal(typeEdit.version, 2);
  const afterType = await getChartDetailForUser(user.id, created.chartId);
  assert.equal(afterType.chart.type, "bar");
  assert.equal(afterType.query.filters.find((f) => f.key === "region")?.active, false);
  const noRegion = await executeChartForUser({ user, chartId: created.chartId, timeZone: "UTC" });
  assert.equal(noRegion.rows.length, 3);
  assert.equal(afterType.meta.definitionRefs?.[0]?.definitionId, defId);
  // 手动编辑保留原口径快照：不会因为人工改类型把 stale 洗成 ok
  const refsAfter = await checkDefinitionRefs(afterType.meta.definitionRefs ?? []);
  assert.equal(refsAfter[0]?.status, "changed");

  /* ---------------------------------------------------------------- 版本历史与恢复 */
  console.log("[看板] 版本历史与恢复");
  const history = await listChartVersionsForUser(user.id, created.chartId);
  assert.equal(history.currentVersion, 2);
  assert.deepEqual(history.versions.map((v) => v.version), [2, 1]);
  assert.equal(history.versions[0]?.current, true);
  const restored = await restoreChartVersionForUser({ user, chartId: created.chartId, version: 1 });
  assert.equal(restored.version, 3);
  assert.equal(restored.restoredFrom, 1);
  const restoredChart = await getChartDetailForUser(user.id, created.chartId);
  assert.equal(restoredChart.version, 3);
  assert.equal(restoredChart.chart.type, "line");
  assert.equal(restoredChart.title, "各区域 GMV");
  assert.notEqual(restoredChart.query.filters.find((f) => f.key === "region")?.active, false);
  const historyAfter = await listChartVersionsForUser(user.id, created.chartId);
  assert.deepEqual(historyAfter.versions.map((v) => v.version), [3, 2, 1]);

  /* ---------------------------------------------------------------- Agent 工具包装 */
  console.log("[看板] Agent 建图工具");
  const { buildToolContext } = await import("../src/server/tools/context-builder");
  const { chartCreateTool } = await import("../src/server/agent/chart-tools");
  const toolCtx = await buildToolContext(user, { origin: "agent", question: "再建一张按区域的 GMV 图", enableAudit: false });
  const toolResult = (await chartCreateTool.handler(
    {
      title: "区域 GMV 柱状图",
      datasourceId: dsId,
      query,
      chart: {
        type: "bar",
        x: { field: "day", kind: "category" },
        series: [{ field: "gmv", label: "GMV" }],
      },
      definitionRefs: [defId],
      assumptions: ["测试 Agent 工具"],
    },
    toolCtx,
  )) as { ok?: boolean; chartId?: string; savedTo?: string; preview?: { rowCount?: number } };
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.savedTo, "我的图表");
  assert.equal(typeof toolResult.chartId, "string");
  assert.equal((toolResult.preview?.rowCount ?? 0) > 0, true);

  const { executeSql } = await import("../src/server/tools/execute-sql");
  const { chartRunContextTool } = await import("../src/server/agent/chart-tools");
  const chatRun = await executeSql(
    {
      datasourceId: dsId,
      sql: "SELECT o.region, COUNT(*) AS cnt FROM orders o GROUP BY o.region ORDER BY 1",
      previewRows: 20,
      purpose: "preview",
      label: "问数结果",
    },
    toolCtx,
  );
  assert.equal(chatRun.status, "success");
  const runContext = (await chartRunContextTool.handler({ runId: chatRun.runId }, toolCtx)) as {
    runId: string;
    datasourceId: string;
    inputSql: string;
    columns: { name: string; type: string }[];
    totalRows: number;
  };
  assert.equal(runContext.runId, chatRun.runId);
  assert.equal(runContext.datasourceId, dsId);
  assert.match(runContext.inputSql, /SELECT o\.region, COUNT\(\*\) AS cnt/);
  assert.equal(runContext.columns.some((c) => c.name === "cnt"), true);
  assert.equal(runContext.totalRows, 2);
  await assert.rejects(() => chartRunContextTool.handler({ runId: "run_missing" }, toolCtx), /不存在/);

  /* ---------------------------------------------------------------- 删除 */
  console.log("[看板] 软删除图表");
  const beforeDelete = await getDashboardPayload(user);
  assert.equal(beforeDelete.charts.length, 2);
  assert.equal(beforeDelete.items.length, 1);
  const afterDelete = await deleteChartForUser({ user, chartId: created.chartId });
  assert.equal(afterDelete.charts.length, 1);
  assert.equal(afterDelete.items.length, 0);
  await assert.rejects(
    () => getChartDetailForUser(user.id, created.chartId),
    (e: unknown) => e instanceof ChartError && e.code === "not_found",
  );
  const deletedRow = await client.execute({ sql: "SELECT deleted_at FROM charts WHERE id = ?", args: [created.chartId] });
  assert.equal(Number(deletedRow.rows[0]?.deleted_at) > 0, true);
  const keptVersions = await client.execute({ sql: "SELECT count(*) AS c FROM chart_versions WHERE chart_id = ?", args: [created.chartId] });
  assert.equal(Number(keptVersions.rows[0]?.c) >= 3, true);

  /* ---------------------------------------------------------------- 动态筛选候选 */
  console.log("[看板] 动态枚举候选");
  const dynamicQuery: ChartQuery = {
    sqlTemplate: query.sqlTemplate,
    filters: query.filters.map((f) =>
      f.key === "region" && f.kind === "enum"
        ? { ...f, options: { sql: "SELECT DISTINCT region FROM orders ORDER BY 1", valueColumn: "region" } }
        : f,
    ),
  };
  const dynamicChart = await createChartForUser({
    user,
    actorType: "agent",
    source: "agent",
    input: {
      title: "动态候选版本",
      datasourceId: dsId,
      query: dynamicQuery,
      chart: { type: "bar", x: { field: "day", kind: "category" }, series: [{ field: "gmv" }] },
    },
  });
  const filterOptions = await getChartFilterOptionsForUser({
    user,
    chartId: dynamicChart.chartId,
    key: "region",
  });
  assert.deepEqual([...filterOptions.values].sort(), ["east", "west"]);
  assert.equal(filterOptions.truncated, undefined);

  /* ---------------------------------------------------------------- 数值/文本筛选 */
  console.log("[看板] 数值/文本筛选");
  const numericQuery: ChartQuery = {
    sqlTemplate:
      "SELECT o.region, COUNT(*) AS cnt, SUM(o.paid_amount) AS total FROM orders o " +
      "WHERE {{f:amount}} AND {{f:region_text}} GROUP BY 1 ORDER BY 1",
    filters: [
      {
        key: "amount",
        label: "金额",
        kind: "number",
        expression: "o.paid_amount",
        operator: "gte",
        defaultValue: 50,
      },
      {
        key: "region_text",
        label: "大区",
        kind: "text",
        expression: "o.region",
        operator: "contains",
        defaultValue: "e",
      },
    ],
  };
  const numericChart = await createChartForUser({
    user,
    actorType: "agent",
    source: "agent",
    input: {
      title: "数值与文本筛选",
      datasourceId: dsId,
      query: numericQuery,
      chart: { type: "bar", x: { field: "region", kind: "category" }, series: [{ field: "cnt" }] },
    },
  });
  const numTextData = await executeChartForUser({
    user,
    chartId: numericChart.chartId,
    filters: { amount: 75, region_text: "east" },
    timeZone: "UTC",
  });
  assert.equal(numTextData.rows.length, 1);
  assert.equal(Number(numTextData.rows[0]?.cnt), 2);

  const numTextEdit = await editChartForUser({
    user,
    chartId: numericChart.chartId,
    input: {
      baseVersion: numericChart.version,
      filters: [
        { key: "amount", operator: "between", defaultValue: [100, 1000] },
        { key: "region_text", operator: "eq", defaultValue: "east" },
      ],
    },
  });
  assert.equal(numTextEdit.changedDefinition, true);
  const afterNumText = await getChartDetailForUser(user.id, numericChart.chartId);
  const amountFilter = afterNumText.query.filters.find((f) => f.key === "amount");
  const textFilter = afterNumText.query.filters.find((f) => f.key === "region_text");
  assert.equal(amountFilter?.kind, "number");
  if (amountFilter?.kind === "number") {
    assert.equal(amountFilter.operator, "between");
    assert.deepEqual(amountFilter.defaultValue, [100, 1000]);
  }
  assert.equal(textFilter?.kind, "text");
  if (textFilter?.kind === "text") {
    assert.equal(textFilter.operator, "eq");
    assert.equal(textFilter.defaultValue, "east");
  }
  const cleared = await editChartForUser({
    user,
    chartId: numericChart.chartId,
    input: { baseVersion: afterNumText.version, filters: [{ key: "amount", defaultValue: null }] },
  });
  assert.equal(cleared.changedDefinition, true);
  const afterClear = await getChartDetailForUser(user.id, numericChart.chartId);
  const clearedAmount = afterClear.query.filters.find((f) => f.key === "amount");
  assert.equal(clearedAmount?.kind, "number");
  if (clearedAmount?.kind === "number") assert.equal(clearedAmount.defaultValue, undefined);

  // 显式空值必须覆盖筛选器默认值（卡片清空筛选后不能再回落到默认值）
  const clearedRuntime = await executeChartForUser({
    user,
    chartId: numericChart.chartId,
    filters: { amount: null, region_text: "" },
    timeZone: "UTC",
  });
  assert.equal(clearedRuntime.rows.length, 2);

  /* ---------------------------------------------------------------- 时间粒度 */
  console.log("[看板] 时间粒度切换");
  const bucketChart = await createChartForUser({
    user,
    actorType: "agent",
    source: "agent",
    input: {
      title: "时间粒度测试",
      datasourceId: dsId,
      query: bucketQuery,
      chart: { type: "bar", x: { field: "bucket", kind: "category" }, series: [{ field: "gmv" }] },
    },
  });
  const bucketDay = await executeChartForUser({
    user,
    chartId: bucketChart.chartId,
    bucket: "day",
    timeZone: "UTC",
  });
  const bucketWeek = await executeChartForUser({
    user,
    chartId: bucketChart.chartId,
    bucket: "week",
    timeZone: "UTC",
  });
  const bucketMonth = await executeChartForUser({
    user,
    chartId: bucketChart.chartId,
    bucket: "month",
    timeZone: "UTC",
  });
  assert.equal(bucketDay.rows.length, 3);
  assert.ok(bucketWeek.rows.length >= 1 && bucketWeek.rows.length <= 3);
  assert.equal(bucketMonth.rows.length, 1);

  const badBucketQuery: ChartQuery = {
    ...bucketQuery,
    buckets: { ...(bucketQuery.buckets as NonNullable<ChartQuery["buckets"]>), week: "LOWER(" },
  };
  await assert.rejects(() =>
    createChartForUser({
      user,
      actorType: "agent",
      source: "agent",
      input: {
        title: "坏粒度",
        datasourceId: dsId,
        query: badBucketQuery,
        chart: { type: "bar", x: { field: "bucket", kind: "category" }, series: [{ field: "gmv" }] },
      },
    }),
  );

  /* ---------------------------------------------------------------- 看板级条件筛选 */
  console.log("[看板] 看板级条件筛选");
  const sharedQuery: ChartQuery = {
    sqlTemplate: "SELECT o.region, COUNT(*) AS cnt FROM orders o WHERE {{f:region}} GROUP BY 1 ORDER BY 1",
    filters: [
      {
        key: "region",
        label: "大区",
        kind: "enum",
        expression: "o.region",
        operator: "in",
        options: ["east", "west"],
        dashboardKey: "region_shared",
      },
    ],
  };
  const sharedA = await createChartForUser({
    user,
    actorType: "agent",
    source: "agent",
    input: {
      title: "共享筛选 A",
      datasourceId: dsId,
      query: sharedQuery,
      chart: { type: "bar", x: { field: "region", kind: "category" }, series: [{ field: "cnt" }] },
    },
  });
  const sharedB = await createChartForUser({
    user,
    actorType: "agent",
    source: "agent",
    input: {
      title: "共享筛选 B",
      datasourceId: dsId,
      query: sharedQuery,
      chart: { type: "bar", x: { field: "region", kind: "category" }, series: [{ field: "cnt" }] },
    },
  });
  const inconsistentQuery: ChartQuery = {
    ...sharedQuery,
    filters: [
      {
        key: "region",
        label: "大区",
        kind: "enum",
        expression: "o.region",
        operator: "in",
        options: ["east"],
        dashboardKey: "region_shared",
      },
    ],
  };
  await assert.rejects(
    () =>
      createChartForUser({
        user,
        actorType: "agent",
        source: "agent",
        input: {
          title: "不一致绑定",
          datasourceId: dsId,
          query: inconsistentQuery,
          chart: { type: "bar", x: { field: "region", kind: "category" }, series: [{ field: "cnt" }] },
        },
      }),
    (e: unknown) => e instanceof ChartError && e.code === "invalid_definition",
  );
  const kindMismatchQuery: ChartQuery = {
    sqlTemplate: "SELECT o.region, COUNT(*) AS cnt FROM orders o WHERE {{f:region}} GROUP BY 1 ORDER BY 1",
    filters: [
      {
        key: "region",
        label: "大区",
        kind: "text",
        expression: "o.region",
        operator: "contains",
        dashboardKey: "region_shared",
      },
    ],
  };
  await assert.rejects(
    () =>
      createChartForUser({
        user,
        actorType: "agent",
        source: "agent",
        input: {
          title: "类型不一致绑定",
          datasourceId: dsId,
          query: kindMismatchQuery,
          chart: { type: "bar", x: { field: "region", kind: "category" }, series: [{ field: "cnt" }] },
        },
      }),
    (e: unknown) => e instanceof ChartError && e.code === "invalid_definition",
  );
  const pinnedShared = await pinChart(user.id, sharedA.chartId);
  const pinnedBoth = await pinChart(user.id, sharedB.chartId);
  const sharedGroups = deriveDashboardFilterGroups(pinnedBoth.charts, pinnedBoth.items);
  const sharedGroup = sharedGroups.find((g) => g.key === "region_shared");
  assert.equal(sharedGroup?.kind, "enum");
  assert.equal(sharedGroup?.operator, "in");
  assert.deepEqual(sharedGroup?.options, ["east", "west"]);
  assert.equal(sharedGroup?.chartIds.length, 2);
  assert.equal(pinnedShared.items.some((i) => i.chartId === sharedA.chartId), true);

  // 手动解除绑定：只影响当前卡片，分组中的另一张图仍保留
  const unbound = await editChartForUser({
    user,
    chartId: sharedA.chartId,
    input: { baseVersion: sharedA.version, filters: [{ key: "region", dashboardKey: null }] },
  });
  assert.equal(unbound.changedDefinition, true);
  const unboundDetail = await getChartDetailForUser(user.id, sharedA.chartId);
  assert.equal(unboundDetail.query.filters.find((f) => f.key === "region")?.dashboardKey, undefined);
  const afterUnbind = await getDashboardPayload(user);
  const groupAfterUnbind = deriveDashboardFilterGroups(afterUnbind.charts, afterUnbind.items).find(
    (g) => g.key === "region_shared",
  );
  assert.equal(groupAfterUnbind?.chartIds.length, 1);

  /* ---------------------------------------------------------------- 扫描后主动标记坏卡 */
  console.log("[看板] 扫描后主动标记坏卡");
  // 单独一个空 SQLite 数据源：目录里有一张 ghost 表，源端不存在；扫描后应标 missing 并让绑定图表失效
  await client.execute({
    sql: "INSERT INTO users (id, email, name, password_hash, status, is_admin, created_at) VALUES (?, ?, ?, ?, 'active', 1, ?)",
    args: [user.id, user.email, user.name, "x", now],
  });
  const healthSqlite = createClient({ url: `file:${healthSqliteFile}` });
  await healthSqlite.execute("CREATE TABLE dummy (id INTEGER)");
  await healthSqlite.close();
  const healthDsId = "ds_dashboard_health";
  const healthObjId = "obj_dashboard_ghost";
  const healthChartId = "chart_dashboard_health";
  await client.execute({
    sql: "INSERT INTO datasources (id, name, type, config, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [
      healthDsId,
      "健康检查测试库",
      "sqlite",
      JSON.stringify({ host: `file:${healthSqliteFile}`, port: 0, database: "", username: "", password: "", ssl: false, defaultSchema: "" }),
      "ok",
      now,
    ],
  });
  await client.execute({
    sql: `INSERT INTO objects (id, datasource_id, schema_name, name, display_name, enabled, missing, certified, time_dimension)
          VALUES (?, ?, 'main', 'ghost', '幽灵表', 1, 0, 1, '')`,
    args: [healthObjId, healthDsId],
  });
  await client.execute({
    sql: `INSERT INTO charts
          (id, user_id, title, description, datasource_id, query_json, chart_json, columns_json, meta_json, health_json, current_version, deleted_at, created_at, updated_at)
          VALUES (?, ?, ?, '', ?, ?, ?, '[]', '{}', '{}', 1, 0, ?, ?)`,
    args: [
      healthChartId,
      user.id,
      "幽灵表图表",
      healthDsId,
      JSON.stringify({ sqlTemplate: "SELECT o.id FROM ghost o", filters: [] }),
      JSON.stringify({ type: "table", series: [], columns: [{ field: "id" }] }),
      now,
      now,
    ],
  });
  const { scanDatasource } = await import("../src/server/govern/scan");
  const scan = await scanDatasource(healthDsId);
  assert.equal(scan.chartsChecked, 1);
  assert.equal(scan.chartsInvalidated, 1);
  const afterScan = await getDashboardPayload(user);
  const invalidChart = afterScan.charts.find((c) => c.id === healthChartId);
  assert.equal(invalidChart?.health?.status, "invalid");
  assert.match(invalidChart?.health?.reason ?? "", /ghost|不存在|失败|安全/);

  /* ---------------------------------------------------------------- 管理员查询限制 */
  console.log("[看板] 管理员查询限制");
  const runtimeLimitChart = await createChartForUser({
    user,
    actorType: "agent",
    source: "agent",
    input: {
      title: "运行时行数限制测试",
      datasourceId: dsId,
      query: { sqlTemplate: "SELECT o.id, o.region FROM orders o ORDER BY o.id", filters: [] },
      chart: { type: "table", series: [], columns: [{ field: "id" }, { field: "region" }] },
    },
  });
  const { saveSettings, getSettings } = await import("../src/server/settings");
  await saveSettings(
    {
      query: { maxRows: 2 },
      dashboard: { defaultDatePreset: "today", maxDateSpanDays: 2 },
    },
    "test",
  );
  const savedSettings = await getSettings();
  assert.equal(savedSettings.query.maxRows, 2);
  assert.equal(savedSettings.dashboard.defaultDatePreset, "today");
  assert.equal(savedSettings.dashboard.maxDateSpanDays, 2);

  const limitedAsk = await executeSql(
    {
      datasourceId: dsId,
      sql: "SELECT o.id FROM orders o ORDER BY o.id",
      maxRows: 1000,
      previewRows: 20,
      purpose: "preview",
      label: "全局行数限制",
    },
    toolCtx,
  );
  assert.equal(limitedAsk.status, "success");
  assert.equal((limitedAsk.rows ?? []).length, 2);
  assert.equal(limitedAsk.isComplete, false);

  await assert.rejects(
    () => executeChartForUser({ user, chartId: runtimeLimitChart.chartId, timeZone: "UTC" }),
    (e: unknown) => e instanceof ChartError && e.code === "too_many_rows",
  );
  await assert.rejects(
    () =>
      createChartForUser({
        user,
        actorType: "agent",
        source: "agent",
        input: {
          title: "建图行数限制测试",
          datasourceId: dsId,
          query: { sqlTemplate: "SELECT o.id, o.region FROM orders o ORDER BY o.id", filters: [] },
          chart: { type: "table", series: [], columns: [{ field: "id" }, { field: "region" }] },
        },
      }),
    (e: unknown) => e instanceof ChartError && e.code === "too_many_rows",
  );

  const wideDateQuery: ChartQuery = {
    sqlTemplate:
      "SELECT DATE(o.paid_at) AS day, SUM(o.paid_amount) AS gmv FROM orders o " +
      "WHERE {{f:date}} GROUP BY 1 ORDER BY 1",
    filters: [
      {
        key: "date",
        label: "支付日期",
        kind: "date_range",
        expression: "o.paid_at",
        columnType: "timestamp",
        defaultValue: { from: "2026-12-01", to: "2026-12-05" },
      },
    ],
  };
  await assert.rejects(
    () => executeChartForUser({ user, chartId: bucketChart.chartId, timeZone: "UTC" }),
    (e: unknown) => e instanceof ChartError && e.code === "invalid_filter",
  );
  await assert.rejects(
    () =>
      createChartForUser({
        user,
        actorType: "agent",
        source: "agent",
        input: {
          title: "建图日期限制测试",
          datasourceId: dsId,
          query: wideDateQuery,
          chart: { type: "line", x: { field: "day", kind: "time" }, series: [{ field: "gmv" }] },
        },
      }),
    (e: unknown) => e instanceof ChartError && e.code === "invalid_filter",
  );

  console.log(`[看板] 全部通过（schema=${schema}）`);
} finally {
  try {
    await sqlite.close();
  } catch {
    /* ignore */
  }
  rmSync(sqliteFile, { force: true });
  rmSync(healthSqliteFile, { force: true });
  await cleanupTestSchema(schema);
}
