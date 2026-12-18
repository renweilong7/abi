/**
 * 看板单卡取数：编译筛选模板 → 复用 execute_sql 的受治理管线 → 校验图表字段。
 *
 * 安全要点：
 *   - 每次都用**当前查看者**的身份构造工具上下文，行级/列级/默认筛选在 execute_sql 内完成
 *   - chart 模式不写 query_runs、不物化结果；只写看板自己的 chart_runs
 *   - 用户输入的筛选值只作为类型化字面量进入 SQL，模板本身来自已保存的定义
 */
import type { SessionUser } from "@/server/auth";
import { buildToolContext } from "@/server/tools/context-builder";
import { executeSql } from "@/server/tools/execute-sql";
import { ToolError, type ToolContext } from "@/server/tools/context";
import { getSettings } from "@/server/settings";
import { db } from "@/server/db";
import { chartRuns } from "@/server/db/schema";
import { newId, nowSeconds } from "@/lib/utils";
import { compileChartQuery, type CompiledChartQuery } from "./compile";
import { ChartError } from "./errors";
import type {
  ChartColumn,
  ChartDataResponse,
  ChartQuery,
  ChartSpec,
  FilterValue,
  TimeGrain,
} from "@/types/dashboard";

export type ChartForExecution = {
  id: string;
  datasourceId: string;
  query: ChartQuery;
  chart: ChartSpec;
  version: number;
};

const errorCodeMap: Record<string, ChartError["code"]> = {
  not_found: "not_found",
  forbidden: "forbidden",
  invalid_input: "invalid_definition",
  guard_blocked: "execution_failed",
  execution_failed: "execution_failed",
  internal: "execution_failed",
};

export function toChartError(e: unknown): ChartError {
  if (e instanceof ChartError) return e;
  if (e instanceof ToolError) {
    return new ChartError(e.message, errorCodeMap[e.code] ?? "execution_failed", e.suggestions);
  }
  return new ChartError((e as Error)?.message ?? "图表查询失败", "execution_failed");
}

function resultColumns(cols: { name: string; dataType: string }[]): ChartColumn[] {
  return cols.map((c) => ({ name: c.name, type: c.dataType }));
}

/** 结果列必须覆盖图表要使用的字段；KPI 还必须收敛为单行 */
export function validateChartResult(spec: ChartSpec, columns: ChartColumn[], rows: Record<string, unknown>[]): void {
  const names = new Set(columns.map((c) => c.name));
  const fields = new Set<string>();
  if (spec.x?.field) fields.add(spec.x.field);
  for (const s of spec.series) fields.add(s.field);
  for (const c of spec.columns ?? []) fields.add(c.field);
  const missing = [...fields].filter((f) => !names.has(f));
  if (missing.length > 0) {
    throw new ChartError(`SQL 结果缺少图表需要的字段：${missing.join("、")}`, "invalid_definition", [
      "图表编码里的 field 必须与 SQL 返回的列名完全一致",
    ]);
  }
  if (spec.type === "kpi" && rows.length > 1) {
    throw new ChartError("KPI 图的结果必须是单行", "invalid_definition", [
      "在 SQL 里聚合到一行（不要在 GROUP BY 里保留维度）",
    ]);
  }
}

async function recordRun(params: {
  chartId: string;
  userId: string;
  filters: Record<string, FilterValue>;
  status: "success" | "error";
  durationMs: number;
  rowCount: number;
  errorCode?: string;
  errorMessage?: string;
  executedSql?: string;
}): Promise<void> {
  if (params.chartId === "draft") return;
  try {
    await db.insert(chartRuns).values({
      id: newId("cr"),
      chartId: params.chartId,
      userId: params.userId,
      filtersJson: JSON.stringify(params.filters ?? {}),
      status: params.status,
      durationMs: Math.max(0, Math.round(params.durationMs)),
      rowCount: params.rowCount,
      errorCode: params.errorCode ?? "",
      errorMessage: (params.errorMessage ?? "").slice(0, 2000),
      executedSql: (params.executedSql ?? "").slice(0, 20000),
      createdAt: nowSeconds(),
    });
  } catch (e) {
    // 日志失败不能影响看板取数
    console.error("[dashboard] 写 chart_runs 失败", (e as Error)?.message);
  }
}

export async function executeChart(params: {
  user: SessionUser;
  chart: ChartForExecution;
  filters?: Record<string, FilterValue>;
  timeZone?: string | null;
  /** 时间粒度（仅在 chart.query.buckets 存在时生效；缺省 day） */
  bucket?: TimeGrain;
  /** 构建期校验可关掉运行记录 */
  log?: boolean;
  /** 看板数据层已经构造过的上下文/编译结果（为了先算缓存 key，避免重复查授权） */
  ctx?: ToolContext;
  compiled?: CompiledChartQuery;
}): Promise<ChartDataResponse> {
  const startedAt = Date.now();
  const settings = await getSettings();
  const maxRows = settings.query.maxRows;
  const compiled =
    params.compiled ??
    compileChartQuery({
      query: params.chart.query,
      runtimeFilters: params.filters,
      timeZone: params.timeZone,
      bucket: params.bucket,
      maxDateSpanDays: settings.dashboard.maxDateSpanDays,
    });

  const ctx = params.ctx ?? (await buildToolContext(params.user, { origin: "dashboard", enableAudit: false }));
  let out;
  try {
    out = await executeSql(
      {
        datasourceId: params.chart.datasourceId,
        sql: compiled.sql,
        maxRows,
        previewRows: maxRows,
        purpose: "preview",
        label: "dashboard",
      },
      ctx,
      { chart: true },
    );
  } catch (e) {
    const err = toChartError(e);
    if (params.log !== false) {
      await recordRun({
        chartId: params.chart.id,
        userId: params.user.id,
        filters: compiled.applied,
        status: "error",
        durationMs: Date.now() - startedAt,
        rowCount: 0,
        errorCode: err.code,
        errorMessage: err.message,
      });
    }
    throw err;
  }

  if (out.status !== "success") {
    const err = new ChartError(
      out.error?.message ?? "图表查询失败",
      out.error?.code === "FORBIDDEN" ? "forbidden" : "execution_failed",
      out.error?.hints ?? [],
    );
    if (params.log !== false) {
      await recordRun({
        chartId: params.chart.id,
        userId: params.user.id,
        filters: compiled.applied,
        status: "error",
        durationMs: Date.now() - startedAt,
        rowCount: 0,
        errorCode: out.error?.code ?? err.code,
        errorMessage: err.message,
        executedSql: out.executedSql,
      });
    }
    throw err;
  }

  const rows = out.rows ?? [];
  const columns = resultColumns(out.columns ?? []);

  try {
    validateChartResult(params.chart.chart, columns, rows);
  } catch (e) {
    const err = toChartError(e);
    if (params.log !== false) {
      await recordRun({
        chartId: params.chart.id,
        userId: params.user.id,
        filters: compiled.applied,
        status: "error",
        durationMs: Date.now() - startedAt,
        rowCount: rows.length,
        errorCode: err.code,
        errorMessage: err.message,
      });
    }
    throw err;
  }

  if (!out.isComplete) {
    const err = new ChartError(
      `查询结果超过 ${maxRows} 行，不能截断作图。请让 Agent 调整 GROUP BY/时间粒度或缩小范围。`,
      "too_many_rows",
    );
    if (params.log !== false) {
      await recordRun({
        chartId: params.chart.id,
        userId: params.user.id,
        filters: compiled.applied,
        status: "error",
        durationMs: Date.now() - startedAt,
        rowCount: rows.length,
        errorCode: err.code,
        errorMessage: err.message,
        executedSql: out.executedSql,
      });
    }
    throw err;
  }

  // 图表字段若被脱敏，画出来就是 '******'；直接拒绝而不是展示一张假图
  const maskedFields = [...(out.maskedColumns ?? [])].filter((c) => {
    const spec = params.chart.chart;
    return (
      spec.x?.field === c ||
      spec.series.some((s) => s.field === c) ||
      (spec.columns ?? []).some((x) => x.field === c)
    );
  });
  if (maskedFields.length > 0) {
    const err = new ChartError(
      `图表使用的字段 ${maskedFields.join("、")} 对你已脱敏，无法用于作图`,
      "forbidden",
      ["换一个未脱敏的字段，或联系管理员调整数据范围"],
    );
    if (params.log !== false) {
      await recordRun({
        chartId: params.chart.id,
        userId: params.user.id,
        filters: compiled.applied,
        status: "error",
        durationMs: Date.now() - startedAt,
        rowCount: rows.length,
        errorCode: err.code,
        errorMessage: err.message,
      });
    }
    throw err;
  }

  if (params.log !== false) {
    await recordRun({
      chartId: params.chart.id,
      userId: params.user.id,
      filters: compiled.applied,
      status: "success",
      durationMs: Date.now() - startedAt,
      rowCount: rows.length,
      executedSql: out.executedSql,
    });
  }

  return {
    chartId: params.chart.id,
    version: params.chart.version,
    columns,
    rows,
    warnings: out.warnings ?? [],
    meta: {
      executedAt: nowSeconds(),
      durationMs: Date.now() - startedAt,
      rowCount: rows.length,
      resolvedDates: compiled.resolvedDates,
    },
  };
}


export type ChartOptionsResult = { values: string[]; truncated: boolean };

/**
 * 动态枚举候选：一条只读 SQL，按查看者权限执行，返回去重后的字符串候选。
 * 不支持筛选占位符（候选查询不依赖图表当前筛选值，避免递归与注入面）。
 */
export async function runChartOptionsQuery(params: {
  user: SessionUser;
  datasourceId: string;
  sql: string;
  valueColumn: string;
  ctx?: ToolContext;
}): Promise<ChartOptionsResult> {
  if (params.sql.includes("{{") || params.sql.includes("}}")) {
    throw new ChartError("筛选候选查询不支持 {{...}} 占位符", "invalid_definition", [
      "候选查询应是一条独立的 SELECT DISTINCT ...",
    ]);
  }
  const ctx = params.ctx ?? (await buildToolContext(params.user, { origin: "dashboard", enableAudit: false }));
  const settings = await getSettings();
  const maxRows = Math.min(500, settings.query.maxRows);
  let out;
  try {
    out = await executeSql(
      {
        datasourceId: params.datasourceId,
        sql: params.sql,
        maxRows,
        previewRows: 0,
        purpose: "preview",
        label: "dashboard-options",
      },
      ctx,
      { chart: true },
    );
  } catch (e) {
    throw toChartError(e);
  }
  if (out.status !== "success") {
    throw new ChartError(out.error?.message ?? "读取筛选候选失败", "execution_failed", out.error?.hints ?? []);
  }
  if (!out.columns?.some((c) => c.name === params.valueColumn)) {
    throw new ChartError(`筛选候选查询结果缺少列 ${params.valueColumn}`, "invalid_definition", [
      "options.valueColumn 必须是候选 SQL 返回的列名",
    ]);
  }
  if ((out.maskedColumns ?? []).includes(params.valueColumn)) {
    throw new ChartError("筛选候选值字段对你已脱敏，无法生成下拉选项", "forbidden");
  }
  const values: string[] = [];
  const seen = new Set<string>();
  for (const row of out.rows ?? []) {
    const v = row[params.valueColumn];
    if (v == null) continue;
    const s = String(v);
    if (seen.has(s)) continue;
    seen.add(s);
    values.push(s);
  }
  return { values, truncated: out.isComplete === false };
}


/**
 * 建图/更新时校验非默认时间粒度：对 week/month 各做一次 dry-run（EXPLAIN + guard），
 * day 已由主校验真实执行覆盖。这样用户切粒度不会到运行时才发现表达式不可用。
 */
export async function validateChartBuckets(params: {
  user: SessionUser;
  chart: ChartForExecution;
  ctx?: ToolContext;
}): Promise<void> {
  const { query } = params.chart;
  if (!query.buckets) return;
  const ctx = params.ctx ?? (await buildToolContext(params.user, { origin: "dashboard", enableAudit: false }));
  const settings = await getSettings();
  for (const grain of ["week", "month"] as const) {
    const compiled = compileChartQuery({
      query,
      timeZone: "UTC",
      bucket: grain,
      maxDateSpanDays: settings.dashboard.maxDateSpanDays,
    });
    let out;
    try {
      out = await executeSql(
        {
          datasourceId: params.chart.datasourceId,
          sql: compiled.sql,
          maxRows: settings.query.maxRows,
          previewRows: 0,
          purpose: "preview",
          dryRun: true,
          label: "dashboard-bucket-check",
        },
        ctx,
        { chart: true },
      );
    } catch (e) {
      throw toChartError(e);
    }
    if (out.status !== "success") {
      throw new ChartError(out.error?.message ?? `时间粒度 ${grain} 校验失败`, "invalid_definition", out.error?.hints ?? []);
    }
  }
}
